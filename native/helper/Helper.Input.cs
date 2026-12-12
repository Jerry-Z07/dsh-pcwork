// 合成输入：鼠标、键盘、拖拽、滚轮与组合键。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Automation.Text;


internal static partial class HelperStub
{

    // 绝对定位走 SendInput：安全桌面上 SetCursorPos 可能静默失败，光标留在原处，
    // 后续按键就落在旧坐标上。SendInput 被拒时再退回 SetCursorPos，普通桌面两条路都通。
    private static bool MoveTo(int x, int y)
    {
        SessionBadge.NoteSyntheticInput();
        PointerOverlay.NotePointerInput();
        int width = GetSystemMetrics(0);
        int height = GetSystemMetrics(1);
        if (width > 1 && height > 1)
        {
            // ABSOLUTE 不带 VIRTUALDESK 时按主屏归一化，和抓帧坐标同一个空间
            int dx = (int)Math.Round((double)x * 65535 / (width - 1));
            int dy = (int)Math.Round((double)y * 65535 / (height - 1));
            if (SendMouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx, dy, 0)) return true;
        }
        bool ok = SetCursorPos(x, y);
        if (!ok) Log("SetCursorPos failed err=" + Marshal.GetLastWin32Error());
        return ok;
    }

    private static bool Click(string button)
    {
        SessionBadge.NoteSyntheticInput();
        PointerOverlay.NotePointerInput();
        uint down = MOUSEEVENTF_LEFTDOWN, up = MOUSEEVENTF_LEFTUP;
        if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].u.mi.dwFlags = down;
        inputs[1].type = INPUT_MOUSE;
        inputs[1].u.mi.dwFlags = up;
        uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 2) Log("SendInput click failed sent=" + sent + " err=" + Marshal.GetLastWin32Error());
        return sent == 2;
    }

    private static bool TapKey(int vk)
    {
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].u.ki.wVk = (ushort)vk;
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].u.ki.wVk = (ushort)vk;
        inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
        uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        return sent == 2;
    }

    private static void TypeText(string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        // SendInput 按数组顺序注入，不需要逐字符等待；逐字 Sleep 8ms 会把长文本拉成几秒，
        // 同一条管道上的点击与移动只能排在后面。分批只为不让一次调用占满输入队列。
        const int batch = 64;
        for (int offset = 0; offset < text.Length; offset += batch)
        {
            int count = Math.Min(batch, text.Length - offset);
            INPUT[] inputs = new INPUT[count * 2];
            for (int i = 0; i < count; i++)
            {
                char c = text[offset + i];
                inputs[i * 2].type = INPUT_KEYBOARD;
                inputs[i * 2].u.ki.wScan = c;
                inputs[i * 2].u.ki.dwFlags = KEYEVENTF_UNICODE;
                inputs[i * 2 + 1].type = INPUT_KEYBOARD;
                inputs[i * 2 + 1].u.ki.wScan = c;
                inputs[i * 2 + 1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            }
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != (uint)inputs.Length)
                Log("SendInput type failed sent=" + sent + " expected=" + inputs.Length + " err=" + Marshal.GetLastWin32Error());
        }
    }

    /// <summary>
    /// 焦点窗口的光标矩形（桌面屏幕像素）：先读 Win32 光标，读不到再用 UIA 焦点元素的文本选区。
    /// 观看端按这个位置把本机输入法的组合窗与候选窗摆到画面里的输入点旁。
    /// </summary>
    private static string CaretJson()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground != IntPtr.Zero)
        {
            uint pid;
            uint tid = GetWindowThreadProcessId(foreground, out pid);
            if (tid != 0)
            {
                GUITHREADINFO info = new GUITHREADINFO();
                info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
                if (GetGUIThreadInfo(tid, ref info) && info.hwndCaret != IntPtr.Zero)
                {
                    POINT point = new POINT();
                    point.X = info.rcCaret.Left;
                    point.Y = info.rcCaret.Top;
                    if (ClientToScreen(info.hwndCaret, ref point))
                    {
                        int width = info.rcCaret.Right - info.rcCaret.Left;
                        int height = info.rcCaret.Bottom - info.rcCaret.Top;
                        if (width < 0) width = 0;
                        // 有的应用只报光标点，不给行高
                        if (height <= 0) height = 18;
                        return CaretJson(point.X, point.Y, width, height, "win32");
                    }
                }
            }
        }
        try
        {
            AutomationElement focused = AutomationElement.FocusedElement;
            if (focused != null)
            {
                object pattern;
                if (focused.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
                {
                    TextPatternRange[] ranges = ((TextPattern)pattern).GetSelection();
                    if (ranges != null && ranges.Length > 0)
                    {
                        System.Windows.Rect[] rects = ranges[0].GetBoundingRectangles();
                        if (rects != null && rects.Length > 0)
                        {
                            System.Windows.Rect rect = rects[0];
                            if (!rect.IsEmpty && rect.Height > 0)
                                return CaretJson(rect.Left, rect.Top, rect.Width, rect.Height, "uia");
                        }
                    }
                }
                // 没有文本模式时退回焦点元素的矩形：候选窗至少在输入框旁边
                System.Windows.Rect box = focused.Current.BoundingRectangle;
                if (!box.IsEmpty && box.Height > 0)
                    return CaretJson(box.Left, box.Top, box.Width, box.Height, "uia-element");
            }
        }
        catch (Exception error)
        {
            Log("caret uia failed: " + error.GetType().Name + ": " + error.Message);
        }
        return "\"hasCaret\":false";
    }

    private static string CaretJson(double x, double y, double width, double height, string via)
    {
        return "\"hasCaret\":true,\"x\":" + (int)Math.Round(x) + ",\"y\":" + (int)Math.Round(y)
            + ",\"width\":" + Math.Max(0, (int)Math.Round(width)) + ",\"height\":" + Math.Max(0, (int)Math.Round(height))
            + ",\"via\":\"" + via + "\"";
    }

    // SendInput 的 Unicode 会以 VK_PACKET 进输入法的键事件接收器；声明 ACCEPT_WIDE_VKEY 的
    // 输入法会把它组合成候选，文字进不了应用。这类输入法前先用非输入法布局落一段字。
    private sealed class ImeLayoutGuard
    {
        public bool Risky;
        public bool Switched;
        public IntPtr Original;
        public IntPtr Target;
        public IntPtr Loaded;
        public IntPtr Focus;
        public uint ThreadId;
    }

    private static ImeLayoutGuard BeginImeLayoutGuard()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return null;
        uint pid;
        uint tid = GetWindowThreadProcessId(foreground, out pid);
        if (tid == 0) return null;
        IntPtr current = GetKeyboardLayout(tid);
        if (current == IntPtr.Zero) return null;
        if ((ImmGetProperty(current, IGP_PROPERTY) & IME_PROP_ACCEPT_WIDE_VKEY) == 0) return null;
        ImeLayoutGuard guard = new ImeLayoutGuard();
        guard.Risky = true;
        guard.Original = current;
        guard.ThreadId = tid;
        guard.Focus = foreground;
        GUITHREADINFO info = new GUITHREADINFO();
        info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        if (GetGUIThreadInfo(tid, ref info) && info.hwndFocus != IntPtr.Zero) guard.Focus = info.hwndFocus;
        IntPtr target = FindPassThroughLayout(current);
        if (target == IntPtr.Zero)
        {
            // 机器上只装了输入法布局：临时加载美式键盘，输完卸载
            IntPtr loaded = LoadKeyboardLayoutW(PASS_THROUGH_LAYOUT, KLF_NOTELLSHELL);
            if (loaded != IntPtr.Zero && (ImmGetProperty(loaded, IGP_PROPERTY) & IME_PROP_ACCEPT_WIDE_VKEY) == 0)
            {
                target = loaded;
                guard.Loaded = loaded;
            }
            else if (loaded != IntPtr.Zero)
            {
                UnloadKeyboardLayout(loaded);
            }
        }
        if (target == IntPtr.Zero)
        {
            Log("ime guard: no pass-through layout");
            return guard;
        }
        guard.Target = target;
        if (!PostMessageW(guard.Focus, WM_INPUTLANGCHANGEREQUEST, IntPtr.Zero, target)
            || !WaitKeyboardLayout(tid, target, 600))
        {
            Log("ime guard: switch failed");
            if (guard.Loaded != IntPtr.Zero)
            {
                UnloadKeyboardLayout(guard.Loaded);
                guard.Loaded = IntPtr.Zero;
            }
            return guard;
        }
        guard.Switched = true;
        return guard;
    }

    private static void EndImeLayoutGuard(ImeLayoutGuard guard)
    {
        if (guard == null || !guard.Switched) return;
        PostMessageW(guard.Focus, WM_INPUTLANGCHANGEREQUEST, IntPtr.Zero, guard.Original);
        if (!WaitKeyboardLayout(guard.ThreadId, guard.Original, 600)) Log("ime guard: restore failed");
        if (guard.Loaded != IntPtr.Zero) UnloadKeyboardLayout(guard.Loaded);
    }

    /** 优先同语言的非输入法布局，其次任意一个不会处理注入 Unicode 的布局 */
    private static IntPtr FindPassThroughLayout(IntPtr current)
    {
        int count = GetKeyboardLayoutList(0, null);
        if (count <= 0) return IntPtr.Zero;
        IntPtr[] list = new IntPtr[count];
        count = GetKeyboardLayoutList(count, list);
        IntPtr fallback = IntPtr.Zero;
        for (int i = 0; i < count; i++)
        {
            if (list[i] == current) continue;
            if ((ImmGetProperty(list[i], IGP_PROPERTY) & IME_PROP_ACCEPT_WIDE_VKEY) != 0) continue;
            if (((long)list[i] & 0xFFFF) == ((long)current & 0xFFFF)) return list[i];
            if (fallback == IntPtr.Zero) fallback = list[i];
        }
        return fallback;
    }

    private static bool WaitKeyboardLayout(uint tid, IntPtr want, int timeoutMs)
    {
        for (int waited = 0; ; waited += 15)
        {
            if (GetKeyboardLayout(tid) == want) return true;
            if (waited >= timeoutMs) return false;
            Thread.Sleep(15);
        }
    }

    // 单条 INPUT 投递：相对移动、滚轮、按下抬起都走这里，避免每处各写一遍结构体
    private static bool SendMouseInput(uint flags, int dx, int dy, int data)
    {
        // 合成输入全部从这三处下手；牌子按这个时间戳丢弃刚发生的按钮点击
        SessionBadge.NoteSyntheticInput();
        PointerOverlay.NotePointerInput();
        if ((flags & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_MIDDLEDOWN)) != 0)
            PointerOverlay.SetPressed(true);
        else if ((flags & (MOUSEEVENTF_LEFTUP | MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_MIDDLEUP)) != 0)
            PointerOverlay.SetPressed(false);
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].u.mi.dx = dx;
        inputs[0].u.mi.dy = dy;
        inputs[0].u.mi.mouseData = unchecked((uint)data);
        inputs[0].u.mi.dwFlags = flags;
        uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 1)
        {
            Log("SendInput mouse flags=0x" + flags.ToString("X4", CultureInfo.InvariantCulture) + " failed err=" + Marshal.GetLastWin32Error());
            return false;
        }
        return true;
    }

    // 鼠标按键的按下/抬起分开两条命令：接手页的拖拽是「按下 → 多次移动 → 抬起」，
    // drag/hold 是把整段路径压成一个请求，表达不了用户在中途改变方向。
    private static uint ButtonFlag(string button, bool up)
    {
        if (button == "right") return up ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_RIGHTDOWN;
        if (button == "middle") return up ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_MIDDLEDOWN;
        return up ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_LEFTDOWN;
    }

    private static bool SendKeyInput(int vk, bool up)
    {
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].u.ki.wVk = (ushort)vk;
        inputs[0].u.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != 1)
        {
            Log("SendInput key vk=" + vk.ToString(CultureInfo.InvariantCulture) + " up=" + (up ? "true" : "false") + " failed err=" + Marshal.GetLastWin32Error());
            return false;
        }
        return true;
    }

    // 先在目标点落光标再投递按下/抬起：按下发生在别处会让拖拽起点错位，
    // 抬起前不落光标则内容停在半路（SetCursorPos 会补齐中间的移动消息）。
    private static bool PressButton(string button, bool up, int x, int y)
    {
        if (x >= 0 && y >= 0 && !MoveTo(x, y)) return false;
        return SendMouseInput(ButtonFlag(button, up), 0, 0, 0);
    }

    // 相对移动：不带 ABSOLUTE 的 MOUSEEVENTF_MOVE 会过指针球度，位移未必等于数值，
    // 所以每步按虚拟屏边界判一次，出界就把光标钳到边界（clamped），后续步数照常投递。
    // 走相对位移：指针球度会把这个位移放大（实测 1.4~3.5 倍，取决于每步大小），
    // 所以每一步都读回光标，偏了就用 SetCursorPos 拉回名义点，终点才和 dx/dy 对得上
    private static bool MoveRelative(int dx, int dy, int steps, out bool clamped, out int corrections)
    {
        clamped = false;
        corrections = 0;
        if (steps < 1) steps = 1;
        int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int right = left + GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1;
        int bottom = top + GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1;
        POINT start;
        if (!GetCursorPos(out start)) return false;
        int doneX = 0, doneY = 0;
        for (int i = 0; i < steps; i++)
        {
            // 名义路径按整步累加，余数落在最后的步上
            int nominalX = start.X + (int)((long)dx * (i + 1) / steps);
            int nominalY = start.Y + (int)((long)dy * (i + 1) / steps);
            int wantX = nominalX < left ? left : (nominalX > right ? right : nominalX);
            int wantY = nominalY < top ? top : (nominalY > bottom ? bottom : nominalY);
            if (wantX != nominalX || wantY != nominalY) clamped = true;
            int stepX = wantX - start.X - doneX;
            int stepY = wantY - start.Y - doneY;
            doneX += stepX;
            doneY += stepY;
            if (stepX != 0 || stepY != 0)
            {
                if (!SendMouseInput(MOUSEEVENTF_MOVE, stepX, stepY, 0)) return false;
                POINT after;
                if (!GetCursorPos(out after)) return false;
                if (after.X != wantX || after.Y != wantY)
                {
                    corrections++;
                    if (!MoveTo(wantX, wantY)) return false;
                }
            }
            Thread.Sleep(4);
        }
        return true;
    }

    // mouseData 有符号：垂直滚轮正数向上，水平轮正数向右
    private static bool Wheel(int delta, bool horizontal)
    {
        return SendMouseInput(horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL, 0, 0, delta);
    }

    // 返回卡在哪一步，null 表示整段成功；任何退出路径都要松开左键，否则会话里残留按下状态
    private static string Drag(int x1, int y1, int x2, int y2, int steps, int holdMs)
    {
        if (!MoveTo(x1, y1)) return "cursor_failed";
        Thread.Sleep(30);
        if (!SendMouseInput(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)) return "press_failed";
        string stage = null;
        try
        {
            if (holdMs > 0) Thread.Sleep(holdMs);
            for (int i = 1; i <= steps; i++)
            {
                int x = x1 + (x2 - x1) * i / steps;
                int y = y1 + (y2 - y1) * i / steps;
                if (!MoveTo(x, y)) { stage = "move_failed"; break; }
                Thread.Sleep(8);
            }
        }
        finally
        {
            if (!SendMouseInput(MOUSEEVENTF_LEFTUP, 0, 0, 0) && stage == null) stage = "release_failed";
            PointerOverlay.SetPressed(false);
        }
        return stage;
    }

    // 修饰键正序按下 → 主键按下抬起 → 修饰键逆序抬起；中途失败也要把已按下的抬起，免得 Ctrl 粘住
    private static bool Chord(int[] modifiers, int vk)
    {
        bool ok = true;
        int pressed = 0;
        for (int i = 0; i < modifiers.Length; i++)
        {
            if (!SendKeyInput(modifiers[i], false)) { ok = false; break; }
            pressed++;
        }
        if (ok)
        {
            if (!SendKeyInput(vk, false)) ok = false;
            else
            {
                Thread.Sleep(20);
                if (!SendKeyInput(vk, true)) ok = false;
            }
        }
        for (int i = pressed - 1; i >= 0; i--)
        {
            if (!SendKeyInput(modifiers[i], true)) ok = false;
        }
        return ok;
    }

    private static bool Hold(int x, int y, int ms)
    {
        if (!MoveTo(x, y)) return false;
        Thread.Sleep(30);
        if (!SendMouseInput(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)) return false;
        bool released = false;
        try
        {
            Thread.Sleep(ms);
        }
        finally
        {
            released = SendMouseInput(MOUSEEVENTF_LEFTUP, 0, 0, 0);
            PointerOverlay.SetPressed(false);
        }
        return released;
    }

    // Field 只取到第一个逗号，数组字段要单独切；接受 [1,2] 与 "1,2" 两种写法
    private static int[] ParseIntArray(string json, string key)
    {
        string token = "\"" + key + "\"";
        int at = json.IndexOf(token, StringComparison.Ordinal);
        if (at < 0) return null;
        int colon = json.IndexOf(':', at + token.Length);
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
        if (i >= json.Length) return null;
        string body;
        if (json[i] == '[')
        {
            int close = json.IndexOf(']', i);
            if (close < 0) return null;
            body = json.Substring(i + 1, close - i - 1);
        }
        else if (json[i] == '"')
        {
            body = Json.Str(json, key);
            if (body == null) return null;
        }
        else
        {
            int stop = i;
            while (stop < json.Length && json[stop] != ',' && json[stop] != '}') stop++;
            body = json.Substring(i, stop - i);
        }
        var list = new List<int>();
        string[] parts = body.Split(',');
        for (int p = 0; p < parts.Length; p++)
        {
            int value;
            if (int.TryParse(parts[p].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out value) && value > 0 && value < 256)
                list.Add(value);
        }
        return list.ToArray();
    }

    private static string IntArrayJson(int[] values)
    {
        var sb = new StringBuilder("[");
        for (int i = 0; i < values.Length; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(values[i].ToString(CultureInfo.InvariantCulture));
        }
        return sb.Append(']').ToString();
    }
}
