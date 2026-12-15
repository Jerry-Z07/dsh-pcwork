// 执行命令：一次性执行、分离进程、输出截断与超时。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;


internal static partial class HelperStub
{
    private static int ExecOnce(string requestPath, string resultPath)
    {
        if (InConsoleSession())
        {
            Log("refuse: exec-once in console session");
            WriteResult(resultPath, "{\"ok\":false,\"error\":\"console_session_refused\"}");
            return 63;
        }
        string line;
        try
        {
            line = File.ReadAllText(requestPath, Encoding.UTF8).Trim();
        }
        catch (Exception ex)
        {
            WriteResult(resultPath, "{\"ok\":false,\"error\":\"request_unreadable\",\"detail\":" + Str(ex.Message) + "}");
            return 2;
        }

        bool background = (Json.Str(line, "promote") ?? "") == "true";
        string reply = background ? ExecDetach("1", line) : Exec("1", line);
        WriteResult(resultPath, reply);

        string statusPath = Json.Str(line, "statusPath");
        if (background && reply.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0 && !string.IsNullOrEmpty(statusPath))
        {
            // 后台命令最长等 12 小时；宿主取消时会杀掉整棵进程树。
            for (int i = 0; i < 432000 && !File.Exists(statusPath); i++) Thread.Sleep(100);
        }
        return 0;
    }

    private static void WriteResult(string path, string text)
    {
        if (path == null) return;
        try
        {
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, text, new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }
        catch (Exception ex) { Log("exec result write failed: " + ex.Message); }
    }

    // 命令执行：只做哑执行，语义（powershell 前缀之类）由宿主侧决定。
    // promote=true 时到点不杀树：进程与两路日志交给 waiter 线程，回包带上 pid。
    private static string Exec(string id, string line)
    {
        string cmdline = Json.Str(line, "cmdline");
        if (string.IsNullOrEmpty(cmdline) || cmdline.Trim().Length == 0)
            return Reply(id, false, "\"error\":\"empty cmdline\"");

        int timeoutMs = _execTimeoutMs;
        string rawTimeout = Json.Str(line, "timeoutMs");
        int parsedTimeout;
        if (!string.IsNullOrEmpty(rawTimeout) && int.TryParse(rawTimeout, out parsedTimeout))
            timeoutMs = Math.Max(1000, Math.Min(_execTimeoutMs, parsedTimeout));

        string outPath = Json.Str(line, "outPath");
        string errPath = Json.Str(line, "errPath");
        string statusPath = Json.Str(line, "statusPath");
        bool promote = (Json.Str(line, "promote") ?? "") == "true"
            && outPath != null && errPath != null && statusPath != null;

        // 内存缓冲留 4 倍余量；真截断的部分只 drain 不入内存
        int limit = Math.Max(1024, _execMaxBytes);
        OutputSink stdout = new OutputSink(Math.Max(limit * 4, 65536));
        OutputSink stderr = new OutputSink(Math.Max(limit * 4, 65536));
        // 转后台要用到从第一个字节起的全量日志，所以 tee 在 spawn 之前挂上
        if (outPath != null) stdout.Tee = new TextSink(outPath, _execLogMaxBytes, 0);
        if (errPath != null) stderr.Tee = new TextSink(errPath, _execLogMaxBytes, 0);
        // 截断丢的是缓冲区之后的部分，spill 从第 limit 个字节开始接
        if (Json.Str(line, "spillOutPath") != null) stdout.Spill = new TextSink(Json.Str(line, "spillOutPath"), _execLogMaxBytes, limit);
        if (Json.Str(line, "spillErrPath") != null) stderr.Spill = new TextSink(Json.Str(line, "spillErrPath"), _execLogMaxBytes, limit);

        System.Diagnostics.ProcessStartInfo psi = BuildStartInfo(line, cmdline);
        Log("exec: " + (cmdline.Length > 200 ? cmdline.Substring(0, 200) + "..." : cmdline));
        System.Diagnostics.Stopwatch watch = System.Diagnostics.Stopwatch.StartNew();
        System.Diagnostics.Process proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex)
        {
            Log("exec start failed: " + ex.GetType().Name + ": " + ex.Message);
            stdout.CloseAll();
            stderr.CloseAll();
            return Reply(id, false, "\"error\":" + Str("启动失败：" + ex.Message));
        }

