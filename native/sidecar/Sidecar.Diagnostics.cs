// 诊断输出：窗口站、令牌事实、WTS 会话与 RDP 状态。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;


internal static partial class PcworkSidecar
{
    // ---------------- 输出 ----------------
    /// <summary>当前进程窗口站名字；查不到返回 '?'。</summary>
    private static string WindowStationName()
    {
        return UserObjectName(GetProcessWindowStation());
    }

    /// <summary>当前线程桌面名字；查不到返回 '?'。</summary>
    private static string DesktopName()
    {
        return UserObjectName(GetThreadDesktop(GetCurrentThreadId()));
    }

    private static string UserObjectName(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return "?";
        int needed;
        // UOI_NAME = 2
        if (!GetUserObjectInformationW(handle, 2, IntPtr.Zero, 0, out needed) && needed <= 0)
            return "?";
        IntPtr buffer = Marshal.AllocHGlobal(needed + 4);
        try
        {
            if (!GetUserObjectInformationW(handle, 2, buffer, needed, out needed)) return "?";
            return Marshal.PtrToStringUni(buffer) ?? "?";
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    /// <summary>令牌关键字段，用来判断「同是 High，为什么行为不同」。</summary>
    private static string TokenFacts()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008 /*TOKEN_QUERY*/, out token)) return "token=?";
        try
        {
            int len;
            GetTokenInformation(token, 10 /*TokenStatistics*/, IntPtr.Zero, 0, out len);
            IntPtr buffer = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(token, 10, buffer, len, out len)) return "token=?";
                // TOKEN_STATISTICS: LUID TokenId(8) LUID AuthenticationId(8) LARGE_INTEGER ExpirationTime(8)
                //   TOKEN_TYPE TokenType(4) SECURITY_IMPERSONATION_LEVEL ImpersonationLevel(4)
                //   DWORD DynamicCharged(4) DWORD DynamicAvailable(4) DWORD GroupCount(4) DWORD PrivilegeCount(4) LUID ModifiedId(8)
                long tokenId = Marshal.ReadInt64(buffer, 0);
                long authId = Marshal.ReadInt64(buffer, 8);
                return "authId=" + authId.ToString("x") + " tokenId=" + tokenId.ToString("x")
                    + " il=" + TokenIntegrity()
                    + " session=" + Process.GetCurrentProcess().SessionId;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    /// <summary>
    /// 当前进程令牌的完整性级别。同一份侧车代码在不同投递方式下的唯一已知差异就是它，
    /// 日志里必须有，否则事后只能靠猜（服务投递 vs 本地直起曾经都是 High 却行为不同）。
    /// </summary>
    private static string TokenIntegrity()
    {
        return Token.Integrity();
    }

    private static void Diag(string message)
    {
        string line = DateTime.Now.ToString("HH:mm:ss.fff") + "  " + message;
        Console.Error.WriteLine(line);
        if (string.IsNullOrEmpty(_logPath)) return;
        try { File.AppendAllText(_logPath, line + Environment.NewLine, new UTF8Encoding(false)); } catch { }
    }

    /// <summary>分段记录内存，对比私有提交、工作集与托管堆，判断增长来自本进程还是 mstscax 的位图与 D3D 表面。</summary>
    private static void DiagMemory(string stage)
    {
        try
        {
            using (Process process = Process.GetCurrentProcess())
            {
                Diag("memory " + stage + " private=" + process.PrivateMemorySize64 +
                     " workingSet=" + process.WorkingSet64 + " managed=" + GC.GetTotalMemory(false));
            }
        }
        catch (Exception ex) { Diag("memory " + stage + " failed: " + Describe(ex)); }
    }

