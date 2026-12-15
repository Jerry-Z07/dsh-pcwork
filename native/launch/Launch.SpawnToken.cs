// spawn-token：用密码换完整令牌，再投递到目标会话。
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
    // ---------- spawn-token：用密码换完整令牌，再投递到目标会话 ----------
    //
    // 为什么必须这么做：WTSQueryUserToken 在本机实测返回的是过滤后的 Medium 令牌
    // （elevation=limited、elevationType=limited），而子会话的 RDP 控件在 Medium 下会
    // 静默忽略 ConnectToChildSession 属性，退化成 TCP 连 127.0.0.1:3389 被系统拦掉
    // （RDPClient 事件 226 TcpEventConnectionTimeout + 断开码 516，LocalSessionManager 无事件）。
    // LogonUser 获取到的是未过滤的完整令牌，管理员账户即 High，控件才会走子会话传输通道。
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
    /// 后备方式：用调用方提供的密码换取令牌（LogonUser → 链接令牌 → 主令牌）。注意这会在一个**新的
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
    /// 用目标会话自己的登录令牌起进程：WTSQueryUserToken 获取到的是 UAC 过滤后的 Medium 令牌，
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

    // 进程实际所在的会话；无法获取返回 -1（进程可能已经退出）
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
}
