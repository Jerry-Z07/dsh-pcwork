// helper 的本机回环接口：HTTP/1.1 over 127.0.0.1，请求带 Bearer 令牌。
// 换掉命名管道的原因：管道默认 ACL 放行同用户的任何进程，连上就能用整套命令；
// 这里的令牌至少要读得到登记文件才用得上，接口也能用 curl 复现。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

internal static partial class HelperStub
{
    private const int MaxHeaderBytes = 16384;
    private const int MaxBodyBytes = 4 * 1024 * 1024;

    private static string _endpointPath;
    private static string _token = string.Empty;

    /// <summary>绑定回环端口、写登记文件，然后按连接起线程；主线程留在这里做空闲判定。</summary>
    private static void ServeHttp(int port, string endpointPath, string id, int idleSeconds)
    {
        _endpointPath = endpointPath;
        _token = NewToken();
        TcpListener listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        int bound = ((IPEndPoint)listener.LocalEndpoint).Port;
        WriteEndpoint(bound, id);
        Log("http listening port=" + bound + " endpoint=" + endpointPath);
        Thread accept = new Thread(delegate () { AcceptLoop(listener); });
        accept.IsBackground = true;
        accept.Name = "http-accept";
        accept.Start();

        while (!_stop)
        {
            Thread.Sleep(500);
            if (Volatile.Read(ref _activeClients) > 0 || Volatile.Read(ref _deferred) > 0) continue;
            DateTime last = new DateTime(Interlocked.Read(ref _lastActivityTicks), DateTimeKind.Utc);
            if ((DateTime.UtcNow - last).TotalSeconds < idleSeconds) continue;
            _stop = true;
            Log("idle timeout while waiting for client, requests served=" + Volatile.Read(ref _served));
        }
        try { listener.Stop(); } catch { }
        RemoveEndpoint();
        Log("http server stopped");
    }

    private static void AcceptLoop(TcpListener listener)
    {
        while (!_stop)
        {
            TcpClient client;
            try { client = listener.AcceptTcpClient(); }
            catch (Exception)
            {
                if (_stop) break;
                Thread.Sleep(50);
                continue;
            }
            Interlocked.Increment(ref _activeClients);
            Thread worker = new Thread(delegate () { ServeConnection(client); });
            worker.IsBackground = true;
            worker.Name = "http-conn";
            worker.Start();
        }
    }

    /// <summary>一条连接按 keep-alive 反复处理请求；每条连接一个线程，长命令只占住它自己。</summary>
    private static void ServeConnection(TcpClient client)
    {
        try
        {
            using (client)
            {
                client.NoDelay = true;
                client.ReceiveTimeout = 30000;
                NetworkStream stream = client.GetStream();
                RequestReader reader = new RequestReader(stream);
                while (!_stop)
                {
                    string requestLine = reader.ReadLine();
                    if (requestLine == null) break;
                    if (requestLine.Length == 0) continue;
                    Dictionary<string, string> headers = reader.ReadHeaders();
                    if (headers == null) break;
                    string body = reader.ReadBody(headers);
                    if (body == null) break;
                    bool keepAlive = KeepAlive(headers);
                    bool reusable = Respond(stream, requestLine, headers, body);
                    if (!reusable || !keepAlive) break;
                }
            }
        }
        catch (Exception ex)
        {
            if (!IsNormalClose(ex)) Log("http connection error: " + ex.GetType().Name + ": " + ex.Message);
        }
        finally
        {
            Interlocked.Decrement(ref _activeClients);
        }
    }

    /// <summary>对端断开或 30 秒空闲读超时，都是 keep-alive 的正常收尾。</summary>
    private static bool IsNormalClose(Exception ex)
    {
        SocketException socket = ex as SocketException ?? ex.InnerException as SocketException;
        if (socket == null) return false;
        return socket.SocketErrorCode == SocketError.TimedOut
            || socket.SocketErrorCode == SocketError.ConnectionReset
            || socket.SocketErrorCode == SocketError.ConnectionAborted;
    }

    /// <summary>返回 true 表示这条连接可以继续收下一个请求。</summary>
    private static bool Respond(NetworkStream stream, string requestLine, Dictionary<string, string> headers, string body)
    {
        string[] parts = requestLine.Split(' ');
        string method = parts.Length > 0 ? parts[0] : string.Empty;
        string path = parts.Length > 1 ? parts[1] : string.Empty;
        if (!TokenEquals(Bearer(headers)))
        {
            Write(stream, 401, "{\"ok\":false,\"error\":\"unauthorized\"}", false);
            return false;
        }
        if (method == "GET" && path == "/ping")
        {
            Interlocked.Exchange(ref _lastActivityTicks, DateTime.UtcNow.Ticks);
            Write(stream, 200, "{\"ok\":true,\"pid\":" + GetCurrentProcessId() + ",\"session\":" + CurrentSession() + "}");
            return true;
        }
        if (method == "POST" && path == "/command")
        {
            string reply = Handle(body);
            Interlocked.Increment(ref _served);
            Interlocked.Exchange(ref _lastActivityTicks, DateTime.UtcNow.Ticks);
            if (reply == null)
            {
                Write(stream, 200, "{\"ok\":true,\"id\":\"0\",\"exiting\":true}");
                _stop = true;
                return false;
            }
            Write(stream, 200, reply);
            return true;
        }
        Write(stream, 404, "{\"ok\":false,\"error\":\"not found\"}");
        return true;
    }

