// 在 RDP 子会话里测试 Windows.Graphics.Capture（WGC）抓桌面帧的可行性与耗时。
// 背景：DDA 在子会话被拒（0x80070005），GDI BitBlt 单帧 38ms，都不足以支撑实时编码。
// 用法：wgc_probe.exe --seconds 4 --out C:\\path\\wgc.log [--nomap] [--hwnd N] [--self] [--allmon]
//                    [--phase base,occluded,minimized]
//   --self     自建一个窗口再抓它，用来区分「WGC 本身不可用」与「跨进程/跨会话被拒」
//   --allmon   逐个显示器试 CreateForMonitor，找出是否只有某块屏被拒
//   --phase    分阶段测量，每阶段独立计数：base 原状；occluded 用最上层弹窗铺满目标矩形；
//              minimized 最小化目标窗口（需要 --hwnd）。每阶段输出 fps、单帧耗时与画面中心像素，
//              中心像素用来判断画面到底是被遮挡物还是目标本身。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <cstdio>
#include <cstdarg>
#include <string>
#include <vector>
#include <atomic>
#include <chrono>
#include <winrt/base.h>
#include <winrt/impl/Windows.Foundation.0.h>
#include <winrt/impl/Windows.Graphics.0.h>
#include <winrt/impl/Windows.Graphics.DirectX.0.h>
#include <winrt/impl/Windows.Graphics.DirectX.Direct3D11.0.h>
#include <winrt/impl/Windows.Graphics.Capture.0.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "windowsapp.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

namespace wgc = winrt::Windows::Graphics::Capture;
namespace wgcs = winrt::Windows::Graphics::Capture;
namespace wgdx = winrt::Windows::Graphics::DirectX;
namespace wgdx11 = winrt::Windows::Graphics::DirectX::Direct3D11;
using winrt::com_ptr;
using winrt::guid_of;
using winrt::put_abi;
using winrt::check_hresult;
using winrt::get_activation_factory;
using winrt::init_apartment;
using winrt::apartment_type;

static FILE *g_log = nullptr;

static void Emit(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    vprintf(fmt, args);
    printf("\n");
    if (g_log) { vfprintf(g_log, fmt, args); fputs("\n", g_log); fflush(g_log); }
    va_end(args);
}

static double NowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

// 进程所在的窗口站/桌面与输入桌面是否同一个：WGC 只允许抓当前会话里那块可见桌面的合成输出，
// 抓不到时先看这几行，能排除「进程被放到了别的桌面」这一类原因。
static void EmitEnv()
{
    DWORD need = 0;
    wchar_t stationName[256] = L"";
    HWINSTA station = GetProcessWindowStation();
    if (station && GetUserObjectInformationW(station, UOI_NAME, stationName, sizeof(stationName), &need))
        Emit("winsta=%ls", stationName);
    USEROBJECTFLAGS flags = {};
    if (station && GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &need))
        Emit("winsta_visible=%d", (flags.dwFlags & WSF_VISIBLE) ? 1 : 0);

    wchar_t deskName[256] = L"";
    HDESK desk = GetThreadDesktop(GetCurrentThreadId());
    if (desk && GetUserObjectInformationW(desk, UOI_NAME, deskName, sizeof(deskName), &need))
        Emit("desktop=%ls", deskName);

    HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS | DESKTOP_SWITCHDESKTOP);
    if (input)
    {
        wchar_t inputName[256] = L"";
        if (GetUserObjectInformationW(input, UOI_NAME, inputName, sizeof(inputName), &need))
            Emit("input_desktop=%ls same=%d", inputName, _wcsicmp(inputName, deskName) == 0);
        CloseDesktop(input);
    }
    else
    {
        Emit("input_desktop=<none> err=%lu", GetLastError());
    }

    Emit("monitors=%d virtual=%dx%d", GetSystemMetrics(SM_CMONITORS),
         GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
}

static BOOL CALLBACK CollectMonitor(HMONITOR monitor, HDC, LPRECT, LPARAM ctx)
{
    static_cast<std::vector<HMONITOR> *>(reinterpret_cast<void *>(ctx))->push_back(monitor);
    return TRUE;
}

static LRESULT CALLBACK SelfWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    return DefWindowProcW(hwnd, msg, wp, lp);
}

