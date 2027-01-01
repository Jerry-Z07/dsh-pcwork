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
#include <imm.h>
#include <d3d10_1.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dxgi1_6.h>
#include <windowsx.h>
#include <wincodec.h>
#include <cstdio>
#include <cerrno>
#include <cstdarg>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <share.h>
#include <algorithm>
#include <set>
#include <string>
#include <vector>
#include <memory>
#include <winrt/base.h>

#include "h264_decoder.h"

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dcomp.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "imm32.lib")
#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "ole32.lib")

namespace
{
FILE *g_log = nullptr;

// 攒字符的定时器 id，与窗口消息循环里处理的那条对应。
constexpr UINT_PTR kTextTimerId = 1;

// 剪贴板只同步纯文本，码元转十六进制后单行约 25KB。
constexpr size_t kMaxClipboardUnits = 4096;
constexpr size_t MAX_BANNER_HEX_CHARS = 200 * 4;
constexpr size_t MAX_ACTION_HEX_CHARS = 60 * 4;
constexpr double kClipboardPollMs = 500.0;
// 桥上行缓冲上限：安全桌面的 base64 JPEG 帧可能到几百 KB。
constexpr size_t kMaxBridgeBuffer = 8 * 1024 * 1024;

int HexNibble(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// 修饰键没有 WM_CHAR，按下与松开都要按虚拟键转发，组合键才能带全 Shift、Ctrl、Alt、Win。
bool IsModifierKey(UINT vk)
{
    switch (vk)
    {
    case VK_SHIFT:
    case VK_LSHIFT:
    case VK_RSHIFT:
    case VK_CONTROL:
    case VK_LCONTROL:
    case VK_RCONTROL:
    case VK_MENU:
    case VK_LMENU:
    case VK_RMENU:
    case VK_LWIN:
    case VK_RWIN:
        return true;
    default:
        return false;
    }
}

// 这些键在远端是动作而不是字符，按虚拟键转发；其余可见字符走 WM_CHAR 的文本通道。
bool IsActionKey(UINT vk)
{
    switch (vk)
    {
    case VK_ESCAPE:
    case VK_RETURN:
    case VK_TAB:
    case VK_BACK:
    case VK_LEFT:
    case VK_RIGHT:
    case VK_UP:
    case VK_DOWN:
    case VK_HOME:
    case VK_END:
    case VK_PRIOR:
    case VK_NEXT:
    case VK_INSERT:
    case VK_DELETE:
        return true;
    default:
        return vk >= VK_F1 && vk <= VK_F24;
    }
}

// 按住 Ctrl、Alt 或 Win 时按键是组合键，与字符无关，同样按虚拟键转发。
bool HasCommandModifier()
{
    return (GetKeyState(VK_CONTROL) & 0x8000) != 0 || (GetKeyState(VK_MENU) & 0x8000) != 0 ||
           (GetKeyState(VK_LWIN) & 0x8000) != 0 || (GetKeyState(VK_RWIN) & 0x8000) != 0;
}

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

// wmain 直接给宽字符参数；token、codec 这类窄字节字段转 UTF-8 使用。
std::string ToNarrowUtf8(const wchar_t *text)
{
    if (text == nullptr || *text == L'\0') return {};
    const int size = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    if (size <= 0) return {};
    std::string narrow((size_t)size, '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, -1, narrow.data(), size, nullptr, nullptr);
    narrow.resize((size_t)(size - 1));
    return narrow;
}

bool ParseDecodeMode(const std::string &text, DecodeMode *mode)
{
    if (text == "auto") { *mode = DecodeMode::Auto; return true; }
    if (text == "hardware") { *mode = DecodeMode::Hardware; return true; }
    if (text == "software") { *mode = DecodeMode::Software; return true; }
    return false;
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

int Base64Value(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

bool DecodeBase64(const char *text, size_t size, std::vector<BYTE> &out)
{
    out.clear();
    out.reserve(size * 3 / 4 + 3);
    int buffer = 0;
    int bits = 0;
    for (size_t i = 0; i < size; i++)
    {
        const char c = text[i];
        if (c == '=') break;
        const int value = Base64Value(c);
        if (value < 0) continue;
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8)
        {
            bits -= 8;
            out.push_back((BYTE)((buffer >> bits) & 0xff));
        }
    }
    return !out.empty();
}

/** 安全桌面的 JPEG 帧经 WIC 解成 BGRA 像素，尺寸对齐到流帧缓冲，呈现时直接上传纹理。 */
bool DecodeJpegToBgra(const std::vector<BYTE> &jpeg, UINT targetWidth, UINT targetHeight, std::vector<BYTE> &out)
{
    static winrt::com_ptr<IWICImagingFactory> factory;
    if (!factory)
    {
        if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(factory.put()))))
            return false;
    }
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, jpeg.size());
    if (memory == nullptr) return false;
    void *locked = GlobalLock(memory);
    if (locked == nullptr)
    {
        GlobalFree(memory);
        return false;
    }
    memcpy(locked, jpeg.data(), jpeg.size());
    GlobalUnlock(memory);
    winrt::com_ptr<IStream> stream;
    if (FAILED(CreateStreamOnHGlobal(memory, TRUE, stream.put())))
    {
        GlobalFree(memory);
        return false;
    }
    winrt::com_ptr<IWICBitmapDecoder> decoder;
    if (FAILED(factory->CreateDecoderFromStream(stream.get(), nullptr, WICDecodeMetadataCacheOnLoad, decoder.put())))
        return false;
    winrt::com_ptr<IWICBitmapFrameDecode> frame;
    if (FAILED(decoder->GetFrame(0, frame.put()))) return false;
    UINT width = 0, height = 0;
    if (FAILED(frame->GetSize(&width, &height)) || width == 0 || height == 0) return false;
    if (targetWidth == 0 || targetHeight == 0)
    {
        targetWidth = width;
        targetHeight = height;
    }
    winrt::com_ptr<IWICBitmapScaler> scaler;
    IWICBitmapSource *source = frame.get();
    if (width != targetWidth || height != targetHeight)
    {
        if (FAILED(factory->CreateBitmapScaler(scaler.put()))) return false;
        if (FAILED(scaler->Initialize(frame.get(), targetWidth, targetHeight, WICBitmapInterpolationModeLinear))) return false;
        source = scaler.get();
    }
    winrt::com_ptr<IWICFormatConverter> converter;
    if (FAILED(factory->CreateFormatConverter(converter.put()))) return false;
    if (FAILED(converter->Initialize(source, GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom)))
        return false;
    out.resize((size_t)targetWidth * targetHeight * 4);
    if (FAILED(converter->CopyPixels(nullptr, targetWidth * 4, (UINT)out.size(), out.data())))
    {
        out.clear();
        return false;
    }
    return true;
}

/** 控制条用的界面字体：按窗口 DPI 建一次，中文按钮才不会缩成小字 */
HFONT UiFont(HWND hwnd)
{
    static HFONT font = nullptr;
    static int dpi = 0;
    const int now = hwnd != nullptr ? (int)GetDpiForWindow(hwnd) : 96;
    if (font != nullptr && dpi == now) return font;
    if (font != nullptr) DeleteObject(font);
    dpi = now;
    LOGFONTW lf = {};
    lf.lfHeight = -MulDiv(10, now, 72);
    lf.lfWeight = FW_NORMAL;
    lf.lfCharSet = DEFAULT_CHARSET;
    lf.lfQuality = CLEARTYPE_QUALITY;
    lstrcpynW(lf.lfFaceName, L"Microsoft YaHei UI", LF_FACESIZE);
    font = CreateFontIndirectW(&lf);
    return font;
}

// 墙钟毫秒，采集端与观看端在同一台机器上，可直接相减。
double EpochMsNow(){
    FILETIME ft = {};
    GetSystemTimePreciseAsFileTime(&ft);
    const unsigned long long ticks = ((unsigned long long)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (double)ticks / 10000.0 - 11644473600000.0;
}

// 提示条是独立于视频窗口的置顶小窗：视频由交换链直接画在客户区，子窗口会被盖住
LRESULT CALLBACK BannerProc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam);

struct Viewer
{
    HWND hwnd = nullptr;
    int port = 0;
    int bridgePort = 0;
    std::string token;
    SOCKET conn = INVALID_SOCKET;
    SOCKET input = INVALID_SOCKET;
    double lastInputConnectAt = 0;
    winrt::com_ptr<IDXGIFactory2> factory;
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<IDXGISwapChain1> swapChain;
    winrt::com_ptr<IDXGISwapChain2> swapChain2;
    // 子窗口视频用 DirectComposition 承载交换链：DirectComposition 内容始终合成在窗口 GDI 之上，
    // 不会像 CreateSwapChainForHwnd 子窗口那样因 WM_PAINT/重定向面更新把画面切回黑屏。
    winrt::com_ptr<IDCompositionDevice> dcompDevice;
    winrt::com_ptr<IDCompositionTarget> dcompTarget;
    winrt::com_ptr<IDCompositionVisual> videoVisual;
    bool compositionSwapChain = false;
    float lastScaleX = 0.0f;
    float lastScaleY = 0.0f;
    winrt::com_ptr<ID3D11Texture2D> backBuffer;
    // 帧比可视区域大时先按帧尺寸上传，再在 GPU 上裁出可视区域，避免逐行拷贝。
    winrt::com_ptr<ID3D11Texture2D> frameTexture;
    HANDLE waitable = nullptr;
    UINT width = 0;
    UINT height = 0;
    bool tearing = false;
    bool useH264 = false;
    DecodeMode decodeMode = DecodeMode::Auto;
    int sourceWidth = 0;
    int sourceHeight = 0;
    // 硬件解码的 BGRA 纹理由解码器持有，只在 Present 前这一次有效。
    ID3D11Texture2D *gpuFrame = nullptr;
    bool everConnected = false;
    // 鼠标移动只保留最新位置，在主循环里按帧投递，避免高频事件堆成输入队列。
    int pendingMoveX = -1;
    int pendingMoveY = -1;
    // 安全桌面（UAC）：出现时盖住流画面，状态与 JPEG 帧由输入桥推来
    bool secureActive = false;
    int secureWidth = 0;
    int secureHeight = 0;
    std::vector<BYTE> secureFrame;
    bool secureImageReady = false;
    bool secureDirty = false;
    bool secureFrameLogged = false;
    bool secureDecodeFailed = false;
    H264Decoder decoder;
    std::vector<BYTE> payload;
    std::vector<BYTE> frame;
    // 跨调用保留没收完的字节：接收超时只表示暂时没数据，不能丢半帧。
    std::vector<BYTE> recvBuffer;
    double captureMs = 0;
    double receiveMs = 0;
    double decodeMs = 0;
    double presentMs = 0;
    double latencies[512] = {};
    double networkLatencies[512] = {};
    int latencyCount = 0;
    int latencyCursor = 0;
    std::wstring baseTitle;
    // 窗口里的控制权：用户在画面内操作时接管，按 Ctrl+Alt 或交还后回到 Agent。
    // 状态由桥的 control 行确认，界面只是把用户的意图发过去。
    enum class ControlState { Agent, User };
    ControlState control = ControlState::Agent;
    bool controlPending = false;
    bool releaseWhenReady = false;
    // 顶部提示条：标题 + 主操作（操作完成 / 完成）+ 关闭；独立置顶窗占住客户区顶部条，视频画在它下方的子窗口里
    HWND banner = nullptr;
    HWND videoHwnd = nullptr;
    std::wstring bannerTitle = L"接管独立桌面";
    std::wstring actionLabel = L"操作完成";
    int bannerHover = 0;
    RECT bannerActionRect = {};
    RECT bannerCloseRect = {};
    bool bannerDone = false;
    // 被 Ctrl+Alt 脱控吞掉的修饰键（只存 VK_CONTROL / VK_MENU 类别，随物理键松开即时清除）
    std::set<UINT> swallowedKeys;
    // 当前处于 AltGr 和弦内（合成左 Ctrl + 右 Alt）：不把修饰键当脱控，也不往远端发 Ctrl 组合虚拟键
    bool altGrChord = false;
    long long frames = 0;
    std::wstring pendingText;
    std::set<UINT> forwardedKeys;
    UINT_PTR textTimer = 0;
    // 独立桌面焦点窗口的光标（桌面屏幕像素），从桥的 C 行来；候选窗按它摆在画面里的输入点旁
    int caretX = 0;
    int caretY = 0;
    int caretW = 0;
    int caretH = 0;
    bool caretKnown = false;
    bool caretPending = false;
    double caretRequestAt = 0;
    std::string inputBuffer;
    // 已经发给输入桥的观看端状态；重连或路径变化时与它比较后再发。
    std::string viewerStatusLine;
    DWORD clipboardSeq = 0;
    bool clipboardReady = false;
    double lastClipboardAt = 0;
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

