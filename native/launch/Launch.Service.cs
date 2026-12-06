// 服务生命周期与请求分发：SCM 回调、管道、状态与安全桌面命令。
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;


internal static partial class Launch
{
    // ---------- 状态 ----------
    private static int Status()
    {
        StringBuilder sb = new StringBuilder();
        var result = new List<string>();
        bool ok = true;

        string q;
        bool installed = Sc("query " + ServiceName, out q) != 1060;
        string state = "ABSENT";
        if (installed)
        {
            int at = q.IndexOf("STATE", StringComparison.Ordinal);
            if (at >= 0) state = q.Substring(at, Math.Min(80, q.Length - at)).Trim();
        }
        result.Add("version=" + Version);
        result.Add("installed=" + (installed ? "true" : "false"));
        result.Add("service_state=" + state);
        result.Add("exe=" + ExePath + (File.Exists(ExePath) ? " (present)" : " (missing)"));
        result.Add("config=" + (File.Exists(ConfigPath) ? File.ReadAllText(ConfigPath).Trim() : "absent"));
        result.Add("dumps=" + DescribeDumps());

        string ping = "(unreachable)";
        try { ping = CallPipe("{\"op\":\"ping\"}", 2000); } catch (Exception ex) { ping = "error: " + ex.Message; ok = false; }
        result.Add("pipe=" + ping);

        foreach (string line in result) Console.WriteLine(line);
        Console.WriteLine("status: " + (installed && ok ? "USABLE" : "NOT USABLE"));
        return installed && ok ? 0 : 1;
    }

    // ---------- 服务 ----------
    private static IntPtr _statusHandle = IntPtr.Zero;
    private static ServiceControlHandler _controlHandler;
    private static int _serviceState = 1; // SERVICE_STOPPED
    private static ManualResetEvent _stopEvent = new ManualResetEvent(false);

    // 安全桌面桥：arm 之后由后台线程盯着候选会话里的 consent.exe。
    // UAC 提示出现在发起提权的那个会话，虚拟桌面里的程序在子会话，
    // 所以候选会话既包括 console，也包括插件报上来的子会话。
    private static readonly object _secureLock = new object();
    private static bool _secureMonitorStarted;
    // 每个插件实例带自己的 token 和目录，按会话记录归属：一个实例装载或退出只动自己的会话，
    // 不会把别的实例正在用的 helper 停掉。多个 DSH 会话同时开着时这是常态。
    private static readonly Dictionary<uint, string> _secureSessions = new Dictionary<uint, string>();
    private static readonly Dictionary<string, string> _secureDirs = new Dictionary<string, string>();
    // 会话号 → helper 进程号：每个会话各有一个，帧与输入落在该会话自己的子目录
    private static readonly Dictionary<uint, int> _securePids = new Dictionary<uint, int>();
    // consent 消失后各会话的计时起点，连续两个提示之间不重启 helper
    private static readonly Dictionary<uint, DateTime> _secureGoneAt = new Dictionary<uint, DateTime>();
    private static long _secureSeq;

    private static int RunService()
    {
        // 只记一行，不改退出路径：进程照原样终止，WER 仍会按 LocalDumps 生成转储
        AppDomain.CurrentDomain.UnhandledException += (sender, e) =>
        {
            try
            {
                Exception fatal = e.ExceptionObject as Exception;
                Log("unhandled: " + (fatal == null ? "(non-exception)" : fatal.ToString()));
            }
            catch { }
        };

        ServiceTableEntry[] table =
        {
            new ServiceTableEntry { serviceName = ServiceName, serviceProc = ServiceMain },
            new ServiceTableEntry { serviceName = null, serviceProc = null }
        };
        if (!StartServiceCtrlDispatcherW(table))
        {
            // 不是由 SCM 拉起（例如手跑）：直接跑前台，方便调试
            Console.WriteLine("not started by SCM; running in foreground (ctrl-c to stop)");
            ServiceBody();
            return 0;
        }
        return 0;
    }

