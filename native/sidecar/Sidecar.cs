// PCWork 主机侧侧车：用 ATL AxWin 宿主 mstscax 建立 Windows 子会话，并把画面推成 MJPEG。
//
// 所有运行时参数都由插件侧的 Config 传进来，本文件不内置任何端口、路径、帧率、尺寸之类的运行期常量；
// 只有协议形态（JSON 行、HTTP 路由名）是固定的。
//
// 编译：csc /nologo /target:winexe /out:pcwork-sidecar.exe Sidecar.cs /r:System.Drawing.dll /r:System.Security.dll
// 协议：stdout 每行一个 JSON 事件；stdin 每行一个 JSON 命令；诊断信息走 stderr。
// 由 SYSTEM 服务以完整令牌投递时没有控制台：加 --ipc-port <port> [--ipc-token <nonce>]，
// 事件与命令改走宿主在 127.0.0.1 上监听的 TCP 连接（连不上就退 12）。
// 用 TCP 而不是命名管道：宿主是 Medium、侧车是 High，Node 建的管道 DACL 不接受跨完整性连接
// （实测 ERROR_ACCESS_DENIED），而回环 TCP 没有这层门。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class PcworkSidecar
{
    private const string AxWindowClass = "AtlAxWin100";
    // 多久没有快照就把抓帧缓冲还回去，单位毫秒
    private const int CaptureIdleReleaseMs = 60000;
    private static readonly Guid IidIMsTscAx = new Guid("8C11EFAE-92C3-11D1-BC1E-00C04FA31489");
    private static readonly Guid IidRdpClient7 = new Guid("B2A5B5CE-3461-444A-91D4-ADD26D070638");
    // IMsRdpClient9 才有 UpdateSessionDisplaySettings（slot 69）；Reconnect(width,height) 在 slot 66
    private static readonly Guid IidRdpClient9 = new Guid("28904001-04B6-436C-A55B-0AF1A0883DC9");

    // ---- 配置（全部来自命令行，插件侧的 Config 决定取值） ----
    private static int _desktopWidth;
    private static int _desktopHeight;
    // 跟随控制台时的宽度上限，0 表示不限制
    private static int _desktopMaxWidth;
    private static string _captureMode = "printwindow";
    private static string _dpiAwareness = "unaware";
    private static int _httpPort;
    private static int _connectTimeoutMs;
    private static int _sessionWaitMs;
    private static bool _resetSession;
    private static bool _keepSession;
    private static bool _windowAutoPark;
    private static int _logoffWaitMs;
    private static int _modeBeforeWidth;
    private static int _modeBeforeHeight;
    private static bool _modeCaptured;
    private static int _windowX;
    private static int _windowY;
    private static string _server;
    private static string _user;
    private static string _domain;
    private static string _clsid;
    private static string _logPath;
    private static bool _enableChildSessions;
    private static string _passwordMode = "none";
    private static string _passwordArg;
    private static string _password;
    private static int _ipcPort;
    private static string _ipcToken;

    // ---- 运行期状态 ----
    private static IntPtr _hwnd = IntPtr.Zero;
    // PCW_CHILD_HOST 实验用的父窗口句柄（控件宿主是父窗口下的 WS_CHILD 子窗口）
    private static IntPtr _hostParent = IntPtr.Zero;
    private static IntPtr _pAx = IntPtr.Zero;
    private static IntPtr _pClient9 = IntPtr.Zero;
    private static int _displayWidth;
    private static int _displayHeight;
    private static IntPtr _unk = IntPtr.Zero;
    private static object _ocx;
    // 建会话期间是否出现过「控件已连接」：用来区分传输层没通与协商阶段断开
    private static bool _sawConnected;
    // 宿主通过 diag 命令按需索要一次即时状态快照
    private static volatile bool _diagRequested;
    // 最近一帧原始像素：快照请求时现抓一帧，后台不再按帧率轮转
    private static byte[] _rawFront;
    private static byte[] _rawBack;
    private static int _rawWidth;
    private static int _rawHeight;
    private static int _frameWidth;
    private static int _frameHeight;
    private static long _frameCount;
    // 最后一次抓帧的时刻（Environment.TickCount），空闲释放缓冲用
    private static int _lastCaptureTick;
    private static double _captureMs;
    private static double _encodeMs;
    // 复用抓帧缓冲：每帧新建 Bitmap 会让 PrintWindow 越来越慢
    private static Bitmap _frameBuffer;
    // 复用快照缓冲：IPC 快照与 /shot.png 共用，避免每次请求分配一张位图
    private static readonly object PngGate = new object();
    private static Bitmap _pngBitmap;
    private static MemoryStream _pngStream;
    private static uint _sessionId;
    // 子会话收尾：注销请求只发一次，之后只在主线程轮询结果
    private static bool _sessionShutdown;
    private static uint _logoffTarget;
    private static bool _logoffRequested;
    // 连线前已经存在的子会话号：名额被别的程序占着时，收尾不能去注销它
    private static uint _preexistingSessionId;
    private static int _actualPort;
    // 预览 HTTP 的访问令牌：只经 ready 事件交给宿主，本机其他进程拿不到
    private static string _previewToken;
    private static volatile bool _closing;

    // 服务投递模式下的双工通道（没有控制台，stdin/stdout 不可用）
    private static TcpClient _ipcClient;
    private static Stream _ipcStream;
    private static StreamWriter _ipcWriter;
    private static readonly object FrameGate = new object();
    private static readonly object OutGate = new object();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int needed);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetThreadDesktop(int threadId);

    [DllImport("kernel32.dll")]
    private static extern int GetCurrentThreadId();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool GetUserObjectInformationW(IntPtr handle, int index, IntPtr info, int length, out int needed);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryW(string path);

    [DllImport("atl100.dll", CharSet = CharSet.Unicode)]
    private static extern bool AtlAxWinInit();

    [DllImport("atl100.dll", CharSet = CharSet.Unicode)]
    private static extern int AtlAxGetControl(IntPtr hWnd, out IntPtr ppUnk);

    // 建影子会话前先拿一个「会话电源请求」，这里用等价的 SetThreadExecutionState 验证，
    // 判定它是否是控件选择子会话传输的前置条件。
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint flags);

    [DllImport("ole32.dll")]
    private static extern int CoCreateInstance(ref Guid clsid, IntPtr pUnkOuter, uint dwClsContext,
        ref Guid riid, out IntPtr ppv);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName,
        uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

    // 分层窗口 + 常量 alpha：alpha=0 时 DWM 照常合成，PrintWindow(PW_RENDERFULLCONTENT) 仍能拿到
    // 控件内容，但屏幕上完全不可见。停泊压边那条线也就不必让用户看到。
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetLayeredWindowAttributes(IntPtr hWnd, int colorKey, byte alpha, int flags);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string name);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PeekMessageW(out MSG msg, IntPtr hWnd, uint min, uint max, uint remove);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DispatchMessageW(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

    // DPI 感知必须先于任何窗口创建：非感知进程在 150% 缩放下用虚拟坐标建窗，
    // PrintWindow 又会按目标 DC 的 DPI 把画面缩回虚拟尺寸，抓帧只填左上角。
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);

    private const uint SRCCOPY = 0x00CC0020;

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr hwnd, out RECT rect);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSEnableChildSessions(bool enable);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSIsChildSessionsEnabled(out bool enabled);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSGetChildSessionId(out uint sessionId);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSLogoffSession(IntPtr server, uint sessionId, bool wait);

    // 子会话传输创建（winsta.dll 未文档化导出）。只在 PCW_PROBE_CT=1 的诊断路径里调用，
    // 用来判断 termsrv 是否拒绝本进程的传输创建请求。
    [DllImport("winsta.dll", SetLastError = true, EntryPoint = "WinStationCreateChildSessionTransport")]
    private static extern bool WinStationCreateChildSessionTransport(out IntPtr handle, out uint sessionId);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQuerySessionInformationW(IntPtr server, uint sessionId, int infoClass,
        out IntPtr buffer, out uint bytesReturned);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr buffer);

    [DllImport("wtsapi32.dll")]
    private static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr sessions, out int count);

    /// <summary>WTS_SESSION_INFO：枚举时按数组连续排布，步长必须用 Marshal.SizeOf 算，不能靠字段手工累加。</summary>
    [StructLayout(LayoutKind.Sequential)]
    private struct WTS_SESSION_INFO
    {
        public int SessionId;
        public IntPtr pWinStationName;
        public int State;
    }

    private const int WTSUserName = 5;

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplaySettingsW(string deviceName, int modeNum, ref DEVMODE devMode);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int ChangeDisplaySettingsExW(string deviceName, ref DEVMODE devMode, IntPtr hwnd, uint flags, IntPtr param);

    /// <summary>DEVMODEW：字段顺序与大小必须和 Win32 一致，否则 EnumDisplaySettings 会写坏栈。</summary>
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DEVMODE
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public int dmDisplayOrientation;
        public int dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel;
        public int dmPelsWidth;
        public int dmPelsHeight;
        public int dmDisplayFlags;
        public int dmDisplayFrequency;
        public int dmICMMethod;
        public int dmICMIntent;
        public int dmMediaType;
        public int dmDitherType;
        public int dmReserved1;
        public int dmReserved2;
        public int dmPanningWidth;
        public int dmPanningHeight;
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
    private struct RECT
    {
        public int Left, Top, Right, Bottom;
    }

    // ---------------- 输出 ----------------
    /// <summary>当前进程窗口站名字；查不到返回 '?'。</summary>
    private static string WindowStationName()
    {
        return UserObjectName(GetProcessWindowStation());
    }

    /// <summary>当前线程桌面名字；查不到返回 '?'。</summary>
    private static string DesktopName()
    {
        return UserObjectName(GetThreadDesktop(GetCurrentThreadId()));
    }

    private static string UserObjectName(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return "?";
        int needed;
        // UOI_NAME = 2
        if (!GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out needed) && needed <= 0)
            return "?";
        IntPtr buffer = Marshal.AllocHGlobal(needed + 4);
        try
        {
            if (!GetUserObjectInformationW(handle, 2, buffer, needed, out needed)) return "?";
            return Marshal.PtrToStringUni(buffer) ?? "?";
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    /// <summary>令牌关键字段，用来判断「同是 High，为什么行为不同」。</summary>
    private static string TokenFacts()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return "token=?";
        try
        {
            int len;
            GetTokenInformation(token, 10 /*TokenStatistics*/, IntPtr.Zero, 0, out len);
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 10, buffer, len, out len)) return "token=?";
                // TOKEN_STATISTICS: LUID TokenId(8) LUID AuthenticationId(8) LARGE_INTEGER ExpirationTime(8)
                //   TOKEN_TYPE TokenType(4) SECURITY_IMPERSONATION_LEVEL ImpersonationLevel(4)
                //   DWORD DynamicCharged(4) DWORD DynamicAvailable(4) DWORD GroupCount(4) DWORD PrivilegeCount(4) LUID ModifiedId(8)
                long tokenId = Marshal.ReadInt64(buffer, 0);
                long authId = Marshal.ReadInt64(buffer, 8);
                return "authId=" + authId.ToString("x") + " tokenId=" + tokenId.ToString("x")
                    + " il=" + TokenIntegrity()
                    + " session=" + Process.GetCurrentProcess().SessionId;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    /// <summary>
    /// 当前进程令牌的完整性级别。同一份侧车代码在不同投递方式下的唯一已知差异就是它，
    /// 日志里必须有，否则事后只能靠猜（服务投递 vs 本地直起曾经都是 High 却行为不同）。
    /// </summary>
    private static string TokenIntegrity()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return "?";
        try
        {
            int len;
            GetTokenInformation(token, 25 /*TokenIntegrityLevel*/, IntPtr.Zero, 0, out len);
            if (len <= 0) return "?";
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 25, buffer, len, out len)) return "?";
                // TOKEN_MANDATORY_LABEL { PSID Sid; DWORD Attributes } → SID 里最后一节就是完整性 RID
                IntPtr sid = Marshal.ReadIntPtr(buffer, 0);
                if (sid == IntPtr.Zero) return "?";
                int count = Marshal.ReadByte(sid, 1);
                if (count <= 0) return "?";
                int rid = Marshal.ReadInt32(sid, 8 + 4 * (count - 1));
                string name;
                if (rid == 0x0000) name = "Untrusted";
                else if (rid == 0x1000) name = "Low";
                else if (rid == 0x2000) name = "Medium";
                else if (rid == 0x2100) name = "MediumPlus";
                else if (rid == 0x3000) name = "High";
                else if (rid == 0x4000) name = "System";
                else name = "Other";
                return name + "(0x" + rid.ToString("x") + ")";
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    private static void Diag(string message)
    {
        string line = DateTime.Now.ToString("HH:mm:ss.fff") + "  " + message;
        Console.Error.WriteLine(line);
        if (string.IsNullOrEmpty(_logPath)) return;
        try { File.AppendAllText(_logPath, line + Environment.NewLine, new UTF8Encoding(false)); } catch { }
    }

    /// <summary>分段记录内存，对比私有提交、工作集与托管堆，判断增长来自本进程还是 mstscax 的位图与 D3D 表面。</summary>
    private static void DiagMemory(string stage)
    {
        try
        {
            using (Process process = Process.GetCurrentProcess())
            {
                Diag("memory " + stage + " private=" + process.PrivateMemorySize64 +
                     " workingSet=" + process.WorkingSet64 + " managed=" + GC.GetTotalMemory(false));
            }
        }
        catch (Exception ex) { Diag("memory " + stage + " failed: " + Describe(ex)); }
    }

    private static void Emit(string json)
    {
        lock (OutGate)
        {
            if (_ipcWriter != null)
            {
                try { _ipcWriter.WriteLine(json); }
                catch (Exception ex) { Diag("emit failed: " + Describe(ex)); _closing = true; }
                return;
            }
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static void EmitError(string code, string message)
    {
        Emit("{\"event\":\"error\",\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}");
    }

    private static string Quote(string value)
    {
        if (value == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.Append('"').ToString();
    }

    private static string Describe(Exception ex)
    {
        StringBuilder sb = new StringBuilder();
        Exception cur = ex;
        for (int depth = 0; cur != null && depth < 5; depth++)
        {
            string hr;
            try { hr = "0x" + cur.HResult.ToString("X8"); } catch { hr = "?"; }
            sb.Append(depth == 0 ? "" : " <- ").Append(cur.GetType().Name).Append(' ').Append(hr).Append(": ").Append(cur.Message);
            cur = cur.InnerException;
        }
        return sb.ToString();
    }

    // ---------------- 建会话失败时的诊断 ----------------
    // Connect() 返回 0 只代表「请求被控件接受」，真正的失败发生在 RDP 层，而 mstscax 的失败原因
    // 只活在状态属性里（ConnectedStatusText / ExtendedDisconnectReason / GetErrorDescription）。
    // 这里用 IDispatch 按名字读，不数虚表槽位（槽位靠数，控件一升级就错），等待期间定期打点，
    // 让「会话没出现」变成一条能读的原因，而不是一句超时。
    private static object ReadValue(string name)
    {
        if (_ocx == null) return null;
        try { return _ocx.GetType().InvokeMember(name, BindingFlags.GetProperty, null, _ocx, null); }
        catch (Exception ex) { return "!" + Describe(ex); }
    }

    private static string Show(object value)
    {
        if (value == null) return "null";
        string text = value as string;
        if (text != null) return "'" + text.Replace("\r", " ").Replace("\n", " ") + "'";
        return Convert.ToString(value, CultureInfo.InvariantCulture);
    }

    /// <summary>微软给这段失败配的说明文字；比 ConnectedStatusText 更具体。</summary>
    private static string ErrorDescription(int extendedReason)
    {
        if (_ocx == null) return "n/a";
        try
        {
            object text = _ocx.GetType().InvokeMember("GetErrorDescription", BindingFlags.InvokeMethod, null,
                _ocx, new object[] { 0, extendedReason });
            return Show(text);
        }
        catch (Exception ex) { return "!" + Describe(ex); }
    }

    /// <summary>Connected 属性经 IDispatch 回来可能是 bool 或 VARIANT_BOOL 的整数形态，按非零判断。</summary>
    private static bool RdpConnected()
    {
        object value = ReadValue("Connected");
        try
        {
            // VARIANT_TRUE 经 IDispatch 回来是 -1；0 是未连接，其它值不确定，按未连接算
            return Convert.ToInt32(value, CultureInfo.InvariantCulture) == -1;
        }
        catch { return false; }
    }

    /// <summary>记住「出现过连接」这件事；每次调用都会用当前状态刷新一次。</summary>
    private static bool SawConnected()
    {
        if (RdpConnected()) _sawConnected = true;
        return _sawConnected;
    }

    private static string RdpState()
    {
        object extRaw = ReadValue("ExtendedDisconnectReason");
        int ext = 0;
        try { ext = Convert.ToInt32(extRaw, CultureInfo.InvariantCulture); } catch { }
        return "connected=" + Show(ReadValue("Connected")) +
               " status=" + Show(ReadValue("ConnectedStatusText")) +
               " extReason=" + Show(extRaw) +
               " desc=" + ErrorDescription(ext);
    }

    /// <summary>
    /// 全量会话表：影子会话（WTS_CONNECTSTATE_CLASS 的 Shadow=3）不会出现在 qwinsta 的普通行里，
    /// 但它占着会话通道，是「子会话建不出来」的常见原因，所以要一起打出来。
    /// </summary>
    private static string WtsDump()
    {
        IntPtr buffer;
        int count;
        if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out buffer, out count)) return "wts=enum_failed";
        try
        {
            StringBuilder sb = new StringBuilder();
            int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
            for (int i = 0; i < count; i++)
            {
                WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(
                    new IntPtr(buffer.ToInt64() + i * size), typeof(WTS_SESSION_INFO));
                if (sb.Length > 0) sb.Append(", ");
                sb.Append(info.SessionId).Append(':')
                  .Append(Marshal.PtrToStringUni(info.pWinStationName))
                  .Append('/').Append(WtsUser(info.SessionId))
                  .Append('/').Append(StateName(info.State));
            }
            return "wts={" + sb + "}";
        }
        finally { WTSFreeMemory(buffer); }
    }

    private static string WtsUser(int sessionId)
    {
        IntPtr buffer;
        uint bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, (uint)sessionId, WTSUserName, out buffer, out bytes)) return "?";
        try { return Marshal.PtrToStringUni(buffer) ?? ""; }
        finally { WTSFreeMemory(buffer); }
    }

    private static string StateName(int state)
    {
        string[] names = { "Active", "Connected", "ConnectQuery", "Shadow", "Disconnected", "Idle", "Listen", "Reset", "Down", "Init" };
        return state >= 0 && state < names.Length ? names[state] : state.ToString(CultureInfo.InvariantCulture);
    }

    /** 在创建任何窗口之前声明 DPI 感知：窗口尺寸与抓帧位图必须落在同一套物理像素上 */
    private static void EnableDpiAwareness()
    {
        try
        {
            // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) { _dpiAwareness = "per-monitor-v2"; return; }
        }
        catch (EntryPointNotFoundException) { }
        catch (DllNotFoundException) { }
        _dpiAwareness = SetProcessDPIAware() ? "system" : "unaware";
    }

    // ---------------- 入口 ----------------
    [STAThread]
    private static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        EnableDpiAwareness();
        ParseArgs(args);

        // 子会话桌面默认跟随控制台主显示器的当前模式（--desktop-width/height 传 0）；
        // 读不到模式才退回 1280×800，不把固定尺寸当成契约。
        // 跟随模式按 --desktop-max-width 等比缩小：抓帧与 PNG 编码耗时随像素数线性增长，4K 控制台单次快照接近一秒。
        CaptureDisplayMode();
        if (_desktopWidth <= 0 || _desktopHeight <= 0)
        {
            _desktopWidth = _modeCaptured ? _modeBeforeWidth : 1280;
            _desktopHeight = _modeCaptured ? _modeBeforeHeight : 800;
            if (_desktopMaxWidth > 0 && _desktopWidth > _desktopMaxWidth)
            {
                _desktopHeight = Math.Max(200, (int)((long)_desktopHeight * _desktopMaxWidth / _desktopWidth));
                _desktopWidth = _desktopMaxWidth;
            }
            Diag("desktop follows console=" + _desktopWidth + "x" + _desktopHeight + " maxWidth=" + _desktopMaxWidth);
        }

        // 服务投递模式：没有控制台，事件与命令都走宿主监听的 TCP 连接（连不上就没法回报，直接退出）
        if (_ipcPort > 0 && !ConnectIpcPort())
        {
            EmitError("ipc_unavailable", "cannot connect to ipc port " + _ipcPort);
            return 12;
        }

        Diag("sidecar pid=" + Process.GetCurrentProcess().Id + " session=" + Process.GetCurrentProcess().SessionId);
        Diag("dpi awareness=" + _dpiAwareness);
        Diag("config desktop=" + _desktopWidth + "x" + _desktopHeight +
             " httpPort=" + _httpPort + " server=" + _server + " user=" + _user + " childSessions=" + _enableChildSessions +
             " keepSession=" + _keepSession + " autoPark=" + _windowAutoPark + " logoffWaitMs=" + _logoffWaitMs);

        if (_desktopWidth <= 0 || _desktopHeight <= 0)
        {
            EmitError("invalid_config", "desktop must be positive");
            return 10;
        }

        LoadPassword();

        // 命令通道在建会话之前就开：宿主等会话的过程中需要发 diag 要原因、发 close 提前收手，
        // 这些命令以前只在会话建好之后才读得到，等于在最需要的时候没有通道。
        StartCommands();
        DiagMemory("startup");

        int hr = EstablishSession();
        if (hr != 0)
        {
            EmitError("session_unavailable", "establish session failed at step " + hr);
            Cleanup();
            return hr;
        }
        DiagMemory("connected");

        // 先抓一帧：宽高与 frames 由抓帧写入，宿主 open 时轮询 /status 依据这两个值判断首帧
        CaptureOnce();
        DiagMemory("first snapshot");

        _previewToken = Guid.NewGuid().ToString("N");
        StartHttp();
        Emit("{\"event\":\"ready\",\"pid\":" + Process.GetCurrentProcess().Id +
             ",\"port\":" + _actualPort + ",\"session\":" + _sessionId +
             ",\"token\":\"" + _previewToken + "\"}");

        RunLoop();
        Cleanup();
        Diag("sidecar exit");
        return 0;
    }

    private static void ParseArgs(string[] args)
    {
        _desktopWidth = int.Parse(Arg(args, "--desktop-width", "0"));
        _desktopHeight = int.Parse(Arg(args, "--desktop-height", "0"));
        _desktopMaxWidth = int.Parse(Arg(args, "--desktop-max-width", "0"));
        _captureMode = Arg(args, "--capture", "printwindow");
        _httpPort = int.Parse(Arg(args, "--http-port", "0"));
        _connectTimeoutMs = int.Parse(Arg(args, "--connect-timeout-ms", "20000"));
        _sessionWaitMs = int.Parse(Arg(args, "--session-wait-ms", "20000"));
        _resetSession = Has(args, "--reset-session");
        _keepSession = "true".Equals(Arg(args, "--keep-session", "false"), StringComparison.OrdinalIgnoreCase);
        _windowAutoPark = "true".Equals(Arg(args, "--window-auto-park", "false"), StringComparison.OrdinalIgnoreCase);
        _logoffWaitMs = int.Parse(Arg(args, "--logoff-wait-ms", "15000"));
        _windowX = int.Parse(Arg(args, "--window-x", "0"));
        _windowY = int.Parse(Arg(args, "--window-y", "0"));
        _server = Arg(args, "--server", "");
        _user = Arg(args, "--user", "");
        _domain = Arg(args, "--domain", null);
        _clsid = Arg(args, "--child-clsid", null);
        _logPath = Arg(args, "--log", null);
        _passwordMode = Arg(args, "--password-mode", "none");
        _passwordArg = Arg(args, "--password-arg", null);
        _enableChildSessions = !"false".Equals(Arg(args, "--enable-child-sessions", "true"), StringComparison.OrdinalIgnoreCase);
        _ipcPort = int.Parse(Arg(args, "--ipc-port", "0"));
        _ipcToken = Arg(args, "--ipc-token", null);

        if (string.IsNullOrEmpty(_clsid))
        {
            EmitError("invalid_config", "missing --child-clsid");
            Environment.Exit(10);
        }
        if (_httpPort < 0)
        {
            EmitError("invalid_config", "http port must be >= 0 (0 = ephemeral)");
            Environment.Exit(10);
        }
    }

    private static bool Has(string[] args, string name)
    {
        for (int i = 0; i < args.Length; i++) if (args[i] == name) return true;
        return false;
    }

    private static string Arg(string[] args, string name, string fallback)
    {
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == name) return args[i + 1];
        return fallback;
    }

    // 密码三条通道：DPAPI 文件 / 环境变量 / stdin 首行；命令行永不承载明文
    private static void LoadPassword()
    {
        if (_passwordMode == "none") { Diag("password mode: none"); return; }
        try
        {
            if (_passwordMode == "dpapi")
            {
                byte[] blob = File.ReadAllBytes(_passwordArg);
                byte[] entropy = Encoding.UTF8.GetBytes(Arg(System.Environment.GetCommandLineArgs(), "--dpapi-entropy", "PCWork.v1"));
                byte[] plain = System.Security.Cryptography.ProtectedData.Unprotect(
                    blob, entropy, System.Security.Cryptography.DataProtectionScope.CurrentUser);
                _password = Encoding.UTF8.GetString(plain);
                Array.Clear(plain, 0, plain.Length);
                Diag("password from dpapi, length=" + _password.Length);
                return;
            }
            if (_passwordMode == "env")
            {
                _password = System.Environment.GetEnvironmentVariable(_passwordArg);
                Diag("password from env, present=" + (_password != null));
                return;
            }
            if (_passwordMode == "stdin")
            {
                // 服务投递模式下没有控制台：命令通道已经建在命名管道上，密码走同一条流的第一行
                StreamReader input = _commandReader ?? new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
                string line = input.ReadLine();
                if (line == null) { EmitError("invalid_config", "stdin closed before password"); Environment.Exit(11); }
                _password = Unquote(line);
                Diag("password from stdin, length=" + _password.Length);
                StartCommandReader(input);
                return;
            }
            EmitError("invalid_config", "unknown password mode " + _passwordMode);
            Environment.Exit(11);
        }
        catch (Exception ex)
        {
            Diag("password load failed: " + Describe(ex));
            EmitError("credential_unavailable", Describe(ex));
            Environment.Exit(11);
        }
    }

    private static string Unquote(string raw)
    {
        string s = raw.Trim();
        if (s.Length >= 2 && s[0] == '"' && s[s.Length - 1] == '"') s = s.Substring(1, s.Length - 2);
        return s;
    }

    // ---------------- 会话建立 ----------------
    private static int EstablishSession()
    {
        // 此前验证中没有 CoInitializeSecurity 这一步；当前实现先设了 PKT_PRIVACY+IMPERSONATE。
        // PCW_NO_COINITSEC=1 跳过，=2 用默认（connect/identify）参数，用来判定它是否影响控件的传输选择。
        string secKnob = System.Environment.GetEnvironmentVariable("PCW_NO_COINITSEC") ?? "";
        if (secKnob == "1")
        {
            Diag("CoInitializeSecurity skipped");
        }
        else
        {
            int hrSec = secKnob == "2"
                ? RawCom.CoInitSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 2, 2, IntPtr.Zero, 0, IntPtr.Zero)
                : RawCom.CoInitSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 6, 3, IntPtr.Zero, 0, IntPtr.Zero);
            Diag("CoInitializeSecurity hr=0x" + hrSec.ToString("X8") + " mode=" + (secKnob == "2" ? "default" : "pktpriv"));
        }

        IntPtr atl = LoadLibraryW(Path.Combine(System.Environment.SystemDirectory, "atl100.dll"));
        if (atl == IntPtr.Zero) { Diag("atl100 not available"); return 2; }
        Diag("process session=" + Process.GetCurrentProcess().SessionId
            + " winsta=" + WindowStationName() + " desktop=" + DesktopName()
            + " user=" + Environment.UserName + " " + TokenFacts());
        // 令牌级别单独给宿主报一条：宿主据此判断这条路线值不值得等下去
        // （实测只有 Medium 能建子会话，Low/High 都会在 16 秒后拿 226/516）。
        Emit("{\"event\":\"identity\",\"il\":\"" + TokenIntegrity() + "\"}");
        Diag("AtlAxWinInit=" + AtlAxWinInit());
        if (Environment.GetEnvironmentVariable("PCW_POWER_REQUEST") == "1")
        {
            // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
            uint prev = SetThreadExecutionState(0x80000000u | 0x00000001u | 0x00000002u);
            Diag("SetThreadExecutionState prev=0x" + prev.ToString("X"));
        }

        // WS_POPUP | WS_CLIPCHILDREN | WS_VISIBLE：WS_VISIBLE 是 PrintWindow 能抓到内容的前提
        if (_windowAutoPark) ParkWindowOffscreen();
        // 实验旋钮：宿主窗口改为隐藏（可见性 False、135x37），当前实现是可见大窗。
        // PCW_HOST_HIDDEN=1 时去掉 WS_VISIBLE，用来判定可见性是否影响控件选择子会话传输。
        bool hostHidden = Environment.GetEnvironmentVariable("PCW_HOST_HIDDEN") == "1";
        // 实验旋钮：控件窗口挂在隐藏的父窗口下。style=0x46000000
        // （WS_CHILD|WS_CLIPSIBLINGS|WS_CLIPCHILDREN）、hWndParent 由调用方传入，
        // 控件被嵌进一个从不显示的父窗口里，不是顶层弹出窗。
        // PCW_CHILD_HOST=1 时先建一个不显示的父窗口，再把 AX 宿主建成它的子窗口。
        bool childHost = Environment.GetEnvironmentVariable("PCW_CHILD_HOST") == "1";
        if (childHost)
        {
            _hostParent = CreateWindowExW(0u, "STATIC", "", 0u, 0, 0, _desktopWidth, _desktopHeight,
                IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
            Diag("child host parent=0x" + _hostParent.ToString("X") + " err=" + Marshal.GetLastWin32Error());
            if (_hostParent == IntPtr.Zero) childHost = false;
        }
        uint style = childHost
            ? 0x40000000u | 0x04000000u | 0x02000000u
            : 0x80000000u | 0x02000000u | (hostHidden ? 0u : 0x10000000u);
        Diag("host window hidden=" + hostHidden + " childHost=" + childHost);
        // 宿主窗口必须留在屏幕上（完全在桌面外时 DWM 不给它建合成表面，抓帧全黑），
        // 但那条 1px 压边不该被用户看见：叠一层 WS_EX_LAYERED + alpha=0 让它隐形，
        // DWM 仍然照常合成，PrintWindow 也照常返回控件画面。
        //   NOACTIVATE 不抢焦点，TOOLWINDOW 不进 Alt+Tab，TRANSPARENT 让压边那 1px 不吃鼠标，
        //   TOPMOST 保证没有别的窗口盖住它。被遮挡的窗口 DWM 会停止更新表面。
        bool layeredHost = !childHost && Environment.GetEnvironmentVariable("PCW_NO_LAYER") != "1";
        uint exStyle = childHost ? 0u
            : 0x08000000u /*NOACTIVATE*/
              | (layeredHost ? 0x00000008u /*TOPMOST*/ | 0x00000080u /*TOOLWINDOW*/
                               | 0x00000020u /*TRANSPARENT*/ | 0x00080000u /*LAYERED*/ : 0u);
        _hwnd = CreateWindowExW(exStyle, AxWindowClass, _clsid, style,
            childHost ? 0 : _windowX, childHost ? 0 : _windowY, _desktopWidth, _desktopHeight,
            childHost ? _hostParent : IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
        if (_hwnd == IntPtr.Zero) { Diag("CreateWindowEx failed err=" + Marshal.GetLastWin32Error()); return 3; }
        if (layeredHost)
        {
            bool layered = SetLayeredWindowAttributes(_hwnd, 0, 0, 2 /*LWA_ALPHA*/);
            Diag("SetLayeredWindowAttributes alpha=0 ok=" + layered + " err=" + Marshal.GetLastWin32Error());
        }
        PumpFor(300);
        RECT hostRect;
        GetWindowRect(_hwnd, out hostRect);
        RECT hostClient;
        GetClientRect(_hwnd, out hostClient);
        Diag("host window rect=" + (hostRect.Right - hostRect.Left) + "x" + (hostRect.Bottom - hostRect.Top) +
             " client=" + hostClient.Right + "x" + hostClient.Bottom + " dpi=" + GetDpiForWindow(_hwnd));

        // 实验旋钮：不使用 ATL 宿主（验证环境中未观察到 atl*.dll / AtlAx*），
        // 直接用 CoCreateInstance 拿控件，靠控件自建窗口。PCW_NO_ATL_HOST=1 时走这条路，
        // 判定「是否 ATL 的 in-place 激活让控件放弃了子会话传输」。
        if (Environment.GetEnvironmentVariable("PCW_NO_ATL_HOST") == "1")
        {
            Guid clsid = new Guid(_clsid.Trim('{', '}'));
            Guid iidUnknown = new Guid("00000000-0000-0000-C000-000000000046");
            int hrCi = CoCreateInstance(ref clsid, IntPtr.Zero, 1u /*CLSCTX_INPROC_SERVER*/, ref iidUnknown, out _unk);
            Diag("CoCreateInstance(no atl host) hr=0x" + hrCi.ToString("X8") + " unk=0x" + _unk.ToString("X"));
            if (_unk == IntPtr.Zero) return 4;
        }
        else
        {
            int hrGet = AtlAxGetControl(_hwnd, out _unk);
            Diag("AtlAxGetControl hr=0x" + hrGet.ToString("X8"));
            if (_unk == IntPtr.Zero) return 4;
        }
        _ocx = Marshal.GetObjectForIUnknown(_unk);
        _pAx = RawCom.QI(_unk, IidIMsTscAx);
        if (_pAx == IntPtr.Zero) { Diag("QI IMsTscAx failed"); return 5; }
        // 控件的事件接口必须早挂：建连接前就 attach RdpEvents，
        // 之后靠回调推进连接（[RDP Events] Connecting/Connected/LogonError/LoginComplete）。
        Diag("attach RdpEvents " + AdviseEvents());

        // 1) 子会话开关必须比 put 更早置位：在未启用的机器上 put ConnectToChildSession
        //    会被控件静默忽略（put 仍返回 S_OK），随后 Connect 退化成「TCP 连 localhost」，
        //    而现代 Windows 会拦掉回环连接（16 秒后 E_ABORT + 断线码 516，且不留 socket）。
        if (_enableChildSessions)
        {
            bool enabled = WTSEnableChildSessions(true);
            Diag("WTSEnableChildSessions ok=" + enabled + " err=" + Marshal.GetLastWin32Error());
        }
        bool isEnabled; WTSIsChildSessionsEnabled(out isEnabled);
        Diag("child sessions enabled=" + isEnabled);
        if (!isEnabled)
        {
            Diag("child sessions disabled");
            return 7;
        }

        // 2) 目标主机先落地。属性写入顺序：
        //    Server → AllowPromptingForCredentials → ConnectToChildSession → advanced_settings
        PutBstr(_pAx, 7, _server);

        // 3) 关掉凭据提示。验证记录里唯一显式设置的高级属性就是这一条
        //    （字符串表里只有 put_AllowPromptingForCredentials(false)）。
        //    不关它，非提权（Medium）令牌下控件会退回经典 TCP 回环：RDPClient 日志 226/516，
        //    子会话传输根本不会发起；同机同参数的提权运行却正常，说明差别在客户端这一层。
        //
        //    该调用之前还有一条 put_PromptForCredentials(true)，
        //    两条是配套的：允许控件走「凭据请求」这条内部路径，但不许它弹框。
        //    2026-11-18 22:15 补记：加上 put_PromptForCredentials(true) 之后，提权运行（此前一直成功）
        //    在 20:58 那次开始报 TsSslEventInitializeFailed(0x80004005)、RDPClient 无 1149 认证事件。
        //    本机 RDP-Tcp 监听器 UserAuthentication=1（强制 NLA），所以凭据路径被改动后 TLS 层直接初始化失败。
        //    PCW_NO_PROMPT=1 可以跳过这一条，用来确认它是回归点。
        //    2026-11-18 22:17 实测结论：本机 RDP-Tcp 的 UserAuthentication=1（强制 NLA）时，
        //    put_PromptForCredentials(true) 会让控件在 TLS 阶段直接失败（TsSslEventInitializeFailed
        //    0x80004005、RDPClient 只有 261 没有 1149）。关掉它，提权路径立刻恢复成功（session 4）。
        //    所以默认不设，只有 PCW_PROMPT=1 时才打开，用于继续 bisect 那组属性组合。
        if (Environment.GetEnvironmentVariable("PCW_PROMPT") == "1")
        {
            Diag("put_PromptForCredentials(true) " + TrySetPromptForCredentials(true));
        }
        else
        {
            Diag("skip put_PromptForCredentials (default)");
        }
        Diag("put_AllowPromptingForCredentials(false) " + TrySetAllowPrompting(false));

        // 4) 声明本次连接要落到子会话，并回读核对：put 返回 S_OK 不代表属性真的落地
        IMsRdpExtendedSettings ext = (IMsRdpExtendedSettings)_ocx;
        int hrPutChild = ext.put_Property("ConnectToChildSession", true);
        object childFlag;
        int hrGetChild = ext.get_Property("ConnectToChildSession", out childFlag);
        Diag("ConnectToChildSession put=0x" + hrPutChild.ToString("X8")
             + " get=0x" + hrGetChild.ToString("X8") + " value=" + VariantText(childFlag));

        // 5) CredSSP 是 Connect 的前置闸门：不开就 E_INVALIDARG
        //    诊断开关 PCW_SKIP_CREDSSP=1 跳过这一步，用来 bisect「CredSSP 与子会话传输是否互斥」。
        IntPtr pAdv;
        {
            IntPtr pClient7 = RawCom.QI(_unk, IidRdpClient7);
            if (pClient7 == IntPtr.Zero) { Diag("QI IMsRdpClient7 failed"); return 6; }
            RawCom.GetPtrFn getAdv = (RawCom.GetPtrFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pClient7, 57), typeof(RawCom.GetPtrFn));
            getAdv(pClient7, out pAdv);
            if (pAdv == IntPtr.Zero) { Diag("AdvancedSettings7 unavailable"); return 6; }
        }
        if (Environment.GetEnvironmentVariable("PCW_SKIP_CREDSSP") == "1")
        {
            Diag("skip EnableCredSspSupport (PCW_SKIP_CREDSSP=1)");
        }
        else
        {
            RawCom.PutBoolFn putCredSsp = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pAdv, 173), typeof(RawCom.PutBoolFn));
            string credSspRaw = Environment.GetEnvironmentVariable("PCW_CREDSSP");
            short credSspVal = credSspRaw == "0" ? (short)0 : (short)-1;
            Diag("put EnableCredSspSupport(" + credSspVal + ") hr=0x" + putCredSsp(pAdv, credSspVal).ToString("X8"));
        }

        // 5b) Connect 之前对 AdvancedSettings7 的完整写入序列（本机验证）。
        //     槽位号 = 类型库成员索引（用 .tmp/verify/tlbmap.exe 逐个核对过）：
        //     173 EnableCredSspSupport(-1)、104 SmartSizing(-1)、113 DisplayConnectionBar(0)、
        //     127 RedirectSmartCards(-1)、149 RedirectClipboard(0)、11 allowBackgroundInput(-1)。
        //     这几项此前一项都没设，用 PCW_EXTRA_PROPS=1 逐个补齐以判定它们是否影响子会话传输。
        if (Environment.GetEnvironmentVariable("PCW_EXTRA_PROPS") == "1")
        {
            PutAdvBool(pAdv, 104, -1, "SmartSizing");
            PutAdvBool(pAdv, 113, 0, "DisplayConnectionBar");
            PutAdvBool(pAdv, 127, -1, "RedirectSmartCards");
            PutAdvBool(pAdv, 149, 0, "RedirectClipboard");
            PutAdvBool(pAdv, 11, -1, "allowBackgroundInput");
        }

        // 6) 其余目标参数与凭据
        if (!string.IsNullOrEmpty(_user)) PutBstr(_pAx, 11, _user);
        if (!string.IsNullOrEmpty(_domain)) PutBstr(_pAx, 9, _domain);
        PutInt(_pAx, 18, _desktopWidth);
        PutInt(_pAx, 20, _desktopHeight);
        if (!string.IsNullOrEmpty(_password))
        {
            try
            {
                IMsTscNonScriptable ns = (IMsTscNonScriptable)_ocx;
                ns.put_ClearTextPassword(_password);
                Diag("ClearTextPassword accepted");
            }
            catch (Exception ex) { Diag("ClearTextPassword failed: " + Describe(ex)); }
        }

        uint preexisting = 0;
        if (WTSGetChildSessionId(out preexisting)) _preexistingSessionId = preexisting;
        Diag("preexisting child session id=" + _preexistingSessionId);

        if (_resetSession)
        {
            uint stale;
            if (WTSGetChildSessionId(out stale) && stale != 0)
            {
                Diag("reset stale child session id=" + stale);
                WTSLogoffSession(IntPtr.Zero, stale, true);
                long resetDeadline = Environment.TickCount + 15000;
                uint remaining = stale;
                while (Environment.TickCount < resetDeadline)
                {
                    if (!WTSGetChildSessionId(out remaining) || remaining == 0)
                    {
                        Diag("stale child session gone");
                        break;
                    }
                    Thread.Sleep(200);
                }
            }
        }

        RawCom.NoArgFn connect = (RawCom.NoArgFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(_pAx, 33), typeof(RawCom.NoArgFn));
        // 诊断：在本进程里直接建子会话传输，判断 termsrv 是否拒绝我们的调用。
        // 只有 PCW_PROBE_CT=1 时才跑，用来区分「控件没调」与「调了被拒」。
        if (Environment.GetEnvironmentVariable("PCW_PROBE_CT") == "1")
        {
            IntPtr ctHandle; uint ctSession;
            bool ctOk = WinStationCreateChildSessionTransport(out ctHandle, out ctSession);
            Diag("probe createTransport ok=" + ctOk + " err=" + Marshal.GetLastWin32Error()
                 + " handle=0x" + ctHandle.ToString("X") + " sessionId=" + ctSession);
        }

        int hrConnect = connect(_pAx);
        Diag("Connect hr=0x" + hrConnect.ToString("X8"));
        if (hrConnect != 0)
        {
            Diag("connect rejected by control");
            return 8;
        }

        // IMsRdpClient9 提供 UpdateSessionDisplaySettings：连接建立后即可动态改远端桌面分辨率
        _pClient9 = RawCom.QI(_unk, IidRdpClient9);
        Diag("QI IMsRdpClient9 " + (_pClient9 != IntPtr.Zero ? "ok" : "unavailable"));
        _displayWidth = _desktopWidth;
        _displayHeight = _desktopHeight;

        long startTick = Environment.TickCount;
        long deadline = startTick + _sessionWaitMs;
        long nextPulse = startTick;
        while (Environment.TickCount < deadline)
        {
            PumpFor(120);
            uint sid;
            if (WTSGetChildSessionId(out sid) && sid != 0)
            {
                // 只有「这次新建出来的会话」才算就绪。若拿到的正是建连前就存在的那个 id，
                // 它可能是上一次运行残留、或正在注销途中的会话。宿主会收到 ready 却驱动不了它。
                // 这种复用场景必须等控件自己连上（OnConnected 已 latch），否则继续等。
                if (sid != _preexistingSessionId || _preexistingSessionId == 0 || SawConnected())
                {
                    _sessionId = sid;
                    Diag("child session ready id=" + sid);
                    Emit("{\"event\":\"session\",\"id\":" + sid + "}");
                    return 0;
                }
            }
            // 每 8 秒一条状态脉冲：超时时日志里就有完整的 RDP 状态轨迹和会话表，
            // 不用再为了「为什么没建出来」单独造一次复现。
            if (_diagRequested)
            {
                _diagRequested = false;
                Diag("on-demand " + RdpState() + " " + WtsDump());
                Diag(FailureDiagnosis());
            }
            long now = Environment.TickCount;
            if (now >= nextPulse)
            {
                nextPulse = now + 8000;
                SawConnected();
                Diag("waiting " + (now - startTick) + "ms " + RdpState() + " " + WtsDump());
            }
            if (_closing) return 9;
        }
        Diag("child session did not appear within " + _sessionWaitMs + "ms");
        Diag("final " + RdpState() + " " + WtsDump());
        Diag(FailureDiagnosis());
        return 9;
    }

    // 2055 是 SSL_ERR_LOGON_FAILURE：凭据里的密码对不上 --user 指向的本机账户。
    // 它与传输层无关，处置是重跑 store-credential.ps1，不是查子会话开关。
    private static string FailureDiagnosis()
    {
        if (RdpEventSink.LastDisconnectReason == 2055)
        {
            return "诊断: RDP 登录被拒（reason=2055），--user 与凭据里的密码对不上本机账户；"
                 + "改了 Windows 密码后要重跑 native/credential/store-credential.ps1";
        }
        return SawConnected()
            ? "诊断: 控件进入过已连接状态但会话没有落地，RDP 层在协商或登录阶段断开"
            : "诊断: 控件从未进入已连接状态，回环 RDP 传输没建立起来（本机子会话未真正启用，或 RDP 监听不接受子会话连接）";
    }

    private static void PutBstr(IntPtr pUnk, int slot, string value)
    {
        RawCom.PutBstrFn fn = (RawCom.PutBstrFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pUnk, slot), typeof(RawCom.PutBstrFn));
        Diag("slot" + slot + " put hr=0x" + fn(pUnk, value).ToString("X8"));
    }

    /// <summary>
    /// 把 COM 回读出来的 VARIANT 转成一行可读文本：put 是否生效只能靠 get 回读确认，
    /// 日志里必须能一眼看出「回读为 False」和「回读失败（E_INVALIDARG）」的区别。
    /// </summary>
    private static string VariantText(object value)
    {
        if (value == null) return "<null>";
        if (value == Missing.Value || value == DBNull.Value) return "<empty>";
        try { return value.GetType().Name + ":" + Convert.ToString(value, CultureInfo.InvariantCulture); }
        catch { return value.GetType().Name; }
    }

    private static void PutInt(IntPtr pUnk, int slot, int value)
    {
        RawCom.PutIntFn fn = (RawCom.PutIntFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pUnk, slot), typeof(RawCom.PutIntFn));
        Diag("slot" + slot + " put(" + value + ") hr=0x" + fn(pUnk, value).ToString("X8"));
    }

    /// <summary>
    /// 设 PromptForCredentials=true。
    /// 验证记录里，这一条排在 put_AllowPromptingForCredentials(false) 之前，
    /// 两条配套：允许控件走内部的凭据请求路径，
    /// 但不许它弹对话框。属性声明在 IMsRdpClientNonScriptable3
    /// （IID B3378D90-0728-45C7-8ED7-B6159FB92219，类型库 idx=2 put / idx=3 get），
    /// 该接口不继承 IDispatch，只能走原生 vtable：
    /// 槽位 = 3(IUnknown) + 10(IMsTscNonScriptable) + 2(NonScriptable) + 2(NonScriptable2) + idx
    /// → put=19、get=20（与 NonScriptable5 的 63/64 同一套累加，见 TrySetAllowPrompting 注释）。
    /// </summary>
    private static string TrySetPromptForCredentials(bool prompt)
    {
        Guid iid = new Guid("B3378D90-0728-45C7-8ED7-B6159FB92219");
        IntPtr ns3;
        int hr = Marshal.QueryInterface(_pAx, ref iid, out ns3);
        if (hr != 0) return "failed: qi 0x" + hr.ToString("X8");
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns3, 19), typeof(RawCom.PutBoolFn));
            hr = put(ns3, prompt ? (short)-1 : (short)0);
            if (hr != 0) return "failed: put 0x" + hr.ToString("X8");
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns3, 20), typeof(RawCom.GetBoolFn));
            short back;
            hr = get(ns3, out back);
            if (hr != 0) return "failed: get 0x" + hr.ToString("X8");
            return "ok value=" + (back != 0 ? "true" : "false");
        }
        finally { Marshal.Release(ns3); }
    }

    /// <summary>
    /// 设 AllowPromptingForCredentials=false。
    /// 这个属性声明在 IMsRdpClientNonScriptable5（IID 4F6996D5-D7B1-412C-B0FF-063718566907）上，
    /// 而这一族 NonScriptable 接口不继承 IDispatch，所以它既不在控件 IDispatch 的名字表里，
    /// 也不在 AdvancedSettings1..9 的名字表里。只能走原生 vtable。
    /// 槽位由 mstscax 类型库算出（.tmp/verify/slotcalc.cs）：3(IUnknown) + 50(基接口
    /// IMsTscNonScriptable/IMsRdpClientNonScriptable…4 的方法数之和) + 本接口序号，
    /// put=10 → 63、get=11 → 64；.tmp/verify/apsmoke.exe 实测 put/get 都返回 S_OK 且读回生效（默认 TRUE）。
    /// 为什么必须关：不关它，控件在子会话连接里可能尝试弹凭据对话框，而宿主窗口停在屏外，
    /// 握手就卡在那里，子会话在 csrss 初始化阶段被 LSM 丢弃（事件 36 / 0x800708CA）。
    /// 验证记录里也正好只有 put_AllowPromptingForCredentials(false) 这一条。
    /// </summary>
    private static string TrySetAllowPrompting(bool allow)
    {
        Guid iid = new Guid("4F6996D5-D7B1-412C-B0FF-063718566907");
        IntPtr ns5;
        int hr = Marshal.QueryInterface(_pAx, ref iid, out ns5);
        if (hr != 0) return "failed: qi 0x" + hr.ToString("X8");
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns5, 63), typeof(RawCom.PutBoolFn));
            hr = put(ns5, allow ? (short)-1 : (short)0);
            if (hr != 0) return "failed: put 0x" + hr.ToString("X8");
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns5, 64), typeof(RawCom.GetBoolFn));
            short back;
            hr = get(ns5, out back);
            if (hr != 0) return "failed: get 0x" + hr.ToString("X8");
            return "ok value=" + (back != 0 ? "true" : "false");
        }
        finally { Marshal.Release(ns5); }
    }

    /// <summary>
    /// 在 IMsRdpClientAdvancedSettings7 上按槽位写一个 VARIANT_BOOL 属性并回读。
    /// 槽位号即类型库成员索引（.tmp/verify/tlbmap.exe 核对过：104 SmartSizing、
    /// 113 DisplayConnectionBar、127 RedirectSmartCards、149 RedirectClipboard、
    /// 11 allowBackgroundInput、173 EnableCredSspSupport）。
    /// </summary>
    private static void PutAdvBool(IntPtr pAdv, int slot, short value, string name)
    {
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(pAdv, slot), typeof(RawCom.PutBoolFn));
            int hr = put(pAdv, value);
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(pAdv, slot + 1), typeof(RawCom.GetBoolFn));
            short back;
            int hrGet = get(pAdv, out back);
            Diag("put " + name + "(" + value + ") hr=0x" + hr.ToString("X8")
                 + " get hr=0x" + hrGet.ToString("X8") + " value=" + (back != 0));
        }
        catch (Exception ex) { Diag("put " + name + " threw: " + Describe(ex)); }
    }

    // ---------------- RDP 事件 sink ----------------
    private static object _eventSink;
    private static IConnectionPoint _eventCp;
    private static int _eventCookie;

    /// <summary>
    /// 挂上控件的 IMsTscAxEvents。建连接前就 attach RdpEvents，
    /// 之后靠这些回调推进/判定连接（日志里的 [RDP Events] Connecting / Connected /
    /// LogonError / LoginComplete 就来自它）。此前从未 Advise：既拿不到控件的判决，
    /// 也不排除错过推进连接状态的回调。Medium 令牌下控件停在 connected=2 直到超时，
    /// 正缺这一层信息。
    /// </summary>
    private static string AdviseEvents()
    {
        try
        {
            IConnectionPointContainer cpc = (IConnectionPointContainer)_ocx;
            Guid iid = typeof(IMsTscAxEvents).GUID;
            IConnectionPoint cp;
            int hr = cpc.FindConnectionPoint(ref iid, out cp);
            if (hr != 0 || cp == null) return "failed: find 0x" + hr.ToString("X8");
            RdpEventSink.Log = Diag;
            var sink = new RdpEventSink();
            IntPtr disp = Marshal.GetComInterfaceForObject(sink, typeof(IMsTscAxEvents));
            int cookie;
            hr = cp.Advise(disp, out cookie);
            if (hr != 0) return "failed: advise 0x" + hr.ToString("X8");
            _eventSink = sink;
            _eventCp = cp;
            _eventCookie = cookie;
            return "ok cookie=" + cookie;
        }
        catch (Exception ex) { return "failed: " + Describe(ex); }
    }

    private static void UnadviseEvents()
    {
        try { if (_eventCp != null && _eventCookie != 0) _eventCp.Unadvise(_eventCookie); } catch { }
        _eventCp = null;
        _eventCookie = 0;
        _eventSink = null;
    }

    /// <summary>
    /// 收尾：断连 → 注销子会话 → 销毁宿主窗口。注销必须真的落地：
    /// Windows 全局只允许一个子会话（见 MS Learn「Child sessions」），名额不清掉，
    /// 别的程序（远程控制软件、另一次 PCWork）就既连不上也建不出会话。
    /// 只在主线程调用：Disconnect 走的是 mstscax 控件，跨线程调 COM 会踩到套间（STA）问题。
    /// </summary>
    private static void Cleanup()
    {
        ShutdownSession();
        UnadviseEvents();
        AwaitLogoff();
        // 会话注销后系统还会晚一步重配显示，泄漏可能落在第一次检查之后；隔几秒再看一次。
        Thread.Sleep(2500);
        RestoreDisplayModeIfLeaked();
        Thread.Sleep(1500);
        RestoreDisplayModeIfLeaked();
        try { if (_hwnd != IntPtr.Zero) DestroyWindow(_hwnd); } catch { }
        _hwnd = IntPtr.Zero;
    }

    private static void ShutdownSession()
    {
        if (_sessionShutdown) return;
        _sessionShutdown = true;
        DiagMemory("before disconnect");
        try
        {
            if (_pAx != IntPtr.Zero)
            {
                RawCom.NoArgFn disconnect = (RawCom.NoArgFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(_pAx, 34), typeof(RawCom.NoArgFn));
                Diag("Disconnect hr=0x" + disconnect(_pAx).ToString("X8"));
            }
        }
        catch (Exception ex) { Diag("Disconnect failed: " + Describe(ex)); }
        PumpFor(200);
        RequestLogoff();
    }

    /// <summary>
    /// 只发注销请求，不碰控件、不泵消息，任何线程都能调（close 命令在读取线程上先发一次，
    /// 免得宿主收进程收得太快把注销漏掉）。真正的等待由主线程的 AwaitLogoff 负责。
    /// </summary>
    private static void RequestLogoff()
    {
        if (_logoffRequested || _keepSession) return;

        // 现查到的会话可能属于别的程序；只注销本侧车确认并上报过的会话号
        if (_sessionId == 0) { Diag("no confirmed child session to log off"); return; }
        uint target = _sessionId;

        _logoffTarget = target;
        _logoffRequested = WTSLogoffSession(IntPtr.Zero, target, false);
        Diag("logoff child session id=" + target + " requested=" + _logoffRequested + " err=" + Marshal.GetLastWin32Error());
    }

    /// <summary>等注销真正落地：名额空了，别的程序才能建自己的子会话。</summary>
    private static void AwaitLogoff()
    {
        if (!_logoffRequested) return;
        long deadline = Environment.TickCount + Math.Max(0, _logoffWaitMs);
        uint remaining = _logoffTarget;
        while (Environment.TickCount < deadline)
        {
            if (!WTSGetChildSessionId(out remaining) || remaining == 0)
            {
                Diag("child session gone");
                return;
            }
            PumpFor(100);
        }
        Diag("child session still present id=" + remaining + " after " + _logoffWaitMs + "ms");
    }

    /// <summary>
    /// 把侧车窗口停到桌面之外，只留一列像素压在独立桌面的最左列上。
    /// 完全落在桌面外时 DWM 不给窗口建合成表面，PrintWindow（PW_RENDERFULLCONTENT）
    /// 只拿到一整片黑；与桌面相交就能合成，画面随即正常。
    /// 坐标不能写死：接上虚拟屏（IDD）或多显示器后桌面会向负坐标扩展，写死的负坐标
    /// 可能正好落进某块屏幕里。远程控制端就会把这块窗口当成桌面内容看到。
    /// 所以按当前独立桌面边界算，只压进 1 px，窗口本身仍然几乎全在屏幕之外。
    /// 窗口是 WS_EX_TOPMOST，这条线不会被别的窗口盖住；压进多少由 overlap 决定。
    /// </summary>
    private static void ParkWindowOffscreen()
    {
        ParkWindowWithOverlap(1);
    }

    private static void ParkWindowWithOverlap(int overlap)
    {
        const int limit = 30000;
        int left = GetSystemMetrics(76);   // SM_XVIRTUALSCREEN
        int top = GetSystemMetrics(77);    // SM_YVIRTUALSCREEN
        int width = GetSystemMetrics(78);  // SM_CXVIRTUALSCREEN
        int height = GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
        // 改过分辨率之后窗口尺寸不再等于 --desktop-width，停泊要按窗口实际宽度算，
        // 否则照配置宽度算出来的坐标会落在屏幕外，压不进那 1 px
        int windowWidth = _desktopWidth;
        if (_hwnd != IntPtr.Zero)
        {
            RECT rc;
            if (GetWindowRect(_hwnd, out rc) && rc.Right > rc.Left) windowWidth = rc.Right - rc.Left;
        }
        int x;
        int y;
        if (width <= 0 || height <= 0)
        {
            x = -windowWidth + overlap;
            y = -_desktopHeight + overlap;
        }
        else
        {
            x = left - windowWidth + overlap;
            y = top;
        }
        _windowX = Math.Max(-limit, Math.Min(limit, x));
        _windowY = Math.Max(-limit, Math.Min(limit, y));
        if (_hwnd != IntPtr.Zero)
        {
            // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
            SetWindowPos(_hwnd, IntPtr.Zero, _windowX, _windowY, 0, 0, 0x0001u | 0x0004u | 0x0010u);
        }
        Diag("park window at " + _windowX + "," + _windowY + " overlap=" + overlap +
             " virtualScreen=" + left + "," + top + " " + width + "x" + height);
    }

    /// <summary>
    /// 抓到全黑帧时的补救：先把窗口往屏幕里多压一点、等一拍，再退回 1 px 停泊，
    /// 逼 DWM 重新合成。调用方可能是 IPC 或 HTTP 线程，所以只 Sleep，不泵消息。
    /// </summary>
    private static void NudgeParkForComposition()
    {
        if (_hwnd == IntPtr.Zero) return;
        ParkWindowWithOverlap(8);
        Thread.Sleep(150);
        ParkWindowWithOverlap(1);
        Thread.Sleep(150);
    }

    /// <summary>
    /// 记下开会话前的显示模式。远程软件（远程控制软件 的虚拟屏/超级屏）会在会话里改显示模式，
    /// 会话被注销时若正好处在那条路径上，改动会落到控制台并写进注册表，必须留个基准。
    /// </summary>
    private static void CaptureDisplayMode()
    {
        int width = 0;
        int height = 0;
        if (!TryReadDisplayMode(ref width, ref height)) { Diag("display mode unreadable"); return; }
        _modeBeforeWidth = width;
        _modeBeforeHeight = height;
        _modeCaptured = true;
        Diag("display before open=" + width + "x" + height);
    }

    private static bool TryReadDisplayMode(ref int width, ref int height)
    {
        DEVMODE mode = new DEVMODE();
        mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettingsW(null, -1, ref mode)) return false;
        width = mode.dmPelsWidth;
        height = mode.dmPelsHeight;
        return width > 0 && height > 0;
    }

    /// <summary>
    /// 只在「控制台模式恰好变成子会话桌面的尺寸」时恢复，这是虚拟屏收尾把会话分辨率
    /// 写进控制台的明确特征。用户在会话期间自己调过分辨率、或变成别的大小，都不动。
    /// </summary>
    private static void RestoreDisplayModeIfLeaked()
    {
        if (!_modeCaptured) return;
        int width = 0;
        int height = 0;
        if (!TryReadDisplayMode(ref width, ref height)) return;
        if (width == _modeBeforeWidth && height == _modeBeforeHeight) return;
        if (width != _desktopWidth || height != _desktopHeight)
        {
            Diag("display changed to " + width + "x" + height + " (not the session size), left as-is");
            return;
        }
        DEVMODE mode = new DEVMODE();
        mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettingsW(null, -1, ref mode)) return;
        mode.dmPelsWidth = _modeBeforeWidth;
        mode.dmPelsHeight = _modeBeforeHeight;
        mode.dmFields = 0x00080000 | 0x00100000; // DM_PELSWIDTH | DM_PELSHEIGHT
        int code = ChangeDisplaySettingsExW(null, ref mode, IntPtr.Zero, 0x01 /* CDS_UPDATEREGISTRY */, IntPtr.Zero);
        Diag("restore display " + _modeBeforeWidth + "x" + _modeBeforeHeight + " (was " + width + "x" + height + ") result=" + code);
    }

    // ---------------- 主循环：泵消息，抓帧改为按需 ----------------
    private static void RunLoop()
    {
        // 预览与快照都改走 pcwork-stream 或按需抓帧，侧车不再有连续取帧的消费者；
        // 这里只负责把 AX 控件的消息跑起来，抓帧由快照请求触发。
        while (!_closing)
        {
            PumpFor(50);
            ReleaseCaptureIfIdle();
        }
    }

    /// <summary>
    /// 一段时间没有快照就把抓帧缓冲还回去。侧车常驻，这些缓冲只在快照时用得到，
    /// 1080p 是 28MB、1440p 是 46MB，一直占着是纯浪费。
    /// </summary>
    private static void ReleaseCaptureIfIdle()
    {
        if (_lastCaptureTick == 0 || _rawFront == null) return;
        if (unchecked(Environment.TickCount - _lastCaptureTick) < CaptureIdleReleaseMs) return;
        // 与 EncodeSnapshotPng 同序加锁（PngGate 在外），避免和快照互相等
        lock (PngGate)
        {
            lock (FrameGate)
            {
                if (_frameBuffer != null) { _frameBuffer.Dispose(); _frameBuffer = null; }
                _rawFront = null;
                _rawBack = null;
                if (_pngBitmap != null) { _pngBitmap.Dispose(); _pngBitmap = null; }
                if (_pngStream != null) { _pngStream.Dispose(); _pngStream = null; }
                Diag("capture buffers released after " + (CaptureIdleReleaseMs / 1000) + "s idle");
            }
        }
        // 刚释放的都是大对象堆上的数组，不压一次 GC 页不会还给系统
        GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce;
        GC.Collect(2, GCCollectionMode.Forced, true, true);
    }

    /** 现抓一帧原始像素放进双缓冲；会话首帧检查与快照请求共用 */
    private static bool CaptureOnce()
    {
        lock (FrameGate)
        {
            byte[] raw;
            int width, height;
            if (!CaptureRaw(out raw, out width, out height)) return false;
            // 停泊位置没让窗口进入合成时只能抓到全黑：重新停泊一次再抓，别把黑图交给宿主
            if (_windowAutoPark && _captureMode != "bitblt" && IsBlankFrame(raw, width, height))
            {
                Diag("blank frame, repark for composition");
                NudgeParkForComposition();
                if (!CaptureRaw(out raw, out width, out height)) return false;
            }
            byte[] previous = _rawFront;
            _rawFront = raw;
            _rawBack = previous;
            _rawWidth = width;
            _rawHeight = height;
            _frameCount++;
            _lastCaptureTick = Environment.TickCount;
            return true;
        }
    }

    /** 抓一帧原始像素（24bpp、行紧密排列）；画面来自 PrintWindow 或 BitBlt */
    private static bool CaptureRaw(out byte[] raw, out int width, out int height)
    {
        raw = null;
        width = 0;
        height = 0;
        try
        {
            RECT rc;
            if (_hwnd == IntPtr.Zero || !GetClientRect(_hwnd, out rc) || rc.Right <= 0 || rc.Bottom <= 0) return false;
            int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
            if (_frameBuffer == null || _frameBuffer.Width != w || _frameBuffer.Height != h)
            {
                if (_frameBuffer != null) _frameBuffer.Dispose();
                _frameBuffer = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            }

            Stopwatch captureWatch = Stopwatch.StartNew();
            using (Graphics g = Graphics.FromImage(_frameBuffer))
            {
                IntPtr hdc = g.GetHdc();
                bool ok;
                if (_captureMode == "bitblt")
                {
                    // BitBlt 直接从窗口 DC 拷像素：对靠 WM_PAINT 绘制的控件更快，
                    // 但对 DirectX 直绘的表面会拿到空白（本机 mstscax 实测全黑）。
                    IntPtr src = GetDC(_hwnd);
                    ok = src != IntPtr.Zero && BitBlt(hdc, 0, 0, w, h, src, 0, 0, SRCCOPY);
                    if (src != IntPtr.Zero) ReleaseDC(_hwnd, src);
                }
                else
                {
                    ok = PrintWindow(_hwnd, hdc, 2);
                }
                g.ReleaseHdc(hdc);
                if (!ok) return false;
            }
            captureWatch.Stop();
            _captureMs = Ewma(_captureMs, captureWatch.Elapsed.TotalMilliseconds);

            int stride = w * 3;
            int size = stride * h;
            if (_rawBack == null || _rawBack.Length < size) _rawBack = new byte[size];
            BitmapData data = _frameBuffer.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                for (int y = 0; y < h; y++)
                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), _rawBack, y * stride, stride);
            }
            finally { _frameBuffer.UnlockBits(data); }

            _frameWidth = w;
            _frameHeight = h;
            raw = _rawBack;
            width = w;
            height = h;
            return true;
        }
        catch (Exception ex)
        {
            Diag("capture failed: " + Describe(ex));
            return false;
        }
    }

    /** 整帧是否全黑：按网格抽样，别把 1080p 全扫一遍 */
    private static bool IsBlankFrame(byte[] raw, int width, int height)
    {
        if (raw == null || width <= 0 || height <= 0) return true;
        int stride = width * 3;
        int stepX = Math.Max(1, width / 64);
        int stepY = Math.Max(1, height / 64);
        for (int y = 0; y < height; y += stepY)
        {
            int row = y * stride;
            for (int x = 0; x < width; x += stepX)
            {
                int i = row + x * 3;
                if (i + 2 >= raw.Length) continue;
                if (raw[i] != 0 || raw[i + 1] != 0 || raw[i + 2] != 0) return false;
            }
        }
        return true;
    }

    /**
     * 把原始像素编码成无损 PNG；快照与 IPC 的 snapshot 命令共用。
     * 位图与流都复用，调用方必须持有 PngGate。
     */
    private static byte[] EncodePng(byte[] raw, int width, int height)
    {
        if (raw == null || width <= 0 || height <= 0) return null;
        Stopwatch encodeWatch = Stopwatch.StartNew();
        if (_pngBitmap == null || _pngBitmap.Width != width || _pngBitmap.Height != height)
        {
            if (_pngBitmap != null) _pngBitmap.Dispose();
            _pngBitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb);
        }

        int stride = width * 3;
        BitmapData data = _pngBitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
        try
        {
            for (int y = 0; y < height; y++)
                Marshal.Copy(raw, y * stride, new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), stride);
        }
        finally { _pngBitmap.UnlockBits(data); }

        if (_pngStream == null) _pngStream = new MemoryStream(1 << 22);
        else _pngStream.SetLength(0);
        _pngBitmap.Save(_pngStream, ImageFormat.Png);
        encodeWatch.Stop();
        _encodeMs = Ewma(_encodeMs, encodeWatch.Elapsed.TotalMilliseconds);
        return _pngStream.ToArray();
    }

    /**
     * 抓一帧并编码成 PNG。
     * 侧车没有连续抓帧的消费者，编码时直接读 _rawFront，不再拷一份；PngGate 让两个入口串行。
     */
    private static byte[] EncodeSnapshotPng(out int width, out int height)
    {
        lock (PngGate)
        {
            lock (FrameGate)
            {
                width = _rawWidth;
                height = _rawHeight;
                if (_rawFront == null || width <= 0 || height <= 0) return null;
                if (_rawFront.Length < width * 3 * height) return null;
                return EncodePng(_rawFront, width, height);
            }
        }
    }

    /** 指数滑动平均，窗口取 1/8，避免单帧抖动影响读数 */
    private static double Ewma(double previous, double sample)
    {
        return previous <= 0 ? sample : previous * 0.875 + sample * 0.125;
    }

    private static void PumpFor(int ms)
    {
        long end = Environment.TickCount + ms;
        while (Environment.TickCount < end)
        {
            MSG msg;
            while (PeekMessageW(out msg, IntPtr.Zero, 0, 0, 1))
            {
                TranslateMessage(ref msg);
                DispatchMessageW(ref msg);
            }
            Thread.Sleep(4);
        }
    }

    // ---------------- 命令通道 ----------------
    private static StreamReader _commandReader;

    /// <summary>
    /// 由 SYSTEM 服务以完整令牌投递时没有控制台，事件与命令改走宿主在 127.0.0.1 上监听的 TCP。
    /// 连上后先发一行握手 nonce，宿主核对无误才会把这条连接当成命令通道。
    /// </summary>
    private static bool ConnectIpcPort()
    {
        int deadline = Environment.TickCount + 5000;
        while (true)
        {
            TcpClient client = new TcpClient();
            try
            {
                client.Connect(IPAddress.Loopback, _ipcPort);
                NetworkStream stream = client.GetStream();
                _ipcClient = client;
                _ipcStream = stream;
                _ipcWriter = new StreamWriter(stream, new UTF8Encoding(false));
                _ipcWriter.AutoFlush = true;
                if (!string.IsNullOrEmpty(_ipcToken))
                {
                    _ipcWriter.WriteLine(_ipcToken);
                }
                StartCommandReader(new StreamReader(stream, new UTF8Encoding(false)));
                Diag("ipc port connected: 127.0.0.1:" + _ipcPort);
                return true;
            }
            catch (Exception ex)
            {
                client.Close();
                if (Environment.TickCount > deadline)
                {
                    Diag("ipc port connect failed: 127.0.0.1:" + _ipcPort + " " + ex.GetType().Name + ": " + ex.Message);
                    return false;
                }
                Thread.Sleep(100);
            }
        }
    }

    private static void StartCommandReader(StreamReader reader) { _commandReader = reader; }

    /// <summary>起命令读取线程。stdin 密码模式下 LoadPassword 已经把第一行读掉了，这里复用同一个 reader。</summary>
    private static void StartCommands()
    {
        Thread reader = new Thread(ReadCommands);
        reader.IsBackground = true;
        reader.Name = "pcwork-commands";
        reader.Start();
    }

    private static void ReadCommands()
    {
        try
        {
            StreamReader reader = _commandReader ?? new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            while (!_closing)
            {
                string line = reader.ReadLine();
                if (line == null)
                {
                    // EOF 与 close 命令是两条正常退出路径，日志要能分开
                    Diag("command reader eof closing=" + _closing);
                    break;
                }
                line = line.Trim();
                if (line.Length == 0) continue;
                HandleCommand(line);
            }
        }
        catch (Exception ex) { Diag("command reader failed: " + Describe(ex)); }
        _closing = true;
    }

    private static void HandleCommand(string line)
    {
        string id = Field(line, "id");
        string cmd = Field(line, "cmd");
        if (string.IsNullOrEmpty(cmd)) { Reply(id, false, null, "missing cmd"); return; }

        if (cmd == "status")
        {
            Reply(id, true, StatusJson(), null);
            return;
        }
        if (cmd == "diag")
        {
            // 宿主等不及了要原因：置个标记，让主线程在下一次循环里打一条即时快照。
            // 不在这里直接读控件属性。命令跑在读取线程上，跨线程碰 STA 对象会踩套间。
            _diagRequested = true;
            Reply(id, true, "{\"pending\":true}", null);
            return;
        }
        if (cmd == "snapshot")
        {
            string path = Field(line, "path");
            if (string.IsNullOrEmpty(path)) { Reply(id, false, null, "missing path"); return; }
            int rawWidth, rawHeight;
            if (!CaptureOnce()) { Reply(id, false, null, "capture failed"); return; }
            byte[] png = EncodeSnapshotPng(out rawWidth, out rawHeight);
            if (png == null) { Reply(id, false, null, "no frame yet"); return; }
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                File.WriteAllBytes(path, png);
                Reply(id, true, "{\"path\":" + Quote(path) + ",\"bytes\":" + png.Length +
                                ",\"width\":" + rawWidth + ",\"height\":" + rawHeight + "}", null);
            }
            catch (Exception ex) { Reply(id, false, null, Describe(ex)); }
            return;
        }
        if (cmd == "display")
        {
            int width = int.Parse(Field(line, "width") ?? "0");
            int height = int.Parse(Field(line, "height") ?? "0");
            int scale = int.Parse(Field(line, "scale") ?? "100");
            if (width < 200 || height < 200) { Reply(id, false, null, "宽高太小"); return; }
            string result = ApplyDisplaySize(width, height, scale);
            Reply(id, true, result, null);
            return;
        }
        if (cmd == "close")
        {
            Diag("command close requested keepSession=" + (_keepSession ? "true" : "false"));
            // 回包后宿主就收进程，所以先在这里发注销请求（纯 Win32，不碰 mstscax），
            // 断连与等待注销留给主线程的 Cleanup
            RequestLogoff();
            Reply(id, true, "{\"closing\":true,\"session\":" + _sessionId + ",\"keepSession\":" + (_keepSession ? "true" : "false") + "}", null);
            _closing = true;
            return;
        }
        Reply(id, false, null, "unknown cmd " + cmd);
    }

    /// <summary>
    /// 动态调整远端桌面分辨率。IMsRdpClient9::UpdateSessionDisplaySettings 是官方入口（Win8.1+），
    /// 失败时退回 IMsRdpClient10::Reconnect(width,height)。宿主窗口同步改尺寸，
    /// 否则 mstscax 会把新桌面缩放塞进旧窗口、PrintWindow 抓到的就是带黑边的缩略图。
    /// </summary>
    private static string ApplyDisplaySize(int width, int height, int scale)
    {
        int hr = unchecked((int)0x80004005);
        bool viaReconnect = false;
        if (_hwnd != IntPtr.Zero)
        {
            // SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
            SetWindowPos(_hwnd, IntPtr.Zero, 0, 0, width, height, 0x0002u | 0x0004u | 0x0010u);
            // 窗口变窄后原来那一列可能落到屏幕外，重新压回 1 px
            if (_windowAutoPark) ParkWindowWithOverlap(1);
            PumpFor(150);
        }
        if (_pClient9 != IntPtr.Zero)
        {
            RawCom.UpdateDisplayFn update = (RawCom.UpdateDisplayFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(_pClient9, 69), typeof(RawCom.UpdateDisplayFn));
            hr = update(_pClient9, (uint)width, (uint)height, (uint)width, (uint)height, 0u, (uint)scale, (uint)scale);
            Diag("UpdateSessionDisplaySettings(" + width + "x" + height + ") hr=0x" + hr.ToString("X8"));
            // E_UNEXPECTED 表示控件还没准备好接收显示设置，按官方说法等一会儿再试；
            // 仍然失败就退回 Reconnect（会重建连接，画面会断一下）
            if (hr == unchecked((int)0x8000FFFF))
            {
                PumpFor(1500);
                hr = update(_pClient9, (uint)width, (uint)height, (uint)width, (uint)height, 0u, (uint)scale, (uint)scale);
                Diag("UpdateSessionDisplaySettings retry hr=0x" + hr.ToString("X8"));
            }
        }
        if (hr != 0 && _pClient9 != IntPtr.Zero)
        {
            RawCom.ResizeFn reconnect = (RawCom.ResizeFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(_pClient9, 66), typeof(RawCom.ResizeFn));
            hr = reconnect(_pClient9, (uint)width, (uint)height);
            viaReconnect = true;
            Diag("Reconnect(" + width + "x" + height + ") hr=0x" + hr.ToString("X8"));
        }
        PumpFor(600);
        _displayWidth = width;
        _displayHeight = height;
        return "{\"width\":" + width + ",\"height\":" + height + ",\"hr\":" + hr +
               ",\"viaReconnect\":" + (viaReconnect ? "true" : "false") +
               ",\"frameWidth\":" + _frameWidth + ",\"frameHeight\":" + _frameHeight + "}";
    }

    private static void Reply(string id, bool ok, string resultJson, string error)
    {
        StringBuilder sb = new StringBuilder("{\"id\":").Append(Quote(id ?? "")).Append(",\"ok\":").Append(ok ? "true" : "false");
        if (ok) sb.Append(",\"result\":").Append(resultJson ?? "null");
        else sb.Append(",\"error\":").Append(Quote(error ?? "unknown"));
        Emit(sb.Append('}').ToString());
    }

    private static string StatusJson()
    {
        // 首帧还没抓过就顺手抓一次：宽高和 frames 只能由这里或快照请求产生。
        // 抓过之后不再补抓，否则空闲释放掉的缓冲会被每一次状态查询重新分配回来。
        if (_frameCount == 0 && !_closing) CaptureOnce();
        lock (FrameGate)
        {
            return "{\"session\":" + _sessionId +
                   ",\"pid\":" + Process.GetCurrentProcess().Id +
                   ",\"width\":" + _frameWidth +
                   ",\"height\":" + _frameHeight +
                   ",\"frames\":" + _frameCount +
                   ",\"port\":" + _actualPort +
                   ",\"capture\":\"" + _captureMode + "\"" +
                   ",\"desktopWidth\":" + _displayWidth +
                   ",\"desktopHeight\":" + _displayHeight +
                   ",\"captureMs\":" + Math.Round(_captureMs, 1).ToString(CultureInfo.InvariantCulture) +
                   ",\"encodeMs\":" + Math.Round(_encodeMs, 1).ToString(CultureInfo.InvariantCulture) + "}";
        }
    }

    private static string Field(string json, string key)
    {
        string token = "\"" + key + "\"";
        int at = json.IndexOf(token, StringComparison.Ordinal);
        if (at < 0) return null;
        int colon = json.IndexOf(':', at + token.Length);
        if (colon < 0) return null;
        int i = colon + 1;
        while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
        if (i >= json.Length) return null;
        if (json[i] == '"')
        {
            StringBuilder sb = new StringBuilder();
            for (int p = i + 1; p < json.Length; p++)
            {
                char c = json[p];
                if (c == '\\' && p + 1 < json.Length)
                {
                    char n = json[++p];
                    if (n == 'n') sb.Append('\n');
                    else if (n == 'r') sb.Append('\r');
                    else if (n == 't') sb.Append('\t');
                    else sb.Append(n);
                    continue;
                }
                if (c == '"') break;
                sb.Append(c);
            }
            return sb.ToString();
        }
        int end = i;
        while (end < json.Length && json[end] != ',' && json[end] != '}') end++;
        return json.Substring(i, end - i).Trim();
    }

    // ---------------- HTTP 预览 ----------------
    private static string QueryParam(string query, string name)
    {
        foreach (string pair in query.Split('&'))
        {
            if (pair.Length == 0) continue;
            int eq = pair.IndexOf('=');
            string key = eq >= 0 ? pair.Substring(0, eq) : pair;
            if (key != name) continue;
            if (eq < 0) return "";
            try { return Uri.UnescapeDataString(pair.Substring(eq + 1)); }
            catch { return null; }
        }
        return null;
    }

    // 固定时间比较：长度固定为 32 的十六进制串，逐字符累计差异后一次判定
    private static bool PreviewTokenOk(string token)
    {
        string expected = _previewToken;
        if (token == null || expected == null || token.Length != expected.Length) return false;
        int diff = 0;
        for (int i = 0; i < expected.Length; i++) diff |= token[i] ^ expected[i];
        return diff == 0;
    }

    private static void StartHttp()
    {
        TcpListener listener = new TcpListener(IPAddress.Loopback, _httpPort);
        listener.Start();
        _actualPort = ((IPEndPoint)listener.LocalEndpoint).Port;
        Diag("preview listening on 127.0.0.1:" + _actualPort);
        Thread accept = new Thread(delegate ()
        {
            while (!_closing)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch { return; }
                Thread handler = new Thread(delegate () { ServeClient(client); });
                handler.IsBackground = true;
                handler.Start();
            }
        });
        accept.IsBackground = true;
        accept.Start();
    }

    private static void ServeClient(TcpClient client)
    {
        try
        {
            using (client)
            {
                client.NoDelay = true;
                NetworkStream ns = client.GetStream();
                StreamReader reader = new StreamReader(ns, Encoding.ASCII);
                string requestLine = reader.ReadLine();
                if (requestLine == null) return;
                string dump;
                while (!string.IsNullOrEmpty(dump = reader.ReadLine())) { }

                string[] parts = requestLine.Split(' ');
                string target = parts.Length >= 2 ? parts[1] : "/";
                int mark = target.IndexOf('?');
                string path = mark >= 0 ? target.Substring(0, mark) : target;
                string query = mark >= 0 ? target.Substring(mark + 1) : "";
                if (!PreviewTokenOk(QueryParam(query, "token")))
                {
                    WriteHttp(ns, "401 Unauthorized", "text/plain", new byte[0]);
                    return;
                }

                if (path == "/shot.png")
                {
                    // 后台不再连续抓帧，快照现抓一帧：旧像素会让调用方看到过期画面
                    if (!CaptureOnce()) { WriteHttp(ns, "503 Service Unavailable", "text/plain", new byte[0]); return; }
                    int rawWidth, rawHeight;
                    byte[] png = EncodeSnapshotPng(out rawWidth, out rawHeight);
                    if (png == null) { WriteHttp(ns, "503 Service Unavailable", "text/plain", new byte[0]); return; }
                    WriteHttp(ns, "200 OK", "image/png", png);
                    return;
                }
                if (path == "/stats")
                {
                    WriteHttp(ns, "200 OK", "application/json", Encoding.UTF8.GetBytes(StatusJson()));
                    return;
                }
                WriteHttp(ns, "404 Not Found", "text/plain", new byte[0]);
            }
        }
        catch (Exception)
        {
            // 浏览器关标签页即断开，属正常
        }
    }

    private static void WriteHttp(NetworkStream ns, string status, string contentType, byte[] body)
    {
        byte[] head = Encoding.ASCII.GetBytes(
            "HTTP/1.1 " + status + "\r\nContent-Type: " + contentType +
            "\r\nCache-Control: no-store\r\nContent-Length: " + body.Length + "\r\n\r\n");
        ns.Write(head, 0, head.Length);
        if (body.Length > 0) ns.Write(body, 0, body.Length);
        ns.Flush();
    }
}

