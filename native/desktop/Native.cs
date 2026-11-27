// 主桌面 broker 用到的 Win32 声明。坐标一律是物理像素（进程按每显示器 DPI 感知启动）。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

internal static class Native
{
    public const int WM_MOUSEMOVE = 0x0200;
    public const int WM_LBUTTONDOWN = 0x0201;
    public const int WM_LBUTTONUP = 0x0202;
    public const int WM_MOUSEWHEEL = 0x020A;
    public const int WM_KEYDOWN = 0x0100;
    public const int WM_KEYUP = 0x0101;
    public const int WM_CHAR = 0x0102;
    public const int WM_ACTIVATE = 0x0006;

    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const int GA_ROOT = 2;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public int flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public int mouseData;
        public int flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    // ---- 合成指针 ----
    [StructLayout(LayoutKind.Sequential)]
    public struct POINTER_INFO
    {
        public int pointerType;
        public uint pointerId;
        public uint frameId;
        public uint pointerFlags;
        public IntPtr sourceDevice;
        public IntPtr hwndTarget;
        public POINT ptPixelLocation;
        public POINT ptHimetricLocation;
        public POINT ptPixelLocationRaw;
        public POINT ptHimetricLocationRaw;
        public uint dwTime;
        public uint historyCount;
        public int InputData;
        public uint dwKeyStates;
        public ulong PerformanceCount;
        public int ButtonChangeType;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINTER_PEN_INFO
    {
        public POINTER_INFO pointerInfo;
        public uint penFlags;
        public uint penMask;
        public uint pressure;
        public uint rotation;
        public int tiltX;
        public int tiltY;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINTER_TOUCH_INFO
    {
        public POINTER_INFO pointerInfo;
        public uint touchFlags;
        public uint touchMask;
        public RECT rcContact;
        public RECT rcContactRaw;
        public uint orientation;
        public uint pressure;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct POINTER_TYPE_INFO
    {
        [FieldOffset(0)] public int type;
        [FieldOffset(8)] public POINTER_PEN_INFO penInfo;
        [FieldOffset(8)] public POINTER_TOUCH_INFO touchInfo;
    }

    public const int PT_TOUCH = 2;
    public const int PT_PEN = 3;
    public const uint POINTER_FLAG_INRANGE = 0x00000002;
    public const uint POINTER_FLAG_INCONTACT = 0x00000004;
    public const uint POINTER_FLAG_PRIMARY = 0x00002000;
    public const uint POINTER_FLAG_DOWN = 0x00010000;
    public const uint POINTER_FLAG_UPDATE = 0x00020000;
    public const uint POINTER_FLAG_UP = 0x00040000;
    public const uint PEN_MASK_PRESSURE = 0x00000001;
    public const int POINTER_FEEDBACK_NONE = 3;

    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lparam);
    public delegate IntPtr HookProc(int code, IntPtr wparam, IntPtr lparam);
    public delegate IntPtr WndProc(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);

    public static long NowMs()
    {
        return (long)Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency;
    }

    public static void Sleep(int ms)
    {
        if (ms > 0) System.Threading.Thread.Sleep(ms);
    }

    public static RECT VirtualScreen()
    {
        RECT rect = new RECT();
        rect.Left = GetSystemMetrics(76);
        rect.Top = GetSystemMetrics(77);
        rect.Right = rect.Left + GetSystemMetrics(78);
        rect.Bottom = rect.Top + GetSystemMetrics(79);
        return rect;
    }

    public static RECT WindowRect(IntPtr hwnd)
    {
        RECT rect = new RECT();
        int hr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
        if (hr != 0)
        {
            if (!GetWindowRect(hwnd, out rect)) return new RECT();
        }
        return rect;
    }

    public static int WindowPid(IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return (int)pid;
    }

    /// <summary>点是否落在该窗口自己的矩形内（用 WindowFromPoint 判定，防止点到其他程序的窗口）。</summary>
    public static bool PointOnWindow(IntPtr hwnd, POINT point)
    {
        IntPtr under = WindowFromPoint(point);
        if (under == IntPtr.Zero) return false;
        return GetAncestor(under, GA_ROOT) == hwnd;
    }

    public static string ClassOf(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(256);
        GetClassName(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string TitleOf(IntPtr hwnd)
    {
        int length = GetWindowTextLength(hwnd);
        StringBuilder sb = new StringBuilder(length + 2);
        GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string ProcessOf(int pid)
    {
        try { return Process.GetProcessById(pid).ProcessName; }
        catch (Exception) { return ""; }
    }

    public static List<string> EnumerateWindows(int? pid, string classLike, string titleLike)
    {
        List<string> items = new List<string>();
        IntPtr foreground = GetForegroundWindow();
        EnumWindowsProc callback = delegate (IntPtr hwnd, IntPtr lparam)
        {
            if (!IsWindowVisible(hwnd)) return true;
            int windowPid = WindowPid(hwnd);
            int rid = IntegrityRid(windowPid);
            if (pid.HasValue && windowPid != pid.Value) return true;
            string cls = ClassOf(hwnd);
            if (classLike != null && cls.IndexOf(classLike, StringComparison.OrdinalIgnoreCase) < 0) return true;
            string title = TitleOf(hwnd);
            if (titleLike != null && title.IndexOf(titleLike, StringComparison.OrdinalIgnoreCase) < 0) return true;
            if (title.Length == 0 && cls != "Shell_TrayWnd") return true;
            RECT frame = WindowRect(hwnd);
            RECT client;
            POINT origin = new POINT();
            GetClientRect(hwnd, out client);
            ClientToScreen(hwnd, ref origin);
            StringBuilder sb = new StringBuilder();
            sb.Append('{');
            sb.Append("\"hwnd\":").Append(hwnd.ToInt64());
            sb.Append(",\"pid\":").Append(windowPid);
            sb.Append(",\"process\":\"").Append(Json.Escape(ProcessOf(windowPid))).Append('"');
            sb.Append(",\"class\":\"").Append(Json.Escape(cls)).Append('"');
            sb.Append(",\"title\":\"").Append(Json.Escape(title)).Append('"');
            sb.Append(",\"frame\":[").Append(frame.Left).Append(',').Append(frame.Top).Append(',')
                .Append(frame.Right).Append(',').Append(frame.Bottom).Append(']');
            sb.Append(",\"client\":[").Append(origin.X).Append(',').Append(origin.Y).Append(',')
                .Append(client.Right - client.Left).Append(',').Append(client.Bottom - client.Top).Append(']');
            sb.Append(",\"foreground\":").Append(foreground == hwnd ? "true" : "false");
            sb.Append(",\"minimized\":").Append(IsIconic(hwnd) ? "true" : "false");
            sb.Append(",\"elevated\":").Append(rid < 0 || rid >= 0x3000 ? "true" : "false");
            sb.Append(",\"il\":\"").Append(IntegrityName(rid)).Append('"');
            sb.Append('}');
            items.Add(sb.ToString());
            return true;
        };
        EnumWindows(callback, IntPtr.Zero);
        return items;
    }

    /// <summary>目标进程完整性级别高于本进程时，注入与 UIA 都会撞墙，枚举里先把这件事标出来。</summary>
    public static bool IsElevatedProcess(int pid)
    {
        int rid = IntegrityRid(pid);
        // 读不到就按「高」报：宁可让用户多看一眼，也不要漏掉一个碰不到的目标
        return rid < 0 || rid >= 0x3000;
    }

    /// <summary>进程令牌的完整性级别 RID，读不到回 -1。0x1000 Low、0x2000 Medium、0x3000 High、0x4000 System。</summary>
    public static int IntegrityRid(int pid)
    {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return -1;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 0x0008, out token)) return -1;
            try { return TokenRid(token); }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
    }

    /// <summary>本进程自己的完整性级别：判断目标是不是「比我高」的基准。</summary>
    public static int OwnIntegrityRid()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token)) return -1;
        try { return TokenRid(token); }
        finally { CloseHandle(token); }
    }