    // 解码帧按 16 像素对齐，比桌面多出的填充行列不参与显示。
    UINT ViewWidth() const
    {
        return sourceWidth > 0 && (UINT)sourceWidth < width ? (UINT)sourceWidth : width;
    }

    UINT ViewHeight() const
    {
        return sourceHeight > 0 && (UINT)sourceHeight < height ? (UINT)sourceHeight : height;
    }

    // 窗口标题里的解码路径是状态行的一部分，用户和排查都能看到当前走的是哪条路。
    const wchar_t *DecodeLabel() const
    {
        switch (decoder.path())
        {
        case DecodePath::Hardware: return L"硬件解码";
        case DecodePath::Software: return L"软件解码";
        default: return L"解码不可用";
        }
    }

    // 视频区按工作区的九成缩放，客户区高度再加上提示条高度，窗口矩形再算上标题栏与边框并居中；
    // 缩放交给 DXGI_SCALING_STRETCH，不重建交换链。
    void FitWindow()
    {
        RECT work = {};
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
        const double maxWidth = (work.right - work.left) * 0.9;
        const double maxHeight = (work.bottom - work.top) * 0.9;
        const double viewWidth = (double)ViewWidth();
        const double viewHeight = (double)ViewHeight();
        double scale = 1.0;
        if (viewWidth > maxWidth) scale = maxWidth / viewWidth;
        if (viewHeight * scale > maxHeight) scale = maxHeight / viewHeight;
        RECT rect = { 0, 0, (LONG)(viewWidth * scale), (LONG)(viewHeight * scale) + BannerHeightPx() };
        AdjustWindowRectEx(&rect, (DWORD)GetWindowLongPtrW(hwnd, GWL_STYLE), FALSE,
                           (DWORD)GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
        const int windowWidth = rect.right - rect.left;
        const int windowHeight = rect.bottom - rect.top;
        SetWindowPos(hwnd, nullptr, work.left + ((work.right - work.left) - windowWidth) / 2,
                     work.top + ((work.bottom - work.top) - windowHeight) / 2, windowWidth, windowHeight,
                     SWP_NOZORDER | SWP_NOACTIVATE);
    }

    bool CreateDevice()
    {
        if (device) return true;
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
        UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        // 硬件解码和 VideoProcessor 需要 VIDEO_SUPPORT；创建失败时退回只有 BGRA 的设备，由解码器软解。
        if (useH264) flags |= D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels, 2,
                                       D3D11_SDK_VERSION, device.put(), &got, context.put());
        if (FAILED(hr) && (flags & D3D11_CREATE_DEVICE_VIDEO_SUPPORT))
        {
            Log("device video support failed hr=0x%08lX", (unsigned long)hr);
            flags &= ~D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
            hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels, 2,
                                   D3D11_SDK_VERSION, device.put(), &got, context.put());
        }
        if (FAILED(hr))
        {
            Log("device failed hr=0x%08lX", (unsigned long)hr);
            return false;
        }
        // MF 的 D3D 设备管理器会在解码线程上使用同一个 device 和 immediate context。
        winrt::com_ptr<ID3D10Multithread> multithread;
        if (SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(multithread.put()))))
            multithread->SetMultithreadProtected(TRUE);
        return true;
    }

    /** 让视觉矩阵把交换链后缓冲精确缩放到视频子窗口客户区；尺寸未变时不重复提交 */
    void SyncVideoVisualTransform()
    {
        if (!compositionSwapChain || !videoVisual || !dcompDevice || !swapChain || videoHwnd == nullptr) return;
        RECT client = {};
        if (!GetClientRect(videoHwnd, &client)) return;
        const int clientW = (int)client.right, clientH = (int)client.bottom;
        if (clientW <= 0 || clientH <= 0) return;
        DXGI_SWAP_CHAIN_DESC1 scDesc = {};
        if (FAILED(swapChain->GetDesc1(&scDesc)) || scDesc.Width == 0 || scDesc.Height == 0) return;
        const float sx = (float)clientW / (float)scDesc.Width;
        const float sy = (float)clientH / (float)scDesc.Height;
        if (sx == lastScaleX && sy == lastScaleY) return;
        D2D_MATRIX_3X2_F matrix = { sx, 0.0f, 0.0f, sy, 0.0f, 0.0f };
        if (SUCCEEDED(videoVisual->SetTransform(matrix)))
        {
            lastScaleX = sx;
            lastScaleY = sy;
            dcompDevice->Commit();
        }
    }

    bool CreateSwapChain()
    {
        DXGI_SWAP_CHAIN_DESC1 desc = {};
        desc.Width = ViewWidth();
        desc.Height = ViewHeight();
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.Scaling = DXGI_SCALING_STRETCH;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
        compositionSwapChain = false;
        lastScaleX = lastScaleY = 0.0f;

        winrt::com_ptr<IDXGISwapChain1> chain;
        bool bound = false;
        if (videoHwnd != nullptr)
        {
            // 首选 DirectComposition：子窗口可直接绑定 visual，DWM 不会因 GDI 重绘切回黑色重定向面
            if (!dcompDevice)
            {
                winrt::com_ptr<IDXGIDevice> dxgiDevice;
                if (SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(dxgiDevice.put()))))
                    DCompositionCreateDevice(dxgiDevice.get(), IID_PPV_ARGS(dcompDevice.put()));
            }
            if (dcompDevice &&
                SUCCEEDED(factory->CreateSwapChainForComposition(device.get(), &desc, nullptr, chain.put())) &&
                SUCCEEDED(dcompDevice->CreateTargetForHwnd(videoHwnd, TRUE, dcompTarget.put())) &&
                SUCCEEDED(dcompDevice->CreateVisual(videoVisual.put())))
            {
                videoVisual->SetContent(chain.get());
                dcompTarget->SetRoot(videoVisual.get());
                if (SUCCEEDED(dcompDevice->Commit()))
                {
                    compositionSwapChain = true;
                    bound = true;
                }
            }
            if (!bound)
            {
                Log("composition swap chain fallback hr unavailable");
                CloseSwapChain();
                chain = nullptr;
            }
        }
        if (!bound)
        {
            desc.Flags |= (tearing ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0);
            const HWND target = videoHwnd != nullptr ? videoHwnd : hwnd;
            HRESULT hr = factory->CreateSwapChainForHwnd(device.get(), target, &desc, nullptr, nullptr, chain.put());
            if (FAILED(hr))
            {
                Log("swap chain failed hr=0x%08lX", (unsigned long)hr);
                return false;
            }
        }
        if (FAILED(chain->QueryInterface(IID_PPV_ARGS(swapChain2.put())))) return false;
        swapChain2->SetMaximumFrameLatency(1);
        waitable = swapChain2->GetFrameLatencyWaitableObject();
        swapChain = chain;
        if (compositionSwapChain) SyncVideoVisualTransform();
        D3D11_TEXTURE2D_DESC frameDesc = {};
        frameDesc.Width = width;
        frameDesc.Height = height;
        frameDesc.MipLevels = 1;
        frameDesc.ArraySize = 1;
        frameDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        frameDesc.SampleDesc.Count = 1;
        frameDesc.Usage = D3D11_USAGE_DEFAULT;
        if (FAILED(device->CreateTexture2D(&frameDesc, nullptr, frameTexture.put())))
        {
            Log("frame texture failed");
            return false;
        }
        return true;
    }

    void CloseConnection()
    {
        if (conn != INVALID_SOCKET)
        {
            closesocket(conn);
            conn = INVALID_SOCKET;
        }
        // 旧连接可能停在一帧中间：残字节带进下一次连接会被当成新流的帧头，之后再也对齐不了。
        recvBuffer.clear();
    }

    void CloseSwapChain()
    {
        backBuffer = nullptr;
        frameTexture = nullptr;
        gpuFrame = nullptr;
        // 先断开 DirectComposition 对交换链的引用再释放交换链，避免延迟销毁与旧视觉引用冲突
        if (videoVisual != nullptr) videoVisual->SetContent(nullptr);
        if (dcompTarget != nullptr) dcompTarget->SetRoot(nullptr);
        if (dcompDevice != nullptr) dcompDevice->Commit();
        videoVisual = nullptr;
        dcompTarget = nullptr;
        compositionSwapChain = false;
        lastScaleX = lastScaleY = 0.0f;
        swapChain = nullptr;
        swapChain2 = nullptr;
        if (waitable != nullptr) CloseHandle(waitable);
        waitable = nullptr;
        if (context != nullptr) context->Flush();
    }

    void CloseGraphics()
    {
        CloseSwapChain();
        // DComp 设备绑定具体 D3D 设备：设备一起重建时必须随之重建
        dcompDevice = nullptr;
        device = nullptr;
        context = nullptr;
        width = height = 0;
    }

    void ConnectInput()
    {
        if (bridgePort <= 0 || input != INVALID_SOCKET) return;
        if (NowMs() - lastInputConnectAt < 500.0) return;
        lastInputConnectAt = NowMs();
        SOCKET candidate = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (candidate == INVALID_SOCKET) return;
        sockaddr_in addr = {};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons((u_short)bridgePort);
        if (connect(candidate, (sockaddr *)&addr, sizeof(addr)) != 0)
        {
            closesocket(candidate);
            return;
        }
        int one = 1;
        setsockopt(candidate, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
        // 桥的第一行是票据，握手失败就断开，下次重试。
        std::string line = token + "\n";
        if (send(candidate, line.c_str(), (int)line.size(), 0) != (int)line.size())
        {
            closesocket(candidate);
            return;
        }
        viewerStatusLine.clear();
        input = candidate;
        // 新连接从当前剪贴板重新记基线，断开期间的改动不回放。
        clipboardReady = false;
        // 旧连接上的光标位置可能已经过期，重新等一次 C 行
        caretPending = false;
        caretKnown = false;
        inputBuffer.clear();
        Log("bridge connected 127.0.0.1:%d", bridgePort);
        UpdateViewerStatus();
    }

    /** 桥按行读文本命令，一行一条；发送失败就断开，下一帧重连。 */
    void SendRaw(const std::string &line)
    {
        ConnectInput();
        if (input == INVALID_SOCKET) return;
        if (send(input, line.c_str(), (int)line.size(), 0) != (int)line.size())
        {
            closesocket(input);
            input = INVALID_SOCKET;
            viewerStatusLine.clear();
            OnBridgeLost();
        }
    }

    void SendLine(const char *format, ...)
    {
        char line[64] = {};
        va_list args;
        va_start(args, format);
        const int size = vsnprintf(line, sizeof(line), format, args);
        va_end(args);
        if (size <= 0 || size >= (int)sizeof(line)) return;
        SendRaw(std::string(line, (size_t)size) + "\n");
    }

    void SendControlLine(const char *line)
    {
        SendRaw(std::string(line) + "\n");
    }

    /** 桥断了：控制权切换先回到可点状态，重连后桥会补一条 control 行校准 */
    void OnBridgeLost()
    {
        releaseWhenReady = false;
        if (!controlPending) return;
        controlPending = false;
        UpdateBanner();
    }

    int BannerHeightPx() const
    {
        if (hwnd == nullptr) return 44;
        const int dpi = (int)GetDpiForWindow(hwnd);
        return MulDiv(44, dpi > 0 ? dpi : 96, 96);
    }

    /** 视频子窗口铺在提示条下方剩下的客户区，提示条与画面互不重叠；几何没变时不重发 SetWindowPos */
    void LayoutVideo()
    {
        if (videoHwnd == nullptr || hwnd == nullptr) return;
        RECT client = {};
        if (!GetClientRect(hwnd, &client)) return;
        const int width = std::max(0, (int)client.right);
        const int top = std::min(BannerHeightPx(), (int)client.bottom);
        const int height = std::max(0, (int)client.bottom - top);
        RECT child = {};
        GetWindowRect(videoHwnd, &child);
        POINT origin = { 0, 0 };
        ClientToScreen(hwnd, &origin);
        if (child.left - origin.x != 0 || child.top - origin.y != top ||
            (int)(child.right - child.left) != width || (int)(child.bottom - child.top) != height)
        {
            SetWindowPos(videoHwnd, nullptr, 0, top, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
        }
        SyncVideoVisualTransform();
    }

    /** 物理上某个修饰键已全部松开时，立刻撤掉它对应的脱控吞键记录，绝不残留到下一次按键 */
    void PruneSwallowedModifiers()
    {
        if ((GetAsyncKeyState(VK_LCONTROL) & 0x8000) == 0 && (GetAsyncKeyState(VK_RCONTROL) & 0x8000) == 0)
            swallowedKeys.erase(VK_CONTROL);
        if ((GetAsyncKeyState(VK_LMENU) & 0x8000) == 0 && (GetAsyncKeyState(VK_RMENU) & 0x8000) == 0)
            swallowedKeys.erase(VK_MENU);
    }

    /**
     * 顶部提示条：与网页端一致的标题、主操作与关闭按钮。
     * 视频由交换链直接画在客户区，提示条必须是独立置顶窗，子窗口会被盖住。
     */
    void CreateBanner(HWND owner)
    {
        WNDCLASSEXW cls = {};
        cls.cbSize = sizeof(cls);
        cls.lpfnWndProc = BannerProc;
        cls.hInstance = GetModuleHandleW(nullptr);
        cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        cls.hbrBackground = nullptr;
        cls.lpszClassName = L"PCWorkViewerBanner";
        RegisterClassExW(&cls);
        banner = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                                 cls.lpszClassName, L"", WS_POPUP, 0, 0, 10, 10,
                                 owner, nullptr, cls.hInstance, nullptr);
        if (banner == nullptr)
        {
            Log("banner failed err=%lu", GetLastError());
            return;
        }
        UpdateBanner();
    }

    /** 提示条贴在客户区顶部；窗口最小化或隐藏时一起收起 */
    void LayoutBanner()
    {
        if (banner == nullptr || hwnd == nullptr) return;
        RECT client = {};
        if (!GetClientRect(hwnd, &client)) return;
        const int height = BannerHeightPx();
        POINT at = { 0, 0 };
        ClientToScreen(hwnd, &at);
        SetWindowPos(banner, HWND_TOP, at.x, at.y, client.right, height, SWP_NOACTIVATE);
    }

    void UpdateBanner()
    {
        if (banner == nullptr) return;
        const bool show = hwnd != nullptr && IsWindowVisible(hwnd) && !IsIconic(hwnd);
        ShowWindow(banner, show ? SW_SHOWNOACTIVATE : SW_HIDE);
        LayoutBanner();
        LayoutVideo();
        InvalidateRect(banner, nullptr, FALSE);
    }

    /** 用户第一次在画面内操作：先按用户操作处理，桥回 denied 再退回 Agent */
    void EnsureUserControl()
    {
        if (control == ControlState::User || controlPending) return;
        control = ControlState::User;
        controlPending = true;
        SendControlLine("begin");
        UpdateBanner();
    }

    /** Ctrl+Alt 脱控：交还控制权给 Agent，请求本身继续等用户完成或跳过 */
    void ReleaseControl()
    {
        if (control != ControlState::User) return;
        if (controlPending)
        {
            releaseWhenReady = true;
            return;
        }
        controlPending = true;
        SendControlLine("release");
        pendingMoveX = -1;
        pendingMoveY = -1;
        UpdateBanner();
    }

    /** 提示条主操作：操作完成 / 完成 */
    void RequestDone()
    {
        if (bannerDone) return;
        bannerDone = true;
        SendControlLine("done");
        InvalidateRect(banner, nullptr, FALSE);
    }

    /** 提示条关闭：跳过本次请求并关窗 */
    void RequestSkipAndClose()
    {
        if (bannerDone) return;
        bannerDone = true;
        SendControlLine("skip");
        PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }

    void SetControl(ControlState next)
    {
        control = next;
        controlPending = false;
        if (next == ControlState::Agent) releaseWhenReady = false;
        else if (releaseWhenReady)
        {
            releaseWhenReady = false;
            controlPending = true;
            SendControlLine("release");
        }
        // 控制权回到 Agent 后丢弃等待投递的位置，避免交还后桌面光标再跳一次。
        if (next == ControlState::Agent)
        {
            pendingMoveX = -1;
            pendingMoveY = -1;
        }
        UpdateBanner();
    }

    /** 提示条自绘：浅蓝底、信息图标、标题、主操作与关闭按钮 */
    void PaintBanner(HWND target, HDC hdc)
    {
        RECT client = {};
        if (!GetClientRect(target, &client)) return;
        const int width = client.right - client.left;
        const int height = client.bottom - client.top;
        if (width <= 0 || height <= 0) return;
        const int dpi = (int)GetDpiForWindow(target);
        HDC mem = CreateCompatibleDC(hdc);
        HBITMAP bitmap = CreateCompatibleBitmap(hdc, width, height);
        HGDIOBJ oldBitmap = SelectObject(mem, bitmap);
        const COLORREF background = RGB(232, 241, 255);
        const COLORREF accent = RGB(31, 79, 209);
        const COLORREF hover = RGB(212, 227, 255);
        RECT full = { 0, 0, width, height };
        HBRUSH back = CreateSolidBrush(background);
        FillRect(mem, &full, back);
        DeleteObject(back);
        SetBkMode(mem, TRANSPARENT);
        SetTextColor(mem, accent);
        HFONT font = UiFont(target);
        HGDIOBJ oldFont = SelectObject(mem, font);
        const int pad = MulDiv(14, dpi, 96);
        const int icon = MulDiv(16, dpi, 96);
        const int gap = MulDiv(8, dpi, 96);
        const int closeWidth = MulDiv(28, dpi, 96);
        const int actionPad = MulDiv(10, dpi, 96);
        const int actionHeight = MulDiv(28, dpi, 96);
        SIZE actionSize = {};
        GetTextExtentPoint32W(mem, actionLabel.c_str(), (int)actionLabel.size(), &actionSize);
        const int actionWidth = std::max(MulDiv(48, dpi, 96), static_cast<int>(actionSize.cx) + actionPad * 2);
        const int right = width - pad;
        const int closeLeft = right - closeWidth;
        const int actionLeft = closeLeft - gap - actionWidth;
        const int actionTop = (height - actionHeight) / 2;
        bannerActionRect = { actionLeft, actionTop, closeLeft - gap, actionTop + actionHeight };
        bannerCloseRect = { closeLeft, actionTop, right, actionTop + actionHeight };
        // 信息图标
        HPEN iconPen = CreatePen(PS_SOLID, std::max(1, MulDiv(1, dpi, 96)), accent);
        HGDIOBJ oldPen = SelectObject(mem, iconPen);
        HGDIOBJ oldBrush = SelectObject(mem, GetStockObject(NULL_BRUSH));
        const int iconTop = (height - icon) / 2;
        Ellipse(mem, pad, iconTop, pad + icon, iconTop + icon);
        SelectObject(mem, oldPen);
        DeleteObject(iconPen);
        HFONT smallFont = UiFont(target);
        HGDIOBJ oldSmall = SelectObject(mem, smallFont);
        const wchar_t *info = L"i";
        RECT infoRect = { pad, iconTop, pad + icon, iconTop + icon };
        DrawTextW(mem, info, -1, &infoRect, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SelectObject(mem, oldSmall);
        // 标题
        RECT titleRect = { pad + icon + gap, 0, actionLeft - gap, height };
        DrawTextW(mem, bannerTitle.c_str(), (int)bannerTitle.size(), &titleRect,
                  DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
        // 主操作
        if (bannerHover == 1 && !bannerDone)
        {
            HBRUSH hoverBrush = CreateSolidBrush(hover);
            HPEN hoverPen = CreatePen(PS_SOLID, 1, hover);
            HGDIOBJ prevPen = SelectObject(mem, hoverPen);
            HGDIOBJ prevBrush = SelectObject(mem, hoverBrush);
            RoundRect(mem, bannerActionRect.left, bannerActionRect.top, bannerActionRect.right, bannerActionRect.bottom,
                      MulDiv(6, dpi, 96), MulDiv(6, dpi, 96));
            SelectObject(mem, prevBrush);
            SelectObject(mem, prevPen);
            DeleteObject(hoverBrush);
            DeleteObject(hoverPen);
        }
        SetTextColor(mem, bannerDone ? RGB(140, 160, 205) : accent);
        RECT actionRect = bannerActionRect;
        DrawTextW(mem, actionLabel.c_str(), (int)actionLabel.size(), &actionRect,
                  DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
        // 关闭 X
        if (bannerHover == 2 && !bannerDone)
        {
            HBRUSH hoverBrush = CreateSolidBrush(hover);
            HPEN hoverPen = CreatePen(PS_SOLID, 1, hover);
            HGDIOBJ prevPen = SelectObject(mem, hoverPen);
            HGDIOBJ prevBrush = SelectObject(mem, hoverBrush);
            RoundRect(mem, bannerCloseRect.left, bannerCloseRect.top, bannerCloseRect.right, bannerCloseRect.bottom,
                      MulDiv(6, dpi, 96), MulDiv(6, dpi, 96));
            SelectObject(mem, prevBrush);
            SelectObject(mem, prevPen);
            DeleteObject(hoverBrush);
            DeleteObject(hoverPen);
        }
        HPEN closePen = CreatePen(PS_SOLID, std::max(1, MulDiv(2, dpi, 96)), accent);
        HGDIOBJ prevClosePen = SelectObject(mem, closePen);
        const int cx = (bannerCloseRect.left + bannerCloseRect.right) / 2;
        const int cy = (bannerCloseRect.top + bannerCloseRect.bottom) / 2;
        const int cross = MulDiv(4, dpi, 96);
        MoveToEx(mem, cx - cross, cy - cross, nullptr);
        LineTo(mem, cx + cross, cy + cross);
        MoveToEx(mem, cx + cross, cy - cross, nullptr);
        LineTo(mem, cx - cross, cy + cross);
        SelectObject(mem, prevClosePen);
        DeleteObject(closePen);
        SelectObject(mem, oldBrush);
        SelectObject(mem, oldFont);
        BitBlt(hdc, 0, 0, width, height, mem, 0, 0, SRCCOPY);
        SelectObject(mem, oldBitmap);
        DeleteObject(bitmap);
        DeleteDC(mem);
    }

    /** 把实际解码路径回传给输入桥，宿主 viewerStatus 据此报 decode、backend 与回退原因。 */
    void UpdateViewerStatus()
    {
        if (!useH264 || input == INVALID_SOCKET) return;
        std::string line = "s path=";
        line += decoder.pathName();
        if (!decoder.backend().empty())
        {
            line += " backend=";
            line += decoder.backend();
        }
        if (!decoder.fallbackReason().empty())
        {
            line += " reason=";
            line += decoder.fallbackReason();
        }
        line += '\n';
        if (line == viewerStatusLine) return;
        if (send(input, line.c_str(), (int)line.size(), 0) != (int)line.size())
        {
            closesocket(input);
            input = INVALID_SOCKET;
            viewerStatusLine.clear();
            return;
        }
        viewerStatusLine = line;
    }

    /** 文本按 UTF-16 码元发一行，和桥的按行协议对应。 */
    void SendClipboard(const std::wstring &text)
    {
        std::string line = "c";
        char hex[8] = {};
        for (wchar_t ch : text)
        {
            snprintf(hex, sizeof(hex), " %04x", (unsigned)(unsigned short)ch);
            line += hex;
        }
        SendRaw(line + "\n");
    }

    enum class ClipboardRead { Ok, TooLarge, Busy };

    ClipboardRead ReadClipboard(std::wstring &text)
    {
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(nullptr))
            {
                Sleep(10);
                continue;
            }
            HANDLE handle = GetClipboardData(CF_UNICODETEXT);
            if (handle == nullptr)
            {
                text.clear();
                CloseClipboard();
                return ClipboardRead::Ok;
            }
            // 超长文本不读进内存，调用方会跳过这一次变化。
            if (GlobalSize(handle) > (kMaxClipboardUnits + 1) * sizeof(wchar_t))
            {
                CloseClipboard();
                return ClipboardRead::TooLarge;
            }
            const wchar_t *pointer = (const wchar_t *)GlobalLock(handle);
            if (pointer == nullptr)
            {
                CloseClipboard();
                return ClipboardRead::Busy;
            }
            text.assign(pointer);
            GlobalUnlock(handle);
            CloseClipboard();
            return ClipboardRead::Ok;
        }
        return ClipboardRead::Busy;
    }

    bool WriteClipboard(const std::wstring &text)
    {
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(nullptr))
            {
                Sleep(10);
                continue;
            }
            bool ok = EmptyClipboard() != FALSE;
            HGLOBAL memory = nullptr;
            if (ok && !text.empty())
            {
                const SIZE_T bytes = (text.size() + 1) * sizeof(wchar_t);
                memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
                if (memory == nullptr)
                {
                    ok = false;
                }
                else
                {
                    void *pointer = GlobalLock(memory);
                    if (pointer == nullptr)
                    {
                        ok = false;
                    }
                    else
                    {
                        memcpy(pointer, text.c_str(), bytes);
                        GlobalUnlock(memory);
                        ok = SetClipboardData(CF_UNICODETEXT, memory) != nullptr;
                    }
                    // 成功后所有权归系统，不能再释放。
                    if (!ok) GlobalFree(memory);
                }
            }
            CloseClipboard();
            return ok;
        }
        return false;
    }

    /** 应用桥推来的文本；自己刚写进去的序号记为基线，下一轮不再发回去。 */
    void ApplyRemoteClipboard(const std::wstring &text)
    {
        if (text.size() > kMaxClipboardUnits) return;
        if (!WriteClipboard(text)) return;
        clipboardSeq = GetClipboardSequenceNumber();
        clipboardReady = true;
    }

    /**
     * 本机输入法的组合窗与候选窗摆到独立桌面光标旁；坐标按画面缩放换回客户区。
     * 这两个 Set 调用会同步回送 WM_IME_NOTIFY，窗口过程不能在这个通知里再调本函数。
     */
    void ApplyImePosition(HWND target = nullptr)
    {
        const HWND viewHwnd = videoHwnd != nullptr ? videoHwnd : hwnd;
        if (!caretKnown || hwnd == nullptr || viewHwnd == nullptr) return;
        if (target == nullptr) target = hwnd;
        RECT video = {};
        if (!GetClientRect(viewHwnd, &video)) return;
        const int desktopWidth = sourceWidth > 0 ? sourceWidth : (int)width;
        const int desktopHeight = sourceHeight > 0 ? sourceHeight : (int)height;
        if (video.right <= 0 || video.bottom <= 0 || desktopWidth <= 0 || desktopHeight <= 0) return;
        // 组合窗坐标相对所属窗口客户区：把视频区原点映射进 target 客户区
        POINT origin = { 0, 0 };
        MapWindowPoints(viewHwnd, target, &origin, 1);
        const int widthPx = (int)video.right;
        const int heightPx = (int)video.bottom;
        int x = origin.x + (int)((long long)caretX * widthPx / desktopWidth);
        int y = origin.y + (int)((long long)caretY * heightPx / desktopHeight);
        int lineHeight = (int)((long long)(caretH > 0 ? caretH : 1) * heightPx / desktopHeight);
        if (x < origin.x) x = origin.x;
        if (x >= origin.x + widthPx) x = origin.x + widthPx - 1;
        if (y < origin.y) y = origin.y;
        if (y >= origin.y + heightPx) y = origin.y + heightPx - 1;
        HIMC context = ImmGetContext(target);
        if (context == nullptr) return;
        COMPOSITIONFORM composition = {};
        composition.dwStyle = CFS_POINT;
        composition.ptCurrentPos.x = x;
        composition.ptCurrentPos.y = y;
        ImmSetCompositionWindow(context, &composition);
        CANDIDATEFORM candidate = {};
        candidate.dwIndex = 0;
        candidate.dwStyle = CFS_CANDIDATEPOS;
        // 候选窗画在光标下面一行，别盖住正在输入的位置
        candidate.ptCurrentPos.x = x;
        candidate.ptCurrentPos.y = y + lineHeight;
        ImmSetCandidateWindow(context, &candidate);
        ImmReleaseContext(target, context);
    }

    /** 问桥要一次独立桌面光标；窗口没焦点、上一问还没回或间隔太短就不发。 */
    void PollCaret()
    {
        if (hwnd == nullptr || (GetFocus() != hwnd && GetFocus() != videoHwnd)) return;
        if (input == INVALID_SOCKET)
        {
            caretPending = false;
            ConnectInput();
            return;
        }
        if (caretPending) return;
        const double now = NowMs();
        if (caretRequestAt > 0 && now - caretRequestAt < 200.0) return;
        caretRequestAt = now;
        caretPending = true;
        SendRaw("y\n");
    }

    /** 桥回来的行：c 剪贴板、C 光标、p 原帧端口、g 桌面尺寸、S 安全桌面状态、F 安全桌面帧。 */
    void HandleBridgeLine(const std::string &line)
    {
        if (line.empty()) return;
        if (line[0] == 'S' && (line.size() == 1 || line[1] == ' '))
        {
            int active = 0, width = 0, height = 0;
            if (sscanf(line.c_str(), "S %d %d %d", &active, &width, &height) >= 1)
                SetSecureState(active == 1, width, height);
            return;
        }
        if (line[0] == 'F' && line.size() > 2 && line[1] == ' ')
        {
            SetSecureFrame(line.c_str() + 2, line.size() - 2);
            return;
        }
        if (line[0] == 'C' && (line.size() == 1 || line[1] == ' '))
        {
            caretPending = false;
            if (line == "C none")
            {
                caretKnown = false;
                return;
            }
            int x = 0, y = 0, w = 0, h = 0;
            if (sscanf(line.c_str(), "C %d %d %d %d", &x, &y, &w, &h) == 4)
            {
                caretX = x;
                caretY = y;
                caretW = w > 0 ? w : 0;
                caretH = h;
                caretKnown = true;
                ApplyImePosition();
            }
            return;
        }
        if (line[0] == 'p' && (line.size() == 1 || line[1] == ' '))
        {
            const int next = atoi(line.c_str() + 1);
            if (next > 0 && next <= 65535 && next != port)
            {
                Log("stream port %d -> %d", port, next);
                port = next;
                CloseConnection();
                lastConnectAt = 0;
            }
            return;
        }
        if (line[0] == 'g' && (line.size() == 1 || line[1] == ' '))
        {
            int width = 0, height = 0;
            if (sscanf(line.c_str(), "g %d %d", &width, &height) == 2
                && width > 0 && height > 0 && width <= 8192 && height <= 8192)
            {
                sourceWidth = width;
                sourceHeight = height;
                ApplyImePosition();
            }
            return;
        }
        // 控制权回执：桥在 begin/release 之后回 begun/released，拒绝时回 control <holder> denied
        if (line == "released" || line == "begun")
        {
            SetControl(line == "released" ? ControlState::Agent : ControlState::User);
            return;
        }
        if (line.rfind("control ", 0) == 0)
        {
            if (line == "control user") SetControl(ControlState::User);
            else if (line == "control agent") SetControl(ControlState::Agent);
            else { controlPending = false; UpdateBanner(); }
            return;
        }
        if (line[0] == 'u' && (line.size() == 1 || line[1] == ' '))
        {
            // 桥更新提示条：`u <标题hex|-> <主操作hex|->`，'-' 表示该侧保持原值；重发即表示新请求开始，恢复按钮可用
            size_t at = 1;
            while (at < line.size() && line[at] == ' ') at++;
            const size_t sep = line.find(' ', at);
            const std::string titleToken = line.substr(at, sep == std::string::npos ? std::string::npos : sep - at);
            std::string actionToken;
            if (sep != std::string::npos)
            {
                const size_t atAction = line.find_first_not_of(' ', sep);
                if (atAction != std::string::npos) actionToken = line.substr(atAction);
            }
            auto parseHex = [](const std::string &token, size_t maxChars, std::wstring &out) -> bool {
                if (token.empty() || token == "-") return false;
                if (token.size() > maxChars || token.size() % 4 != 0) return false;
                std::wstring value;
                for (size_t pos = 0; pos < token.size(); pos += 4)
                {
                    unsigned unit = 0;
                    for (int k = 0; k < 4; k++)
                    {
                        const int nib = HexNibble(token[pos + k]);
                        if (nib < 0) return false;
                        unit = (unit << 4) | (unsigned)nib;
                    }
                    value.push_back((wchar_t)unit);
                }
                out.swap(value);
                return true;
            };
            std::wstring nextTitle, nextAction;
            if (parseHex(titleToken, MAX_BANNER_HEX_CHARS, nextTitle)) bannerTitle.swap(nextTitle);
            if (parseHex(actionToken, MAX_ACTION_HEX_CHARS, nextAction)) actionLabel.swap(nextAction);
            bannerDone = false;
            bannerHover = 0;
            UpdateBanner();
            return;
        }
        if (line[0] != 'c' || (line.size() > 1 && line[1] != ' ')) return;
        std::wstring text;
        size_t i = 1;
        while (i < line.size())
        {
            while (i < line.size() && line[i] == ' ') i++;
            if (i >= line.size()) break;
            unsigned value = 0;
            int digits = 0;
            while (i < line.size() && line[i] != ' ' && digits < 4)
            {
                const int nibble = HexNibble(line[i]);
                if (nibble < 0) return;
                value = (value << 4) | (unsigned)nibble;
                i++;
                digits++;
            }
            if (digits == 0) return;
            text.push_back((wchar_t)value);
            if (text.size() > kMaxClipboardUnits) return;
        }
        ApplyRemoteClipboard(text);
    }

    /** 非阻塞取桥消息；桥只在独立桌面剪贴板变化时推一行。 */
    void PollInput()
    {
        if (input == INVALID_SOCKET) return;
        char chunk[65536];
        for (;;)
        {
            u_long available = 0;
            if (ioctlsocket(input, FIONREAD, &available) != 0 || available == 0) break;
            const int want = (int)(available < sizeof(chunk) ? available : sizeof(chunk));
            const int received = recv(input, chunk, want, 0);
            if (received <= 0)
            {
                closesocket(input);
                input = INVALID_SOCKET;
                inputBuffer.clear();
                viewerStatusLine.clear();
                OnBridgeLost();
                return;
            }
            inputBuffer.append(chunk, (size_t)received);
            if (inputBuffer.size() > kMaxBridgeBuffer)
            {
                closesocket(input);
                input = INVALID_SOCKET;
                inputBuffer.clear();
                viewerStatusLine.clear();
                OnBridgeLost();
                return;
            }
        }
        for (;;)
        {
            const size_t at = inputBuffer.find('\n');
            if (at == std::string::npos) break;
            const std::string line = inputBuffer.substr(0, at);
            inputBuffer.erase(0, at + 1);
            HandleBridgeLine(line);
        }
    }

    /** 宿主剪贴板变化时发给桥；只同步文本，图片等格式直接跳过。 */
    void PollClipboard()
    {
        const double now = NowMs();
        if (lastClipboardAt > 0 && now - lastClipboardAt < kClipboardPollMs) return;
        lastClipboardAt = now;
        const DWORD seq = GetClipboardSequenceNumber();
        if (!clipboardReady)
        {
            clipboardSeq = seq;
            clipboardReady = true;
            return;
        }
        if (seq == clipboardSeq) return;
        if (input == INVALID_SOCKET) ConnectInput();
        if (input == INVALID_SOCKET) return;
        // 非文本内容也要消费掉这次序号变化，避免每轮重复检查。
        if (!IsClipboardFormatAvailable(CF_UNICODETEXT))
        {
            clipboardSeq = seq;
            return;
        }
        std::wstring text;
        const ClipboardRead read = ReadClipboard(text);
        if (read == ClipboardRead::Busy) return;
        clipboardSeq = seq;
        if (read == ClipboardRead::TooLarge || text.size() > kMaxClipboardUnits) return;
        SendClipboard(text);
    }

    /** 输入法送来的字符按 UTF-16 码元攒起来，一次发一行；代理对因此不会被拆开。 */
    void AppendChar(wchar_t ch)
    {
        pendingText.push_back(ch);
        if (pendingText.size() >= 512)
        {
            FlushText();
            return;
        }
        if (textTimer == 0) textTimer = SetTimer(hwnd, kTextTimerId, 30, nullptr);
    }

    void FlushText()
    {
        if (pendingText.empty()) return;
        std::string line = "t";
        char hex[8] = {};
        for (wchar_t ch : pendingText)
        {
            snprintf(hex, sizeof(hex), " %04x", (unsigned)(unsigned short)ch);
            line += hex;
        }
        pendingText.clear();
        if (textTimer != 0)
        {
            KillTimer(hwnd, kTextTimerId);
            textTimer = 0;
        }
        SendRaw(line + "\n");
    }

    // 画面在视频子窗口里等比铺满整个子窗口客户区，坐标按视频区比例换算回桌面像素（不含顶部提示条）。
    // 换算用桌面尺寸而不是帧尺寸：帧按宏块对齐，可能比桌面多出几行。
    void SendMove(int x, int y)
    {
        FlushText();
        RECT client = {};
        GetClientRect(videoHwnd != nullptr ? videoHwnd : hwnd, &client);
        const int desktopWidth = sourceWidth > 0 ? sourceWidth : (int)width;
        const int desktopHeight = sourceHeight > 0 ? sourceHeight : (int)height;
        if (client.right <= 0 || client.bottom <= 0 || desktopWidth <= 0 || desktopHeight <= 0) return;
        const int dx = (int)((long long)x * desktopWidth / client.right);
        const int dy = (int)((long long)y * desktopHeight / client.bottom);
        SendLine("m %d %d", dx, dy);
    }

    void SendButton(bool down, int button)
    {
        FlushText();
        SendLine("%s %d", down ? "d" : "u", button);
    }

    void SendWheel(int delta)
    {
        FlushText();
        SendLine("w %d", delta);
    }

    void SendKey(bool down, UINT vk)
    {
        FlushText();
        SendLine("%s %u", down ? "k" : "K", vk);
    }

    /** 桥的 S 行：安全桌面出现或消失。消失后重连原帧通道，拿回最近的关键帧组。 */
    void SetSecureState(bool active, int width, int height)
    {
        if (active)
        {
            secureActive = true;
            secureWidth = width;
            secureHeight = height;
            secureFrameLogged = false;
            secureDecodeFailed = false;
            Log("secure desktop active %dx%d", width, height);
            return;
        }
        if (!secureActive) return;
        secureActive = false;
        secureFrame.clear();
        secureImageReady = false;
        secureDirty = false;
        gpuFrame = nullptr;
        Log("secure desktop closed");
        // 桌面静止时流不会再出帧：断开重连让原帧通道补发最近的关键帧组
        CloseConnection();
        lastConnectAt = 0;
    }

    /** 桥的 F 行：base64 JPEG 解成与流帧同尺寸的 BGRA，等主循环呈现。 */
    void SetSecureFrame(const char *base64, size_t length)
    {
        if (!secureActive) return;
        std::vector<BYTE> jpeg;
        if (!DecodeBase64(base64, length, jpeg)) return;
        if (width == 0 || height == 0)
        {
            if (secureWidth <= 0 || secureHeight <= 0) return;
            if (!EnsureSize((UINT)secureWidth, (UINT)secureHeight)) return;
        }
        std::vector<BYTE> decoded;
        if (!DecodeJpegToBgra(jpeg, width, height, decoded))
        {
            if (!secureDecodeFailed)
            {
                secureDecodeFailed = true;
                Log("secure frame decode failed bytes=%zu", jpeg.size());
            }
            return;
        }
        if (!secureFrameLogged)
        {
            secureFrameLogged = true;
            Log("secure frame %ux%u", width, height);
        }
        secureFrame.swap(decoded);
        secureImageReady = true;
        secureDirty = true;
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
        // 桌面静止时流不发帧，接收超时定在毫秒级：主循环靠它定期醒来投递输入。
        DWORD receiveTimeout = 8;
        setsockopt(candidate, SOL_SOCKET, SO_RCVTIMEO, (const char *)&receiveTimeout, sizeof(receiveTimeout));
        // 新连接对应一次新的出流序列：重建解码器，分辨率变化或硬件失败都在这里重新判定。
        if (useH264 && everConnected) decoder.Restart();
        UpdateViewerStatus();
        everConnected = true;
        conn = candidate;
        // 流只在关键帧带参数集，连上就要求一次，否则要等到下一个关键帧才能解码。
        char request = 1;
        send(conn, &request, 1, 0);
        Log("connected 127.0.0.1:%d", port);
        return true;
    }

    bool EnsureSize(UINT frameWidth, UINT frameHeight)
    {
        if (frameWidth == 0 || frameHeight == 0 || frameWidth > 8192 || frameHeight > 8192) return false;
        if (frameWidth == width && frameHeight == height && swapChain != nullptr) return true;
        // 只重建交换链，不释放 device：硬解的纹理和 VideoProcessor 都在同一块 device 上。
        CloseSwapChain();
        width = frameWidth;
        height = frameHeight;
        frame.resize((size_t)width * height * 4);
        if (!CreateDevice() || !CreateSwapChain()) return false;
        FitWindow();
        Log("frame size %ux%u tearing=%d", width, height, tearing ? 1 : 0);
        return true;
    }

    // 返回 1 表示解出了新帧，0 表示这次没有新数据，-1 表示连接已失效。
    int PumpFrame()
    {
        const size_t headerSize = useH264 ? 13 : 16;
        for (;;)
        {
            if (recvBuffer.size() >= headerSize)
            {
                const BYTE *header = recvBuffer.data();
                DWORD size = 0;
                unsigned long long captured = 0;
                UINT frameWidth = 0, frameHeight = 0;
                if (useH264)
                {
                    size = ((DWORD)header[1] << 24) | ((DWORD)header[2] << 16) | ((DWORD)header[3] << 8) | header[4];
                    if (size == 0 || size > (32u << 20)) return -1;
                    for (int i = 0; i < 8; i++) captured = (captured << 8) | header[5 + i];
                }
                else
                {
                    frameWidth = ((UINT)header[0] << 24) | ((UINT)header[1] << 16) | ((UINT)header[2] << 8) | header[3];
                    frameHeight = ((UINT)header[4] << 24) | ((UINT)header[5] << 16) | ((UINT)header[6] << 8) | header[7];
                    for (int i = 0; i < 8; i++) captured = (captured << 8) | header[8 + i];
                    if (frameWidth == 0 || frameHeight == 0 || frameWidth > 8192 || frameHeight > 8192) return -1;
                    size = frameWidth * frameHeight * 4;
                }
                if (recvBuffer.size() >= headerSize + size)
                {
                    captureMs = (double)captured;
                    if (useH264)
                    {
                        payload.assign(recvBuffer.begin() + headerSize, recvBuffer.begin() + headerSize + size);
                        recvBuffer.erase(recvBuffer.begin(), recvBuffer.begin() + headerSize + size);
                        receiveMs = EpochMsNow();
                        // 解码器可能暂不吐帧（等关键帧或缓冲），这不影响连接。
                        const double decodeStart = EpochMsNow();
                        const DecodeFrame decoded = decoder.Decode(payload.data(), size, &frame);
                        decodeMs = EpochMsNow() - decodeStart;
                        UpdateViewerStatus();
                        // 硬解失败切软解后要马上补一个关键帧，否则画面会停到下一个自然 GOP。
                        if (decoder.ConsumeKeyframeRequest() && conn != INVALID_SOCKET)
                        {
                            const char request = 1;
                            send(conn, &request, 1, 0);
                            Log("keyframe requested after decode fallback");
                        }
                        if (!decoded.produced) return 0;
                        if (!EnsureSize((UINT)decoded.width, (UINT)decoded.height))
                        {
                            Log("ensure size failed %dx%d", decoded.width, decoded.height);
                            return -1;
                        }
                        gpuFrame = decoded.gpu ? decoded.texture : nullptr;
                        if (frames == 0)
                            Log("first frame path=%s gpu=%d size=%dx%d", decoder.pathName(), decoded.gpu ? 1 : 0,
                                decoded.width, decoded.height);
                        return 1;
                    }
                    if (!EnsureSize(frameWidth, frameHeight)) return -1;
                    frame.assign(recvBuffer.begin() + headerSize, recvBuffer.begin() + headerSize + size);
                    recvBuffer.erase(recvBuffer.begin(), recvBuffer.begin() + headerSize + size);
                    receiveMs = EpochMsNow();
                    return 1;
                }
            }
            BYTE chunk[256 * 1024];
            const int received = recv(conn, (char *)chunk, sizeof(chunk), 0);
            if (received > 0)
            {
                recvBuffer.insert(recvBuffer.end(), chunk, chunk + received);
                continue;
            }
            if (received == 0) return -1;
            const int error = WSAGetLastError();
            if (error == WSAETIMEDOUT || error == WSAEWOULDBLOCK) return 0;
            Log("recv failed err=%d", error);
            return -1;
        }
    }

    void Present()
    {
        const double presentStart = EpochMsNow();
        if (waitable != nullptr) WaitForSingleObject(waitable, 0);
        // FLIP 模型每次 Present 都换缓冲，必须重新取 buffer 0。
        backBuffer = nullptr;
        if (FAILED(swapChain->GetBuffer(0, IID_PPV_ARGS(backBuffer.put())))) return;
        const UINT viewWidth = ViewWidth();
        const UINT viewHeight = ViewHeight();
        if (gpuFrame != nullptr)
        {
            // 硬解纹理已经在 GPU 上转成 BGRA，只搬可见区域，不回读 CPU。
            D3D11_BOX box = {};
            box.right = viewWidth;
            box.bottom = viewHeight;
            box.back = 1;
            context->CopySubresourceRegion(backBuffer.get(), 0, 0, 0, 0, gpuFrame, 0, &box);
            gpuFrame = nullptr;
        }
        else if (viewWidth == width && viewHeight == height)
        {
            context->UpdateSubresource(backBuffer.get(), 0, nullptr, frame.data(), width * 4, 0);
        }
        else
        {
            // 只显示可见区域：帧比桌面多出的对齐行是编码填充，整帧上图会露在窗口底部。
            context->UpdateSubresource(frameTexture.get(), 0, nullptr, frame.data(), width * 4, 0);
            D3D11_BOX box = {};
            box.right = viewWidth;
            box.bottom = viewHeight;
            box.back = 1;
            context->CopySubresourceRegion(backBuffer.get(), 0, 0, 0, 0, frameTexture.get(), 0, &box);
        }
        const HRESULT presentHr = swapChain->Present(0, !compositionSwapChain && tearing ? DXGI_PRESENT_ALLOW_TEARING : 0);
        if (FAILED(presentHr))
        {
            Log("present failed hr=0x%08lX", (unsigned long)presentHr);
            if (presentHr == DXGI_ERROR_DEVICE_REMOVED || presentHr == DXGI_ERROR_DEVICE_RESET)
            {
                if (device) Log("device removed reason=0x%08lX", (unsigned long)device->GetDeviceRemovedReason());
            }
            // 解码器仍持有这块 device 的纹理和 VideoProcessor，必须一起切到软解再释放。
            if (useH264) decoder.OnDeviceLost();
            UpdateViewerStatus();
            CloseGraphics();
            return;
        }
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
            double p50 = 0, p95 = 0, netP50 = 0, netP95 = 0;
            if (latencyCount > 0)
            {
                std::vector<double> sorted(latencies, latencies + latencyCount);
                std::sort(sorted.begin(), sorted.end());
                p50 = sorted[(size_t)((sorted.size() - 1) * 0.5)];
                p95 = sorted[(size_t)((sorted.size() - 1) * 0.95)];
                std::vector<double> net(networkLatencies, networkLatencies + latencyCount);
                std::sort(net.begin(), net.end());
                netP50 = net[(size_t)((net.size() - 1) * 0.5)];
                netP95 = net[(size_t)((net.size() - 1) * 0.95)];
            }
            const char *path = useH264 ? decoder.pathName() : "bgra";
            Log("viewer stats fps=%.1f frames=%lld dropped=%lld p50=%.1f p95=%.1f net_p50=%.1f net_p95=%.1f decode=%.1f convert=%.1f present=%.1f path=%s backend=%s",
                fps, frames, dropped, p50, p95, netP50, netP95, decodeMs, decoder.lastConvertMs(), presentMs,
                path, useH264 ? decoder.backend().c_str() : "");
            // 帧头时间戳来自 WGC 的 SystemRelativeTime，比画面真正画完晚，按它算的端到端年龄
            // 比用户看到的小一截；标题只报采集到收齐的传输段。
            wchar_t text[192];
            if (useH264)
                swprintf(text, 192, L"%ls  %ls  传输 %.0f ms  第 95 分位 %.0f ms", baseTitle.c_str(), DecodeLabel(), netP50, netP95);
            else
                swprintf(text, 192, L"%ls  传输 %.0f ms  第 95 分位 %.0f ms", baseTitle.c_str(), netP50, netP95);
            SetWindowTextW(hwnd, text);
        }
    }

    /** 安全桌面帧直接写进交换链缓冲，不更新传输延迟统计。 */
    void PresentSecure()
    {
        if (swapChain == nullptr || !secureImageReady) return;
        if (secureFrame.size() != (size_t)width * height * 4) return;
        if (waitable != nullptr) WaitForSingleObject(waitable, 0);
        backBuffer = nullptr;
        if (FAILED(swapChain->GetBuffer(0, IID_PPV_ARGS(backBuffer.put())))) return;
        const UINT viewWidth = ViewWidth();
        const UINT viewHeight = ViewHeight();
        if (viewWidth == width && viewHeight == height)
        {
            context->UpdateSubresource(backBuffer.get(), 0, nullptr, secureFrame.data(), width * 4, 0);
        }
        else
        {
            context->UpdateSubresource(frameTexture.get(), 0, nullptr, secureFrame.data(), width * 4, 0);
            D3D11_BOX box = {};
            box.right = viewWidth;
            box.bottom = viewHeight;
            box.back = 1;
            context->CopySubresourceRegion(backBuffer.get(), 0, 0, 0, 0, frameTexture.get(), 0, &box);
        }
        const HRESULT presentHr = swapChain->Present(0, !compositionSwapChain && tearing ? DXGI_PRESENT_ALLOW_TEARING : 0);
        if (FAILED(presentHr))
        {
            Log("secure present failed hr=0x%08lX", (unsigned long)presentHr);
            if (useH264) decoder.OnDeviceLost();
            UpdateViewerStatus();
            CloseGraphics();
        }
    }

    void Step()
    {
        PollClipboard();
        PollCaret();
        PollInput();
        if (pendingMoveX >= 0)
        {
            // 轮询桥消息时控制权可能已经交还，等待中的位置只在用户持有时投递。
            if (control == ControlState::User) SendMove(pendingMoveX, pendingMoveY);
            pendingMoveX = -1;
        }
        if (secureActive && secureDirty)
        {
            secureDirty = false;
            PresentSecure();
        }
        if (conn == INVALID_SOCKET)
        {
            if (NowMs() - lastConnectAt < 300.0) { Sleep(10); return; }
            if (!Connect()) { Sleep(50); return; }
        }
        const int status = PumpFrame();
        if (status < 0)
        {
            CloseConnection();
            dropped++;
            return;
        }
        if (status > 0)
        {
            if (secureActive)
            {
                // 安全桌面盖着时丢弃这一帧的 GPU 纹理引用，退出后重连拿新的关键帧组
                gpuFrame = nullptr;
            }
            else if (swapChain != nullptr)
            {
                Present();
            }
        }
    }
};