    private static void Emit(string json)
    {
        lock (OutGate)
        {
            if (_ipcWriter != null)
            {
                try { _ipcWriter.WriteLine(json); }
                catch (Exception ex) { Diag("emit failed: " + Describe(ex)); _closing = true; }
                return;
            }
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static void EmitError(string code, string message)
    {
        Emit("{\"event\":\"error\",\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}");
    }

    private static string Quote(string value)
    {
        if (value == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in value)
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

    private static string Describe(Exception ex)
    {
        StringBuilder sb = new StringBuilder();
        Exception cur = ex;
        for (int depth = 0; cur != null && depth < 5; depth++)
        {
            string hr;
            try { hr = "0x" + cur.HResult.ToString("X8"); } catch { hr = "?"; }
            sb.Append(depth == 0 ? "" : " <- ").Append(cur.GetType().Name).Append(' ').Append(hr).Append(": ").Append(cur.Message);
            cur = cur.InnerException;
        }
        return sb.ToString();
    }

    // ---------------- 建会话失败时的诊断 ----------------
    // Connect() 返回 0 只代表「请求被控件接受」，真正的失败发生在 RDP 层，而 mstscax 的失败原因
    // 只活在状态属性里（ConnectedStatusText / ExtendedDisconnectReason / GetErrorDescription）。
    // 这里用 IDispatch 按名字读，不数虚表槽位（槽位靠数，控件一升级就错），等待期间定期打点，
    // 让「会话没出现」变成一条能读的原因，而不是一句超时。
    private static object ReadValue(string name)
    {
        if (_ocx == null) return null;
        try { return _ocx.GetType().InvokeMember(name, BindingFlags.GetProperty, null, _ocx, null); }
        catch (Exception ex) { return "!" + Describe(ex); }
    }

    private static string Show(object value)
    {
        if (value == null) return "null";
        string text = value as string;
        if (text != null) return "'" + text.Replace("\r", " ").Replace("\n", " ") + "'";
        return Convert.ToString(value, CultureInfo.InvariantCulture);
    }

    /// <summary>微软给这段失败配的说明文字；比 ConnectedStatusText 更具体。</summary>
    private static string ErrorDescription(int extendedReason)
    {
        if (_ocx == null) return "n/a";
        try
        {
            object text = _ocx.GetType().InvokeMember("GetErrorDescription", BindingFlags.InvokeMethod, null,
                _ocx, new object[] { 0, extendedReason });
            return Show(text);
        }
        catch (Exception ex) { return "!" + Describe(ex); }
    }

    /// <summary>Connected 属性经 IDispatch 回来可能是 bool 或 VARIANT_BOOL 的整数形态，按非零判断。</summary>
    private static bool RdpConnected()
    {
        object value = ReadValue("Connected");
        try
        {
            // VARIANT_TRUE 经 IDispatch 回来是 -1；0 是未连接，其它值不确定，按未连接算
            return Convert.ToInt32(value, CultureInfo.InvariantCulture) == -1;
        }
        catch { return false; }
    }

    /// <summary>记住「出现过连接」这件事；每次调用都会用当前状态刷新一次。</summary>
    private static bool SawConnected()
    {
        if (RdpConnected()) _sawConnected = true;
        return _sawConnected;
    }

    private static string RdpState()
    {
        object extRaw = ReadValue("ExtendedDisconnectReason");
        int ext = 0;
        try { ext = Convert.ToInt32(extRaw, CultureInfo.InvariantCulture); } catch { }
        return "connected=" + Show(ReadValue("Connected")) +
               " status=" + Show(ReadValue("ConnectedStatusText")) +
               " extReason=" + Show(extRaw) +
               " desc=" + ErrorDescription(ext);
    }

    /// <summary>
    /// 全量会话表：影子会话（WTS_CONNECTSTATE_CLASS 的 Shadow=3）不会出现在 qwinsta 的普通行里，
    /// 但它占着会话通道，是「子会话建不出来」的常见原因，所以要一起打出来。
    /// </summary>
    private static string WtsDump()
    {
        IntPtr buffer;
        int count;
        if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out buffer, out count)) return "wts=enum_failed";
        try
        {
            StringBuilder sb = new StringBuilder();
            int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
            for (int i = 0; i < count; i++)
            {
                WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(
                    new IntPtr(buffer.ToInt64() + i * size), typeof(WTS_SESSION_INFO));
                if (sb.Length > 0) sb.Append(", ");
                sb.Append(info.SessionId).Append(':')
                  .Append(Marshal.PtrToStringUni(info.pWinStationName))
                  .Append('/').Append(WtsUser(info.SessionId))
                  .Append('/').Append(StateName(info.State));
            }
            return "wts={" + sb + "}";
        }
        finally { WTSFreeMemory(buffer); }
    }

    private static string WtsUser(int sessionId)
    {
        IntPtr buffer;
        uint bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, (uint)sessionId, WTSUserName, out buffer, out bytes)) return "?";
        try { return Marshal.PtrToStringUni(buffer) ?? ""; }
        finally { WTSFreeMemory(buffer); }
    }

    private static string StateName(int state)
    {
        string[] names = { "Active", "Connected", "ConnectQuery", "Shadow", "Disconnected", "Idle", "Listen", "Reset", "Down", "Init" };
        return state >= 0 && state < names.Length ? names[state] : state.ToString(CultureInfo.InvariantCulture);
    }
}