    /// <summary>完整性级别的短名，给回包与日志用。</summary>
    public static string IntegrityName(int rid)
    {
        if (rid < 0) return "unknown";
        if (rid >= 0x4000) return "system";
        if (rid >= 0x3000) return "high";
        if (rid >= 0x2000) return "medium";
        if (rid >= 0x1000) return "low";
        return "untrusted";
    }

    /// <summary>从令牌里读完整性级别 RID（TokenIntegrityLevel 的 SID 末位）。</summary>
    private static int TokenRid(IntPtr token)
    {
        int size;
        GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
        if (size <= 0) return -1;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!GetTokenInformation(token, 25, buffer, size, out size)) return -1;
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            int count = Marshal.ReadByte(sid, 1);
            return Marshal.ReadInt32(sid, 8 + (count - 1) * 4);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    /// <summary>给当前进程令牌打开一个特权。提权 broker 给管道打 Medium 标签要 SeSecurityPrivilege。</summary>
    public static bool EnablePrivilege(string name)
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0028 /* QUERY|ADJUST_PRIVILEGES */, out token)) return false;
        try
        {
            LUID luid;
            if (!LookupPrivilegeValueW(null, name, out luid)) return false;
            TOKEN_PRIVILEGES privileges = new TOKEN_PRIVILEGES();
            privileges.Count = 1;
            privileges.Luid = luid;
            privileges.Attributes = 0x00000002; // SE_PRIVILEGE_ENABLED
            // 令牌里没有这个特权时 AdjustTokenPrivileges 仍回 TRUE，只是留下 1300；所以要看最后一个错误
            if (!AdjustTokenPrivileges(token, false, ref privileges, 0, IntPtr.Zero, IntPtr.Zero)) return false;
            return Marshal.GetLastWin32Error() == 0;
        }
        finally { CloseHandle(token); }
    }

    /// <summary>
    /// 走 UAC 起一个提权进程。用户点了「否」或没有管理员权限时拿不到 High，错误码是 1223。
    /// 这里不等待进程：broker 起来后会自己连固定管道，调用方用管道当就绪信号。
    /// </summary>
    public static bool ShellExecuteElevated(string file, string parameters, out int error)
    {
        error = 0;
        SHELLEXECUTEINFO info = new SHELLEXECUTEINFO();
        info.cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO));
        info.fMask = 0x00000040; // SEE_MASK_NOCLOSEPROCESS
        info.lpVerb = "runas";
        info.lpFile = file;
        info.lpParameters = parameters;
        info.nShow = 0; // 常驻后台件，界面只有提示牌
        if (!ShellExecuteExW(ref info))
        {
            error = Marshal.GetLastWin32Error();
            return false;
        }
        if (info.hProcess != IntPtr.Zero) CloseHandle(info.hProcess);
        return true;
    }

    public static bool SetCursorPos(int x, int y)
    {
        return SetCursorPosDll(x, y);
    }

    public static void MouseEvent(uint flags, int dx, int dy, int data)
    {
        INPUT input = new INPUT();
        input.type = 0;
        input.u.mi.dx = dx;
        input.u.mi.dy = dy;
        input.u.mi.mouseData = (uint)data;
        input.u.mi.dwFlags = flags;
        INPUT[] array = new INPUT[] { input };
        SendInput(1, array, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SendKey(int vk, bool up)
    {
        INPUT input = new INPUT();
        input.type = 1;
        input.u.ki.wVk = (ushort)vk;
        input.u.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        INPUT[] array = new INPUT[] { input };
        SendInput(1, array, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SendUnicodeText(string text)
    {
        for (int i = 0; i < text.Length; i++)
        {
            INPUT down = new INPUT();
            down.type = 1;
            down.u.ki.wScan = text[i];
            down.u.ki.dwFlags = KEYEVENTF_UNICODE;
            INPUT up = new INPUT();
            up.type = 1;
            up.u.ki.wScan = text[i];
            up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            INPUT[] array = new INPUT[] { down, up };
            SendInput(2, array, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    public static extern IntPtr GetThreadDpiAwarenessContext();

    [DllImport("user32.dll")]
    public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hwnd);

    /// <summary>本进程的 DPI 感知级别：0=不感知 1=系统 2=每显示器（排障用）。</summary>
    public static int DpiAwareness()
    {
        try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); }
        catch (Exception) { return -1; }
    }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool attachFlag);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO info);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    /// <summary>SetWindowPos 的参考位置与标志：只抬 Z 序，不激活、不移动。</summary>
    public static readonly IntPtr HWND_TOP = IntPtr.Zero;

    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint FLASHW_TRAY = 0x00000002;
    public const uint FLASHW_TIMERNOFG = 0x0000000C;

    [StructLayout(LayoutKind.Sequential)]
    public struct FLASHWINFO
    {
        public int Size;
        public IntPtr Hwnd;
        public uint Flags;
        public uint Count;
        public uint Timeout;
    }
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hwnd, ref POINT point);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, int flags);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lparam);
    [DllImport("user32.dll", EntryPoint = "SetCursorPos")] private static extern bool SetCursorPosDll(int x, int y);
    [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] public static extern IntPtr SetWindowsHookEx(int id, HookProc callback, IntPtr module, uint threadId);
    [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG message, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG message);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG message);
    [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out RECT value, int size);
    [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] public static extern IntPtr CreateSyntheticPointerDevice(int pointerType, uint maxCount, int mode);
    [DllImport("user32.dll")] public static extern bool InjectSyntheticPointerInput(IntPtr device, POINTER_TYPE_INFO[] pointerInfo, uint count);
    [DllImport("user32.dll")] public static extern void DestroySyntheticPointerDevice(IntPtr device);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES privileges, int length, IntPtr previous, IntPtr returnedLength);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool LookupPrivilegeValueW(string system, string name, out LUID luid);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ShellExecuteExW(ref SHELLEXECUTEINFO info);

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID
    {
        public int LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_PRIVILEGES
    {
        public int Count;
        public LUID Luid;
        public int Attributes;
    }

    /// <summary>SHELLEXECUTEINFOW 的字段顺序不能动：cbSize 与它一起交给 ShellExecuteExW。</summary>
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHELLEXECUTEINFO
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        public string lpVerb;
        public string lpFile;
        public string lpParameters;
        public string lpDirectory;
        public int nShow;
        public IntPtr hInstApp;
        public IntPtr lpIDList;
        public string lpClass;
        public IntPtr hkeyClass;
        public uint dwHotKey;
        public IntPtr hIcon;
        public IntPtr hProcess;
    }
}