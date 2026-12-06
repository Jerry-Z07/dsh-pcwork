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

internal static class Launch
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
        if (Array.IndexOf(args, "--install") >= 0) return Install();
        if (Array.IndexOf(args, "--repair") >= 0) return Install();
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

    // ---------- 安装 ----------
    private static int Install()
    {
        Journal log = new Journal();
        InstallBackup backup = new InstallBackup();
        backup.BinExisted = Directory.Exists(BinDir);
        backup.ConfigExisted = File.Exists(ConfigPath);
        List<string> touched = new List<string>();
        bool binDirCreated = false;
        bool configTouched = false;
        bool serviceStateKnown = false;
        bool serviceExistedBefore = false;
        bool serviceWasRunningBefore = false;
        bool serviceCreatedThisInstall = false;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(LogPath));

            log.Step("check_elevated", () => RequireElevated());

            serviceExistedBefore = ServiceExists();
            serviceStateKnown = true;
            serviceWasRunningBefore = serviceExistedBefore && ServiceIsRunning();

            log.Step("stop_service", () =>
            {
                if (!serviceExistedBefore) return;
                if (!StopService(5000))
                    throw new Exception("service did not reach STOPPED in 15s");
            });

            // 备份失败必须中止：没有原始 bin，后续覆盖无法回滚。
            log.Step("backup_bin", () => { backup = CreateBackup(backup); });
            log.BackupPath = backup.Ready ? backup.Dir : null;

            string self = Process.GetCurrentProcess().MainModule.FileName;

            log.Step("copy_binary", () =>
            {
                if (SamePath(self, ExePath)) return;
                if (!Directory.Exists(BinDir))
                {
                    Directory.CreateDirectory(BinDir);
                    binDirCreated = true;
                }
                MarkTouched(touched, ExePath);
                File.Copy(self, ExePath, true);
            });

            // 安全桌面 helper 由 SYSTEM 在 Winlogon 桌面启动，不能执行用户目录里的副本。
            // 安装时把包内 helper 一并放到 ProgramData，服务只认这个受信任路径。
            log.Step("copy_helper", () =>
            {
                string sourceHelper = Path.Combine(Path.GetDirectoryName(self) ?? "", "pcwork-helper.exe");
                if (!File.Exists(sourceHelper))
                    throw new Exception("pcwork-helper.exe missing next to installer");
                string targetHelper = Path.Combine(BinDir, "pcwork-helper.exe");
                if (SamePath(sourceHelper, targetHelper)) return;
                if (!Directory.Exists(BinDir))
                {
                    Directory.CreateDirectory(BinDir);
                    binDirCreated = true;
                }
                MarkTouched(touched, targetHelper);
                File.Copy(sourceHelper, targetHelper, true);
            });

            log.Step("write_config", () =>
            {
                Directory.CreateDirectory(DataDir);
                configTouched = true;
                File.WriteAllText(ConfigPath,
                    "{\"version\":\"" + Version + "\",\"userSid\":\"" + CurrentUserSid() +
                    "\",\"pipe\":\"" + PipeName + "\",\"installedAt\":\"" +
                    DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss") + "\"}", new UTF8Encoding(false));
            });

            log.Step("create_service", () =>
            {
                string query;
                int queryCode = Sc("query " + ServiceName, out query);
                if (queryCode == 1060)
                {
                    // sc 要求 binPath 的整条命令行是「一个」参数：必须整体加引号，
                    // 否则 --service 会被当成 sc 自己的选项（实测 exit 1639）。
                    string binPath = "\"" + ExePath + " --service\"";
                    string createOut;
                    int createCode = Sc("create " + ServiceName + " binPath= " + binPath +
                        " type= own start= auto", out createOut);
                    if (createCode != 0)
                        throw new Exception("sc create failed: exit " + createCode + " " + createOut.Trim());
                    serviceCreatedThisInstall = true;
                }
            });

            // 恢复策略：进程被原生层打断时（事件 7034）由 SCM 按 5s / 10s / 30s 拉起，不必等人再拉一次 UAC。
            log.Step("set_recovery", () =>
            {
                string failureOut;
                int failureCode = Sc("failure " + ServiceName +
                    " reset= 86400 actions= restart/5000/restart/10000/restart/30000", out failureOut);
                // 恢复策略不是服务能跑起来的前提：配不上只记一条，不回滚整个安装
                if (failureCode != 0) Log("install: set_recovery skipped, exit " + failureCode);
            });

            log.Step("start_service", () =>
            {
                string startOut;
                int startCode = Sc("start " + ServiceName, out startOut);
                if (startCode != 0 && startCode != 1056)
                    throw new Exception("sc start failed: exit " + startCode + " " + startOut.Trim());
                if (!WaitServiceState("RUNNING", 8000))
                    throw new Exception("service did not reach RUNNING in 8s");
            });

            log.Step("verify_pipe", () =>
            {
                string reply = CallPipe("{\"op\":\"ping\"}", 5000);
                if (reply.IndexOf("\"ok\":true", StringComparison.Ordinal) < 0)
                    throw new Exception("pipe ping failed: " + reply);
            });

            // 子会话开关是独立桌面的前置，但装服务本身不依赖它；开不了也不能把已装好的服务回滚掉。
            log.SoftStep("configure_child_sessions", ConfigureChildSessions);
            // 崩溃转储同理：只影响事后取证，缺了不影响服务本身。
            log.SoftStep("configure_local_dumps", ConfigureLocalDumps);

            log.ServiceCreated = serviceCreatedThisInstall;
            log.Finish(true);
            if (backup.Ready && !string.IsNullOrEmpty(backup.Dir))
                TryQuiet(() => Directory.Delete(backup.Dir, true));
            Console.WriteLine("install ok (version " + Version + ", user " + CurrentUserSid() + ")");
            return 0;
        }
        catch (Exception ex)
        {
            RollbackResult rollback;
            try
            {
                rollback = Rollback(backup, touched, configTouched, binDirCreated,
                    serviceStateKnown, serviceExistedBefore, serviceWasRunningBefore);
            }
            catch (Exception rollbackError)
            {
                rollback = new RollbackResult();
                rollback.Ok = false;
                rollback.Message = "partial " + rollbackError.Message;
            }
            log.BackupPath = backup.Ready ? backup.Dir : null;
            log.Rollback = rollback.Message;
            log.Restored = rollback.Ok;
            log.ServiceCreated = serviceCreatedThisInstall || rollback.ServiceCreated;
            log.Finish(false);
            Console.WriteLine("install FAILED at step '" + (log.FailedStep ?? "unknown") + "': " + ex.Message);
            Console.WriteLine("rollback: " + rollback.Message);
            return 1;
        }
    }

    private sealed class InstallBackup
    {
        public bool BinExisted;
        public bool ConfigExisted;
        public string Dir;
        public bool Ready;
    }

    private sealed class RollbackResult
    {
        public bool Ok = true;
        public bool ServiceCreated;
        public string Message;
    }

    private static InstallBackup CreateBackup(InstallBackup backup)
    {
        if (!backup.BinExisted && !backup.ConfigExisted) return backup;

        string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmssfff");
        string dir = Path.Combine(DataDir, "bin.backup-" + stamp);
        int suffix = 1;
        while (Directory.Exists(dir))
        {
            dir = Path.Combine(DataDir, "bin.backup-" + stamp + "-" + suffix);
            suffix++;
        }
        try
        {
            Directory.CreateDirectory(dir);
            if (backup.BinExisted) CopyDirectory(BinDir, Path.Combine(dir, "bin"));
            if (backup.ConfigExisted) File.Copy(ConfigPath, Path.Combine(dir, "launch.json"), true);
        }
        catch (Exception ex)
        {
            TryQuiet(() => { if (Directory.Exists(dir)) Directory.Delete(dir, true); });
            throw new Exception("备份现有安装失败：" + ex.Message, ex);
        }
        backup.Dir = dir;
        backup.Ready = true;
        Log("install: backup " + dir);
        return backup;
    }

    private static void CopyDirectory(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (string file in Directory.GetFiles(source))
            File.Copy(file, Path.Combine(destination, Path.GetFileName(file)), true);
        foreach (string child in Directory.GetDirectories(source))
            CopyDirectory(child, Path.Combine(destination, Path.GetFileName(child)));
    }

    private static void MarkTouched(List<string> touched, string path)
    {
        if (!touched.Contains(path)) touched.Add(path);
    }

    private static bool SamePath(string left, string right)
    {
        if (string.IsNullOrEmpty(left) || string.IsNullOrEmpty(right)) return false;
        return string.Equals(Path.GetFullPath(left), Path.GetFullPath(right), StringComparison.OrdinalIgnoreCase);
    }

    private static string RelativeTo(string root, string path)
    {
        string fullRoot = Path.GetFullPath(root);
        string fullPath = Path.GetFullPath(path);
        if (fullPath.StartsWith(fullRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            return fullPath.Substring(fullRoot.Length + 1);
        return Path.GetFileName(fullPath);
    }

    private static bool ServiceExists()
    {
        string query;
        return Sc("query " + ServiceName, out query) != 1060;
    }

    private static bool ServiceIsRunning()
    {
        string query;
        if (Sc("query " + ServiceName, out query) == 1060) return false;
        return query.IndexOf("RUNNING", StringComparison.Ordinal) >= 0;
    }

    /**
     * 停服务。SCM 收不到服务应答时一直回 1061，升级就卡在等 STOPPED；
     * 这时只能杀进程，再删服务清掉恢复策略，否则旧副本会被重新拉起。
     */
    private static bool StopService(int graceMs)
    {
        RunSc("stop " + ServiceName, true);
        if (WaitServiceState("STOPPED", graceMs)) return true;

        int pid = ServiceProcessId();
        if (pid > 0)
        {
            Log("service stop timeout, killing pid=" + pid);
            ForceKillProcess(pid);
        }
        WaitServiceState("STOPPED", 3000);
        // DeleteService 对运行中的服务也可用：标记删除后 SCM 不会再按恢复策略重启它
        RunSc("delete " + ServiceName, true);
        return WaitServiceGone(5000);
    }

    private static bool WaitServiceGone(int timeoutMs)
    {
        Stopwatch clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < timeoutMs)
        {
            string query;
            if (Sc("query " + ServiceName, out query) == 1060) return true;
            Thread.Sleep(200);
        }
        return false;
    }

    private static int ServiceProcessId()
    {
        string output = RunSc("queryex " + ServiceName, true);
        int at = output.IndexOf("PID", StringComparison.OrdinalIgnoreCase);
        if (at < 0) return 0;
        int colon = output.IndexOf(':', at);
        if (colon < 0) return 0;
        int start = colon + 1;
        while (start < output.Length && !char.IsDigit(output[start])) start++;
        int end = start;
        while (end < output.Length && char.IsDigit(output[end])) end++;
        int pid;
        return end > start && int.TryParse(output.Substring(start, end - start), out pid) ? pid : 0;
    }

    private static void ForceKillProcess(int pid)
    {
        ProcessStartInfo psi = new ProcessStartInfo("taskkill.exe", "/F /PID " + pid);
        psi.UseShellExecute = false;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.CreateNoWindow = true;
        using (Process p = Process.Start(psi))
        {
            string output = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
            p.WaitForExit(10000);
            Log("taskkill /F /PID " + pid + " exit " + p.ExitCode + " " + output.Trim());
        }
        if (ProcessAlive(pid)) KillProcess(pid);
    }

    private static RollbackResult Rollback(InstallBackup backup, List<string> touched, bool configTouched,
        bool binDirCreated, bool serviceStateKnown, bool serviceExistedBefore, bool serviceWasRunningBefore)
    {
        RollbackResult result = new RollbackResult();
        bool serviceExistsNow = ServiceExists();

        // 运行中的 exe 无法覆盖，先停服务再还原文件。
        // 服务状态未知说明安装还没走到服务操作，回滚不能碰安装前就存在的服务。
        if (serviceExistsNow && serviceStateKnown)
        {
            bool stopped = false;
            TryQuiet(() => { stopped = StopService(5000); });
            if (!stopped)
            {
                result.Ok = false;
                Log("rollback: service did not reach STOPPED in 15s");
                result.Message = "partial";
                if (backup.Dir != null) result.Message += " backup=" + backup.Dir;
                return result;
            }
        }

        if (backup.Ready && backup.BinExisted)
        {
            string savedRoot = Path.Combine(backup.Dir, "bin");
            foreach (string target in touched)
            {
                string saved = Path.Combine(savedRoot, RelativeTo(BinDir, target));
                try
                {
                    if (File.Exists(saved)) File.Copy(saved, target, true);
                    else if (File.Exists(target)) File.Delete(target);
                }
                catch (Exception ex)
                {
                    result.Ok = false;
                    Log("rollback: restore " + target + " failed: " + ex.Message);
                }
            }
        }
        else if (!backup.BinExisted && binDirCreated && Directory.Exists(BinDir))
        {
            try { Directory.Delete(BinDir, true); }
            catch (Exception ex)
            {
                result.Ok = false;
                Log("rollback: remove " + BinDir + " failed: " + ex.Message);
            }
        }

        if (configTouched)
        {
            try
            {
                if (backup.Ready && backup.ConfigExisted)
                    File.Copy(Path.Combine(backup.Dir, "launch.json"), ConfigPath, true);
                else if (File.Exists(ConfigPath))
                    File.Delete(ConfigPath);
            }
            catch (Exception ex)
            {
                result.Ok = false;
                Log("rollback: restore " + ConfigPath + " failed: " + ex.Message);
            }
        }

        result.ServiceCreated = serviceStateKnown && !serviceExistedBefore && serviceExistsNow;
        if (result.ServiceCreated)
        {
            TryQuiet(() => RunSc("delete " + ServiceName, true));
            if (ServiceExists())
            {
                result.Ok = false;
                Log("rollback: delete service failed");
            }
        }
        else if (serviceStateKnown && serviceExistedBefore && serviceWasRunningBefore && ServiceExists())
        {
            try
            {
                RunSc("start " + ServiceName);
                if (!WaitServiceState("RUNNING", 8000))
                {
                    result.Ok = false;
                    Log("rollback: service did not reach RUNNING in 8s");
                }
            }
            catch (Exception ex)
            {
                result.Ok = false;
                Log("rollback: start service failed: " + ex.Message);
            }
        }

        if (!result.Ok) result.Message = "partial";
        else if (backup.Ready && backup.BinExisted) result.Message = "restored";
        else if (!backup.BinExisted && binDirCreated) result.Message = "cleaned";
        else result.Message = "no-changes";
        if (backup.Dir != null) result.Message += " backup=" + backup.Dir;
        return result;
    }

    private static void RequireElevated()
    {
        if (!IsElevated()) throw new Exception("需要管理员权限（UAC 提权后重跑）");
    }

    // 子会话开关：写 HKLM 的 fEnableChildSessions 并调 WTSEnableChildSessions。
    // 非管理员只能写注册表失败或调用返回 ACCESS_DENIED，所以这一步必须放在提权安装里。
    private static void ConfigureChildSessions()
    {
        using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
            @"SYSTEM\CurrentControlSet\Control\Terminal Server", true))
        {
            if (key == null) throw new Exception("找不到 Terminal Server 注册表键");
            key.SetValue("fEnableChildSessions", 1, Microsoft.Win32.RegistryValueKind.DWord);
            // 子会话是回环 RDP 会话；远程桌面被策略关掉时连 TermService 也不会分配会话。
            key.SetValue("fDenyTSConnections", 0, Microsoft.Win32.RegistryValueKind.DWord);
        }

        // TermService 没起来时 WTSEnableChildSessions 不一定立刻生效；启动类型与启动失败只记日志，
        // 真实结果由下面的 WTSIsChildSessionsEnabled 判定。
        RunSc("config TermService start= auto", true);
        RunSc("start TermService", true);
        bool enabled = WTSEnableChildSessions(true);
        bool on;
        bool known = WTSIsChildSessionsEnabled(out on);
        if (!enabled || !known || !on)
            throw new Exception("子会话开关未生效（WTSEnable=" + enabled + "，enabled=" +
                (known ? on.ToString() : "unknown") + "）：可能需要在重启后再试");
    }

    // 崩溃转储：服务被原生层打断时（事件 7034 / 1067）只剩一行日志，根因要看调用栈。
    // LocalDumps 只对未处理异常生效，正常停止与 TerminateProcess 不产生转储。
    private static void ConfigureLocalDumps()
    {
        Directory.CreateDirectory(DumpDir);
        using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.CreateSubKey(LocalDumpsKey))
        {
            if (key == null) throw new Exception("打不开 " + LocalDumpsKey);
            // 1 是迷你转储：调用栈与模块列表都在，完整转储会有几百 MB
            key.SetValue("DumpFolder", DumpDir, Microsoft.Win32.RegistryValueKind.ExpandString);
            key.SetValue("DumpType", 1, Microsoft.Win32.RegistryValueKind.DWord);
            key.SetValue("DumpCount", 5, Microsoft.Win32.RegistryValueKind.DWord);
        }
    }

    private static bool RemoveLocalDumps()
    {
        try
        {
            using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(LocalDumpsKey))
            {
                // 没登记过也算清干净：卸载要幂等
                if (key == null) return true;
            }
            Microsoft.Win32.Registry.LocalMachine.DeleteSubKey(LocalDumpsKey, false);
            return true;
        }
        catch { return false; }
    }

    private static string DescribeDumps()
    {
        try
        {
            using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(LocalDumpsKey))
            {
                if (key == null) return "off";
                return "on dir=" + (key.GetValue("DumpFolder") as string ?? "(default)");
            }
        }
        catch { return "unknown"; }
    }

    private static bool IsElevated()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token)) return false;
        try
        {
            int len;
            GetTokenInformation(token, 20 /*TokenElevation*/, IntPtr.Zero, 0, out len);
            if (len <= 0) return false;
            IntPtr buf = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 20, buf, len, out len)) return false;
                return Marshal.ReadInt32(buf) != 0;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        finally { CloseHandle(token); }
    }

    // ---------- 卸载 ----------
    private static int Uninstall()
    {
        List<string> report = new List<string>();
        bool ok = true;

        ok &= Check(report, "elevated", () => RequireElevated());

        TryQuiet(() => RunSc("stop " + ServiceName));
        WaitServiceState("STOPPED", 6000);
        ok &= Check(report, "service stopped", () => WaitServiceState("STOPPED", 2000), true);

        TryQuiet(() => RunSc("delete " + ServiceName));
        Thread.Sleep(500);
        bool gone;
        Check(report, "service deleted", () => { }, true);
        string q;
        gone = Sc("query " + ServiceName, out q) == 1060;
        report.Add((gone ? "OK   " : "WARN ") + "service object gone (sc query → " + (gone ? "1060" : q.Trim()) + ")");
        if (!gone) ok = false;

        // 残留进程
        bool kicked = KillServiceProcesses();
        report.Add("OK    service process gone" + (kicked ? " (killed)" : ""));

        // 管道应已关闭
        bool closed = false;
        try { CallPipe("{\"op\":\"ping\"}", 800); }
        catch { closed = true; }
        report.Add((closed ? "OK   " : "WARN ") + "pipe closed");
        if (!closed) ok = false;

        // 数据目录
        bool dumpsCleared = RemoveLocalDumps();
        report.Add((dumpsCleared ? "OK   " : "WARN ") + "local dumps registry removed");
        if (!dumpsCleared) ok = false;

        TryQuiet(() => { if (Directory.Exists(DataDir)) Directory.Delete(DataDir, true); });
        bool dirGone = !Directory.Exists(DataDir);
        report.Add((dirGone ? "OK   " : "WARN ") + "data dir removed (" + DataDir + ")");
        if (!dirGone) ok = false;

        Console.WriteLine("uninstall checklist:");
        foreach (string line in report) Console.WriteLine("  " + line);
        Console.WriteLine(ok ? "exit 0  clean" : "exit 1  incomplete");
        return ok ? 0 : 1;
    }

    private static bool Check(List<string> report, string name, Action action, bool soft = false)
    {
        try { action(); report.Add("OK    " + name); return true; }
        catch (Exception ex) { report.Add("WARN  " + name + ": " + ex.Message); return soft; }
    }

    private static bool KillServiceProcesses()
    {
        bool killed = false;
        foreach (Process p in Process.GetProcessesByName("pcwork-launch"))
        {
            try
            {
                if (p.Id == Process.GetCurrentProcess().Id) continue;
                p.Kill();
                p.WaitForExit(3000);
                killed = true;
            }
            catch { }
        }
        return killed;
    }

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

    private static void SecureMonitorTick()
    {
        uint[] sessions;
        lock (_secureLock)
        {
            if (_secureSessions.Count == 0) return;
            sessions = new uint[_secureSessions.Count];
            _secureSessions.Keys.CopyTo(sessions, 0);
        }
        foreach (uint session in sessions) SecureTickSession(session);
    }

    private static void SecureTickSession(uint session)
    {
        string owner, ownerDir;
        lock (_secureLock)
        {
            // 装载它的实例已经退出时不再拉起新 helper
            if (!_secureSessions.TryGetValue(session, out owner)) return;
            ownerDir = SecureDirOf(owner);
        }
        bool consent = FindConsentProcess(session) != 0;
        bool live;
        lock (_secureLock)
        {
            int pid;
            live = _securePids.TryGetValue(session, out pid) && ProcessAlive(pid);
            if (!live && _securePids.ContainsKey(session)) _securePids.Remove(session);
        }
        if (consent)
        {
            lock (_secureLock) _secureGoneAt.Remove(session);
            if (!live) LaunchSecureHelper(session, ownerDir, owner);
            return;
        }
        if (!live) return;
        bool expired;
        lock (_secureLock)
        {
            DateTime goneAt;
            if (!_secureGoneAt.TryGetValue(session, out goneAt))
            {
                _secureGoneAt[session] = DateTime.UtcNow;
                return;
            }
            expired = (DateTime.UtcNow - goneAt).TotalMilliseconds > 1500;
        }
        if (!expired) return;
        lock (_secureLock) _secureGoneAt.Remove(session);
        Log("secure: consent gone in session " + session + ", stopping helper");
        StopSecureHelper(session);
    }

    private static int FindConsentProcess(uint session)
    {
        try
        {
            foreach (Process p in Process.GetProcessesByName("consent"))
            {
                try
                {
                    uint actual;
                    if (ProcessIdToSessionId((uint)p.Id, out actual) && actual == session) return p.Id;
                }
                catch { }
                finally { p.Dispose(); }
            }
        }
        catch { }
        return 0;
    }

    private static void LaunchSecureHelper(uint session, string dir, string tokenValue)
    {
        int winlogonPid = 0;
        try
        {
            foreach (Process p in Process.GetProcessesByName("winlogon"))
            {
                try
                {
                    uint actual;
                    if (ProcessIdToSessionId((uint)p.Id, out actual) && actual == session)
                    {
                        winlogonPid = p.Id;
                        break;
                    }
                }
                catch { }
                finally { p.Dispose(); }
            }
        }
        catch { }
        if (winlogonPid == 0) { Log("secure: no winlogon in session " + session); return; }

        IntPtr process = OpenProcess(0x1000, false, winlogonPid);
        if (process == IntPtr.Zero) { Log("secure: OpenProcess winlogon failed " + LastError()); return; }
        IntPtr token = IntPtr.Zero;
        IntPtr primary = IntPtr.Zero;
        IntPtr env = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, 0x0002 | 0x0008 | 0x0001, out token))
            {
                Log("secure: OpenProcessToken failed " + LastError());
                return;
            }
            if (!DuplicateTokenEx(token, 0x02000000, IntPtr.Zero, 2, 1, out primary))
            {
                Log("secure: DuplicateTokenEx failed " + LastError());
                return;
            }
            IntPtr sid = Marshal.AllocHGlobal(sizeof(int));
            try
            {
                Marshal.WriteInt32(sid, (int)session);
                // 会话没设进去时 helper 会落在服务自己的会话里，抓帧和输入都会跑错桌面，必须中止。
                if (!SetTokenInformation(primary, 12 /*TokenSessionId*/, sid, sizeof(int)))
                {
                    Log("secure: SetTokenInformation(session) failed " + LastError());
                    return;
                }
            }
            finally { Marshal.FreeHGlobal(sid); }
            IntPtr uiAccess = Marshal.AllocHGlobal(sizeof(int));
            try
            {
                Marshal.WriteInt32(uiAccess, 1);
                if (!SetTokenInformation(primary, 26 /*TokenUIAccess*/, uiAccess, sizeof(int)))
                    Log("secure: SetTokenInformation(uiaccess) failed " + LastError());
            }
            finally { Marshal.FreeHGlobal(uiAccess); }

            if (!CreateEnvironmentBlock(out env, primary, false)) env = IntPtr.Zero;
            string helper = Path.Combine(BinDir, "pcwork-helper.exe");
            string args = "--secure-desktop " + QuoteArg(dir) + " --secure-token " + QuoteArg(tokenValue);
            string cmdline = "\"" + helper + "\" " + args;
            StartupInfo si = new StartupInfo();
            si.cb = Marshal.SizeOf(typeof(StartupInfo));
            si.lpDesktop = @"winsta0\Winlogon";
            ProcessInfo pi;
            bool created = CreateProcessAsUser(primary, null, cmdline, IntPtr.Zero, IntPtr.Zero, false,
                0x00000400 | 0x01000000, env, SafeDir(helper), ref si, out pi);
            if (!created)
            {
                Log("secure: CreateProcessAsUser failed " + LastError());
                return;
            }
            lock (_secureLock)
            {
                _securePids[session] = pi.dwProcessId;
                _secureGoneAt.Remove(session);
            }
            Log("secure: helper pid=" + pi.dwProcessId + " session=" + session + " desktop=winsta0\\Winlogon");
        }
        finally
        {
            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            if (primary != IntPtr.Zero) CloseHandle(primary);
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }

    // 杀 helper 要等它退出，最多两秒；这段不能占着 _secureLock，否则状态查询排到超时，
    // 预览面会把「启动器没应答」当成桥不可用，整个 UAC 覆盖层就消失。
    private static void StopSecureHelper(uint session)
    {
        int pid;
        string dir;
        lock (_secureLock)
        {
            if (!_securePids.TryGetValue(session, out pid)) return;
            _securePids.Remove(session);
            string owner;
            dir = _secureSessions.TryGetValue(session, out owner) ? SecureDirOf(owner) : "";
        }
        FailPendingSecureInputs(dir, session);
        KillProcess(pid);
    }

    // 只在启动器退出时用：所有实例的 helper 一起收掉
    private static void StopSecureHelpers()
    {
        List<KeyValuePair<uint, int>> all;
        Dictionary<uint, string> dirs = new Dictionary<uint, string>();
        lock (_secureLock)
        {
            all = new List<KeyValuePair<uint, int>>(_securePids);
            foreach (uint session in _securePids.Keys)
            {
                string owner;
                if (_secureSessions.TryGetValue(session, out owner)) dirs[session] = SecureDirOf(owner);
            }
            _securePids.Clear();
        }
        foreach (KeyValuePair<uint, int> pair in all)
        {
            string dir;
            dirs.TryGetValue(pair.Key, out dir);
            FailPendingSecureInputs(dir, pair.Key);
            KillProcess(pair.Value);
        }
    }

    // helper 被杀后没人再写结果文件，等结果的客户端会一直等到超时；这里补写失败结果
    private static void FailPendingSecureInputs(string dir, uint session)
    {
        if (string.IsNullOrEmpty(dir)) return;
        string sessionDir = Path.Combine(dir, "s" + session);
        try
        {
            if (!Directory.Exists(sessionDir)) return;
            foreach (string file in Directory.GetFiles(sessionDir, "input-*.json"))
            {
                string name = Path.GetFileName(file);
                if (name.StartsWith("input-res-", StringComparison.Ordinal)) continue;
                try
                {
                    File.WriteAllText(Path.Combine(sessionDir, "input-res-" + name.Substring(6)),
                        "{\"ok\":false,\"error\":\"helper_stopped\"}", new UTF8Encoding(false));
                    File.Delete(file);
                }
                catch { }
            }
        }
        catch { }
    }

    private static void KillProcess(int pid)
    {
        if (pid <= 0) return;
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                p.Kill();
                // 管道一连接一请求：这里等太久会把下一次状态查询挡在 ERROR_PIPE_BUSY 上
                p.WaitForExit(500);
            }
        }
        catch { }
    }

    private static bool ProcessAlive(int pid)
    {
        try
        {
            using (Process p = Process.GetProcessById(pid)) return !p.HasExited;
        }
        catch { return false; }
    }

    private static void AllowClientRead(string dir)
    {
        string sid = ConfigUserSid();
        if (string.IsNullOrEmpty(sid))
        {
            Log("secure: client sid unavailable");
            return;
        }
        try
        {
            DirectoryInfo info = new DirectoryInfo(dir);
            DirectorySecurity security = info.GetAccessControl();
            SecurityIdentifier client = new SecurityIdentifier(sid);
            // 只给当前登录用户读权限：UAC 帧不能在整个 Authenticated Users 里可见。
            security.AddAccessRule(new FileSystemAccessRule(client,
                FileSystemRights.ReadAndExecute | FileSystemRights.Read,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            info.SetAccessControl(security);
        }
        catch (Exception ex) { Log("secure: acl failed: " + ex.Message); }
    }

    private static string BoolJson(bool value) { return value ? "true" : "false"; }

    private static long ToUnixMs(DateTime value)
    {
        return (long)(value.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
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

    // ---------- spawn-token：用密码换完整令牌，再投递到目标会话 ----------
    //
    // 为什么必须这么做：WTSQueryUserToken 在本机实测返回的是过滤后的 Medium 令牌
    // （elevation=limited、elevationType=limited），而子会话的 RDP 控件在 Medium 下会
    // 静默忽略 ConnectToChildSession 属性，退化成 TCP 连 127.0.0.1:3389 被系统拦掉
    // （RDPClient 事件 226 TcpEventConnectionTimeout + 断开码 516，LocalSessionManager 无事件）。
    // LogonUser 拿到的是未过滤的完整令牌，管理员账户即 High，控件才会走子会话传输通道。
    private static string HandleSpawnToken(string json)
    {
        string exe = JsonField(json, "exe");
        string argText = JsonField(json, "args");
        if (string.IsNullOrEmpty(exe)) return "{\"ok\":false,\"error\":\"exe_required\"}";
        if (argText == null) argText = string.Empty;

        // 目标会话：优先用调用方 pid 反查（比让调用方自己报会话号可靠），
        // 也允许直接给 session（插件侧不需要知道 Windows 会话号时由调用方自己算）。
        int session;
        int clientPid;
        string pidText = JsonField(json, "pid");
        if (pidText != null && int.TryParse(pidText, out clientPid))
        {
            uint resolved;
            if (!ProcessIdToSessionId((uint)clientPid, out resolved))
                return "{\"ok\":false,\"error\":\"client_session_unknown\",\"detail\":" + JsonStr(LastError()) + "}";
            session = (int)resolved;
        }
        else if (!int.TryParse(JsonField(json, "session"), out session) || session < 0)
        {
            return "{\"ok\":false,\"error\":\"session_required\"}";
        }

        string clientSid = ClientUserSid();
        if (clientSid == null) return "{\"ok\":false,\"error\":\"client_unknown\"}";
        if (!string.Equals(clientSid, ConfigUserSid(), StringComparison.OrdinalIgnoreCase))
        {
            Log("deny spawn-token: client sid " + clientSid + " != " + ConfigUserSid());
            return "{\"ok\":false,\"error\":\"client_not_allowed\",\"detail\":\"sid mismatch\"}";
        }

        string user, domain;
        if (!SessionUser(session, out user, out domain))
            return "{\"ok\":false,\"error\":\"session_user_unknown\",\"detail\":" + JsonStr(LastError()) + "}";

        Log("spawn-token: session=" + session + " user=" + domain + "\\" + user + " exe=" + exe);
        int pid;
        string mode;
        string il;

        // 首选：直接取目标会话的登录令牌（WTSQueryUserToken）再换成它的链接令牌，得到同一
        // 登录会话里的完整 High 令牌。必须复用会话自己的登录会话。用 LogonUser 另开一个
        // 登录会话，即便完整性相同，mstscax 也会忽略 ConnectToChildSession、退化成 TCP 回环
        // 并超时（实测：spawn 出来的侧车 connected=2 → connected=0，20s 后无子会话）。
        string error = SpawnWithSessionToken(session, exe, argText, out pid, out mode, out il);
        if (error != null)
        {
            Log("spawn-token: session token path failed (" + error + "), trying LogonUser");
            string password = JsonField(json, "password");
            if (string.IsNullOrEmpty(password))
            {
                string blobPath = JsonField(json, "dpapiPath");
                if (!string.IsNullOrEmpty(blobPath))
                {
                    string entropy = JsonField(json, "dpapiEntropy");
                    if (string.IsNullOrEmpty(entropy)) entropy = "PCWork.v1";
                    string decryptError;
                    password = DecryptDpapi(session, blobPath, entropy, out decryptError);
                    if (password == null)
                    {
                        Log("spawn-token: dpapi decrypt failed: " + decryptError);
                        return "{\"ok\":false,\"error\":\"credential_unavailable\",\"detail\":" + JsonStr(decryptError) + "}";
                    }
                    Log("spawn-token: credential from dpapi " + blobPath);
                }
            }
            if (string.IsNullOrEmpty(password))
            {
                Log("spawn-token failed: " + error);
                return "{\"ok\":false,\"error\":" + JsonStr(error) + "}";
            }
            error = SpawnWithLogonToken(session, user, domain, password, exe, argText, out pid, out mode, out il);
            if (error != null)
            {
                Log("spawn-token failed: " + error);
                return "{\"ok\":false,\"error\":" + JsonStr(error) + "}";
            }
        }

        int realSession = SessionOfPid(pid);
        if (realSession < 0) realSession = session;
        Log("spawn-token ok pid=" + pid + " session=" + realSession + " il=" + il + " via " + mode);
        return "{\"ok\":true,\"pid\":" + pid + ",\"session\":" + realSession +
               ",\"requested\":" + session +
               ",\"mode\":\"" + mode + "\",\"il\":" + JsonStr(il) +
               ",\"user\":" + JsonStr(domain + "\\" + user) + "}";
    }

    /// <summary>令牌的链接令牌（UAC 下的完整令牌）；没有就返回 IntPtr.Zero。</summary>
    private static IntPtr LinkedTokenOf(IntPtr token)
    {
        int len;
        GetTokenInformation(token, 19 /*TokenLinkedToken*/, IntPtr.Zero, 0, out len);
        if (len <= 0) return IntPtr.Zero;
        IntPtr buffer = Marshal.AllocHGlobal(len);
        try
        {
            if (!GetTokenInformation(token, 19, buffer, len, out len)) return IntPtr.Zero;
            return Marshal.ReadIntPtr(buffer);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    /// <summary>
    /// 兜底：用调用方给的密码换令牌（LogonUser → 链接令牌 → 主令牌）。注意这会在一个**新的
    /// 登录会话**里起进程，子会话传输可能不认，所以只在会话令牌路线失败时用。
    /// </summary>
    private static string SpawnWithLogonToken(int session, string user, string domain, string password,
        string exe, string argText, out int pid, out string mode, out string il)
    {
        pid = 0;
        mode = "none";
        il = "?";

        IntPtr token;
        // LOGON32_LOGON_INTERACTIVE = 2 / LOGON32_PROVIDER_DEFAULT = 0
        if (!LogonUserW(user, domain, password, 2, 0, out token))
            return "logon_user: " + LastError();
        try
        {
            // UAC 开启时 LogonUser 给的是过滤后的 Medium 令牌，完整令牌挂在它的
            // TokenLinkedToken（info class 19）上；要 High 就必须换用链接令牌。
            IntPtr elevated = LinkedTokenOf(token);
            IntPtr source = elevated != IntPtr.Zero ? elevated : token;
            try
            {
                IntPtr primary;
                if (!DuplicateTokenEx(source, 0x02000000 /*MAXIMUM_ALLOWED*/, IntPtr.Zero, 2,
                        1 /*TokenPrimary*/, out primary))
                    return "duplicate_token: " + LastError();
                try
                {
                    return LaunchWithToken(primary, session, exe, argText, "LogonUser+CreateProcessAsUser",
                        out pid, out mode, out il);
                }
                finally { CloseHandle(primary); }
            }
            finally { if (elevated != IntPtr.Zero) CloseHandle(elevated); }
        }
        finally { CloseHandle(token); }
    }

    /// <summary>
    /// 用目标会话自己的登录令牌起进程：WTSQueryUserToken 拿到的是 UAC 过滤后的 Medium 令牌，
    /// 它的 TokenLinkedToken 才是同一登录会话的完整令牌。同一登录会话是关键。mstscax 只对
    /// 「用户当前登录的那个会话」走子会话传输。
    /// </summary>
    private static string SpawnWithSessionToken(int session, string exe, string argText,
        out int pid, out string mode, out string il)
    {
        pid = 0;
        mode = "none";
        il = "?";

        IntPtr token;
        if (!WTSQueryUserToken(session, out token))
            return "query_user_token: " + LastError();
        try
        {
            IntPtr elevated = LinkedTokenOf(token);
            IntPtr source = elevated != IntPtr.Zero ? elevated : token;
            try
            {
                IntPtr primary;
                if (!DuplicateTokenEx(source, 0x02000000 /*MAXIMUM_ALLOWED*/, IntPtr.Zero, 2,
                        1 /*TokenPrimary*/, out primary))
                    return "duplicate_token: " + LastError();
                try
                {
                    return LaunchWithToken(primary, session, exe, argText, "SessionToken+CreateProcessAsUser",
                        out pid, out mode, out il);
                }
                finally { CloseHandle(primary); }
            }
            finally { if (elevated != IntPtr.Zero) CloseHandle(elevated); }
        }
        finally { CloseHandle(token); }
    }

    // 把「设会话 → 建环境块 → CreateProcessAsUser（失败退 CreateProcessWithTokenW）」这段共用出来
    private static string LaunchWithToken(IntPtr primary, int session, string exe, string argText,
        string modeName, out int pid, out string mode, out string il)
    {
        pid = 0;
        mode = modeName;
        il = null;
        Log("spawn: token session before=" + TokenSession(primary) + " want=" + session);
        if (!SetSession(primary, session))
            return "set_session(" + session + "): " + LastError();
        Log("spawn: token session after=" + TokenSession(primary));
        // 不碰完整性级别：要的就是令牌原本的完整性
        il = TokenIntegrity(primary);

        string cmdline = exe.IndexOf(' ') >= 0 ? "\"" + exe + "\"" : exe;
        if (argText.Length > 0) cmdline += " " + argText;

        IntPtr env;
        if (!CreateEnvironmentBlock(out env, primary, false)) env = IntPtr.Zero;

        StartupInfo si = new StartupInfo();
        si.cb = Marshal.SizeOf(typeof(StartupInfo));
        si.lpDesktop = @"winsta0\default";
        ProcessInfo pi;
        uint flags = 0x00000400 | 0x08000000;
        string cwd = SafeDir(exe);

        // 必须用 CreateProcessAsUser + SetSession：CreateProcessWithTokenW 走 seclogon，
        // 进程会落在调用方的会话里（服务 = session 0），子会话传输根本无从谈起。
        //
        // 先试 CREATE_BREAKAWAY_FROM_JOB：服务进程在 SCM 给的 job 里，job 若带 UI 限制，
        // 子进程连桌面交互都做不了，mstscax 的子会话传输也就起不来。job 不允许 breakaway 时
        // CreateProcessAsUser 返回 ERROR_ACCESS_DENIED，退回不带该标志的调用。
        bool created = CreateProcessAsUser(primary, null, cmdline, IntPtr.Zero, IntPtr.Zero, false,
            flags | 0x01000000, env, cwd, ref si, out pi);
        int first = created ? 0 : Marshal.GetLastWin32Error();
        if (!created)
        {
            Log("spawn: breakaway from job failed err=" + first + ", retry without");
            created = CreateProcessAsUser(primary, null, cmdline, IntPtr.Zero, IntPtr.Zero, false,
                flags, env, cwd, ref si, out pi);
        }
        if (!created)
        {
            int second = Marshal.GetLastWin32Error();
            mode = modeName.Replace("CreateProcessAsUser", "CreateProcessWithTokenW");
            created = CreateProcessWithTokenW(primary, 0, null, cmdline, flags, env, cwd, ref si, out pi);
            if (!created)
            {
                if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
                return "spawn_failed: " + LastError() + " (CreateProcessAsUser=" + second + ", breakaway=" + first + ")";
            }
        }
        pid = pi.dwProcessId;
        // 令牌会话设置成功不等于进程真的落在那个会话，落到别处就杀掉，宁可这次启动失败
        int realSession = SessionOfPid(pid);
        Log("spawn: pid=" + pid + " realSession=" + realSession + " requested=" + session);
        if (realSession >= 0 && realSession != session)
        {
            TerminateProcess(pi.hProcess, 1);
            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);
            return "session_mismatch: pid=" + pid + " real=" + realSession + " want=" + session;
        }
        if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        return null;
    }

    // 会话内的用户名/域：spawn-token 只给了 session id，LogonUser 还需要账户名
    private static bool SessionUser(int session, out string user, out string domain)
    {
        user = QuerySessionString(session, 5 /*WTSUserName*/);
        domain = QuerySessionString(session, 7 /*WTSDomainName*/);
        return !string.IsNullOrEmpty(user);
    }

    private static string QuerySessionString(int session, int infoClass)
    {
        IntPtr buffer;
        int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, session, infoClass, out buffer, out bytes)) return null;
        try { return buffer == IntPtr.Zero ? null : Marshal.PtrToStringUni(buffer); }
        finally { WTSFreeMemory(buffer); }
    }

    // 令牌里的会话 id：CreateProcessAsUser 用它决定进程落在哪个会话
    private static int TokenSession(IntPtr token)
    {
        IntPtr buffer = Marshal.AllocHGlobal(sizeof(int));
        try
        {
            int size;
            if (!GetTokenInformation(token, 12 /*TokenSessionId*/, buffer, sizeof(int), out size)) return -1;
            return Marshal.ReadInt32(buffer);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static string TokenIntegrity(IntPtr token)
    {
        int size;
        GetTokenInformation(token, 25 /*TokenIntegrityLevel*/, IntPtr.Zero, 0, out size);
        if (size <= 0) return "?";
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!GetTokenInformation(token, 25, buffer, size, out size)) return "?";
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            IntPtr countPtr = GetSidSubAuthorityCount(sid);
            if (countPtr == IntPtr.Zero) return "?";
            int count = Marshal.ReadByte(countPtr);
            IntPtr sub = GetSidSubAuthority(sid, (uint)(count - 1));
            if (sub == IntPtr.Zero) return "?";
            int level = Marshal.ReadInt32(sub);
            string name = level >= 0x4000 ? "System"
                : level >= 0x3000 ? "High"
                : level >= 0x2000 ? "Medium"
                : level >= 0x1000 ? "Low" : "Untrusted";
            return name + "(0x" + level.ToString("X") + ")";
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    // 服务是 SYSTEM，直接解 DPAPI 会按 SYSTEM 的 profile 找主密钥，必然失败；
    // 先冒充目标会话里的用户（同一登录会话，主密钥可见），解完立刻 revert。
    private static string DecryptDpapi(int session, string blobPath, string entropy, out string error)
    {
        error = null;
        byte[] blob;
        try { blob = File.ReadAllBytes(blobPath); }
        catch (Exception ex) { error = "read_blob: " + ex.Message; return null; }

        int pickedPid;
        IntPtr userToken = TokenFromSession(session, out pickedPid, 0x0002u | 0x0004u | 0x0008u);
        if (userToken == IntPtr.Zero) { error = "no_user_token: " + LastError(); return null; }

        byte[] entropyBytes = Encoding.UTF8.GetBytes(entropy);
        GCHandle blobPin = GCHandle.Alloc(blob, GCHandleType.Pinned);
        GCHandle entropyPin = GCHandle.Alloc(entropyBytes, GCHandleType.Pinned);
        try
        {
            if (!ImpersonateLoggedOnUser(userToken)) { error = "impersonate: " + LastError(); return null; }
            try
            {
                DataBlob inBlob = new DataBlob();
                inBlob.cbData = blob.Length;
                inBlob.pbData = blobPin.AddrOfPinnedObject();
                DataBlob entropyBlob = new DataBlob();
                entropyBlob.cbData = entropyBytes.Length;
                entropyBlob.pbData = entropyPin.AddrOfPinnedObject();
                DataBlob outBlob;
                IntPtr description;
                if (!CryptUnprotectData(ref inBlob, out description, ref entropyBlob, IntPtr.Zero, IntPtr.Zero,
                        0x00000001 /*CRYPTPROTECT_UI_FORBIDDEN*/, out outBlob))
                {
                    error = "crypt_unprotect: " + LastError();
                    return null;
                }
                try
                {
                    if (outBlob.cbData <= 0 || outBlob.pbData == IntPtr.Zero) return string.Empty;
                    byte[] plain = new byte[outBlob.cbData];
                    Marshal.Copy(outBlob.pbData, plain, 0, outBlob.cbData);
                    return Encoding.UTF8.GetString(plain);
                }
                finally { if (outBlob.pbData != IntPtr.Zero) LocalFree(outBlob.pbData); }
            }
            finally { RevertToSelf(); }
        }
        finally
        {
            blobPin.Free();
            entropyPin.Free();
            CloseHandle(userToken);
        }
    }

    // ---------- 投递核心（与 pcwork-spawn 验证过的逻辑一致） ----------
    private static string SpawnInSession(int session, int sourcePid, string exe, string argText, string il, out int pid, out string mode)
    {
        pid = 0;
        mode = "none";

        IntPtr userToken;
        if (sourcePid > 0)
        {
            // 显式指定来源进程（插件侧传 helper 的 pid）：避免在会话里随手挑到一个受限 token 的进程
            userToken = TokenOfProcess(sourcePid);
            if (userToken == IntPtr.Zero) return "open_token_of_pid(" + sourcePid + "): " + LastError();
            if (!IsUserToken(userToken))
            {
                CloseHandle(userToken);
                return "source_token_not_user: " + sourcePid;
            }
            Log("token: explicit source pid " + sourcePid);
        }
        else if (session >= 0)
        {
            int pickedPid;
            userToken = TokenFromSession(session, out pickedPid);
            if (userToken == IntPtr.Zero) return "no_user_process_in_session: " + LastError();
            // pickedPid=0 说明走的是 WTSQueryUserToken（没枚举到具体进程）
            Log(pickedPid > 0 ? "token: borrowed from pid " + pickedPid : "token: WTSQueryUserToken session " + session);
        }
        else
        {
            IntPtr self;
            if (!OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008, out self)) return "open_self_token: " + LastError();
            userToken = self;
        }

        IntPtr primary;
        if (!DuplicateTokenEx(userToken, 0x02000000, IntPtr.Zero, 2, 2, out primary))
        {
            CloseHandle(userToken);
            return "DuplicateTokenEx: " + LastError();
        }
        try
        {
            if (session >= 0 && !SetSession(primary, session))
                return "set_session(" + session + "): " + LastError();
            if (!SetIntegrity(primary, il))
                return "SetIntegrity(" + il + "): " + LastError();

            string cmdline = exe.IndexOf(' ') >= 0 ? "\"" + exe + "\"" : exe;
            if (argText.Length > 0) cmdline += " " + argText;

            IntPtr env;
            if (CreateEnvironmentBlock(out env, primary, false)) { }
            else env = IntPtr.Zero;

            StartupInfo si = new StartupInfo();
            si.cb = Marshal.SizeOf(typeof(StartupInfo));
            si.lpDesktop = @"winsta0\default";
            ProcessInfo pi;
            uint flags = 0x00000400 /*UNICODE_ENV*/ | 0x08000000 /*NO_WINDOW*/;
            string cwd = SafeDir(exe);

            mode = "CreateProcessAsUser";
            bool created = CreateProcessAsUser(primary, null, cmdline, IntPtr.Zero, IntPtr.Zero, false,
                flags, env, cwd, ref si, out pi);
            int first = Marshal.GetLastWin32Error();
            if (!created)
            {
                mode = "CreateProcessWithTokenW";
                created = CreateProcessWithTokenW(primary, 0, null, cmdline, flags, env, cwd, ref si, out pi);
                if (!created)
                    return "spawn_failed: " + LastError() + " (CreateProcessAsUser=" + first + ")";
            }
            pid = pi.dwProcessId;
            if (session >= 0)
            {
                int realSession = SessionOfPid(pid);
                Log("spawn: pid=" + pid + " realSession=" + realSession + " requested=" + session);
                if (realSession >= 0 && realSession != session)
                {
                    TerminateProcess(pi.hProcess, 1);
                    if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
                    CloseHandle(pi.hProcess);
                    CloseHandle(pi.hThread);
                    return "session_mismatch: pid=" + pid + " real=" + realSession + " want=" + session;
                }
            }
            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);
            return null;
        }
        finally
        {
            CloseHandle(primary);
            CloseHandle(userToken);
        }
    }

    private static string SafeDir(string exe)
    {
        try
        {
            if (exe.IndexOf('\\') < 0) return null;
            string dir = Path.GetDirectoryName(exe);
            return Directory.Exists(dir) ? dir : null;
        }
        catch { return null; }
    }

    private static IntPtr TokenFromSession(int session, out int pickedPid)
    {
        return TokenFromSession(session, out pickedPid, 0x0002u | 0x0008u);
    }

    private static IntPtr TokenFromSession(int session, out int pickedPid, uint accessMask)
    {
        pickedPid = 0;
        // 先问 WTS 要该会话登录用户的主令牌：LocalSystem 有 SeTcbPrivilege，这是唯一
        // 「按会话号取用户令牌」的官方通路。旧的 toolhelp 扫描不可靠。它取的是枚举到的
        // 第一个用户进程，那个令牌可能是受限/短命进程的，实测让 CreateProcessAsUser 在
        // 解析 winsta0\default 时返回 267（目录名称无效），同会话换成显式 pid 的令牌就正常。
        IntPtr wtsToken;
        if (WTSQueryUserToken(session, out wtsToken) && wtsToken != IntPtr.Zero)
            return wtsToken;
        IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002, 0);
        if (snapshot == IntPtr.Zero || snapshot.ToInt64() == -1) return IntPtr.Zero;
        ProcessEntry entry = new ProcessEntry();
        entry.dwSize = Marshal.SizeOf(typeof(ProcessEntry));
        IntPtr found = IntPtr.Zero;
        try
        {
            if (!Process32First(snapshot, ref entry)) return IntPtr.Zero;
            do
            {
                if (entry.th32ProcessID == Process.GetCurrentProcess().Id) continue;
                uint sid;
                if (!ProcessIdToSessionId((uint)entry.th32ProcessID, out sid) || sid != (uint)session) continue;
                IntPtr token = TokenOfProcess((int)entry.th32ProcessID, accessMask);
                if (token == IntPtr.Zero) continue;
                if (!IsUserToken(token)) { CloseHandle(token); continue; }
                found = token;
                pickedPid = (int)entry.th32ProcessID;
                break;
            }
            while (Process32Next(snapshot, ref entry));
        }
        finally { CloseHandle(snapshot); }
        return found;
    }

    private static IntPtr TokenOfProcess(int pid)
    {
        return TokenOfProcess(pid, 0x0002u | 0x0008u);
    }

    // accessMask 让调用方决定权限：冒充用户解 DPAPI 需要 TOKEN_IMPERSONATE(0x0004)。
    private static IntPtr TokenOfProcess(int pid, uint accessMask)
    {
        IntPtr process = OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return IntPtr.Zero;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, accessMask, out token)) return IntPtr.Zero;
            return token;
        }
        finally { CloseHandle(process); }
    }

    private static bool IsUserToken(IntPtr token)
    {
        string text = TokenUserSid(token);
        if (text == null) return false;
        return !(text == "S-1-5-18" || text == "S-1-5-19" || text == "S-1-5-20" ||
                 text == "S-1-5-90-0" || text == "S-1-5-96-0");
    }

    private static string TokenUserSid(IntPtr token)
    {
        int length;
        GetTokenInformation(token, 1, IntPtr.Zero, 0, out length);
        if (length <= 0) return null;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, 1, buffer, length, out length)) return null;
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            IntPtr text;
            if (!ConvertSidToStringSidW(sid, out text)) return null;
            try { return Marshal.PtrToStringUni(text); }
            finally { LocalFree(text); }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    // 令牌留在原会话时，CreateProcessAsUser 会把进程建到那个会话里，动作就跑到别的桌面上了。
    // 所以这里返回成败，调用方必须中止而不是继续创建进程。
    private static bool SetSession(IntPtr token, int session)
    {
        IntPtr buffer = Marshal.AllocHGlobal(sizeof(int));
        try
        {
            Marshal.WriteInt32(buffer, session);
            if (!SetTokenInformation(token, 12, buffer, sizeof(int)))
            {
                Log("SetTokenInformation(TokenSessionId) failed: " + LastError());
                return false;
            }
            return true;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    // 进程实际所在的会话；拿不到返回 -1（进程可能已经退出）
    private static int SessionOfPid(int pid)
    {
        uint sid;
        return ProcessIdToSessionId((uint)pid, out sid) ? (int)sid : -1;
    }

    private static bool SetIntegrity(IntPtr token, string il)
    {
        string sidText = il == "high" ? "S-1-16-12288" : il == "low" ? "S-1-16-4096" : "S-1-16-8192";
        IntPtr sid;
        if (!ConvertStringSidToSidW(sidText, out sid)) return false;
        try
        {
            int sidLen = GetLengthSid(sid);
            int structSize = IntPtr.Size == 4 ? 8 : 16;
            int labelSize = structSize + sidLen;
            IntPtr buffer = Marshal.AllocHGlobal(labelSize);
            try
            {
                CopyMemory(new IntPtr(buffer.ToInt64() + structSize), sid, sidLen);
                Marshal.WriteIntPtr(buffer, 0, new IntPtr(buffer.ToInt64() + structSize));
                Marshal.WriteInt32(buffer, IntPtr.Size, 0x00000020);
                return SetTokenInformation(token, 25, buffer, labelSize);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { LocalFree(sid); }
    }

    private static void EnablePrivileges()
    {
        string[] names = { "SeTcbPrivilege", "SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege",
                           "SeImpersonatePrivilege", "SeSecurityPrivilege" };
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0028, out token))
        { Log("priv: OpenProcessToken failed: " + LastError()); return; }
        foreach (string name in names)
        {
            Luid luid;
            if (!LookupPrivilegeValue(null, name, out luid)) continue;
            TokenPrivileges tp = new TokenPrivileges();
            tp.PrivilegeCount = 1;
            tp.Luid = luid;
            tp.Attributes = 0x2;
            bool ok = AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
            int err = Marshal.GetLastWin32Error();
            Log("priv: " + name + " -> " + (ok && err == 0 ? "enabled" : "unavailable (" + err + ")"));
        }
        CloseHandle(token);
    }

    // ---------- 管道 IO ----------
    /// <summary>
    /// 读一行请求。用 PeekNamedPipe 轮询而不是阻塞 ReadFile：连上来却不说话的客户端
    /// 会把服务永久钉在这条连接上（连 SCM 的 STOP 都跟着收不了），所以这里既要看停止
    /// 信号，也要有超时把死连接丢掉。
    /// </summary>
    private static string ReadLine(IntPtr pipe, int max)
    {
        MemoryStream ms = new MemoryStream();
        byte[] buf = new byte[4096];
        int deadline = Environment.TickCount + 30000;
        bool done = false;
        while (!done && ms.Length < max)
        {
            if (_stopEvent.WaitOne(0)) return null;
            int available = 0;
            if (!PeekNamedPipe(pipe, IntPtr.Zero, 0, IntPtr.Zero, ref available, IntPtr.Zero)) return null;
            if (available <= 0)
            {
                if (Environment.TickCount > deadline)
                {
                    Log("pipe: request timeout, drop connection");
                    return null;
                }
                Thread.Sleep(20);
                continue;
            }
            int read;
            int want = available < buf.Length ? available : buf.Length;
            if (!ReadFile(pipe, buf, want, out read, IntPtr.Zero) || read == 0) return null;
            for (int i = 0; i < read; i++)
            {
                if (buf[i] == (byte)'\n') { done = true; break; }
                ms.WriteByte(buf[i]);
            }
        }
        if (ms.Length == 0) return null;
        byte[] bytes = ms.ToArray();
        int len = bytes.Length;
        if (len > 0 && bytes[len - 1] == (byte)'\r') len--;
        return Encoding.UTF8.GetString(bytes, 0, len);
    }

    private static void WriteLine(IntPtr pipe, string text)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(text + "\n");
        int written;
        WriteFile(pipe, bytes, bytes.Length, out written, IntPtr.Zero);
    }

    // 客户端：一条连接一个请求
    private static string CallPipe(string request, int timeoutMs)
    {
        IntPtr pipe = CreateFileW(@"\\.\pipe\" + PipeName, 0xC0000000 /*GENERIC_READ|WRITE*/, 0,
            IntPtr.Zero, 3 /*OPEN_EXISTING*/, 0, IntPtr.Zero);
        if (pipe == InvalidHandle) throw new Exception("connect failed: " + LastError());
        try
        {
            NoteClient(pipe);
            WriteLine(pipe, request);
            FlushFileBuffers(pipe);
            return ReadLine(pipe, 65536) ?? "";
        }
        finally { CloseHandle(pipe); }
    }

    private static string ClientSidOfHandle(IntPtr pipe)
    {
        uint pid;
        if (!GetNamedPipeClientProcessId(pipe, out pid)) return null;
        IntPtr process = OpenProcess(0x1000, false, (int)pid);
        if (process == IntPtr.Zero) return null;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 0x0008, out token)) return null;
            try { return TokenUserSid(token); }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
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