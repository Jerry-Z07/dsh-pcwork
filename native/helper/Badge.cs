// 独立桌面状态牌：常驻在子会话右上角，写清这块桌面归谁、开了多久、什么时候自动关闭，
// 并且让用户当场把它关掉（两步确认）。
//
// 与主桌面那块牌（native/desktop/Hud.cs）的取舍不同，这里记两条底线：
//   1. 用户在子会话里，牌子必须看得见、点得着：牌体命中穿透，只有按钮窗口吃点击。
//      代价是 agent 的合成点击也能落到按钮上。helper 每次合成输入都记时间戳，
//      1 秒内到达按钮的点击一律丢弃，且关掉还要再过一步确认。
//   2. 宿主可能先走：确认之后 6 秒没等到宿主接手，自己注销会话，把全局名额还回去。
//
// 宿主每 3 秒推一次状态（helper 的 hud 命令），牌面按秒自己走表；宿主离线时牌子上写明。
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;

internal static class SessionBadge
{
    private const int WM_APP_SYNC = 0x8000 + 8;
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_EX_TOPMOST = 0x00000008;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private const int SW_SHOWNOACTIVATE = 4;
    private const int SW_HIDE = 0;
    private const int MONITOR_DEFAULTTONEAREST = 0x00000002;
    private const int WM_TIMER = 0x0113;
    private const int WM_PAINT = 0x000F;
    private const int WM_DISPLAYCHANGE = 0x007E;
    private const int WM_MOUSEMOVE = 0x0200;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_MOUSELEAVE = 0x02A3;
    private const int WM_SETCURSOR = 0x0020;
    private const uint TME_LEAVE = 0x00000002;
    private static readonly IntPtr IDC_HAND = new IntPtr(32649);

    // 逻辑尺寸（96 DPI 下）：牌面 440×86，按钮条挂在牌面下沿，一个 88×34，确认态两个
    private const int BaseWidth = 440;
    private const int BaseHeight = 86;
    private const int BaseButtonWidth = 88;
    private const int BaseButtonHeight = 34;
    private const int BaseButtonGap = 8;
    private const int Margin = 14;

    // 牌面多久没收到宿主推送就认它离线：宿主每 3 秒推一次，这里留两轮余量
    private const int HostSilentMs = 15000;
    // 刚起来还没收到第一次推送时，先等这么久再写「宿主离线」
    private const int FirstPushGraceMs = 10000;
    // 让用户看清「这是关掉整块桌面」的时间，过时自动回到常态
    private const int ConfirmWindowMs = 10000;
    // 确认后等宿主接手的宽限：宿主 3 秒内能看到请求，再留一次完整收尾的时间
    private const int SelfCloseGraceMs = 6000;
    // 宿主已经回话说它在关：给它整个 sessionLogoffWaitMs 再多一点
    private const int HostCloseGraceMs = 20000;

    private enum Mode
    {
        Idle,
        Confirm,
        Closing
    }

    private static readonly object Sync = new object();
    private static bool _started;
    private static IntPtr _hwnd;
    private static IntPtr _btnHwnd;
    private static Thread _thread;
    private static WndProcDelegate _proc;
    private static WndProcDelegate _btnProc;
    private static float _scale = 1f;
    private static int _width = BaseWidth;
    private static int _height = BaseHeight;
    private static bool _shown;
    private static int _lastError;

    private static Mode _mode = Mode.Idle;
    private static string _owner = "";
    private static int _ageMs;
    private static int _idleMs;
    private static bool _autoClose = true;
    private static int _closeInMs;
    private static int _waiting;
    private static bool _busy;
    private static long _lastPushTicks;
    private static long _startedTicks;
    private static long _confirmUntilTicks;
    private static long _closeDeadlineTicks;
    private static bool _closeRequested;
    private static bool _selfCloseFired;

    private static long _lastSyntheticTicks;
    private static int _hover = -1;
    private static int _btnCount = 1;
    private static int _btnBarWidth = BaseButtonWidth;
    private static int _btnBarHeight = BaseButtonHeight;
    private static RECT _rectFirst;
    private static RECT _rectSecond;

    /// <summary>确认关闭后由牌子自己注销会话。宿主先接手的话不会走到这里。</summary>
    internal static Action SelfClose;

