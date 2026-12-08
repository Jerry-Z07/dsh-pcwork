// pcwork-viewer：在控制台会话里开一个窗口，直连子会话流进程并呈现。
// 帧协议：BGRA 模式是 16 字节头 [4 宽 BE][4 高 BE][8 采集时刻 BE] + 整帧；
// H.264 模式是 13 字节头 [1 关键帧][4 长度 BE][8 采集时刻 BE] + Annex-B 访问单元。
// 用法：pcwork-viewer --port 17801 [--codec bgra|h264] [--width 1920 --height 1080] [--title 标题] [--log <path>]
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define UNICODE
#define _UNICODE
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <dwmapi.h>
#include <windowsx.h>
#include <cstdio>
#include <cstdarg>
#include <cstring>
#include <algorithm>
#include <string>
#include <vector>
#include <memory>
#include <winrt/base.h>

#include "h264_decoder.h"

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "ws2_32.lib")

namespace
{
FILE *g_log = nullptr;

void Log(const char *fmt, ...)
{
    char line[1024];
    va_list args;
    va_start(args, fmt);
    vsnprintf(line, sizeof(line), fmt, args);
    va_end(args);
    SYSTEMTIME now = {};
    GetLocalTime(&now);
    char stamp[32];
    snprintf(stamp, sizeof(stamp), "%02d:%02d:%02d.%03d ", now.wHour, now.wMinute, now.wSecond, now.wMilliseconds);
    if (g_log)
    {
        fputs(stamp, g_log);
        fputs(line, g_log);
        fputc('\n', g_log);
        fflush(g_log);
    }
    fputs(stamp, stderr);
    fputs(line, stderr);
    fputc('\n', stderr);
}

std::string ToUtf8(const wchar_t *text)
{
    if (text == nullptr) return {};
    int size = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return {};
    std::string out((size_t)size - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), size, nullptr, nullptr);
    return out;
}

bool RecvExact(SOCKET conn, void *buffer, size_t size)
{
    size_t offset = 0;
    while (offset < size)
    {
        int received = recv(conn, static_cast<char *>(buffer) + offset, (int)(size - offset), 0);
        if (received <= 0) return false;
        offset += (size_t)received;
    }
    return true;
}