// 自建窗口：抓自己的窗口不受跨进程/跨会话限制，用它分辨「WGC 不可用」与「目标被保护」
static HWND CreateSelfWindow()
{
    WNDCLASSW wc = {};
    wc.lpfnWndProc = SelfWndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"WgcProbeSelfWindow";
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&wc);
    HWND hwnd = CreateWindowExW(0, L"WgcProbeSelfWindow", L"WGC self window", WS_OVERLAPPEDWINDOW,
                                240, 240, 480, 320, nullptr, nullptr, wc.hInstance, nullptr);
    if (hwnd) { ShowWindow(hwnd, SW_SHOWNOACTIVATE); UpdateWindow(hwnd); }
    return hwnd;
}

// 遮挡窗：铺满目标矩形的最上层弹窗。目标被它完全盖住时抓帧还能不能出帧、出的是谁的内容，都要看。
static HWND CreateOccluder(RECT target)
{
    WNDCLASSW wc = {};
    wc.lpfnWndProc = SelfWndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"WgcProbeOccluder";
    wc.hbrBackground = CreateSolidBrush(RGB(0, 0, 0));
    RegisterClassW(&wc);
    HWND hwnd = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, L"WgcProbeOccluder", L"WGC occluder",
                                WS_POPUP, target.left, target.top, target.right - target.left,
                                target.bottom - target.top, nullptr, nullptr, wc.hInstance, nullptr);
    if (hwnd)
    {
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        UpdateWindow(hwnd);
    }
    return hwnd;
}

