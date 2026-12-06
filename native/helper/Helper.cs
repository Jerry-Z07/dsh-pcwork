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

internal static class HelperStub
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

    private static string _logPath;
    private static string _beaconPath;
    /// <summary>单实例闸门：进程活着就一直占着，别让 GC 把它收走</summary>
    private static Mutex _singleInstance;
    private static string _framesDir;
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
        _framesDir = Arg(args, "--frames-dir", null);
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
                        if (Field(line, "cmd") == "exec")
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

    // 极简 JSON 读取：从 {"key":value} 里取字符串/数字，够 spike 用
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
            for (int end = i + 1; end < json.Length; end++)
            {
                char c = json[end];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (end + 1 >= json.Length) break;
                char esc = json[++end];
                switch (esc)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        int code;
                        if (end + 4 < json.Length &&
                            int.TryParse(json.Substring(end + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                        {
                            sb.Append((char)code);
                            end += 4;
                        }
                        break;
                    default: sb.Append(esc); break;
                }
            }
            return sb.ToString();
        }
        int stop = i;
        while (stop < json.Length && json[stop] != ',' && json[stop] != '}') stop++;
        return json.Substring(i, stop - i).Trim();
    }

    private static string Handle(string line)
    {
        string cmd = Field(line, "cmd");
        string id = Field(line, "id");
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

            if (cmd == "hud")
            {
                // 宿主每 3 秒推一次：牌面自己按秒走表，这里只校一次钟；
                // 用户点了「确认关闭」就把 closeRequested 带回去，由宿主走正常收尾
                SessionBadge.Update(
                    Field(line, "owner") ?? "",
                    ParseClamped(Field(line, "ageMs"), 0, 0, int.MaxValue),
                    ParseClamped(Field(line, "idleMs"), 0, 0, int.MaxValue),
                    (Field(line, "autoClose") ?? "true") == "true",
                    ParseClamped(Field(line, "closeInMs"), 0, 0, int.MaxValue),
                    ParseClamped(Field(line, "waiting"), 0, 0, 99),
                    (Field(line, "closing") ?? "false") == "true",
                    (Field(line, "busy") ?? "false") == "true");
                return Reply(id, true, "\"mode\":\"" + SessionBadge.ModeName() + "\""
                    + ",\"visible\":" + (SessionBadge.Visible() ? "true" : "false")
                    + ",\"closeRequested\":" + (SessionBadge.CloseRequested() ? "true" : "false"));
            }

            if (cmd == "cursor")
                return Reply(id, true, CursorJson());

            if (cmd == "snapshot")
            {
                string path = ArgSnapshotPath(id);
                SaveScreen(path);
                return Reply(id, true, "\"path\":\"" + path.Replace("\\", "\\\\") + "\",\"width\":" + GetSystemMetrics(0) + ",\"height\":" + GetSystemMetrics(1));
            }

            if (cmd == "move")
            {
                int x = int.Parse(Field(line, "x") ?? "0");
                int y = int.Parse(Field(line, "y") ?? "0");
                bool ok = MoveTo(x, y);
                return Reply(id, ok, "\"x\":" + x + ",\"y\":" + y);
            }

            if (cmd == "click")
            {
                int x = int.Parse(Field(line, "x") ?? "0");
                int y = int.Parse(Field(line, "y") ?? "0");
                string button = Field(line, "button") ?? "left";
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
                string text = Field(line, "text") ?? "";
                TypeText(text);
                return Reply(id, true, "\"length\":" + text.Length);
            }

            if (cmd == "key")
            {
                int vk = int.Parse(Field(line, "vk") ?? "0");
                bool ok = TapKey(vk);
                return Reply(id, ok, "\"vk\":" + vk);
            }

            if (cmd == "keydown" || cmd == "keyup")
            {
                int vk = int.Parse(Field(line, "vk") ?? "0");
                bool ok = SendKeyInput(vk, cmd == "keyup");
                return Reply(id, ok, "\"vk\":" + vk);
            }

            if (cmd == "moveRelative")
            {
                int dx = int.Parse(Field(line, "dx") ?? "0");
                int dy = int.Parse(Field(line, "dy") ?? "0");
                int steps = ParseClamped(Field(line, "steps"), 10, 1, 200);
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
                string button = Field(line, "button") ?? "left";
                string sx = Field(line, "x"), sy = Field(line, "y");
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
                int delta = int.Parse(Field(line, "delta") ?? "0");
                bool horizontal = (Field(line, "horizontal") ?? "false") == "true";
                // 滚轮用当前光标位置：带坐标的滚轮要先落光标，否则滚在上一处
                string sx = Field(line, "x"), sy = Field(line, "y");
                if (sx != null && sy != null && !MoveTo(int.Parse(sx), int.Parse(sy))) return Reply(id, false, "\"error\":\"move_failed\"");
                bool ok = Wheel(delta, horizontal);
                return Reply(id, ok, "\"delta\":" + delta + ",\"horizontal\":" + (horizontal ? "true" : "false"));
            }

            if (cmd == "drag")
            {
                int x1 = int.Parse(Field(line, "x1") ?? "0");
                int y1 = int.Parse(Field(line, "y1") ?? "0");
                int x2 = int.Parse(Field(line, "x2") ?? "0");
                int y2 = int.Parse(Field(line, "y2") ?? "0");
                int steps = ParseClamped(Field(line, "steps"), 12, 1, 200);
                int holdMs = ParseClamped(Field(line, "holdMs"), 0, 0, 5000);
                string stage = Drag(x1, y1, x2, y2, steps, holdMs);
                string body = "\"x1\":" + x1 + ",\"y1\":" + y1 + ",\"x2\":" + x2 + ",\"y2\":" + y2
                    + ",\"steps\":" + steps + ",\"holdMs\":" + holdMs;
                if (stage != null) body += ",\"stage\":" + Str(stage);
                return Reply(id, stage == null, body);
            }

            if (cmd == "chord")
            {
                int[] modifiers = ParseIntArray(line, "modifiers");
                int vk = int.Parse(Field(line, "vk") ?? "0");
                if (modifiers == null || modifiers.Length == 0) return Reply(id, false, "\"error\":\"modifiers_required\"");
                bool ok = Chord(modifiers, vk);
                return Reply(id, ok, "\"vk\":" + vk + ",\"modifiers\":" + IntArrayJson(modifiers));
            }

            if (cmd == "hold")
            {
                int x = int.Parse(Field(line, "x") ?? "0");
                int y = int.Parse(Field(line, "y") ?? "0");
                int ms = ParseClamped(Field(line, "ms"), 500, 1, 10000);
                bool ok = Hold(x, y, ms);
                return Reply(id, ok, "\"x\":" + x + ",\"y\":" + y + ",\"ms\":" + ms);
            }

            if (cmd == "launch")
            {
                string exe = Field(line, "exe") ?? "";
                string argv = Field(line, "args") ?? "";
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

    [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktop(string desktop, uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetThreadDesktop(IntPtr desktop);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder buffer, int length, out int needed);

    private static string DesktopNames()
    {
        // 会话里的桌面名不一定就是 Default：我们按它给启动器传，避免把 Medium 进程
        // 投到另一个（空的）桌面上。那里 EnumWindows 一个窗口都没有。
        string station = "?";
        string desk = "?";
        try
        {
            StringBuilder buffer = new StringBuilder(256);
            int needed;
            GetUserObjectInformationW(GetProcessWindowStation(), 2, buffer, 256 * 2, out needed);
            station = buffer.ToString();
            GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, buffer, 256 * 2, out needed);
            desk = buffer.ToString();
        }
        catch (Exception) { }
        return "\"" + station + "\\\\" + desk + "\"";
    }

    // ---------- 完整性级别 ----------
    private const uint SECURITY_MANDATORY_HIGH_RID = 0x3000;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenIntegrityLevel = 25;

    private static bool _selfBelowHigh;
    private static bool _selfLevelKnown;
    private static bool _highInputNoted;

    /// <summary>
    /// 进程令牌的完整性级别 RID（Medium 0x2000、High 0x3000），取不到回 0。
    /// </summary>
    private static uint IntegrityRid(uint pid)
    {
        if (pid == 0) return 0;
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return 0;
        IntPtr token = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return 0;
            uint needed;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out needed);
            if (needed == 0) return 0;
            IntPtr buffer = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, needed, out needed)) return 0;
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                if (count == 0) return 0;
                return (uint)Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally
        {
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }

    private static bool SelfBelowHigh()
    {
        if (!_selfLevelKnown)
        {
            _selfBelowHigh = IntegrityRid(GetCurrentProcessId()) < SECURITY_MANDATORY_HIGH_RID;
            _selfLevelKnown = true;
        }
        return _selfBelowHigh;
    }

    private static bool WindowHigh(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        return IntegrityRid(pid) >= SECURITY_MANDATORY_HIGH_RID;
    }

    private static bool PointHigh(string sx, string sy)
    {
        if (sx == null || sy == null) return false;
        int x, y;
        if (!int.TryParse(sx, out x) || !int.TryParse(sy, out y)) return false;
        return WindowHigh(WindowFromPoint(new POINT { X = x, Y = y }));
    }

    /// <summary>
    /// 这次输入只能由 High 通道执行时返回 true：低于 High 的进程往 High 窗口注入会被 UIPI
    /// 静默丢弃，SendInput 回成功但桌面没有反应。前台是提权窗口时键鼠整体发不进去，
    /// 按键与滚轮落在提权窗口上时同样发不进去；纯移动光标不受目标窗口影响。
    /// </summary>
    private static bool NeedsHighInput(string cmd, string line)
    {
        if (!SelfBelowHigh()) return false;
        bool high = WindowHigh(GetForegroundWindow());
        if (!high && cmd != "move" && cmd != "moveRelative")
            high = PointHigh(Field(line, "x1") ?? Field(line, "x"), Field(line, "y1") ?? Field(line, "y"))
                || PointHigh(Field(line, "x2"), Field(line, "y2"));
        if (high && !_highInputNoted)
        {
            _highInputNoted = true;
            Log("input needs high channel: foreground or target window is elevated");
        }
        if (!high) _highInputNoted = false;
        return high;
    }

    private static bool InputCommand(string cmd)
    {
        if (cmd == "move" || cmd == "moveRelative" || cmd == "type") return true;
        if (cmd == "key" || cmd == "keydown" || cmd == "keyup" || cmd == "chord") return true;
        if (cmd == "click" || cmd == "mousedown" || cmd == "mouseup") return true;
        return cmd == "wheel" || cmd == "drag" || cmd == "hold";
    }

    private static string InfoJson()
    {
        uint sid = CurrentSession();
        IntPtr fg = GetForegroundWindow();
        StringBuilder title = new StringBuilder(256);
        if (fg != IntPtr.Zero) GetWindowTextW(fg, title, 256);
        // 前景窗口所属会话是输入安全的判据：高权限 helper 只允许在本会话有前台窗口时注入
        uint fgPid = 0;
        uint fgSession = 0;
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
        if (fgPid != 0) ProcessIdToSessionId(fgPid, out fgSession);
        POINT cursor; GetCursorPos(out cursor);
        return "\"session\":" + sid
            + ",\"console\":" + WTSGetActiveConsoleSessionId()
            + ",\"pid\":" + GetCurrentProcessId()
            + ",\"user\":\"" + Environment.UserName + "\""
            + ",\"desktop\":\"" + GetSystemMetrics(0) + "x" + GetSystemMetrics(1) + "\""
            + ",\"cursor\":[" + cursor.X + "," + cursor.Y + "]"
            + ",\"foreground\":\"" + title.ToString().Replace("\\", "\\\\").Replace("\"", "'") + "\""
            + ",\"foregroundPid\":" + fgPid
            + ",\"foregroundSession\":" + fgSession
            + ",\"foregroundIl\":" + (fgPid == 0 ? 0 : IntegrityRid(fgPid))
            + ",\"workdir\":\"" + Environment.CurrentDirectory.Replace("\\", "\\\\") + "\""
            + ",\"build\":\"" + BuildStamp + "\""
            + ",\"badge\":" + SessionBadge.InfoJson()
            + ",\"winDesktop\":" + DesktopNames();
    }

    private static string ArgSnapshotPath(string id)
    {
        string dir = _framesDir != null ? _framesDir : Path.Combine(Path.GetTempPath(), "pcwork-frames");
        Directory.CreateDirectory(dir);
        return Path.Combine(dir, "shot_" + id + "_" + DateTime.Now.ToString("HHmmssfff") + ".png");
    }

    /// <summary>
    /// 当前系统光标的位图与热点：接手页按这个在本地绘制，位置即时、形状与桌面一致。
    /// 光标被隐藏（全屏播放之类）时只回 visible:false。
    /// </summary>
    private static string CursorJson()
    {
        CURSORINFO cursor = new CURSORINFO();
        cursor.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (!GetCursorInfo(ref cursor) || (cursor.flags & 1) == 0 || cursor.hCursor == IntPtr.Zero)
            return "\"visible\":false";
        ICONINFO icon;
        if (!GetIconInfo(cursor.hCursor, out icon))
            return "\"visible\":false";
        string image;
        uint hash;
        int width;
        int height;
        try
        {
            // Icon.FromHandle 不接管句柄，Dispose 不会销毁桌面正在用的光标
            using (Icon glyph = Icon.FromHandle(cursor.hCursor))
            using (Bitmap bmp = glyph.ToBitmap())
            {
                width = bmp.Width;
                height = bmp.Height;
                using (MemoryStream stream = new MemoryStream())
                {
                    bmp.Save(stream, ImageFormat.Png);
                    byte[] bytes = stream.ToArray();
                    hash = Fnv1a(bytes);
                    image = Convert.ToBase64String(bytes);
                }
            }
        }
        finally
        {
            if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
            if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
        }
        return "\"visible\":true,\"hash\":\"" + hash.ToString("x8") + "\""
            + ",\"hotspotX\":" + icon.xHotspot + ",\"hotspotY\":" + icon.yHotspot
            + ",\"width\":" + width + ",\"height\":" + height
            + ",\"image\":\"" + image + "\"";
    }

    private static uint Fnv1a(byte[] bytes)
    {
        uint hash = 2166136261u;
        for (int i = 0; i < bytes.Length; i++)
        {
            hash ^= bytes[i];
            hash *= 16777619u;
        }
        return hash;
    }

    private static void SaveScreen(string path)
    {
        Rectangle bounds = new Rectangle(0, 0, GetSystemMetrics(0), GetSystemMetrics(1));
        using (Bitmap bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            }
            bmp.Save(path, ImageFormat.Png);
        }
        Log("snapshot saved: " + path);
    }

    // 高权限输入中继：只处理文件队列里的输入命令。进程由启动器以完整令牌投递到子会话，
    // 不调用 OpenInputDesktop / SetThreadDesktop，桌面绑定交给启动器的 lpDesktop。
    private static int InputRelay(string dir, string token)
    {
        if (string.IsNullOrEmpty(dir)) return 61;
        // 中继在 console 会话里运行时，SendInput 打进的正是用户自己的桌面
        if (InConsoleSession())
        {
            Log("refuse: input relay in console session");
            WriteResult(Path.Combine(dir, "ready.json"), "{\"ok\":false,\"error\":\"console_session_refused\"}");
            return 64;
        }
        uint sessionId;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sessionId)) sessionId = 0;
        Directory.CreateDirectory(dir);
        WriteResult(Path.Combine(dir, "ready.json"), "{\"ok\":true,\"pid\":" + GetCurrentProcessId() + ",\"session\":" + sessionId + ",\"token\":" + Str(token) + "}");
        Log("input relay start dir=" + dir + " pid=" + GetCurrentProcessId() + " session=" + sessionId);
        while (!File.Exists(Path.Combine(dir, "stop")))
        {
            string[] files;
            try { files = Directory.GetFiles(dir, "cmd-*.json"); }
            catch { files = new string[0]; }
            Array.Sort(files, StringComparer.Ordinal);
            foreach (string file in files)
            {
                string text = null;
                try { text = File.ReadAllText(file, Encoding.UTF8).Trim(); }
                catch { }
                if (text == null) continue;
                string name = Path.GetFileName(file);
                string reply;
                if (Field(text, "token") != token)
                {
                    reply = "{\"ok\":false,\"error\":\"bad_token\"}";
                }
                else
                {
                    string command = Field(text, "cmd");
                    uint foreign;
                    // 线程桌面若挂着别的会话的窗口，说明本进程没落在目标会话的桌面上，
                    // 此时的 SendInput 会打进那个会话。宁可拒绝也不发。
                    if (command != "info" && command != "ping" && ForeignDesktopSession(sessionId, out foreign))
                    {
                        Log("input relay refused: desktop belongs to session " + foreign);
                        reply = "{\"ok\":false,\"error\":\"elevated_input_wrong_session\",\"session\":" + sessionId + ",\"desktopSession\":" + foreign + "}";
                    }
                    else
                    {
                        try { reply = Handle(text); }
                        catch (Exception ex) { reply = "{\"ok\":false,\"error\":\"relay_failed\",\"detail\":" + Str(ex.Message) + "}"; }
                    }
                }
                string result = Path.Combine(dir, "res-" + name.Substring(4));
                WriteResult(result, reply);
                try { File.Delete(file); } catch { }
            }
            Thread.Sleep(8);
        }
        Log("input relay stop");
        return 0;
    }

    /** 当前桌面上可见窗口里是否出现别的会话的进程 */
    private static bool ForeignDesktopSession(uint session, out uint foreign)
    {
        uint found = 0;
        EnumWindows(delegate(IntPtr hWnd, IntPtr data)
        {
            if (!IsWindowVisible(hWnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0) return true;
            uint actual;
            if (!ProcessIdToSessionId(pid, out actual)) return true;
            if (actual == session) return true;
            found = actual;
            return false;
        }, IntPtr.Zero);
        foreign = found;
        return found != 0;
    }

    /// <summary>
    /// Winlogon 桌面上的 SendInput 需要 DESKTOP_JOURNALPLAYBACK，否则鼠标事件被静默丢弃。
    /// 启动器已经把进程投到该桌面，这里再按 JOURNALPLAYBACK 打开桌面句柄并绑到本线程。
    /// 绑定结果落盘，安全桌面上没有控制台，只能这样取证。
    /// </summary>
    private static void AttachSecureDesktopInput(string dir)
    {
        const uint DESKTOP_READOBJECTS = 0x0001;
        const uint DESKTOP_JOURNALPLAYBACK = 0x0020;
        const uint DESKTOP_WRITEOBJECTS = 0x0080;
        const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        uint access = DESKTOP_READOBJECTS | DESKTOP_JOURNALPLAYBACK | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP;
        string stage = "input";
        IntPtr desktop = OpenInputDesktop(0, false, access);
        if (desktop == IntPtr.Zero)
        {
            stage = "winlogon";
            desktop = OpenDesktop("Winlogon", 0, false, access);
        }
        if (desktop == IntPtr.Zero)
        {
            stage = "winsta0-winlogon";
            desktop = OpenDesktop("winsta0\\Winlogon", 0, false, access);
        }
        int openError = desktop == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
        bool bound = desktop != IntPtr.Zero && SetThreadDesktop(desktop);
        int bindError = desktop != IntPtr.Zero && !bound ? Marshal.GetLastWin32Error() : 0;
        WriteResult(Path.Combine(dir, "attach.json"),
            "{\"stage\":" + Str(stage) + ",\"open\":" + (desktop != IntPtr.Zero ? "true" : "false") +
            ",\"openError\":" + openError + ",\"bound\":" + (bound ? "true" : "false") +
            ",\"bindError\":" + bindError + "}");
        if (bound)
        {
            _secureDesktop = desktop;
            Log("secure desktop input attached via " + stage);
            return;
        }
        if (desktop != IntPtr.Zero) CloseDesktop(desktop);
        Log("secure desktop attach failed stage=" + stage + " open=" + openError + " bind=" + bindError);
    }

    // 安全桌面 helper：进程由启动器投递到 winsta0\Winlogon。这里只抓帧、写状态、
    // 处理文件队列里的输入；不切换桌面，避免重演“输入跑到用户主桌面”的事故。
    private static int SecureDesktop(string dir, string token)
    {
        if (string.IsNullOrEmpty(dir)) return 62;
        uint sessionId;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sessionId)) sessionId = 0;
        // 每个会话一个子目录：console 与子会话的同意窗口可能同时存在，不能互相覆盖帧
        string sessionDir = Path.Combine(dir, "s" + sessionId);
        Directory.CreateDirectory(sessionDir);
        AttachSecureDesktopInput(sessionDir);
        string statusPath = Path.Combine(sessionDir, "status.json");
        string framePath = Path.Combine(sessionDir, "frame.jpg");
        long seq = 0;
        int captureFailures = 0;
        Log("secure desktop start dir=" + sessionDir + " pid=" + GetCurrentProcessId());
        while (!File.Exists(Path.Combine(sessionDir, "stop")))
        {
            bool captured = false;
            try
            {
                int width = Math.Max(1, GetSystemMetrics(0));
                int height = Math.Max(1, GetSystemMetrics(1));
                using (Bitmap bmp = CaptureDesktopBitmap(width, height))
                {
                    string tmp = Path.Combine(sessionDir, "frame.tmp.jpg");
                    bmp.Save(tmp, ImageFormat.Jpeg);
                    try
                    {
                        // 读侧每 120ms 取一次 frame.jpg，替换必须原子，否则会读到半个文件
                        if (File.Exists(framePath)) File.Replace(tmp, framePath, null);
                        else File.Move(tmp, framePath);
                    }
                    catch (Exception ex) { Log("secure frame move failed: " + ex.Message); }
                }
                seq++;
                captured = true;
            }
            catch (Exception ex)
            {
                Log("secure desktop capture failed: " + ex.Message);
            }
            if (captured) captureFailures = 0;
            else captureFailures++;
            try
            {
                // 抓帧失败也要刷新状态并继续处理输入，failed 让宿主显示重试而不是隐藏覆盖层；
                // 连续失败次数用于区分偶发抓帧失败与桌面已不可用
                string status = "{\"active\":true,\"session\":" + sessionId + ",\"width\":" + GetSystemMetrics(0) + ",\"height\":" + GetSystemMetrics(1)
                    + ",\"seq\":" + seq + ",\"frame\":\"frame.jpg\",\"updated\":" + NowMs()
                    + (captured ? "" : ",\"failed\":true,\"error\":\"capture_failed\",\"failures\":" + captureFailures)
                    + "}";
                WriteResult(statusPath, status);
                ProcessSecureInputs(sessionDir, token);
            }
            catch (Exception ex)
            {
                Log("secure desktop loop failed: " + ex.Message);
            }
            Thread.Sleep(captured ? 100 : 300);
        }
        WriteResult(statusPath, "{\"active\":false,\"session\":" + sessionId + ",\"updated\":" + NowMs() + "}");
        if (_secureDesktop != IntPtr.Zero)
        {
            CloseDesktop(_secureDesktop);
            _secureDesktop = IntPtr.Zero;
        }
        Log("secure desktop stop");
        return 0;
    }

    private static Bitmap CaptureDesktopBitmap(int width, int height)
    {
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new InvalidOperationException("GetDC failed " + Marshal.GetLastWin32Error());
        IntPtr mem = IntPtr.Zero;
        IntPtr dib = IntPtr.Zero;
        IntPtr old = IntPtr.Zero;
        try
        {
            mem = CreateCompatibleDC(screen);
            dib = CreateCompatibleBitmap(screen, width, height);
            old = SelectObject(mem, dib);
            if (!BitBlt(mem, 0, 0, width, height, screen, 0, 0, 0x00CC0020))
                throw new InvalidOperationException("BitBlt failed " + Marshal.GetLastWin32Error());
            return Image.FromHbitmap(dib);
        }
        finally
        {
            if (old != IntPtr.Zero) SelectObject(mem, old);
            if (dib != IntPtr.Zero) DeleteObject(dib);
            if (mem != IntPtr.Zero) DeleteDC(mem);
            ReleaseDC(IntPtr.Zero, screen);
        }
    }

    private static void ProcessSecureInputs(string dir, string token)
    {
        string[] files;
        try { files = Directory.GetFiles(dir, "input-*.json"); }
        catch { return; }
        Array.Sort(files, StringComparer.Ordinal);
        foreach (string file in files)
        {
            // input-*.json 也匹配 input-res-*.json，结果文件不能被当成请求再执行一遍
            if (Path.GetFileName(file).StartsWith("input-res-", StringComparison.Ordinal)) continue;
            string text = null;
            try { text = File.ReadAllText(file, Encoding.UTF8).Trim(); }
            catch { }
            if (text == null) continue;
            string reply;
            if (Field(text, "token") != token)
            {
                reply = "{\"ok\":false,\"error\":\"bad_token\"}";
            }
            else
            {
                try { reply = Handle(text); }
                catch (Exception ex) { reply = "{\"ok\":false,\"error\":\"secure_input_failed\",\"detail\":" + Str(ex.Message) + "}"; }
            }
            WriteResult(Path.Combine(dir, "input-res-" + Path.GetFileName(file).Substring(6)), reply);
            try { File.Delete(file); } catch { }
        }
    }

    // 提权执行的一次性入口：请求 JSON 由宿主写在文件里，避免命令行再套一层引号。
    // promote=true 时 Exec 会很快回包，这里必须活到 status.json 落盘，否则 waiter 随进程退出。
    // 一次性 High 进程同样只在子会话里跑：落在 console 会话时它就在用户自己的桌面上。
    private static bool InConsoleSession()
    {
        uint sid;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sid)) return false;
        return sid == WTSGetActiveConsoleSessionId();
    }

    private static int ExecOnce(string requestPath, string resultPath)
    {
        if (InConsoleSession())
        {
            Log("refuse: exec-once in console session");
            WriteResult(resultPath, "{\"ok\":false,\"error\":\"console_session_refused\"}");
            return 63;
        }
        string line;
        try
        {
            line = File.ReadAllText(requestPath, Encoding.UTF8).Trim();
        }
        catch (Exception ex)
        {
            WriteResult(resultPath, "{\"ok\":false,\"error\":\"request_unreadable\",\"detail\":" + Str(ex.Message) + "}");
            return 2;
        }

        bool background = (Field(line, "promote") ?? "") == "true";
        string reply = background ? ExecDetach("1", line) : Exec("1", line);
        WriteResult(resultPath, reply);

        string statusPath = Field(line, "statusPath");
        if (background && reply.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0 && !string.IsNullOrEmpty(statusPath))
        {
            // 后台命令最长等 12 小时；宿主取消时会杀掉整棵进程树。
            for (int i = 0; i < 432000 && !File.Exists(statusPath); i++) Thread.Sleep(100);
        }
        return 0;
    }

    private static void WriteResult(string path, string text)
    {
        if (path == null) return;
        try
        {
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }
        catch (Exception ex) { Log("exec result write failed: " + ex.Message); }
    }

    // 命令执行：只做哑执行，语义（powershell 前缀之类）由宿主侧决定。
    // promote=true 时到点不杀树：进程与两路日志交给 waiter 线程，回包带上 pid。
    private static string Exec(string id, string line)
    {
        string cmdline = Field(line, "cmdline");
        if (string.IsNullOrEmpty(cmdline) || cmdline.Trim().Length == 0)
            return Reply(id, false, "\"error\":\"empty cmdline\"");

        int timeoutMs = _execTimeoutMs;
        string rawTimeout = Field(line, "timeoutMs");
        int parsedTimeout;
        if (!string.IsNullOrEmpty(rawTimeout) && int.TryParse(rawTimeout, out parsedTimeout))
            timeoutMs = Math.Max(1000, Math.Min(_execTimeoutMs, parsedTimeout));

        string outPath = Field(line, "outPath");
        string errPath = Field(line, "errPath");
        string statusPath = Field(line, "statusPath");
        bool promote = (Field(line, "promote") ?? "") == "true"
            && outPath != null && errPath != null && statusPath != null;

        // 内存缓冲留 4 倍余量；真截断的部分只 drain 不入内存
        int limit = Math.Max(1024, _execMaxBytes);
        OutputSink stdout = new OutputSink(Math.Max(limit * 4, 65536));
        OutputSink stderr = new OutputSink(Math.Max(limit * 4, 65536));
        // 转后台要用到从第一个字节起的全量日志，所以 tee 在 spawn 之前挂上
        if (outPath != null) stdout.Tee = new TextSink(outPath, _execLogMaxBytes, 0);
        if (errPath != null) stderr.Tee = new TextSink(errPath, _execLogMaxBytes, 0);
        // 截断丢的是缓冲区之后的部分，spill 从第 limit 个字节开始接
        if (Field(line, "spillOutPath") != null) stdout.Spill = new TextSink(Field(line, "spillOutPath"), _execLogMaxBytes, limit);
        if (Field(line, "spillErrPath") != null) stderr.Spill = new TextSink(Field(line, "spillErrPath"), _execLogMaxBytes, limit);

        System.Diagnostics.ProcessStartInfo psi = BuildStartInfo(line, cmdline);
        Log("exec: " + (cmdline.Length > 200 ? cmdline.Substring(0, 200) + "..." : cmdline));
        System.Diagnostics.Stopwatch watch = System.Diagnostics.Stopwatch.StartNew();
        System.Diagnostics.Process proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex)
        {
            Log("exec start failed: " + ex.GetType().Name + ": " + ex.Message);
            stdout.CloseAll();
            stderr.CloseAll();
            return Reply(id, false, "\"error\":" + Str("启动失败：" + ex.Message));
        }

        bool promoted = false;
        try
        {
            WriteStdin(proc, Field(line, "stdin"));

            Thread outThread = new Thread(delegate () { stdout.Pump(proc.StandardOutput.BaseStream); });
            Thread errThread = new Thread(delegate () { stderr.Pump(proc.StandardError.BaseStream); });
            outThread.IsBackground = true;
            errThread.IsBackground = true;
            outThread.Start();
            errThread.Start();

            bool exited = proc.WaitForExit(timeoutMs);
            if (!exited && promote)
            {
                ExecJob job = new ExecJob();
                job.Proc = proc;
                job.Out = stdout.Tee;
                job.Err = stderr.Tee;
                job.OutAll = stdout;
                job.ErrAll = stderr;
                job.OutThread = outThread;
                job.ErrThread = errThread;
                job.StatusPath = statusPath;
                job.StartedMs = NowMs();
                lock (_execJobsLock) { _execJobs[proc.Id] = job; }
                job.BeginWait();
                promoted = true;
                Log("exec promote pid=" + proc.Id + " ms=" + watch.ElapsedMilliseconds);
                return Reply(id, true, ExecBody(-1, true, watch.ElapsedMilliseconds, stdout, stderr, limit)
                    + ",\"pid\":" + proc.Id + ",\"promoted\":true");
            }
            if (!exited)
            {
                Log("exec timeout " + timeoutMs + "ms, kill tree pid=" + proc.Id);
                KillTree(proc.Id);
                proc.WaitForExit(5000);
            }
            outThread.Join(2000);
            errThread.Join(2000);
            stdout.CloseAll();
            stderr.CloseAll();

            int exitCode = -1;
            try { if (proc.HasExited) exitCode = proc.ExitCode; } catch { }

            string body = ExecBody(exitCode, !exited, watch.ElapsedMilliseconds, stdout, stderr, limit);
            Log("exec exit=" + exitCode + " ms=" + watch.ElapsedMilliseconds + " out=" + stdout.SnapshotTotal() + " err=" + stderr.SnapshotTotal());
            return Reply(id, true, body);
        }
        finally
        {
            // 交给 waiter 之后日志与进程都归它收尾，这里再动就是两把刀
            if (!promoted)
            {
                stdout.CloseAll();
                stderr.CloseAll();
                try { proc.Dispose(); } catch { }
            }
        }
    }

    // 后台执行：spawn 后立刻回 pid，输出由两条线程写文件，退出由 waiter 写 status.json
    private static string ExecDetach(string id, string line)
    {
        string cmdline = Field(line, "cmdline");
        if (string.IsNullOrEmpty(cmdline) || cmdline.Trim().Length == 0)
            return Reply(id, false, "\"error\":\"empty cmdline\"");
        string outPath = Field(line, "outPath");
        string errPath = Field(line, "errPath");
        string statusPath = Field(line, "statusPath");
        if (outPath == null || errPath == null || statusPath == null)
            return Reply(id, false, "\"error\":\"missing log paths\"");

        System.Diagnostics.ProcessStartInfo psi = BuildStartInfo(line, cmdline);
        Log("exec-detach: " + (cmdline.Length > 200 ? cmdline.Substring(0, 200) + "..." : cmdline));
        System.Diagnostics.Process proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex)
        {
            Log("exec-detach start failed: " + ex.GetType().Name + ": " + ex.Message);
            return Reply(id, false, "\"error\":" + Str("启动失败：" + ex.Message));
        }

        TextSink outSink = new TextSink(outPath, _execLogMaxBytes, 0);
        TextSink errSink = new TextSink(errPath, _execLogMaxBytes, 0);
        WriteStdin(proc, Field(line, "stdin"));

        Thread outThread = new Thread(delegate () { outSink.Pump(proc.StandardOutput.BaseStream); });
        Thread errThread = new Thread(delegate () { errSink.Pump(proc.StandardError.BaseStream); });
        outThread.IsBackground = true;
        errThread.IsBackground = true;
        outThread.Start();
        errThread.Start();

        ExecJob job = new ExecJob();
        job.Proc = proc;
        job.Out = outSink;
        job.Err = errSink;
        job.OutThread = outThread;
        job.ErrThread = errThread;
        job.StatusPath = statusPath;
        job.StartedMs = NowMs();
        lock (_execJobsLock) { _execJobs[proc.Id] = job; }
        job.BeginWait();
        return Reply(id, true, "\"pid\":" + proc.Id
            + ",\"outPath\":" + Str(outPath)
            + ",\"errPath\":" + Str(errPath)
            + ",\"statusPath\":" + Str(statusPath));
    }

    // 结束一条后台命令：先查 status.json，已经退出就不再碰它
    private static string ExecKill(string id, string line)
    {
        int pid = ParseClamped(Field(line, "pid"), 0, 0, int.MaxValue);
        if (pid <= 0) return Reply(id, false, "\"error\":\"bad pid\"");
        string statusPath = Field(line, "statusPath");

        ExecJob job = null;
        lock (_execJobsLock) { _execJobs.TryGetValue(pid, out job); }
        if (job == null)
        {
            bool finished = statusPath != null && File.Exists(statusPath);
            if (!finished) KillTree(pid);
            return Reply(id, true, "\"killed\":" + JsonBool(!finished) + ",\"alreadyFinished\":" + JsonBool(finished));
        }
        job.Killed = true;
        job.KillReason = Field(line, "reason") ?? "";
        KillTree(pid);
        // status 由 waiter 线程落盘；这里只等它出现，别把管道占太久
        for (int i = 0; i < 30 && !File.Exists(job.StatusPath); i++) Thread.Sleep(100);
        return Reply(id, true, "\"killed\":true,\"alreadyFinished\":false,\"settled\":" + JsonBool(File.Exists(job.StatusPath)));
    }

    // 回包里的执行结果：两条流的头部、截断标记与 spill 路径
    private static string ExecBody(int exitCode, bool timedOut, long durationMs, OutputSink stdout, OutputSink stderr, int limit)
    {
        byte[] rawOut = stdout.Snapshot();
        byte[] rawErr = stderr.Snapshot();
        long totalOut = stdout.SnapshotTotal();
        long totalErr = stderr.SnapshotTotal();
        bool outClipped = rawOut.Length > limit;
        bool errClipped = rawErr.Length > limit;
        bool outTruncated = outClipped || totalOut > rawOut.Length;
        bool errTruncated = errClipped || totalErr > rawErr.Length;
        string textOut = Decode(outClipped ? Slice(rawOut, limit) : rawOut, outClipped);
        string textErr = Decode(errClipped ? Slice(rawErr, limit) : rawErr, errClipped);
        string spillOut = stdout.SpillPathWritten();
        string spillErr = stderr.SpillPathWritten();
        return "\"exitCode\":" + exitCode
            + ",\"timedOut\":" + JsonBool(timedOut)
            + ",\"truncated\":" + JsonBool(outTruncated || errTruncated)
            + ",\"stdoutTruncated\":" + JsonBool(outTruncated)
            + ",\"stderrTruncated\":" + JsonBool(errTruncated)
            + ",\"durationMs\":" + durationMs
            + ",\"stdoutBytes\":" + totalOut
            + ",\"stderrBytes\":" + totalErr
            + ",\"stdout\":" + Str(textOut)
            + ",\"stderr\":" + Str(textErr)
            + (spillOut != null ? ",\"stdoutSpillPath\":" + Str(spillOut) : "")
            + (spillErr != null ? ",\"stderrSpillPath\":" + Str(spillErr) : "");
    }

    // 只负责读流：把字节分给内存头部、日志 tee 与 spill，三处都对写入做自己的限额
    private sealed class OutputSink
    {
        public readonly MemoryStream Buffer = new MemoryStream();
        public TextSink Tee;
        public TextSink Spill;
        private readonly int _cap;
        private readonly object _lock = new object();
        private long _total;

        public OutputSink(int cap) { _cap = cap; }

        public void Pump(Stream from)
        {
            byte[] chunk = new byte[8192];
            try
            {
                while (true)
                {
                    int read = from.Read(chunk, 0, chunk.Length);
                    if (read <= 0) break;
                    lock (_lock)
                    {
                        _total += read;
                        int room = _cap - (int)Buffer.Length;
                        if (room > 0) Buffer.Write(chunk, 0, Math.Min(room, read));
                    }
                    // 文件写在锁外：磁盘慢，别挡住另一路
                    if (Tee != null) Tee.Write(chunk, read);
                    if (Spill != null) Spill.Write(chunk, read);
                }
            }
            catch (Exception) { }
        }

        public byte[] Snapshot() { lock (_lock) { return Buffer.ToArray(); } }
        public long SnapshotTotal() { lock (_lock) { return _total; } }
        public string SpillPathWritten() { return Spill != null && Spill.Bytes > 0 ? Spill.Path : null; }
        public void CloseAll() { if (Tee != null) Tee.Close(); if (Spill != null) Spill.Close(); }
    }

    // 一条输出流 → UTF-8 文本文件。先按严格 UTF-8 解，这一次失败就整条流锁定 OEM 代码页。
    private sealed class TextSink
    {
        private static readonly byte[] Empty = new byte[0];
        private readonly string _path;
        private readonly int _cap;
        private readonly long _startAt;
        private readonly UTF8Encoding _strictUtf8 = new UTF8Encoding(false, true);
        private readonly Decoder _utf8;
        private readonly object _lock = new object();
        private Decoder _decoder;
        private FileStream _file;
        private long _seen;
        private long _written;
        private bool _closed;

        public bool Truncated;

        public TextSink(string path, int cap, long startAt)
        {
            _path = path;
            _cap = cap;
            _startAt = startAt;
            _utf8 = _strictUtf8.GetDecoder();
            _decoder = _utf8;
        }

        public string Path { get { return _path; } }
        public long Bytes { get { lock (_lock) { return _written; } } }
        public long Seen { get { lock (_lock) { return _seen; } } }

        public void Pump(Stream from)
        {
            byte[] chunk = new byte[8192];
            try
            {
                while (true)
                {
                    int read = from.Read(chunk, 0, chunk.Length);
                    if (read <= 0) break;
                    Write(chunk, read);
                }
            }
            catch (Exception) { }
        }

        public void Write(byte[] data, int count)
        {
            if (_closed || count <= 0) return;
            long from;
            lock (_lock)
            {
                from = _seen;
                _seen += count;
            }
            if (from + count <= _startAt) return;
            int offset = from < _startAt ? (int)(_startAt - from) : 0;
            Decode(data, offset, count - offset);
        }

        private void Decode(byte[] data, int offset, int count)
        {
            if (count <= 0) return;
            if (_decoder == _utf8)
            {
                try
                {
                    Emit(data, offset, count);
                    return;
                }
                catch (DecoderFallbackException)
                {
                    // 这条流不是 UTF-8：换成 OEM 解，当前这段从头重解
                    _decoder = Encoding.GetEncoding((int)GetOEMCP()).GetDecoder();
                }
            }
            try { Emit(data, offset, count); }
            catch (Exception ex) { Log("exec log decode failed: " + ex.GetType().Name); }
        }

        private void Emit(byte[] data, int offset, int count)
        {
            int chars = _decoder.GetCharCount(data, offset, count, false);
            if (chars <= 0) return;
            char[] buffer = new char[chars];
            int used = _decoder.GetChars(data, offset, count, buffer, 0, false);
            if (used > 0) WriteText(new string(buffer, 0, used));
        }

        private void WriteText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            lock (_lock)
            {
                if (_closed || !Open()) return;
                long room = _cap - _written;
                if (room <= 0) { Truncated = true; return; }
                int take = bytes.Length;
                if (take > room)
                {
                    take = CharBoundary(bytes, (int)room);
                    Truncated = true;
                }
                try
                {
                    _file.Write(bytes, 0, take);
                    _file.Flush();
                    _written += take;
                }
                catch (Exception ex)
                {
                    Log("exec log write failed: " + ex.Message);
                    CloseFile();
                }
            }
        }

        // take 落在多字节字符中间时回退到上一个完整字符，别让文件尾部留半个字符
        private static int CharBoundary(byte[] bytes, int take)
        {
            if (take >= bytes.Length) return bytes.Length;
            while (take > 0 && (bytes[take] & 0xC0) == 0x80) take--;
            return take;
        }

        private bool Open()
        {
            if (_file != null) return true;
            try
            {
                string dir = System.IO.Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                _file = new FileStream(_path, FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
                return true;
            }
            catch (Exception ex)
            {
                Log("exec log open failed: " + _path + ": " + ex.Message);
                _closed = true;
                return false;
            }
        }

        private void CloseFile()
        {
            try { if (_file != null) { _file.Flush(); _file.Close(); } } catch { }
            _file = null;
        }

        public void Close()
        {
            lock (_lock)
            {
                if (_closed) return;
                try
                {
                    int chars = _decoder.GetCharCount(Empty, 0, 0, true);
                    if (chars > 0)
                    {
                        char[] buffer = new char[chars];
                        int used = _decoder.GetChars(Empty, 0, 0, buffer, 0, true);
                        if (used > 0) WriteText(new string(buffer, 0, used));
                    }
                }
                catch (Exception) { }
                CloseFile();
                _closed = true;
            }
        }
    }

    // 一条已经放手的命令：等它退出、收尾日志、写 status.json
    private sealed class ExecJob
    {
        public System.Diagnostics.Process Proc;
        public TextSink Out;
        public TextSink Err;
        // 前台转后台时两路输出还带着 spill 句柄，waiter 要一起收尾
        public OutputSink OutAll;
        public OutputSink ErrAll;
        public Thread OutThread;
        public Thread ErrThread;
        public string StatusPath;
        public long StartedMs;
        public volatile bool Killed;
        public string KillReason;

        public void BeginWait()
        {
            Thread waiter = new Thread(delegate () { this.WaitAndFinish(); });
            waiter.IsBackground = true;
            waiter.Name = "exec-wait";
            waiter.Start();
        }

        private void WaitAndFinish()
        {
            int pid = 0;
            try { pid = Proc.Id; } catch { }
            try { Proc.WaitForExit(); } catch { }
            try { if (OutThread != null) OutThread.Join(2000); } catch { }
            try { if (ErrThread != null) ErrThread.Join(2000); } catch { }
            int exitCode = -1;
            try { if (Proc.HasExited) exitCode = Proc.ExitCode; } catch { }
            if (OutAll != null) OutAll.CloseAll();
            else if (Out != null) Out.Close();
            if (ErrAll != null) ErrAll.CloseAll();
            else if (Err != null) Err.Close();
            WriteStatus(StatusPath, exitCode, NowMs() - StartedMs, Out, Err, Killed, KillReason);
            lock (_execJobsLock) { if (pid > 0) _execJobs.Remove(pid); }
            try { Proc.Dispose(); } catch { }
            Log("exec finished pid=" + pid + " exit=" + exitCode + (Killed ? " killed" : ""));
        }
    }

    // status.json 用 utf8 无 BOM；宿主直接 JSON.parse，BOM 会让它失败
    private static void WriteStatus(string path, int exitCode, long durationMs, TextSink outSink, TextSink errSink, bool killed, string reason)
    {
        if (path == null) return;
        try
        {
            string json = "{\"exitCode\":" + exitCode
                + ",\"durationMs\":" + durationMs
                + ",\"stdoutBytes\":" + (outSink == null ? 0 : outSink.Seen)
                + ",\"stderrBytes\":" + (errSink == null ? 0 : errSink.Seen)
                + ",\"stdoutLogTruncated\":" + JsonBool(outSink != null && outSink.Truncated)
                + ",\"stderrLogTruncated\":" + JsonBool(errSink != null && errSink.Truncated)
                + ",\"killed\":" + JsonBool(killed)
                + ",\"killedReason\":" + Str(reason ?? "")
                + ",\"finishedAt\":" + NowMs() + "}";
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }
        catch (Exception ex) { Log("exec status write failed: " + ex.Message); }
    }

    private static System.Diagnostics.ProcessStartInfo BuildStartInfo(string line, string cmdline)
    {
        string cwd = Field(line, "cwd");
        string comspec = Environment.GetEnvironmentVariable("ComSpec");
        if (string.IsNullOrEmpty(comspec)) comspec = System.IO.Path.Combine(Environment.SystemDirectory, "cmd.exe");
        System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(comspec, "/d /s /c \"" + cmdline + "\"");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        // 调用方给 stdin 时才重定向：PowerShell 用 `-Command -` 从 stdin 读脚本
        if (!string.IsNullOrEmpty(Field(line, "stdin"))) psi.RedirectStandardInput = true;
        if (!string.IsNullOrEmpty(cwd) && Directory.Exists(cwd)) psi.WorkingDirectory = cwd;
        return psi;
    }

    private static void WriteStdin(System.Diagnostics.Process proc, string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        try
        {
            proc.StandardInput.Write(text);
            proc.StandardInput.Close();
        }
        catch (Exception ex) { Log("exec stdin failed: " + ex.Message); }
    }

    private static long NowMs()
    {
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    }

    private static string JsonBool(bool value) { return value ? "true" : "false"; }

    private static void KillTree(int pid)
    {
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo("taskkill.exe", "/F /T /PID " + pid);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            System.Diagnostics.Process killer = System.Diagnostics.Process.Start(psi);
            if (killer != null) { killer.WaitForExit(5000); killer.Dispose(); }
        }
        catch (Exception ex) { Log("taskkill failed: " + ex.Message); }
    }

    private static byte[] Slice(byte[] bytes, int limit)
    {
        if (bytes.Length <= limit) return bytes;
        byte[] head = new byte[limit];
        Array.Copy(bytes, head, limit);
        return head;
    }

    // 控制台输出可能是 UTF-8 也可能是代码页编码，先按严格 UTF-8 解，失败再退系统代码页
    private static string Decode(byte[] bytes, bool clipped)
    {
        if (bytes.Length == 0) return "";
        int drop = 0;
        for (int attempt = 0; attempt < 4 && bytes.Length - drop > 0; attempt++)
        {
            try { return new UTF8Encoding(false, true).GetString(bytes, 0, bytes.Length - drop); }
            catch (DecoderFallbackException)
            {
                // 截断可能切在多字节字符中间：从尾部退几个字节再试，否则直接换代码页
                if (!clipped) break;
                drop++;
            }
        }
        try { return Encoding.GetEncoding((int)GetOEMCP()).GetString(bytes); }
        catch (Exception) { return Encoding.Default.GetString(bytes); }
    }

    private static string Str(string text) { return "\"" + JsonEscape(text ?? "") + "\""; }

    private static string JsonEscape(string text)
    {
        StringBuilder sb = new StringBuilder(text.Length + 16);
        foreach (char c in text)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                default:
                    if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    // ---------- UIA（可访问性树） ----------
    // 快照号 -> { 节点序号 -> [x,y,w,h] }，供后续 ui_click 用 token 解析坐标
    private sealed class SnapRef
    {
        public int[] Rect;
        public AutomationElement Element;
    }

    private static readonly Dictionary<string, Dictionary<int, SnapRef>> _snapshots = new Dictionary<string, Dictionary<int, SnapRef>>();
    private static int _snapshotSeq;
    private const int MaxRetainedSnapshots = 4;

    private sealed class UiNode
    {
        public int Index;
        public int Depth;
        public string Type;
        public string Name;
        public string AutomationId;
        public int X;
        public int Y;
        public int W;
        public int H;
        public bool Enabled;
        public string[] Patterns;
        public AutomationElement Element;
        public bool Cut;
        public int Cc;
    }

    private sealed class UiStats
    {
        public int Visited;
        public int Nodes;
        public int Deepest;
        public int AutomationIds;
        public int Named;
        public int Cuts;
        public bool Truncated;
        public bool BudgetHit;
        public readonly Dictionary<string, int> Types = new Dictionary<string, int>();
        public readonly List<string> Patterns = new List<string>();
    }

    private static int ParseClamped(string text, int fallback, int min, int max)
    {
        int value;
        if (string.IsNullOrEmpty(text) || !int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value))
            value = fallback;
        if (value < min) value = min;
        if (value > max) value = max;
        return value;
    }

    private static IntPtr HwndOf(string text)
    {
        long raw;
        if (string.IsNullOrEmpty(text) || !long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out raw))
            return IntPtr.Zero;
        return new IntPtr(raw);
    }

    private static string WindowClass(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(256);
        GetClassNameW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    private static string WindowTitle(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(1024);
        GetWindowTextW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    private static uint WindowPid(IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    private static string ShortType(ControlType type)
    {
        string name = type == null ? "" : (type.ProgrammaticName ?? "");
        const string prefix = "ControlType.";
        if (name.StartsWith(prefix, StringComparison.Ordinal)) name = name.Substring(prefix.Length);
        return name;
    }

    private static string ShortPattern(AutomationPattern pattern)
    {
        string name = pattern == null ? "" : (pattern.ProgrammaticName ?? "");
        const string suffix = "PatternIdentifiers.Pattern";
        int cut = name.IndexOf(suffix, StringComparison.Ordinal);
        if (cut > 0) name = name.Substring(0, cut);
        return name;
    }

    private static string TypeJson(UiStats stats)
    {
        var list = new List<KeyValuePair<string, int>>(stats.Types);
        list.Sort(delegate(KeyValuePair<string, int> a, KeyValuePair<string, int> b) { return b.Value.CompareTo(a.Value); });
        StringBuilder sb = new StringBuilder("{");
        bool first = true;
        foreach (KeyValuePair<string, int> pair in list)
        {
            if (!first) sb.Append(',');
            first = false;
            sb.Append(Str(pair.Key)).Append(':').Append(pair.Value.ToString(CultureInfo.InvariantCulture));
        }
        return sb.Append('}').ToString();
    }

    private static string ListJson(List<string> items)
    {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(Str(items[i]));
        }
        return sb.Append(']').ToString();
    }

    // 递归走树：节点数 / 深度 / 时间三重上限，任一触顶就停并标记
    // query 非空时只把匹配节点加入列表，maxNodes 限制的是匹配数，避免先截断后过滤
    private static bool Collect(AutomationElement element, int depth, int maxDepth, int maxNodes, int budgetMs,
        System.Diagnostics.Stopwatch clock, List<UiNode> nodes, UiStats stats, bool withPatterns, string query, int parentIndex)
    {
        if (stats.Truncated || stats.BudgetHit) return false;
        if (clock.ElapsedMilliseconds > budgetMs) { stats.BudgetHit = true; return false; }

        AutomationElement.AutomationElementInformation cur;
        try { cur = element.Current; }
        catch (Exception) { return false; }

        string name = cur.Name ?? "";
        string type = ShortType(cur.ControlType);
        string aid = cur.AutomationId ?? "";
        bool matched = string.IsNullOrEmpty(query) ||
            name.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0 ||
            type.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0 ||
            aid.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0;

        stats.Visited++;
        int myIndex = parentIndex;
        UiNode node = null;
        if (matched)
        {
            if (nodes.Count >= maxNodes)
            {
                stats.Truncated = true;
                // 预算在某个子节点上耗尽时，被截断的是父节点尚未收集的兄弟，不是这个子节点自己的子级
                MarkCut(nodes, stats, parentIndex, element, 1);
                return true;
            }
            node = new UiNode();
            node.Element = element;
            node.Index = nodes.Count;
            node.Depth = depth;
            node.Name = name;
            node.Type = type;
            node.AutomationId = aid;
            System.Windows.Rect rect = cur.BoundingRectangle;
            node.X = (int)Math.Round(rect.X);
            node.Y = (int)Math.Round(rect.Y);
            node.W = (int)Math.Round(rect.Width);
            node.H = (int)Math.Round(rect.Height);
            node.Enabled = cur.IsEnabled;
            if (withPatterns && stats.Patterns.Count < 8)
            {
                try
                {
                    AutomationPattern[] patterns = element.GetSupportedPatterns();
                    string[] names = new string[patterns.Length];
                    for (int i = 0; i < patterns.Length; i++) names[i] = ShortPattern(patterns[i]);
                    node.Patterns = names;
                }
                catch (Exception) { node.Patterns = new string[0]; }
            }
            nodes.Add(node);
            myIndex = node.Index;

            stats.Nodes++;
            if (depth > stats.Deepest) stats.Deepest = depth;
            if (!stats.Types.ContainsKey(node.Type)) stats.Types[node.Type] = 0;
            stats.Types[node.Type] = stats.Types[node.Type] + 1;
            if (!string.IsNullOrEmpty(node.AutomationId)) stats.AutomationIds++;
            if (!string.IsNullOrEmpty(node.Name)) stats.Named++;
            if (node.Patterns != null)
            {
                foreach (string pattern in node.Patterns)
                    if (!stats.Patterns.Contains(pattern) && stats.Patterns.Count < 8) stats.Patterns.Add(pattern);
            }
        }

        if (depth >= maxDepth)
        {
            int childCount = CountChildren(element);
            if (childCount > 0) MarkCut(nodes, stats, myIndex, element, childCount);
            return false;
        }
        TreeWalker walker = TreeWalker.RawViewWalker;
        AutomationElement child;
        try { child = walker.GetFirstChild(element); }
        catch (Exception) { return false; }
        while (child != null)
        {
            bool budgetCut = Collect(child, depth + 1, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, myIndex);
            if (budgetCut) return false;
            if (stats.BudgetHit) return false;
            try { child = walker.GetNextSibling(child); }
            catch (Exception) { child = null; }
        }
        return false;
    }

    private static int CountChildren(AutomationElement element)
    {
        try
        {
            AutomationElementCollection children = element.FindAll(TreeScope.Children, Condition.TrueCondition);
            return children == null ? 0 : children.Count;
        }
        catch (Exception) { return 0; }
    }

    // cut 只标在最近的匹配祖先上，最多 32 个，避免回包被边界信息撑大
    private static void MarkCut(List<UiNode> nodes, UiStats stats, int index, AutomationElement element, int childCount)
    {
        if (stats.Cuts >= 32) return;
        int count = childCount >= 0 ? childCount : CountChildren(element);
        if (count <= 0) return;
        if (index >= 0 && index < nodes.Count)
        {
            nodes[index].Cut = true;
            nodes[index].Cc = count;
            stats.Cuts++;
        }
    }

    private static string UiTreeBody(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, string query, bool withPatterns, string rootToken)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        AutomationElement root;
        bool degraded = false;
        if (!string.IsNullOrEmpty(rootToken))
        {
            string detail;
            SnapRef anchor = ResolveToken(rootToken, out detail);
            if (anchor == null || anchor.Element == null)
            {
                try { root = AutomationElement.FromHandle(hwnd); }
                catch (Exception ex)
                {
                    return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
                }
                degraded = true;
            }
            else
            {
                try
                {
                    AutomationElement.AutomationElementInformation check = anchor.Element.Current;
                    root = anchor.Element;
                }
                catch (Exception)
                {
                    try { root = AutomationElement.FromHandle(hwnd); }
                    catch (Exception ex)
                    {
                        return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
                    }
                    degraded = true;
                }
            }
        }
        else
        {
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception ex)
            {
                return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
            }
        }

        var nodes = new List<UiNode>();
        var stats = new UiStats();
        Collect(root, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, -1);
        // 锚点元素已失效时退回整窗读取，回包保留 degraded 让模型知道下钻没生效
        if (nodes.Count == 0 && !string.IsNullOrEmpty(rootToken) && !degraded)
        {
            try
            {
                root = AutomationElement.FromHandle(hwnd);
                nodes.Clear();
                stats = new UiStats();
                Collect(root, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, -1);
                degraded = true;
            }
            catch (Exception) { }
        }
        string elapsedMs = clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        _snapshotSeq++;
        string snapshotId = "s" + _snapshotSeq.ToString(CultureInfo.InvariantCulture);
        var rects = new Dictionary<int, SnapRef>();
        StringBuilder list = new StringBuilder();
        StringBuilder text = new StringBuilder();
        int emitted = 0;
        foreach (UiNode node in nodes)
        {
            if (!string.IsNullOrEmpty(query) &&
                node.Name.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                node.Type.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                node.AutomationId.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0)
                continue;
            rects[node.Index] = new SnapRef { Rect = new int[] { node.X, node.Y, node.W, node.H }, Element = node.Element };
            if (list.Length > 0) list.Append(',');
            list.Append("{\"i\":").Append(node.Index.ToString(CultureInfo.InvariantCulture))
                .Append(",\"tok\":").Append(Str(snapshotId + ":" + node.Index.ToString(CultureInfo.InvariantCulture)))
                .Append(",\"d\":").Append(node.Depth.ToString(CultureInfo.InvariantCulture))
                .Append(",\"t\":").Append(Str(node.Type))
                .Append(",\"n\":").Append(Str(node.Name))
                .Append(",\"r\":[").Append(node.X.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.Y.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.W.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.H.ToString(CultureInfo.InvariantCulture)).Append(']')
                .Append(",\"en\":").Append(node.Enabled ? "true" : "false");
            if (!string.IsNullOrEmpty(node.AutomationId)) list.Append(",\"aid\":").Append(Str(node.AutomationId));
            if (node.Cut) list.Append(",\"cut\":true,\"cc\":").Append(node.Cc.ToString(CultureInfo.InvariantCulture));
            if (node.Patterns != null && node.Patterns.Length > 0)
            {
                list.Append(",\"p\":[");
                for (int i = 0; i < node.Patterns.Length; i++)
                {
                    if (i > 0) list.Append(',');
                    list.Append(Str(node.Patterns[i]));
                }
                list.Append(']');
            }
            list.Append('}');

            if (text.Length > 0) text.Append(' ');
            text.Append(node.Type);
            if (!string.IsNullOrEmpty(node.Name)) text.Append(' ').Append(node.Name);
            if (!string.IsNullOrEmpty(node.AutomationId)) text.Append(" #").Append(node.AutomationId);
            emitted++;
        }
        if (rects.Count > 0) RetainSnapshot(snapshotId, rects);

        StringBuilder body = new StringBuilder();
        body.Append("\"snapshot\":").Append(Str(snapshotId))
            .Append(",\"hwnd\":").Append(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture))
            .Append(",\"pid\":").Append(WindowPid(hwnd).ToString(CultureInfo.InvariantCulture))
            .Append(",\"class\":").Append(Str(WindowClass(hwnd)))
            .Append(",\"title\":").Append(Str(WindowTitle(hwnd)))
            .Append(",\"count\":").Append(stats.Visited.ToString(CultureInfo.InvariantCulture))
            .Append(",\"matched\":").Append(nodes.Count.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrEmpty(query)) body.Append(",\"query\":").Append(Str(query));
        body.Append(",\"emitted\":").Append(emitted.ToString(CultureInfo.InvariantCulture))
            .Append(",\"deepest\":").Append(stats.Deepest.ToString(CultureInfo.InvariantCulture))
            .Append(",\"truncated\":").Append(stats.Truncated || stats.BudgetHit ? "true" : "false")
            .Append(",\"budgetHit\":").Append(stats.BudgetHit ? "true" : "false")
            .Append(",\"cut\":").Append(stats.Cuts.ToString(CultureInfo.InvariantCulture))
            .Append(",\"complete\":").Append(stats.Truncated || stats.BudgetHit || stats.Cuts > 0 ? "false" : "true")
            .Append(",\"degraded\":").Append(degraded ? "true" : "false")
            .Append(",\"aids\":").Append(stats.AutomationIds.ToString(CultureInfo.InvariantCulture))
            .Append(",\"types\":").Append(TypeJson(stats))
            .Append(",\"patterns\":").Append(ListJson(stats.Patterns))
            .Append(",\"elapsedMs\":").Append(elapsedMs)
            .Append(",\"nodes\":[").Append(list).Append(']')
            .Append(",\"text\":").Append(Str(text.ToString()));
        return body.ToString();
    }

    private static void RetainSnapshot(string snapshotId, Dictionary<int, SnapRef> map)
    {
        _snapshots[snapshotId] = map;
        while (_snapshots.Count > MaxRetainedSnapshots)
        {
            string oldest = null;
            int oldestSeq = int.MaxValue;
            foreach (string key in _snapshots.Keys)
            {
                int seq;
                if (key.Length < 2 || !int.TryParse(key.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out seq))
                {
                    oldest = key;
                    break;
                }
                if (seq < oldestSeq) { oldestSeq = seq; oldest = key; }
            }
            if (oldest == null) break;
            _snapshots.Remove(oldest);
        }
    }

    private static SnapRef ResolveToken(string token, out string detail)
    {
        detail = null;
        if (string.IsNullOrEmpty(token)) { detail = "token_required"; return null; }
        int colon = token.LastIndexOf(':');
        int index;
        if (colon <= 0 || colon >= token.Length - 1 ||
            !int.TryParse(token.Substring(colon + 1), NumberStyles.Integer, CultureInfo.InvariantCulture, out index))
        {
            detail = "token_malformed";
            return null;
        }
        string snapshotId = token.Substring(0, colon);
        Dictionary<int, SnapRef> map;
        if (!_snapshots.TryGetValue(snapshotId, out map))
        {
            detail = "snapshot_expired";
            return null;
        }
        SnapRef node;
        if (!map.TryGetValue(index, out node))
        {
            detail = "index_missing";
            return null;
        }
        return node;
    }

    private static string RectJson(int[] rect)
    {
        if (rect == null) return "null";
        return "[" + rect[0].ToString(CultureInfo.InvariantCulture) + ","
            + rect[1].ToString(CultureInfo.InvariantCulture) + ","
            + rect[2].ToString(CultureInfo.InvariantCulture) + ","
            + rect[3].ToString(CultureInfo.InvariantCulture) + "]";
    }

    private static bool TryPattern<T>(AutomationElement element, AutomationPattern pattern, out T typed) where T : class
    {
        typed = null;
        try
        {
            object raw;
            if (!element.TryGetCurrentPattern(pattern, out raw) || raw == null) return false;
            typed = raw as T;
            return typed != null;
        }
        catch (Exception) { return false; }
    }

    private static bool TryAct(SnapRef node, string gesture, out string mode, out string problem)
    {
        mode = null;
        problem = null;
        AutomationElement element = node.Element;
        if (element == null) { problem = "no_element"; return false; }

        if (gesture == "focus")
        {
            try
            {
                element.SetFocus();
                mode = "focus";
                return true;
            }
            catch (Exception ex) { problem = "focus:" + ex.GetType().Name; return false; }
        }

        if (gesture == "select")
        {
            SelectionItemPattern selectOnly;
            try
            {
                if (TryPattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern, out selectOnly))
                {
                    selectOnly.Select();
                    mode = "select";
                    return true;
                }
            }
            catch (Exception ex) { problem = "select:" + ex.GetType().Name; }
            if (problem == null) problem = "no_selection_pattern";
            return false;
        }

        InvokePattern invoke;
        try
        {
            if (TryPattern<InvokePattern>(element, InvokePattern.Pattern, out invoke))
            {
                invoke.Invoke();
                mode = "invoke";
                return true;
            }
        }
        catch (Exception ex) { problem = "invoke:" + ex.GetType().Name; }

        TogglePattern toggle;
        try
        {
            if (TryPattern<TogglePattern>(element, TogglePattern.Pattern, out toggle))
            {
                toggle.Toggle();
                mode = "toggle";
                problem = null;
                return true;
            }
        }
        catch (Exception ex) { problem = Join(problem, "toggle:" + ex.GetType().Name); }

        SelectionItemPattern select;
        try
        {
            if (TryPattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern, out select))
            {
                select.Select();
                mode = "select";
                problem = null;
                return true;
            }
        }
        catch (Exception ex) { problem = Join(problem, "select:" + ex.GetType().Name); }

        if (problem == null) problem = "no_action_pattern";
        return false;
    }

    private static string Join(string head, string tail)
    {
        return string.IsNullOrEmpty(head) ? tail : head + " " + tail;
    }

    // 像素回退用动作发生时的矩形，建树时的矩形在窗口移动后会把点打偏
    private static string ClickPixel(SnapRef node, string button, int times)
    {
        int[] rect = node == null ? null : node.Rect;
        if (node != null && node.Element != null)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                if (cur.IsOffscreen) return "offscreen";
                System.Windows.Rect now = cur.BoundingRectangle;
                rect = new int[] { (int)Math.Round(now.X), (int)Math.Round(now.Y), (int)Math.Round(now.Width), (int)Math.Round(now.Height) };
            }
            catch (Exception) { return "stale_ref"; }
        }
        if (rect == null || rect[2] <= 0 || rect[3] <= 0) return "no_rect";
        int x = rect[0] + rect[2] / 2;
        int y = rect[1] + rect[3] / 2;
        if (!MoveTo(x, y)) return "cursor_failed";
        System.Threading.Thread.Sleep(30);
        for (int i = 0; i < times; i++)
        {
            if (!Click(string.IsNullOrEmpty(button) ? "left" : button)) return "send_input_failed";
            if (i + 1 < times) System.Threading.Thread.Sleep(90);
        }
        return null;
    }

    private static string ReplyAct(string id, string body)
    {
        // body 自带 ok 字段：语义模式成功或者像素回退成功才算成功，不能一律回 true
        // 语义结果放在 mode 里：unresolved / unavailable / failed 都是正常回包，
        // 用 ok:false 会被客户端当成管道级失败抛异常，反而丢掉 hint
        int cut = body.IndexOf("\"mode\"", StringComparison.Ordinal);
        if (cut > 0) body = body.Substring(cut);
        return Reply(id, true, body);
    }

    // 动作前看到的可见顶层窗口集合，动作后拿它做差集，只报新出现的窗口
    private static string SurfacesJson(HashSet<IntPtr> before, uint ownerPid)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("[");
        bool first = true;
        EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
        {
            if (before.Contains(hWnd) || !IsWindowVisible(hWnd)) return true;
            if (ownerPid != 0 && WindowPid(hWnd) != ownerPid) return true;
            string cls = WindowClass(hWnd);
            string kind = cls == "#32768" ? "menu" : cls == "#32770" ? "dialog" : "window";
            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\"hwnd\":").Append(hWnd.ToInt64().ToString(CultureInfo.InvariantCulture))
                .Append(",\"class\":").Append(Str(cls))
                .Append(",\"title\":").Append(Str(WindowTitle(hWnd)))
                .Append(",\"kind\":").Append(Str(kind))
                .Append('}');
            return true;
        }, IntPtr.Zero);
        sb.Append(']');
        return sb.ToString();
    }

    private static string UiClickBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Field(line, "token");
        string button = Field(line, "button");
        string gesture = Field(line, "gesture") ?? "click";
        if (gesture != "dblclick" && gesture != "focus" && gesture != "select") gesture = "click";
        bool preferPixel = string.Equals(Field(line, "pixel"), "true", StringComparison.OrdinalIgnoreCase) || gesture == "dblclick";
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null)
        {
            int x, y;
            if (!int.TryParse(Field(line, "x") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out x) ||
                !int.TryParse(Field(line, "y") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out y))
            {
                return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(detail)
                    + ",\"hint\":" + Str("重新 ui_tree 取新 token，或直接给 x/y")
                    + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
            node = new SnapRef { Rect = new int[] { x, y, 1, 1 } };
            preferPixel = true;
        }

        if (node.Element != null)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                if (cur.IsOffscreen)
                    return "\"ok\":false,\"mode\":\"offscreen\",\"token\":" + Str(token)
                        + ",\"detail\":" + Str("元素当前不可见")
                        + ",\"hint\":" + Str("重新 ui_tree 取新 token，或先把窗口滚到该元素")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                return "\"ok\":false,\"mode\":\"stale_ref\",\"token\":" + Str(token)
                    + ",\"detail\":" + Str("元素已失效")
                    + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                    + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
        }

        int clickHwnd;
        int.TryParse(Field(line, "hwnd") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out clickHwnd);
        uint clickPid = clickHwnd > 0 ? WindowPid(new IntPtr(clickHwnd)) : 0;
        HashSet<IntPtr> beforeWindows = SnapshotWindows();
        string mode = null;
        string problem = null;
        if (!preferPixel) TryAct(node, gesture, out mode, out problem);
        if (mode == null)
        {
            string pixelProblem = ClickPixel(node, button, gesture == "dblclick" ? 2 : 1);
            if (pixelProblem == null) mode = "pixel";
            else problem = Join(problem, pixelProblem);
        }

        StringBuilder body = new StringBuilder();
        body.Append("\"ok\":").Append(mode == null ? "false" : "true")
            .Append(",\"mode\":").Append(Str(mode ?? "failed"))
            .Append(",\"gesture\":").Append(Str(gesture))
            .Append(",\"token\":").Append(Str(token))
            .Append(",\"rect\":").Append(RectJson(node.Rect))
            .Append(",\"surfaces\":").Append(SurfacesJson(beforeWindows, clickPid))
            .Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
        if (problem != null) body.Append(",\"detail\":").Append(Str(problem));
        Log("ui_click " + (token ?? "xy") + " gesture=" + gesture + " mode=" + (mode ?? "failed"));
        return body.ToString();
    }

    private static string UiValueBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Field(line, "token");
        string value = Field(line, "value") ?? "";
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        ValuePattern valuePattern;
        if (!TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
            return "\"ok\":false,\"mode\":\"unavailable\",\"detail\":" + Str("no_value_pattern")
                + ",\"hint\":" + Str("该元素不接受写值，改用 ui_click 聚焦后 pcwork_input type")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        try { valuePattern.SetValue(value); }
        catch (Exception ex)
        {
            return "\"ok\":false,\"mode\":\"failed\",\"detail\":" + Str(ex.GetType().Name)
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        }

        Log("ui_value " + token + " chars=" + value.Length.ToString(CultureInfo.InvariantCulture));
        bool verified = false;
        try { verified = string.Equals(valuePattern.Current.Value ?? "", value, StringComparison.Ordinal); }
        catch (Exception) { }
        return "\"ok\":true,\"mode\":\"value\",\"token\":" + Str(token)
            + ",\"chars\":" + value.Length.ToString(CultureInfo.InvariantCulture)
            + ",\"verified\":" + (verified ? "true" : "false")
            + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
    }

    private static string UiGetBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Field(line, "token");
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        try
        {
            AutomationElement.AutomationElementInformation cur = node.Element.Current;
            System.Windows.Rect rect = cur.BoundingRectangle;
            string[] patterns = new string[0];
            try
            {
                AutomationPattern[] supported = node.Element.GetSupportedPatterns();
                patterns = new string[supported.Length];
                for (int i = 0; i < supported.Length; i++) patterns[i] = ShortPattern(supported[i]);
            }
            catch (Exception) { }
            string value = null;
            ValuePattern valuePattern;
            if (TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
            {
                try { value = valuePattern.Current.Value ?? ""; } catch (Exception) { }
            }
            return "\"ok\":true,\"mode\":\"get\",\"token\":" + Str(token)
                + ",\"name\":" + Str(cur.Name ?? "")
                + ",\"type\":" + Str(ShortType(cur.ControlType))
                + ",\"aid\":" + Str(cur.AutomationId ?? "")
                + ",\"enabled\":" + (cur.IsEnabled ? "true" : "false")
                + ",\"offscreen\":" + (cur.IsOffscreen ? "true" : "false")
                + ",\"rect\":[" + ((int)Math.Round(rect.X)).ToString(CultureInfo.InvariantCulture) + ","
                + ((int)Math.Round(rect.Y)).ToString(CultureInfo.InvariantCulture) + ","
                + ((int)Math.Round(rect.Width)).ToString(CultureInfo.InvariantCulture) + ","
                + ((int)Math.Round(rect.Height)).ToString(CultureInfo.InvariantCulture) + "]"
                + (value == null ? "" : ",\"value\":" + Str(value))
                + ",\"patterns\":" + ListJson(new List<string>(patterns))
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        }
        catch (Exception)
        {
            return "\"ok\":false,\"mode\":\"stale_ref\",\"detail\":" + Str("元素已失效")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        }
    }

    private static string UiWaitBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Field(line, "token");
        string predicate = Field(line, "predicate") ?? "exists";
        string expected = Field(line, "value") ?? "";
        int timeoutMs = ParseClamped(Field(line, "timeoutMs"), 2000, 0, 10000);
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        bool satisfied = false;
        string actual = null;
        while (true)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                actual = cur.Name ?? "";
                if (predicate == "exists") satisfied = true;
                else if (predicate == "enabled") satisfied = cur.IsEnabled;
                else if (predicate == "visible") satisfied = !cur.IsOffscreen;
                else if (predicate == "offscreen") satisfied = cur.IsOffscreen;
                else if (predicate == "value" || predicate == "name")
                {
                    ValuePattern valuePattern;
                    string current = predicate == "name" ? (cur.Name ?? "") : null;
                    if (predicate == "value" && TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
                    {
                        try { current = valuePattern.Current.Value ?? ""; } catch (Exception) { }
                    }
                    if (current != null) actual = current;
                    satisfied = current != null && current.IndexOf(expected, StringComparison.OrdinalIgnoreCase) >= 0;
                }
                else
                {
                    return "\"ok\":false,\"mode\":\"wait_bad_predicate\",\"detail\":" + Str(predicate)
                        + ",\"hint\":" + Str("predicate 可用 exists/enabled/visible/offscreen/value/name")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
                }
            }
            catch (Exception)
            {
                if (predicate == "gone") { satisfied = true; actual = null; }
                else
                {
                    return "\"ok\":false,\"mode\":\"stale_ref\",\"detail\":" + Str("元素已失效")
                        + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
                }
            }
            if (satisfied || clock.ElapsedMilliseconds >= timeoutMs) break;
            System.Threading.Thread.Sleep(100);
        }
        if (predicate == "gone" && !satisfied)
        {
            try { node.Element.Current.Name.ToString(); }
            catch (Exception) { satisfied = true; }
        }
        return "\"ok\":true,\"mode\":\"wait\",\"token\":" + Str(token)
            + ",\"predicate\":" + Str(predicate)
            + ",\"satisfied\":" + (satisfied ? "true" : "false")
            + (actual == null ? "" : ",\"actual\":" + Str(actual))
            + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
    }

    private static string ProbeEntry(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, bool withPatterns)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string stage = "from-handle";
        try
        {
            AutomationElement element = AutomationElement.FromHandle(hwnd);
            stage = "collect";
            var nodes = new List<UiNode>();
            var stats = new UiStats();
            Collect(element, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, null, -1);
            bool rich = stats.Patterns.Count > 0 || stats.AutomationIds > 0;
            if (!rich)
            {
                foreach (string key in stats.Types.Keys)
                {
                    if (!string.IsNullOrEmpty(key) && key != "Pane") { rich = true; break; }
                }
            }
            stage = "body";
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"hwnd\":").Append(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture))
                .Append(",\"pid\":").Append(WindowPid(hwnd).ToString(CultureInfo.InvariantCulture))
                .Append(",\"class\":").Append(Str(WindowClass(hwnd)))
                .Append(",\"title\":").Append(Str(WindowTitle(hwnd)))
                .Append(",\"nodes\":").Append(stats.Nodes.ToString(CultureInfo.InvariantCulture))
                .Append(",\"deepest\":").Append(stats.Deepest.ToString(CultureInfo.InvariantCulture))
                .Append(",\"truncated\":").Append(stats.Truncated || stats.BudgetHit ? "true" : "false")
                .Append(",\"types\":").Append(TypeJson(stats))
                .Append(",\"patterns\":").Append(ListJson(stats.Patterns))
                .Append(",\"aids\":").Append(stats.AutomationIds.ToString(CultureInfo.InvariantCulture))
                .Append(",\"named\":").Append(stats.Named.ToString(CultureInfo.InvariantCulture))
                .Append(",\"rich\":").Append(rich ? "true" : "false")
                .Append(",\"walkMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
            return sb.Append('}').ToString();
        }
        catch (Exception ex)
        {
            Log("ui_probe entry failed at " + stage + " hwnd=" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) + ": " + ex.GetType().Name + ": " + ex.Message);
            string meta;
            if (_passMeta.TryGetValue(hwnd.ToInt64(), out meta))
            {
                // UIA 建不出元素（打包应用的 ApplicationFrameWindow 会在探测途中被销毁），
                // 但 EnumWindows 那一眼看到的 pid/class/title/矩形仍然有效：降级成
                // uia=false 的条目，调用方还能按 rect 中心坐标点。
                return "{\"hwnd\":" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) + ",\"uia\":false," + meta.Substring(1, meta.Length - 2) +
                       ",\"nodes\":0,\"rich\":false,\"degraded\":" + Str(stage + ": " + ex.GetType().Name + ": " + ex.Message) + "}";
            }
            return "{\"hwnd\":" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) +
                   ",\"pid\":0,\"class\":\"\",\"title\":\"\",\"stage\":" + Str(stage) +
                   ",\"error\":" + Str(ex.GetType().Name + ": " + ex.Message) + "}";
        }
    }

    // 能力探测：不传 hwnd 就枚举顶层窗口；给 hwnd / pid 就只测目标
    private static string UiProbe(string id, string line)
    {
        string stage = "parse";
        try
        {
            int maxNodes = ParseClamped(Field(line, "maxNodes"), 250, 1, 5000);
            int maxDepth = ParseClamped(Field(line, "depth"), 10, 0, 50);
            int budgetMs = ParseClamped(Field(line, "budgetMs"), 800, 50, 5000);
            int maxWindows = ParseClamped(Field(line, "maxWindows"), 15, 1, 100);
            bool withPatterns = (Field(line, "withPatterns") ?? "true") == "true";
            IntPtr single = HwndOf(Field(line, "hwnd"));
            uint pidFilter = 0;
            string pidText = Field(line, "pid");
            if (!string.IsNullOrEmpty(pidText)) uint.TryParse(pidText, NumberStyles.Integer, CultureInfo.InvariantCulture, out pidFilter);

            var targets = new List<IntPtr>();
            if (single != IntPtr.Zero)
            {
                targets.Add(single);
            }
            else
            {
                stage = "root";
                AutomationElement root;
                try { root = AutomationElement.RootElement; }
                catch (Exception ex)
                {
                    return Reply(id, false, "\"error\":\"uia_unavailable\",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
                }
                stage = "find";
                AutomationElementCollection all;
                try { all = root.FindAll(TreeScope.Children, Condition.TrueCondition); }
                catch (Exception ex)
                {
                    return Reply(id, false, "\"error\":\"find_failed\",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
                }
                stage = "enumerate";
                for (int i = 0; i < all.Count && targets.Count < maxWindows; i++)
                {
                    int handle = 0;
                    int pid = 0;
                    bool offscreen = true;
                    try
                    {
                        AutomationElement.AutomationElementInformation cur = all[i].Current;
                        handle = cur.NativeWindowHandle;
                        pid = cur.ProcessId;
                        offscreen = cur.IsOffscreen;
                    }
                    catch (Exception) { continue; }
                    if (handle == 0 || offscreen) continue;
                    if (pidFilter != 0 && (uint)pid != pidFilter) continue;
                    // 没有窗口类名 / 没有进程的是隐藏宿主窗口（输入法、托盘幽灵窗口），读了也是白读
                    if (pid == 0 || string.IsNullOrEmpty(WindowClass(new IntPtr(handle)))) continue;
                    targets.Add(new IntPtr(handle));
                }
            }

            // UIA 的 RootElement 有时根本列不出打包应用的窗口（实测：计算器是
            // ApplicationFrameWindow，标题「计算器」、可见，但不在 Children 里）。
            // 用 EnumWindows 补一遍真实窗口，按 hwnd 走 FromHandle 再探一次。
            if (single == IntPtr.Zero && (Field(line, "includeHwnd") ?? "true") == "true")
            {
                uint self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
                _passMeta.Clear();
                var seen = new HashSet<IntPtr>(targets);
                EnumWindows(delegate(IntPtr handle, IntPtr data)
                {
                    if (targets.Count >= maxWindows) return false;
                    if (!IsWindowVisible(handle) || seen.Contains(handle)) return true;
                    uint pid = WindowPid(handle);
                    if (pid == 0 || pid == self) return true;
                    if (pidFilter != 0 && pid != pidFilter) return true;
                    if (string.IsNullOrEmpty(WindowClass(handle))) return true;
                    if (string.IsNullOrEmpty(WindowTitle(handle))) return true;
                    RECT rect;
                    GetWindowRect(handle, out rect);
                    _passMeta[handle.ToInt64()] = "{\"pid\":" + WindowPid(handle).ToString(CultureInfo.InvariantCulture)
                        + ",\"class\":" + Str(WindowClass(handle))
                        + ",\"title\":" + Str(WindowTitle(handle))
                        + ",\"rect\":[" + rect.Left.ToString(CultureInfo.InvariantCulture) + "," + rect.Top.ToString(CultureInfo.InvariantCulture)
                        + "," + (rect.Right - rect.Left).ToString(CultureInfo.InvariantCulture) + "," + (rect.Bottom - rect.Top).ToString(CultureInfo.InvariantCulture) + "]}";
                    targets.Add(handle);
                    seen.Add(handle);
                    return true;
                }, IntPtr.Zero);
            }

            stage = "probe";
            var clock = System.Diagnostics.Stopwatch.StartNew();
            StringBuilder body = new StringBuilder("\"windows\":[");
            for (int i = 0; i < targets.Count; i++)
            {
                if (i > 0) body.Append(',');
                body.Append(ProbeEntry(targets[i], maxNodes, maxDepth, budgetMs, withPatterns));
            }
            body.Append("],\"count\":").Append(targets.Count.ToString(CultureInfo.InvariantCulture))
                .Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
            return Reply(id, true, body.ToString());
        }
        catch (Exception ex)
        {
            Log("ui_probe failed at " + stage + ": " + ex.GetType().Name + ": " + ex.Message);
            return Reply(id, false, "\"error\":\"uia_failed\",\"stage\":" + Str(stage) + ",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
        }
    }

    private static string UiTree(string id, string line)
    {
        IntPtr hwnd = HwndOf(Field(line, "hwnd"));
        if (hwnd == IntPtr.Zero) return Reply(id, false, "\"error\":\"hwnd_required\"");
        int maxNodes = ParseClamped(Field(line, "maxNodes"), 250, 1, 5000);
        int maxDepth = ParseClamped(Field(line, "depth"), 25, 0, 50);
        int budgetMs = ParseClamped(Field(line, "budgetMs"), 1500, 100, 5000);
        bool withPatterns = (Field(line, "withPatterns") ?? "true") == "true";
        return Reply(id, true, UiTreeBody(hwnd, maxNodes, maxDepth, budgetMs, Field(line, "query"), withPatterns, Field(line, "root")));
    }

    // 绝对定位走 SendInput：安全桌面上 SetCursorPos 可能静默失败，光标留在原处，
    // 后续按键就落在旧坐标上。SendInput 被拒时再退回 SetCursorPos，普通桌面两条路都通。
    private static bool MoveTo(int x, int y)
    {
        SessionBadge.NoteSyntheticInput();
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
        foreach (char c in text)
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wScan = c;
            inputs[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wScan = c;
            inputs[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            Thread.Sleep(8);
        }
    }

    // 单条 INPUT 投递：相对移动、滚轮、按下抬起都走这里，避免每处各写一遍结构体
    private static bool SendMouseInput(uint flags, int dx, int dy, int data)
    {
        // 合成输入全部从这三处下手；牌子按这个时间戳丢弃刚发生的按钮点击
        SessionBadge.NoteSyntheticInput();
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
            body = Field(json, key);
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