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

internal static partial class PcworkSidecar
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

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformationW(IntPtr h, int index, StringBuilder info, int len, out int needed);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr h);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsWindowVisible(IntPtr hwnd);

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
        string id = Json.Str(line, "id");
        string cmd = Json.Str(line, "cmd");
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
            string path = Json.Str(line, "path");
            if (string.IsNullOrEmpty(path)) { Reply(id, false, null, "missing path"); return; }
            int rawWidth, rawHeight;
            if (!CaptureOnce()) { Reply(id, false, null, CaptureBlocked ?? "capture failed"); return; }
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
            int width = int.Parse(Json.Str(line, "width") ?? "0");
            int height = int.Parse(Json.Str(line, "height") ?? "0");
            int scale = int.Parse(Json.Str(line, "scale") ?? "100");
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
                    if (!CaptureOnce())
                    {
                        // 控制台锁屏或窗口最小化：宿主收到这个原因改用子会话内的抓屏
                        if (CaptureBlocked != null)
                        {
                            WriteHttp(ns, "409 Conflict", "text/plain", Encoding.UTF8.GetBytes(CaptureBlocked));
                            return;
                        }
                        WriteHttp(ns, "503 Service Unavailable", "text/plain", new byte[0]);
                        return;
                    }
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
}
