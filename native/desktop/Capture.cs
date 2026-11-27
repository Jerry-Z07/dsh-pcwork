// WGC 窗口抓帧（C# 侧）。
//
// .NET Framework 4 没有 C++/WinRT 投影，但 System.Runtime.WindowsRuntime 提供 WinRT 互操作，
// 所以这里用 Windows.winmd 里的 GraphicsCaptureItem / Direct3D11CaptureFramePool，
// 再补两段 COM 接口声明：拿 item 的 IGraphicsCaptureItemInterop、拿纹理的 IDirect3DDxgiInterfaceAccess。
// D3D11 只用到四个调用：CreateTexture2D、CopyResource、Map、Unmap，vtable 序号按本机 SDK
// 的 d3d11.h（10.0.26100.0）对齐，改 SDK 后要重新核对。
//
// 一帧的路径：item → frame pool → frame.Surface → ID3D11Texture2D → 复制到 CPU 可读的
// staging 纹理 → Map → Bitmap(BGRA) → PNG。
//
// 已知限制：窗口没有新内容时 WGC 可能一帧都不给，
// 所以单帧抓取带超时，超时就由调用方退 PrintWindow。

using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

internal sealed class D3D11Capture : IDisposable
{
    private const int DXGI_FORMAT_B8G8R8A8_UNORM = 87;
    private const int D3D11_USAGE_STAGING = 3;
    private const uint D3D11_CPU_ACCESS_READ = 0x20000;
    private const uint D3D11_MAP_READ = 1;
    private const int D3D_DRIVER_TYPE_HARDWARE = 1;
    private const int D3D_DRIVER_TYPE_WARP = 5;
    private const uint D3D11_SDK_VERSION = 7;
    private const uint RDW_INVALIDATE = 0x0001;
    private const uint RDW_UPDATENOW = 0x0100;
    private const uint RDW_ALLCHILDREN = 0x0080;

