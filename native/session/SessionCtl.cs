// 子会话控制台：给宿主（Node）一个不依赖侧车进程的查询/注销入口。
//
// 侧车正常退出时会自己注销子会话（见 Sidecar.cs ShutdownSession），这个工具只做兜底：
//   1) 侧车被强杀或崩溃时，子会话会留在 Disc 状态，占掉「全局唯一一个子会话」的名额；
//   2) open 之前先问一句名额是不是被别的程序（远程控制软件等）占着，避免把它顶掉。
// 只碰两个 WTS 调用：读 WTSGetChildSessionId、按会话号 WTSLogoffSession。
// 输出永远是一行 JSON，宿主解析 stdout 即可。
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class SessionCtl
{
    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSIsChildSessionsEnabled(out bool enabled);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSGetChildSessionId(out uint sessionId);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSLogoffSession(IntPtr server, uint sessionId, bool wait);

    // 名额上有号还不够：登记表里查得见的才是「有程序开着会话」，查不见的是注销不掉的残留。
    // 两种情况的处置完全不同（等对方 / 只有重启能清），所以要额外读一次会话表与连接状态。
    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version,
        out IntPtr sessions, out int count);

    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool WTSQuerySessionInformationW(IntPtr server, uint sessionId, int infoClass,
        out IntPtr buffer, out int bytesReturned);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr memory);

    private const int WTSUserName = 5;
    private const int WTSDomainName = 7;
    private const int WTSConnectState = 8;

    // 令牌完整性级别：宿主用它决定「本地直起」还是「服务投递」。
    // 实测只有 Medium(0x2000) 的侧车能建出子会话：Low 拿不到传输，High 也拿不到。
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int needed);

    // 诊断用：把强制标签 SID 原样打出来，免得我自己解析错位还当成事实
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr mem);

    private static int Main(string[] args)
    {
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }

        string cmd = args.Length > 0 ? args[0] : "status";
        if (cmd == "status")
        {
            Emit(StatusJson());
            return 0;
        }
        if (cmd == "diag")
        {
            Emit(DiagJson());
            return 0;
        }
        if (cmd == "logoff")
        {
            return Logoff(args);
        }
        if (cmd == "token")
        {
            Emit("{\"ok\":true,\"il\":\"" + TokenIntegrity() + "\",\"sid\":\"" + IntegritySid()
                + "\",\"elevated\":" + Bool(TokenElevated()) + "}");
            return 0;
        }
        Emit("{\"ok\":false,\"error\":\"unknown command: " + cmd + "\"}");
        return 2;
    }

    private static int Logoff(string[] args)
    {
        int waitMs = ParseInt(Arg(args, "--wait-ms", "8000"), 8000);
        uint current;
        if (!WTSGetChildSessionId(out current)) current = 0;

        bool any = Has(args, "--any");
        uint target;
        if (any)
        {
            target = current;
        }
        else
        {
            string expect = Arg(args, "--expect", null);
            if (expect == null)
            {
                Emit("{\"ok\":false,\"error\":\"logoff requires --expect <sessionId> or --any\"}");
                return 2;
            }
            if (!uint.TryParse(expect, out target))
            {
                Emit("{\"ok\":false,\"error\":\"--expect is not a session id: " + expect + "\"}");
                return 2;
            }
        }

        // 名额已经空出来、或当前会话不是调用方要求的那个：什么都不做。
        // 后一种情况是故意的。宿主记的是自己会话号，别的程序换过名额后不能去注销它。
        if (target == 0 || current == 0 || target != current)
        {
            Emit("{\"ok\":true,\"skipped\":true,\"childSessionId\":" + current +
                 ",\"targetSessionId\":" + target + ",\"loggedOff\":false,\"remaining\":" + current + "}");
            return 0;
        }

        bool requested = WTSLogoffSession(IntPtr.Zero, target, false);
        int err = Marshal.GetLastWin32Error();
        uint remaining = current;
        long deadline = Environment.TickCount + Math.Max(0, waitMs);
        while (Environment.TickCount < deadline)
        {
            if (!WTSGetChildSessionId(out remaining) || remaining == 0)
            {
                remaining = 0;
                break;
            }
            Thread.Sleep(100);
        }

        Emit("{\"ok\":true,\"skipped\":false,\"childSessionId\":" + current +
             ",\"targetSessionId\":" + target + ",\"loggedOff\":" + Bool(remaining == 0) +
             ",\"logoffCall\":" + Bool(requested) + ",\"win32Error\":" + err +
             ",\"remaining\":" + remaining + "}");
        return 0;
    }

    /**
     * 幽灵残留的现场：名额上有个号，会话表里却查不到它，注销调用也清不掉。
     * 把整张会话表列出来，再把这个号的每一项查询与 Win32 错误码一并打出去。
     * 单看「查不见」判断不出成因，攒几次现场才可能找到免重启的清理办法。
     */
    private static string DiagJson()
    {
        bool enabled;
        bool supported = WTSIsChildSessionsEnabled(out enabled);
        uint sessionId;
        if (!WTSGetChildSessionId(out sessionId)) sessionId = 0;

        StringBuilder sessions = new StringBuilder("[");
        bool enumerated = false;
        int enumError = 0;
        IntPtr buffer;
        int count;
        if (WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out buffer, out count))
        {
            enumerated = true;
            try
            {
                int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                for (int i = 0; i < count; i += 1)
                {
                    IntPtr item = new IntPtr(buffer.ToInt64() + i * size);
                    WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(item, typeof(WTS_SESSION_INFO));
                    if (i > 0) sessions.Append(',');
                    sessions.Append("{\"id\":").Append(info.SessionId)
                        .Append(",\"station\":").Append(Quote(Marshal.PtrToStringUni(info.pWinStationName)))
                        .Append(",\"state\":").Append(Quote(StateName(info.State)))
                        .Append(",\"code\":").Append(info.State)
                        .Append(",\"user\":").Append(Quote(UserOf(info.SessionId)))
                        .Append(",\"domain\":").Append(Quote(DomainOf(info.SessionId)))
                        .Append('}');
                }
            }
            finally
            {
                WTSFreeMemory(buffer);
            }
        }
        else
        {
            enumError = Marshal.GetLastWin32Error();
        }
        sessions.Append(']');

        string target = "null";
        if (sessionId > 0)
        {
            string unused;
            int lookup = LookupSession(sessionId, out unused);
            target = "{\"id\":" + sessionId
                + ",\"listed\":" + (lookup == 0 ? "null" : Bool(lookup == 1))
                + ",\"lookup\":" + lookup
                + ",\"state\":" + QueryIntJson(sessionId, WTSConnectState)
                + ",\"user\":" + QueryStringJson(sessionId, WTSUserName)
                + ",\"domain\":" + QueryStringJson(sessionId, WTSDomainName) + "}";
        }

        return "{\"ok\":true,\"supported\":" + Bool(supported) + ",\"enabled\":" + Bool(enabled)
            + ",\"childSessionId\":" + sessionId
            + ",\"enumOk\":" + Bool(enumerated)
            + ",\"enumerateError\":" + enumError
            + ",\"count\":" + (enumerated ? count : 0)
            + ",\"sessions\":" + sessions
            + ",\"target\":" + target + "}";
    }

    /** 读一项整数信息，失败时带上 Win32 错误码 */
    private static string QueryIntJson(uint sessionId, int infoClass)
    {
        IntPtr buffer;
        int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buffer, out bytes))
        {
            return "{\"ok\":false,\"win32Error\":" + Marshal.GetLastWin32Error() + "}";
        }
        try
        {
            return "{\"ok\":true,\"value\":\"" + StateName(Marshal.ReadInt32(buffer, 0)) + "\"}";
        }
        finally
        {
            WTSFreeMemory(buffer);
        }
    }

    /** 读一项字符串信息，失败时带上 Win32 错误码 */
    private static string QueryStringJson(uint sessionId, int infoClass)
    {
        IntPtr buffer;
        int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buffer, out bytes))
        {
            return "{\"ok\":false,\"win32Error\":" + Marshal.GetLastWin32Error() + "}";
        }
        try
        {
            return "{\"ok\":true,\"value\":" + Quote(Marshal.PtrToStringUni(buffer)) + "}";
        }
        finally
        {
            WTSFreeMemory(buffer);
        }
    }

    private static string StatusJson()
    {
        bool enabled;
        bool supported = WTSIsChildSessionsEnabled(out enabled);
        uint sessionId;
        if (!WTSGetChildSessionId(out sessionId)) sessionId = 0;

        // enumerated：会话表里有没有这个号。查不了（权限/枚举失败）时写 null，
        // 由宿主决定还能不能报「残留」，不能读不到就当成「查不见」。
        string enumerated = "null";
        string session = "null";
        if (sessionId > 0)
        {
            string state;
            int lookup = LookupSession(sessionId, out state);
            if (lookup != 0)
            {
                enumerated = Bool(lookup == 1);
                if (lookup == 1)
                {
                    session = "{\"id\":" + sessionId + ",\"state\":" + Quote(state)
                        + ",\"user\":" + Quote(UserOf(sessionId))
                        + ",\"domain\":" + Quote(DomainOf(sessionId)) + "}";
                }
            }
        }

        return "{\"ok\":true,\"supported\":" + Bool(supported) + ",\"enabled\":" + Bool(enabled) +
               ",\"childSessionId\":" + sessionId + ",\"enumerated\":" + enumerated +
               ",\"session\":" + session + "}";
    }

    /**
     * 在会话表里找这个号。返回 1 查到、2 表里没有、0 查不了。
     * 查不见才是真正的「幽灵残留」：注销调用对它无效，只有重启能清。
     */
    private static int LookupSession(uint sessionId, out string state)
    {
        state = null;
        IntPtr buffer;
        int count;
        if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out buffer, out count)) return 0;

        bool found = false;
        try
        {
            int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
            for (int i = 0; i < count; i += 1)
            {
                IntPtr item = new IntPtr(buffer.ToInt64() + i * size);
                WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(item, typeof(WTS_SESSION_INFO));
                if (info.SessionId == sessionId) { found = true; break; }
            }
        }
        finally
        {
            WTSFreeMemory(buffer);
        }
        if (!found) return 2;

        IntPtr p;
        int bytes;
        if (WTSQuerySessionInformationW(IntPtr.Zero, sessionId, WTSConnectState, out p, out bytes))
        {
            int raw;
            try { raw = Marshal.ReadInt32(p, 0); } finally { WTSFreeMemory(p); }
            state = StateName(raw);
        }
        return 1;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WTS_SESSION_INFO
    {
        public uint SessionId;
        public IntPtr pWinStationName;
        public int State;
    }

    private static string UserOf(uint sessionId) { return SessionString(sessionId, WTSUserName); }

    private static string DomainOf(uint sessionId) { return SessionString(sessionId, WTSDomainName); }

    private static string SessionString(uint sessionId, int infoClass)
    {
        IntPtr buffer;
        int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buffer, out bytes)) return null;
        try { return Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
    }

    private static string StateName(int state)
    {
        switch (state)
        {
            case 0: return "Active";
            case 1: return "Connected";
            case 2: return "ConnectQuery";
            case 3: return "Shadow";
            case 4: return "Disconnected";
            case 5: return "Idle";
            case 6: return "Listen";
            case 7: return "Reset";
            case 8: return "Down";
            case 9: return "Init";
            default: return "Unknown(" + state + ")";
        }
    }

    private static string Quote(string value)
    {
        if (value == null) return "null";
        StringBuilder builder = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') builder.Append('\\').Append(c);
            else if (c < ' ') builder.Append(' ');
            else builder.Append(c);
        }
        return builder.Append('"').ToString();
    }

    /** 令牌完整性级别（TokenIntegrityLevel）：RID 最后四字节就是级别 */
    private static string TokenIntegrity()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return "?";
        try
        {
            int len;
            GetTokenInformation(token, 25 /*TokenIntegrityLevel*/, IntPtr.Zero, 0, out len);
            if (len <= 0) return "?";
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 25, buffer, len, out len)) return "?";
                IntPtr sid = Marshal.ReadIntPtr(buffer, 0);
                if (sid == IntPtr.Zero) return "?";
                int count = Marshal.ReadByte(sid, 1);
                if (count <= 0) return "?";
                int rid = Marshal.ReadInt32(sid, 8 + 4 * (count - 1));
                string name;
                if (rid == 0x0000) name = "Untrusted";
                else if (rid == 0x1000) name = "Low";
                else if (rid == 0x2000) name = "Medium";
                else if (rid == 0x2100) name = "MediumPlus";
                else if (rid == 0x3000) name = "High";
                else if (rid == 0x4000) name = "System";
                else name = "Other";
                return name + "(0x" + rid.ToString("x") + ")";
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    /** 令牌里强制标签的原始 SID，例如 S-1-16-8192；拿不到就是 ? */
    private static string IntegritySid()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return "?";
        try
        {
            int len;
            GetTokenInformation(token, 25 /*TokenIntegrityLevel*/, IntPtr.Zero, 0, out len);
            if (len <= 0) return "?";
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 25, buffer, len, out len)) return "?";
                IntPtr sid = Marshal.ReadIntPtr(buffer, 0);
                if (sid == IntPtr.Zero) return "?";
                IntPtr text;
                if (!ConvertSidToStringSidW(sid, out text) || text == IntPtr.Zero) return "?";
                try { return Marshal.PtrToStringUni(text); }
                finally { LocalFree(text); }
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    /** UAC 提权与否：与完整性级别不是一回事（High 进程也可能没提权） */
    private static bool TokenElevated()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return false;
        try
        {
            int len;
            GetTokenInformation(token, 20 /*TokenElevation*/, IntPtr.Zero, 0, out len);
            if (len <= 0) return false;
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 20, buffer, len, out len)) return false;
                return Marshal.ReadInt32(buffer, 0) != 0;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    private static string Arg(string[] args, string name, string fallback)
    {
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == name) return args[i + 1];
        return fallback;
    }

    private static bool Has(string[] args, string name)
    {
        for (int i = 0; i < args.Length; i++) if (args[i] == name) return true;
        return false;
    }

    private static int ParseInt(string raw, int fallback)
    {
        int value;
        return int.TryParse(raw, out value) ? value : fallback;
    }

    private static string Bool(bool value) { return value ? "true" : "false"; }

    private static void Emit(string json)
    {
        Console.Out.Write(json + "\n");
        Console.Out.Flush();
    }
}