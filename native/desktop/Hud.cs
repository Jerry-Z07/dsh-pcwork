// 主桌面操作提示：一块置顶小牌，告诉正在用电脑的用户「agent 在动你的桌面」。
//
// 四条约束，任一破了这块牌子就比没有更糟：
//   1. 不抢焦点、不吃输入：WS_EX_NOACTIVATE + WS_EX_TRANSPARENT，命中测试直接穿透到下面的窗口，
//      合成指针点在牌子位置也会落到真正的目标上。
//   2. 不进抓帧：牌子是独立窗口，agent 抓的是目标窗口自己的合成表面，画面里不会混进这块牌子。
//   3. 画在物理像素上：牌子尺寸与字号按目标显示器的 DPI 现算，不用分层窗口的常量 alpha，
//      文字走 ClearType 网格对齐，150% 与 200% 缩放下笔画都是实的。
//   4. 自己一条线程跑消息泵：broker 的主线程在处理管道请求，画面不能因为某个动作卡住就停摆。
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

internal static class Hud
{
    private const int WM_APP_REFRESH = 0x8000 + 1;
    private const int WM_APP_HIDE = 0x8000 + 2;
    private const int WS_POPUP = unchecked((int)0x80000000);
    private const int WS_EX_TOPMOST = 0x00000008;
    private const int WS_EX_TRANSPARENT = 0x00000020;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private const int SW_SHOWNOACTIVATE = 4;
    private const int SW_HIDE = 0;
    private const int MONITOR_DEFAULTTONEAREST = 0x00000002;
    private const int WM_APP_BTNS = 0x8000 + 3;
    private const int WM_MOUSEMOVE = 0x0200;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_MOUSELEAVE = 0x02A3;
    private const int WM_SETCURSOR = 0x0020;
    private const uint TME_LEAVE = 0x00000002;
    private static readonly IntPtr IDC_HAND = new IntPtr(32649);

    // 逻辑尺寸（96 DPI 下）：宽 360、高 64；带一句请求文案时多一行，高 86
    private const int BaseWidth = 360;
    private const int BaseHeight = 64;
    private const int BaseHeightNote = 86;
    // 等待态的按钮条：两个按钮各 96 宽、34 高，中间留 8（逻辑像素）
    private const int BaseButtonWidth = 96;
    private const int BaseButtonHeight = 34;
    private const int BaseButtonGap = 8;
    private const int BaseButtonBarWidth = BaseButtonWidth * 2 + BaseButtonGap;

    private static readonly object Sync = new object();
    private static string _title = "";
    private static string _hint = "";
    // 等待态里插在标题与提示之间的一句请求文案：agent 主动请用户做事时用它说明要做什么
    private static string _note = "";
    private static Color _accent = Color.FromArgb(0x2F, 0x7D, 0xE1);
    private static bool _visible;
    private static bool _started;
    private static IntPtr _hwnd;
    private static Thread _thread;
    private static OverlayWndProc _proc;
    private static float _scale = 1f;
    private static int _width = BaseWidth;
    private static int _height = BaseHeight;
    private static int _lastError;
    private static IntPtr _btnHwnd;
    private static OverlayWndProc _btnProc;
    private static bool _waiting;
    private static string _click;
    private static int _hover = -1;
    private static int _btnWidth = BaseButtonBarWidth;
    private static int _btnHeight = BaseButtonHeight;
    private static RECT _rectResume;
    private static RECT _rectStop;
    // 租约的到期时刻（Environment.TickCount 口径）：到期就自己收牌，免得 agent 停手后牌子一直挂在屏幕上
    private static int _until;
    private static int _ttlMs = 30000;


    /// <summary>逻辑像素换物理像素（按牌子所在显示器的 DPI）。</summary>
    private static int Px(int value)
    {
        return OverlayWindow.Px(value, _scale);
    }

    /// <summary>把一句可能带换行、又太长的话压成一行，超长截断加省略号。</summary>
    private static string OneLine(string text, int max)
    {
        return OverlayWindow.OneLine(text, max);
    }

