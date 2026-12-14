// agent 指针覆盖层：置顶、点击穿透、按光标位置绘制 PointerTheme。
// 只做展示，不注入输入；用户接手或抢占时冻结原位并整体淡出。
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

internal static class PointerOverlay
{
    private const int WM_APP_SYNC = 0x8000 + 1;
    private const int WM_APP_SUSPEND = 0x8000 + 2;
    private const int WM_APP_RESUME = 0x8000 + 3;
    private const int WM_TIMER = 0x0113;
    private const int WM_PAINT = 0x000F;
    private const int WM_CLOSE = 0x0010;
    private const int WM_DESTROY = 0x0002;
    private const int WM_NCHITTEST = 0x0084;
    private const int WM_MOUSEACTIVATE = 0x0021;
    private const int GHOST_MS = 1200;
    private const int HOLD_MS = 1200;
    private const int MARKER_BUSY_FRAME_MS = 60;
    private const int AGENT_LOGICAL_SIZE = 64;
    private const int MARKER_LOGICAL_SIZE = 96;
    private const int PRESS_IN_MS = 75;
    private const int PRESS_OUT_MS = 170;
    private const int RIPPLE_MS = 680;
    private const int BREATH_MS = 2730;
    private const int BREATH_FRAME_MS = 50;
    private const int EFFECT_MARGIN = 40;
    private const float PRESS_SCALE = 0.84f;
    private static readonly IntPtr TimerId = new IntPtr(1);
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    private static readonly object Sync = new object();
    private static PointerVariant _variant = PointerVariant.Agent;
    private static int _timerMs = 33;
    private static bool _threadStarted;
    private static bool _seen;
    private static bool _visible;
    private static bool _ghost;
    private static bool _followCursor = true;
    private static bool _pressed;
    private static bool _busy;
    private static bool _suspended;
    private static string _control = "agent";
    private static int _anchorX;
    private static int _anchorY;
    private static long _ghostStartMs;
    private static long _holdUntilMs;
    private static int _lastX;
    private static int _lastY;
    private static int _lastAlpha = 255;
    private static bool _rendered;
    private static PointerState _renderedState = PointerState.Idle;
    private static int _renderedFrame = -1;
    private static int _pixelSize;
    private static int _dpi = 96;
    private static int _markerFrames = -1;
    private static long _pressAtMs;
    private static long _releaseAtMs;
    private static long _rippleAtMs;
    private static float _renderedScale = 1f;
    private static long _renderedRipple = -1;
    private static int _renderedBreath = -1;

    private static IntPtr _hwnd;
    private static Thread _thread;
    private static OverlayWndProc _proc;
    private static int _lastError;
    private static string _lastErrorText;
    private static Bitmap _bitmap;
    private static IntPtr _memDc;
    private static IntPtr _dib;
    private static IntPtr _dibBits;
    private static IntPtr _oldObject;
    private static int _movedX = int.MinValue;
    private static int _movedY = int.MinValue;
    private static bool _windowShown;

    private static long NowMs()
    {
        return Clock.ElapsedMilliseconds;
    }

    /// <summary>起覆盖窗口线程。重复调用无副作用。</summary>
    internal static void Start(PointerVariant variant)
    {
        lock (Sync)
        {
            _variant = variant;
            _timerMs = variant == PointerVariant.Marker ? 16 : 33;
            if (_threadStarted) return;
            _threadStarted = true;
        }
        _thread = new Thread(Pump);
        _thread.IsBackground = true;
        _thread.Name = "pcwork-pointer";
        _thread.Start();
    }

    private static void Pump()
    {
        try
        {
            _proc = WndProc;
            int error;
            if (!OverlayWindow.Register("PcworkPointerOverlay", _proc, out error)) _lastError = error;
            int exStyle = OverlayNative.WS_EX_LAYERED | OverlayNative.WS_EX_TOPMOST | OverlayNative.WS_EX_TRANSPARENT
                | OverlayNative.WS_EX_TOOLWINDOW | OverlayNative.WS_EX_NOACTIVATE;
            _hwnd = OverlayWindow.Create("PcworkPointerOverlay", exStyle, 1, 1, out error);
            if (_hwnd == IntPtr.Zero)
            {
                _lastError = error;
                return;
            }
            OverlayNative.SetTimer(_hwnd, TimerId, (uint)_timerMs, IntPtr.Zero);
            OverlayWindow.Run();
        }
        catch (Exception ex)
        {
            RecordError(ex);
        }
    }

