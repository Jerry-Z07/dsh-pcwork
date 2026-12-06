// 安全桌面与完整性级别：高权限输入中继、安全桌面输入、控制台判断。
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
    [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktop(string desktop, uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetThreadDesktop(IntPtr desktop);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder buffer, int length, out int needed);

    private static string DesktopNames()
    {
        // 会话里的桌面名不一定就是 Default：我们按它给启动器传，避免把 Medium 进程
        // 投到另一个（空的）桌面上。那里 EnumWindows 一个窗口都没有。
        string station = "?";
        string desk = "?";
        try
        {
            StringBuilder buffer = new StringBuilder(256);
            int needed;
            GetUserObjectInformationW(GetProcessWindowStation(), 2, buffer, 256 * 2, out needed);
            station = buffer.ToString();
            GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, buffer, 256 * 2, out needed);
            desk = buffer.ToString();
        }
        catch (Exception) { }
        return "\"" + station + "\\\\" + desk + "\"";
    }

    // ---------- 完整性级别 ----------
    private const uint SECURITY_MANDATORY_HIGH_RID = 0x3000;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const int TokenIntegrityLevel = 25;

    private static bool _selfBelowHigh;
    private static bool _selfLevelKnown;
    private static bool _highInputNoted;

    /// <summary>
    /// 进程令牌的完整性级别 RID（Medium 0x2000、High 0x3000），取不到回 0。
    /// </summary>
    private static uint IntegrityRid(uint pid)
    {
        if (pid == 0) return 0;
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return 0;
        IntPtr token = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return 0;
            uint needed;
            GetTokenInformation(token, TokenIntegrityLevel, IntPtr.Zero, 0, out needed);
            if (needed == 0) return 0;
            IntPtr buffer = Marshal.AllocHGlobal((int)needed);
            try
            {
                if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, needed, out needed)) return 0;
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                if (count == 0) return 0;
                return (uint)Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally
        {
            if (token != IntPtr.Zero) CloseHandle(token);
            CloseHandle(process);
        }
    }

    private static bool SelfBelowHigh()
    {
        if (!_selfLevelKnown)
        {
            _selfBelowHigh = IntegrityRid(GetCurrentProcessId()) < SECURITY_MANDATORY_HIGH_RID;
            _selfLevelKnown = true;
        }
        return _selfBelowHigh;
    }

    private static bool WindowHigh(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        return IntegrityRid(pid) >= SECURITY_MANDATORY_HIGH_RID;
    }

    private static bool PointHigh(string sx, string sy)
    {
        if (sx == null || sy == null) return false;
        int x, y;
        if (!int.TryParse(sx, out x) || !int.TryParse(sy, out y)) return false;
        return WindowHigh(WindowFromPoint(new POINT { X = x, Y = y }));
    }

    /// <summary>
    /// 这次输入只能由 High 通道执行时返回 true：低于 High 的进程往 High 窗口注入会被 UIPI
    /// 静默丢弃，SendInput 回成功但桌面没有反应。前台是提权窗口时键鼠整体发不进去，
    /// 按键与滚轮落在提权窗口上时同样发不进去；纯移动光标不受目标窗口影响。
    /// </summary>
    private static bool NeedsHighInput(string cmd, string line)
    {
        if (!SelfBelowHigh()) return false;
        bool high = WindowHigh(GetForegroundWindow());
        if (!high && cmd != "move" && cmd != "moveRelative")
            high = PointHigh(Json.Str(line, "x1") ?? Json.Str(line, "x"), Json.Str(line, "y1") ?? Json.Str(line, "y"))
                || PointHigh(Json.Str(line, "x2"), Json.Str(line, "y2"));
        if (high && !_highInputNoted)
        {
            _highInputNoted = true;
            Log("input needs high channel: foreground or target window is elevated");
        }
        if (!high) _highInputNoted = false;
        return high;
    }

    private static bool InputCommand(string cmd)
    {
        if (cmd == "move" || cmd == "moveRelative" || cmd == "type") return true;
        if (cmd == "key" || cmd == "keydown" || cmd == "keyup" || cmd == "chord") return true;
        if (cmd == "click" || cmd == "mousedown" || cmd == "mouseup") return true;
        return cmd == "wheel" || cmd == "drag" || cmd == "hold";
    }

    private static string InfoJson()
    {
        uint sid = CurrentSession();
        IntPtr fg = GetForegroundWindow();
        StringBuilder title = new StringBuilder(256);
        if (fg != IntPtr.Zero) GetWindowTextW(fg, title, 256);
        // 前景窗口所属会话是输入安全的判据：高权限 helper 只允许在本会话有前台窗口时注入
        uint fgPid = 0;
        uint fgSession = 0;
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
        if (fgPid != 0) ProcessIdToSessionId(fgPid, out fgSession);
        POINT cursor; GetCursorPos(out cursor);
        return "\"session\":" + sid
            + ",\"console\":" + WTSGetActiveConsoleSessionId()
            + ",\"pid\":" + GetCurrentProcessId()
            + ",\"user\":\"" + Environment.UserName + "\""
            + ",\"desktop\":\"" + GetSystemMetrics(0) + "x" + GetSystemMetrics(1) + "\""
            + ",\"cursor\":[" + cursor.X + "," + cursor.Y + "]"
            + ",\"foreground\":\"" + title.ToString().Replace("\\", "\\\\").Replace("\"", "'") + "\""
            + ",\"foregroundPid\":" + fgPid
            + ",\"foregroundSession\":" + fgSession
            + ",\"foregroundIl\":" + (fgPid == 0 ? 0 : IntegrityRid(fgPid))
            + ",\"workdir\":\"" + Environment.CurrentDirectory.Replace("\\", "\\\\") + "\""
            + ",\"build\":\"" + BuildStamp + "\""
            + ",\"badge\":" + SessionBadge.InfoJson()
            + ",\"winDesktop\":" + DesktopNames();
    }

    private static string ArgSnapshotPath(string id)
    {
        string dir = _framesDir != null ? _framesDir : Path.Combine(Path.GetTempPath(), "pcwork-frames");
        Directory.CreateDirectory(dir);
        return Path.Combine(dir, "shot_" + id + "_" + DateTime.Now.ToString("HHmmssfff") + ".png");
    }

    /// <summary>
    /// 当前系统光标的位图与热点：接手页按这个在本地绘制，位置即时、形状与桌面一致。
    /// 光标被隐藏（全屏播放之类）时只回 visible:false。
    /// </summary>
    private static string CursorJson()
    {
        CURSORINFO cursor = new CURSORINFO();
        cursor.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (!GetCursorInfo(ref cursor) || (cursor.flags & 1) == 0 || cursor.hCursor == IntPtr.Zero)
            return "\"visible\":false";
        ICONINFO icon;
        if (!GetIconInfo(cursor.hCursor, out icon))
            return "\"visible\":false";
        string image;
        uint hash;
        int width;
        int height;
        try
        {
            // Icon.FromHandle 不接管句柄，Dispose 不会销毁桌面正在用的光标
            using (Icon glyph = Icon.FromHandle(cursor.hCursor))
            using (Bitmap bmp = glyph.ToBitmap())
            {
                width = bmp.Width;
                height = bmp.Height;
                using (MemoryStream stream = new MemoryStream())
                {
                    bmp.Save(stream, ImageFormat.Png);
                    byte[] bytes = stream.ToArray();
                    hash = Fnv1a(bytes);
                    image = Convert.ToBase64String(bytes);
                }
            }
        }
        finally
        {
            if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
            if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
        }
        return "\"visible\":true,\"hash\":\"" + hash.ToString("x8") + "\""
            + ",\"hotspotX\":" + icon.xHotspot + ",\"hotspotY\":" + icon.yHotspot
            + ",\"width\":" + width + ",\"height\":" + height
            + ",\"image\":\"" + image + "\"";
    }

    private static uint Fnv1a(byte[] bytes)
    {
        uint hash = 2166136261u;
        for (int i = 0; i < bytes.Length; i++)
        {
            hash ^= bytes[i];
            hash *= 16777619u;
        }
        return hash;
    }

    private static void SaveScreen(string path)
    {
        Rectangle bounds = new Rectangle(0, 0, GetSystemMetrics(0), GetSystemMetrics(1));
        using (Bitmap bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            }
            bmp.Save(path, ImageFormat.Png);
        }
        Log("snapshot saved: " + path);
    }

    // 高权限输入中继：只处理文件队列里的输入命令。进程由启动器以完整令牌投递到子会话，
    // 不调用 OpenInputDesktop / SetThreadDesktop，桌面绑定交给启动器的 lpDesktop。
    private static int InputRelay(string dir, string token)
    {
        if (string.IsNullOrEmpty(dir)) return 61;
        // 中继在 console 会话里运行时，SendInput 打进的正是用户自己的桌面
        if (InConsoleSession())
        {
            Log("refuse: input relay in console session");
            WriteResult(Path.Combine(dir, "ready.json"), "{\"ok\":false,\"error\":\"console_session_refused\"}");
            return 64;
        }
        uint sessionId;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sessionId)) sessionId = 0;
        Directory.CreateDirectory(dir);
        WriteResult(Path.Combine(dir, "ready.json"), "{\"ok\":true,\"pid\":" + GetCurrentProcessId() + ",\"session\":" + sessionId + ",\"token\":" + Str(token) + "}");
        Log("input relay start dir=" + dir + " pid=" + GetCurrentProcessId() + " session=" + sessionId);
        while (!File.Exists(Path.Combine(dir, "stop")))
        {
            string[] files;
            try { files = Directory.GetFiles(dir, "cmd-*.json"); }
            catch { files = new string[0]; }
            Array.Sort(files, StringComparer.Ordinal);
            foreach (string file in files)
            {
                string text = null;
                try { text = File.ReadAllText(file, Encoding.UTF8).Trim(); }
                catch { }
                if (text == null) continue;
                string name = Path.GetFileName(file);
                string reply;
                if (Json.Str(text, "token") != token)
                {
                    reply = "{\"ok\":false,\"error\":\"bad_token\"}";
                }
                else
                {
                    string command = Json.Str(text, "cmd");
                    uint foreign;
                    // 线程桌面若挂着别的会话的窗口，说明本进程没落在目标会话的桌面上，
                    // 此时的 SendInput 会打进那个会话。宁可拒绝也不发。
                    if (command != "info" && command != "ping" && ForeignDesktopSession(sessionId, out foreign))
                    {
                        Log("input relay refused: desktop belongs to session " + foreign);
                        reply = "{\"ok\":false,\"error\":\"elevated_input_wrong_session\",\"session\":" + sessionId + ",\"desktopSession\":" + foreign + "}";
                    }
                    else
                    {
                        try { reply = Handle(text); }
                        catch (Exception ex) { reply = "{\"ok\":false,\"error\":\"relay_failed\",\"detail\":" + Str(ex.Message) + "}"; }
                    }
                }
                string result = Path.Combine(dir, "res-" + name.Substring(4));
                WriteResult(result, reply);
                try { File.Delete(file); } catch { }
            }
            Thread.Sleep(8);
        }
        Log("input relay stop");
        return 0;
    }

    /** 当前桌面上可见窗口里是否出现别的会话的进程 */
    private static bool ForeignDesktopSession(uint session, out uint foreign)
    {
        uint found = 0;
        EnumWindows(delegate(IntPtr hWnd, IntPtr data)
        {
            if (!IsWindowVisible(hWnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0) return true;
            uint actual;
            if (!ProcessIdToSessionId(pid, out actual)) return true;
            if (actual == session) return true;
            found = actual;
            return false;
        }, IntPtr.Zero);
        foreign = found;
        return found != 0;
    }

    // 当前线程绑定的桌面名；UAC 出现和消失时输入桌面会切换，必须每轮核对
    private static string _secureDesktopName;

    private static string DesktopName(IntPtr desktop)
    {
        if (desktop == IntPtr.Zero) return "";
        StringBuilder buffer = new StringBuilder(256);
        int needed;
        return GetUserObjectInformationW(desktop, 2, buffer, buffer.Capacity * 2, out needed)
            ? buffer.ToString()
            : "";
    }

    /// <summary>
    /// Winlogon 桌面上的 SendInput 需要 DESKTOP_JOURNALPLAYBACK，否则鼠标事件被静默丢弃。
    /// 启动器把进程投到该桌面时 UAC 可能还没切换完，OpenInputDesktop 会先拿到 Default；
    /// 之后同意窗口出现，输入桌面才变成 Winlogon。这里每轮重新取输入桌面并在变化时切换线程，
    /// 否则会一直抓 Default、把键鼠发到普通桌面。绑定结果落盘，安全桌面上没有控制台，只能这样取证。
    /// </summary>
    private static bool AttachSecureDesktopInput(string dir)
    {
        const uint DESKTOP_READOBJECTS = 0x0001;
        const uint DESKTOP_JOURNALPLAYBACK = 0x0020;
        const uint DESKTOP_WRITEOBJECTS = 0x0080;
        const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        uint access = DESKTOP_READOBJECTS | DESKTOP_JOURNALPLAYBACK | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP;
        string stage = "input";
        IntPtr desktop = OpenInputDesktop(0, false, access);
        if (desktop == IntPtr.Zero)
        {
            stage = "winlogon";
            desktop = OpenDesktop("Winlogon", 0, false, access);
        }
        if (desktop == IntPtr.Zero)
        {
            stage = "winsta0-winlogon";
            desktop = OpenDesktop("winsta0\\Winlogon", 0, false, access);
        }
        int openError = desktop == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
        if (desktop == IntPtr.Zero)
        {
            WriteResult(Path.Combine(dir, "attach.json"),
                "{\"stage\":" + Str(stage) + ",\"open\":false,\"openError\":" + openError +
                ",\"bound\":false,\"bindError\":0,\"name\":\"\",\"switched\":false}");
            Log("secure desktop attach failed stage=" + stage + " open=" + openError);
            return false;
        }
        string name = DesktopName(desktop);
        if (_secureDesktop != IntPtr.Zero && string.Equals(name, _secureDesktopName, StringComparison.Ordinal))
        {
            CloseDesktop(desktop);
            WriteResult(Path.Combine(dir, "attach.json"),
                "{\"stage\":" + Str(stage) + ",\"open\":true,\"openError\":0,\"bound\":true,\"bindError\":0" +
                ",\"name\":" + Str(name) + ",\"switched\":false}");
            return true;
        }
        bool bound = SetThreadDesktop(desktop);
        int bindError = bound ? 0 : Marshal.GetLastWin32Error();
        if (!bound)
        {
            CloseDesktop(desktop);
            WriteResult(Path.Combine(dir, "attach.json"),
                "{\"stage\":" + Str(stage) + ",\"open\":true,\"openError\":0,\"bound\":false,\"bindError\":" + bindError +
                ",\"name\":" + Str(name) + ",\"switched\":false}");
            Log("secure desktop attach failed stage=" + stage + " name=" + name + " bind=" + bindError);
            return false;
        }
        IntPtr old = _secureDesktop;
        bool switched = old != IntPtr.Zero;
        _secureDesktop = desktop;
        _secureDesktopName = name;
        if (old != IntPtr.Zero) CloseDesktop(old);
        WriteResult(Path.Combine(dir, "attach.json"),
            "{\"stage\":" + Str(stage) + ",\"open\":true,\"openError\":0,\"bound\":true,\"bindError\":0" +
            ",\"name\":" + Str(name) + ",\"switched\":" + (switched ? "true" : "false") + "}");
        Log("secure desktop input attached via " + stage + " name=" + name + (switched ? " (switched)" : ""));
        return true;
    }

    // 安全桌面 helper：进程由启动器投递到 winsta0\Winlogon。这里只抓帧、写状态、
    // 处理文件队列里的输入；绑定当前输入桌面而不是用户桌面，避免把键鼠送进主桌面。
    private static int SecureDesktop(string dir, string token)
    {
        if (string.IsNullOrEmpty(dir)) return 62;
        uint sessionId;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sessionId)) sessionId = 0;
        // 每个会话一个子目录：console 与子会话的同意窗口可能同时存在，不能互相覆盖帧
        string sessionDir = Path.Combine(dir, "s" + sessionId);
        Directory.CreateDirectory(sessionDir);
        AttachSecureDesktopInput(sessionDir);
        string statusPath = Path.Combine(sessionDir, "status.json");
        string framePath = Path.Combine(sessionDir, "frame.jpg");
        long seq = 0;
        int captureFailures = 0;
        Log("secure desktop start dir=" + sessionDir + " pid=" + GetCurrentProcessId());
        while (!File.Exists(Path.Combine(sessionDir, "stop")))
        {
            // UAC 可能在 helper 启动后才切到安全桌面，每轮重新绑定当前输入桌面
            AttachSecureDesktopInput(sessionDir);
            bool captured = false;
            try
            {
                int width = Math.Max(1, GetSystemMetrics(0));
                int height = Math.Max(1, GetSystemMetrics(1));
                using (Bitmap bmp = CaptureDesktopBitmap(width, height))
                {
                    string tmp = Path.Combine(sessionDir, "frame.tmp.jpg");
                    bmp.Save(tmp, ImageFormat.Jpeg);
                    try
                    {
                        // 读侧每 120ms 取一次 frame.jpg，替换必须原子，否则会读到半个文件
                        if (File.Exists(framePath)) File.Replace(tmp, framePath, null);
                        else File.Move(tmp, framePath);
                    }
                    catch (Exception ex) { Log("secure frame move failed: " + ex.Message); }
                }
                seq++;
                captured = true;
            }
            catch (Exception ex)
            {
                Log("secure desktop capture failed: " + ex.Message);
            }
            if (captured) captureFailures = 0;
            else captureFailures++;
            try
            {
                // 抓帧失败也要刷新状态并继续处理输入，failed 让宿主显示重试而不是隐藏覆盖层；
                // 连续失败次数用于区分偶发抓帧失败与桌面已不可用
                string status = "{\"active\":true,\"session\":" + sessionId + ",\"width\":" + GetSystemMetrics(0) + ",\"height\":" + GetSystemMetrics(1)
                    + ",\"desktop\":" + Str(_secureDesktopName) + ",\"seq\":" + seq + ",\"frame\":\"frame.jpg\",\"updated\":" + NowMs()
                    + (captured ? "" : ",\"failed\":true,\"error\":\"capture_failed\",\"failures\":" + captureFailures)
                    + "}";
                WriteResult(statusPath, status);
                ProcessSecureInputs(sessionDir, token);
            }
            catch (Exception ex)
            {
                Log("secure desktop loop failed: " + ex.Message);
            }
            Thread.Sleep(captured ? 100 : 300);
        }
        WriteResult(statusPath, "{\"active\":false,\"session\":" + sessionId + ",\"updated\":" + NowMs() + "}");
        if (_secureDesktop != IntPtr.Zero)
        {
            CloseDesktop(_secureDesktop);
            _secureDesktop = IntPtr.Zero;
        }
        Log("secure desktop stop");
        return 0;
    }

    private static Bitmap CaptureDesktopBitmap(int width, int height)
    {
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new InvalidOperationException("GetDC failed " + Marshal.GetLastWin32Error());
        IntPtr mem = IntPtr.Zero;
        IntPtr dib = IntPtr.Zero;
        IntPtr old = IntPtr.Zero;
        try
        {
            mem = CreateCompatibleDC(screen);
            dib = CreateCompatibleBitmap(screen, width, height);
            old = SelectObject(mem, dib);
            if (!BitBlt(mem, 0, 0, width, height, screen, 0, 0, 0x00CC0020))
                throw new InvalidOperationException("BitBlt failed " + Marshal.GetLastWin32Error());
            return Image.FromHbitmap(dib);
        }
        finally
        {
            if (old != IntPtr.Zero) SelectObject(mem, old);
            if (dib != IntPtr.Zero) DeleteObject(dib);
            if (mem != IntPtr.Zero) DeleteDC(mem);
            ReleaseDC(IntPtr.Zero, screen);
        }
    }

    private static void ProcessSecureInputs(string dir, string token)
    {
        string[] files;
        try { files = Directory.GetFiles(dir, "input-*.json"); }
        catch { return; }
        Array.Sort(files, StringComparer.Ordinal);
        foreach (string file in files)
        {
            // input-*.json 也匹配 input-res-*.json，结果文件不能被当成请求再执行一遍
            if (Path.GetFileName(file).StartsWith("input-res-", StringComparison.Ordinal)) continue;
            string text = null;
            try { text = File.ReadAllText(file, Encoding.UTF8).Trim(); }
            catch { }
            if (text == null) continue;
            string reply;
            if (Json.Str(text, "token") != token)
            {
                reply = "{\"ok\":false,\"error\":\"bad_token\"}";
            }
            else
            {
                try { reply = Handle(text); }
                catch (Exception ex) { reply = "{\"ok\":false,\"error\":\"secure_input_failed\",\"detail\":" + Str(ex.Message) + "}"; }
            }
            WriteResult(Path.Combine(dir, "input-res-" + Path.GetFileName(file).Substring(6)), reply);
            try { File.Delete(file); } catch { }
        }
    }

    // 提权执行的一次性入口：请求 JSON 由宿主写在文件里，避免命令行再套一层引号。
    // promote=true 时 Exec 会很快回包，这里必须活到 status.json 落盘，否则 waiter 随进程退出。
    // 一次性 High 进程同样只在子会话里跑：落在 console 会话时它就在用户自己的桌面上。
    private static bool InConsoleSession()
    {
        uint sid;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), out sid)) return false;
        return sid == WTSGetActiveConsoleSessionId();
    }
}
