// 命名管道服务端：一行一条 JSON 请求，一行一条 JSON 应答。
//
// 为什么不用 NamedPipeServerStream：提权后的 broker 跑在 High，而插件跑在 Medium。
// High 进程建出来的管道对象默认带 High 标签，Medium 客户端往上写会被「禁止上写」挡掉，
// 所以必须用显式 SACL 把管道标成 Medium。那就要自己拼 SECURITY_ATTRIBUTES 调
// CreateNamedPipeW，没有现成的 Stream 能用。同一条 SDDL 见 native/launch/Launch.cs:481。
//
// 一条管道只服务一个客户端：宿主连上就一直用着，断开后 Broker.Serve 再建一条等下一个用户。
// 因此这里读用阻塞式 ReadFile，不做 Launch.cs 那种轮询。轮询是为了能被打断去响应别的命令，
// 而 broker 的命令全从这条管道进来，没有旁路要照顾。
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

internal sealed class PipeServer : IDisposable
{
    private readonly IntPtr _handle;
    private readonly List<byte> _pending = new List<byte>();
    private readonly byte[] _buffer = new byte[4096];
    private bool _eof;

    private PipeServer(IntPtr handle)
    {
        _handle = handle;
    }

    /// <summary>
    /// 建一条管道。mediumLabel 为真时把对象标成 Medium 完整性，让 Medium 的插件能连能写；
    /// 标签建不起来就返回 null。半个 broker（连得上、写不进）比直接失败更难查。
    /// </summary>
    public static PipeServer Create(string name, bool mediumLabel, out string error)
    {
        error = null;
        if (!mediumLabel)
        {
            IntPtr plain = CreateHandle(name, IntPtr.Zero);
            if (plain == InvalidHandle)
            {
                error = "建管道失败 err=" + Marshal.GetLastWin32Error();
                return null;
            }
            return new PipeServer(plain);
        }

        // 给对象写 SACL 需要 SeSecurityPrivilege；非管理员无法获取，这里只把它当诊断信息
        bool privilege = Native.EnablePrivilege("SeSecurityPrivilege");
        string sddl = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;" + UserSid()
            + ")S:(ML;;NRNW;;;ME)";
        IntPtr descriptor;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, IntPtr.Zero))
        {
            error = "管道 SDDL 被拒 err=" + Marshal.GetLastWin32Error();
            return null;
        }
        try
        {
            IntPtr handle = CreateHandle(name, descriptor);
            if (handle != InvalidHandle) return new PipeServer(handle);
            int err = Marshal.GetLastWin32Error();
            error = "带标签建管道失败 err=" + err + (privilege ? "" : "（没拿到 SeSecurityPrivilege）");
            return null;
        }
        finally
        {
            LocalFree(descriptor);
        }
    }

    private static IntPtr CreateHandle(string name, IntPtr descriptor)
    {
        SecurityAttributes attributes = new SecurityAttributes();
        attributes.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
        attributes.bInheritHandle = false;
        attributes.lpSecurityDescriptor = descriptor;
        // 单实例：第二个 broker 抢同名管道会失败，正好当「每会话一个提权代理」的锁用
        return CreateNamedPipeW(@"\\.\pipe\" + name, 0x00000003 /* DUPLEX */, 0 /* byte */,
            1 /* instances */, 65536, 65536, 0, ref attributes);
    }

    /// <summary>等一个客户端连上来。ERROR_PIPE_CONNECTED 表示它在 ConnectNamedPipe 之前就连上了，算成功。</summary>
    public bool Accept(out int error)
    {
        error = 0;
        if (ConnectNamedPipe(_handle, IntPtr.Zero)) return true;
        error = Marshal.GetLastWin32Error();
        return error == 535;
    }

    /// <summary>读一行（不含换行）。连接断开时返回 null。</summary>
    public string ReadLine()
    {
        for (;;)
        {
            int at = _pending.IndexOf(10);
            if (at >= 0)
            {
                byte[] line = _pending.GetRange(0, at).ToArray();
                _pending.RemoveRange(0, at + 1);
                return Decode(line);
            }
            if (_eof)
            {
                if (_pending.Count == 0) return null;
                byte[] rest = _pending.ToArray();
                _pending.Clear();
                return Decode(rest);
            }
            int read;
            if (!ReadFile(_handle, _buffer, _buffer.Length, out read, IntPtr.Zero) || read <= 0)
            {
                _eof = true;
                continue;
            }
            for (int i = 0; i < read; i++) _pending.Add(_buffer[i]);
        }
    }

    /// <summary>写一行。写不进去表示连接已经断了，调用方按断开处理。</summary>
    public bool WriteLine(string text)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(text + "\n");
        int offset = 0;
        while (offset < bytes.Length)
        {
            // WriteFile 从数组头开始写，部分写之后把剩下的挪到新数组再发
            byte[] chunk = bytes;
            if (offset > 0)
            {
                chunk = new byte[bytes.Length - offset];
                Array.Copy(bytes, offset, chunk, 0, chunk.Length);
            }
            int written;
            if (!WriteFile(_handle, chunk, chunk.Length, out written, IntPtr.Zero) || written <= 0) return false;
            offset += written;
        }
        FlushFileBuffers(_handle);
        return true;
    }

    public void Dispose()
    {
        DisconnectNamedPipe(_handle);
        CloseHandle(_handle);
    }

    private static string Decode(byte[] line)
    {
        int length = line.Length;
        if (length > 0 && line[length - 1] == 13) length -= 1;
        return Encoding.UTF8.GetString(line, 0, length);
    }

    /// <summary>当前用户的 SID 字符串（DACL 里给本人留全权）。读不到退回 OW，即对象所有者。</summary>
    private static string UserSid()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token)) return "OW";
        try
        {
            int size;
            GetTokenInformation(token, 1 /* TokenUser */, IntPtr.Zero, 0, out size);
            if (size <= 0) return "OW";
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                if (!GetTokenInformation(token, 1, buffer, size, out size)) return "OW";
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                IntPtr text;
                if (!ConvertSidToStringSidW(sid, out text)) return "OW";
                try { return Marshal.PtrToStringUni(text); }
                finally { LocalFree(text); }
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int nLength;
        public bool bInheritHandle;
        public IntPtr lpSecurityDescriptor;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateNamedPipeW(string name, uint openMode, uint pipeMode,
        uint instances, uint outBuffer, uint inBuffer, uint timeout, ref SecurityAttributes attributes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ConnectNamedPipe(IntPtr pipe, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DisconnectNamedPipe(IntPtr pipe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr handle, byte[] buffer, int length, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(IntPtr handle, byte[] buffer, int length, out int written, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int revision,
        out IntPtr descriptor, IntPtr size);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr text);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}