    private static void ServiceMain(int argc, IntPtr argv)
    {
        // 回调必须用静态字段留住：只传方法组时 delegate 在注册返回后可能被 GC 回收，
        // 之后 SCM 的 STOP 就再也送不进来
        if (_controlHandler == null) _controlHandler = ServiceControl;
        _statusHandle = RegisterServiceCtrlHandlerExW(ServiceName, _controlHandler, IntPtr.Zero);
        if (_statusHandle == IntPtr.Zero) return;

        SetState(2 /*START_PENDING*/, 5000);
        try
        {
            EnablePrivileges();
            ReadyInput();
            StartSecureMonitor();
            SetState(4 /*RUNNING*/, 0);
            ServiceBody();
        }
        catch (Exception ex)
        {
            Log("service fatal: " + ex);
        }
        SetState(1 /*STOPPED*/, 0);
    }

    private static int ServiceControl(int control, int eventType, IntPtr eventData, IntPtr context)
    {
        if (control == 1 /*STOP*/ || control == 5 /*SHUTDOWN*/)
        {
            SetState(3 /*STOP_PENDING*/, 5000);
            _stopEvent.Set();
        }
        return 0;
    }

    private static void SetState(int state, int waitHint)
    {
        if (_statusHandle == IntPtr.Zero) return;
        _serviceState = state;
        ServiceStatus st = new ServiceStatus();
        st.dwServiceType = 0x10 /*WIN32_OWN_PROCESS*/;
        st.dwCurrentState = state;
        st.dwControlsAccepted = state == 4 ? 1 /*ACCEPT_STOP*/ : 0;
        st.dwWin32ExitCode = 0;
        st.dwServiceSpecificExitCode = 0;
        st.dwCheckPoint = 0;
        st.dwWaitHint = waitHint;
        SetServiceStatus(_statusHandle, ref st);
    }