    private static readonly Guid IidD3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_SAMPLE_DESC { public uint Count; public uint Quality; }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC
    {
        public uint Width;
        public uint Height;
        public uint MipLevels;
        public uint ArraySize;
        public int Format;
        public D3D11_SAMPLE_DESC SampleDesc;
        public int Usage;
        public uint BindFlags;
        public uint CPUAccessFlags;
        public uint MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE
    {
        public IntPtr pData;
        public uint RowPitch;
        public uint DepthPitch;
    }

    // vtable：IUnknown 三个之后是 CreateBuffer(3)、CreateTexture1D(4)、CreateTexture2D(5)
    [ComImport, Guid("db6f6ddb-ac77-4e88-8253-819df9bbf140"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11Device
    {
        void Slot3();
        void Slot4();
        void CreateTexture2D(ref D3D11_TEXTURE2D_DESC desc, IntPtr initialData, out IntPtr texture);
    }

    // vtable：GetDevice(3) … Map(14)、Unmap(15) … CopyResource(47)
    [ComImport, Guid("c0bfa96c-e089-44fb-8eaf-26f8796190da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ID3D11DeviceContext
    {
        void Slot3();
        void Slot4();
        void Slot5();
        void Slot6();
        void Slot7();
        void Slot8();
        void Slot9();
        void Slot10();
        void Slot11();
        void Slot12();
        void Slot13();
        [PreserveSig] int Map(IntPtr resource, uint subresource, uint mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE mapped);
        void Unmap(IntPtr resource, uint subresource);
        void Slot16();
        void Slot17();
        void Slot18();
        void Slot19();
        void Slot20();
        void Slot21();
        void Slot22();
        void Slot23();
        void Slot24();
        void Slot25();
        void Slot26();
        void Slot27();
        void Slot28();
        void Slot29();
        void Slot30();
        void Slot31();
        void Slot32();
        void Slot33();
        void Slot34();
        void Slot35();
        void Slot36();
        void Slot37();
        void Slot38();
        void Slot39();
        void Slot40();
        void Slot41();
        void Slot42();
        void Slot43();
        void Slot44();
        void Slot45();
        void Slot46();
        void CopyResource(IntPtr destination, IntPtr source);
    }

    // IDirect3DDxgiInterfaceAccess 派生自 IUnknown（不是 IInspectable），GetInterface 就在第 4 个槽位
    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDirect3DDxgiInterfaceAccess
    {
        [PreserveSig] int GetInterface(ref Guid iid, out IntPtr result);
    }

    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IGraphicsCaptureItemInterop
    {
        [PreserveSig] int CreateForWindow(IntPtr window, ref Guid iid, out IntPtr result);
        [PreserveSig] int CreateForMonitor(IntPtr monitor, ref Guid iid, out IntPtr result);
    }

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags,
        IntPtr featureLevels, uint featureLevelCount, uint sdkVersion, out IntPtr device, out int featureLevel, out IntPtr context);
    [DllImport("d3d11.dll")]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);
    [DllImport("user32.dll")] private static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);

    private IntPtr _devicePointer;
    private ID3D11Device _device;
    private ID3D11DeviceContext _context;
    private object _winrtDevice;
    private IntPtr _itemPointer;
    private object _item;
    private object _pool;
    private object _session;
    private IntPtr _staging;
    private int _stagingWidth;
    private int _stagingHeight;
    private string _status = "idle";
    private string _lastError;

    public D3D11Capture(IntPtr hwnd)
    {
        _target = hwnd;
    }

    private IntPtr _target;

    public string Status() { return _status + (_lastError == null ? "" : " (" + _lastError + ")"); }

    public void Retarget(IntPtr hwnd)
    {
        if (hwnd == _target) return;
        CloseSession();
        _target = hwnd;
    }

    /// <summary>建 D3D11 设备并转成 WinRT 的 IDirect3DDevice；硬件失败退 WARP。</summary>
    public bool EnsureDevice(out string error)
    {
        error = null;
        if (_winrtDevice != null) return true;
        IntPtr context;
        int level;
        int hr = D3D11CreateDevice(IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, 0, IntPtr.Zero, 0,
            D3D11_SDK_VERSION, out _devicePointer, out level, out context);
        if (hr != 0)
        {
            hr = D3D11CreateDevice(IntPtr.Zero, D3D_DRIVER_TYPE_WARP, IntPtr.Zero, 0, IntPtr.Zero, 0,
                D3D11_SDK_VERSION, out _devicePointer, out level, out context);
        }
        if (hr != 0)
        {
            error = "D3D11CreateDevice hr=0x" + hr.ToString("X8");
            _status = "no_device";
            _lastError = error;
            return false;
        }
        Marshal.Release(context);
        _device = (ID3D11Device)Marshal.GetObjectForIUnknown(_devicePointer);
        IntPtr contextPointer;
        contextPointer = GetImmediateContext(_devicePointer);
        if (contextPointer != IntPtr.Zero)
        {
            _context = (ID3D11DeviceContext)Marshal.GetObjectForIUnknown(contextPointer);
            Marshal.Release(contextPointer);
        }
        else
        {
            error = "拿不到 immediate context";
            _status = "no_device";
            _lastError = error;
            return false;
        }

        IntPtr graphics;
        hr = CreateDirect3D11DeviceFromDXGIDevice(_devicePointer, out graphics);
        if (hr != 0)
        {
            error = "CreateDirect3D11DeviceFromDXGIDevice hr=0x" + hr.ToString("X8");
            _status = "no_device";
            _lastError = error;
            return false;
        }
        _winrtDevice = Marshal.GetObjectForIUnknown(graphics);
        Marshal.Release(graphics);
        return true;
    }

    private static IntPtr GetImmediateContext(IntPtr device)
    {
        // ID3D11Device::GetImmediateContext 在 vtable 第 40 位
        IntPtr vtable = Marshal.ReadIntPtr(device);
        IntPtr slot = Marshal.ReadIntPtr(vtable, 40 * IntPtr.Size);
        ImmediateContextDelegate call = (ImmediateContextDelegate)Marshal.GetDelegateForFunctionPointer(slot, typeof(ImmediateContextDelegate));
        IntPtr context;
        call(device, out context);
        return context;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void ImmediateContextDelegate(IntPtr self, out IntPtr context);

    /// <summary>抓一帧落盘。等帧超时返回 false，由调用方决定是否退 PrintWindow。</summary>
    public bool Shot(IntPtr hwnd, string path, out string error)
    {
        error = null;
        if (!EnsureDevice(out error)) return false;
        try
        {
            object item = ItemFor(hwnd);
            if (item == null)
            {
                error = "拿不到捕获项";
                _status = "no_item";
                _lastError = error;
                return false;
            }
            Size size = SizeOf(item);
            Windows.Graphics.Capture.Direct3D11CaptureFramePool pool = Windows.Graphics.Capture.Direct3D11CaptureFramePool.CreateFreeThreaded(
                (Windows.Graphics.DirectX.Direct3D11.IDirect3DDevice)_winrtDevice,
                Windows.Graphics.DirectX.DirectXPixelFormat.B8G8R8A8UIntNormalized,
                2,
                new Windows.Graphics.SizeInt32 { Width = size.Width, Height = size.Height });
            Windows.Graphics.Capture.GraphicsCaptureSession session =
                pool.CreateCaptureSession((Windows.Graphics.Capture.GraphicsCaptureItem)item);
            session.IsCursorCaptureEnabled = false;
            try { session.IsBorderRequired = false; }
            catch (Exception) { }
            _pool = pool;
            _session = session;
            _pendingPath = path;
            session.StartCapture();

            bool frameReady = GrabFrame(out error);
            if (!frameReady)
            {
                // 静态窗口可能一帧都不给：戳它重画一次再等
                RedrawWindow(hwnd, IntPtr.Zero, IntPtr.Zero, RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN);
                frameReady = GrabFrame(out error);
            }
            try { session.Dispose(); } catch (Exception) { }
            try { pool.Dispose(); } catch (Exception) { }
            _session = null;
            _pool = null;
            _pendingPath = null;
            if (!frameReady)
            {
                _status = "no_frame";
                _lastError = error;
                return false;
            }
            _status = "ok";
            _lastError = null;
            return true;
        }
        catch (Exception ex)
        {
            error = ex.GetType().Name + ": " + ex.Message;
            _status = "exception";
            _lastError = error;
            return false;
        }
    }

    private bool GrabFrame(out string error)
    {
        error = null;
        ManualResetEventSlim gate = new ManualResetEventSlim(false);
        string path = _pendingPath;
        string failure = null;
        Windows.Graphics.Capture.Direct3D11CaptureFramePool pool = (Windows.Graphics.Capture.Direct3D11CaptureFramePool)_pool;
        Windows.Foundation.TypedEventHandler<Windows.Graphics.Capture.Direct3D11CaptureFramePool, object> handler = null;
        handler = delegate (Windows.Graphics.Capture.Direct3D11CaptureFramePool sender, object args)
        {
            try
            {
                using (Windows.Graphics.Capture.Direct3D11CaptureFrame frame = sender.TryGetNextFrame())
                {
                    if (frame == null) return;
                    SaveSurface(frame.Surface, path);
                    gate.Set();
                }
            }
            catch (Exception ex)
            {
                failure = ex.GetType().Name + ": " + ex.Message;
                gate.Set();
            }
        };
        // .NET Framework 的 csc 不认 Windows.winmd 里的 WinRT 事件属性，
        // 但运行时事件本身在，走反射挂/摘，避免升级编译器才能构建。
        System.Reflection.EventInfo frameEvent = pool.GetType().GetEvent("FrameArrived");
        Delegate frameHandler = handler;
        frameEvent.AddEventHandler(pool, frameHandler);
        bool waited = gate.Wait(700);
        frameEvent.RemoveEventHandler(pool, frameHandler);
        if (failure != null)
        {
            error = failure;
            return false;
        }
        if (!waited)
        {
            error = "700ms 内没有新帧";
            return false;
        }
        return true;
    }

    private string _pendingPath;

    private object ItemFor(IntPtr hwnd)
    {
        if (_item != null && _target == hwnd && IsWindow(hwnd)) return _item;
        CloseSession();
        object factory = System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal
            .GetActivationFactory(typeof(Windows.Graphics.Capture.GraphicsCaptureItem));
        IGraphicsCaptureItemInterop interop = (IGraphicsCaptureItemInterop)factory;
        Guid iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        IntPtr pointer;
        int hr = interop.CreateForWindow(hwnd, ref iid, out pointer);
        if (hr != 0)
        {
            _lastError = "CreateForWindow hr=0x" + hr.ToString("X8");
            return null;
        }
        _itemPointer = pointer;
        _item = Marshal.GetObjectForIUnknown(pointer);
        _target = hwnd;
        return _item;
    }

    private static Size SizeOf(object item)
    {
        Windows.Graphics.SizeInt32 size = ((Windows.Graphics.Capture.GraphicsCaptureItem)item).Size;
        return new Size(size.Width, size.Height);
    }

    private void SaveSurface(object surface, string path)
    {
        IDirect3DDxgiInterfaceAccess access = (IDirect3DDxgiInterfaceAccess)surface;
        Guid iid = IidD3D11Texture2D;
        IntPtr texture;
        int hr = access.GetInterface(ref iid, out texture);
        if (hr != 0) throw new InvalidOperationException("取纹理接口失败 hr=0x" + hr.ToString("X8"));
        try
        {
            Windows.Graphics.SizeInt32 size = ((Windows.Graphics.Capture.GraphicsCaptureItem)_item).Size;
            EnsureStaging(size.Width, size.Height);
            _context.CopyResource(_staging, texture);
            D3D11_MAPPED_SUBRESOURCE mapped;
            hr = _context.Map(_staging, 0, D3D11_MAP_READ, 0, out mapped);
            if (hr != 0) throw new InvalidOperationException("Map 失败 hr=0x" + hr.ToString("X8"));
            try
            {
                using (Bitmap bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb))
                {
                    BitmapData data = bitmap.LockBits(new Rectangle(0, 0, size.Width, size.Height),
                        ImageLockMode.WriteOnly, PixelFormat.Format32bppRgb);
                    try
                    {
                        for (int row = 0; row < size.Height; row++)
                        {
                            IntPtr source = new IntPtr(mapped.pData.ToInt64() + row * (long)mapped.RowPitch);
                            IntPtr destination = new IntPtr(data.Scan0.ToInt64() + row * (long)data.Stride);
                            CopyMemory(destination, source, (uint)(size.Width * 4));
                        }
                    }
                    finally { bitmap.UnlockBits(data); }
                    bitmap.Save(path, ImageFormat.Png);
                }
            }
            finally { _context.Unmap(_staging, 0); }
        }
        finally { Marshal.Release(texture); }
    }

    private void EnsureStaging(int width, int height)
    {
        if (_staging != IntPtr.Zero && _stagingWidth == width && _stagingHeight == height) return;
        if (_staging != IntPtr.Zero)
        {
            Marshal.Release(_staging);
            _staging = IntPtr.Zero;
        }
        D3D11_TEXTURE2D_DESC desc = new D3D11_TEXTURE2D_DESC();
        desc.Width = (uint)width;
        desc.Height = (uint)height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.SampleDesc.Quality = 0;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        IntPtr staging;
        _device.CreateTexture2D(ref desc, IntPtr.Zero, out staging);
        _staging = staging;
        _stagingWidth = width;
        _stagingHeight = height;
    }

    [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")]
    private static extern void CopyMemory(IntPtr destination, IntPtr source, uint length);

    private void CloseSession()
    {
        try { if (_session != null) ((Windows.Graphics.Capture.GraphicsCaptureSession)_session).Dispose(); } catch (Exception) { }
        try { if (_pool != null) ((Windows.Graphics.Capture.Direct3D11CaptureFramePool)_pool).Dispose(); } catch (Exception) { }
        _session = null;
        _pool = null;
        if (_itemPointer != IntPtr.Zero)
        {
            Marshal.Release(_itemPointer);
            _itemPointer = IntPtr.Zero;
        }
        _item = null;
        _target = IntPtr.Zero;
    }

    public void Dispose()
    {
        CloseSession();
        if (_staging != IntPtr.Zero)
        {
            Marshal.Release(_staging);
            _staging = IntPtr.Zero;
        }
        if (_devicePointer != IntPtr.Zero)
        {
            Marshal.Release(_devicePointer);
            _devicePointer = IntPtr.Zero;
        }
        _context = null;
        _winrtDevice = null;
    }
}