    /// <summary>起一次 UI 线程。重复调用无副作用。</summary>
    public static void Start()
    {
        lock (Sync)
        {
            if (_started) return;
            _started = true;
        }
        _thread = new Thread(Pump);
        _thread.IsBackground = true;
        _thread.Name = "pcwork-hud";
        _thread.Start();
    }

    private static void Pump()
    {
        _proc = WndProc;
        int error;
        if (!OverlayWindow.Register("PcworkHudWindow", _proc, out error)) _lastError = error;

        // 不分层：常量 alpha 会让下层画面透上来，白底页面上笔画看着发虚
        int exStyle = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        _hwnd = OverlayWindow.Create("PcworkHudWindow", exStyle, _width, _height, out error);
        if (_hwnd == IntPtr.Zero)
        {
            _lastError = error;
            return;
        }

        // 按钮条是另一个窗口：牌子本身必须保持穿透，只有这块小条吃点击，
        // 而且要能拿到鼠标消息，所以不能带 WS_EX_TRANSPARENT。
        _btnProc = ButtonProc;
        if (!OverlayWindow.Register("PcworkHudButtons", _btnProc, out error)) _lastError = error;
        int btnExStyle = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        _btnHwnd = OverlayWindow.Create("PcworkHudButtons", btnExStyle, _btnWidth, _btnHeight, out error);
        if (_btnHwnd == IntPtr.Zero) _lastError = error;

        OverlayWindow.Run();
    }

