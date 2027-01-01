// 安装与卸载：复制二进制、创建服务、备份回滚、清理注册项。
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
    // 远程会话帧率上限：值缺失时 Windows 按 30fps 合成，15ms 即 60fps（KB 2885213）。
    private const string WinStationsKey = @"SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations";
    private const string FrameRateValue = "DWMFRAMEINTERVAL";
    private const int FrameRateTargetMs = 15;
    // 只有安装器自己新建了这个值才写标记，卸载据此还原；用户原有的设置不碰。
    private static string FrameRateMarker
    {
        get { return Path.Combine(DataDir, "frame-rate-created.txt"); }
    }
    private const string TerminalServerKey = @"SYSTEM\CurrentControlSet\Control\Terminal Server";
    private const string TermServiceKey = @"SYSTEM\CurrentControlSet\Services\TermService";
    private static string SystemSettingsBackupPath
    {
        get { return Path.Combine(DataDir, "system-settings-backup.json"); }
    }

    // ---------- 安装 ----------
    private static int Install(bool frameRateBoost)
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

            // 恢复策略：进程被原生层打断时（事件 7034）由 SCM 按 5s / 10s / 30s 拉起，不必等用户再拉一次 UAC。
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
            // 帧率上限同样只影响画面节奏：写不进去不影响装好的服务。
            log.SoftStep("configure_frame_rate", () => ConfigureFrameRate(frameRateBoost, backup));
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
        public bool FrameRateCreated;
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

        if (backup.FrameRateCreated)
        {
            try
            {
                using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(WinStationsKey, true))
                {
                    if (key != null) key.DeleteValue(FrameRateValue, false);
                }
                if (File.Exists(FrameRateMarker)) File.Delete(FrameRateMarker);
            }
            catch (Exception ex)
            {
                result.Ok = false;
                Log("rollback: remove frame rate value failed: " + ex.Message);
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
        BackupChildSessionSettings();
        using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
            TerminalServerKey, true))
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

    // 帧率上限：用户勾选时才写，已有值保持原样。
    private static void ConfigureFrameRate(bool want, InstallBackup backup)
    {
        if (!want) return;
        using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(WinStationsKey, true))
        {
            if (key == null) throw new Exception("找不到 WinStations 注册表键");
            // 已有设置由用户或组策略决定，安装器不覆盖。
            if (key.GetValue(FrameRateValue) != null) return;
            key.SetValue(FrameRateValue, FrameRateTargetMs, Microsoft.Win32.RegistryValueKind.DWord);
            try
            {
                File.WriteAllText(FrameRateMarker, FrameRateTargetMs.ToString());
            }
            catch
            {
                // 没有标记就还原不了，宁可不改。
                key.DeleteValue(FrameRateValue, false);
                throw;
            }
            backup.FrameRateCreated = true;
        }
    }

    // 只在首次安装时记录原值：重装或升级时备份已存在，不能把 PCWork 自己写的值当成原值。
    private static void BackupChildSessionSettings()
    {
        if (File.Exists(SystemSettingsBackupPath)) return;
        string enable, deny, start;
        using (Microsoft.Win32.RegistryKey ts = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(TerminalServerKey, false))
        {
            if (ts == null) throw new Exception("找不到 Terminal Server 注册表键");
            enable = ReadDwordText(ts, "fEnableChildSessions");
            deny = ReadDwordText(ts, "fDenyTSConnections");
        }
        using (Microsoft.Win32.RegistryKey svc = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(TermServiceKey, false))
        {
            if (svc == null) throw new Exception("找不到 TermService 服务注册表键");
            start = ReadDwordText(svc, "Start");
        }
        string json = "{\"fEnableChildSessions\":" + JsonStr(enable) +
            ",\"fDenyTSConnections\":" + JsonStr(deny) +
            ",\"termServiceStart\":" + JsonStr(start) + "}";
        Directory.CreateDirectory(DataDir);
        File.WriteAllText(SystemSettingsBackupPath, json, new UTF8Encoding(false));
    }

    private static string ReadDwordText(Microsoft.Win32.RegistryKey key, string name)
    {
        object value = key.GetValue(name, null);
        return value == null ? "missing" : Convert.ToInt32(value).ToString();
    }

    private static void RestoreValueIfUnchanged(Microsoft.Win32.RegistryKey key, string name,
        string pcworkValue, string savedText, ref bool keptChanged)
    {
        if (string.IsNullOrEmpty(savedText)) throw new Exception("备份缺少字段 " + name);
        if (ReadDwordText(key, name) != pcworkValue)
        {
            keptChanged = true;
            return;
        }
        if (string.Equals(savedText, "missing", StringComparison.Ordinal))
            key.DeleteValue(name, false);
        else
            key.SetValue(name, int.Parse(savedText), Microsoft.Win32.RegistryValueKind.DWord);
    }

    // 只还原有首次备份、且当前值仍是安装器写入值的项；不动 TermService 运行状态，不强停远程桌面。
    private static bool RestoreChildSessions(out string detail)
    {
        if (!File.Exists(SystemSettingsBackupPath))
        {
            detail = "kept (no install backup)";
            return true;
        }
        string json = File.ReadAllText(SystemSettingsBackupPath, Encoding.UTF8);
        string enable = JsonField(json, "fEnableChildSessions");
        string deny = JsonField(json, "fDenyTSConnections");
        string start = JsonField(json, "termServiceStart");
        bool keptChanged = false;
        using (Microsoft.Win32.RegistryKey ts = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(TerminalServerKey, true))
        {
            if (ts == null) throw new Exception("找不到 Terminal Server 注册表键");
            RestoreValueIfUnchanged(ts, "fEnableChildSessions", "1", enable, ref keptChanged);
            RestoreValueIfUnchanged(ts, "fDenyTSConnections", "0", deny, ref keptChanged);
        }
        using (Microsoft.Win32.RegistryKey svc = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(TermServiceKey, true))
        {
            if (svc == null) throw new Exception("找不到 TermService 服务注册表键");
            RestoreValueIfUnchanged(svc, "Start", "2", start, ref keptChanged);
        }
        File.Delete(SystemSettingsBackupPath);
        detail = keptChanged ? "partially restored (modified after install)" : "restored from install backup";
        return true;
    }

    // 卸载时只还原安装器自己新建的值；值被改成别的说明它被改过，保留。
    private static bool RestoreFrameRate()
    {
        try
        {
            if (!File.Exists(FrameRateMarker)) return true;
            using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(WinStationsKey, true))
            {
                if (key != null)
                {
                    object current = key.GetValue(FrameRateValue);
                    if (current != null && Convert.ToInt32(current) == FrameRateTargetMs)
                        key.DeleteValue(FrameRateValue, false);
                }
            }
            File.Delete(FrameRateMarker);
            return true;
        }
        catch { return false; }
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
    private static int Uninstall(string resultPath)
    {
        List<string[]> steps = new List<string[]>();
        bool ok = true;

        ok &= Check(steps, "elevated", delegate() { RequireElevated(); return true; });

        if (ServiceExists())
        {
            TryQuiet(() => RunSc("stop " + ServiceName));
            WaitServiceState("STOPPED", 6000);
            ok &= Check(steps, "service stopped", () => WaitServiceState("STOPPED", 2000));
        }
        else
        {
            AddStep(steps, "service stopped", true, "not installed");
        }

        TryQuiet(() => RunSc("delete " + ServiceName));
        Thread.Sleep(500);
        bool gone;
        string q;
        gone = Sc("query " + ServiceName, out q) == 1060;
        AddStep(steps, "service object gone", gone, gone ? "1060" : q.Trim());
        if (!gone) ok = false;

        // 残留进程
        int remaining = KillServiceProcesses();
        AddStep(steps, "service process gone", remaining == 0, remaining == 0 ? "0" : remaining + " still running");
        if (remaining != 0) ok = false;

        // 管道应已关闭
        ok &= Check(steps, "pipe closed", delegate()
        {
            try { CallPipe("{\"op\":\"ping\"}", 800); return false; }
            catch { return true; }
        });

        // 数据目录
        ok &= Check(steps, "local dumps registry removed", () => RemoveLocalDumps());

        bool frameRateRestored = RestoreFrameRate();
        AddStep(steps, "frame rate registry restored", frameRateRestored, "");
        if (!frameRateRestored) ok = false;

        string childDetail;
        bool childSettingsRestored;
        try { childSettingsRestored = RestoreChildSessions(out childDetail); }
        catch (Exception ex) { childSettingsRestored = false; childDetail = ex.Message; }
        AddStep(steps, "child session settings", childSettingsRestored, childDetail);
        if (!childSettingsRestored) ok = false;

        for (int attempt = 0; attempt < 3 && Directory.Exists(DataDir); attempt++)
        {
            if (attempt > 0) Thread.Sleep(500);
            TryQuiet(() => { if (Directory.Exists(DataDir)) Directory.Delete(DataDir, true); });
        }
        bool dirGone = !Directory.Exists(DataDir);
        AddStep(steps, "data dir removed", dirGone, DataDir);
        if (!dirGone) ok = false;

        Console.WriteLine("uninstall checklist:");
        foreach (string[] step in steps)
            Console.WriteLine("  " + (step[1] == "true" ? "OK    " : "WARN  ") + step[0] +
                (string.IsNullOrEmpty(step[2]) ? "" : " (" + step[2] + ")"));
        Console.WriteLine(ok ? "exit 0  clean" : "exit 1  incomplete");
        if (!string.IsNullOrEmpty(resultPath))
        {
            try { WriteUninstallResult(resultPath, ok, steps); }
            catch (Exception ex)
            {
                Console.WriteLine("write result file failed: " + ex.Message);
                return 1;
            }
        }
        return ok ? 0 : 1;
    }

    private static void AddStep(List<string[]> steps, string name, bool passed, string detail)
    {
        steps.Add(new string[] { name, passed ? "true" : "false", detail ?? "" });
    }

    // 接 Func<bool> 而不是 Action：返回值代表实际检查结果，不能丢掉 false 报 OK。
    private static bool Check(List<string[]> steps, string name, Func<bool> check)
    {
        try
        {
            bool passed = check();
            AddStep(steps, name, passed, passed ? "" : "check failed");
            return passed;
        }
        catch (Exception ex)
        {
            AddStep(steps, name, false, ex.Message);
            return false;
        }
    }

    private static void WriteUninstallResult(string resultPath, bool ok, List<string[]> steps)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"ok\":").Append(ok ? "true" : "false");
        sb.Append(",\"version\":").Append(JsonStr(Version));
        sb.Append(",\"steps\":[");
        for (int i = 0; i < steps.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append("{\"name\":").Append(JsonStr(steps[i][0]))
                .Append(",\"ok\":").Append(steps[i][1])
                .Append(",\"detail\":").Append(JsonStr(steps[i][2])).Append('}');
        }
        sb.Append("],\"finishedAt\":").Append(JsonStr(DateTime.Now.ToString("yyyy-MM-ddTHH:mm:ss"))).Append('}');
        string fullPath = Path.GetFullPath(resultPath);
        string parent = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        File.WriteAllText(fullPath, sb.ToString(), new UTF8Encoding(false));
    }

    private static int KillServiceProcesses()
    {
        int selfId = Process.GetCurrentProcess().Id;
        foreach (Process p in Process.GetProcessesByName("pcwork-launch"))
        {
            try { if (p.Id != selfId) { p.Kill(); p.WaitForExit(3000); } }
            catch { }
            finally { p.Dispose(); }
        }
        Thread.Sleep(300);
        int remaining = 0;
        foreach (Process p in Process.GetProcessesByName("pcwork-launch"))
        {
            try { if (p.Id != selfId) remaining++; }
            catch { }
            finally { p.Dispose(); }
        }
        return remaining;
    }
}
