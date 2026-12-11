// 安全桌面辅助进程：会话监控、consent 进程查找、启动与停止 helper。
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

    // helper 被杀后没有进程再写结果文件，等结果的客户端会一直等到超时；这里补写失败结果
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
}