Viewer g_viewer;

LRESULT CALLBACK BannerProc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam)
{
    switch (message)
    {
    case WM_PAINT:
    {
        PAINTSTRUCT paint = {};
        HDC hdc = BeginPaint(hwnd, &paint);
        if (hdc != nullptr) g_viewer.PaintBanner(hwnd, hdc);
        EndPaint(hwnd, &paint);
        return 0;
    }
    case WM_MOUSEMOVE:
    {
        const POINT point = { GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam) };
        int hover = 0;
        if (PtInRect(&g_viewer.bannerActionRect, point)) hover = 1;
        else if (PtInRect(&g_viewer.bannerCloseRect, point)) hover = 2;
        if (hover != g_viewer.bannerHover)
        {
            g_viewer.bannerHover = hover;
            InvalidateRect(hwnd, nullptr, FALSE);
        }
        return 0;
    }
    case WM_LBUTTONDOWN:
    {
        const POINT point = { GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam) };
        if (PtInRect(&g_viewer.bannerActionRect, point)) g_viewer.RequestDone();
        else if (PtInRect(&g_viewer.bannerCloseRect, point)) g_viewer.RequestSkipAndClose();
        return 0;
    }
    // 点提示条不激活它：焦点留在视频窗口上，键盘输入才能继续转发
    case WM_MOUSEACTIVATE:
        return MA_NOACTIVATE;
    case WM_ERASEBKGND:
        return 1;
    }
    return DefWindowProcW(hwnd, message, wparam, lparam);
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam)
{
    // 裸修饰键不触发接管：否则 Ctrl+Alt 先按 Ctrl 就会抢控制、置 controlPending 并卡住随后的脱控。
    // 接管只由鼠标点击/滚轮、非修饰键按下或字符输入触发。
    const bool nonModifierKeyDown = (message == WM_KEYDOWN || message == WM_SYSKEYDOWN)
        && !IsModifierKey((UINT)wparam) && wparam != VK_PACKET;
    if (message == WM_LBUTTONDOWN || message == WM_RBUTTONDOWN || message == WM_MBUTTONDOWN
        || message == WM_MOUSEWHEEL || nonModifierKeyDown || message == WM_CHAR)
        g_viewer.EnsureUserControl();
    switch (message)
    {
    case WM_RBUTTONUP:
    {
        ReleaseCapture();
        g_viewer.SendButton(false, 1);
        return 0;
    }
    case WM_MOUSEMOVE:
    {
        // 未接管时鼠标在窗口里只是悬停，不把位置发给桌面，否则独立桌面的光标会跟着动。
        if (g_viewer.control != Viewer::ControlState::User) return 0;
        // 只记最新位置，由主循环按帧投递；每个消息都发一条会让远端输入队列越积越长。
        g_viewer.pendingMoveX = GET_X_LPARAM(lparam);
        g_viewer.pendingMoveY = GET_Y_LPARAM(lparam);
        return 0;
    }
    case WM_LBUTTONDOWN:
    case WM_MBUTTONDOWN:
    case WM_RBUTTONDOWN:
    {
        const POINT point = { GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam) };
        const int button = message == WM_LBUTTONDOWN ? 0 : (message == WM_RBUTTONDOWN ? 1 : 2);
        // 点击位置立即生效，丢掉还在等待投递的旧位置。
        g_viewer.pendingMoveX = -1;
        g_viewer.SendMove(point.x, point.y);
        g_viewer.SendButton(true, button);
        // 点击可能把独立桌面的光标挪到新位置，下一轮立刻重新取
        g_viewer.caretRequestAt = 0;
        SetCapture(hwnd);
        return 0;
    }
    case WM_LBUTTONUP:
    case WM_MBUTTONUP:
    {
        const POINT point = { GET_X_LPARAM(lparam), GET_Y_LPARAM(lparam) };
        ReleaseCapture();
        g_viewer.SendButton(false, message == WM_LBUTTONUP ? 0 : 2);
        return 0;
    }
    case WM_MOUSEWHEEL:
    {
        const int delta = GET_WHEEL_DELTA_WPARAM(wparam);
        g_viewer.SendWheel(delta);
        return 0;
    }
    case WM_KEYDOWN:
    case WM_SYSKEYDOWN:
    case WM_KEYUP:
    case WM_SYSKEYUP:
    {
        // VK_PACKET 是输入法送字符时的占位键，字符本身走 WM_CHAR。
        UINT keyMessage = message;
        WPARAM keyVk = wparam;
        LPARAM keyLp = lparam;
        if (keyVk == VK_PACKET) return 0;
        // AltGr 在 Windows 里表现为合成左 Ctrl（非扩展）紧跟扩展右 Alt 消息（参照 Qt isAltGr）。
        // Peek 合并这一对并从队列摘掉右 Alt 那半条，识别成 AltGr 输入，绝不触发 Ctrl+Alt 脱控。
        bool altGrEvent = false;
        if ((keyMessage == WM_KEYDOWN || keyMessage == WM_SYSKEYDOWN || keyMessage == WM_SYSKEYUP)
            && keyVk == VK_CONTROL && (keyLp & 0x01000000) == 0)
        {
            MSG next = {};
            if (PeekMessageW(&next, hwnd, 0, 0, PM_NOREMOVE) != FALSE)
            {
                const bool nextDown = next.message == WM_KEYDOWN || next.message == WM_SYSKEYDOWN;
                const bool nextUp = next.message == WM_KEYUP || next.message == WM_SYSKEYUP;
                const bool wantDown = keyMessage != WM_SYSKEYUP;
                const bool rightAlt = next.wParam == VK_MENU || next.wParam == VK_RMENU;
                if ((wantDown ? nextDown : nextUp) && rightAlt && (next.lParam & 0x01000000) != 0)
                {
                    PeekMessageW(&next, hwnd, 0, 0, PM_REMOVE);
                    keyMessage = next.message;
                    keyVk = next.wParam;
                    keyLp = next.lParam;
                    altGrEvent = true;
                }
            }
        }
        if (altGrEvent)
        {
            g_viewer.altGrChord = keyMessage == WM_KEYDOWN || keyMessage == WM_SYSKEYDOWN;
            return 0;
        }
        if (g_viewer.altGrChord)
        {
            const bool altDown = keyMessage == WM_KEYDOWN || keyMessage == WM_SYSKEYDOWN;
            if (!altDown && (keyVk == VK_RMENU || (keyVk == VK_MENU && (keyLp & 0x01000000) != 0)))
            {
                g_viewer.altGrChord = false;
                return 0;
            }
            // AltGr 主键的按下/抬起不转发虚拟键（避免远端收到 Ctrl+数字），字符由 WM_CHAR 走文本通道送出
            return 0;
        }
        const bool down = keyMessage == WM_KEYDOWN || keyMessage == WM_SYSKEYDOWN;
        const UINT vk = (UINT)keyVk;
        // 每次按键先看物理键状态：已松开的 Ctrl/Alt 立即撤掉吞键记录，右 Ctrl/右 Alt 下次按下绝不被残留吞掉
        g_viewer.PruneSwallowedModifiers();
        const bool ctrlAlt = down && IsModifierKey(vk)
            && (GetKeyState(VK_CONTROL) & 0x8000) != 0 && (GetKeyState(VK_MENU) & 0x8000) != 0;
        if (ctrlAlt)
        {
            // 真正的 Ctrl+Alt（非 AltGr）：交还控制权、释放已转发的按键，只登记仍按着的修饰键类别
            g_viewer.ReleaseControl();
            for (UINT mod : g_viewer.forwardedKeys) g_viewer.SendKey(false, mod);
            g_viewer.forwardedKeys.clear();
            const bool ctrlHeld = (GetAsyncKeyState(VK_LCONTROL) & 0x8000) != 0
                || (GetAsyncKeyState(VK_RCONTROL) & 0x8000) != 0 || vk == VK_CONTROL;
            const bool altHeld = (GetAsyncKeyState(VK_LMENU) & 0x8000) != 0
                || (GetAsyncKeyState(VK_RMENU) & 0x8000) != 0 || vk == VK_MENU;
            if (ctrlHeld) g_viewer.swallowedKeys.insert(VK_CONTROL);
            if (altHeld) g_viewer.swallowedKeys.insert(VK_MENU);
            return 0;
        }
        if (IsModifierKey(vk))
        {
            const UINT group = (vk == VK_CONTROL || vk == VK_LCONTROL || vk == VK_RCONTROL) ? VK_CONTROL : VK_MENU;
            if (g_viewer.swallowedKeys.count(group) > 0) return 0;
            // 修饰键只在用户已持有控制权时转发；未接管时按 Ctrl 不会往远端塞按键。
            if (g_viewer.control != Viewer::ControlState::User) return 0;
            if (down)
            {
                g_viewer.forwardedKeys.insert(vk);
                g_viewer.SendKey(true, vk);
            }
            else if (g_viewer.forwardedKeys.erase(vk) > 0)
            {
                g_viewer.SendKey(false, vk);
            }
            return 0;
        }
        if (down)
        {
            if (HasCommandModifier() || IsActionKey(vk))
            {
                g_viewer.forwardedKeys.insert(vk);
                g_viewer.SendKey(true, vk);
            }
            return 0;
        }
        // 只松开真的按下去过的键，避免远端留下按住的键。
        if (g_viewer.forwardedKeys.erase(vk) > 0) g_viewer.SendKey(false, vk);
        return 0;
    }
    case WM_CHAR:
    {
        const wchar_t ch = (wchar_t)wparam;
        if (ch >= 0x20 && ch != 0x7F) g_viewer.AppendChar(ch);
        return 0;
    }
    case WM_IME_STARTCOMPOSITION:
    case WM_IME_COMPOSITION:
        // 组合刚开始时把组合窗与候选窗摆到独立桌面光标旁
        g_viewer.ApplyImePosition(hwnd);
        return DefWindowProc(hwnd, message, wparam, lparam);
    // 画面由 DirectComposition / 交换链呈现：WM_PAINT 只验证更新区域，绝不用背景刷擦黑
    case WM_PAINT:
    {
        PAINTSTRUCT paint = {};
        BeginPaint(hwnd, &paint);
        EndPaint(hwnd, &paint);
        return 0;
    }
    case WM_ERASEBKGND:
        return 1;
    case WM_TIMER:
        if (wparam == kTextTimerId)
        {
            g_viewer.FlushText();
            return 0;
        }
        return DefWindowProc(hwnd, message, wparam, lparam);
    case WM_SETFOCUS:
        // 刚获取到键盘焦点：下一轮立刻取一次独立桌面光标
        g_viewer.caretRequestAt = 0;
        return 0;
    case WM_KILLFOCUS:
    {
        // 失去焦点时把攒着的字符发掉、按下的键松开，避免远端卡住。
        g_viewer.FlushText();
        for (UINT vk : g_viewer.forwardedKeys) g_viewer.SendKey(false, vk);
        g_viewer.forwardedKeys.clear();
        g_viewer.swallowedKeys.clear();
        g_viewer.altGrChord = false;
        g_viewer.releaseWhenReady = false;
        return 0;
    }
    case WM_SIZE:
    case WM_MOVE:
        if (hwnd == g_viewer.hwnd)
        {
            g_viewer.UpdateBanner();
            g_viewer.ApplyImePosition();
        }
        return 0;
    case WM_SHOWWINDOW:
        if (hwnd == g_viewer.hwnd) g_viewer.UpdateBanner();
        return 0;
    case WM_DESTROY:
        if (hwnd == g_viewer.videoHwnd) g_viewer.videoHwnd = nullptr;
        if (hwnd == g_viewer.hwnd)
        {
            if (g_viewer.banner != nullptr) DestroyWindow(g_viewer.banner);
            g_viewer.banner = nullptr;
            PostQuitMessage(0);
        }
        return 0;
    default:
        return DefWindowProc(hwnd, message, wparam, lparam);
    }
}
} // namespace