    private delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEX
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PAINTSTRUCT
    {
        public IntPtr hdc;
        public bool fErase;
        public RECT rcPaint;
        public bool fRestore;
        public bool fIncUpdate;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)]
        public byte[] rgbReserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRACKMOUSEEVENT
    {
        public uint cbSize;
        public uint dwFlags;
        public IntPtr hwndTrack;
        public uint dwHoverTime;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern ushort RegisterClassEx(ref WNDCLASSEX clasp);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowEx(int exStyle, string className, string windowName, int style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

    [DllImport("user32.dll")]
    private static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern IntPtr BeginPaint(IntPtr hwnd, out PAINTSTRUCT paint);

    [DllImport("user32.dll")]
    private static extern bool EndPaint(IntPtr hwnd, ref PAINTSTRUCT paint);

    [DllImport("user32.dll")]
    private static extern bool InvalidateRect(IntPtr hwnd, IntPtr rect, bool erase);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hwnd, int cmd);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG msg, IntPtr hwnd, uint filterMin, uint filterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

    [DllImport("user32.dll")]
    private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool SetTimer(IntPtr hwnd, IntPtr id, uint elapse, IntPtr proc);

    [DllImport("user32.dll")]
    private static extern bool KillTimer(IntPtr hwnd, IntPtr id);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr LoadCursorW(IntPtr instance, IntPtr name);

    [DllImport("user32.dll")]
    private static extern IntPtr SetCursor(IntPtr cursor);

    [DllImport("user32.dll")]
    private static extern bool TrackMouseEvent(ref TRACKMOUSEEVENT track);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string name);

    private static int Px(int value)
    {
        return (int)Math.Round(value * _scale);
    }

    private static RECT NewRect(int left, int top, int width, int height)
    {
        RECT rect;
        rect.Left = left;
        rect.Top = top;
        rect.Right = left + width;
        rect.Bottom = top + height;
        return rect;
    }

    /// <summary>把一句话压平：牌面上只给一行，超长截断加省略号。</summary>
    private static string OneLine(string text, int max)
    {
        if (string.IsNullOrEmpty(text)) return "";
        string flat = text.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Trim();
        while (flat.Contains("  ")) flat = flat.Replace("  ", " ");
        if (flat.Length <= max) return flat;
        return flat.Substring(0, max - 1) + "…";
    }

    /// <summary>时长只留两级单位：1 小时 3 分 / 12 分 34 秒 / 42 秒。</summary>
    private static string Duration(long ms)
    {
        if (ms < 0) ms = 0;
        long seconds = ms / 1000;
        if (seconds < 60) return seconds + " 秒";
        long minutes = seconds / 60;
        if (minutes < 60) return minutes + " 分 " + (seconds % 60) + " 秒";
        long hours = minutes / 60;
        return hours + " 小时 " + (minutes % 60) + " 分";
    }

    /// <summary>把「还剩多少毫秒」写成墙上的钟点，用户对着挂钟看就行。</summary>
    private static string Clock(int ms)
    {
        DateTime at = DateTime.Now.AddMilliseconds(ms < 0 ? 0 : ms);
        return at.ToString("HH:mm");
    }

    /// <summary>起一次 UI 线程。重复调用无副作用。</summary>
    internal static void Start()
    {
        lock (Sync)
        {
            if (_started) return;
            _started = true;
            _startedTicks = DateTime.UtcNow.Ticks;
        }
        _thread = new Thread(Pump);
        _thread.IsBackground = true;
        _thread.Name = "pcwork-badge";
        _thread.Start();
    }

    private static void Pump()
    {
        _proc = WndProc;
        WNDCLASSEX clasp = new WNDCLASSEX();
        clasp.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        clasp.style = 0;
        clasp.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_proc);
        clasp.lpszClassName = "PcworkBadgeWindow";
        clasp.hInstance = GetModuleHandleW(null);
        try
        {
            if (RegisterClassEx(ref clasp) == 0) _lastError = Marshal.GetLastWin32Error();
        }
        catch (Exception ex) { _lastError = ex.HResult; }

        int exStyle = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        _hwnd = CreateWindowEx(exStyle, "PcworkBadgeWindow", "PCWork", WS_POPUP, 0, 0, _width, _height,
            IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
        if (_hwnd == IntPtr.Zero)
        {
            _lastError = Marshal.GetLastWin32Error();
            return;
        }

        // 按钮条单独一个窗口：牌体必须保持穿透，只有这块小条吃点击，
        // 而且要能拿到鼠标消息，所以不能带 WS_EX_TRANSPARENT。
        _btnProc = ButtonProc;
        WNDCLASSEX btnClass = new WNDCLASSEX();
        btnClass.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        btnClass.style = 0;
        btnClass.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_btnProc);
        btnClass.lpszClassName = "PcworkBadgeButtons";
        btnClass.hInstance = GetModuleHandleW(null);
        try
        {
            if (RegisterClassEx(ref btnClass) == 0) _lastError = Marshal.GetLastWin32Error();
        }
        catch (Exception ex) { _lastError = ex.HResult; }
        int btnExStyle = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        _btnHwnd = CreateWindowEx(btnExStyle, "PcworkBadgeButtons", "PCWork", WS_POPUP, 0, 0,
            _btnBarWidth, _btnBarHeight, IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
        if (_btnHwnd == IntPtr.Zero) _lastError = Marshal.GetLastWin32Error();

        Place(_hwnd);
        ShowWindow(_hwnd, SW_SHOWNOACTIVATE);
        lock (Sync) { _shown = true; }
        PlaceButtons();
        InvalidateRect(_hwnd, IntPtr.Zero, false);
        SetTimer(_hwnd, new IntPtr(1), 1000, IntPtr.Zero);

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    private static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_TIMER) { OnTick(hwnd); return IntPtr.Zero; }
        if (msg == WM_PAINT)
        {
            PAINTSTRUCT ps;
            IntPtr hdc = BeginPaint(hwnd, out ps);
            Paint(hwnd, hdc);
            EndPaint(hwnd, ref ps);
            return IntPtr.Zero;
        }
        if (msg == WM_DISPLAYCHANGE) { Place(hwnd); SyncButtons(); return IntPtr.Zero; }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    /// <summary>每秒一次：推进确认超时、关闭截止，再按新的钟点重画。</summary>
    private static void OnTick(IntPtr hwnd)
    {
        long now = DateTime.UtcNow.Ticks;
        bool revert = false;
        bool selfClose = false;
        lock (Sync)
        {
            if (_mode == Mode.Confirm && now >= _confirmUntilTicks)
            {
                _mode = Mode.Idle;
                revert = true;
            }
            if (_mode == Mode.Closing && !_selfCloseFired && now >= _closeDeadlineTicks)
            {
                _selfCloseFired = true;
                selfClose = true;
            }
        }
        if (revert)
        {
            HelperStub.Log("badge: 确认超时，恢复常态");
            SyncButtons();
        }
        if (selfClose) SelfCloseNow();
        InvalidateRect(hwnd, IntPtr.Zero, false);
    }

    private static void SelfCloseNow()
    {
        HelperStub.Log("badge: 到点还没关掉，自己注销会话");
        Action close = SelfClose;
        if (close == null) return;
        ThreadPool.QueueUserWorkItem(delegate (object state)
        {
            bool ok = false;
            try
            {
                close();
                ok = true;
            }
            catch (Exception ex)
            {
                HelperStub.Log("badge: 自注销失败 " + ex.GetType().Name);
            }
            if (!ok)
            {
                // 注销调用失败就隔 5 秒再试：牌子上还写着「正在关闭」，不能就这么卡住
                lock (Sync)
                {
                    _selfCloseFired = false;
                    _closeDeadlineTicks = DateTime.UtcNow.Ticks + 5 * TimeSpan.TicksPerSecond;
                }
            }
        });
    }

    private static void Paint(IntPtr hwnd, IntPtr hdc)
    {
        string title;
        string note;
        string hint;
        Color accent;
        int width;
        int height;
        lock (Sync)
        {
            width = _width;
            height = _height;
            accent = _mode == Mode.Confirm ? Color.FromArgb(0xE0, 0x8C, 0x2A)
                : _mode == Mode.Closing ? Color.FromArgb(0x3C, 0x9E, 0x5F)
                : Color.FromArgb(0x2F, 0x7D, 0xE1);
            BuildText(DateTime.UtcNow.Ticks, out title, out note, out hint);
        }

        // 先画到内存位图再整块拷到窗口：PrintWindow 会在任意时刻抓帧，
        // 直接往窗口 DC 上清屏重画会被抓到半截（独立桌面右上角的状态牌看起来在闪）。
        using (Bitmap buffer = new Bitmap(Math.Max(width, 1), Math.Max(height, 1)))
        {
            using (Graphics g = Graphics.FromImage(buffer))
            {
                // 明确网格对齐的 ClearType：默认的 AntiAlias 在深色底上笔画发灰
                g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.FromArgb(24, 26, 30));
                using (SolidBrush bar = new SolidBrush(accent))
                    g.FillRectangle(bar, 0, 0, Px(4), height);
                using (Pen edge = new Pen(Color.FromArgb(58, 62, 70)))
                    g.DrawRectangle(edge, 0, 0, width - 1, height - 1);
                using (Font font = new Font("Microsoft YaHei UI", Px(17), FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush ink = new SolidBrush(Color.FromArgb(0xFA, 0xFB, 0xFC)))
                    g.DrawString(title, font, ink, Px(Margin), Px(7));
                bool hasNote = note != null && note.Length > 0;
                if (hasNote)
                {
                    using (Font font = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel))
                    using (SolidBrush ask = new SolidBrush(Color.FromArgb(0xE8, 0xED, 0xF5)))
                        g.DrawString(note, font, ask, Px(Margin), Px(32));
                }
                if (hint != null && hint.Length > 0)
                {
                    using (Font font = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel))
                    using (SolidBrush dim = new SolidBrush(Color.FromArgb(0xC2, 0xC8, 0xD2)))
                        g.DrawString(hint, font, dim, Px(Margin), Px(hasNote ? 56 : 34));
                }
            }
            using (Graphics target = Graphics.FromHdc(hdc))
                target.DrawImageUnscaled(buffer, 0, 0);
        }
    }

    /// <summary>按当前状态组织三行字。调用方持锁。</summary>
    private static void BuildText(long now, out string title, out string note, out string hint)
    {
        title = "PCWork 独立桌面";
        note = "";
        hint = "";
        if (_mode == Mode.Closing)
        {
            title = "正在关闭独立桌面";
            note = "窗口会在几秒内断开";
            hint = "不用再操作，桌面会自己注销";
            return;
        }
        if (_mode == Mode.Confirm)
        {
            long left = (_confirmUntilTicks - now) / TimeSpan.TicksPerSecond;
            title = "确认关闭独立桌面？";
            note = "所有程序会关闭，桌面连接会断开";
            hint = "还有 " + Math.Max(left, 0) + " 秒，不确认就继续用";
            return;
        }

        bool everPushed = _lastPushTicks != 0;
        bool silent = everPushed
            ? (now - _lastPushTicks) > HostSilentMs * TimeSpan.TicksPerMillisecond
            : (now - _startedTicks) > FirstPushGraceMs * TimeSpan.TicksPerMillisecond;
        if (!everPushed)
        {
            note = "正在连接 PCWork…";
            if (silent) hint = "可以点「关闭」关闭这块独立桌面";
            return;
        }
        if (silent)
        {
            // 推不上去时宿主可能只是在跑长命令：说「正在执行」比说「已断开」准
            title += _busy ? " · 正在执行" : " · PCWork 已断开";
            note = _owner.Length > 0
                ? _owner + " · 已开 " + Duration(_ageMs + (now - _lastPushTicks) / TimeSpan.TicksPerMillisecond)
                : _busy ? "宿主正在执行命令" : "PCWork 连接已断开";
            hint = _busy ? "执行结束后会刷新" : "可以点「关闭」关闭这块独立桌面";
            return;
        }

        long drift = (now - _lastPushTicks) / TimeSpan.TicksPerMillisecond;
        long idle = _idleMs + drift;
        note = (_owner.Length > 0 ? _owner + " 正在使用" : "正在使用") + " · 已开 " + Duration(_ageMs + drift);
        string close = !_autoClose ? "不自动关闭"
            : _closeInMs - drift <= 2000 ? "即将自动关闭"
            : Clock(_closeInMs - (int)drift) + " 自动关闭";
        hint = "空闲 " + Duration(idle) + " · " + close;
        if (_waiting > 0) hint += " · " + _waiting + " 个用户等待";
        note = OneLine(note, 30);
        hint = OneLine(hint, 30);
    }

    /// <summary>摆到会话右上角，尺寸按这块显示器的 DPI 现算。</summary>
    private static void Place(IntPtr self)
    {
        if (self == IntPtr.Zero) return;
        IntPtr monitor = MonitorFromWindow(self, MONITOR_DEFAULTTONEAREST);
        MONITORINFO info = new MONITORINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        int right = 1920;
        int top = 0;
        if (GetMonitorInfo(monitor, ref info))
        {
            right = info.rcWork.Right;
            top = info.rcWork.Top;
        }
        uint dpi = GetDpiForWindow(self);
        if (dpi != 0) _scale = dpi / 96f;
        lock (Sync)
        {
            _width = Px(BaseWidth);
            _height = Px(BaseHeight);
        }
        SetWindowPos(self, HWND_TOPMOST, right - _width - Px(24), top + Px(24), _width, _height,
            SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    /// <summary>按钮条贴在牌面下沿：常态一个「关闭」，确认态「取消」「确认关闭」，关闭中藏起来。</summary>
    private static void PlaceButtons()
    {
        IntPtr card = _hwnd;
        IntPtr btn = _btnHwnd;
        if (card == IntPtr.Zero || btn == IntPtr.Zero) return;
        RECT cardRect;
        if (!GetWindowRect(card, out cardRect)) return;
        int count;
        lock (Sync) { count = _mode == Mode.Confirm ? 2 : (_mode == Mode.Closing ? 0 : 1); }
        if (count == 0)
        {
            ShowWindow(btn, SW_HIDE);
            return;
        }
        uint dpi = GetDpiForWindow(btn);
        if (dpi != 0) _scale = dpi / 96f;
        int bw = Px(BaseButtonWidth);
        int bh = Px(BaseButtonHeight);
        int bar = count == 2 ? bw * 2 + Px(BaseButtonGap) : bw;
        lock (Sync)
        {
            _btnCount = count;
            _btnBarWidth = bar;
            _btnBarHeight = bh;
            _rectFirst = NewRect(0, 0, bw, bh);
            _rectSecond = count == 2 ? NewRect(bw + Px(BaseButtonGap), 0, bw, bh) : NewRect(0, 0, 0, 0);
        }
        SetWindowPos(btn, HWND_TOPMOST, cardRect.Right - bar, cardRect.Bottom + Px(8), bar, bh,
            SWP_NOACTIVATE | SWP_SHOWWINDOW);
        InvalidateRect(btn, IntPtr.Zero, false);
    }

    /// <summary>状态变了：按钮条重排，牌面重画。</summary>
    private static void SyncButtons()
    {
        IntPtr btn = _btnHwnd;
        if (btn != IntPtr.Zero) PostMessage(btn, WM_APP_SYNC, IntPtr.Zero, IntPtr.Zero);
        IntPtr card = _hwnd;
        if (card != IntPtr.Zero) InvalidateRect(card, IntPtr.Zero, false);
    }

    private static IntPtr ButtonProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_APP_SYNC)
        {
            PlaceButtons();
            return IntPtr.Zero;
        }
        if (msg == WM_PAINT)
        {
            PAINTSTRUCT ps;
            IntPtr hdc = BeginPaint(hwnd, out ps);
            PaintButtons(hwnd, hdc);
            EndPaint(hwnd, ref ps);
            return IntPtr.Zero;
        }
        if (msg == WM_MOUSEMOVE)
        {
            int hit = HitButton(lParam);
            bool changed;
            lock (Sync)
            {
                changed = hit != _hover;
                _hover = hit;
            }
            TRACKMOUSEEVENT track = new TRACKMOUSEEVENT();
            track.cbSize = (uint)Marshal.SizeOf(typeof(TRACKMOUSEEVENT));
            track.dwFlags = TME_LEAVE;
            track.hwndTrack = hwnd;
            TrackMouseEvent(ref track);
            if (changed) InvalidateRect(hwnd, IntPtr.Zero, false);
            return IntPtr.Zero;
        }
        if (msg == WM_MOUSELEAVE)
        {
            lock (Sync) { _hover = -1; }
            InvalidateRect(hwnd, IntPtr.Zero, false);
            return IntPtr.Zero;
        }
        if (msg == WM_SETCURSOR)
        {
            bool hot;
            lock (Sync) { hot = _hover >= 0; }
            if (hot)
            {
                SetCursor(LoadCursorW(IntPtr.Zero, IDC_HAND));
                return new IntPtr(1);
            }
            return DefWindowProc(hwnd, msg, wParam, lParam);
        }
        if (msg == WM_LBUTTONUP)
        {
            int hit = HitButton(lParam);
            if (hit < 0) return IntPtr.Zero;
            // agent 的合成点击也在同一块桌面上：刚有合成输入就一律不认，两步确认才轮到用户
            if (SyntheticRecently(1000))
            {
                HelperStub.Log("badge: 忽略合成点击 " + hit);
                return IntPtr.Zero;
            }
            OnButton(hit);
            return IntPtr.Zero;
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private static void PaintButtons(IntPtr hwnd, IntPtr hdc)
    {
        Mode mode;
        int count;
        int width;
        int height;
        RECT first;
        RECT second;
        int hover;
        lock (Sync)
        {
            mode = _mode;
            count = _btnCount;
            width = _btnBarWidth;
            height = _btnBarHeight;
            first = _rectFirst;
            second = _rectSecond;
            hover = _hover;
        }
        // 与牌面同一套双缓冲：按钮也挂在独立桌面里，PrintWindow 同样会抓到重绘中间态。
        using (Bitmap buffer = new Bitmap(Math.Max(width, 1), Math.Max(height, 1)))
        {
            using (Graphics g = Graphics.FromImage(buffer))
            {
                g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.FromArgb(24, 26, 30));
                using (Pen edge = new Pen(Color.FromArgb(58, 62, 70)))
                    g.DrawRectangle(edge, 0, 0, width - 1, height - 1);
                if (mode == Mode.Confirm && count == 2)
                {
                    DrawButton(g, first, "取消", hover == 0, 0);
                    DrawButton(g, second, "确认关闭", hover == 1, 2);
                }
                else
                {
                    DrawButton(g, first, "关闭", hover == 0, 1);
                }
            }
            using (Graphics target = Graphics.FromHdc(hdc))
                target.DrawImageUnscaled(buffer, 0, 0);
        }
    }

    /// <summary>按钮样式：0 次要、1 常规、2 危险（确认关闭）。</summary>
    private static void DrawButton(Graphics g, RECT rect, string text, bool hot, int kind)
    {
        Color fill = hot ? Color.FromArgb(0x3A, 0x44, 0x55) : Color.FromArgb(0x2C, 0x35, 0x44);
        Color edge = Color.FromArgb(0x2F, 0x7D, 0xE1);
        Color ink = Color.FromArgb(0xFA, 0xFB, 0xFC);
        if (kind == 0)
        {
            fill = hot ? Color.FromArgb(0x3A, 0x44, 0x55) : Color.FromArgb(0x25, 0x28, 0x2E);
            edge = Color.FromArgb(0x4A, 0x4F, 0x59);
            ink = Color.FromArgb(0xD0, 0xD6, 0xDF);
        }
        else if (kind == 2)
        {
            fill = hot ? Color.FromArgb(0x6A, 0x30, 0x30) : Color.FromArgb(0x4A, 0x26, 0x28);
            edge = Color.FromArgb(0xC0, 0x4B, 0x4B);
        }
        using (SolidBrush brush = new SolidBrush(fill))
            g.FillRectangle(brush, rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
        using (Pen pen = new Pen(edge))
            g.DrawRectangle(pen, rect.Left, rect.Top, rect.Right - rect.Left - 1, rect.Bottom - rect.Top - 1);
        using (Font font = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel))
        using (SolidBrush textBrush = new SolidBrush(ink))
        using (StringFormat format = new StringFormat())
        {
            format.Alignment = StringAlignment.Center;
            format.LineAlignment = StringAlignment.Center;
            g.DrawString(text, font, textBrush, new RectangleF(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top), format);
        }
    }

    private static int HitButton(IntPtr lParam)
    {
        int packed = lParam.ToInt32();
        int x = (short)(packed & 0xFFFF);
        int y = (short)((packed >> 16) & 0xFFFF);
        int count;
        RECT first;
        RECT second;
        lock (Sync)
        {
            count = _btnCount;
            first = _rectFirst;
            second = _rectSecond;
        }
        if (x >= first.Left && x < first.Right && y >= first.Top && y < first.Bottom) return 0;
        if (count == 2 && x >= second.Left && x < second.Right && y >= second.Top && y < second.Bottom) return 1;
        return -1;
    }

    /// <summary>按钮落下：常态第一次只进确认态，确认态再点「确认关闭」才真的关。</summary>
    private static void OnButton(int index)
    {
        long now = DateTime.UtcNow.Ticks;
        bool relayout = false;
        lock (Sync)
        {
            if (_mode == Mode.Idle && index == 0)
            {
                _mode = Mode.Confirm;
                _confirmUntilTicks = now + ConfirmWindowMs * TimeSpan.TicksPerMillisecond;
                relayout = true;
            }
            else if (_mode == Mode.Confirm && index == 0)
            {
                _mode = Mode.Idle;
                relayout = true;
            }
            else if (_mode == Mode.Confirm && index == 1)
            {
                _mode = Mode.Closing;
                _closeRequested = true;
                _selfCloseFired = false;
                _closeDeadlineTicks = now + SelfCloseGraceMs * TimeSpan.TicksPerMillisecond;
                relayout = true;
            }
        }
        if (!relayout) return;
        HelperStub.Log("badge: 按钮 " + index + " → " + ModeName());
        SyncButtons();
    }

    /// <summary>宿主推来的状态：每 3 秒一次，牌面自己按秒走表。</summary>
    internal static void Update(string owner, int ageMs, int idleMs, bool autoClose, int closeInMs, int waiting, bool closing, bool busy)
    {
        long now = DateTime.UtcNow.Ticks;
        bool relayout = false;
        lock (Sync)
        {
            _owner = owner ?? "";
            _ageMs = ageMs < 0 ? 0 : ageMs;
            _idleMs = idleMs < 0 ? 0 : idleMs;
            _autoClose = autoClose;
            _closeInMs = closeInMs < 0 ? 0 : closeInMs;
            _waiting = waiting < 0 ? 0 : waiting;
            _busy = busy;
            _lastPushTicks = now;
            if (closing)
            {
                // 宿主接手了：撤掉请求，把自注销的截止往后放，避免和它抢着注销
                _closeRequested = false;
                if (_mode != Mode.Closing)
                {
                    _mode = Mode.Closing;
                    _selfCloseFired = false;
                    relayout = true;
                }
                _closeDeadlineTicks = now + HostCloseGraceMs * TimeSpan.TicksPerMillisecond;
            }
            else if (_mode != Mode.Closing)
            {
                if (_mode != Mode.Idle)
                {
                    _mode = Mode.Idle;
                    relayout = true;
                }
            }
        }
        if (relayout) SyncButtons();
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) InvalidateRect(hwnd, IntPtr.Zero, false);
    }

    /// <summary>宿主取走「用户要求关闭」：读到就说明真要关，牌子自己不清零，等宿主推 closing 来收。</summary>
    internal static bool CloseRequested()
    {
        lock (Sync) { return _closeRequested; }
    }

    internal static bool Visible()
    {
        lock (Sync) { return _shown && _hwnd != IntPtr.Zero; }
    }

    internal static string ModeName()
    {
        lock (Sync)
        {
            return _mode == Mode.Confirm ? "confirm" : _mode == Mode.Closing ? "closing" : "idle";
        }
    }

    /// <summary>诊断用：牌子在不在、什么状态、窗口句柄与最后一次错误。</summary>
    internal static string InfoJson()
    {
        bool visible;
        string mode;
        string owner;
        bool requested;
        long hwnd;
        float scale;
        int error;
        lock (Sync)
        {
            visible = _shown && _hwnd != IntPtr.Zero;
            mode = _mode == Mode.Confirm ? "confirm" : _mode == Mode.Closing ? "closing" : "idle";
            owner = _owner;
            requested = _closeRequested;
            hwnd = _hwnd.ToInt64();
            scale = _scale;
            error = _lastError;
        }
        return "{\"visible\":" + (visible ? "true" : "false")
            + ",\"mode\":\"" + mode + "\""
            + ",\"owner\":\"" + (owner ?? "").Replace("\\", "\\\\").Replace("\"", "'") + "\""
            + ",\"closeRequested\":" + (requested ? "true" : "false")
            + ",\"hwnd\":" + hwnd
            + ",\"dpi\":" + (int)Math.Round(scale * 96)
            + ",\"error\":" + error
            + "}";
    }

    /// <summary>helper 每次合成输入都记一笔，按钮据此丢弃刚发生的合成点击。</summary>
    internal static void NoteSyntheticInput()
    {
        Interlocked.Exchange(ref _lastSyntheticTicks, DateTime.UtcNow.Ticks);
    }

    private static bool SyntheticRecently(int ms)
    {
        long last = Interlocked.Read(ref _lastSyntheticTicks);
        if (last == 0) return false;
        return (DateTime.UtcNow.Ticks - last) <= ms * TimeSpan.TicksPerMillisecond;
    }
}