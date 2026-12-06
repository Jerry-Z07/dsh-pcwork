// native 公共 token 查询：当前进程令牌的完整性级别，sidecar 与 session-ctl 共用。
using System;
using System.Runtime.InteropServices;

/// <summary>WTS 会话枚举项，sidecar 与 session-ctl 共用同一份布局。</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct WTS_SESSION_INFO
{
    public int SessionId;
    public IntPtr pWinStationName;
    public int State;
}

internal static class Token
{
    /// <summary>
    /// 当前进程令牌的完整性级别。同一份 sidecar 代码在不同投递方式下的唯一已知差异就是它，
    /// 日志里必须有，否则事后只能靠猜（服务投递 vs 本地直起曾经都是 High 却行为不同）。
    /// </summary>
    internal static string Integrity()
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
                // TOKEN_MANDATORY_LABEL { PSID Sid; DWORD Attributes } → SID 里最后一节就是完整性 RID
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

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int needed);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
