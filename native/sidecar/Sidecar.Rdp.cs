// RDP 事件与画面：事件 sink、窗口停泊、抓帧编码主循环。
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
    // ---------------- RDP 事件 sink ----------------
    private static object _eventSink;
    private static IConnectionPoint _eventCp;
    private static int _eventCookie;

    /// <summary>
    /// 挂上控件的 IMsTscAxEvents。建连接前就 attach RdpEvents，
    /// 之后靠这些回调推进/判定连接（日志里的 [RDP Events] Connecting / Connected /
    /// LogonError / LoginComplete 就来自它）。此前从未 Advise：既无法获取控件的判决，
    /// 也不排除错过推进连接状态的回调。Medium 令牌下控件停在 connected=2 直到超时，
    /// 正缺这一层信息。
    /// </summary>
    private static string AdviseEvents()
    {
        try
        {
            IConnectionPointContainer cpc = (IConnectionPointContainer)_ocx;
            Guid iid = typeof(IMsTscAxEvents).GUID;
            IConnectionPoint cp;
            int hr = cpc.FindConnectionPoint(ref iid, out cp);
            if (hr != 0 || cp == null) return "failed: find 0x" + hr.ToString("X8");
            RdpEventSink.Log = Diag;
            var sink = new RdpEventSink();
            IntPtr disp = Marshal.GetComInterfaceForObject(sink, typeof(IMsTscAxEvents));
            int cookie;
            hr = cp.Advise(disp, out cookie);
            if (hr != 0) return "failed: advise 0x" + hr.ToString("X8");
            _eventSink = sink;
            _eventCp = cp;
            _eventCookie = cookie;
            return "ok cookie=" + cookie;
        }
        catch (Exception ex) { return "failed: " + Describe(ex); }
    }

    private static void UnadviseEvents()
    {
        try { if (_eventCp != null && _eventCookie != 0) _eventCp.Unadvise(_eventCookie); } catch { }
        _eventCp = null;
        _eventCookie = 0;
        _eventSink = null;
    }

    /// <summary>
    /// 收尾：断连 → 注销子会话 → 销毁宿主窗口。注销必须真的落地：
    /// Windows 全局只允许一个子会话（见 MS Learn「Child sessions」），名额不清掉，
    /// 别的程序（远程控制软件、另一次 PCWork）就既连不上也建不出会话。
    /// 只在主线程调用：Disconnect 走的是 mstscax 控件，跨线程调 COM 会踩到套间（STA）问题。
    /// </summary>
    private static void Cleanup()
    {
        ShutdownSession();
        UnadviseEvents();
        AwaitLogoff();
        // 会话注销后系统还会晚一步重配显示，泄漏可能落在第一次检查之后；隔几秒再看一次。
        Thread.Sleep(2500);
        RestoreDisplayModeIfLeaked();
        Thread.Sleep(1500);
        RestoreDisplayModeIfLeaked();
        try { if (_hwnd != IntPtr.Zero) DestroyWindow(_hwnd); } catch { }
        _hwnd = IntPtr.Zero;
    }

    private static void ShutdownSession()
    {
        if (_sessionShutdown) return;
        _sessionShutdown = true;
        DiagMemory("before disconnect");
        try
        {
            if (_pAx != IntPtr.Zero)
            {
                RawCom.NoArgFn disconnect = (RawCom.NoArgFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(_pAx, 34), typeof(RawCom.NoArgFn));
                Diag("Disconnect hr=0x" + disconnect(_pAx).ToString("X8"));
            }
        }
        catch (Exception ex) { Diag("Disconnect failed: " + Describe(ex)); }
        PumpFor(200);
        RequestLogoff();
    }

    /// <summary>
    /// 把侧车窗口停到桌面之外，只留一列像素压在独立桌面的最左列上。
    /// 完全落在桌面外时 DWM 不给窗口建合成表面，PrintWindow（PW_RENDERFULLCONTENT）
    /// 只获取到一整片黑；与桌面相交就能合成，画面随即正常。
    /// 坐标不能写死：接上虚拟屏（IDD）或多显示器后桌面会向负坐标扩展，写死的负坐标
    /// 可能正好落进某块屏幕里。远程控制端就会把这块窗口当成桌面内容看到。
    /// 所以按当前独立桌面边界算，只压进 1 px，窗口本身仍然几乎全在屏幕之外。
    /// 窗口是 WS_EX_TOPMOST，这条线不会被别的窗口盖住；压进多少由 overlap 决定。
    /// </summary>
    private static void ParkWindowOffscreen()
    {
        ParkWindowWithOverlap(1);
    }

    private static void ParkWindowWithOverlap(int overlap)
    {
        const int limit = 30000;
        int left = GetSystemMetrics(76);   // SM_XVIRTUALSCREEN
        int top = GetSystemMetrics(77);    // SM_YVIRTUALSCREEN
        int width = GetSystemMetrics(78);  // SM_CXVIRTUALSCREEN
        int height = GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
        // 改过分辨率之后窗口尺寸不再等于 --desktop-width，停泊要按窗口实际宽度算，
        // 否则照配置宽度算出来的坐标会落在屏幕外，压不进那 1 px
        int windowWidth = _desktopWidth;
        if (_hwnd != IntPtr.Zero)
        {
            RECT rc;
            if (GetWindowRect(_hwnd, out rc) && rc.Right > rc.Left) windowWidth = rc.Right - rc.Left;
        }
        int x;
        int y;
        if (width <= 0 || height <= 0)
        {
            x = -windowWidth + overlap;
            y = -_desktopHeight + overlap;
        }
        else
        {
            x = left - windowWidth + overlap;
            y = top;
        }
        _windowX = Math.Max(-limit, Math.Min(limit, x));
        _windowY = Math.Max(-limit, Math.Min(limit, y));
        if (_hwnd != IntPtr.Zero)
        {
            // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE
            SetWindowPos(_hwnd, IntPtr.Zero, _windowX, _windowY, 0, 0, 0x0001u | 0x0004u | 0x0010u);
        }
        Diag("park window at " + _windowX + "," + _windowY + " overlap=" + overlap +
             " virtualScreen=" + left + "," + top + " " + width + "x" + height);
    }

    /// <summary>
    /// 抓到全黑帧时的补救：先把窗口往屏幕里多压一点、等一拍，再退回 1 px 停泊，
    /// 逼 DWM 重新合成。调用方可能是 IPC 或 HTTP 线程，所以只 Sleep，不泵消息。
    /// </summary>
    private static void NudgeParkForComposition()
    {
        if (_hwnd == IntPtr.Zero) return;
        ParkWindowWithOverlap(8);
        Thread.Sleep(150);
        ParkWindowWithOverlap(1);
        Thread.Sleep(150);
    }

    /// <summary>
    /// 记下开会话前的显示模式。远程软件（远程控制软件 的虚拟屏/超级屏）会在会话里改显示模式，
    /// 会话被注销时若正好处在那条路径上，改动会落到控制台并写进注册表，必须留个基准。
    /// </summary>
    private static void CaptureDisplayMode()
    {
        int width = 0;
        int height = 0;
        if (!TryReadDisplayMode(ref width, ref height)) { Diag("display mode unreadable"); return; }
        _modeBeforeWidth = width;
        _modeBeforeHeight = height;
        _modeCaptured = true;
        Diag("display before open=" + width + "x" + height);
    }

    private static bool TryReadDisplayMode(ref int width, ref int height)
    {
        DEVMODE mode = new DEVMODE();
        mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettingsW(null, -1, ref mode)) return false;
        width = mode.dmPelsWidth;
        height = mode.dmPelsHeight;
        return width > 0 && height > 0;
    }

    /// <summary>
    /// 只在「控制台模式恰好变成子会话桌面的尺寸」时恢复，这是虚拟屏收尾把会话分辨率
    /// 写进控制台的明确特征。用户在会话期间自己调过分辨率、或变成别的大小，都不动。
    /// </summary>
    private static void RestoreDisplayModeIfLeaked()
    {
        if (!_modeCaptured) return;
        int width = 0;
        int height = 0;
        if (!TryReadDisplayMode(ref width, ref height)) return;
        if (width == _modeBeforeWidth && height == _modeBeforeHeight) return;
        if (width != _desktopWidth || height != _desktopHeight)
        {
            Diag("display changed to " + width + "x" + height + " (not the session size), left as-is");
            return;
        }
        DEVMODE mode = new DEVMODE();
        mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        if (!EnumDisplaySettingsW(null, -1, ref mode)) return;
        mode.dmPelsWidth = _modeBeforeWidth;
        mode.dmPelsHeight = _modeBeforeHeight;
        mode.dmFields = 0x00080000 | 0x00100000; // DM_PELSWIDTH | DM_PELSHEIGHT
        int code = ChangeDisplaySettingsExW(null, ref mode, IntPtr.Zero, 0x01 /* CDS_UPDATEREGISTRY */, IntPtr.Zero);
        Diag("restore display " + _modeBeforeWidth + "x" + _modeBeforeHeight + " (was " + width + "x" + height + ") result=" + code);
    }

    // ---------------- 主循环：泵消息，抓帧改为按需 ----------------
    private static void RunLoop()
    {
        // 预览与快照都改走 pcwork-stream 或按需抓帧，侧车不再有连续取帧的消费者；
        // 这里只负责把 AX 控件的消息跑起来，抓帧由快照请求触发。
        while (!_closing)
        {
            PumpFor(50);
            ReleaseCaptureIfIdle();
        }
    }

    /// <summary>
    /// 一段时间没有快照就把抓帧缓冲还回去。侧车常驻，这些缓冲只在快照时用得到，
    /// 1080p 是 28MB、1440p 是 46MB，一直占着是纯浪费。
    /// </summary>
    private static void ReleaseCaptureIfIdle()
    {
        if (_lastCaptureTick == 0 || _rawFront == null) return;
        if (unchecked(Environment.TickCount - _lastCaptureTick) < CaptureIdleReleaseMs) return;
        // 与 EncodeSnapshotPng 同序加锁（PngGate 在外），避免和快照互相等
        lock (PngGate)
        {
            lock (FrameGate)
            {
                if (_frameBuffer != null) { _frameBuffer.Dispose(); _frameBuffer = null; }
                _rawFront = null;
                _rawBack = null;
                if (_pngBitmap != null) { _pngBitmap.Dispose(); _pngBitmap = null; }
                if (_pngStream != null) { _pngStream.Dispose(); _pngStream = null; }
                Diag("capture buffers released after " + (CaptureIdleReleaseMs / 1000) + "s idle");
            }
        }
        // 刚释放的都是大对象堆上的数组，不压一次 GC 页不会还给系统
        GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce;
        GC.Collect(2, GCCollectionMode.Forced, true, true);
    }

    /** 上一帧抓取失败的原因；宿主按它决定换通道还是报错 */
    internal static string CaptureBlocked { get; private set; }

    /**
     * 输入桌面不是 Default 时（控制台锁屏、UAC 安全桌面），这个桌面上的窗口不再合成，
     * PrintWindow 只会获取到冻结帧。锁屏时 Winlogon 桌面不允许普通进程打开，OpenInputDesktop 直接失败。
     */
    private static bool IsDesktopInactive()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 0x0100 /*DESKTOP_READOBJECTS*/);
        if (desktop == IntPtr.Zero) return true;
        try
        {
            StringBuilder name = new StringBuilder(64);
            int needed;
            if (!GetUserObjectInformationW(desktop, 2 /*UOI_NAME*/, name, 128, out needed)) return true;
            return !string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return true;
        }
        finally
        {
            CloseDesktop(desktop);
        }
    }

    /** 现抓一帧原始像素放进双缓冲；会话首帧检查与快照请求共用 */
    private static bool CaptureOnce()
    {
        lock (FrameGate)
        {
            // 客户端断开后会话仍在跑，但桌面停止渲染，PrintWindow 只会获取到白帧
            if (RdpEventSink.Disconnected)
            {
                CaptureBlocked = "session_disconnected";
                return false;
            }
            // 窗口最小化、隐藏或控制台锁屏时抓到的只会是冻结帧，交给宿主换通道
            if (IsIconic(_hwnd) || !IsWindowVisible(_hwnd) || IsDesktopInactive())
            {
                CaptureBlocked = "desktop_hidden";
                return false;
            }
            CaptureBlocked = null;
            byte[] raw;
            int width, height;
            if (!CaptureRaw(out raw, out width, out height)) return false;
            // 停泊位置没让窗口进入合成时只能抓到全黑：重新停泊一次再抓，避免将黑帧交给宿主
            if (_windowAutoPark && _captureMode != "bitblt" && IsBlankFrame(raw, width, height))
            {
                Diag("blank frame, repark for composition");
                NudgeParkForComposition();
                if (!CaptureRaw(out raw, out width, out height)) return false;
            }
            byte[] previous = _rawFront;
            _rawFront = raw;
            _rawBack = previous;
            _rawWidth = width;
            _rawHeight = height;
            _frameCount++;
            _lastCaptureTick = Environment.TickCount;
            return true;
        }
    }

    /** 抓一帧原始像素（24bpp、行紧密排列）；画面来自 PrintWindow 或 BitBlt */
    private static bool CaptureRaw(out byte[] raw, out int width, out int height)
    {
        raw = null;
        width = 0;
        height = 0;
        try
        {
            RECT rc;
            if (_hwnd == IntPtr.Zero || !GetClientRect(_hwnd, out rc) || rc.Right <= 0 || rc.Bottom <= 0) return false;
            int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
            if (_frameBuffer == null || _frameBuffer.Width != w || _frameBuffer.Height != h)
            {
                if (_frameBuffer != null) _frameBuffer.Dispose();
                _frameBuffer = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            }

            Stopwatch captureWatch = Stopwatch.StartNew();
            using (Graphics g = Graphics.FromImage(_frameBuffer))
            {
                IntPtr hdc = g.GetHdc();
                bool ok;
                if (_captureMode == "bitblt")
                {
                    // BitBlt 直接从窗口 DC 拷像素：对靠 WM_PAINT 绘制的控件更快，
                    // 但对 DirectX 直绘的表面会获取到空白（本机 mstscax 实测全黑）。
                    IntPtr src = GetDC(_hwnd);
                    ok = src != IntPtr.Zero && BitBlt(hdc, 0, 0, w, h, src, 0, 0, SRCCOPY);
                    if (src != IntPtr.Zero) ReleaseDC(_hwnd, src);
                }
                else
                {
                    ok = PrintWindow(_hwnd, hdc, 2);
                }
                g.ReleaseHdc(hdc);
                if (!ok) return false;
            }
            captureWatch.Stop();
            _captureMs = Ewma(_captureMs, captureWatch.Elapsed.TotalMilliseconds);

            int stride = w * 3;
            int size = stride * h;
            if (_rawBack == null || _rawBack.Length < size) _rawBack = new byte[size];
            BitmapData data = _frameBuffer.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                for (int y = 0; y < h; y++)
                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), _rawBack, y * stride, stride);
            }
            finally { _frameBuffer.UnlockBits(data); }

            _frameWidth = w;
            _frameHeight = h;
            raw = _rawBack;
            width = w;
            height = h;
            return true;
        }
        catch (Exception ex)
        {
            Diag("capture failed: " + Describe(ex));
            return false;
        }
    }

    /** 整帧是否全黑：按网格抽样，避免扫描完整的 1080p 画面 */
    private static bool IsBlankFrame(byte[] raw, int width, int height)
    {
        if (raw == null || width <= 0 || height <= 0) return true;
        int stride = width * 3;
        int stepX = Math.Max(1, width / 64);
        int stepY = Math.Max(1, height / 64);
        for (int y = 0; y < height; y += stepY)
        {
            int row = y * stride;
            for (int x = 0; x < width; x += stepX)
            {
                int i = row + x * 3;
                if (i + 2 >= raw.Length) continue;
                if (raw[i] != 0 || raw[i + 1] != 0 || raw[i + 2] != 0) return false;
            }
        }
        return true;
    }

    /**
     * 把原始像素编码成无损 PNG；快照与 IPC 的 snapshot 命令共用。
     * 位图与流都复用，调用方必须持有 PngGate。
     */
    private static byte[] EncodePng(byte[] raw, int width, int height)
    {
        if (raw == null || width <= 0 || height <= 0) return null;
        Stopwatch encodeWatch = Stopwatch.StartNew();
        if (_pngBitmap == null || _pngBitmap.Width != width || _pngBitmap.Height != height)
        {
            if (_pngBitmap != null) _pngBitmap.Dispose();
            _pngBitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb);
        }

        int stride = width * 3;
        BitmapData data = _pngBitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
        try
        {
            for (int y = 0; y < height; y++)
                Marshal.Copy(raw, y * stride, new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), stride);
        }
        finally { _pngBitmap.UnlockBits(data); }

        if (_pngStream == null) _pngStream = new MemoryStream(1 << 22);
        else _pngStream.SetLength(0);
        _pngBitmap.Save(_pngStream, ImageFormat.Png);
        encodeWatch.Stop();
        _encodeMs = Ewma(_encodeMs, encodeWatch.Elapsed.TotalMilliseconds);
        return _pngStream.ToArray();
    }

    /**
     * 抓一帧并编码成 PNG。
     * 侧车没有连续抓帧的消费者，编码时直接读 _rawFront，不再拷一份；PngGate 让两个入口串行。
     */
    private static byte[] EncodeSnapshotPng(out int width, out int height)
    {
        lock (PngGate)
        {
            lock (FrameGate)
            {
                width = _rawWidth;
                height = _rawHeight;
                if (_rawFront == null || width <= 0 || height <= 0) return null;
                if (_rawFront.Length < width * 3 * height) return null;
                return EncodePng(_rawFront, width, height);
            }
        }
    }

    /** 指数滑动平均，窗口取 1/8，避免单帧抖动影响读数 */
    private static double Ewma(double previous, double sample)
    {
        return previous <= 0 ? sample : previous * 0.875 + sample * 0.125;
    }

    private static void PumpFor(int ms)
    {
        long end = Environment.TickCount + ms;
        while (Environment.TickCount < end)
        {
            MSG msg;
            while (PeekMessageW(out msg, IntPtr.Zero, 0, 0, 1))
            {
                TranslateMessage(ref msg);
                DispatchMessageW(ref msg);
            }
            Thread.Sleep(4);
        }
    }
}