// 墙钟毫秒，采集端与观看端在同一台机器上，可直接相减。
double EpochMsNow()
{
    FILETIME ft = {};
    GetSystemTimePreciseAsFileTime(&ft);
    const unsigned long long ticks = ((unsigned long long)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (double)ticks / 10000.0 - 11644473600000.0;
}

// 画面左上角的延迟标签：GDI 只渲染这块小位图，再按行拷进帧缓冲。
struct Overlay
{
    HDC dc = nullptr;
    HBITMAP bitmap = nullptr;
    HBITMAP previous = nullptr;
    void *bits = nullptr;
    HFONT font = nullptr;
    int width = 0;
    int height = 0;
    std::wstring rendered;

    ~Overlay() { Release(); }

    void Release()
    {
        if (dc != nullptr && previous != nullptr) SelectObject(dc, previous);
        if (bitmap != nullptr) DeleteObject(bitmap);
        if (dc != nullptr) DeleteDC(dc);
        if (font != nullptr) DeleteObject(font);
        dc = nullptr;
        bitmap = nullptr;
        previous = nullptr;
        bits = nullptr;
        font = nullptr;
        width = 0;
        height = 0;
        rendered.clear();
    }

    bool Ensure(int boxWidth, int boxHeight)
    {
        if (dc != nullptr && width == boxWidth && height == boxHeight) return true;
        Release();
        BITMAPINFO info = {};
        info.bmiHeader.biSize = sizeof(info.bmiHeader);
        info.bmiHeader.biWidth = boxWidth;
        info.bmiHeader.biHeight = -boxHeight;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        dc = CreateCompatibleDC(nullptr);
        bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        if (dc == nullptr || bitmap == nullptr || bits == nullptr)
        {
            Release();
            return false;
        }
        previous = static_cast<HBITMAP>(SelectObject(dc, bitmap));
        font = CreateFontW(-15, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
                           CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Segoe UI");
        width = boxWidth;
        height = boxHeight;
        return true;
    }

    void Render(const std::wstring &text)
    {
        if (text == rendered) return;
        const int boxWidth = 190;
        const int boxHeight = 28;
        if (!Ensure(boxWidth, boxHeight)) return;
        RECT box = { 0, 0, boxWidth, boxHeight };
        HBRUSH brush = CreateSolidBrush(RGB(0, 0, 0));
        FillRect(dc, &box, brush);
        DeleteObject(brush);
        HGDIOBJ oldFont = SelectObject(dc, font);
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, RGB(255, 255, 255));
        TextOutW(dc, 10, 5, text.c_str(), (int)text.size());
        SelectObject(dc, oldFont);
        rendered = text;
    }

    // 帧缓冲是自上而下的 BGRA，与 DIB 行序一致，直接按行拷贝。
    void Blit(std::vector<BYTE> &frame, int frameWidth, int frameHeight, int x, int y)
    {
        if (dc == nullptr || bits == nullptr) return;
        const int copyWidth = std::min(width, frameWidth - x);
        const int copyHeight = std::min(height, frameHeight - y);
        if (copyWidth <= 0 || copyHeight <= 0) return;
        const BYTE *source = static_cast<const BYTE *>(bits);
        for (int row = 0; row < copyHeight; row++)
        {
            memcpy(frame.data() + (size_t)(y + row) * frameWidth * 4 + (size_t)x * 4,
                   source + (size_t)row * width * 4, (size_t)copyWidth * 4);
        }
    }
};

struct Viewer
{
    HWND hwnd = nullptr;
    int port = 0;
    SOCKET conn = INVALID_SOCKET;
    winrt::com_ptr<IDXGIFactory2> factory;
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<IDXGISwapChain1> swapChain;
    winrt::com_ptr<IDXGISwapChain2> swapChain2;
    winrt::com_ptr<ID3D11Texture2D> backBuffer;
    HANDLE waitable = nullptr;
    UINT width = 0;
    UINT height = 0;
    bool tearing = false;
    bool useH264 = false;
    int sourceWidth = 0;
    int sourceHeight = 0;
    H264Decoder decoder;
    std::vector<BYTE> payload;
    std::vector<BYTE> frame;
    double captureMs = 0;
    double receiveMs = 0;
    double decodeMs = 0;
    double presentMs = 0;
    double latencies[512] = {};
    double networkLatencies[512] = {};
    int latencyCount = 0;
    int latencyCursor = 0;
    std::wstring baseTitle;
    std::wstring overlayText;
    Overlay overlay;
    bool topmost = true;
    long long frames = 0;
    long long framesAtStats = 0;
    long long dropped = 0;
    double lastStatsAt = 0;
    double lastConnectAt = 0;
    double lastFrameAt = 0;

    double NowMs() const
    {
        static const double ticksPerMs = [] {
            LARGE_INTEGER freq = {};
            QueryPerformanceFrequency(&freq);
            return (double)freq.QuadPart / 1000.0;
        }();
        LARGE_INTEGER counter = {};
        QueryPerformanceCounter(&counter);
        return (double)counter.QuadPart / ticksPerMs;
    }

    // 窗口按画面比例缩到工作区的九成以内；缩放交给 DXGI_SCALING_STRETCH，不再重建交换链。
    void FitWindow()
    {
        RECT work = {};
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        const double maxWidth = (work.right - work.left) * 0.9;
        const double maxHeight = (work.bottom - work.top) * 0.9;
        double scale = 1.0;
        if (width > maxWidth) scale = maxWidth / width;
        if (height * scale > maxHeight) scale = maxHeight / height;
        SetWindowPos(hwnd, nullptr, 0, 0, (int)(width * scale), (int)(height * scale),
                     SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    bool CreateDevice()
    {
        winrt::com_ptr<IDXGIFactory1> base;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(base.put())))) return false;
        if (FAILED(base->QueryInterface(IID_PPV_ARGS(factory.put())))) return false;
        BOOL allow = FALSE;
        winrt::com_ptr<IDXGIFactory5> factory5;
        if (SUCCEEDED(factory->QueryInterface(IID_PPV_ARGS(factory5.put()))))
        {
            factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allow, sizeof(allow));
        }
        tearing = allow != FALSE;
        D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        D3D_FEATURE_LEVEL got = D3D_FEATURE_LEVEL_11_0;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, 2,
                                       D3D11_SDK_VERSION, device.put(), &got, context.put());
        if (FAILED(hr))
        {
            Log("device failed hr=0x%08lX", (unsigned long)hr);
            return false;
        }
        return true;
    }

    bool CreateSwapChain()
    {
        DXGI_SWAP_CHAIN_DESC1 desc = {};
        desc.Width = width;
        desc.Height = height;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.Scaling = DXGI_SCALING_STRETCH;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
        if (tearing) desc.Flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
        winrt::com_ptr<IDXGISwapChain1> chain;
        HRESULT hr = factory->CreateSwapChainForHwnd(device.get(), hwnd, &desc, nullptr, nullptr, chain.put());
        if (FAILED(hr))
        {
            Log("swap chain failed hr=0x%08lX", (unsigned long)hr);
            return false;
        }
        if (FAILED(chain->QueryInterface(IID_PPV_ARGS(swapChain2.put())))) return false;
        swapChain2->SetMaximumFrameLatency(1);
        waitable = swapChain2->GetFrameLatencyWaitableObject();
        swapChain = chain;
        return true;
    }

    void CloseConnection()
    {
        if (conn != INVALID_SOCKET)
        {
            closesocket(conn);
            conn = INVALID_SOCKET;
        }
    }

    void CloseGraphics()
    {
        backBuffer = nullptr;
        swapChain = nullptr;
        swapChain2 = nullptr;
        if (waitable != nullptr) CloseHandle(waitable);
        waitable = nullptr;
        device = nullptr;
        context = nullptr;
        width = height = 0;
    }

    bool Connect()
    {
        lastConnectAt = NowMs();
        SOCKET candidate = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (candidate == INVALID_SOCKET) return false;
        sockaddr_in addr = {};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons((u_short)port);
        if (connect(candidate, (sockaddr *)&addr, sizeof(addr)) != 0)
        {
            closesocket(candidate);
            return false;
        }
        int one = 1;
        setsockopt(candidate, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
        int receiveBuffer = 1 << 20;
        setsockopt(candidate, SOL_SOCKET, SO_RCVBUF, (const char *)&receiveBuffer, sizeof(receiveBuffer));
        DWORD receiveTimeout = 1000;
        setsockopt(candidate, SOL_SOCKET, SO_RCVTIMEO, (const char *)&receiveTimeout, sizeof(receiveTimeout));
        conn = candidate;
        Log("connected 127.0.0.1:%d", port);
        return true;
    }

    bool EnsureSize(UINT frameWidth, UINT frameHeight)
    {
        if (frameWidth == 0 || frameHeight == 0 || frameWidth > 8192 || frameHeight > 8192) return false;
        if (frameWidth == width && frameHeight == height && swapChain != nullptr) return true;
        CloseGraphics();
        width = frameWidth;
        height = frameHeight;
        frame.resize((size_t)width * height * 4);
        if (!CreateDevice() || !CreateSwapChain()) return false;
        FitWindow();
        Log("frame size %ux%u tearing=%d", width, height, tearing ? 1 : 0);
        return true;
    }

    bool ReadFrame()
    {
        if (useH264)
        {
            BYTE header[13];
            if (!RecvExact(conn, header, sizeof(header))) return false;
            const DWORD size = ((DWORD)header[1] << 24) | ((DWORD)header[2] << 16) | ((DWORD)header[3] << 8) | header[4];
            unsigned long long captured = 0;
            for (int i = 0; i < 8; i++) captured = (captured << 8) | header[5 + i];
            if (size == 0 || size > (32u << 20)) return false;
            captureMs = (double)captured;
            payload.resize(size);
            if (!RecvExact(conn, payload.data(), size)) return false;
            receiveMs = EpochMsNow();
            // 解码器可能暂不吐帧（等关键帧或缓冲），这不影响连接。
            const double decodeStart = EpochMsNow();
            const bool got = decoder.Decode(payload.data(), size, &frame);
            decodeMs = EpochMsNow() - decodeStart;
            if (!got) return true;
            return EnsureSize((UINT)decoder.width(), (UINT)decoder.height());
        }

        BYTE header[16];
        if (!RecvExact(conn, header, sizeof(header))) return false;
        const UINT frameWidth = ((UINT)header[0] << 24) | ((UINT)header[1] << 16) | ((UINT)header[2] << 8) | header[3];
        const UINT frameHeight = ((UINT)header[4] << 24) | ((UINT)header[5] << 16) | ((UINT)header[6] << 8) | header[7];
        unsigned long long captured = 0;
        for (int i = 0; i < 8; i++) captured = (captured << 8) | header[8 + i];
        captureMs = (double)captured;
        if (!EnsureSize(frameWidth, frameHeight)) return false;
        if (!RecvExact(conn, frame.data(), frame.size())) return false;
        receiveMs = EpochMsNow();
        return true;
    }

    void Present()
    {
        const double presentStart = EpochMsNow();
        if (waitable != nullptr) WaitForSingleObject(waitable, 0);
        // FLIP 模型每次 Present 都换缓冲，必须重新取 buffer 0。
        backBuffer = nullptr;
        if (FAILED(swapChain->GetBuffer(0, IID_PPV_ARGS(backBuffer.put())))) return;
        overlay.Render(overlayText);
        overlay.Blit(frame, (int)width, (int)height, 12, 12);
        context->UpdateSubresource(backBuffer.get(), 0, nullptr, frame.data(), width * 4, 0);
        swapChain->Present(0, tearing ? DXGI_PRESENT_ALLOW_TEARING : 0);
        presentMs = EpochMsNow() - presentStart;
        frames++;
        lastFrameAt = NowMs();
        // 采集时刻到 Present 返回的时间差就是端到端延迟，取最近 512 帧算分位。
        const double latency = EpochMsNow() - captureMs;
        const double network = receiveMs - captureMs;
        if (captureMs > 0 && latency > 0 && latency < 2000)
        {
            latencies[latencyCursor] = latency;
            networkLatencies[latencyCursor] = network;
            latencyCursor = (latencyCursor + 1) % 512;
            if (latencyCount < 512) latencyCount++;
        }
        const double now = NowMs();
        if (now - lastStatsAt > 1000.0)
        {
            const double elapsed = lastStatsAt > 0 ? (now - lastStatsAt) / 1000.0 : 1.0;
            const double fps = (double)(frames - framesAtStats) / elapsed;
            framesAtStats = frames;
            lastStatsAt = now;
            double p50 = 0, p95 = 0, netP50 = 0;
            if (latencyCount > 0)
            {
                std::vector<double> sorted(latencies, latencies + latencyCount);
                std::sort(sorted.begin(), sorted.end());
                p50 = sorted[(size_t)((sorted.size() - 1) * 0.5)];
                p95 = sorted[(size_t)((sorted.size() - 1) * 0.95)];
                std::vector<double> net(networkLatencies, networkLatencies + latencyCount);
                std::sort(net.begin(), net.end());
                netP50 = net[(size_t)((net.size() - 1) * 0.5)];
            }
            Log("viewer stats fps=%.1f frames=%lld dropped=%lld p50=%.1f p95=%.1f net_p50=%.1f decode=%.1f convert=%.1f present=%.1f", fps,
                frames, dropped, p50, p95, netP50, decodeMs, decoder.lastConvertMs(), presentMs);
            wchar_t text[160];
            swprintf(text, 160, L"%ls  延迟 %.0f ms  第 95 分位 %.0f ms", baseTitle.c_str(), p50, p95);
            SetWindowTextW(hwnd, text);
            swprintf(text, 160, L"延迟 %.0f ms", p50);
            overlayText = text;
        }
    }

    void Step()
    {
        if (conn == INVALID_SOCKET)
        {
            if (NowMs() - lastConnectAt < 300.0) { Sleep(10); return; }
            if (!Connect()) { Sleep(50); return; }
        }
        if (!ReadFrame())
        {
            CloseConnection();
            dropped++;
            return;
        }
        if (swapChain == nullptr) return;
        Present();
    }
};