    private static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_APP_REFRESH)
        {
            Paint(hwnd);
            return IntPtr.Zero;
        }
        if (msg == WM_APP_HIDE)
        {
            OverlayNative.ShowWindow(hwnd, SW_HIDE);
            lock (Sync) { _visible = false; }
            return IntPtr.Zero;
        }
        if (msg == 0x0113) // WM_TIMER：1=收工后到点收起，2=租约到期自检
        {
            if (wParam == new IntPtr(2))
            {
                bool expired;
                lock (Sync) { expired = _visible && !_waiting && unchecked(Environment.TickCount - _until) > 0; }
                if (expired)
                {
                    OverlayNative.KillTimer(hwnd, new IntPtr(2));
                    OverlayNative.ShowWindow(hwnd, SW_HIDE);
                    lock (Sync) { _visible = false; }
                    if (_btnHwnd != IntPtr.Zero) OverlayNative.PostMessage(_btnHwnd, WM_APP_BTNS, IntPtr.Zero, IntPtr.Zero);
                }
                return IntPtr.Zero;
            }
            OverlayNative.KillTimer(hwnd, new IntPtr(1));
            OverlayNative.ShowWindow(hwnd, SW_HIDE);
            lock (Sync) { _visible = false; _waiting = false; }
            if (_btnHwnd != IntPtr.Zero) OverlayNative.PostMessage(_btnHwnd, WM_APP_BTNS, IntPtr.Zero, IntPtr.Zero);
            return IntPtr.Zero;
        }
        if (msg == 0x000F) // WM_PAINT
        {
            PAINTSTRUCT ps;
            OverlayNative.BeginPaint(hwnd, out ps);
            OverlayNative.EndPaint(hwnd, ref ps);
            return IntPtr.Zero;
        }
        return OverlayNative.DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private static void Paint(IntPtr hwnd)
    {
        string title;
        string hint;
        string note;
        Color accent;
        int width;
        int height;
        lock (Sync)
        {
            title = _title;
            hint = _hint;
            note = _note;
            accent = _accent;
            width = _width;
            height = _height;
        }

        using (Graphics g = Graphics.FromHwnd(hwnd))
        {
            // 明确网格对齐的 ClearType：默认的 AntiAlias 在深色底上笔画发灰
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.FromArgb(24, 26, 30));
            using (SolidBrush bar = new SolidBrush(accent))
                g.FillRectangle(bar, 0, 0, Px(4), height);
            using (Pen edge = new Pen(Color.FromArgb(58, 62, 70)))
                g.DrawRectangle(edge, 0, 0, width - 1, height - 1);
            // 字号按像素给，避免 pt → px 出现小数 em 让笔画发糊
            using (Font font = new Font("Microsoft YaHei UI", Px(17), FontStyle.Bold, GraphicsUnit.Pixel))
            using (SolidBrush ink = new SolidBrush(Color.FromArgb(0xFA, 0xFB, 0xFC)))
                g.DrawString(title, font, ink, Px(14), Px(7));
            bool hasNote = note != null && note.Length > 0;
            if (hasNote)
            {
                using (Font font = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel))
                using (SolidBrush ask = new SolidBrush(Color.FromArgb(0xE8, 0xED, 0xF5)))
                    g.DrawString(note, font, ask, Px(14), Px(32));
            }
            using (Font font = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel))
            using (SolidBrush dim = new SolidBrush(Color.FromArgb(0xC2, 0xC8, 0xD2)))
                g.DrawString(hint, font, dim, Px(14), Px(hasNote ? 56 : 34));
        }
    }

    /// <summary>把牌子摆到目标窗口所在显示器的右上角，尺寸按这块显示器的 DPI 定。</summary>
    private static void Place(IntPtr target, IntPtr self)
    {
        IntPtr monitor = OverlayNative.MonitorFromWindow(target == IntPtr.Zero ? self : target, MONITOR_DEFAULTTONEAREST);
        MONITORINFO info = new MONITORINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(MONITORINFO));
        int right = 1920;
        int top = 0;
        if (OverlayNative.GetMonitorInfo(monitor, ref info))
        {
            right = info.rcWork.Right;
            top = info.rcWork.Top;
        }
        // 先落到目标显示器（不改尺寸），再问这块显示器的 DPI，才能算出正确的物理像素尺寸
        OverlayNative.SetWindowPos(self, HWND_TOPMOST, right - Px(BaseWidth) - Px(24), top + Px(24), 0, 0,
            SWP_NOSIZE | SWP_NOACTIVATE);
        uint dpi = OverlayNative.GetDpiForWindow(self);
        if (dpi != 0) _scale = dpi / 96f;
        lock (Sync)
        {
            _width = Px(BaseWidth);
            _height = Px(_note != null && _note.Length > 0 ? BaseHeightNote : BaseHeight);
        }
        OverlayNative.SetWindowPos(self, HWND_TOPMOST, right - _width - Px(24), top + Px(24), _width, _height, SWP_NOACTIVATE);
    }

    /// <summary>立租约时亮牌：告诉用户「现在这块桌面由 agent 在动」。</summary>
    public static void Enter(IntPtr target, int totalActions, int ttlMs)
    {
        Start();
        lock (Sync)
        {
            _title = "PCWork 正在操作这块桌面";
            _hint = "动作 " + Math.Max(totalActions, 1).ToString(CultureInfo.InvariantCulture) + " 次以内；操作鼠标或键盘就会交还给你";
            _note = "";
            _accent = Color.FromArgb(0x2F, 0x7D, 0xE1);
            _visible = true;
            _ttlMs = ttlMs > 0 ? ttlMs : 30000;
            _until = Environment.TickCount + _ttlMs;
        }
        IntPtr hwnd = _hwnd;
        if (hwnd == IntPtr.Zero) { StartAndWait(); hwnd = _hwnd; }
        if (hwnd == IntPtr.Zero) return;
        OverlayNative.KillTimer(hwnd, new IntPtr(1));
        OverlayNative.SetTimer(hwnd, new IntPtr(2), 1000, IntPtr.Zero);
        Place(target, hwnd);
        OverlayNative.ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        OverlayNative.InvalidateRect(hwnd, IntPtr.Zero, false);
        OverlayNative.PostMessage(hwnd, WM_APP_REFRESH, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>动作计数变了就刷一行字，牌子本身不动；这一下也把租约到期时刻往后推。</summary>
    public static void Progress(int used, int total)
    {
        lock (Sync)
        {
            if (!_visible) return;
            _until = Environment.TickCount + _ttlMs;
            _title = "PCWork 正在操作这块桌面 · " + used.ToString(CultureInfo.InvariantCulture)
                + "/" + Math.Max(total, 1).ToString(CultureInfo.InvariantCulture);
        }
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.PostMessage(hwnd, WM_APP_REFRESH, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>收工或被用户接手：换成一句话，两秒半后自己消失。</summary>
    public static void Leave(bool byUser, string why)
    {
        lock (Sync)
        {
            if (!_visible) return;
            _title = byUser ? "你接手了，PCWork 停手" : "PCWork 已停止操作";
            _hint = why ?? "桌面还给你";
            _note = "";
            _accent = byUser ? Color.FromArgb(0xE0, 0x8C, 0x2A) : Color.FromArgb(0x3C, 0x9E, 0x5F);
        }
        IntPtr hwnd = _hwnd;
        if (hwnd == IntPtr.Zero) return;
        OverlayNative.InvalidateRect(hwnd, IntPtr.Zero, false);
        OverlayNative.PostMessage(hwnd, WM_APP_REFRESH, IntPtr.Zero, IntPtr.Zero);
        OverlayNative.KillTimer(hwnd, new IntPtr(2));
        OverlayNative.SetTimer(hwnd, new IntPtr(1), 2500, IntPtr.Zero);
    }

    /// <summary>
    /// 用户被观测到动过键鼠之后摆出的等待态：牌子转橙，下面浮出「继续」「收工」两个按钮。
    /// 这时候 broker 不再动手，等用户在屏幕上点一下。
    /// </summary>
    public static void WaitForUser(IntPtr target)
    {
        WaitForUser(target, null);
    }

    /// <summary>
    /// 同上，另加一句请求文案：agent 主动停手请用户做事（登录、验证码、输密码）时说明要做什么。
    /// 文案空则只显示标题与提示两行。
    /// </summary>
    public static void WaitForUser(IntPtr target, string note)
    {
        Start();
        lock (Sync)
        {
            // 已经在等就不再清空：用户可能比模型早一步点了「继续」，那个点击要留给 waitpoll 取。
            if (!_waiting) _click = null;
            _waiting = true;
            _hover = -1;
            _note = OneLine(note, 24);
            // 带文案的是 agent 自己停手请用户做事；不带的只是被用户抢了键鼠之后等交回
            _title = _note.Length > 0 ? "PCWork 请你接手" : "PCWork 停手，等你接手";
            _hint = "做完点「继续」交回给 PCWork，点「收工」就到这里";
            _accent = Color.FromArgb(0xE0, 0x8C, 0x2A);
            _visible = true;
        }
        IntPtr hwnd = _hwnd;
        if (hwnd == IntPtr.Zero) { StartAndWait(); hwnd = _hwnd; }
        if (hwnd == IntPtr.Zero) return;
        OverlayNative.KillTimer(hwnd, new IntPtr(1));
        OverlayNative.KillTimer(hwnd, new IntPtr(2));
        Place(target, hwnd);
        OverlayNative.ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        OverlayNative.PostMessage(hwnd, WM_APP_REFRESH, IntPtr.Zero, IntPtr.Zero);
        PlaceButtons(hwnd);
    }

    /// <summary>取走用户点的那个按钮（resume / stop），取一次就清空，没点返回 null。</summary>
    public static string TakeClick()
    {
        lock (Sync)
        {
            string click = _click;
            _click = null;
            return click;
        }
    }

    /// <summary>用户点完之后收掉按钮，牌子换成一句结果，两秒半后自收。</summary>
    public static void WaitDone(string click)
    {
        bool resumed = click == "resume";
        lock (Sync)
        {
            _waiting = false;
            _click = null;
            _hover = -1;
            _title = resumed ? "接着干，稍等" : "收工，桌面还给你";
            _hint = resumed ? "PCWork 会重新看一眼屏幕再动手" : "PCWork 停在这里，等你发话";
            _note = "";
            _accent = Color.FromArgb(0x3C, 0x9E, 0x5F);
        }
        if (_btnHwnd != IntPtr.Zero) OverlayNative.PostMessage(_btnHwnd, WM_APP_BTNS, IntPtr.Zero, IntPtr.Zero);
        IntPtr hwnd = _hwnd;
        if (hwnd == IntPtr.Zero) return;
        OverlayNative.InvalidateRect(hwnd, IntPtr.Zero, false);
        OverlayNative.PostMessage(hwnd, WM_APP_REFRESH, IntPtr.Zero, IntPtr.Zero);
        OverlayNative.KillTimer(hwnd, new IntPtr(2));
        OverlayNative.SetTimer(hwnd, new IntPtr(1), 2500, IntPtr.Zero);
    }

    /// <summary>没等到用户：按钮收走，牌子照常自收。</summary>
    public static void StopWaiting()
    {
        lock (Sync)
        {
            if (!_waiting) return;
            _waiting = false;
            _click = null;
            _hover = -1;
        }
        if (_btnHwnd != IntPtr.Zero) OverlayNative.PostMessage(_btnHwnd, WM_APP_BTNS, IntPtr.Zero, IntPtr.Zero);
        Leave(false, "没等到你，PCWork 停在这里");
    }

    /// <summary>现在是不是在等用户点按钮（排障用）。</summary>
    public static bool Waiting() { lock (Sync) { return _waiting; } }

    /// <summary>立刻收起，不留残影（broker 退出时用）。</summary>
    public static void Shutdown()
    {
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.PostMessage(hwnd, WM_APP_HIDE, IntPtr.Zero, IntPtr.Zero);
        IntPtr btn = _btnHwnd;
        if (btn != IntPtr.Zero) OverlayNative.PostMessage(btn, WM_APP_BTNS, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>牌子窗口的句柄，0 表示还没建起来（排障用）。</summary>
    public static IntPtr Handle()
    {
        StartAndWait();
        return _hwnd;
    }

    /// <summary>牌子所在显示器的 DPI，96 表示没缩放（排障用）。</summary>
    public static float DpiX()
    {
        lock (Sync) { return _scale * 96f; }
    }

    /// <summary>牌子当前的物理尺寸（排障用）。</summary>
    public static int Width() { lock (Sync) { return _width; } }

    /// <summary>牌子当前的物理高度（排障用）。</summary>
    public static int Height() { lock (Sync) { return _height; } }

    /// <summary>牌子当前是否露在屏幕上（排障用）。</summary>
    public static bool Visible() { lock (Sync) { return _visible; } }

    /// <summary>建窗失败时的 Win32 错误码，0 表示没失败（排障用）。</summary>
    public static int LastError() { return _lastError; }

    /// <summary>按钮条贴在牌子右下角，尺寸按同一块显示器的 DPI 算。</summary>
    private static void PlaceButtons(IntPtr card)
    {
        IntPtr btn = _btnHwnd;
        if (btn == IntPtr.Zero) return;
        RECT cardRect;
        if (!OverlayNative.GetWindowRect(card, out cardRect)) return;
        OverlayNative.SetWindowPos(btn, HWND_TOPMOST, cardRect.Right - Px(BaseButtonBarWidth), cardRect.Bottom + Px(8), 0, 0,
            SWP_NOSIZE | SWP_NOACTIVATE);
        uint dpi = OverlayNative.GetDpiForWindow(btn);
        if (dpi != 0) _scale = dpi / 96f;
        lock (Sync)
        {
            _btnWidth = Px(BaseButtonBarWidth);
            _btnHeight = Px(BaseButtonHeight);
            int width = Px(BaseButtonWidth);
            _rectResume = NewRect(0, 0, width, _btnHeight);
            _rectStop = NewRect(width + Px(BaseButtonGap), 0, width, _btnHeight);
        }
        OverlayNative.SetWindowPos(btn, HWND_TOPMOST, cardRect.Right - _btnWidth, cardRect.Bottom + Px(8), _btnWidth, _btnHeight, SWP_NOACTIVATE);
        OverlayNative.ShowWindow(btn, SW_SHOWNOACTIVATE);
        OverlayNative.InvalidateRect(btn, IntPtr.Zero, false);
    }

    private static RECT NewRect(int left, int top, int width, int height)
    {
        RECT rect = new RECT();
        rect.Left = left;
        rect.Top = top;
        rect.Right = left + width;
        rect.Bottom = top + height;
        return rect;
    }

    private static int HitButton(int x, int y)
    {
        RECT resume;
        RECT stop;
        lock (Sync) { resume = _rectResume; stop = _rectStop; }
        return OverlayWindow.HitButton(resume, stop, 2, x, y);
    }

    private static IntPtr ButtonProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_APP_BTNS)
        {
            OverlayNative.ShowWindow(hwnd, SW_HIDE);
            lock (Sync) { _hover = -1; }
            return IntPtr.Zero;
        }
        if (msg == 0x000F) // WM_PAINT
        {
            PAINTSTRUCT ps;
            OverlayNative.BeginPaint(hwnd, out ps);
            OverlayNative.EndPaint(hwnd, ref ps);
            PaintButtons(hwnd);
            return IntPtr.Zero;
        }
        if (msg == WM_MOUSEMOVE)
        {
            long packed = lParam.ToInt64();
            int x = (short)(packed & 0xFFFF);
            int y = (short)((packed >> 16) & 0xFFFF);
            int hot = HitButton(x, y);
            bool changed;
            lock (Sync) { changed = _hover != hot; _hover = hot; }
            if (changed) OverlayNative.InvalidateRect(hwnd, IntPtr.Zero, false);
            TRACKMOUSEEVENT track = new TRACKMOUSEEVENT();
            track.cbSize = (uint)Marshal.SizeOf(typeof(TRACKMOUSEEVENT));
            track.dwFlags = TME_LEAVE;
            track.hwndTrack = hwnd;
            OverlayNative.TrackMouseEvent(ref track);
            return IntPtr.Zero;
        }
        if (msg == WM_MOUSELEAVE)
        {
            lock (Sync) { _hover = -1; }
            OverlayNative.InvalidateRect(hwnd, IntPtr.Zero, false);
            return IntPtr.Zero;
        }
        if (msg == WM_SETCURSOR)
        {
            int hot;
            lock (Sync) { hot = _hover; }
            if (hot >= 0)
            {
                OverlayNative.SetCursor(OverlayNative.LoadCursorW(IntPtr.Zero, IDC_HAND));
                return new IntPtr(1);
            }
            return OverlayNative.DefWindowProc(hwnd, msg, wParam, lParam);
        }
        if (msg == WM_LBUTTONUP)
        {
            long packed = lParam.ToInt64();
            int x = (short)(packed & 0xFFFF);
            int y = (short)((packed >> 16) & 0xFFFF);
            int hot = HitButton(x, y);
            if (hot >= 0)
            {
                lock (Sync) { _click = hot == 0 ? "resume" : "stop"; _hover = -1; }
                OverlayNative.ShowWindow(hwnd, SW_HIDE);
            }
            return IntPtr.Zero;
        }
        return OverlayNative.DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private static void PaintButtons(IntPtr hwnd)
    {
        int width;
        int height;
        int hover;
        RECT resume;
        RECT stop;
        lock (Sync)
        {
            width = _btnWidth;
            height = _btnHeight;
            hover = _hover;
            resume = _rectResume;
            stop = _rectStop;
        }
        using (Graphics g = Graphics.FromHwnd(hwnd))
        {
            OverlayWindow.PaintButtonBar(g, width, height, resume, stop, 2, hover, "继续", "收工", 1, 0, _scale);
        }
    }

    private static void StartAndWait()
    {
        Start();
        for (int i = 0; i < 50 && _hwnd == IntPtr.Zero; i++) Thread.Sleep(10);
    }
}