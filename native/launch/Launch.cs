// pcwork-launch.exe：PCWork 的启动器服务（SYSTEM）+ 安装器。
//
// 独立桌面里的登录 token 是 Low，packaged/MSIX 应用起不来；提到 Medium 需要
// SeTcbPrivilege / SeAssignPrimaryTokenPrivilege，只有特权完整的 SYSTEM 才有，
// 计划任务的 SYSTEM token 实测缺这两条。所以一次提权安装（--install），之后所有
// 启动请求走命名管道，零提权。推导见 `.trellis/spec/child-session.md`。
//   pcwork-launch.exe --install     安装（需管理员）：复制自身到 %ProgramData%、sc create/start、自检
//   pcwork-launch.exe --repair      幂等重装：缺什么补什么
//   pcwork-launch.exe --status      只读自检（服务状态 / 管道连通 / 版本）
//   pcwork-launch.exe --uninstall   卸载：停服务、删服务、杀残留、删数据目录，然后逐项验证
//   pcwork-launch.exe --service     由 SCM 调用，不要手跑
//   pcwork-launch.exe --decrypt-credential <blob> [--dpapi-entropy <e>]
//                                   以当前用户身份解 DPAPI 凭据，输出 base64（插件本地调用）
//
// 管道协议（一行一个 JSON 请求，一行一个 JSON 应答）：
//   → {"op":"ping"}
//   ← {"ok":true,"version":"1.1.0","pid":123,"session":0,"caps":["spawn","activate","spawn-token"]}
//   → {"session":33,"exe":"C:\\Windows\\System32\\calc.exe","args":"","il":"medium"}
//   ← {"ok":true,"pid":456,"session":33,"mode":"CreateProcessAsUser","il":"medium"}
//   → {"op":"spawn-token","session":1,"exe":"...sidecar.exe","args":"--log ...","dpapi":{"path":"...","entropy":"PCWork.v1"}}
//   ← {"ok":true,"pid":456,"session":1,"mode":"LogonUser+CreateProcessAsUser","il":"High(0x3000)","user":"PC\\me"}
//   ← {"ok":false,"error":"...","code":1314}
//
// spawn-token 与 spawn 的区别：spawn 借会话里现成进程的 token（受 UAC 过滤，Medium），
// spawn-token 用密码做一次 LogonUser 拿完整令牌（管理员账户即 High），再投递到目标会话。
// 子会话（child session）的 RDP 控件只有在完整令牌下才肯走子会话传输通道，
// 这是「一次安装、之后零提权」能成立的关键一步：密码由调用方提供（DPAPI blob 也行，
// 服务自己冒充用户解开），不需要任何一次 UAC。
//
// 安全边界（缺一条就是提权后门）：
//   * PIPE_REJECT_REMOTE_CLIENTS：只接受本机连接
//   * DACL 只给 SYSTEM / Administrators / 安装时那个用户 SID
//   * SACL 打 Medium 完整性标签 + NRNW：独立桌面里的 Low 进程连不上
//   * 连上之后再比对客户端进程的用户 SID，不匹配直接拒绝
//   * il 只接受 low / medium，high 与 system 一律拒绝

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
    private const string ServiceName = "pcwork-launch";
    private const string DisplayName = "PCWork Launcher";
    private const string Version = "1.2.1";
    private const string PipeName = "pcwork-launch";

    private static readonly string DataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "PCWork");
    private static readonly string BinDir = Path.Combine(DataDir, "bin");
    private static readonly string ExePath = Path.Combine(BinDir, "pcwork-launch.exe");
    private static readonly string ConfigPath = Path.Combine(DataDir, "launch.json");
    private static readonly string LogPath = Path.Combine(DataDir, "logs", "launch.log");
    private static readonly object LogLock = new object();
    private const long LogMaxBytes = 4L * 1024 * 1024;
    private static readonly string DumpDir = Path.Combine(DataDir, "dumps");
    private const string LocalDumpsKey = @"SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps\pcwork-launch.exe";
    private static readonly string ResultPath = Path.Combine(DataDir, "install-result.json");

    // ---------- 入口 ----------
    private static int Main(string[] args)
    {
        if (Array.IndexOf(args, "--service") >= 0) return RunService();
        if (Array.IndexOf(args, "--install") >= 0) return Install(Array.IndexOf(args, "--frame-rate-boost") >= 0);
        if (Array.IndexOf(args, "--repair") >= 0) return Install(Array.IndexOf(args, "--frame-rate-boost") >= 0);
        if (Array.IndexOf(args, "--uninstall") >= 0) return Uninstall();
        if (Array.IndexOf(args, "--status") >= 0) return Status();
        if (Array.IndexOf(args, "--activate") >= 0) return ActivateMode(args);
        if (Array.IndexOf(args, "--decrypt-credential") >= 0) return DecryptCredentialMode(args);
        Console.WriteLine("pcwork-launch " + Version);
        Console.WriteLine("  --install    安装（需要管理员）");
        Console.WriteLine("  --repair     幂等重装");
        Console.WriteLine("  --status     只读自检");
        Console.WriteLine("  --uninstall  卸载并逐项验证");
        Console.WriteLine("  --activate <AUMID> [--report <path>]  激活打包应用（需在目标会话里以 Medium 运行）");
        return 2;
    }

    // 以当前用户身份解 DPAPI 凭据，供插件在本地调用。
    // 为什么需要这条：SYSTEM 服务里 ImpersonateLoggedOnUser 之后 CryptUnprotectData 会去
    // 系统 profile 下找 master key（实测 error=2），拿不到用户自己的 Protect 目录；
    // 在用户自己的进程里解就没有这个问题。输出 base64，避免控制台编码把密码弄坏。
    private static int DecryptCredentialMode(string[] args)
    {
        string path = ValueOf(args, "--decrypt-credential");
        if (string.IsNullOrEmpty(path))
        {
            Console.Error.WriteLine("missing --decrypt-credential <path>");
            return 2;
        }
        string entropy = ValueOf(args, "--dpapi-entropy");
        if (string.IsNullOrEmpty(entropy)) entropy = "PCWork.v1";
        try
        {
            byte[] blob = File.ReadAllBytes(path);
            byte[] plain = System.Security.Cryptography.ProtectedData.Unprotect(blob,
                Encoding.UTF8.GetBytes(entropy), System.Security.Cryptography.DataProtectionScope.CurrentUser);
            Console.Out.WriteLine(Convert.ToBase64String(plain));
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("decrypt failed: " + ex.Message);
            return 5;
        }
    }

    private static string ValueOf(string[] args, string name)
    {
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == name) return args[i + 1];
        return null;
    }




    // 打包应用激活：由会话内的 Medium 子进程执行（SYSTEM 自己调 IAAM 会被拒）
    private static string HandleActivate(string json, string aumid)
    {
        int session = -1;
        string sessionText = JsonField(json, "session");
        if (!string.IsNullOrEmpty(sessionText) && !int.TryParse(sessionText, out session))
            return "{\"ok\":false,\"error\":\"session_invalid\"}";
        int sourcePid = 0;
        string pidText = JsonField(json, "pid");
        if (!string.IsNullOrEmpty(pidText) && int.TryParse(pidText, out sourcePid) && sourcePid > 0 && session < 0)
        {
            uint probeSession;
            if (!ProcessIdToSessionId((uint)sourcePid, out probeSession))
                return "{\"ok\":false,\"error\":\"pid_not_found\"}";
            session = (int)probeSession;
        }
        if (session < 0) return "{\"ok\":false,\"error\":\"session_required\"}";

        string clientSid = ClientUserSid();
        if (!string.Equals(clientSid, ConfigUserSid(), StringComparison.OrdinalIgnoreCase))
            return "{\"ok\":false,\"error\":\"client_not_allowed\"}";

        string report = JsonField(json, "report");
        string args = "--activate " + QuoteArg(aumid);
        if (!string.IsNullOrEmpty(report)) args += " --report " + QuoteArg(report);

        Log("activate: session=" + session + " aumid=" + aumid + " report=" + (report ?? "-"));
        int pid;
        string mode;
        string error = SpawnInSession(session, sourcePid, ExePath, args, "medium", out pid, out mode);
        if (error != null)
        {
            Log("activate spawn failed: " + error);
            return "{\"ok\":false,\"error\":" + JsonStr(error) + "}";
        }
        Log("activate spawned pid=" + pid + " via " + mode);
        return "{\"ok\":true,\"activated\":true,\"activatorPid\":" + pid + ",\"session\":" + session +
               ",\"aumid\":" + JsonStr(aumid) + ",\"mode\":\"" + mode + "\"}";
    }

    private static string QuoteArg(string value)
    {
        if (string.IsNullOrEmpty(value)) return "\"\"";
        bool needs = value.IndexOf(' ') >= 0 || value.IndexOf('"') >= 0 || value.IndexOf('\\') >= 0 && value.IndexOf(' ') >= 0;
        if (!needs) return value;
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }

    // --activate：在会话内以 Medium 跑，靠 Shell.Application 的 AppsFolder 触发，
    // 触发后等新窗口进程出现，把结果写进 --report 指定的文件（写在哪由调用方决定）。
    private static int ActivateMode(string[] args)
    {
        string aumid = ArgValue(args, "--activate");
        string report = ArgValue(args, "--report");
        string note = null;
        int appPid = 0;
        string appName = null;
        try
        {
            if (string.IsNullOrEmpty(aumid)) { note = "aumid_required"; }
            else
            {
                System.Collections.Generic.Dictionary<int, string> before = VisibleWindows();
                object shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
                object folder = InvokeMember(shell, "NameSpace", "shell:AppsFolder");
                object items = InvokeMember(folder, "Items", null);
                int count = Convert.ToInt32(InvokeMember(items, "Count", null));
                object target = null;
                string picked = null;
                for (int i = 0; i < count; i++)
                {
                    object item = InvokeMember(items, "Item", i);
                    string itemPath = Convert.ToString(InvokeMember(item, "Path", null));
                    string itemName = Convert.ToString(InvokeMember(item, "Name", null));
                    if (string.IsNullOrEmpty(itemPath)) continue;
                    if (itemPath.IndexOf(aumid, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        target = item;
                        picked = itemPath;
                        break;
                    }
                }
                if (target == null) note = "aumid_not_found";
                else
                {
                    InvokeMember(target, "InvokeVerb", "open");
                    for (int i = 0; i < 60; i++)
                    {
                        System.Threading.Thread.Sleep(150);
                        System.Collections.Generic.Dictionary<int, string> now = VisibleWindows();
                        foreach (System.Collections.Generic.KeyValuePair<int, string> pair in now)
                        {
                            if (before.ContainsKey(pair.Key)) continue;
                            appPid = pair.Key;
                            appName = pair.Value;
                            break;
                        }
                        if (appPid != 0) break;
                    }
                    if (appPid == 0) note = "no_new_window";
                    else note = "activated:" + picked;
                }
            }
        }
        catch (Exception error)
        {
            note = Chain(error);
        }

        string body = "{\"ok\":" + (appPid != 0 ? "true" : "false") +
                      ",\"pid\":" + appPid +
                      ",\"name\":" + JsonStr(appName ?? "") +
                      ",\"aumid\":" + JsonStr(aumid ?? "") +
                      ",\"note\":" + JsonStr(note ?? "") + "}";
        if (!string.IsNullOrEmpty(report))
        {
            try { System.IO.File.WriteAllText(report, body, Encoding.UTF8); }
            catch { /* 报告写不进去不影响激活本身 */ }
        }
        Console.WriteLine(body);
        return appPid != 0 ? 0 : 4;
    }

    private static object InvokeMember(object target, string name, object argument)
    {
        if (target == null) throw new InvalidOperationException("target is null for " + name);
        object[] args = argument == null ? null : new[] { argument };
        try
        {
            return target.GetType().InvokeMember(name, System.Reflection.BindingFlags.InvokeMethod, null, target, args);
        }
        catch (Exception methodFailure)
        {
            // Shell.Application 里 Items 是方法、Folder3 里是属性，两种都试
            try
            {
                return target.GetType().InvokeMember(name, System.Reflection.BindingFlags.GetProperty, null, target, null);
            }
            catch (Exception propertyFailure)
            {
                throw new InvalidOperationException(name + " failed: " + Chain(methodFailure) + " / " + Chain(propertyFailure));
            }
        }
    }

    private static string Chain(Exception error)
    {
        System.Text.StringBuilder text = new System.Text.StringBuilder();
        while (error != null)
        {
            if (text.Length > 0) text.Append(" <- ");
            text.Append(error.GetType().Name).Append(": ").Append(error.Message);
            error = error.InnerException;
        }
        return text.ToString();
    }

    // 当前会话里有标题的顶层窗口：pid -> 标题
    private static System.Collections.Generic.Dictionary<int, string> VisibleWindows()
    {
        System.Collections.Generic.Dictionary<int, string> map = new System.Collections.Generic.Dictionary<int, string>();
        EnumWindows(delegate (IntPtr hwnd, IntPtr data)
        {
            int length = GetWindowTextLengthW(hwnd);
            if (length == 0) return true;
            StringBuilder text = new StringBuilder(length + 2);
            GetWindowTextW(hwnd, text, text.Capacity);
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid != 0 && pid != (uint)Process.GetCurrentProcess().Id && IsWindowVisible(hwnd))
                map[(int)pid] = text.ToString();
            return true;
        }, IntPtr.Zero);
        return map;
    }

    private static string ArgValue(string[] args, string name)
    {
        int at = Array.IndexOf(args, name);
        if (at < 0 || at + 1 >= args.Length) return null;
        return args[at + 1];
    }

    private static int CurrentSessionId()
    {
        uint sid;
        return ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out sid) ? (int)sid : -1;
    }

    // 客户端身份：拿不到就返回 null（调用方拒绝）
    private static string ClientUserSid()
    {
        return _lastClientSid;
    }

    private static string _lastClientSid;

    // 调用方自己所在的会话，也就是用户此刻的桌面会话。插件侧拿它挡「动作落到主桌面」。
    private static int _lastClientSession = -1;

    // 记录对端身份：SID 用来授权，会话号用来判断目标桌面是不是用户自己的桌面
    private static void NoteClient(IntPtr pipe)
    {
        _lastClientSid = ClientSidOfHandle(pipe);
        uint pid;
        _lastClientSession = GetNamedPipeClientProcessId(pipe, out pid) ? SessionOfPid((int)pid) : -1;
    }



    // ---------- sc ----------
    // sc 的输出是本机语言（中文 Windows 上是「成功」），判成败只能靠退出码
    private static int Sc(string arguments, out string output)
    {
        ProcessStartInfo psi = new ProcessStartInfo("sc.exe", arguments);
        psi.UseShellExecute = false;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.CreateNoWindow = true;
        using (Process p = Process.Start(psi))
        {
            output = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
            p.WaitForExit(10000);
            Log("sc " + arguments + " → exit " + p.ExitCode + " " + output.Trim().Replace("\n", " | ").Replace("\r", ""));
            return p.ExitCode;
        }
    }

    private static string RunSc(string arguments, bool quiet = false)
    {
        ProcessStartInfo psi = new ProcessStartInfo("sc.exe", arguments);
        psi.UseShellExecute = false;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.CreateNoWindow = true;
        using (Process p = Process.Start(psi))
        {
            string output = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
            p.WaitForExit(10000);
            if (!quiet) Log("sc " + arguments + " → " + output.Trim().Replace("\n", " | "));
            return output;
        }
    }

    private static bool WaitServiceState(string want, int timeoutMs)
    {
        Stopwatch clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < timeoutMs)
        {
            string q = RunSc("query " + ServiceName, true);
            if (want == "STOPPED")
            {
                if (q.IndexOf("STOPPED", StringComparison.Ordinal) >= 0 || q.IndexOf("1060", StringComparison.Ordinal) >= 0)
                    return true;
            }
            else if (q.IndexOf(want, StringComparison.Ordinal) >= 0)
            {
                return true;
            }
            Thread.Sleep(200);
        }
        return false;
    }

    // ---------- 工具 ----------
    private static string JsonField(string json, string key)
    {
        if (string.IsNullOrEmpty(json)) return null;
        string needle = "\"" + key + "\"";
        int at = json.IndexOf(needle, StringComparison.Ordinal);
        if (at < 0) return null;
        at = json.IndexOf(':', at + needle.Length);
        if (at < 0) return null;
        at++;
        while (at < json.Length && (json[at] == ' ' || json[at] == '\t')) at++;
        if (at >= json.Length) return null;
        if (json[at] == '"')
        {
            StringBuilder sb = new StringBuilder();
            int i = at + 1;
            while (i < json.Length && json[i] != '"')
            {
                if (json[i] == '\\' && i + 1 < json.Length)
                {
                    char esc = json[i + 1];
                    switch (esc)
                    {
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'u':
                            int code;
                            if (i + 5 < json.Length &&
                                int.TryParse(json.Substring(i + 2, 4), System.Globalization.NumberStyles.HexNumber,
                                    System.Globalization.CultureInfo.InvariantCulture, out code))
                            { sb.Append((char)code); i += 4; }
                            break;
                        default: sb.Append(esc); break;
                    }
                    i += 2;
                    continue;
                }
                sb.Append(json[i]);
                i++;
            }
            return sb.ToString();
        }
        int end = at;
        while (end < json.Length && json[end] != ',' && json[end] != '}') end++;
        return json.Substring(at, end - at).Trim();
    }

    private static string JsonStr(string text)
    {
        if (text == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in text)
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

    private static string LastError()
    {
        int code = Marshal.GetLastWin32Error();
        return code + " (" + new Win32Exception(code).Message + ")";
    }

    private static void Log(string line)
    {
        try
        {
            lock (LogLock)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(LogPath));
                if (File.Exists(LogPath) && new FileInfo(LogPath).Length >= LogMaxBytes)
                {
                    string backup = LogPath + ".1";
                    if (File.Exists(backup)) File.Delete(backup);
                    File.Move(LogPath, backup);
                }
                File.AppendAllText(LogPath,
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + line + Environment.NewLine,
                    new UTF8Encoding(false));
            }
        }
        catch { }
    }

    private static void TryQuiet(Action action)
    {
        try { action(); } catch { }
    }

    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    private sealed class Journal
    {
        private readonly List<string> _lines = new List<string>();
        public string FailedStep { get; private set; }
        public string FailedError { get; private set; }
        public string BackupPath { get; set; }
        public string Rollback { get; set; }
        public bool? Restored { get; set; }
        public bool ServiceCreated { get; set; }

        public void Step(string name, Action action)
        {
            Stopwatch clock = Stopwatch.StartNew();
            try
            {
                action();
                _lines.Add(name + ": ok " + clock.ElapsedMilliseconds + "ms");
                Log("install: " + name + " ok " + clock.ElapsedMilliseconds + "ms");
            }
            catch (Exception ex)
            {
                FailedStep = name;
                FailedError = ex.Message;
                _lines.Add(name + ": FAILED " + ex.Message);
                Log("install: " + name + " FAILED " + ex.Message);
                throw;
            }
        }

        // 可选步骤：失败只记进结果，不抛错、不回滚已经装好的主体。
        public void SoftStep(string name, Action action)
        {
            Stopwatch clock = Stopwatch.StartNew();
            try
            {
                action();
                _lines.Add(name + ": ok " + clock.ElapsedMilliseconds + "ms");
                Log("install: " + name + " ok " + clock.ElapsedMilliseconds + "ms");
            }
            catch (Exception ex)
            {
                _lines.Add(name + ": skipped " + ex.Message);
                Log("install: " + name + " skipped " + ex.Message);
            }
        }

        public void Finish(bool ok)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"ok\":").Append(ok ? "true" : "false");
            sb.Append(",\"version\":\"").Append(Version).Append("\"");
            sb.Append(",\"exe\":\"").Append(JsonStr(ExePath).Trim('"')).Append("\"");
            sb.Append(",\"userSid\":\"").Append(CurrentUserSid()).Append("\"");
            if (!ok)
            {
                sb.Append(",\"step\":\"").Append(FailedStep ?? "unknown").Append("\"");
                if (!string.IsNullOrEmpty(FailedError))
                    sb.Append(",\"error\":").Append(JsonStr(FailedError));
            }
            sb.Append(",\"serviceCreated\":").Append(ServiceCreated ? "true" : "false");
            if (!string.IsNullOrEmpty(BackupPath))
                sb.Append(",\"backup\":").Append(JsonStr(BackupPath));
            if (!string.IsNullOrEmpty(Rollback))
                sb.Append(",\"rollback\":").Append(JsonStr(Rollback));
            if (Restored.HasValue)
                sb.Append(",\"restored\":").Append(Restored.Value ? "true" : "false");
            sb.Append(",\"steps\":[");
            for (int i = 0; i < _lines.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(JsonStr(_lines[i]));
            }
            sb.Append("],\"finishedAt\":\"").Append(DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss")).Append("\"}");
            TryQuiet(() => { Directory.CreateDirectory(DataDir); File.WriteAllText(ResultPath, sb.ToString(), new UTF8Encoding(false)); });
        }
    }

    // ---------- P/Invoke ----------
    private delegate void ServiceMainDelegate(int argc, IntPtr argv);
    private delegate int ServiceControlHandler(int control, int eventType, IntPtr eventData, IntPtr context);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ServiceTableEntry
    {
        public string serviceName;
        public ServiceMainDelegate serviceProc;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public int dwServiceType, dwCurrentState, dwControlsAccepted, dwWin32ExitCode,
            dwServiceSpecificExitCode, dwCheckPoint, dwWaitHint;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int nLength;
        public bool bInheritHandle;
        public IntPtr lpSecurityDescriptor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid { public uint LowPart; public int HighPart; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenPrivileges
    {
        public int PrivilegeCount;
        public Luid Luid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public int dwSize, cntUsage, th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public int th32ModuleID, cntThreads, th32ParentProcessID, pcPriClassBase, dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool StartServiceCtrlDispatcherW(ServiceTableEntry[] table);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr RegisterServiceCtrlHandlerExW(string name, ServiceControlHandler handler, IntPtr context);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetServiceStatus(IntPtr handle, ref ServiceStatus status);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string sddl, int revision, out IntPtr sd, IntPtr size);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateNamedPipeW(string name, uint openMode, int pipeMode, int instances,
        int outBuffer, int inBuffer, int timeout, ref SecurityAttributes sa);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ConnectNamedPipe(IntPtr pipe, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DisconnectNamedPipe(IntPtr pipe);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr file, byte[] buffer, int length, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, int length, IntPtr bytesRead,
        ref int totalAvailable, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(IntPtr file, byte[] buffer, int length, out int written, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(IntPtr file);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ProcessIdToSessionId(uint pid, out uint sessionId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returnLength);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr text);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs,
        int impersonationLevel, int tokenType, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length);

    // 子会话开关：安装时提权调用一次，运行期只读。
    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSEnableChildSessions(bool enable);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSIsChildSessionsEnabled(out bool enabled);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivileges newState,
        int bufferLength, IntPtr previousState, IntPtr returnLength);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LookupPrivilegeValue(string system, string name, out Luid luid);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessAsUser(IntPtr token, string app, string cmdline,
        IntPtr processAttrs, IntPtr threadAttrs, bool inherit, uint flags, IntPtr env, string cwd,
        ref StartupInfo si, out ProcessInfo pi);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessWithTokenW(IntPtr token, uint logonFlags, string app, string cmdline,
        uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSidToSidW(string text, out IntPtr sid);

    [DllImport("advapi32.dll")]
    private static extern int GetLengthSid(IntPtr sid);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool CreateEnvironmentBlock(out IntPtr env, IntPtr token, bool inherit);

    [DllImport("userenv.dll")]
    private static extern bool DestroyEnvironmentBlock(IntPtr env);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern void CopyMemory(IntPtr dest, IntPtr src, int length);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr handle);

    // ---------- spawn-token 用到的 API ----------
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LogonUserW(string user, string domain, string password,
        int logonType, int logonProvider, out IntPtr token);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQueryUserToken(int sessionId, out IntPtr token);

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool WTSQuerySessionInformationW(IntPtr server, int sessionId, int infoClass,
        out IntPtr buffer, out int bytesReturned);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr buffer);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool ImpersonateLoggedOnUser(IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool RevertToSelf();

    [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CryptUnprotectData(ref DataBlob dataIn, out IntPtr description,
        ref DataBlob entropy, IntPtr reserved, IntPtr prompt, int flags, out DataBlob dataOut);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    [StructLayout(LayoutKind.Sequential)]
    private struct DataBlob
    {
        public int cbData;
        public IntPtr pbData;
    }
}