Viewer g_viewer;

LRESULT CALLBACK WndProc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam)
{
    switch (message)
    {
    case WM_ERASEBKGND:
        return 1;
    case WM_NCCALCSIZE:
        // 去掉非客户区，保留 WS_THICKFRAME 的缩放命中测试。
        if (wparam) return 0;
        break;
    case WM_NCHITTEST:
    {
        POINT point = { GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam) };
        ScreenToClient(hwnd, &point);
        RECT client = {};
        GetClientRect(hwnd, &client);
        const int edge = 6;
        const bool left = point.x < edge;
        const bool right = point.x >= client.right - edge;
        const bool top = point.y < edge;
        const bool bottom = point.y >= client.bottom - edge;
        if (top && left) return HTTOPLEFT;
        if (top && right) return HTTOPRIGHT;
        if (bottom && left) return HTBOTTOMLEFT;
        if (bottom && right) return HTBOTTOMRIGHT;
        if (left) return HTLEFT;
        if (right) return HTRIGHT;
        if (top) return HTTOP;
        if (bottom) return HTBOTTOM;
        // 顶部 28 像素是拖动区，其余区域留给后续输入回传。
        return point.y < 28 ? HTCAPTION : HTCLIENT;
    }
    case WM_RBUTTONUP:
    {
        POINT point = {};
        GetCursorPos(&point);
        HMENU menu = CreatePopupMenu();
        AppendMenuW(menu, MF_STRING, 1, L"关闭");
        AppendMenuW(menu, MF_STRING | (g_viewer.topmost ? MF_CHECKED : 0), 2, L"置顶");
        const int command = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_NONOTIFY, point.x, point.y, 0, hwnd, nullptr);
        DestroyMenu(menu);
        if (command == 1) DestroyWindow(hwnd);
        else if (command == 2)
        {
            g_viewer.topmost = !g_viewer.topmost;
            SetWindowPos(hwnd, g_viewer.topmost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                         SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
        return 0;
    }
    case WM_KEYDOWN:
        if (wparam == VK_ESCAPE) DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProc(hwnd, message, wparam, lparam);
    }
}
} // namespace

