// 管道读写：超时轮询、应答、客户端 SID 校验。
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
}