    private static void Write(NetworkStream stream, int status, string json, bool keepAlive = true)
    {
        byte[] payload = Encoding.UTF8.GetBytes(json);
        string head = "HTTP/1.1 " + status.ToString(CultureInfo.InvariantCulture) + " " + StatusText(status) + "\r\n"
            + "content-type: application/json; charset=utf-8\r\n"
            + "content-length: " + payload.Length.ToString(CultureInfo.InvariantCulture) + "\r\n"
            + (keepAlive ? "connection: keep-alive\r\n\r\n" : "connection: close\r\n\r\n");
        byte[] headBytes = Encoding.ASCII.GetBytes(head);
        stream.Write(headBytes, 0, headBytes.Length);
        stream.Write(payload, 0, payload.Length);
        stream.Flush();
    }

    private static string StatusText(int status)
    {
        if (status == 200) return "OK";
        if (status == 401) return "Unauthorized";
        if (status == 404) return "Not Found";
        return "Error";
    }

    private static bool KeepAlive(Dictionary<string, string> headers)
    {
        string value;
        if (!headers.TryGetValue("connection", out value)) return true;
        return value.IndexOf("close", StringComparison.OrdinalIgnoreCase) < 0;
    }

    private static string Bearer(Dictionary<string, string> headers)
    {
        string value;
        if (!headers.TryGetValue("authorization", out value)) return null;
        if (!value.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return null;
        return value.Substring(7).Trim();
    }

    private static bool TokenEquals(string provided)
    {
        if (string.IsNullOrEmpty(provided) || provided.Length != _token.Length) return false;
        int diff = 0;
        for (int i = 0; i < _token.Length; i++) diff |= provided[i] ^ _token[i];
        return diff == 0;
    }

    private static string NewToken()
    {
        byte[] bytes = new byte[32];
        using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
        StringBuilder hex = new StringBuilder(bytes.Length * 2);
        foreach (byte b in bytes) hex.Append(b.ToString("x2", CultureInfo.InvariantCulture));
        return hex.ToString();
    }

    /// <summary>登记文件路径的稳定短哈希：同一次登录里只允许一个 helper 占住它。</summary>
    private static string StableId(string path)
    {
        uint hash = 2166136261;
        foreach (char c in path.ToLowerInvariant())
        {
            hash ^= c;
            hash *= 16777619;
        }
        return hash.ToString("x8", CultureInfo.InvariantCulture);
    }

    /// <summary>登记文件给宿主读：端口与令牌都由 helper 自己定，宿主重启后按它重连。</summary>
    private static void WriteEndpoint(int port, string id)
    {
        string json = "{\"id\":" + Str(id) + ",\"port\":" + port.ToString(CultureInfo.InvariantCulture)
            + ",\"token\":" + Str(_token) + ",\"pid\":" + GetCurrentProcessId()
            + ",\"session\":" + CurrentSession() + "}";
        string folder = Path.GetDirectoryName(_endpointPath);
        if (!string.IsNullOrEmpty(folder)) Directory.CreateDirectory(folder);
        string temp = _endpointPath + ".tmp";
        File.WriteAllText(temp, json, new UTF8Encoding(false));
        File.Copy(temp, _endpointPath, true);
        File.Delete(temp);
    }

    /// <summary>只删自己写的那份：别的 helper 可能已经把同一路径换成新令牌。</summary>
    private static void RemoveEndpoint()
    {
        try
        {
            if (string.IsNullOrEmpty(_endpointPath) || !File.Exists(_endpointPath)) return;
            if (File.ReadAllText(_endpointPath).Contains(_token)) File.Delete(_endpointPath);
        }
        catch { }
    }

    private sealed class RequestReader
    {
        private readonly Stream _stream;
        private readonly byte[] _buffer = new byte[8192];
        private int _start;
        private int _end;

        public RequestReader(Stream stream) { _stream = stream; }

        private bool Fill()
        {
            _start = 0;
            _end = _stream.Read(_buffer, 0, _buffer.Length);
            return _end > 0;
        }

        public string ReadLine()
        {
            StringBuilder line = new StringBuilder();
            while (true)
            {
                if (_start >= _end && !Fill()) return line.Length > 0 ? line.ToString() : null;
                int index = Array.IndexOf(_buffer, (byte)'\n', _start, _end - _start);
                if (index < 0)
                {
                    line.Append(Encoding.ASCII.GetString(_buffer, _start, _end - _start));
                    _start = _end;
                    if (line.Length > MaxHeaderBytes) return null;
                    continue;
                }
                line.Append(Encoding.ASCII.GetString(_buffer, _start, index - _start));
                _start = index + 1;
                string text = line.ToString();
                return text.EndsWith("\r", StringComparison.Ordinal) ? text.Substring(0, text.Length - 1) : text;
            }
        }

        public Dictionary<string, string> ReadHeaders()
        {
            Dictionary<string, string> headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            int total = 0;
            while (true)
            {
                string line = ReadLine();
                if (line == null) return null;
                if (line.Length == 0) return headers;
                total += line.Length;
                if (total > MaxHeaderBytes) return null;
                int colon = line.IndexOf(':');
                if (colon <= 0) continue;
                headers[line.Substring(0, colon).Trim()] = line.Substring(colon + 1).Trim();
            }
        }

        public string ReadBody(Dictionary<string, string> headers)
        {
            string raw;
            int length = 0;
            if (headers.TryGetValue("content-length", out raw)
                && !int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out length)) return null;
            if (length <= 0) return string.Empty;
            if (length > MaxBodyBytes) return null;
            byte[] body = new byte[length];
            int copied = Math.Min(length, _end - _start);
            Array.Copy(_buffer, _start, body, 0, copied);
            _start += copied;
            while (copied < length)
            {
                int read = _stream.Read(body, copied, length - copied);
                if (read <= 0) return null;
                copied += read;
            }
            return Encoding.UTF8.GetString(body);
        }
    }
}