int main(int argc, char **argv)
{
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::string title = "PCWork 观看端", logPath, codec = "bgra";
    int port = 0;
    int width = 0, height = 0;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--port") && i + 1 < argc) port = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--title") && i + 1 < argc) title = argv[++i];
        else if (!strcmp(argv[i], "--log") && i + 1 < argc) logPath = argv[++i];
        else if (!strcmp(argv[i], "--codec") && i + 1 < argc) codec = argv[++i];
        else if (!strcmp(argv[i], "--width") && i + 1 < argc) width = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--height") && i + 1 < argc) height = atoi(argv[++i]);
    }
    if (!logPath.empty()) g_log = fopen(logPath.c_str(), "wb");
    if (port <= 0)
    {
        Log("--port is required");
        return 2;
    }
    WSADATA wsa = {};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0)
    {
        Log("wsa failed");
        return 2;
    }
    g_viewer.port = port;
    g_viewer.useH264 = codec == "h264";
    if (g_viewer.useH264)
    {
        if (width <= 0 || height <= 0)
        {
            Log("--width and --height are required for h264");
            return 2;
        }
        g_viewer.sourceWidth = width;
        g_viewer.sourceHeight = height;
        if (!g_viewer.decoder.Start(width, height))
        {
            Log("h264 decoder start failed");
            return 2;
        }
    }
    Log("viewer start port=%d codec=%s", port, g_viewer.useH264 ? "h264" : "bgra");

    WNDCLASSEXW cls = {};
    cls.cbSize = sizeof(cls);
    cls.style = CS_HREDRAW | CS_VREDRAW;
    cls.lpfnWndProc = WndProc;
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    cls.lpszClassName = L"PCWorkViewer";
    if (!RegisterClassExW(&cls))
    {
        Log("register class failed err=%lu", GetLastError());
        return 3;
    }
    const std::wstring wideTitle(title.begin(), title.end());
    g_viewer.baseTitle = wideTitle;
    HWND hwnd = CreateWindowExW(WS_EX_APPWINDOW | WS_EX_TOPMOST, cls.lpszClassName, wideTitle.c_str(),
                                WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX, CW_USEDEFAULT, CW_USEDEFAULT, 1280, 720,
                                nullptr, nullptr, cls.hInstance, nullptr);
    if (hwnd == nullptr)
    {
        Log("create window failed err=%lu", GetLastError());
        return 4;
    }
    // DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND；Win10 上调用失败可忽略。
    const DWORD corner = 2;
    DwmSetWindowAttribute(hwnd, 33, &corner, sizeof(corner));
    g_viewer.hwnd = hwnd;
    ShowWindow(hwnd, SW_SHOW);

    MSG msg = {};
    for (;;)
    {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE))
        {
            if (msg.message == WM_QUIT) goto done;
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        g_viewer.Step();
    }
done:
    g_viewer.CloseConnection();
    g_viewer.CloseGraphics();
    g_viewer.decoder.Stop();
    Log("viewer stop frames=%lld dropped=%lld", g_viewer.frames, g_viewer.dropped);
    if (g_log) fclose(g_log);
    WSACleanup();
    return 0;
}
