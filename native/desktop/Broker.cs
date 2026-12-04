// 主桌面 broker：插件在用户的交互式桌面里唯一常驻的进程。
//
// 与独立桌面 helper 的分工：helper 只在自己那个子会话里动鼠标键盘；
// 这里动的是用户正在用的桌面，所以四条约束写进代码：
//   1. 用户永远赢：低级钩子看到真实键鼠就置 preempted，之后的动作一律拒绝，直到重新观测并立租约。
//   2. 先观测再动作：动作必须带本次租约的 hwnd；租约还有动作数与寿命上限。
//   3. 不抢前台：A 档（UIA）不碰前台；B 档（合成指针）会把目标窗口提到前台，所以目标不在前台且没给
//      allowForeground 时直接拒绝；C 档（PostMessage）只在前台有效；D 档（SendInput）必然影响当前焦点。
//   4. 高风险闸门不在这里：需要用户确认的判定在 lib/action-bus.js，这里只如实报告用了哪一档、降级没有。
//
// 协议：命名管道，一行一条 JSON 请求 {"id":"1","cmd":"act",...}，回 {"id":"1","ok":true,...}。
// 命令：ping | info | windows | tree | capture | lease | release | act | hooks | debug | elevate | shutdown | selftest
//
// 两个 broker 跑的是同一份代码：Medium 的由插件直接起，High 的是撞到更高完整性级别的窗口时
// 由 Medium 走一次 UAC 起（命令 elevate），再从固定管道接客。低级钩子两边都装，但租约与提示牌
// 同一时刻只归一个：切 owner 由 lib/desktop.js 负责。先让旧的放手，再在新的一边重新观测。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;