        bool promoted = false;
        try
        {
            WriteStdin(proc, Json.Str(line, "stdin"));

            Thread outThread = new Thread(delegate () { stdout.Pump(proc.StandardOutput.BaseStream); });
            Thread errThread = new Thread(delegate () { stderr.Pump(proc.StandardError.BaseStream); });
            outThread.IsBackground = true;
            errThread.IsBackground = true;
            outThread.Start();
            errThread.Start();

            bool exited = proc.WaitForExit(timeoutMs);
            if (!exited && promote)
            {
                ExecJob job = new ExecJob();
                job.Proc = proc;
                job.Out = stdout.Tee;
                job.Err = stderr.Tee;
                job.OutAll = stdout;
                job.ErrAll = stderr;
                job.OutThread = outThread;
                job.ErrThread = errThread;
                job.StatusPath = statusPath;
                job.StartedMs = NowMs();
                lock (_execJobsLock) { _execJobs[proc.Id] = job; }
                job.BeginWait();
                promoted = true;
                Log("exec promote pid=" + proc.Id + " ms=" + watch.ElapsedMilliseconds);
                return Reply(id, true, ExecBody(-1, true, watch.ElapsedMilliseconds, stdout, stderr, limit)
                    + ",\"pid\":" + proc.Id + ",\"promoted\":true");
            }
            if (!exited)
            {
                Log("exec timeout " + timeoutMs + "ms, kill tree pid=" + proc.Id);
                KillTree(proc.Id);
                proc.WaitForExit(5000);
            }
            outThread.Join(2000);
            errThread.Join(2000);
            stdout.CloseAll();
            stderr.CloseAll();

            int exitCode = -1;
            try { if (proc.HasExited) exitCode = proc.ExitCode; } catch { }

            string body = ExecBody(exitCode, !exited, watch.ElapsedMilliseconds, stdout, stderr, limit);
            Log("exec exit=" + exitCode + " ms=" + watch.ElapsedMilliseconds + " out=" + stdout.SnapshotTotal() + " err=" + stderr.SnapshotTotal());
            return Reply(id, true, body);
        }
        finally
        {
            // 交给 waiter 之后日志与进程都归它收尾，这里再动就是两把刀
            if (!promoted)
            {
                stdout.CloseAll();
                stderr.CloseAll();
                try { proc.Dispose(); } catch { }
            }
        }
    }

    // 后台执行：spawn 后立刻回 pid，输出由两条线程写文件，退出由 waiter 写 status.json
    private static string ExecDetach(string id, string line)
    {
        string cmdline = Json.Str(line, "cmdline");
        if (string.IsNullOrEmpty(cmdline) || cmdline.Trim().Length == 0)
            return Reply(id, false, "\"error\":\"empty cmdline\"");
        string outPath = Json.Str(line, "outPath");
        string errPath = Json.Str(line, "errPath");
        string statusPath = Json.Str(line, "statusPath");
        if (outPath == null || errPath == null || statusPath == null)
            return Reply(id, false, "\"error\":\"missing log paths\"");

        System.Diagnostics.ProcessStartInfo psi = BuildStartInfo(line, cmdline);
        Log("exec-detach: " + (cmdline.Length > 200 ? cmdline.Substring(0, 200) + "..." : cmdline));
        System.Diagnostics.Process proc;
        try { proc = System.Diagnostics.Process.Start(psi); }
        catch (Exception ex)
        {
            Log("exec-detach start failed: " + ex.GetType().Name + ": " + ex.Message);
            return Reply(id, false, "\"error\":" + Str("启动失败：" + ex.Message));
        }

        TextSink outSink = new TextSink(outPath, _execLogMaxBytes, 0);
        TextSink errSink = new TextSink(errPath, _execLogMaxBytes, 0);
        WriteStdin(proc, Json.Str(line, "stdin"));

        Thread outThread = new Thread(delegate () { outSink.Pump(proc.StandardOutput.BaseStream); });
        Thread errThread = new Thread(delegate () { errSink.Pump(proc.StandardError.BaseStream); });
        outThread.IsBackground = true;
        errThread.IsBackground = true;
        outThread.Start();
        errThread.Start();

        ExecJob job = new ExecJob();
        job.Proc = proc;
        job.Out = outSink;
        job.Err = errSink;
        job.OutThread = outThread;
        job.ErrThread = errThread;
        job.StatusPath = statusPath;
        job.StartedMs = NowMs();
        lock (_execJobsLock) { _execJobs[proc.Id] = job; }
        job.BeginWait();
        return Reply(id, true, "\"pid\":" + proc.Id
            + ",\"outPath\":" + Str(outPath)
            + ",\"errPath\":" + Str(errPath)
            + ",\"statusPath\":" + Str(statusPath));
    }

    // 结束一条后台命令：先查 status.json，已经退出就不再碰它
    private static string ExecKill(string id, string line)
    {
        int pid = ParseClamped(Json.Str(line, "pid"), 0, 0, int.MaxValue);
        if (pid <= 0) return Reply(id, false, "\"error\":\"bad pid\"");
        string statusPath = Json.Str(line, "statusPath");

        ExecJob job = null;
        lock (_execJobsLock) { _execJobs.TryGetValue(pid, out job); }
        if (job == null)
        {
            bool finished = statusPath != null && File.Exists(statusPath);
            if (!finished) KillTree(pid);
            return Reply(id, true, "\"killed\":" + JsonBool(!finished) + ",\"alreadyFinished\":" + JsonBool(finished));
        }
        job.Killed = true;
        job.KillReason = Json.Str(line, "reason") ?? "";
        KillTree(pid);
        // status 由 waiter 线程落盘；这里只等它出现，避免占用管道过久
        for (int i = 0; i < 30 && !File.Exists(job.StatusPath); i++) Thread.Sleep(100);
        return Reply(id, true, "\"killed\":true,\"alreadyFinished\":false,\"settled\":" + JsonBool(File.Exists(job.StatusPath)));
    }

    // 回包里的执行结果：两条流的头部、截断标记与 spill 路径
    private static string ExecBody(int exitCode, bool timedOut, long durationMs, OutputSink stdout, OutputSink stderr, int limit)
    {
        byte[] rawOut = stdout.Snapshot();
        byte[] rawErr = stderr.Snapshot();
        long totalOut = stdout.SnapshotTotal();
        long totalErr = stderr.SnapshotTotal();
        bool outClipped = rawOut.Length > limit;
        bool errClipped = rawErr.Length > limit;
        bool outTruncated = outClipped || totalOut > rawOut.Length;
        bool errTruncated = errClipped || totalErr > rawErr.Length;
        string textOut = Decode(outClipped ? Slice(rawOut, limit) : rawOut, outClipped);
        string textErr = Decode(errClipped ? Slice(rawErr, limit) : rawErr, errClipped);
        string spillOut = stdout.SpillPathWritten();
        string spillErr = stderr.SpillPathWritten();
        return "\"exitCode\":" + exitCode
            + ",\"timedOut\":" + JsonBool(timedOut)
            + ",\"truncated\":" + JsonBool(outTruncated || errTruncated)
            + ",\"stdoutTruncated\":" + JsonBool(outTruncated)
            + ",\"stderrTruncated\":" + JsonBool(errTruncated)
            + ",\"durationMs\":" + durationMs
            + ",\"stdoutBytes\":" + totalOut
            + ",\"stderrBytes\":" + totalErr
            + ",\"stdout\":" + Str(textOut)
            + ",\"stderr\":" + Str(textErr)
            + (spillOut != null ? ",\"stdoutSpillPath\":" + Str(spillOut) : "")
            + (spillErr != null ? ",\"stderrSpillPath\":" + Str(spillErr) : "");
    }

    // 只负责读流：把字节分给内存头部、日志 tee 与 spill，三处都对写入做自己的限额
    private sealed class OutputSink
    {
        public readonly MemoryStream Buffer = new MemoryStream();
        public TextSink Tee;
        public TextSink Spill;
        private readonly int _cap;
        private readonly object _lock = new object();
        private long _total;

        public OutputSink(int cap) { _cap = cap; }

        public void Pump(Stream from)
        {
            byte[] chunk = new byte[8192];
            try
            {
                while (true)
                {
                    int read = from.Read(chunk, 0, chunk.Length);
                    if (read <= 0) break;
                    lock (_lock)
                    {
                        _total += read;
                        int room = _cap - (int)Buffer.Length;
                        if (room > 0) Buffer.Write(chunk, 0, Math.Min(room, read));
                    }
                    // 文件写在锁外：磁盘慢，别挡住另一路
                    if (Tee != null) Tee.Write(chunk, read);
                    if (Spill != null) Spill.Write(chunk, read);
                }
            }
            catch (Exception) { }
        }

        public byte[] Snapshot() { lock (_lock) { return Buffer.ToArray(); } }
        public long SnapshotTotal() { lock (_lock) { return _total; } }
        public string SpillPathWritten() { return Spill != null && Spill.Bytes > 0 ? Spill.Path : null; }
        public void CloseAll() { if (Tee != null) Tee.Close(); if (Spill != null) Spill.Close(); }
    }

    // 一条输出流 → UTF-8 文本文件。先按严格 UTF-8 解，这一次失败就整条流锁定 OEM 代码页。
    private sealed class TextSink
    {
        private static readonly byte[] Empty = new byte[0];
        private readonly string _path;
        private readonly int _cap;
        private readonly long _startAt;
        private readonly UTF8Encoding _strictUtf8 = new UTF8Encoding(false, true);
        private readonly Decoder _utf8;
        private readonly object _lock = new object();
        private Decoder _decoder;
        private FileStream _file;
        private long _seen;
        private long _written;
        private bool _closed;

        public bool Truncated;

        public TextSink(string path, int cap, long startAt)
        {
            _path = path;
            _cap = cap;
            _startAt = startAt;
            _utf8 = _strictUtf8.GetDecoder();
            _decoder = _utf8;
        }

        public string Path { get { return _path; } }
        public long Bytes { get { lock (_lock) { return _written; } } }
        public long Seen { get { lock (_lock) { return _seen; } } }

        public void Pump(Stream from)
        {
            byte[] chunk = new byte[8192];
            try
            {
                while (true)
                {
                    int read = from.Read(chunk, 0, chunk.Length);
                    if (read <= 0) break;
                    Write(chunk, read);
                }
            }
            catch (Exception) { }
        }

        public void Write(byte[] data, int count)
        {
            if (_closed || count <= 0) return;
            long from;
            lock (_lock)
            {
                from = _seen;
                _seen += count;
            }
            if (from + count <= _startAt) return;
            int offset = from < _startAt ? (int)(_startAt - from) : 0;
            Decode(data, offset, count - offset);
        }

        private void Decode(byte[] data, int offset, int count)
        {
            if (count <= 0) return;
            if (_decoder == _utf8)
            {
                try
                {
                    Emit(data, offset, count);
                    return;
                }
                catch (DecoderFallbackException)
                {
                    // 这条流不是 UTF-8：换成 OEM 解，当前这段从头重解
                    _decoder = Encoding.GetEncoding((int)GetOEMCP()).GetDecoder();
                }
            }
            try { Emit(data, offset, count); }
            catch (Exception ex) { Log("exec log decode failed: " + ex.GetType().Name); }
        }

        private void Emit(byte[] data, int offset, int count)
        {
            int chars = _decoder.GetCharCount(data, offset, count, false);
            if (chars <= 0) return;
            char[] buffer = new char[chars];
            int used = _decoder.GetChars(data, offset, count, buffer, 0, false);
            if (used > 0) WriteText(new string(buffer, 0, used));
        }

        private void WriteText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            lock (_lock)
            {
                if (_closed || !Open()) return;
                long room = _cap - _written;
                if (room <= 0) { Truncated = true; return; }
                int take = bytes.Length;
                if (take > room)
                {
                    take = CharBoundary(bytes, (int)room);
                    Truncated = true;
                }
                try
                {
                    _file.Write(bytes, 0, take);
                    _file.Flush();
                    _written += take;
                }
                catch (Exception ex)
                {
                    Log("exec log write failed: " + ex.Message);
                    CloseFile();
                }
            }
        }

        // take 落在多字节字符中间时回退到上一个完整字符，避免文件尾部留下半个字符
        private static int CharBoundary(byte[] bytes, int take)
        {
            if (take >= bytes.Length) return bytes.Length;
            while (take > 0 && (bytes[take] & 0xC0) == 0x80) take--;
            return take;
        }

        private bool Open()
        {
            if (_file != null) return true;
            try
            {
                string dir = System.IO.Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                _file = new FileStream(_path, FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
                return true;
            }
            catch (Exception ex)
            {
                Log("exec log open failed: " + _path + ": " + ex.Message);
                _closed = true;
                return false;
            }
        }

        private void CloseFile()
        {
            try { if (_file != null) { _file.Flush(); _file.Close(); } } catch { }
            _file = null;
        }

        public void Close()
        {
            lock (_lock)
            {
                if (_closed) return;
                try
                {
                    int chars = _decoder.GetCharCount(Empty, 0, 0, true);
                    if (chars > 0)
                    {
                        char[] buffer = new char[chars];
                        int used = _decoder.GetChars(Empty, 0, 0, buffer, 0, true);
                        if (used > 0) WriteText(new string(buffer, 0, used));
                    }
                }
                catch (Exception) { }
                CloseFile();
                _closed = true;
            }
        }
    }

    // 一条已经放手的命令：等它退出、收尾日志、写 status.json
    private sealed class ExecJob
    {
        public System.Diagnostics.Process Proc;
        public TextSink Out;
        public TextSink Err;
        // 前台转后台时两路输出还带着 spill 句柄，waiter 要一起收尾
        public OutputSink OutAll;
        public OutputSink ErrAll;
        public Thread OutThread;
        public Thread ErrThread;
        public string StatusPath;
        public long StartedMs;
        public volatile bool Killed;
        public string KillReason;

        public void BeginWait()
        {
            Thread waiter = new Thread(delegate () { this.WaitAndFinish(); });
            waiter.IsBackground = true;
            waiter.Name = "exec-wait";
            waiter.Start();
        }

        private void WaitAndFinish()
        {
            int pid = 0;
            try { pid = Proc.Id; } catch { }
            try { Proc.WaitForExit(); } catch { }
            try { if (OutThread != null) OutThread.Join(2000); } catch { }
            try { if (ErrThread != null) ErrThread.Join(2000); } catch { }
            int exitCode = -1;
            try { if (Proc.HasExited) exitCode = Proc.ExitCode; } catch { }
            if (OutAll != null) OutAll.CloseAll();
            else if (Out != null) Out.Close();
            if (ErrAll != null) ErrAll.CloseAll();
            else if (Err != null) Err.Close();
            WriteStatus(StatusPath, exitCode, NowMs() - StartedMs, Out, Err, Killed, KillReason);
            lock (_execJobsLock) { if (pid > 0) _execJobs.Remove(pid); }
            try { Proc.Dispose(); } catch { }
            Log("exec finished pid=" + pid + " exit=" + exitCode + (Killed ? " killed" : ""));
        }
    }

    // status.json 用 utf8 无 BOM；宿主直接 JSON.parse，BOM 会让它失败
    private static void WriteStatus(string path, int exitCode, long durationMs, TextSink outSink, TextSink errSink, bool killed, string reason)
    {
        if (path == null) return;
        try
        {
            string json = "{\"exitCode\":" + exitCode
                + ",\"durationMs\":" + durationMs
                + ",\"stdoutBytes\":" + (outSink == null ? 0 : outSink.Seen)
                + ",\"stderrBytes\":" + (errSink == null ? 0 : errSink.Seen)
                + ",\"stdoutLogTruncated\":" + JsonBool(outSink != null && outSink.Truncated)
                + ",\"stderrLogTruncated\":" + JsonBool(errSink != null && errSink.Truncated)
                + ",\"killed\":" + JsonBool(killed)
                + ",\"killedReason\":" + Str(reason ?? "")
                + ",\"finishedAt\":" + NowMs() + "}";
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            if (File.Exists(path)) File.Delete(path);
            File.Move(tmp, path);
        }
        catch (Exception ex) { Log("exec status write failed: " + ex.Message); }
    }

    private static System.Diagnostics.ProcessStartInfo BuildStartInfo(string line, string cmdline)
    {
        string cwd = Json.Str(line, "cwd");
        string comspec = Environment.GetEnvironmentVariable("ComSpec");
        if (string.IsNullOrEmpty(comspec)) comspec = System.IO.Path.Combine(Environment.SystemDirectory, "cmd.exe");
        System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(comspec, "/d /s /c \"" + cmdline + "\"");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        // 调用方给 stdin 时才重定向：PowerShell 用 `-Command -` 从 stdin 读脚本
        if (!string.IsNullOrEmpty(Json.Str(line, "stdin"))) psi.RedirectStandardInput = true;
        if (!string.IsNullOrEmpty(cwd) && Directory.Exists(cwd)) psi.WorkingDirectory = cwd;
        return psi;
    }

    private static void WriteStdin(System.Diagnostics.Process proc, string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        try
        {
            proc.StandardInput.Write(text);
            proc.StandardInput.Close();
        }
        catch (Exception ex) { Log("exec stdin failed: " + ex.Message); }
    }

    private static long NowMs()
    {
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    }

    private static string JsonBool(bool value) { return value ? "true" : "false"; }

    private static void KillTree(int pid)
    {
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo("taskkill.exe", "/F /T /PID " + pid);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            System.Diagnostics.Process killer = System.Diagnostics.Process.Start(psi);
            if (killer != null) { killer.WaitForExit(5000); killer.Dispose(); }
        }
        catch (Exception ex) { Log("taskkill failed: " + ex.Message); }
    }

    private static byte[] Slice(byte[] bytes, int limit)
    {
        if (bytes.Length <= limit) return bytes;
        byte[] head = new byte[limit];
        Array.Copy(bytes, head, limit);
        return head;
    }

    // 控制台输出可能是 UTF-8 也可能是代码页编码，先按严格 UTF-8 解，失败再退系统代码页
    private static string Decode(byte[] bytes, bool clipped)
    {
        if (bytes.Length == 0) return "";
        int drop = 0;
        for (int attempt = 0; attempt < 4 && bytes.Length - drop > 0; attempt++)
        {
            try { return new UTF8Encoding(false, true).GetString(bytes, 0, bytes.Length - drop); }
            catch (DecoderFallbackException)
            {
                // 截断可能切在多字节字符中间：从尾部退几个字节再试，否则直接换代码页
                if (!clipped) break;
                drop++;
            }
        }
        try { return Encoding.GetEncoding((int)GetOEMCP()).GetString(bytes); }
        catch (Exception) { return Encoding.Default.GetString(bytes); }
    }

    private static string Str(string text) { return "\"" + JsonEscape(text ?? "") + "\""; }

    private static string JsonEscape(string text)
    {
        StringBuilder sb = new StringBuilder(text.Length + 16);
        foreach (char c in text)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                default:
                    if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }
}