int main(int argc, char **argv)
{
    int seconds = 4;
    bool doMap = true;
    bool allMonitors = false;
    std::string outPath;
    HWND hwndArg = nullptr;
    std::vector<std::string> phases;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--seconds") && i + 1 < argc) seconds = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--out") && i + 1 < argc) outPath = argv[++i];
        else if (!strcmp(argv[i], "--hwnd") && i + 1 < argc) hwndArg = (HWND)(uintptr_t)_strtoui64(argv[++i], nullptr, 10);
        else if (!strcmp(argv[i], "--self")) hwndArg = CreateSelfWindow();
        else if (!strcmp(argv[i], "--allmon")) allMonitors = true;
        else if (!strcmp(argv[i], "--nomap")) doMap = false;
        else if (!strcmp(argv[i], "--phase") && i + 1 < argc)
        {
            std::string all = argv[++i];
            size_t start = 0;
            while (start <= all.size())
            {
                size_t comma = all.find(',', start);
                if (comma == std::string::npos) comma = all.size();
                if (comma > start) phases.push_back(all.substr(start, comma - start));
                start = comma + 1;
            }
        }
    }
    if (phases.empty()) phases.push_back("base");
    if (!outPath.empty()) g_log = fopen(outPath.c_str(), "wb");

    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    Emit("pid=%lu session=%lu", GetCurrentProcessId(), sessionId);
    EmitEnv();

    init_apartment(apartment_type::multi_threaded);

    // 1) D3D11 设备
    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    D3D_FEATURE_LEVEL got = D3D_FEATURE_LEVEL_11_0;
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                   levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    if (FAILED(hr))
    {
        hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                               levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    }
    Emit("d3d11_create hr=0x%08lX feature_level=0x%04X", (unsigned long)hr, (unsigned)got);
    if (FAILED(hr)) { Emit("result=no_device"); return 1; }

    // 2) D3D11 设备 → WinRT IDirect3DDevice
    com_ptr<IDXGIDevice> dxgiDevice;
    check_hresult(device->QueryInterface(IID_PPV_ARGS(dxgiDevice.put())));
    wgdx11::IDirect3DDevice winrtDevice{ nullptr };
    check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), reinterpret_cast<::IInspectable **>(winrt::put_abi(winrtDevice))));
    Emit("winrt_device ok");

    // 3) 取当前会话的显示器，做 item
    // 抓帧授权：GraphicsCaptureAccess 有两类，Programmatic 管程序化抓帧。
    // 没问过用户时 CreateForMonitor/CreateForWindow 可能直接返回 0x80070005。
    try
    {
        auto access = wgc::GraphicsCaptureAccess::RequestAccessAsync(wgc::GraphicsCaptureAccessKind::Programmatic).get();
        Emit("capture_access status=%d", static_cast<int>(access));
    }
    catch (...)
    {
        Emit("capture_access unsupported");
    }

    HMONITOR monitor = MonitorFromPoint(POINT{ 0, 0 }, MONITOR_DEFAULTTOPRIMARY);
    wgc::GraphicsCaptureItem item{ nullptr };
    try
    {
        auto interop = get_activation_factory<wgc::GraphicsCaptureItem, ::IGraphicsCaptureItemInterop>();
        if (allMonitors)
        {
            std::vector<HMONITOR> monitors;
            EnumDisplayMonitors(nullptr, nullptr, CollectMonitor, (LPARAM)&monitors);
            for (size_t i = 0; i < monitors.size(); i++)
            {
                MONITORINFO info = { sizeof(info) };
                GetMonitorInfoW(monitors[i], &info);
                wgc::GraphicsCaptureItem one{ nullptr };
                try
                {
                    check_hresult(interop->CreateForMonitor(monitors[i], guid_of<wgc::GraphicsCaptureItem>(), put_abi(one)));
                    auto oneSize = one.Size();
                    Emit("mon[%zu] hmonitor=%p rect=%ld,%ld-%ld,%ld ok %dx%d", i, monitors[i],
                         info.rcMonitor.left, info.rcMonitor.top, info.rcMonitor.right, info.rcMonitor.bottom,
                         oneSize.Width, oneSize.Height);
                    if (!item) { item = one; monitor = monitors[i]; }
                }
                catch (winrt::hresult_error const &e)
                {
                    Emit("mon[%zu] hmonitor=%p rect=%ld,%ld-%ld,%ld failed hr=0x%08lX", i, monitors[i],
                         info.rcMonitor.left, info.rcMonitor.top, info.rcMonitor.right, info.rcMonitor.bottom,
                         (unsigned long)e.code());
                }
            }
            if (!item) { Emit("create_item failed: 所有显示器都被拒"); return 1; }
            Emit("item=monitor hmonitor=%p", monitor);
        }
        else if (hwndArg)
        {
            if (!IsWindow(hwndArg)) { Emit("hwnd invalid"); return 1; }
            check_hresult(interop->CreateForWindow(hwndArg, guid_of<wgc::GraphicsCaptureItem>(), put_abi(item)));
            Emit("item=window hwnd=%p", hwndArg);
        }
        else
        {
            check_hresult(interop->CreateForMonitor(monitor, guid_of<wgc::GraphicsCaptureItem>(), put_abi(item)));
            Emit("item=monitor hmonitor=%p", monitor);
        }
    }
    catch (winrt::hresult_error const &e)
    {
        Emit("create_item failed hr=0x%08lX msg=%ls", (unsigned long)e.code(), e.message().c_str());
        return 1;
    }
    auto size = item.Size();
    Emit("monitor=%p item_size=%dx%d", monitor, size.Width, size.Height);

    // 4) 帧池 + 会话
    auto format = wgdx::DirectXPixelFormat::B8G8R8A8UIntNormalized;
    auto pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(winrtDevice, format, 3, size);
    auto session = pool.CreateCaptureSession(item);
    try { session.IsCursorCaptureEnabled(false); Emit("cursor_capture readback=%d", session.IsCursorCaptureEnabled() ? 1 : 0); }
    catch (...) { Emit("cursor_toggle unsupported"); }
    // 关黄框要先征得同意：没问过用户，IsBorderRequired(false) 会「成功」但被忽略
    try
    {
        auto status = wgc::GraphicsCaptureAccess::RequestAccessAsync(wgc::GraphicsCaptureAccessKind::Borderless).get();
        Emit("border_access status=%d", static_cast<int>(status));
    }
    catch (...) { Emit("border_access unsupported"); }
    try { session.IsBorderRequired(false); } catch (...) { Emit("border_toggle unsupported"); }

    com_ptr<ID3D11Texture2D> staging;
    D3D11_TEXTURE2D_DESC desc = {};
    desc.Width = size.Width;
    desc.Height = size.Height;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));

    double tStart = NowMs();
    std::atomic<int> frames{ 0 }, mismatched{ 0 }, gotCenter{ 0 };
    std::atomic<double> sumTotal{ 0 }, worst{ 0 }, sumCopy{ 0 }, sumMap{ 0 };
    std::atomic<unsigned> centerPixel{ 0 };
    std::atomic<bool> stop{ false };

    auto token = pool.FrameArrived([&](wgc::Direct3D11CaptureFramePool const &, winrt::Windows::Foundation::IInspectable const &)
    {
        double t0 = NowMs();
        auto frame = pool.TryGetNextFrame();
        if (!frame) return;
        // 尺寸会随窗口改变（最小化、最大化），与暂存纹理不符时不能直接 CopyResource。
        auto content = frame.ContentSize();
        if (content.Width != size.Width || content.Height != size.Height)
        {
            ++mismatched;
            return;
        }
        auto surface = frame.Surface();
        auto access = surface.as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        com_ptr<ID3D11Texture2D> texture;
        if (FAILED(access->GetInterface(guid_of<ID3D11Texture2D>(), texture.put_void()))) return;
        double t1 = NowMs();
        context->CopyResource(staging.get(), texture.get());
        double t2 = NowMs();
        if (doMap)
        {
            D3D11_MAPPED_SUBRESOURCE mapped = {};
            if (SUCCEEDED(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped)))
            {
                // 取画面中心像素：用来分辨抓到的是目标内容还是压在上面的遮挡物。
                const BYTE *base = reinterpret_cast<const BYTE *>(mapped.pData);
                const BYTE *at = base + (size.Height / 2) * mapped.RowPitch + (size.Width / 2) * 4;
                centerPixel = *reinterpret_cast<const unsigned *>(at);
                gotCenter = 1;
                context->Unmap(staging.get(), 0);
            }
        }
        double t3 = NowMs();
        int n = ++frames;
        sumTotal = sumTotal + (t3 - t0);
        sumCopy = sumCopy + (t2 - t1);
        sumMap = sumMap + (t3 - t2);
        double total = t3 - t0;
        if (total > worst) worst = total;
        if (n == 1) Emit("first_frame_total_ms=%.2f", total);
    });

    // 抓帧项被系统关掉时不会再出帧；订阅 Closed 才能判断是重建还是等窗口恢复。
    // 会话本身没有 Closed 事件，只有 GraphicsCaptureItem 有。
    auto closedToken = item.Closed([&](wgcs::GraphicsCaptureItem const &, winrt::Windows::Foundation::IInspectable const &)
    {
        Emit("item_closed t=%.0fms", NowMs() - tStart);
    });

    tStart = NowMs();
    session.StartCapture();
    Emit("capture_started");
    Sleep(300); // 等首帧到齐再开始计时

    auto runPhase = [&](const char *name, double secs)
    {
        frames = 0; mismatched = 0; gotCenter = 0;
        sumTotal = 0; sumCopy = 0; sumMap = 0; worst = 0;
        double deadline = NowMs() + secs * 1000.0;
        while (NowMs() < deadline) Sleep(50);
        int n = frames;
        Emit("phase=%s frames=%d fps=%.1f avg_total_ms=%.2f avg_copy_ms=%.2f avg_map_ms=%.2f worst_ms=%.2f mismatch=%d center_bgra=%08X",
             name, n, n / secs, n ? (double)sumTotal / n : 0.0, n ? (double)sumCopy / n : 0.0,
             n ? (double)sumMap / n : 0.0, (double)worst, (int)mismatched,
             gotCenter ? (unsigned)centerPixel : 0u);
    };

    for (size_t i = 0; i < phases.size(); i++)
    {
        const std::string &p = phases[i];
        if (p == "base")
        {
            runPhase("base", seconds);
        }
        else if (p == "occluded")
        {
            RECT tr = {};
            if (hwndArg) GetWindowRect(hwndArg, &tr);
            else
            {
                MONITORINFO info = { sizeof(info) };
                GetMonitorInfoW(monitor, &info);
                tr = info.rcMonitor;
            }
            HWND occ = CreateOccluder(tr);
            Emit("occluder hwnd=%p rect=%ld,%ld-%ld,%ld", occ, tr.left, tr.top, tr.right, tr.bottom);
            Sleep(500);
            runPhase("occluded", seconds);
            if (occ) DestroyWindow(occ);
            Sleep(300);
        }
        else if (p == "minimized")
        {
            if (!hwndArg) { Emit("phase=minimized skipped 需要 --hwnd"); continue; }
            ShowWindow(hwndArg, SW_MINIMIZE);
            Sleep(700);
            runPhase("minimized", seconds);
            ShowWindow(hwndArg, SW_RESTORE);
            Sleep(800);
            // 恢复窗口后同一会话还能不能继续出帧，决定降级路径要不要重建。
            runPhase("restored", seconds);
        }
        else
        {
            Emit("phase=%s unknown", p.c_str());
        }
    }

    session.Close();
    pool.FrameArrived(token);
    item.Closed(closedToken);

    Emit("result=%s", "ok");
    if (g_log) fclose(g_log);
    return 0;
}