    // 管道服务主体：一条连接一个请求，处理完断开，继续等下一个
    private static void ServiceBody()
    {
        WriteReadySignal();
        while (!_stopEvent.WaitOne(0))
        {
            IntPtr pipe = CreateServerPipe();
            if (pipe == InvalidHandle) { Log("pipe: create failed: " + LastError()); break; }

            // ConnectNamedPipe 会一直阻塞到有客户端连上来；空闲时若直接等它，SCM 的 STOP
            // 就永远收不到响应（服务卡在 STOP_PENDING，卸载/升级都被拖住）。所以把等待
            // 扔到工作线程，主线程按 200ms 粒度看停止信号，需要时用 CancelSynchronousIo
            // 把那个阻塞调用打断。
            bool connected = false;
            int connectError = 0;
            Thread waiter = new Thread(delegate()
            {
                connected = ConnectNamedPipe(pipe, IntPtr.Zero);
                connectError = Marshal.GetLastWin32Error();
            });
            waiter.IsBackground = true;
            waiter.Start();
            bool aborted = false;
            while (!waiter.Join(200))
            {
                if (!_stopEvent.WaitOne(0)) continue;
                Log("loop: stop seen, aborting accept");
                aborted = true;
                // 把阻塞中的 accept 放掉：自己连一下这条管道，ConnectNamedPipe 立刻返回。
                // 不能直接 CloseHandle。句柄上有未完成的 I/O 时会挂住；CancelSynchronousIo
                // 对这个同步 accept 也不生效（实测 join 仍超时）。
                TryQuiet(delegate()
                {
                    IntPtr self = CreateFileW(@"\\.\pipe\" + PipeName, 0xC0000000 /*GENERIC_READ|WRITE*/,
                        0, IntPtr.Zero, 3 /*OPEN_EXISTING*/, 0, IntPtr.Zero);
                    if (self != InvalidHandle) CloseHandle(self);
                });
                Log("loop: accept joined=" + waiter.Join(3000));
                break;
            }
            if (aborted) { CloseHandle(pipe); break; }

            if (!connected && connectError != 535 /*ERROR_PIPE_CONNECTED*/)
            {
                if (!_stopEvent.WaitOne(0)) Log("pipe: connect failed: " + connectError);
                CloseHandle(pipe);
                continue;
            }
            if (_stopEvent.WaitOne(0)) { CloseHandle(pipe); break; }

            // 记录对端身份：Handle 里再比对一次，DACL/SACL 之外的第二道闸
            NoteClient(pipe);
            try
            {
                string line = ReadLine(pipe, 65536);
                string reply = line == null ? "{\"ok\":false,\"error\":\"empty_request\"}" : Handle(line);
                WriteLine(pipe, reply);
                FlushFileBuffers(pipe);
            }
            catch (Exception ex)
            {
                TryQuiet(() => WriteLine(pipe, "{\"ok\":false,\"error\":" + JsonStr(ex.Message) + "}"));
                Log("pipe: handler error: " + ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                DisconnectNamedPipe(pipe);
                CloseHandle(pipe);
            }
        }
        Log("service stopping");
    }

    private static void ReadyInput()
    {
        // 让 SCM 之外的调用者能从日志看出服务起来了
        Log("service start version=" + Version + " user=" + CurrentUserSid());
    }

    private static void WriteReadySignal()
    {
        TryQuiet(() => Directory.CreateDirectory(Path.GetDirectoryName(LogPath)));
    }

    private static IntPtr CreateServerPipe()
    {
        // DACL：SYSTEM + Administrators + 安装用户；SACL：Medium 标签 + 禁读/禁写上抬
        string sid = ConfigUserSid();
        string sddl = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;" + sid + ")S:(ML;;NRNW;;;ME)";
        IntPtr sd = IntPtr.Zero;
        SecurityAttributes sa = new SecurityAttributes();
        sa.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
        sa.bInheritHandle = false;
        sa.lpSecurityDescriptor = IntPtr.Zero;
        if (ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero))
        {
            sa.lpSecurityDescriptor = sd;
        }
        else
        {
            Log("pipe: SDDL rejected (" + LastError() + "), falling back to default DACL");
        }
        try
        {
            // 注意：PIPE_REJECT_REMOTE_CLIENTS(0x8) 在本机（26300）实测被拒（ERROR_INVALID_PARAMETER 87），
            // 故不加该标志；远程面由三件事兜住：Windows 默认不共享命名管道、DACL 只放本机用户/SYSTEM/BA、
            // 连上之后还要比对客户端用户 SID。
            uint openMode = 0x00000003 /*PIPE_ACCESS_DUPLEX*/;
            return CreateNamedPipeW(@"\\.\pipe\" + PipeName, openMode, 0 /*byte*/, 4 /*instances*/,
                65536, 65536, 0, ref sa);
        }
        finally
        {
            if (sd != IntPtr.Zero) LocalFree(sd);
        }
    }

    private static string ConfigUserSid()
    {
        try
        {
            if (File.Exists(ConfigPath))
            {
                string text = File.ReadAllText(ConfigPath);
                string sid = JsonField(text, "userSid");
                if (!string.IsNullOrEmpty(sid)) return sid;
            }
        }
        catch { }
        string own = CurrentUserSid();
        Log("pipe: config missing, using own sid " + own);
        return own;
    }

    private static string CurrentUserSid()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*QUERY*/, out token)) return "S-1-5-18";
        try
        {
            return TokenUserSid(token) ?? "S-1-5-18";
        }
        finally { CloseHandle(token); }
    }

    // ---------- 请求处理 ----------
    private static string Handle(string json)
    {
        string op = JsonField(json, "op");
        if (op == "ping")
            return "{\"ok\":true,\"version\":\"" + Version + "\",\"pid\":" +
                   Process.GetCurrentProcess().Id + ",\"session\":" + CurrentSessionId() +
                   ",\"clientSession\":" + _lastClientSession +
                   ",\"caps\":[\"spawn\",\"activate\",\"spawn-token\",\"secure-desktop\"]}";

        if (op == "spawn-token")
            return HandleSpawnToken(json);
        if (op == "secure-arm") return HandleSecureArm(json);
        if (op == "secure-status") return HandleSecureStatus(json);
        if (op == "secure-input") return HandleSecureInput(json);
        if (op == "secure-stop") return HandleSecureStop(json);

        string aumid = JsonField(json, "aumid");
        if (!string.IsNullOrEmpty(aumid))
            return HandleActivate(json, aumid);

        string exe = JsonField(json, "exe");
        string argText = JsonField(json, "args") ?? string.Empty;
        string il = (JsonField(json, "il") ?? "medium").ToLowerInvariant();
        string sessionText = JsonField(json, "session");

        if (string.IsNullOrEmpty(exe))
            return "{\"ok\":false,\"error\":\"exe_required\"}";
        if (il != "medium" && il != "low")
            return "{\"ok\":false,\"error\":\"il_not_allowed\",\"detail\":\"only low|medium\"}";

        int session = -1;
        if (!string.IsNullOrEmpty(sessionText) && !int.TryParse(sessionText, out session))
            return "{\"ok\":false,\"error\":\"session_invalid\"}";

        // 也可以只给 pid（通常传会话里 helper 的 pid），由服务反查会话号。
        // 这样插件侧不必记录 Windows 会话号。
        string pidText = JsonField(json, "pid");
        int sourcePid = 0;
        if (!string.IsNullOrEmpty(pidText))
        {
            if (!int.TryParse(pidText, out sourcePid) || sourcePid <= 0)
                return "{\"ok\":false,\"error\":\"pid_invalid\"}";
            if (session < 0)
            {
                uint probeSession;
                if (!ProcessIdToSessionId((uint)sourcePid, out probeSession))
                    return "{\"ok\":false,\"error\":\"pid_not_found\",\"win32\":" + Marshal.GetLastWin32Error() + "}";
                session = (int)probeSession;
            }
        }

        // 授权：请求必须来自安装用户（DACL/SACL 已挡 Low，这里再挡一次身份）
        string clientSid = ClientUserSid();
        string allowed = ConfigUserSid();
        if (clientSid == null)
            return "{\"ok\":false,\"error\":\"client_unknown\"}";
        if (!string.Equals(clientSid, allowed, StringComparison.OrdinalIgnoreCase))
        {
            Log("deny: client sid " + clientSid + " != " + allowed + " exe=" + exe);
            return "{\"ok\":false,\"error\":\"client_not_allowed\",\"detail\":\"sid mismatch\"}";
        }

        Log("spawn: session=" + session + " il=" + il + " exe=" + exe + " args=" + argText);
        int pid;
        string mode;
        string error = SpawnInSession(session, sourcePid, exe, argText, il, out pid, out mode);
        if (error != null)
        {
            Log("spawn failed: " + error);
            return "{\"ok\":false,\"error\":" + JsonStr(error) + "}";
        }
        int realSession = SessionOfPid(pid);
        if (realSession < 0) realSession = session;
        Log("spawned pid=" + pid + " session=" + realSession + " via " + mode);
        return "{\"ok\":true,\"pid\":" + pid + ",\"session\":" + realSession +
               ",\"mode\":\"" + mode + "\",\"il\":\"" + il + "\"}";
    }

    // ---------- 安全桌面桥 ----------
    private static string HandleSecureArm(string json)
    {
        string clientSid = ClientUserSid();
        if (!string.Equals(clientSid, ConfigUserSid(), StringComparison.OrdinalIgnoreCase))
            return "{\"ok\":false,\"error\":\"client_not_allowed\"}";
        string dir = JsonField(json, "dir");
        string token = JsonField(json, "token");
        if (string.IsNullOrEmpty(dir)) return "{\"ok\":false,\"error\":\"dir_required\"}";
        if (string.IsNullOrEmpty(token)) return "{\"ok\":false,\"error\":\"token_required\"}";
        if (!File.Exists(Path.Combine(BinDir, "pcwork-helper.exe")))
            return "{\"ok\":false,\"error\":\"helper_missing\"}";
        try
        {
            Directory.CreateDirectory(dir);
            AllowClientRead(dir);
        }
        catch (Exception ex)
        {
            Log("secure arm dir failed: " + ex.Message);
            return "{\"ok\":false,\"error\":\"dir_failed\",\"detail\":" + JsonStr(ex.Message) + "}";
        }
        HashSet<uint> next = new HashSet<uint>();
        // 只监视插件报告的子会话；控制台会话的 UAC 由用户本人处理。
        foreach (string part in (JsonField(json, "sessions") ?? "").Split(','))
        {
            uint id;
            if (uint.TryParse(part.Trim(), out id) && id != 0) next.Add(id);
        }
        List<uint> stale = new List<uint>();
        lock (_secureLock)
        {
            _secureDirs[token] = dir;
            // 只清掉本实例上一轮报过、这一轮没报的会话；别的实例的会话原样留着
            foreach (KeyValuePair<uint, string> pair in new List<KeyValuePair<uint, string>>(_secureSessions))
                if (pair.Value == token && !next.Contains(pair.Key)) stale.Add(pair.Key);
            foreach (uint session in next) _secureSessions[session] = token;
            foreach (uint session in stale)
            {
                _secureSessions.Remove(session);
                _secureGoneAt.Remove(session);
            }
        }
        foreach (uint session in stale) StopSecureHelper(session);
        StartSecureMonitor();
        Log("secure armed dir=" + dir);
        return HandleSecureStatus(json);
    }

    private static string HandleSecureStatus(string json)
    {
        lock (_secureLock)
        {
            string token = JsonField(json, "token");
            StringBuilder helpers = new StringBuilder();
            foreach (KeyValuePair<uint, int> pair in _securePids)
            {
                if (!ProcessAlive(pair.Value)) continue;
                if (helpers.Length > 0) helpers.Append(',');
                helpers.Append("{\"session\":").Append(pair.Key).Append(",\"pid\":").Append(pair.Value).Append('}');
            }
            // token 只存在启动器内存里，状态查询只回能力、helper 列表和调用方自己的目录
            return "{\"ok\":true,\"armed\":" + BoolJson(_secureSessions.Count > 0) + ",\"active\":" + BoolJson(helpers.Length > 0) +
                   ",\"helpers\":[" + helpers + "],\"dir\":" + JsonStr(SecureDirOf(token)) + "}";
        }
    }

    private static string SecureDirOf(string token)
    {
        string dir;
        return token != null && _secureDirs.TryGetValue(token, out dir) ? dir : "";
    }

    private static string HandleSecureInput(string json)
    {
        lock (_secureLock)
        {
            uint session;
            if (!uint.TryParse(JsonField(json, "session") ?? "", out session))
                return "{\"ok\":false,\"error\":\"session_required\"}";
            string token = JsonField(json, "token");
            string owner;
            if (!_secureSessions.TryGetValue(session, out owner) || !string.Equals(token, owner, StringComparison.Ordinal))
                return "{\"ok\":false,\"error\":\"bad_token\"}";
            int pid;
            if (!_securePids.TryGetValue(session, out pid) || !ProcessAlive(pid))
                return "{\"ok\":false,\"error\":\"secure_not_active\"}";
            string dir = Path.Combine(SecureDirOf(owner), "s" + session);
            long id = ++_secureSeq;
            // 直接把原始请求扩展 token 后落盘：helper 的 Handle 认 cmd/x/y/text/vk 等字段。
            string body = json.TrimEnd();
            if (body.EndsWith("}")) body = body.Substring(0, body.Length - 1);
            body += ",\"id\":" + id + ",\"token\":" + JsonStr(owner) + "}";
            try
            {
                Directory.CreateDirectory(dir);
                string path = Path.Combine(dir, "input-" + id.ToString("D8") + ".json");
                string tmp = path + ".tmp";
                File.WriteAllText(tmp, body, new UTF8Encoding(false));
                if (File.Exists(path)) File.Delete(path);
                File.Move(tmp, path);
                return "{\"ok\":true,\"id\":" + id + ",\"session\":" + session + "}";
            }
            catch (Exception ex)
            {
                return "{\"ok\":false,\"error\":\"secure_input_failed\",\"detail\":" + JsonStr(ex.Message) + "}";
            }
        }
    }

    // 只停本实例装的那些会话：另一个 DSH 会话的 UAC 覆盖层不受影响
    private static string HandleSecureStop(string json)
    {
        string token = JsonField(json, "token");
        List<uint> mine = new List<uint>();
        lock (_secureLock)
        {
            if (token != null)
                foreach (KeyValuePair<uint, string> pair in _secureSessions)
                    if (pair.Value == token) mine.Add(pair.Key);
            foreach (uint session in mine)
            {
                _secureSessions.Remove(session);
                _secureGoneAt.Remove(session);
            }
            if (token != null) _secureDirs.Remove(token);
        }
        foreach (uint session in mine) StopSecureHelper(session);
        Log("secure disarmed sessions=" + mine.Count);
        return "{\"ok\":true,\"active\":false}";
    }

    private static void StartSecureMonitor()
    {
        lock (_secureLock)
        {
            if (_secureMonitorStarted) return;
            _secureMonitorStarted = true;
        }
        Thread monitor = new Thread(delegate ()
        {
            while (!_stopEvent.WaitOne(0))
            {
                try { SecureMonitorTick(); }
                catch (Exception ex) { Log("secure monitor: " + ex.Message); }
                Thread.Sleep(250);
            }
            StopSecureHelpers();
        });
        monitor.IsBackground = true;
        monitor.Name = "secure-desktop-monitor";
        monitor.Start();
    }
}