int wmain(int argc, wchar_t **argv)
{
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    std::wstring title = L"PCWork 观看端", logPath, banner, action;
    std::string codec = "bgra", decode = "auto", token;
    int port = 0, width = 0, height = 0, bridgePort = 0;
    for (int i = 1; i < argc; i++)
    {
        if (wcscmp(argv[i], L"--port") == 0 && i + 1 < argc) port = _wtoi(argv[++i]);
        else if (wcscmp(argv[i], L"--bridge") == 0 && i + 1 < argc) bridgePort = _wtoi(argv[++i]);
        else if (wcscmp(argv[i], L"--token") == 0 && i + 1 < argc) token = ToNarrowUtf8(argv[++i]);
        else if (wcscmp(argv[i], L"--title") == 0 && i + 1 < argc) title = argv[++i];
        else if (wcscmp(argv[i], L"--banner") == 0 && i + 1 < argc) banner = argv[++i];
        else if (wcscmp(argv[i], L"--action") == 0 && i + 1 < argc) action = argv[++i];
        else if (wcscmp(argv[i], L"--log") == 0 && i + 1 < argc) logPath = argv[++i];
        else if (wcscmp(argv[i], L"--codec") == 0 && i + 1 < argc) codec = ToNarrowUtf8(argv[++i]);
        else if (wcscmp(argv[i], L"--decode") == 0 && i + 1 < argc) decode = ToNarrowUtf8(argv[++i]);
        else if (wcscmp(argv[i], L"--width") == 0 && i + 1 < argc) width = _wtoi(argv[++i]);
        else if (wcscmp(argv[i], L"--height") == 0 && i + 1 < argc) height = _wtoi(argv[++i]);
    }
    if (!logPath.empty()) {
        // 共享读：排障与 e2e 需要在观看端运行时读取 viewer.log
        g_log = _wfsopen(logPath.c_str(), L"wb", _SH_DENYNO);
        if (g_log == nullptr) Log("log open failed errno=%d", errno);
    }
    if (!banner.empty() || !action.empty()) {
        const std::string bannerUtf8 = ToNarrowUtf8(banner.c_str());
        const std::string actionUtf8 = ToNarrowUtf8(action.c_str());
        Log("banner=%s action=%s", bannerUtf8.c_str(), actionUtf8.c_str());
    }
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
    g_viewer.bridgePort = bridgePort;
    g_viewer.token = token;
    g_viewer.useH264 = codec == "h264";
    if (!ParseDecodeMode(decode, &g_viewer.decodeMode))
    {
        Log("invalid --decode value=%s", decode.c_str());
        return 2;
    }
    if (g_viewer.useH264)
    {
        if (width <= 0 || height <= 0)
        {
            Log("--width and --height are required for h264");
            return 2;
        }
        g_viewer.sourceWidth = width;
        g_viewer.sourceHeight = height;
        g_viewer.decoder.SetLog([](const char *line) { Log("%s", line); });
        // 硬件解码和呈现共用一块 device，必须在解码器启动前建好。
        if (!g_viewer.CreateDevice())
        {
            Log("d3d11 device unavailable");
            return 2;
        }
        if (!g_viewer.decoder.Start(width, height, g_viewer.decodeMode, g_viewer.device.get(), g_viewer.context.get()))
        {
            Log("h264 decoder start failed");
            return 2;
        }
    }
    Log("viewer start port=%d codec=%s decode=%s", port, g_viewer.useH264 ? "h264" : "bgra", decode.c_str());

    WNDCLASSEXW cls = {};
    cls.cbSize = sizeof(cls);
    // 交换链窗口不加 CS_HREDRAW/CS_VREDRAW，避免拖动缩放时把整窗标脏引发闪烁
    cls.style = 0;
    cls.lpfnWndProc = WndProc;
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    cls.hbrBackground = nullptr;
    cls.lpszClassName = L"PCWorkViewer";
    if (!RegisterClassExW(&cls))
    {
        Log("register class failed err=%lu", GetLastError());
        return 3;
    }
    const std::wstring wideTitle = title;
    g_viewer.baseTitle = wideTitle;
    const int initialDpi = (int)GetDpiForWindow(nullptr);
    const int initialBannerH = MulDiv(44, initialDpi > 0 ? initialDpi : 96, 96);
    // 初始 1280x720 指视频区尺寸，客户区高度额外加上提示条高度
    RECT initial = { 0, 0, 1280, 720 + initialBannerH };
    // WS_CLIPCHILDREN：父窗口任何绘制都不越过视频子窗口区域
    const DWORD mainStyle = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
    AdjustWindowRectEx(&initial, mainStyle, FALSE, WS_EX_APPWINDOW);
    HWND hwnd = CreateWindowExW(WS_EX_APPWINDOW, cls.lpszClassName, wideTitle.c_str(), mainStyle,
                                CW_USEDEFAULT, CW_USEDEFAULT, initial.right - initial.left,
                                initial.bottom - initial.top, nullptr, nullptr, cls.hInstance, nullptr);
    if (hwnd == nullptr)
    {
        Log("create window failed err=%lu", GetLastError());
        return 4;
    }
    g_viewer.hwnd = hwnd;
    if (!banner.empty()) g_viewer.bannerTitle = banner;
    if (!action.empty()) g_viewer.actionLabel = action;
    // 视频独立子窗口承接 DirectComposition 交换链：无 GDI 重定向面、不擦背景，不被横幅遮挡
    WNDCLASSEXW videoCls = {};
    videoCls.cbSize = sizeof(videoCls);
    videoCls.style = 0;
    videoCls.lpfnWndProc = WndProc;
    videoCls.hInstance = GetModuleHandleW(nullptr);
    videoCls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    videoCls.hbrBackground = nullptr;
    videoCls.lpszClassName = L"PCWorkViewerVideo";
    RegisterClassExW(&videoCls);
    HWND videoHwnd = CreateWindowExW(WS_EX_NOREDIRECTIONBITMAP, videoCls.lpszClassName, L"", WS_CHILD | WS_VISIBLE,
                                     0, initialBannerH, 1280, 720, hwnd, nullptr, cls.hInstance, nullptr);
    if (videoHwnd == nullptr) Log("video child window failed err=%lu", GetLastError());
    g_viewer.videoHwnd = videoHwnd;
    ShowWindow(hwnd, SW_SHOW);
    g_viewer.CreateBanner(hwnd);
    // 先连输入桥：第一次点击不用等建连，连不上会在下一次输入时重试。
    g_viewer.ConnectInput();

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
    g_viewer.decoder.Stop();
    g_viewer.CloseGraphics();
    Log("viewer stop frames=%lld dropped=%lld", g_viewer.frames, g_viewer.dropped);
    if (g_log) fclose(g_log);
    WSACleanup();
    CoUninitialize();
    return 0;
}