[ComImport, Guid("C1E6743A-41C1-4A74-832A-0DD06C1C7A0E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMsTscNonScriptable
{
    void put_ClearTextPassword([MarshalAs(UnmanagedType.BStr)] string password);
}

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMsRdpExtendedSettings
{
    [PreserveSig]
    int put_Property([MarshalAs(UnmanagedType.BStr)] string propertyName, [MarshalAs(UnmanagedType.Struct)] object value);

    [PreserveSig]
    int get_Property([MarshalAs(UnmanagedType.BStr)] string propertyName, [MarshalAs(UnmanagedType.Struct)] out object value);
}

internal static class RawCom
{
    [DllImport("ole32.dll", EntryPoint = "CoInitializeSecurity")]
    internal static extern int CoInitSecurity(IntPtr pVoid, int cAuthSvc, IntPtr asAuthSvc, IntPtr pReserved1,
        uint authnLevel, uint impLevel, IntPtr pAuthList, uint capabilities, IntPtr pReserved3);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int QueryInterfaceFn(IntPtr self, IntPtr iid, out IntPtr outPtr);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int NoArgFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutBstrFn(IntPtr self, [MarshalAs(UnmanagedType.BStr)] string value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutBoolFn(IntPtr self, short value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetBoolFn(IntPtr self, out short value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutIntFn(IntPtr self, int value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetPtrFn(IntPtr self, out IntPtr outPtr);
    // IMsRdpClient9::UpdateSessionDisplaySettings(w, h, physicalW, physicalH, orientation, desktopScale, deviceScale)
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int UpdateDisplayFn(IntPtr self, uint width, uint height, uint physicalWidth,
        uint physicalHeight, uint orientation, uint desktopScale, uint deviceScale);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int ResizeFn(IntPtr self, uint width, uint height);

    internal static IntPtr Slot(IntPtr pUnk, int index)
    {
        IntPtr vtbl = Marshal.ReadIntPtr(pUnk);
        return Marshal.ReadIntPtr(vtbl, index * IntPtr.Size);
    }

    internal static IntPtr QI(IntPtr pUnk, Guid iid)
    {
        QueryInterfaceFn qi = (QueryInterfaceFn)Marshal.GetDelegateForFunctionPointer(Slot(pUnk, 0), typeof(QueryInterfaceFn));
        byte[] raw = iid.ToByteArray();
        IntPtr pIid = Marshal.AllocCoTaskMem(16);
        Marshal.Copy(raw, 0, pIid, 16);
        IntPtr result;
        int hr = qi(pUnk, pIid, out result);
        Marshal.FreeCoTaskMem(pIid);
        return hr == 0 ? result : IntPtr.Zero;
    }
}
/// <summary>
/// 控件的连接点接口（IConnectionPointContainer / IConnectionPoint）。这里只有一个用途：
/// 把 RdpEventSink 挂到 IMsTscAxEvents 上，让控件的连接判决以日志形式落下来。
/// </summary>
[ComImport, Guid("B196B284-BAB4-101A-B69C-00AA00341D07"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IConnectionPointContainer
{
    [PreserveSig] int EnumConnectionPoints(out IntPtr ppEnum);
    [PreserveSig] int FindConnectionPoint(ref Guid riid, out IConnectionPoint ppCP);
}

[ComImport, Guid("B196B286-BAB4-101A-B69C-00AA00341D07"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IConnectionPoint
{
    [PreserveSig] int GetConnectionInterface(out Guid pIID);
    [PreserveSig] int GetConnectionPointContainer(out IConnectionPointContainer ppCPC);
    [PreserveSig] int Advise(IntPtr pUnkSink, out int pdwCookie);
    [PreserveSig] int Unadvise(int dwCookie);
    [PreserveSig] int EnumConnections(out IntPtr ppEnum);
}

/// <summary>
/// 控件事件接口 IMsTscAxEvents（dispinterface）。只声明用得上的成员：dispinterface 按
/// DispId 分派，未声明的成员调用返回 DISP_E_MEMBERNOTFOUND，控件自己会忽略，不影响连接。
/// DispId 由 mstscax.dll 类型库实测得到（注意 OnLogonError 是 22，不是常见的 23）。
/// </summary>
[ComImport, Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
internal interface IMsTscAxEvents
{
    [DispId(1)] void OnConnecting();
    [DispId(2)] void OnConnected();
    [DispId(3)] void OnLoginComplete();
    [DispId(4)] void OnDisconnected(int disconnectReason);
    [DispId(10)] void OnFatalError(int errorCode);
    [DispId(11)] void OnWarning(int warningCode);
    [DispId(12)] void OnRemoteDesktopSizeChange(int width, int height);
    [DispId(22)] void OnLogonError(int lError);
}

/// <summary>
/// 事件接收器。必须 ComVisible + ClassInterface(None)，Marshal.GetComInterfaceForObject
/// 才能把它的 IDispatch 交给连接点。
/// </summary>
[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
internal sealed class RdpEventSink : IMsTscAxEvents
{
    internal static Action<string> Log;

    private static void Emit(string text) { try { if (Log != null) Log(text); } catch { } }

    // 建会话失败时只有这个字段能说明 RDP 层为什么断开，诊断行要读它。
    internal static int LastDisconnectReason;

    public void OnConnecting() { LastDisconnectReason = 0; Emit("RDP event OnConnecting"); }
    public void OnConnected() { Emit("RDP event OnConnected"); }
    public void OnLoginComplete() { Emit("RDP event OnLoginComplete"); }
    public void OnDisconnected(int disconnectReason) { LastDisconnectReason = disconnectReason; Emit("RDP event OnDisconnected reason=" + disconnectReason); }
    public void OnFatalError(int errorCode) { Emit("RDP event OnFatalError code=" + errorCode); }
    public void OnWarning(int warningCode) { Emit("RDP event OnWarning code=" + warningCode); }
    public void OnRemoteDesktopSizeChange(int width, int height) { Emit("RDP event size " + width + "x" + height); }
    public void OnLogonError(int lError) { Emit("RDP event OnLogonError code=" + lError); }
}