using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            return Run(args);
        }
        catch (Exception ex)
        {
            // WinRT 的异常对象有时连 ToString 都会失败，所以逐字段取
            string text = ex.GetType().FullName + ": " + ex.Message;
            Console.Error.WriteLine(text);
            try { Console.Error.WriteLine(ex.StackTrace); }
            catch (Exception) { }
            return 3;
        }
    }

    private static int Run(string[] args)
    {
        Options options = new Options();
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (a == "--pipe" && i + 1 < args.Length) { options.Pipe = args[++i]; }
            else if (a == "--lease-actions" && i + 1 < args.Length) { options.LeaseActions = int.Parse(args[++i], CultureInfo.InvariantCulture); }
            else if (a == "--lease-ttl-ms" && i + 1 < args.Length) { options.LeaseTtlMs = int.Parse(args[++i], CultureInfo.InvariantCulture); }
            else if (a == "--hud" && i + 1 < args.Length) { options.Hud = args[++i] != "0"; }
            else if (a == "--build" && i + 1 < args.Length) { options.Build = args[++i]; }
            else if (a == "--pipe-label" && i + 1 < args.Length) { options.PipeLabelMe = args[++i] == "me"; }
            else if (a == "--tag" && i + 1 < args.Length) { options.Tag = args[++i]; }
            else if (a == "--parent-pid" && i + 1 < args.Length) { int.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out options.ParentPid); }
            else if (a == "--idle-timeout" && i + 1 < args.Length) { int.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out options.IdleTimeoutSec); }
            else if (a == "--selftest") { options.SelfTest = true; }
            else if (a == "--out" && i + 1 < args.Length) { options.Out = args[++i]; }
        }

        // 每显示器 DPI 感知：坐标一律按物理像素处理，换算交给调用方
        try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch (Exception) { }

        if (options.SelfTest) return SelfTest(options);
        return Serve(options);
    }

    private static int SelfTest(Options options)
    {
        Log log = new Log(options.Out);
        log.Line("session=" + Log.SessionId() + " pid=" + Process.GetCurrentProcess().Id + " il=" + Log.IntegrityLevel());
        log.Line("sizeof pointer_info=" + Marshal.SizeOf(typeof(Native.POINTER_INFO))
            + " pen_info=" + Marshal.SizeOf(typeof(Native.POINTER_PEN_INFO))
            + " touch_info=" + Marshal.SizeOf(typeof(Native.POINTER_TOUCH_INFO))
            + " type_info=" + Marshal.SizeOf(typeof(Native.POINTER_TYPE_INFO)));
        bool sizes = Marshal.SizeOf(typeof(Native.POINTER_INFO)) == 96
            && Marshal.SizeOf(typeof(Native.POINTER_PEN_INFO)) == 120
            && Marshal.SizeOf(typeof(Native.POINTER_TOUCH_INFO)) == 144
            && Marshal.SizeOf(typeof(Native.POINTER_TYPE_INFO)) == 152;
        log.Line("sizes_ok=" + (sizes ? 1 : 0));

        PenLane pen = new PenLane();
        log.Line("pen_device ok=" + (pen.Open() ? 1 : 0) + " err=" + pen.LastError);

        string captureError;
        D3D11Capture capture = new D3D11Capture(IntPtr.Zero);
        bool device = capture.EnsureDevice(out captureError);
        log.Line("d3d_device ok=" + (device ? 1 : 0) + " err=" + (captureError == null ? "" : captureError));
        capture.Dispose();

        log.Line("uia=" + (typeof(AutomationElement) != null ? "ok" : "missing"));
        bool ok = sizes && pen.Open() && device;
        log.Line("result=" + (ok ? "ok" : "fail"));
        log.Flush();
        return ok ? 0 : 2;
    }

    /// <summary>
    /// 宿主进程没了就自己退。Medium broker 由插件 detached 起来，宿主被强杀时没人收它，
    /// 它会一直停在 Accept 上等一个不会再来连的管道。High broker 不传这个参数：
    /// 它要跨插件重启活着，下次启动按二进制指纹决定复用还是让它退位。
    /// </summary>
    private static void WatchParent(int parentPid, Log log)
    {
        Thread thread = new Thread(delegate()
        {
            while (true)
            {
                Thread.Sleep(2000);
                bool alive;
                try
                {
                    using (Process process = Process.GetProcessById(parentPid)) { alive = !process.HasExited; }
                }
                catch (ArgumentException) { alive = false; }
                catch (InvalidOperationException) { alive = false; }
                if (alive) continue;
                log.Line("parent " + parentPid + " gone, exit");
                log.Flush();
                Environment.Exit(0);
                return;
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    /// <summary>
    /// 一段时间没有命令进来就自己退。插件只是偶尔用主桌面，broker 常驻会白占几十 MB；
    /// 租约有效说明 agent 还在管这块桌面，那段时间不算空闲。
    /// </summary>
    private static void WatchIdle(int idleMs, Service service, Log log)
    {
        Thread thread = new Thread(delegate()
        {
            int step = Math.Max(1000, Math.Min(5000, idleMs / 4));
            while (true)
            {
                Thread.Sleep(step);
                if (service.LeaseHeld) continue;
                long idle = Native.NowMs() - service.LastActivityMs;
                if (idle < idleMs) continue;
                log.Line("idle " + (idle / 1000) + "s, exit");
                log.Flush();
                Environment.Exit(0);
                return;
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static int Serve(Options options)
    {
        Log log = new Log(options.Out, options.Tag);
        log.Line("serve begin pipe=" + options.Pipe + " il=" + Log.IntegrityLevel() + " build=" + options.Build);
        Service service = new Service(options, log);
        service.Start();
        log.Line("service started");
        if (options.ParentPid > 0) WatchParent(options.ParentPid, log);
        if (options.IdleTimeoutSec > 0) WatchIdle(options.IdleTimeoutSec * 1000, service, log);

        string pipeError;
        PipeServer pipe = PipeServer.Create(options.Pipe, options.PipeLabelMe, out pipeError);
        if (pipe == null)
        {
            log.Line("pipe: " + pipeError);
            log.Flush();
            return 4;
        }
        if (options.PipeLabelMe) log.Line("pipe: 已标 Medium 标签");
        try
        {
            while (true)
            {
                int acceptError;
                if (!pipe.Accept(out acceptError))
                {
                    log.Line("pipe: 等连接失败 err=" + acceptError);
                    break;
                }
                log.Line("pipe connected");
                string line;
                while ((line = pipe.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    string reply = service.Handle(line);
                    if (reply == null) continue;
                    if (!pipe.WriteLine(reply))
                    {
                        log.Line("pipe: 回包写不进去，按断开处理");
                        break;
                    }
                    // shutdown 回完包就收工：先把这条连接断掉，进程再退
                    if (service.ShutdownRequested) break;
                }
                log.Line("pipe disconnected" + (service.ShutdownRequested ? "（收到 shutdown）" : ""));
                pipe.Dispose();
                if (service.ShutdownRequested)
                {
                    log.Flush();
                    return 0;
                }
                pipe = PipeServer.Create(options.Pipe, options.PipeLabelMe, out pipeError);
                if (pipe == null)
                {
                    log.Line("pipe: " + pipeError);
                    log.Flush();
                    return 4;
                }
            }
        }
        catch (Exception ex)
        {
            log.Line("fatal " + ex.GetType().Name + ": " + ex.Message);
            log.Flush();
            return 1;
        }
        log.Flush();
        return 0;
    }
}

internal sealed class Options
{
    public string Pipe = "pcwork-desktop";
    public int LeaseActions = 12;
    public int LeaseTtlMs = 30000;
    public bool SelfTest;
    public bool Hud = true;
    public string Out;

    /// <summary>插件的 exe 指纹（大小 + 修改时间）。复用常驻提权进程前比对，换了二进制就重起。</summary>
    public string Build = "";

    /// <summary>管道对象要标 Medium 标签：提权后的进程建的管道默认是 High，Medium 的插件写不进来。</summary>
    public bool PipeLabelMe;

    /// <summary>日志与回包里的身份标签（medium / high），两个 broker 共用一份日志时靠它分辨。</summary>
    public string Tag = "";

    /// <summary>起这个 broker 的插件进程号。它退了 broker 也退，否则被强杀的宿主会留下一个等不到客户的进程。</summary>
    public int ParentPid;

    /// <summary>多久没有命令进来就自己退出，单位秒，0 表示常驻。租约有效期间不计入空闲。</summary>
    public int IdleTimeoutSec;
}

internal sealed class Log
{
    private readonly StreamWriter _writer;
    private readonly string _tag;

    public Log(string path) : this(path, null)
    {
    }

    public Log(string path, string tag)
    {
        _tag = tag ?? "";
        if (path != null)
        {
            _writer = new StreamWriter(new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
            _writer.AutoFlush = true;
        }
    }

    public void Line(string text)
    {
        if (_writer == null) return;
        // 两个 broker 写同一份日志，标签在前才能分清是谁说的话
        string prefix = _tag.Length > 0 ? _tag + " " : "";
        _writer.WriteLine(DateTime.Now.ToString("HH:mm:ss.fff", CultureInfo.InvariantCulture) + " " + prefix + text);
    }

    public void Flush()
    {
        if (_writer != null) _writer.Flush();
    }

    public static int SessionId()
    {
        uint id;
        ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out id);
        return (int)id;
    }

    public static string IntegrityLevel()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token)) return "unknown";
        try
        {
            int size;
            GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (!GetTokenInformation(token, 25, buffer, size, out size)) return "unknown";
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                int count = Marshal.ReadByte(sid, 1);
                int rid = Marshal.ReadInt32(sid, 8 + (count - 1) * 4);
                if (rid >= 0x4000) return "System(" + rid + ")";
                if (rid >= 0x3000) return "High(" + rid + ")";
                if (rid >= 0x2000) return "Medium(" + rid + ")";
                if (rid >= 0x1000) return "Low(" + rid + ")";
                return "Untrusted(" + rid + ")";
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
}

internal sealed class Service
{
    private readonly Options _options;
    private readonly Log _log;
    private readonly Lease _lease;
    private readonly UserWatch _user;
    private readonly PenLane _pen = new PenLane();
    private readonly D3D11Capture _capture = new D3D11Capture(IntPtr.Zero);
    private long _lastActivityMs;

    public Service(Options options, Log log)
    {
        _options = options;
        _log = log;
        _lease = new Lease(options.LeaseActions, options.LeaseTtlMs);
        _user = new UserWatch(log);
        // 从进程起来那一刻算空闲，否则第一轮检查会把开机时长当成空闲时长
        _lastActivityMs = Native.NowMs();
    }

    public void Start()
    {
        _user.Start();
    }

    /// <summary>收到 shutdown 后 Serve 回完包就退出进程：换了一版二进制要让旧的那份让位。</summary>
    public bool ShutdownRequested { get; private set; }

    /// <summary>最后一条命令进来的时刻，空闲退出用它判断。</summary>
    public long LastActivityMs { get { return Interlocked.Read(ref _lastActivityMs); } }

    /// <summary>租约还有效：agent 正在管这块桌面，空闲退出要跳过。</summary>
    public bool LeaseHeld { get { return _lease.Active; } }

    private void Touch()
    {
        Interlocked.Exchange(ref _lastActivityMs, Native.NowMs());
    }

    /// <summary>
    /// 拉起 High 的提权代理。用户必须点一次 UAC 的「是」，这里没有绕过路径。
    /// 起完之后提权进程自己连固定管道，调用方以「连上了」当就绪信号，不靠等进程。
    /// </summary>
    private string Elevate(string id, string line)
    {
        string pipe = Json.Str(line, "pipe");
        if (string.IsNullOrEmpty(pipe)) pipe = "pcwork-desktop-high";
        int own = Native.OwnIntegrityRid();
        if (own >= 0x3000)
        {
            return new Out(id, true).B("started", false).S("pipe", _options.Pipe)
                .S("detail", "已经是 " + Native.IntegrityName(own) + "，不用再起一个").End();
        }
        string build = Json.Str(line, "build");
        string exe = Process.GetCurrentProcess().MainModule.FileName;
        StringBuilder arguments = new StringBuilder();
        arguments.Append("--pipe ").Append(Quote(pipe));
        arguments.Append(" --pipe-label me");
        arguments.Append(" --hud 1");
        arguments.Append(" --tag high");
        if (!string.IsNullOrEmpty(build)) arguments.Append(" --build ").Append(Quote(build));
        if (!string.IsNullOrEmpty(_options.Out)) arguments.Append(" --out ").Append(Quote(_options.Out));
        int error;
        bool started = Native.ShellExecuteElevated(exe, arguments.ToString(), out error);
        _log.Line("elevate " + (started ? "started" : "failed err=" + error) + " " + arguments.ToString());
        if (!started)
        {
            string detail = error == 1223
                ? "UAC 被取消（用户点了「否」，或这个账户不是管理员）"
                : "起提权进程失败 err=" + error;
            return new Out(id, false).S("reason", "blocked").N("error", error).S("detail", detail).End();
        }
        return new Out(id, true).B("started", true).S("pipe", pipe).End();
    }

    private string Shutdown(string id)
    {
        _log.Line("shutdown requested");
        ShutdownRequested = true;
        return new Out(id, true).End();
    }

    /// <summary>
    /// 目标窗口的进程跑在比本进程更高的完整性级别上：UIA 读不到它的树、注入被丢、抓帧被拒。
    /// 读不到级别就不猜，交给正常路径去失败并报自己的错。
    /// </summary>
    private string PendingElevation(string id, IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return null;
        int own = Native.OwnIntegrityRid();
        int target = Native.IntegrityRid(Native.WindowPid(hwnd));
        if (own < 0 || target < 0 || target <= own) return null;
        _log.Line("target " + hwnd.ToInt64() + " il=" + Native.IntegrityName(target) + " 高于本进程 " + Native.IntegrityName(own));
        return new Out(id, false)
            .S("reason", "blocked")
            .B("needsElevation", true)
            .S("targetIl", Native.IntegrityName(target))
            .S("detail", "目标进程在 " + Native.IntegrityName(target) + "，本进程是 " + Native.IntegrityName(own)
                + "；要碰它得先起提权代理")
            .End();
    }

    /// <summary>ShellExecuteEx 的参数加引号：exe 与日志路径都可能带空格。</summary>
    private static string Quote(string text)
    {
        return "\"" + text.Replace("\"", "\\\"") + "\"";
    }

    public string Handle(string line)
    {
        Touch();
        string id = Json.Str(line, "id");
        string cmd = Json.Str(line, "cmd");
        if (cmd == null) return new Out(id, false).S("reason", "blocked").S("detail", "缺少 cmd").End();
        try
        {
            if (cmd == "ping") return Ping(id);
            if (cmd == "info") return Info(id);
            if (cmd == "windows") return Windows(id, line);
            if (cmd == "tree") return Tree(id, line);
            if (cmd == "capture") return Capture(id, line);
            if (cmd == "focus") return Focus(id, line);
            if (cmd == "wait") return BeginWait(id, line);
            if (cmd == "waitpoll") return PollWait(id);
            if (cmd == "waitcancel")
            {
                if (_options.Hud) Hud.StopWaiting();
                return new Out(id, true).End();
            }
            if (cmd == "lease") return TakeLease(id, line);
            if (cmd == "release")
            {
                _lease.Release();
                if (_options.Hud) Hud.Leave(false, "交接或收工，桌面还给你");
                return new Out(id, true).End();
            }
            if (cmd == "act") return Act(id, line);
            if (cmd == "elevate") return Elevate(id, line);
            if (cmd == "shutdown") return Shutdown(id);
            if (cmd == "hooks") return Hooks(id);
            if (cmd == "debug") return Debug(id, line);
        }
        catch (Exception ex)
        {
            _log.Line("handle " + cmd + " 抛异常 " + ex);
            return new Out(id, false).S("reason", "blocked").S("detail", ex.GetType().Name + ": " + ex.Message).End();
        }
        return new Out(id, false).S("reason", "desktop_unsupported").S("detail", "未知命令 " + cmd).End();
    }

    private string Ping(string id)
    {
        return new Out(id, true)
            .N("session", Log.SessionId())
            .N("pid", Process.GetCurrentProcess().Id)
            .S("il", Log.IntegrityLevel())
            .N("integrityRid", Native.OwnIntegrityRid())
            .S("tag", _options.Tag)
            .S("pipe", _options.Pipe)
            .B("pipeLabelMe", _options.PipeLabelMe)
            .S("build", _options.Build)
            .End();
    }

    private string Info(string id)
    {
        Native.RECT screen = Native.VirtualScreen();
        return new Out(id, true)
            .N("session", Log.SessionId())
            .N("pid", Process.GetCurrentProcess().Id)
            .S("il", Log.IntegrityLevel())
            .N("integrityRid", Native.OwnIntegrityRid())
            .S("tag", _options.Tag)
            .S("pipe", _options.Pipe)
            .S("build", _options.Build)
            .Raw("virtualScreen", "[" + screen.Left + "," + screen.Top + "," + screen.Right + "," + screen.Bottom + "]")
            .Raw("foreground", "[" + Native.GetForegroundWindow().ToInt64() + "]")
            .Raw("hooks", Json.If(_user.Installed, "true", "false"))
            .N("leaseActions", _options.LeaseActions)
            .N("leaseTtlMs", _options.LeaseTtlMs)
            .N("hud", _options.Hud ? Hud.Handle().ToInt64() : 0)
            .N("hudError", Hud.LastError())
            .N("hudVisible", Hud.Visible() ? 1 : 0)
            .N("hudWaiting", Hud.Waiting() ? 1 : 0)
            .N("dpiAware", Native.DpiAwareness())
            .N("dpiX", (int)Hud.DpiX())
            .End();
    }

    private string Windows(string id, string line)
    {
        string filterPidText = Json.Str(line, "pid");
        string classLike = Json.Str(line, "class");
        string titleLike = Json.Str(line, "title");
        int? filterPid = null;
        if (filterPidText != null)
        {
            int value;
            if (int.TryParse(filterPidText, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)) filterPid = value;
        }
        List<string> items = Native.EnumerateWindows(filterPid, classLike, titleLike);
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(items[i]);
        }
        sb.Append(']');
        return new Out(id, true).Raw("windows", sb.ToString()).N("count", items.Count).End();
    }

    private string Tree(string id, string line)
    {
        long hwnd = Json.Long(line, "hwnd", 0);
        if (hwnd == 0) return new Out(id, false).S("reason", "blocked").S("detail", "tree 需要 hwnd").End();
        string pending = PendingElevation(id, new IntPtr(hwnd));
        if (pending != null) return pending;
        int depth = Json.Int(line, "depth", 3);
        int maxNodes = Json.Int(line, "maxNodes", 200);
        string query = Json.Str(line, "query");
        AutomationLane lane = new AutomationLane(IntPtr.Zero);
        return lane.Tree(id, new IntPtr(hwnd), depth, maxNodes, query);
    }

    private string Capture(string id, string line)
    {
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) hwnd = Native.GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "没有可抓的窗口").End();
        string pending = PendingElevation(id, hwnd);
        if (pending != null) return pending;
        string path = Json.Str(line, "path");
        if (path == null)
        {
            string dir = Path.Combine(Path.GetTempPath(), "pcwork-desktop");
            Directory.CreateDirectory(dir);
            path = Path.Combine(dir, "shot-" + DateTime.Now.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + ".png");
        }
        bool wgcOnly = Json.Bool(line, "wgcOnly", false);
        Stopwatch watch = Stopwatch.StartNew();
        string error;
        _capture.Retarget(hwnd);
        bool ok = _capture.Shot(hwnd, path, out error);
        string lane = "wgc";
        if (!ok && !wgcOnly)
        {
            ok = PrintWindowShot(hwnd, path, out error);
            lane = "printwindow";
        }
        watch.Stop();
        if (!ok)
        {
            return new Out(id, false)
                .S("reason", "blocked")
                .S("detail", error == null ? "抓帧失败" : error)
                .S("lane", "none")
                .S("captureStatus", _capture.Status())
                .End();
        }
        Native.RECT frame = Native.WindowRect(hwnd);
        Native.POINT client = new Native.POINT();
        Native.RECT clientRect;
        Native.GetClientRect(hwnd, out clientRect);
        Native.ClientToScreen(hwnd, ref client);
        return new Out(id, true)
            .S("lane", lane)
            .S("path", path)
            .N("hwnd", hwndValue)
            .Raw("origin", "[" + frame.Left + "," + frame.Top + "]")
            .Raw("size", "[" + (frame.Right - frame.Left) + "," + (frame.Bottom - frame.Top) + "]")
            .Raw("clientOrigin", "[" + client.X + "," + client.Y + "]")
            .Raw("clientSize", "[" + (clientRect.Right - clientRect.Left) + "," + (clientRect.Bottom - clientRect.Top) + "]")
            .Raw("dpiScale", DpiScale(hwnd))
            .N("ms", watch.ElapsedMilliseconds)
            .S("captureStatus", _capture.Status())
            .End();
    }

    private static string DpiScale(IntPtr hwnd)
    {
        try
        {
            uint dpi = GetDpiForWindow(hwnd);
            if (dpi == 0) dpi = 96;
            return (dpi / 96.0).ToString("0.###", CultureInfo.InvariantCulture);
        }
        catch (Exception) { return "1"; }
    }

    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hwnd);

    private static bool PrintWindowShot(IntPtr hwnd, string path, out string error)
    {
        error = null;
        Native.RECT frame = Native.WindowRect(hwnd);
        int width = frame.Right - frame.Left;
        int height = frame.Bottom - frame.Top;
        if (width <= 0 || height <= 0)
        {
            error = "窗口尺寸为零";
            return false;
        }
        using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                IntPtr dc = graphics.GetHdc();
                try
                {
                    // PW_RENDERFULLCONTENT：让 Chromium 这类自绘窗口也能画出内容
                    if (!PrintWindow(hwnd, dc, 2)) { error = "PrintWindow 返回假"; return false; }
                }
                finally { graphics.ReleaseHdc(dc); }
            }
            bitmap.Save(path, ImageFormat.Png);
        }
        return true;
    }

    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);

    /// <summary>把窗口摆到用户能看见的位置。前台锁在用户正打字时不允许抢焦点，那就只抬 Z 序并让任务栏闪。</summary>
    private string Focus(string id, string line)
    {
        IntPtr hwnd = new IntPtr(Json.Long(line, "hwnd", 0));
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "focus 需要 hwnd").End();
        if (!Native.IsWindow(hwnd)) return new Out(id, false).S("reason", "stale").S("detail", "窗口已经不在了").End();
        if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9); // SW_RESTORE
        bool raised = Native.SetWindowPos(hwnd, Native.HWND_TOP, 0, 0, 0, 0,
            Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE);
        bool ok = Native.SetForegroundWindow(hwnd);
        if (!ok)
        {
            // 前台锁：把本线程挂到当前前台线程的输入队列上再试一次
            IntPtr foreground = Native.GetForegroundWindow();
            uint pid;
            uint target = Native.GetWindowThreadProcessId(foreground, out pid);
            uint self = Native.GetCurrentThreadId();
            if (target != 0 && target != self)
            {
                Native.AttachThreadInput(self, target, true);
                ok = Native.SetForegroundWindow(hwnd);
                Native.AttachThreadInput(self, target, false);
            }
        }
        bool current = Native.GetForegroundWindow() == hwnd;
        bool flashed = false;
        if (!current)
        {
            Native.FLASHWINFO flash = new Native.FLASHWINFO();
            flash.Size = Marshal.SizeOf(typeof(Native.FLASHWINFO));
            flash.Hwnd = hwnd;
            flash.Flags = Native.FLASHW_TRAY | Native.FLASHW_TIMERNOFG;
            flash.Count = 3;
            flash.Timeout = 0;
            flashed = Native.FlashWindowEx(ref flash);
        }
        return new Out(id, true).B("foreground", current).B("set_ok", ok).B("raised", raised).B("flashed", flashed).End();
    }

    /// <summary>摆出等待态：牌子转橙，用户可以在屏幕上点「继续」或「收工」。</summary>
    private string BeginWait(string id, string line)
    {
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        string reason = Json.Str(line, "reason") ?? "";
        if (hwnd != IntPtr.Zero && !Native.IsWindow(hwnd))
            return new Out(id, false).S("reason", "stale").S("detail", "窗口已经不在了").End();
        if (_options.Hud) Hud.WaitForUser(hwnd, reason);
        return new Out(id, true).N("hwnd", hwndValue).S("reason", reason)
            .B("waiting", _options.Hud && Hud.Waiting()).End();
    }

    /// <summary>问一次用户有没有点按钮。点了就顺手把牌子换成结果。</summary>
    private string PollWait(string id)
    {
        string click = _options.Hud ? Hud.TakeClick() : null;
        if (click != null && _options.Hud) Hud.WaitDone(click);
        return new Out(id, true).S("click", click).B("waiting", _options.Hud && Hud.Waiting()).End();
    }

    private string TakeLease(string id, string line)
    {
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "lease 需要 hwnd").End();
        if (!Native.IsWindow(hwnd)) return new Out(id, false).S("reason", "stale").S("detail", "窗口已经不在了").End();
        int actions = Json.Int(line, "actions", _options.LeaseActions);
        int ttl = Json.Int(line, "ttlMs", _options.LeaseTtlMs);
        _lease.Take(hwnd, actions, ttl);
        if (_options.Hud) Hud.Enter(hwnd, _lease.TotalActions, ttl);
        return new Out(id, true)
            .N("hwnd", hwndValue)
            .N("pid", Native.WindowPid(hwnd))
            .N("actions", actions)
            .N("ttlMs", ttl)
            .S("lease", _lease.Id)
            .End();
    }

    private string Act(string id, string line)
    {
        string wanted = Json.Str(line, "lane");
        if (wanted == null) wanted = "auto";
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "act 需要 hwnd").End();
        string pending = PendingElevation(id, hwnd);
        if (pending != null) return pending;

        long now = Native.NowMs();
        if (_user.LastUserMs > _lease.StartedMs && _lease.StartedMs > 0)
        {
            _lease.Release();
            // 抢占就直接把「继续 / 收工」摆出来：模型调 wait 也只是接着轮询，用户可以先点。
            if (_options.Hud) Hud.WaitForUser(hwnd);
            return new Out(id, false).S("reason", "preempted").S("detail", "用户正在操作，桌面已交还")
                .N("hwnd", hwndValue).End();
        }
        string rejected = _lease.Check(hwnd, now);
        if (rejected != null)
        {
            if (_options.Hud) Hud.Leave(false, _lease.LastReason);
            return new Out(id, false).S("reason", rejected).S("detail", _lease.LastReason)
                .N("hwnd", hwndValue).End();
        }

        string action = Json.Str(line, "action");
        if (action == null) return new Out(id, false).S("reason", "blocked").S("detail", "act 需要 action").End();
        bool foreground = Native.GetForegroundWindow() == hwnd;
        bool allowForeground = Json.Bool(line, "allowForeground", false);
        _lease.Consume();
        if (_options.Hud) Hud.Progress(_lease.UsedActions, _lease.TotalActions);

        List<string> errors = new List<string>();
        string[] order = wanted == "auto" ? new string[] { "automation", "pen", "foreground" } : new string[] { wanted };
        for (int i = 0; i < order.Length; i++)
        {
            string lane = order[i];
            string laneError;
            bool ok;
            if (lane == "automation") ok = ActAutomation(id, line, hwnd, action, out laneError);
            else if (lane == "pen") ok = ActPen(line, hwnd, action, foreground, allowForeground, out laneError);
            else if (lane == "message") ok = ActMessage(line, hwnd, action, foreground, out laneError);
            else if (lane == "foreground") ok = ActForeground(line, hwnd, action, out laneError);
            else { laneError = "不认识的档 " + lane; ok = false; }
            if (ok)
            {
                return new Out(id, true)
                    .S("lane", lane)
                    .B("degraded", lane != "automation")
                    .S("detail", lane == "automation" ? null : "走 " + lane + " 档")
                    .End();
            }
            errors.Add(lane + ": " + laneError);
        }
        string reason = "blocked";
        if (wanted == "pen" && !foreground && !allowForeground) reason = "blocked";
        return new Out(id, false).S("reason", reason).S("detail", string.Join(" | ", errors.ToArray())).End();
    }

    private bool ActAutomation(string id, string line, IntPtr hwnd, string action, out string error)
    {
        AutomationLane lane = new AutomationLane(hwnd);
        if (action == "click" || action == "invoke" || action == "toggle" || action == "select" || action == "expand")
        {
            return lane.Trigger(id, line, out error);
        }
        if (action == "setValue" || action == "type")
        {
            return lane.SetValue(id, line, out error);
        }
        error = "A 档不支持 " + action;
        return false;
    }

    private bool ActPen(string line, IntPtr hwnd, string action, bool foreground, bool allowForeground, out string error)
    {
        error = null;
        if (!foreground && !allowForeground)
        {
            error = "合成指针会把目标窗口提到前台";
            return false;
        }
        if (action != "click" && action != "point")
        {
            error = "B 档只做点击";
            return false;
        }
        int x = Json.Int(line, "x", int.MinValue);
        int y = Json.Int(line, "y", int.MinValue);
        if (x == int.MinValue || y == int.MinValue)
        {
            error = "缺少 x / y";
            return false;
        }
        Native.POINT point = new Native.POINT();
        point.X = x;
        point.Y = y;
        if (!Native.PointOnWindow(hwnd, point))
        {
            error = "point_not_on_target";
            return false;
        }
        if (!_pen.Open())
        {
            error = "合成指针设备建不起来 err=" + _pen.LastError;
            return false;
        }
        _user.Suppress(300);
        string tapError;
        if (!_pen.Tap(x, y, Json.Int(line, "holdMs", 40), out tapError))
        {
            error = tapError;
            return false;
        }
        return true;
    }

    private bool ActMessage(string line, IntPtr hwnd, string action, bool foreground, out string error)
    {
        error = null;
        if (!foreground)
        {
            error = "消息档只对当前窗口有效";
            return false;
        }
        if (action == "type" || action == "setValue" || action == "text")
        {
            string text = Json.Str(line, "text");
            if (text == null || text.Length == 0) { error = "缺少 text"; return false; }
            for (int i = 0; i < text.Length; i++)
            {
                Native.PostMessage(hwnd, Native.WM_CHAR, new IntPtr(text[i]), IntPtr.Zero);
            }
            Native.Sleep(20);
            return true;
        }
        if (action == "key")
        {
            int vk = Json.Int(line, "vk", 0);
            if (vk == 0) { error = "缺少 vk"; return false; }
            Native.PostMessage(hwnd, Native.WM_KEYDOWN, new IntPtr(vk), IntPtr.Zero);
            Native.PostMessage(hwnd, Native.WM_KEYUP, new IntPtr(vk), IntPtr.Zero);
            return true;
        }
        if (action == "wheel" || action == "scroll")
        {
            int delta = Json.Int(line, "delta", 120);
            int x = Json.Int(line, "x", 0);
            int y = Json.Int(line, "y", 0);
            Native.POINT point = new Native.POINT();
            point.X = x;
            point.Y = y;
            Native.ScreenToClient(hwnd, ref point);
            long wparam = ((long)((delta & 0xFFFF) << 16) | (uint)(0 & 0xFFFF));
            Native.PostMessage(hwnd, Native.WM_MOUSEWHEEL, new IntPtr(wparam), new IntPtr((point.Y << 16) | (point.X & 0xFFFF)));
            return true;
        }
        error = "C 档不支持 " + action;
        return false;
    }

    private bool ActForeground(string line, IntPtr hwnd, string action, out string error)
    {
        error = null;
        int x = Json.Int(line, "x", int.MinValue);
        int y = Json.Int(line, "y", int.MinValue);
        if (action == "click" || action == "point")
        {
            if (x == int.MinValue || y == int.MinValue) { error = "缺少 x / y"; return false; }
            Native.POINT point = new Native.POINT();
            point.X = x;
            point.Y = y;
            if (!Native.PointOnWindow(hwnd, point)) { error = "point_not_on_target"; return false; }
            _user.Suppress(300);
            Native.SetCursorPos(x, y);
            Native.Sleep(20);
            Native.MouseEvent(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            Native.Sleep(Json.Int(line, "holdMs", 40));
            Native.MouseEvent(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
            return true;
        }
        if (action == "wheel" || action == "scroll")
        {
            int delta = Json.Int(line, "delta", 120);
            _user.Suppress(300);
            Native.MouseEvent(Native.MOUSEEVENTF_WHEEL, 0, 0, delta);
            return true;
        }
        if (action == "type" || action == "text")
        {
            string text = Json.Str(line, "text");
            if (text == null || text.Length == 0) { error = "缺少 text"; return false; }
            Native.SendUnicodeText(text);
            return true;
        }
        if (action == "key")
        {
            int vk = Json.Int(line, "vk", 0);
            if (vk == 0) { error = "缺少 vk"; return false; }
            Native.SendKey(vk, false);
            Native.Sleep(10);
            Native.SendKey(vk, true);
            return true;
        }
        error = "D 档不支持 " + action;
        return false;
    }

    private string Hooks(string id)
    {
        return new Out(id, true)
            .B("installed", _user.Installed)
            .N("realKeys", _user.RealKeys)
            .N("realMouse", _user.RealMouse)
            .N("injected", _user.Injected)
            .N("lastUserMs", _user.LastUserMs)
            .End();
    }

    private string Debug(string id, string line)
    {
        string what = Json.Str(line, "what");
        if (what == "preempt") { _user.PretendUser(); return new Out(id, true).S("detail", "已把最后用户操作时间更新为现在").End(); }
        if (what == "reset") { _user.Reset(); return new Out(id, true).S("detail", "计数清零").End(); }
        if (what == "lease") { _lease.Release(); return new Out(id, true).End(); }
        return new Out(id, false).S("reason", "blocked").S("detail", "不认识的 debug " + what).End();
    }
}

/// <summary>租约：一次观测换一段可动作的时间窗，动作数与寿命都有上限。</summary>
internal sealed class Lease
{
    private readonly int _defaultActions;
    private readonly int _defaultTtlMs;
    private IntPtr _hwnd;
    private int _actionsLeft;
    private long _deadlineMs;
    private int _pid;
    private int _totalActions;
    private int _counter;

    public Lease(int actions, int ttlMs)
    {
        _defaultActions = actions;
        _defaultTtlMs = ttlMs;
    }

    public long StartedMs { get; private set; }
    public int TotalActions { get { return _totalActions; } }
    public int UsedActions { get { return _totalActions - _actionsLeft; } }

    /// <summary>租约还在寿命内：过期的那份不该拦住空闲退出。</summary>
    public bool Active { get { return _hwnd != IntPtr.Zero && Native.NowMs() < _deadlineMs; } }
    public string LastReason { get; private set; }
    public string Id { get; private set; }

    public void Take(IntPtr hwnd, int actions, int ttlMs)
    {
        _hwnd = hwnd;
        _pid = Native.WindowPid(hwnd);
        _actionsLeft = actions <= 0 ? _defaultActions : actions;
        _totalActions = _actionsLeft;
        long ttl = ttlMs <= 0 ? _defaultTtlMs : ttlMs;
        StartedMs = Native.NowMs();
        _deadlineMs = StartedMs + ttl;
        _counter++;
        Id = "lease-" + _counter;
        LastReason = null;
    }

    public void Release()
    {
        _hwnd = IntPtr.Zero;
        StartedMs = 0;
    }

    public void Consume()
    {
        if (_actionsLeft > 0) _actionsLeft--;
    }

    /// <summary>返回 null 表示放行，否则是原因码。</summary>
    public string Check(IntPtr hwnd, long now)
    {
        LastReason = null;
        if (_hwnd == IntPtr.Zero || StartedMs == 0)
        {
            LastReason = "还没有租约，先抓画面或枚举窗口（lease）";
            return "blocked";
        }
        if (hwnd != _hwnd)
        {
            LastReason = "动作的 hwnd 与租约不符";
            return "blocked";
        }
        if (!Native.IsWindow(_hwnd))
        {
            LastReason = "窗口已经不在了";
            return "stale";
        }
        if (Native.WindowPid(_hwnd) != _pid)
        {
            LastReason = "窗口换了进程";
            return "stale";
        }
        if (now > _deadlineMs)
        {
            LastReason = "租约过期";
            return "stale";
        }
        if (_actionsLeft <= 0)
        {
            LastReason = "租约内的动作次数用完了";
            return "stale";
        }
        return null;
    }
}

/// <summary>低级钩子：区分真实键鼠与注入事件，真实输入一到就把桌面交还给用户。</summary>
internal sealed class UserWatch
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int LLKHF_INJECTED = 0x10;
    private const int LLMHF_INJECTED = 0x00000001;
    private const int LLMHF_LOWER_IL_INJECTED = 0x00000002;

    private readonly Log _log;
    private Native.HookProc _keyboard;
    private Native.HookProc _mouse;
    private IntPtr _keyboardHook;
    private IntPtr _mouseHook;
    private Thread _thread;

    public UserWatch(Log log)
    {
        _log = log;
    }

    public bool Installed { get { return _keyboardHook != IntPtr.Zero && _mouseHook != IntPtr.Zero; } }
    public long RealKeys;
    public long RealMouse;
    public long Injected;
    public long LastUserMs;

    // 合成输入自己也会经过低级钩子；SetCursorPos 不一定带 injected 标记，
    // 动作前后留一小段静默窗，避免把 agent 自己的指针移动算成用户在操作。
    private long _suppressUntilMs;

    public void Start()
    {
        _thread = new Thread(Pump);
        _thread.IsBackground = true;
        _thread.Name = "hooks";
        _thread.Start();
        for (int i = 0; i < 40 && !Installed; i++) Native.Sleep(25);
        _log.Line("hooks installed=" + (Installed ? 1 : 0));
    }

    private void Pump()
    {
        try
        {
            _keyboard = OnKeyboard;
            _mouse = OnMouse;
            IntPtr module = Native.GetModuleHandle(null);
            _keyboardHook = Native.SetWindowsHookEx(WH_KEYBOARD_LL, _keyboard, module, 0);
            _mouseHook = Native.SetWindowsHookEx(WH_MOUSE_LL, _mouse, module, 0);
            _log.Line("hook thread hooks=" + (Installed ? 1 : 0));
            Native.MSG msg;
            while (Native.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                Native.TranslateMessage(ref msg);
                Native.DispatchMessage(ref msg);
            }
            _log.Line("hook thread loop exit");
        }
        catch (Exception ex)
        {
            _log.Line("hook thread 抛异常 " + ex.GetType().FullName + ": " + ex.Message);
        }
    }

    private IntPtr OnKeyboard(int code, IntPtr wparam, IntPtr lparam)
    {
        if (code >= 0)
        {
            Native.KBDLLHOOKSTRUCT info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lparam, typeof(Native.KBDLLHOOKSTRUCT));
            if ((info.flags & LLKHF_INJECTED) != 0) { Interlocked.Increment(ref Injected); }
            else { Interlocked.Increment(ref RealKeys); Interlocked.Exchange(ref LastUserMs, Native.NowMs()); }
        }
        return Native.CallNextHookEx(_keyboardHook, code, wparam, lparam);
    }

    private IntPtr OnMouse(int code, IntPtr wparam, IntPtr lparam)
    {
        if (code >= 0)
        {
            Native.MSLLHOOKSTRUCT info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lparam, typeof(Native.MSLLHOOKSTRUCT));
            bool injected = (info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0;
            bool syntheticWindow = Native.NowMs() < Interlocked.Read(ref _suppressUntilMs);
            if (injected || syntheticWindow) { Interlocked.Increment(ref Injected); }
            else { Interlocked.Increment(ref RealMouse); Interlocked.Exchange(ref LastUserMs, Native.NowMs()); }
        }
        return Native.CallNextHookEx(_mouseHook, code, wparam, lparam);
    }

    /// <summary>在 agent 自己投递指针输入的窗口里，把钩子读到的移动视作注入。</summary>
    public void Suppress(int milliseconds)
    {
        long until = Native.NowMs() + Math.Max(milliseconds, 0);
        Interlocked.Exchange(ref _suppressUntilMs, until);
    }

    /// <summary>注入事件永远带 injected 标记，测试里没法伪造真实人手，所以留一个直接置位的口子。</summary>
    public void PretendUser()
    {
        Interlocked.Exchange(ref LastUserMs, Native.NowMs());
    }

    public void Reset()
    {
        Interlocked.Exchange(ref RealKeys, 0);
        Interlocked.Exchange(ref RealMouse, 0);
        Interlocked.Exchange(ref Injected, 0);
        Interlocked.Exchange(ref LastUserMs, 0);
    }
}