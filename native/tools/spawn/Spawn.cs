// pcwork-spawn.exe：以指定 Windows 会话 + 指定完整性级别启动一个进程。
//
// 用途：PCWork 的独立桌面（child session）里登录 token 是 Low 完整性级别，
// 导致 packaged/MSIX 应用（计算器、记事本…）无法启动，explorer 起不来，
// 系统对话框也开不了。本工具由 SYSTEM 权限的调度任务拉起（拥有 SeTcbPrivilege），
// 于是能把该会话的用户 token 提升到 Medium 再投递进程：等价于「一次提权，之后随便用」。
//
// 用法：
//   pcwork-spawn --session <id> --exe <绝对路径> [--args "<命令行>"] [--il medium|high|low] [--log <文件>]
//
// 设计约束：
//   * 只做事，不做策略：参数原样透传，日志一行一步，便于事后追责。
//   * 失败优先回退出码与 Win32 错误码，不吞异常。
//   * 不需要密码：token 取自 WTSQueryUserToken（要求 SeTcbPrivilege）。

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class Spawn
{
    private const int TokenSessionId = 12;
    private const int TokenIntegrityLevel = 25;
    private const int SecurityImpersonation = 2;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const uint SePrivilegeEnabled = 0x00000002;

    private static string _logPath;

    // ---------- 入口 ----------
    private static int Main(string[] args)
    {
        try
        {
            string sessionText = Value(args, "--session");
            string exe = Value(args, "--exe");
            string argText = Value(args, "--args") ?? string.Empty;
            string il = (Value(args, "--il") ?? "medium").ToLowerInvariant();
            _logPath = Value(args, "--log");
            if (exe == null) return Fail("need --exe (session optional when borrowing a token)", 2);

            int session = sessionText == null ? -1 : int.Parse(sessionText);
            Log("spawn: session=" + session + " il=" + il + " exe=" + exe + " args=" + argText);

            EnablePrivileges();

            // 取源 token 有两条路：
            //   --pid <n>  直接借指定进程的 token（调试用）
            //   默认      在目标会话里挑一个「普通用户」进程借它的 token
            //     （WTSQueryUserToken 在本机实测返回 ERROR_ACCESS_DENIED，故不走那条）
            string pidText = Value(args, "--pid");
            bool selfToken = Array.IndexOf(args, "--self") >= 0;
            IntPtr userToken = IntPtr.Zero;
            if (selfToken)
            {
                // 借自己的 token：调用者就是目标用户（例如插件跑在用户桌面会话里）
                IntPtr procToken;
                if (!OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008, out procToken))
                    return Fail("OpenProcessToken(self) failed: " + LastError(), 3);
                userToken = procToken;
                Log("token: borrowed from self");
            }
            else if (pidText != null)
            {
                userToken = TokenOfProcess(int.Parse(pidText));
                if (userToken == IntPtr.Zero) return Fail("open token of pid " + pidText + " failed: " + LastError(), 3);
                Log("token: borrowed from pid " + pidText);
            }
            else
            {
                int sourcePid;
                userToken = TokenFromSession(session, out sourcePid);
                if (userToken == IntPtr.Zero) return Fail("no user process found in session " + session + ": " + LastError(), 3);
                Log("token: borrowed from pid " + sourcePid + " in session " + session);
            }

            IntPtr primary;
            if (!DuplicateTokenEx(userToken, 0x02000000 /*MAXIMUM_ALLOWED*/, IntPtr.Zero,
                    SecurityImpersonation, 2 /*TokenPrimary*/, out primary))
                return Fail("DuplicateTokenEx failed: " + LastError(), 4);

            // 会话号：给了 --session 才改（借来的 token 本身就在目标会话时通常不用改）
            if (session >= 0)
            {
                SetSession(primary, session);
            }
            else
            {
                Log("token: session kept as-is");
            }




            // 完整性级别：这是关键一步：会话原始 token 是 Low，提到 Medium 才有 explorer/打包应用
            if (!SetIntegrity(primary, il)) return Fail("SetIntegrity(" + il + ") failed: " + LastError(), 5);
            Log("token: integrity = " + il + " ok");

            // 命令行：CreateProcessAsUser 需要可写缓冲区
            string cmdline = Quote(exe) + (argText.Length > 0 ? " " + argText : string.Empty);

            IntPtr env;
            StringBuilder envLog = new StringBuilder();
            if (CreateEnvironmentBlock(out env, primary, false)) envLog.Append("env ok");
            else { env = IntPtr.Zero; envLog.Append("env skipped: " + LastError()); }
            Log("environment: " + envLog);

            StartupInfo si = new StartupInfo();
            si.cb = Marshal.SizeOf(typeof(StartupInfo));
            si.lpDesktop = @"winsta0\default";
            ProcessInfo pi;
            uint flags = CreateUnicodeEnvironment | CreateNoWindow;
            string cwd = Path.GetDirectoryName(exe);
            string mode = "CreateProcessAsUser";
            bool created = CreateProcessAsUser(primary, null, cmdline, IntPtr.Zero, IntPtr.Zero, false,
                flags, env, cwd, ref si, out pi);
            int firstError = Marshal.GetLastWin32Error();
            if (!created)
            {
                // 1314 = 缺少 SeAssignPrimaryTokenPrivilege；换 CreateProcessWithTokenW（只需 SeImpersonate）
                Log("warn: CreateProcessAsUser failed (" + firstError + "), trying CreateProcessWithTokenW");
                mode = "CreateProcessWithTokenW";
                created = CreateProcessWithTokenW(primary, 0, null, cmdline, flags, env, cwd, ref si, out pi);
                if (!created)
                    return Fail("CreateProcessWithTokenW failed: " + LastError() + " (first=" + firstError + ") cmdline=" + cmdline, 6);
            }

            Log("spawned pid=" + pi.dwProcessId + " tid=" + pi.dwThreadId + " via " + mode);
            if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);
            CloseHandle(primary);
            CloseHandle(userToken);
            return 0;
        }
        catch (Exception ex)
        {
            Log("exception: " + ex);
            return Fail(ex.Message, 9);
        }
    }

    private static void SetSession(IntPtr token, int session)
    {
        IntPtr buffer = Marshal.AllocHGlobal(sizeof(int));
        try
        {
            Marshal.WriteInt32(buffer, session);
            if (!SetTokenInformation(token, TokenSessionId, buffer, sizeof(int)))
                Log("warn: SetTokenInformation(TokenSessionId) failed: " + LastError());
            else
                Log("token: session id = " + session + " ok");
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // ---------- 取源 token ----------
    // 借一个已存在进程的 token：SYSTEM 有权打开任意进程的 token，
    // 再改会话号与完整性级别即可得到「目标会话里的普通用户进程」。
    private static IntPtr TokenOfProcess(int pid)
    {
        IntPtr process = OpenProcess(0x1000 /*PROCESS_QUERY_LIMITED_INFORMATION*/, false, pid);
        if (process == IntPtr.Zero) return IntPtr.Zero;
        try
        {
            IntPtr token;
            // 跨进程只能获取到 DUPLICATE|QUERY（要 ASSIGN_PRIMARY 会被拒 5）；投递改走 CreateProcessWithTokenW
            if (!OpenProcessToken(process, 0x0002 | 0x0008 /*DUPLICATE|QUERY*/, out token)) return IntPtr.Zero;
            return token;
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static IntPtr TokenFromSession(int session, out int pickedPid)
    {
        pickedPid = 0;
        IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002 /*TH32CS_SNAPPROCESS*/, 0);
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
                IntPtr token = TokenOfProcess((int)entry.th32ProcessID);
                if (token == IntPtr.Zero) continue;
                if (!IsUserToken(token))
                {
                    CloseHandle(token);
                    continue;
                }
                found = token;
                pickedPid = (int)entry.th32ProcessID;
                break;
            }
            while (Process32Next(snapshot, ref entry));
        }
        finally
        {
            CloseHandle(snapshot);
        }
        return found;
    }

    // 只接受普通用户 token：排除 SYSTEM / LOCAL SERVICE / NETWORK SERVICE / 其它服务 SID
    private static bool IsUserToken(IntPtr token)
    {
        string sidText = TokenUserSid(token);
        if (sidText == null) return false;
        return !(sidText == "S-1-5-18" || sidText == "S-1-5-19" || sidText == "S-1-5-20" ||
                 sidText == "S-1-5-90-0" || sidText == "S-1-5-96-0");
    }

    private static string TokenUserSid(IntPtr token)
    {
        int length;
        GetTokenInformation(token, 1 /*TokenUser*/, IntPtr.Zero, 0, out length);
        if (length <= 0) return null;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, 1, buffer, length, out length)) return null;
            IntPtr sid = Marshal.ReadIntPtr(buffer);
            IntPtr text;
            if (!ConvertSidToStringSidW(sid, out text)) return null;
            try
            {
                return Marshal.PtrToStringUni(text);
            }
            finally
            {
                LocalFree(text);
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // ---------- 完整性级别 ----------
    private static bool SetIntegrity(IntPtr token, string il)
    {
        string sidText = il == "high" ? "S-1-16-12288" : il == "low" ? "S-1-16-4096" : "S-1-16-8192";
        IntPtr sid;
        if (!ConvertStringSidToSidW(sidText, out sid)) return false;
        try
        {
            int sidLen = GetLengthSid(sid);
            // TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES Label; }
            //   SID_AND_ATTRIBUTES { PSID Sid; DWORD Attributes; } ：指针 8 字节（x64）+ 4 字节 + 对齐
            // SID 本体要放在结构之后，Label.Sid 指向它，这才是合法布局（否则 1337 无效 SID 结构）
            int structSize = IntPtr.Size + 8; // 16（x64）/ 12→对齐到 16；x86 下为 8
            if (IntPtr.Size == 4) structSize = 8;
            int labelSize = structSize + sidLen;
            IntPtr buffer = Marshal.AllocHGlobal(labelSize);
            try
            {
                CopyMemory(new IntPtr(buffer.ToInt64() + structSize), sid, sidLen);
                Marshal.WriteIntPtr(buffer, 0, new IntPtr(buffer.ToInt64() + structSize));
                Marshal.WriteInt32(buffer, IntPtr.Size, 0x00000020 /*SE_GROUP_INTEGRITY*/);
                return SetTokenInformation(token, TokenIntegrityLevel, buffer, labelSize);
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        finally
        {
            LocalFree(sid);
        }
    }

    // ---------- 特权 ----------
    private static void EnablePrivileges()
    {
        string[] names = { "SeTcbPrivilege", "SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege" };
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0028 /*QUERY|ADJUST*/, out token)) { Log("priv: OpenProcessToken failed: " + LastError()); return; }
        foreach (string name in names)
        {
            Luid luid;
            if (!LookupPrivilegeValue(null, name, out luid)) { Log("priv: " + name + " lookup failed: " + LastError()); continue; }
            TokenPrivileges tp = new TokenPrivileges();
            tp.PrivilegeCount = 1;
            tp.Luid = luid;
            tp.Attributes = SePrivilegeEnabled;
            bool ok = AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
            int err = Marshal.GetLastWin32Error();
            Log("priv: " + name + " -> " + (ok && err == 0 ? "enabled" : "failed: " + new Win32Exception(err).Message));
        }
        DumpPrivilegeState(token);
        CloseHandle(token);
    }

    private static void DumpPrivilegeState(IntPtr token)
    {
        int length;
        GetTokenInformation(token, 3, IntPtr.Zero, 0, out length);
        if (length <= 0) { Log("priv-dump: size query failed: " + LastError()); return; }
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            if (!GetTokenInformation(token, 3, buffer, length, out length)) { Log("priv-dump: query failed: " + LastError()); return; }
            int count = Marshal.ReadInt32(buffer);
            for (int i = 0; i < count; i++)
            {
                IntPtr at = new IntPtr(buffer.ToInt64() + 4 + i * 12);
                Luid luid = new Luid();
                luid.LowPart = (uint)Marshal.ReadInt32(at);
                luid.HighPart = Marshal.ReadInt32(at, 4);
                uint attrs = (uint)Marshal.ReadInt32(at, 8);
                if ((attrs & 0x2) == 0) continue;
                StringBuilder name = new StringBuilder(64);
                int size = 64;
                if (!LookupPrivilegeName(null, ref luid, name, ref size)) continue;
                string n = name.ToString();
                if (n == "SeTcbPrivilege" || n == "SeAssignPrimaryTokenPrivilege" || n == "SeIncreaseQuotaPrivilege" || n == "SeImpersonatePrivilege")
                    Log("priv-dump: " + n + " ENABLED");
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    // ---------- 工具 ----------
    private static string Value(string[] args, string key)
    {
        for (int i = 0; i < args.Length - 1; i++)
            if (string.Equals(args[i], key, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return null;
    }

    private static string Quote(string path)
    {
        return path.IndexOf(' ') >= 0 ? "\"" + path + "\"" : path;
    }

    private static string LastError()
    {
        int code = Marshal.GetLastWin32Error();
        return code + " (" + new Win32Exception(code).Message + ")";
    }

    private static void Log(string line)
    {
        if (string.IsNullOrEmpty(_logPath)) return;
        try
        {
            File.AppendAllText(_logPath, DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + Environment.NewLine, Encoding.UTF8);
        }
        catch
        {
            // 日志失败不影响主流程
        }
    }

    private static int Fail(string message, int code)
    {
        Log("error: " + message);
        return code;
    }

    // ---------- P/Invoke ----------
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

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivileges newState,
        int bufferLength, IntPtr previousState, IntPtr returnLength);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LookupPrivilegeName(string system, ref Luid luid, StringBuilder name, ref int size);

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
}