[ComImport, Guid("C1E6743A-41C1-4A74-832A-0DD06C1C7A0E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMsTscNonScriptable
{
    void put_ClearTextPassword([MarshalAs(UnmanagedType.BStr)] string password);
}

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMsRdpExtendedSettings
{
    [PreserveSig]
    int put_Property([MarshalAs(UnmanagedType.BStr)] string propertyName, [MarshalAs(UnmanagedType.Struct)] object value);

    [PreserveSig]
    int get_Property([MarshalAs(UnmanagedType.BStr)] string propertyName, [MarshalAs(UnmanagedType.Struct)] out object value);
}

internal static class RawCom
{
    [DllImport("ole32.dll", EntryPoint = "CoInitializeSecurity")]
    internal static extern int CoInitSecurity(IntPtr pVoid, int cAuthSvc, IntPtr asAuthSvc, IntPtr pReserved1,
        uint authnLevel, uint impLevel, IntPtr pAuthList, uint capabilities, IntPtr pReserved3);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int QueryInterfaceFn(IntPtr self, IntPtr iid, out IntPtr outPtr);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int NoArgFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutBstrFn(IntPtr self, [MarshalAs(UnmanagedType.BStr)] string value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutBoolFn(IntPtr self, short value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetBoolFn(IntPtr self, out short value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int PutIntFn(IntPtr self, int value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetPtrFn(IntPtr self, out IntPtr outPtr);
    // IMsRdpClient9::UpdateSessionDisplaySettings(w, h, physicalW, physicalH, orientation, desktopScale, deviceScale)
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int UpdateDisplayFn(IntPtr self, uint width, uint height, uint physicalWidth,
        uint physicalHeight, uint orientation, uint desktopScale, uint deviceScale);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int ResizeFn(IntPtr self, uint width, uint height);

    internal static IntPtr Slot(IntPtr pUnk, int index)
    {
        IntPtr vtbl = Marshal.ReadIntPtr(pUnk);
        return Marshal.ReadIntPtr(vtbl, index * IntPtr.Size);
    }

    internal static IntPtr QI(IntPtr pUnk, Guid iid)
    {
        QueryInterfaceFn qi = (QueryInterfaceFn)Marshal.GetDelegateForFunctionPointer(Slot(pUnk, 0), typeof(QueryInterfaceFn));
        byte[] raw = iid.ToByteArray();
        IntPtr pIid = Marshal.AllocCoTaskMem(16);
        Marshal.Copy(raw, 0, pIid, 16);
        IntPtr result;
        int hr = qi(pUnk, pIid, out result);
        Marshal.FreeCoTaskMem(pIid);
        return hr == 0 ? result : IntPtr.Zero;
    }
}
/// <summary>
/// 控件的连接点接口（IConnectionPointContainer / IConnectionPoint）。这里只有一个用途：
/// 把 RdpEventSink 挂到 IMsTscAxEvents 上，让控件的连接判决以日志形式落下来。
/// </summary>
[ComImport, Guid("B196B284-BAB4-101A-B69C-00AA00341D07"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IConnectionPointContainer
{
    [PreserveSig] int EnumConnectionPoints(out IntPtr ppEnum);
    [PreserveSig] int FindConnectionPoint(ref Guid riid, out IConnectionPoint ppCP);
}

[ComImport, Guid("B196B286-BAB4-101A-B69C-00AA00341D07"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IConnectionPoint
{
    [PreserveSig] int GetConnectionInterface(out Guid pIID);
    [PreserveSig] int GetConnectionPointContainer(out IConnectionPointContainer ppCPC);
    [PreserveSig] int Advise(IntPtr pUnkSink, out int pdwCookie);
    [PreserveSig] int Unadvise(int dwCookie);
    [PreserveSig] int EnumConnections(out IntPtr ppEnum);
}

/// <summary>
/// 控件事件接口 IMsTscAxEvents（dispinterface）。只声明用得上的成员：dispinterface 按
/// DispId 分派，未声明的成员调用返回 DISP_E_MEMBERNOTFOUND，控件自己会忽略，不影响连接。
/// DispId 由 mstscax.dll 类型库实测得到（注意 OnLogonError 是 22，不是常见的 23）。
/// </summary>
[ComImport, Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
internal interface IMsTscAxEvents
{
    [DispId(1)] void OnConnecting();
    [DispId(2)] void OnConnected();
    [DispId(3)] void OnLoginComplete();
    [DispId(4)] void OnDisconnected(int disconnectReason);
    [DispId(10)] void OnFatalError(int errorCode);
    [DispId(11)] void OnWarning(int warningCode);
    [DispId(12)] void OnRemoteDesktopSizeChange(int width, int height);
    [DispId(22)] void OnLogonError(int lError);
}

/// <summary>
/// 事件接收器。必须 ComVisible + ClassInterface(None)，Marshal.GetComInterfaceForObject
/// 才能把它的 IDispatch 交给连接点。
/// </summary>
[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
internal sealed class RdpEventSink : IMsTscAxEvents
{
    internal static Action<string> Log;

    private static void Emit(string text) { try { if (Log != null) Log(text); } catch { } }

    // 建会话失败时只有这个字段能说明 RDP 层为什么断开，诊断行要读它。
    internal static int LastDisconnectReason;

    // 控件报过断开后置位：子会话还在跑，但桌面停止渲染，抓帧只能获取到白帧。
    internal static bool Disconnected;

    public void OnConnecting() { LastDisconnectReason = 0; Disconnected = false; Emit("RDP event OnConnecting"); }
    public void OnConnected() { Disconnected = false; Emit("RDP event OnConnected"); }
    public void OnLoginComplete() { Emit("RDP event OnLoginComplete"); }
    public void OnDisconnected(int disconnectReason) { LastDisconnectReason = disconnectReason; Disconnected = true; Emit("RDP event OnDisconnected reason=" + disconnectReason); }
    public void OnFatalError(int errorCode) { Emit("RDP event OnFatalError code=" + errorCode); }
    public void OnWarning(int warningCode) { Emit("RDP event OnWarning code=" + warningCode); }
    public void OnRemoteDesktopSizeChange(int width, int height) { Emit("RDP event size " + width + "x" + height); }
    public void OnLogonError(int lError) { Emit("RDP event OnLogonError code=" + lError); }
}
