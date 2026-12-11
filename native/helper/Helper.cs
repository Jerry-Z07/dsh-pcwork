// PCWork 会话内 helper（spike 版）
// 职责：运行在子会话内，通过命名管道接收命令并执行真实输入 / 抓帧。
// 设计要点：
//   1) 由子会话登录時の Run 项拉起，父进程是子会话自己的 explorer，因此天然拥有会话内权限；
//   2) 启动即做会话守卫：只有当前进程会话 != console 会话时才继续，console 里启动直接退出；
//   3) 协议为按行 JSON：请求 {"id":1,"cmd":"click","x":100,"y":200}，应答 {"id":1,"ok":true,...}。
// 编译：csc /nologo /out:helper_stub.exe helper_stub.cs /r:System.Drawing.dll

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

internal static partial class HelperStub
{
    // ---------- Win32 ----------
    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentProcessId();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetCursorPos(out POINT p);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetCursorInfo(ref CURSORINFO info);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetIconInfo(IntPtr icon, out ICONINFO info);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(POINT point);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, uint length, out uint needed);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

    [DllImport("advapi32.dll")]
    private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool BitBlt(IntPtr dest, int x, int y, int width, int height,
        IntPtr source, int sourceX, int sourceY, uint rop);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool DeleteObject(IntPtr obj);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll")]
    private static extern uint GetOEMCP();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetFocus(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetKeyboardLayout(uint threadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetKeyboardLayoutList(int count, IntPtr[] list);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadKeyboardLayoutW(string id, uint flags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnloadKeyboardLayout(IntPtr hkl);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetGUIThreadInfo(uint threadId, ref GUITHREADINFO info);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessageW(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("imm32.dll")]
    private static extern uint ImmGetProperty(IntPtr hkl, uint index);


    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder className, int count);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }

    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT { public uint type; public INPUTUNION u; }

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x01000;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint WM_INPUTLANGCHANGEREQUEST = 0x0050;
    private const uint KLF_NOTELLSHELL = 0x0080;
    private const uint IGP_PROPERTY = 0x00000004;
    // 置位表示输入法会处理 SendInput 注入的 Unicode（VK_PACKET），文字可能被收进候选框。
    private const uint IME_PROP_ACCEPT_WIDE_VKEY = 0x00000020;
    private const string PASS_THROUGH_LAYOUT = "00000409";

    private static string _logPath;
    private static string _beaconPath;
    /// <summary>单实例闸门：进程活着就一直占着，别让 GC 把它收走</summary>
    private static Mutex _singleInstance;
    // 安全桌面线程持有的 Winlogon 桌面句柄，进程退出前一直有效
    private static IntPtr _secureDesktop = IntPtr.Zero;
    // exec 的熔断参数：单条命令的硬超时与「回给宿主的文本」上限（缓冲区另算，见 OutputSink）
    private const string BuildStamp = "2026-12-06T14:14+high-input";
    private static readonly Dictionary<long, string> _passMeta = new Dictionary<long, string>();

    private static int _execTimeoutMs = 120000;
    private static int _execMaxBytes = 65536;
    // 后台命令：日志文件的字节上限，以及正在跑的进程表（pid 到收尾线程）
    private static int _execLogMaxBytes = 33554432;
    private static readonly object _execJobsLock = new object();
    private static readonly Dictionary<int, ExecJob> _execJobs = new Dictionary<int, ExecJob>();

    // 牌子的开关、按钮与自注销都写同一份日志，不要各写一份。
    // 两个管道槽会同时写：AppendAllText 各自开句柄，抢同一个文件时会整行丢掉
    private static readonly object _logLock = new object();

    internal static void Log(string message)
    {
        string line = DateTime.Now.ToString("HH:mm:ss.fff") + " " + message;
        lock (_logLock)
        {
            try { if (_logPath != null) File.AppendAllText(_logPath, line + Environment.NewLine, Encoding.UTF8); } catch { }
        }
        try { Console.WriteLine(line); } catch { }
    }

    private static void Beacon(string message)
    {
        try { if (_beaconPath != null) File.AppendAllText(_beaconPath, message + Environment.NewLine, Encoding.UTF8); } catch { }
    }

    private static int Main(string[] args)
    {
        string pipeName = Arg(args, "--pipe", null);
        _logPath = Arg(args, "--log", null);
        _beaconPath = Arg(args, "--beacon", null);
        bool force = Has(args, "--force");
        bool badge = Arg(args, "--badge", "1") != "0";
        int idleSeconds = int.Parse(Arg(args, "--idle", "600"));
        int instances = int.Parse(Arg(args, "--instances", "2"));
        _execTimeoutMs = int.Parse(Arg(args, "--exec-timeout-ms", "120000"));
        _execMaxBytes = int.Parse(Arg(args, "--exec-max-bytes", "65536"));
        _execLogMaxBytes = int.Parse(Arg(args, "--exec-log-max-bytes", "33554432"));
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        // 提权执行只跑一条命令：由启动器以 High 令牌拉起，不建管道、不挂状态牌。
        string execOnce = Arg(args, "--exec-once", null);
        if (execOnce != null) return ExecOnce(execOnce, Arg(args, "--result", null));
        // 高权限输入中继：同样由启动器以完整令牌拉起，只处理输入命令，不碰 OpenInputDesktop。
        string inputRelay = Arg(args, "--input-relay", null);
        if (inputRelay != null) return InputRelay(inputRelay, Arg(args, "--input-token", null));
        // 安全桌面 helper：由启动器以 winlogon 令牌投递到 Winlogon 桌面，只抓帧和注入输入。
        string secureDesktop = Arg(args, "--secure-desktop", null);
        if (secureDesktop != null) return SecureDesktop(secureDesktop, Arg(args, "--secure-token", null));
        if (string.IsNullOrEmpty(pipeName)) { Log("missing --pipe"); return 4; }

        uint sessionId = 0;
        ProcessIdToSessionId(GetCurrentProcessId(), out sessionId);
        uint consoleId = WTSGetActiveConsoleSessionId();
        bool isMulti = sessionId != consoleId;

        string info = string.Format("session={0} console={1} child={2} pid={3}",
            sessionId, consoleId, isMulti, GetCurrentProcessId());
        Log("helper start " + info);
        Beacon(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " START " + info);

        if (!isMulti && !force)
        {
            Log("session guard: running in console session, exit");
            Beacon("GUARD-EXIT console session");
            return 3;
        }

        // 一次登录里可能有两条注入通道各拉起一个 helper（登录项与服务直投）。
        // 第二个实例连不上已经建立的管道，只会再挂一块收不到推送的状态牌，牌面永远停在「正在连接宿主…」。
        bool fresh;
        _singleInstance = new Mutex(true, @"Local\pcwork-helper-" + pipeName, out fresh);
        if (!fresh)
        {
            Log("helper already running for " + pipeName + ", exit");
            Beacon("DUP-EXIT " + info);
            return 5;
        }

        // 状态牌只挂在真正的子会话里：console 里带 --force 起 helper 是调试路径，
        // 那块桌面上亮一块能注销自己的牌子就太危险了
        if (badge && isMulti)
        {
            SessionBadge.SelfClose = LogoffOwnSession;
            SessionBadge.Start();
        }

        // 起一个线程做抓帧/输入服务，主线程保持存活
        Thread worker = new Thread(delegate () { Serve(pipeName, idleSeconds, instances); });
        worker.IsBackground = false;
        worker.Start();
        worker.Join();
        Log("helper exit");
        return 0;
    }

    /// <summary>进行中的客户端连接数：有连接时常驻，宁可留着也不按空闲踢掉。</summary>
    private static int _activeClients;
    /// <summary>还在跑的延迟命令数：连接断了也不能按空闲把 helper 收掉，那会连带杀掉子进程。</summary>
    private static int _deferred;
    private static volatile bool _stop;
    private static long _lastActivityTicks = DateTime.UtcNow.Ticks;
    private static int _served;

    /// <summary>
    /// 监听循环：起 <paramref name="instances"/> 个并发管道实例，各自阻塞在自己的线程上，
    /// 所以面板、模型工具、外部测试脚本可以同时连。单实例时后来的连接会 ETIMEDOUT。
    /// </summary>
    private static void Serve(string pipeName, int idleSeconds, int instances)
    {
        Thread[] slots = new Thread[Math.Max(1, instances)];
        for (int i = 0; i < slots.Length; i++)
        {
            int index = i;
            Thread slot = new Thread(delegate () { PipeSlot(pipeName, index); });
            slot.IsBackground = true;
            slot.Name = "pipe-slot-" + i;
            slot.Start();
            slots[i] = slot;
        }

        while (!_stop)
        {
            Thread.Sleep(500);
            if (Volatile.Read(ref _activeClients) > 0 || Volatile.Read(ref _deferred) > 0) continue;
            DateTime last = new DateTime(Interlocked.Read(ref _lastActivityTicks), DateTimeKind.Utc);
            if ((DateTime.UtcNow - last).TotalSeconds < idleSeconds) continue;
            _stop = true;
            Log("idle timeout while waiting for client, requests served=" + Volatile.Read(ref _served));
        }
        Log("pipe server idle timeout");
    }

    /// <summary>一个管道实例的生命周期：建 server → 等连接 → 逐行服务 → 关掉，再重建。</summary>
    private static void PipeSlot(string pipeName, int index)
    {
        while (!_stop)
        {
            NamedPipeServerStream server = null;
            try
            {
                server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 4,
                    PipeTransmissionMode.Byte, PipeOptions.None);
                Log("pipe server waiting: " + pipeName + " slot=" + index);
                server.WaitForConnection();
                Interlocked.Increment(ref _activeClients);
                Log("pipe client connected slot=" + index + " active=" + Volatile.Read(ref _activeClients));
                using (StreamReader reader = new StreamReader(server, new UTF8Encoding(false)))
                using (StreamWriter writer = new StreamWriter(server, new UTF8Encoding(false)))
                {
                    writer.AutoFlush = true;
                    // 延迟命令的应答由工作线程写，和槽线程的应答共用同一个 writer
                    object writeLock = new object();
                    Action<string> send = delegate (string reply)
                    {
                        lock (writeLock)
                        {
                            try { if (server.IsConnected) writer.WriteLine(reply); } catch { }
                        }
                    };
                    while (true)
                    {
                        string line = reader.ReadLine();
                        if (line == null) { Log("pipe closed by client slot=" + index); break; }
                        if (line.Length == 0) continue;
                        // exec 可能跑几十秒：占着槽线程会让同一条管道上的 hud、截取画面一起排队
                        if (Json.Str(line, "cmd") == "exec")
                        {
                            string captured = line;
                            Thread work = new Thread(delegate ()
                            {
                                Interlocked.Increment(ref _deferred);
                                try
                                {
                                    string deferred = Handle(captured);
                                    if (deferred != null) send(deferred);
                                    Interlocked.Exchange(ref _lastActivityTicks, DateTime.UtcNow.Ticks);
                                }
                                finally { Interlocked.Decrement(ref _deferred); }
                            });
                            work.IsBackground = true;
                            work.Name = "exec-slot-" + index;
                            work.Start();
                            continue;
                        }
                        string reply = Handle(line);
                        if (reply == null) break;
                        send(reply);
                        Interlocked.Increment(ref _served);
                        Interlocked.Exchange(ref _lastActivityTicks, DateTime.UtcNow.Ticks);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("pipe error: " + ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                try { if (server != null) { if (server.IsConnected) { } server.Dispose(); } } catch { }
                if (server != null) Interlocked.Decrement(ref _activeClients);
            }
        }
        Log("pipe slot stopping");
    }


    private static string Handle(string line)
    {
        string cmd = Json.Str(line, "cmd");
        string id = Json.Str(line, "id");
        if (id == null) id = "0";
        try
        {
            // 前台或目标窗口是提权窗口时 Medium 的注入会被 UIPI 丢掉：如实回 needs_high，
            // 由调用方换 High 中继重投，不能回成功让调用方以为已经点到
            if (InputCommand(cmd) && NeedsHighInput(cmd, line))
                return Reply(id, false, "\"error\":\"needs_high\"");

            if (cmd == "ping")
                return Reply(id, true, "\"session\":" + CurrentSession() + ",\"pid\":" + GetCurrentProcessId());

            if (cmd == "info")
                return Reply(id, true, InfoJson());

            if (cmd == "clipboard")
            {
                string body;
                return Reply(id, TryClipboardRead(out body), body);
            }

            if (cmd == "clipboard-set")
            {
                string body;
                return Reply(id, TryClipboardWrite(Json.Str(line, "text") ?? "", out body), body);
            }

            if (cmd == "hud")
            {
                // 宿主每 3 秒推一次：牌面自己按秒走表，这里只校一次钟；
                // 用户点了「确认关闭」就把 closeRequested 带回去，由宿主走正常收尾
                SessionBadge.Update(
                    Json.Str(line, "owner") ?? "",
                    ParseClamped(Json.Str(line, "ageMs"), 0, 0, int.MaxValue),
                    ParseClamped(Json.Str(line, "idleMs"), 0, 0, int.MaxValue),
                    (Json.Str(line, "autoClose") ?? "true") == "true",
                    ParseClamped(Json.Str(line, "closeInMs"), 0, 0, int.MaxValue),
                    ParseClamped(Json.Str(line, "waiting"), 0, 0, 99),
                    (Json.Str(line, "closing") ?? "false") == "true",
                    (Json.Str(line, "busy") ?? "false") == "true");
                return Reply(id, true, "\"mode\":\"" + SessionBadge.ModeName() + "\""
                    + ",\"visible\":" + (SessionBadge.Visible() ? "true" : "false")
                    + ",\"closeRequested\":" + (SessionBadge.CloseRequested() ? "true" : "false"));
            }

            if (cmd == "cursor")
                return Reply(id, true, CursorJson());

            if (cmd == "caret")
                return Reply(id, true, CaretJson());

            if (cmd == "move")
            {
                int x = int.Parse(Json.Str(line, "x") ?? "0");
                int y = int.Parse(Json.Str(line, "y") ?? "0");
                bool ok = MoveTo(x, y);
                return Reply(id, ok, "\"x\":" + x + ",\"y\":" + y);
            }

            if (cmd == "click")
            {
                int x = int.Parse(Json.Str(line, "x") ?? "0");
                int y = int.Parse(Json.Str(line, "y") ?? "0");
                string button = Json.Str(line, "button") ?? "left";
                POINT before;
                bool hadCursor = GetCursorPos(out before);
                // 定位失败还继续按键，等于在旧坐标上点一下并回 ok：必须在这里就失败
                if (!MoveTo(x, y))
                    return Reply(id, false, "\"error\":\"move_failed\",\"x\":" + x + ",\"y\":" + y + ",\"button\":\"" + button + "\"");
                // 指针本来就在这个位置就不用等悬停生效：连点同一处时这 60ms 会翻倍到整条链路
                if (!hadCursor || before.X != x || before.Y != y) Thread.Sleep(60);
                bool ok = Click(button);
                return Reply(id, ok, "\"x\":" + x + ",\"y\":" + y + ",\"button\":\"" + button + "\"");
            }

            if (cmd == "type")
            {
                string text = Json.Str(line, "text") ?? "";
                if (text.Length == 0) return Reply(id, true, "\"length\":0");
                ImeLayoutGuard guard = BeginImeLayoutGuard();
                try { TypeText(text); }
                finally { EndImeLayoutGuard(guard); }
                string body = "\"length\":" + text.Length;
                // 会吞注入 Unicode 的输入法：switched 表示已临时切走，unmanaged 表示没切成功
                if (guard != null && guard.Risky)
                    body += ",\"ime\":" + Str(guard.Switched ? "switched" : "unmanaged");
                return Reply(id, true, body);
            }

            if (cmd == "key")
            {
                int vk = int.Parse(Json.Str(line, "vk") ?? "0");
                bool ok = TapKey(vk);
                return Reply(id, ok, "\"vk\":" + vk);
            }

            if (cmd == "keydown" || cmd == "keyup")
            {
                int vk = int.Parse(Json.Str(line, "vk") ?? "0");
                bool ok = SendKeyInput(vk, cmd == "keyup");
                return Reply(id, ok, "\"vk\":" + vk);
            }

            if (cmd == "moveRelative")
            {
                int dx = int.Parse(Json.Str(line, "dx") ?? "0");
                int dy = int.Parse(Json.Str(line, "dy") ?? "0");
                int steps = ParseClamped(Json.Str(line, "steps"), 10, 1, 200);
                bool clamped;
                int corrections;
                bool ok = MoveRelative(dx, dy, steps, out clamped, out corrections);
                POINT cursor;
                GetCursorPos(out cursor);
                return Reply(id, ok, "\"dx\":" + dx + ",\"dy\":" + dy + ",\"steps\":" + steps
                    + ",\"clamped\":" + (clamped ? "true" : "false")
                    + ",\"corrected\":" + corrections
                    + ",\"x\":" + cursor.X + ",\"y\":" + cursor.Y);
            }

            if (cmd == "mousedown" || cmd == "mouseup")
            {
                string button = Json.Str(line, "button") ?? "left";
                string sx = Json.Str(line, "x"), sy = Json.Str(line, "y");
                int x = -1, y = -1;
                if (sx != null && sy != null)
                {
                    x = int.Parse(sx);
                    y = int.Parse(sy);
                }
                bool ok = PressButton(button, cmd == "mouseup", x, y);
                return Reply(id, ok, "\"button\":\"" + button + "\",\"x\":" + x + ",\"y\":" + y);
            }

            if (cmd == "wheel")
            {
                int delta = int.Parse(Json.Str(line, "delta") ?? "0");
                bool horizontal = (Json.Str(line, "horizontal") ?? "false") == "true";
                // 滚轮用当前光标位置：带坐标的滚轮要先落光标，否则滚在上一处
                string sx = Json.Str(line, "x"), sy = Json.Str(line, "y");
                if (sx != null && sy != null && !MoveTo(int.Parse(sx), int.Parse(sy))) return Reply(id, false, "\"error\":\"move_failed\"");
                bool ok = Wheel(delta, horizontal);
                return Reply(id, ok, "\"delta\":" + delta + ",\"horizontal\":" + (horizontal ? "true" : "false"));
            }

            if (cmd == "drag")
            {
                int x1 = int.Parse(Json.Str(line, "x1") ?? "0");
                int y1 = int.Parse(Json.Str(line, "y1") ?? "0");
                int x2 = int.Parse(Json.Str(line, "x2") ?? "0");
                int y2 = int.Parse(Json.Str(line, "y2") ?? "0");
                int steps = ParseClamped(Json.Str(line, "steps"), 12, 1, 200);
                int holdMs = ParseClamped(Json.Str(line, "holdMs"), 0, 0, 5000);
                string stage = Drag(x1, y1, x2, y2, steps, holdMs);
                string body = "\"x1\":" + x1 + ",\"y1\":" + y1 + ",\"x2\":" + x2 + ",\"y2\":" + y2
                    + ",\"steps\":" + steps + ",\"holdMs\":" + holdMs;
                if (stage != null) body += ",\"stage\":" + Str(stage);
                return Reply(id, stage == null, body);
            }

            if (cmd == "chord")
            {
                int[] modifiers = ParseIntArray(line, "modifiers");
                int vk = int.Parse(Json.Str(line, "vk") ?? "0");
                if (modifiers == null || modifiers.Length == 0) return Reply(id, false, "\"error\":\"modifiers_required\"");
                bool ok = Chord(modifiers, vk);
                return Reply(id, ok, "\"vk\":" + vk + ",\"modifiers\":" + IntArrayJson(modifiers));
            }

            if (cmd == "hold")
            {
                int x = int.Parse(Json.Str(line, "x") ?? "0");
                int y = int.Parse(Json.Str(line, "y") ?? "0");
                int ms = ParseClamped(Json.Str(line, "ms"), 500, 1, 10000);
                bool ok = Hold(x, y, ms);
                return Reply(id, ok, "\"x\":" + x + ",\"y\":" + y + ",\"ms\":" + ms);
            }

            if (cmd == "launch")
            {
                string exe = Json.Str(line, "exe") ?? "";
                string argv = Json.Str(line, "args") ?? "";
                // 可直接执行的文件走 CreateProcess：子会话里没有 explorer 时 ShellExecute 会一直等下去
                bool direct = System.IO.File.Exists(exe) && IsExecutableFile(exe);
                var psi = new System.Diagnostics.ProcessStartInfo(exe, argv);
                psi.UseShellExecute = !direct;
                if (direct)
                {
                    string dir = System.IO.Path.GetDirectoryName(exe);
                    if (!string.IsNullOrEmpty(dir)) psi.WorkingDirectory = dir;
                }
                Log("launch: " + exe + " direct=" + (direct ? "true" : "false"));
                var before = SnapshotWindows();
                var p = System.Diagnostics.Process.Start(psi);
                int pid = p == null ? 0 : p.Id;
                bool focused = WaitAndFocus(before, pid, exe, 5000);
                Log("launch done pid=" + pid + " focused=" + (focused ? "true" : "false") + " ms=" + (direct ? "direct" : "shell"));
                return Reply(id, true, "\"pid\":" + pid + ",\"focused\":" + (focused ? "true" : "false") + ",\"direct\":" + (direct ? "true" : "false"));
            }

            if (cmd == "exec")
                return Exec(id, line);
            if (cmd == "exec-detach")
                return ExecDetach(id, line);
            if (cmd == "exec-kill")
                return ExecKill(id, line);

            if (cmd == "ui_probe")
                return UiProbe(id, line);

            if (cmd == "ui_tree")
                return UiTree(id, line);
            if (cmd == "ui_click")
                return ReplyAct(id, UiClickBody(line));
            if (cmd == "ui_value")
                return ReplyAct(id, UiValueBody(line));
            if (cmd == "ui_get")
                return ReplyAct(id, UiGetBody(line));
            if (cmd == "ui_wait")
                return ReplyAct(id, UiWaitBody(line));

            if (cmd == "logoff")
            {
                // 仅用于实验：把自己所在的子会话注销
                bool ok = NativeLogoff(CurrentSession());
                return Reply(id, ok, "\"session\":" + CurrentSession());
            }

            if (cmd == "exit")
            {
                Log("exit requested");
                return null;
            }

            return Reply(id, false, "\"error\":\"unknown command " + (cmd ?? "null") + "\"");
        }
        catch (Exception ex)
        {
            Log("handler error: " + ex.GetType().Name + ": " + ex.Message);
            return Reply(id, false, "\"error\":\"" + ex.GetType().Name + "\"");
        }
    }

    private static string Reply(string id, bool ok, string body)
    {
        // id 原样回显，但必须是合法 JSON 字面量：带前导零的 00000001 会让整条应答解析失败
        string echo = IsJsonNumber(id) ? id : Str(id);
        return "{\"id\":" + echo + ",\"ok\":" + (ok ? "true" : "false") + (body.Length > 0 ? "," + body : "") + "}";
    }

    private static bool IsJsonNumber(string text)
    {
        if (string.IsNullOrEmpty(text) || text.Length > 18) return false;
        if (text[0] < '1' || text[0] > '9') return false;
        foreach (char c in text)
            if (c < '0' || c > '9') return false;
        return true;
    }

    private static uint CurrentSession()
    {
        uint sid = 0;
        ProcessIdToSessionId(GetCurrentProcessId(), out sid);
        return sid;
    }




    // 新进程默认不是当前窗口，后续的真实键盘输入会落到 Start 搜索上，
    // 因此在会话内（拥有前台权）把它的主窗口拉到前台。
    // 打包应用（Win11 记事本就是）经 shell 启动后，返回的 Process 往往只是桩进程，
    // 真正的窗口属于同映像的另一个进程。所以用「启动前窗口集合」做差集找新窗口，
    // 再用映像名做优先匹配，最后把候选拉到前台。
    private static HashSet<IntPtr> SnapshotWindows()
    {
        var set = new HashSet<IntPtr>();
        EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
        {
            if (IsWindowVisible(hWnd)) set.Add(hWnd);
            return true;
        }, IntPtr.Zero);
        return set;
    }

    private static string ProcessImageName(uint pid)
    {
        try
        {
            using (var proc = System.Diagnostics.Process.GetProcessById((int)pid))
                return proc.ProcessName;
        }
        catch (Exception) { return ""; }
    }

    private static bool WaitAndFocus(HashSet<IntPtr> before, int pid, string exe, int timeoutMs)
    {
        string want = "";
        try { want = System.IO.Path.GetFileNameWithoutExtension(exe); }
        catch (Exception) { want = ""; }

        int waited = 0;
        IntPtr fallback = IntPtr.Zero;
        while (waited < timeoutMs)
        {
            IntPtr best = IntPtr.Zero;
            EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
            {
                if (before.Contains(hWnd)) return true;
                if (!IsWindowVisible(hWnd)) return true;
                if (GetWindowTextLengthW(hWnd) == 0) return true;
                uint owner;
                GetWindowThreadProcessId(hWnd, out owner);
                string image = ProcessImageName(owner);
                bool imageMatch = want.Length > 0 && string.Equals(image, want, StringComparison.OrdinalIgnoreCase);
                bool pidMatch = owner == (uint)pid;
                if (imageMatch) { best = hWnd; return false; }
                if (pidMatch && fallback == IntPtr.Zero) fallback = hWnd;
                if (fallback == IntPtr.Zero) fallback = hWnd;
                return true;
            }, IntPtr.Zero);

            if (best != IntPtr.Zero) return BringToFront(best);
            Thread.Sleep(100);
            waited += 100;
        }

        if (fallback != IntPtr.Zero)
        {
            Log("launch: image match failed for " + exe + ", using new window " + fallback);
            return BringToFront(fallback);
        }
        Log("launch: no new top-level window for " + exe + " (pid " + pid + ") within " + timeoutMs + "ms");
        return false;
    }

    private static bool BringToFront(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        const int SW_RESTORE = 9;
        ShowWindow(hwnd, SW_RESTORE);

        uint ignored;
        IntPtr fg = GetForegroundWindow();
        uint ourThread = GetCurrentThreadId();
        uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out ignored);
        if (fgThread != 0 && fgThread != ourThread) AttachThreadInput(ourThread, fgThread, true);
        bool ok = SetForegroundWindow(hwnd);
        SetFocus(hwnd);
        if (fgThread != 0 && fgThread != ourThread) AttachThreadInput(ourThread, fgThread, false);

        Thread.Sleep(60);
        IntPtr now = GetForegroundWindow();
        Log("bring to front hwnd=" + hwnd + " ok=" + ok + " foreground=" + now + " match=" + (now == hwnd));
        return now == hwnd || ok;
    }

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSLogoffSession(IntPtr hServer, uint sessionId, bool bWait);

    private static bool NativeLogoff(uint sessionId)
    {
        Log("logoff session " + sessionId);
        return WTSLogoffSession(IntPtr.Zero, sessionId, false);
    }

    /// <summary>注销本进程所在的会话：logoff 命令与牌子上「确认关闭」的兜底共用。</summary>
    internal static void LogoffOwnSession()
    {
        NativeLogoff(CurrentSession());
    }

    private static bool IsExecutableFile(string path)
    {
        string ext = System.IO.Path.GetExtension(path).ToLowerInvariant();
        return ext == ".exe" || ext == ".com" || ext == ".cmd" || ext == ".bat";
    }

    private static bool Has(string[] args, string name)
    {
        return Array.IndexOf(args, name) >= 0;
    }

    private static string Arg(string[] args, string name, string fallback)
    {
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == name) return args[i + 1];
        return fallback;
    }
}