    private static void RecordError(Exception ex)
    {
        _lastError = ex.HResult;
        _lastErrorText = ex.GetType().Name + ": " + ex.Message;
        try { Console.Error.WriteLine("pointer overlay: " + _lastErrorText); }
        catch (Exception) { }
    }

    private static void SafeTick()
    {
        try
        {
            Tick();
        }
        catch (Exception ex)
        {
            RecordError(ex);
        }
    }

    private static IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_TIMER || msg == WM_APP_SYNC)
        {
            SafeTick();
            return IntPtr.Zero;
        }
        if (msg == WM_APP_SUSPEND)
        {
            HideWindow();
            return IntPtr.Zero;
        }
        if (msg == WM_APP_RESUME)
        {
            SafeTick();
            return IntPtr.Zero;
        }
        if (msg == WM_NCHITTEST) return new IntPtr(OverlayNative.HTTRANSPARENT);
        if (msg == WM_MOUSEACTIVATE) return new IntPtr(OverlayNative.MA_NOACTIVATE);
        if (msg == WM_PAINT)
        {
            PAINTSTRUCT ps;
            OverlayNative.BeginPaint(hwnd, out ps);
            OverlayNative.EndPaint(hwnd, ref ps);
            return IntPtr.Zero;
        }
        if (msg == WM_CLOSE)
        {
            OverlayNative.KillTimer(hwnd, TimerId);
            OverlayNative.DestroyWindow(hwnd);
            return IntPtr.Zero;
        }
        if (msg == WM_DESTROY)
        {
            OverlayNative.PostQuitMessage(0);
            return IntPtr.Zero;
        }
        return OverlayNative.DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private static void Wake()
    {
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.PostMessage(hwnd, (uint)WM_APP_SYNC, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>用户接手：停在最后位置并整体淡出，不跟随用户光标。</summary>
    internal static void SetControl(string control)
    {
        if (control == "user")
        {
            lock (Sync)
            {
                _control = "user";
                _pressed = false;
            }
            Release();
            return;
        }
        bool wake = false;
        lock (Sync)
        {
            bool changed = _control != "agent";
            _control = "agent";
            _pressed = false;
            if (_seen && (changed || _ghost || !_visible))
            {
                _ghost = false;
                _holdUntilMs = 0;
                _visible = true;
                _followCursor = true;
                _lastAlpha = 255;
                _rendered = false;
                wake = true;
            }
        }
        if (wake) Wake();
    }

    internal static void SetBusy(bool busy)
    {
        bool wake;
        lock (Sync)
        {
            wake = _busy != busy;
            _busy = busy;
        }
        if (wake) Wake();
    }

    internal static void SetPressed(bool pressed)
    {
        bool wake;
        lock (Sync)
        {
            wake = _pressed != pressed;
            _pressed = pressed;
            long now = NowMs();
            if (pressed)
            {
                _pressAtMs = now;
                _rippleAtMs = now;
            }
            else if (_pressAtMs != 0)
            {
                _releaseAtMs = now;
                _pressAtMs = 0;
            }
        }
        if (wake) Wake();
    }

    /// <summary>agent 第一次有指针动作时出现，之后停在最后位置。</summary>
    internal static void NotePointerInput()
    {
        lock (Sync)
        {
            _seen = true;
            if (_control != "user" && !_ghost && !_suspended)
            {
                _visible = true;
                _followCursor = true;
                _lastAlpha = 255;
                POINT point;
                if (OverlayNative.GetCursorPos(out point))
                {
                    _lastX = point.X;
                    _lastY = point.Y;
                }
            }
        }
        Wake();
    }

    /// <summary>主桌面动作开始：标记落在动作坐标，执行期间显示忙状态。</summary>
    internal static void BeginAction(int x, int y)
    {
        lock (Sync)
        {
            _seen = true;
            _visible = true;
            _ghost = false;
            _holdUntilMs = 0;
            _busy = true;
            _pressed = false;
            _anchorX = x;
            _anchorY = y;
            _lastX = x;
            _lastY = y;
            _followCursor = false;
            _lastAlpha = 255;
            _rendered = false;
            _rippleAtMs = NowMs();
        }
        Wake();
    }

    internal static void FollowCursor(bool follow)
    {
        lock (Sync) { _followCursor = follow; }
        Wake();
    }

    /// <summary>主桌面动作结束：标记停在最后位置，短暂停留后淡出。</summary>
    internal static void EndAction()
    {
        lock (Sync)
        {
            _busy = false;
            _pressed = false;
            if (_variant == PointerVariant.Marker && _visible && !_ghost)
            {
                _anchorX = _lastX;
                _anchorY = _lastY;
                _followCursor = false;
                _holdUntilMs = NowMs() + HOLD_MS;
            }
        }
        Wake();
    }

    /// <summary>抢占或租约释放：停在原位淡出，不瞬间消失。</summary>
    internal static void Release()
    {
        lock (Sync)
        {
            if (!_seen || !_visible || _ghost) return;
            _ghost = true;
            _ghostStartMs = NowMs();
            _holdUntilMs = 0;
            _followCursor = false;
            _anchorX = _lastX;
            _anchorY = _lastY;
        }
        Wake();
    }

    internal static void Hide()
    {
        lock (Sync)
        {
            _visible = false;
            _ghost = false;
            _holdUntilMs = 0;
        }
        Wake();
    }

    /// <summary>抓帧期间同步收起；避免某些抓屏路径把覆盖层带进 agent 的快照。</summary>
    internal static void SuspendForShot()
    {
        lock (Sync) { _suspended = true; }
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.SendMessage(hwnd, (uint)WM_APP_SUSPEND, IntPtr.Zero, IntPtr.Zero);
    }

    internal static void ResumeAfterShot()
    {
        lock (Sync) { _suspended = false; }
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.SendMessage(hwnd, (uint)WM_APP_RESUME, IntPtr.Zero, IntPtr.Zero);
    }

    internal static void Shutdown()
    {
        lock (Sync)
        {
            _visible = false;
            _ghost = false;
            _holdUntilMs = 0;
        }
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) OverlayNative.PostMessage(hwnd, (uint)WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    }

    internal static string InfoJson()
    {
        bool visible;
        bool ghost;
        bool pressed;
        bool busy;
        bool seen;
        string control;
        int x;
        int y;
        int dpi;
        int error;
        string detail;
        lock (Sync)
        {
            visible = _visible;
            ghost = _ghost;
            pressed = _pressed;
            busy = _busy;
            seen = _seen;
            control = _control;
            x = _lastX;
            y = _lastY;
            dpi = _dpi;
            error = _lastError;
            detail = _lastErrorText;
        }
        string state = pressed ? "drag" : busy ? "busy" : "idle";
        return "{\"visible\":" + (visible ? "true" : "false")
            + ",\"seen\":" + (seen ? "true" : "false")
            + ",\"ghost\":" + (ghost ? "true" : "false")
            + ",\"state\":\"" + state + "\""
            + ",\"control\":\"" + control + "\""
            + ",\"x\":" + x
            + ",\"y\":" + y
            + ",\"dpi\":" + dpi
            + ",\"frame\":" + _renderedFrame
            + ",\"error\":" + error
            + ",\"detail\":\"" + Escape(detail) + "\""
            + "}";
    }

    private static string Escape(string text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        return text.Replace("\\", "\\\\").Replace("\"", "'").Replace("\r", " ").Replace("\n", " ");
    }

    private static void Tick()
    {
        PointerVariant variant;
        bool visible;
        bool ghost;
        bool follow;
        bool pressed;
        bool busy;
        bool suspended;
        int anchorX;
        int anchorY;
        int lastX;
        int lastY;
        long ghostStart;
        long pressAt;
        long releaseAt;
        long rippleAt;
        lock (Sync)
        {
            if (_suspended) return;
            if (_variant == PointerVariant.Agent && _control == "user" && _visible && !_ghost)
            {
                _ghost = true;
                _ghostStartMs = NowMs();
                _holdUntilMs = 0;
                _followCursor = false;
                _anchorX = _lastX;
                _anchorY = _lastY;
            }
            if (_variant == PointerVariant.Marker && _visible && !_ghost && _holdUntilMs > 0 && NowMs() >= _holdUntilMs)
            {
                _ghost = true;
                _ghostStartMs = NowMs();
                _holdUntilMs = 0;
                _followCursor = false;
                _anchorX = _lastX;
                _anchorY = _lastY;
            }
            variant = _variant;
            visible = _visible;
            ghost = _ghost;
            follow = _followCursor;
            pressed = _pressed;
            busy = _busy;
            suspended = _suspended;
            anchorX = _anchorX;
            anchorY = _anchorY;
            lastX = _lastX;
            lastY = _lastY;
            ghostStart = _ghostStartMs;
            pressAt = _pressAtMs;
            releaseAt = _releaseAtMs;
            rippleAt = _rippleAtMs;
        }
        if (suspended || !visible)
        {
            HideWindow();
            return;
        }

        int x;
        int y;
        if (ghost)
        {
            x = lastX;
            y = lastY;
        }
        else if (follow || variant == PointerVariant.Agent)
        {
            POINT point;
            if (OverlayNative.GetCursorPos(out point))
            {
                x = point.X;
                y = point.Y;
            }
            else
            {
                x = lastX;
                y = lastY;
            }
        }
        else
        {
            x = anchorX;
            y = anchorY;
        }

        int alpha = 255;
        if (ghost)
        {
            if (ghostStart == 0)
            {
                lock (Sync) { _ghostStartMs = NowMs(); }
                ghostStart = NowMs();
            }
            long elapsed = NowMs() - ghostStart;
            if (elapsed >= GHOST_MS)
            {
                lock (Sync)
                {
                    _visible = false;
                    _ghost = false;
                    _rendered = false;
                }
                HideWindow();
                return;
            }
            alpha = 255 - (int)(255L * elapsed / GHOST_MS);
            if (alpha < 0) alpha = 0;
        }
        else
        {
            lock (Sync)
            {
                _lastX = x;
                _lastY = y;
            }
        }

        int dpi = (int)OverlayNative.GetDpiForWindow(_hwnd);
        if (dpi <= 0) dpi = 96;
        int logical = variant == PointerVariant.Marker ? MARKER_LOGICAL_SIZE : AGENT_LOGICAL_SIZE;
        int pixelSize = (int)Math.Round(logical * (dpi / 96.0));
        if (pixelSize < 24) pixelSize = 24;
        if (pixelSize > 512) pixelSize = 512;
        PointerState state = pressed ? PointerState.Drag : busy ? PointerState.Busy : PointerState.Idle;
        long now = NowMs();
        int busyFrame = -1;
        if (variant == PointerVariant.Marker && state == PointerState.Busy)
        {
            if (_markerFrames < 0) _markerFrames = PointerTheme.MarkerBusyFrameCount();
            if (_markerFrames > 0) busyFrame = (int)((now / MARKER_BUSY_FRAME_MS) % _markerFrames);
        }
        int marginPx = (int)Math.Round(EFFECT_MARGIN * (dpi / 96.0));
        bool breathing = variant == PointerVariant.Agent && state == PointerState.Idle && !ghost
            && PointerTheme.HasGlow(variant);
        float motionScale = MotionScale(pressed, pressAt, releaseAt, now);
        long rippleAge = rippleAt > 0 && now - rippleAt < RIPPLE_MS ? now - rippleAt : -1;
        int breathFrame = breathing ? (int)((now / BREATH_FRAME_MS) % (BREATH_MS / BREATH_FRAME_MS)) : -1;
        bool motionChanged = Math.Abs(motionScale - _renderedScale) > 0.004f
            || rippleAge != _renderedRipple || breathFrame != _renderedBreath;
        bool needRender = !_rendered || state != _renderedState || pixelSize != _pixelSize || dpi != _dpi
            || (busyFrame >= 0 ? busyFrame != _renderedFrame : motionChanged);
        if (needRender)
        {
            if (busyFrame >= 0) RenderBusyFrame(busyFrame, pixelSize, marginPx, rippleAge);
            else RenderFrame(state, pixelSize, marginPx, motionScale, rippleAge, breathFrame);
            _dpi = dpi;
        }

        float ratio = variant == PointerVariant.Marker ? 0.5f : 0.25f;
        int hotspot = marginPx + (int)Math.Round(pixelSize * ratio);
        int dstX = x - hotspot;
        int dstY = y - hotspot;
        if (needRender || dstX != _movedX || dstY != _movedY || alpha != _lastAlpha)
        {
            Update(dstX, dstY, pixelSize + marginPx * 2, alpha);
            _movedX = dstX;
            _movedY = dstY;
            _lastAlpha = alpha;
        }
    }

    // 按下收放：收缩 PRESS_IN_MS，松开后 PRESS_OUT_MS 回到原尺寸，带一点过冲
    private static float MotionScale(bool pressed, long pressAt, long releaseAt, long now)
    {
        if (pressed && pressAt > 0)
        {
            float u = Math.Min(1f, (now - pressAt) / (float)PRESS_IN_MS);
            return 1f - (1f - PRESS_SCALE) * EaseOut(u);
        }
        if (!pressed && releaseAt > 0 && now - releaseAt < PRESS_OUT_MS)
        {
            float u = (now - releaseAt) / (float)PRESS_OUT_MS;
            return PRESS_SCALE + (1f - PRESS_SCALE) * EaseOut(u) + 0.05f * (float)Math.Sin(Math.PI * u);
        }
        return 1f;
    }

    private static float EaseOut(float u)
    {
        float rest = 1f - u;
        return 1f - rest * rest * (float)Math.Pow(rest, 0.2);
    }

    // 点击涟漪：680ms 内扩散到 21 个逻辑像素（marker 画布更大，按 64 的比例放大），外圈先亮后淡
    private static void DrawRipple(Graphics g, float cx, float cy, int pixelSize, long age)
    {
        int logical = _variant == PointerVariant.Marker ? MARKER_LOGICAL_SIZE : AGENT_LOGICAL_SIZE;
        float unit = pixelSize / (float)logical;
        float peak = 21f * (logical / 64f) * unit;
        float u = age / (float)RIPPLE_MS;
        float radius = peak * (0.14f + 0.86f * (1f - (float)Math.Pow(1f - u, 3.2)));
        float ring = u < 0.08f ? u / 0.08f : (float)Math.Pow(1f - (u - 0.08f) / 0.92f, 1.55);
        float fill = (float)Math.Pow(Math.Max(0f, 1f - 1.45f * u), 1.8);
        RectangleF rect = new RectangleF(cx - radius, cy - radius, radius * 2, radius * 2);
        if (fill > 0.01f)
        {
            using (GraphicsPath path = new GraphicsPath())
            {
                path.AddEllipse(rect);
                using (PathGradientBrush brush = new PathGradientBrush(path))
                {
                    brush.CenterPoint = new PointF(cx, cy);
                    brush.CenterColor = Color.FromArgb((int)(17 * fill), 106, 163, 233);
                    brush.SurroundColors = new Color[] { Color.FromArgb(0, 78, 133, 211) };
                    g.FillPath(brush, path);
                }
            }
        }
        using (Pen soft = new Pen(Color.FromArgb((int)(28 * ring), 142, 191, 248), Math.Max(1f, 3.4f * unit)))
            g.DrawEllipse(soft, rect);
        using (Pen crisp = new Pen(Color.FromArgb((int)(102 * ring), 78, 133, 211), Math.Max(1f, 1.2f * unit)))
            g.DrawEllipse(crisp, rect);
    }

    private static void RenderFrame(PointerState state, int pixelSize, int marginPx, float scale, long rippleAge, int breathFrame)
    {
        int windowSize = pixelSize + marginPx * 2;
        if (_bitmap == null || _bitmap.Width != windowSize)
        {
            if (_bitmap != null) _bitmap.Dispose();
            _bitmap = new Bitmap(windowSize, windowSize, PixelFormat.Format32bppArgb);
            EnsureSurface(windowSize);
        }
        float ratio = _variant == PointerVariant.Marker ? 0.5f : 0.25f;
        float hotspotX = marginPx + pixelSize * ratio;
        using (Graphics g = Graphics.FromImage(_bitmap))
        {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            if (rippleAge >= 0) DrawRipple(g, hotspotX, hotspotX, pixelSize, rippleAge);
            float breath = breathFrame >= 0
                ? 1f + 0.035f * (float)Math.Sin(2.0 * Math.PI * breathFrame * BREATH_FRAME_MS / BREATH_MS)
                : 1f;
            // 柔光画布就是整个窗口，光心在画布内跟着热点走，呼吸围绕光心缩放
            PointerTheme.RenderGlow(g, new RectangleF(0, 0, windowSize, windowSize), hotspotX, hotspotX, breath, _variant);
            GraphicsState saved = g.Save();
            if (Math.Abs(scale - 1f) > 0.0001f)
            {
                g.TranslateTransform(hotspotX, hotspotX);
                g.ScaleTransform(scale, scale);
                g.TranslateTransform(-hotspotX, -hotspotX);
            }
            g.TranslateTransform(marginPx, marginPx);
            PointerTheme.Render(g, pixelSize, _variant, state);
            g.Restore(saved);
        }
        CopyToDib(windowSize);
        _rendered = true;
        _renderedState = state;
        _renderedFrame = -1;
        _pixelSize = pixelSize;
        _renderedScale = scale;
        _renderedRipple = rippleAge;
        _renderedBreath = breathFrame;
    }

    private static void RenderBusyFrame(int frame, int pixelSize, int marginPx, long rippleAge)
    {
        int windowSize = pixelSize + marginPx * 2;
        if (_bitmap == null || _bitmap.Width != windowSize)
        {
            if (_bitmap != null) _bitmap.Dispose();
            _bitmap = new Bitmap(windowSize, windowSize, PixelFormat.Format32bppArgb);
            EnsureSurface(windowSize);
        }
        float hotspot = marginPx + pixelSize * 0.5f;
        using (Graphics g = Graphics.FromImage(_bitmap))
        {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            if (rippleAge >= 0) DrawRipple(g, hotspot, hotspot, pixelSize, rippleAge);
            g.TranslateTransform(marginPx, marginPx);
            PointerTheme.RenderMarkerBusy(g, pixelSize, frame);
        }
        CopyToDib(windowSize);
        _rendered = true;
        _renderedState = PointerState.Busy;
        _renderedFrame = frame;
        _pixelSize = pixelSize;
        _renderedScale = 1f;
        _renderedRipple = rippleAge;
        _renderedBreath = -1;
    }

    private static void EnsureSurface(int pixelSize)
    {
        if (_memDc != IntPtr.Zero)
        {
            if (_oldObject != IntPtr.Zero) OverlayNative.SelectObject(_memDc, _oldObject);
            if (_dib != IntPtr.Zero) OverlayNative.DeleteObject(_dib);
            OverlayNative.DeleteDC(_memDc);
            _memDc = IntPtr.Zero;
            _dib = IntPtr.Zero;
            _dibBits = IntPtr.Zero;
            _oldObject = IntPtr.Zero;
        }
        BITMAPINFO info = new BITMAPINFO();
        info.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
        info.bmiHeader.biWidth = pixelSize;
        info.bmiHeader.biHeight = -pixelSize;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = 0;
        IntPtr screen = OverlayNative.GetDC(IntPtr.Zero);
        _memDc = OverlayNative.CreateCompatibleDC(screen);
        _dib = OverlayNative.CreateDIBSection(screen, ref info, 0, out _dibBits, IntPtr.Zero, 0);
        OverlayNative.ReleaseDC(IntPtr.Zero, screen);
        if (_memDc != IntPtr.Zero && _dib != IntPtr.Zero)
            _oldObject = OverlayNative.SelectObject(_memDc, _dib);
        else
            _lastError = Marshal.GetLastWin32Error();
    }

    private static void CopyToDib(int pixelSize)
    {
        if (_bitmap == null || _dibBits == IntPtr.Zero) return;
        BitmapData data = _bitmap.LockBits(new Rectangle(0, 0, pixelSize, pixelSize),
            ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int stride = Math.Abs(data.Stride);
            byte[] row = new byte[Math.Max(stride, pixelSize * 4)];
            byte[] dest = new byte[pixelSize * pixelSize * 4];
            for (int y = 0; y < pixelSize; y++)
            {
                int sourceRow = data.Stride < 0 ? pixelSize - 1 - y : y;
                Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)sourceRow * stride), row, 0, stride);
                int offset = y * pixelSize * 4;
                for (int x = 0; x < pixelSize; x++)
                {
                    byte b = row[x * 4];
                    byte g = row[x * 4 + 1];
                    byte r = row[x * 4 + 2];
                    byte a = row[x * 4 + 3];
                    if (a == 0)
                    {
                        dest[offset + x * 4] = 0;
                        dest[offset + x * 4 + 1] = 0;
                        dest[offset + x * 4 + 2] = 0;
                        dest[offset + x * 4 + 3] = 0;
                        continue;
                    }
                    if (a != 255)
                    {
                        b = (byte)(b * a / 255);
                        g = (byte)(g * a / 255);
                        r = (byte)(r * a / 255);
                    }
                    dest[offset + x * 4] = b;
                    dest[offset + x * 4 + 1] = g;
                    dest[offset + x * 4 + 2] = r;
                    dest[offset + x * 4 + 3] = a;
                }
            }
            Marshal.Copy(dest, 0, _dibBits, dest.Length);
        }
        finally
        {
            _bitmap.UnlockBits(data);
        }
    }

    private static void Update(int x, int y, int size, int alpha)
    {
        if (_hwnd == IntPtr.Zero || _memDc == IntPtr.Zero) return;
        OverlayNative.SetWindowPos(_hwnd, OverlayNative.HWND_TOPMOST, x, y, size, size,
            OverlayNative.SWP_NOACTIVATE | OverlayNative.SWP_SHOWWINDOW);
        _windowShown = true;
        POINT dst;
        dst.X = x;
        dst.Y = y;
        SIZE sz;
        sz.cx = size;
        sz.cy = size;
        POINT src;
        src.X = 0;
        src.Y = 0;
        BLENDFUNCTION blend = new BLENDFUNCTION();
        blend.BlendOp = OverlayNative.AC_SRC_OVER;
        blend.BlendFlags = 0;
        blend.SourceConstantAlpha = (byte)Math.Max(0, Math.Min(255, alpha));
        blend.AlphaFormat = OverlayNative.AC_SRC_ALPHA;
        IntPtr screen = OverlayNative.GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) return;
        bool ok = OverlayNative.UpdateLayeredWindow(_hwnd, screen, ref dst, ref sz, _memDc, ref src, 0,
            ref blend, OverlayNative.ULW_ALPHA);
        OverlayNative.ReleaseDC(IntPtr.Zero, screen);
        if (!ok) _lastError = Marshal.GetLastWin32Error();
    }

    private static void HideWindow()
    {
        if (_windowShown && _hwnd != IntPtr.Zero) OverlayNative.ShowWindow(_hwnd, OverlayNative.SW_HIDE);
        _windowShown = false;
        _movedX = int.MinValue;
        _movedY = int.MinValue;
    }
}
