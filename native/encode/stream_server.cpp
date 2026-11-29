// pcwork-stream：在虚拟桌面（独立登录的子会话）里做「WGC 捕获 → ffmpeg 硬件编码（H.264）→ TCP 帧服务」。
// 只负责虚拟桌面的取帧与编码；主桌面的窗口抓取由 pcwork-desktop.exe 负责。
// 鉴权与 WebSocket 桥接交给宿主侧插件（Node）。
// 帧格式：每个访问单元 = [1 字节 flags][4 字节 BE 长度][Annex-B 数据]，flags bit0 = 关键帧。
// 用法：pcwork-stream --ffmpeg <path> --encoder h264_nvenc --bitrate 8000000 --fps 30 --port 17800 [--log <path>]
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <cstdio>
#include <cstdarg>
#include <cstring>
#include <string>
#include <vector>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <chrono>
#include <winrt/base.h>
#include <winrt/impl/Windows.Foundation.0.h>
#include <winrt/impl/Windows.Graphics.0.h>
#include <winrt/impl/Windows.Graphics.DirectX.0.h>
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
#pragma comment(lib, "ws2_32.lib")

namespace wgc = winrt::Windows::Graphics::Capture;
namespace wgdx = winrt::Windows::Graphics::DirectX;
namespace wgdx11 = winrt::Windows::Graphics::DirectX::Direct3D11;
using winrt::com_ptr;
using winrt::guid_of;
using winrt::put_abi;
using winrt::check_hresult;
using winrt::get_activation_factory;

static FILE *g_log = nullptr;
static std::mutex g_logLock;

static void Log(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    char line[1024];
    vsnprintf(line, sizeof(line), fmt, args);
    va_end(args);
    std::lock_guard<std::mutex> guard(g_logLock);
    printf("%s\n", line);
    if (g_log) { fprintf(g_log, "%s\n", line); fflush(g_log); }
}

static double NowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

// ---------------------------------------------------------------- 编码器子进程
// 编码器名 → 码流封装：H.264/HEVC 走 Annex-B，AV1 走 IVF（每帧 12 字节头，载荷是裸 OBU）。
enum class Codec { H264, Hevc, Av1 };

static Codec CodecOf(const std::string &encoder)
{
    if (encoder.rfind("hevc", 0) == 0 || encoder.rfind("libx265", 0) == 0) return Codec::Hevc;
    if (encoder.rfind("av1", 0) == 0 || encoder.rfind("libsvtav1", 0) == 0 || encoder.rfind("libaom", 0) == 0) return Codec::Av1;
    return Codec::H264;
}

class EncoderPipe
{
public:
    bool Start(const std::string &ffmpeg, const std::string &encoder, Codec codec, int width, int height,
               int outWidth, int outHeight, int fps, int bitrate, const std::string &extra)
    {
        std::string cmd = "\"" + ffmpeg + "\" -hide_banner -loglevel error -fflags nobuffer"
            " -f rawvideo -pix_fmt bgra -s " + std::to_string(width) + "x" + std::to_string(height) +
            " -r " + std::to_string(fps) + " -i pipe:0";
        // 出流分辨率小于桌面时在这里缩放，采集侧仍按原生尺寸抓帧。
        if (outWidth > 0 && outHeight > 0 && (outWidth != width || outHeight != height))
            cmd += " -vf scale=" + std::to_string(outWidth) + ":" + std::to_string(outHeight) + ":flags=fast_bilinear";
        if (encoder == "h264_nvenc" || encoder == "hevc_nvenc" || encoder == "av1_nvenc")
            cmd += " -c:v " + encoder + " -preset p1 -tune ull -zerolatency 1 -rc cbr -bf 0";
        else if (encoder == "h264_qsv" || encoder == "hevc_qsv" || encoder == "av1_qsv")
            cmd += " -c:v " + encoder + " -preset veryfast -low_power 1 -bf 0";
        else
            cmd += " -c:v " + encoder + " -preset ultrafast -tune zerolatency -bf 0";
        cmd += " -g " + std::to_string(fps * 2) + " -b:v " + std::to_string(bitrate);
        if (codec != Codec::Av1) cmd += " -aud 1";
        if (!extra.empty()) cmd += " " + extra;
        cmd += " -f " + std::string(codec == Codec::H264 ? "h264" : (codec == Codec::Hevc ? "hevc" : "ivf")) + " pipe:1";

        SECURITY_ATTRIBUTES sa = { sizeof(sa), nullptr, TRUE };
        HANDLE childStdinRead = nullptr, childStdoutWrite = nullptr;
        // 一帧 2560×1440 BGRA 约 14MB，管道缓冲小于一帧时 WriteFile 会被 ffmpeg 的读取节奏拖住，
        // 直接表现为鼠标移动后画面迟迟不更新；给足一帧的缓冲，让采集线程先返回。
        if (!CreatePipe(&childStdinRead, &hWrite_, &sa, 16 << 20)) return false;
        if (!CreatePipe(&childStdoutRead_, &childStdoutWrite, &sa, 1 << 20)) return false;
        SetHandleInformation(hWrite_, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(childStdoutRead_, HANDLE_FLAG_INHERIT, 0);

        STARTUPINFOA si = {};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = childStdinRead;
        si.hStdOutput = childStdoutWrite;
        si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        PROCESS_INFORMATION pi = {};
        std::vector<char> mutableCmd(cmd.begin(), cmd.end());
        mutableCmd.push_back('\0');
        BOOL ok = CreateProcessA(nullptr, mutableCmd.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
        CloseHandle(childStdinRead);
        CloseHandle(childStdoutWrite);
        if (!ok) { Log("ffmpeg spawn failed err=%lu cmd=%s", GetLastError(), cmd.c_str()); return false; }
        CloseHandle(pi.hThread);
        process_ = pi.hProcess;
        // 流进程被强杀时 ffmpeg 会变成孤儿进程继续占着编码器，把它放进 kill-on-close 的作业对象
        job_ = CreateJobObjectA(nullptr, nullptr);
        if (job_ != nullptr)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job_, JobObjectExtendedLimitInformation, &limits, sizeof(limits))
                || !AssignProcessToJobObject(job_, process_))
            {
                Log("ffmpeg job setup failed err=%lu", GetLastError());
                CloseHandle(job_);
                job_ = nullptr;
            }
        }
        Log("ffmpeg started pid=%lu cmd=%s", pi.dwProcessId, cmd.c_str());
        return true;
    }

    void WriteFrame(const BYTE *data, size_t size)
    {
        size_t offset = 0;
        while (offset < size)
        {
            DWORD written = 0;
            if (!WriteFile(hWrite_, data + offset, (DWORD)(size - offset), &written, nullptr) || written == 0)
            {
                Log("ffmpeg stdin closed at %zu/%zu bytes", offset, size);
                return;
            }
            offset += written;
        }
    }

    HANDLE Output() const { return childStdoutRead_; }
    bool Alive() const { DWORD code = 0; return process_ && GetExitCodeProcess(process_, &code) && code == STILL_ACTIVE; }

    ~EncoderPipe()
    {
        if (hWrite_) CloseHandle(hWrite_);
        if (childStdoutRead_) CloseHandle(childStdoutRead_);
        if (process_) { TerminateProcess(process_, 0); CloseHandle(process_); }
        if (job_) CloseHandle(job_);
    }

private:
    HANDLE hWrite_ = nullptr;
    HANDLE childStdoutRead_ = nullptr;
    HANDLE process_ = nullptr;
    HANDLE job_ = nullptr;
};

// ---------------------------------------------------------------- 客户端与广播
static std::mutex g_clientsLock;
static std::vector<SOCKET> g_clients;
static std::atomic<long long> g_frames{ 0 }, g_bytes{ 0 }, g_keyFrames{ 0 };
static std::atomic<int> g_droppedClients{ 0 };
static std::atomic<long long> g_outSeq{ 0 };

static void Broadcast(const BYTE *payload, int size, bool key)
{
    BYTE header[5];
    header[0] = key ? 1 : 0;
    header[1] = (BYTE)((size >> 24) & 0xFF);
    header[2] = (BYTE)((size >> 16) & 0xFF);
    header[3] = (BYTE)((size >> 8) & 0xFF);
    header[4] = (BYTE)(size & 0xFF);

    std::lock_guard<std::mutex> guard(g_clientsLock);
    for (size_t i = 0; i < g_clients.size();)
    {
        SOCKET s = g_clients[i];
        int sent = send(s, (const char *)header, 5, 0);
        if (sent == 5) sent = send(s, (const char *)payload, size, 0);
        if (sent != size) { closesocket(s); g_clients.erase(g_clients.begin() + i); g_droppedClients++; continue; }
        i++;
    }
    g_frames++;
    g_bytes += size;
    if (key) g_keyFrames++;
}

// ---------------------------------------------------------------- 码流切分
// H.264/HEVC 访问单元切分：遇到 VCL NAL 开始新单元（首个 VCL 之前的参数集/AUD 归属该单元）。
struct NalSpan { size_t begin; size_t end; int type; };

static int NalTypeOf(Codec codec, BYTE header)
{
    return codec == Codec::Hevc ? (header >> 1) & 0x3F : header & 0x1F;
}

/** HEVC 的 VCL 是 NAL 类型 0..31；H.264 是 1..5 */
static bool IsVcl(Codec codec, int type)
{
    return codec == Codec::Hevc ? (type >= 0 && type <= 31) : (type >= 1 && type <= 5);
}

/** 关键帧判据：H.264 的 IDR/SPS、HEVC 的 BLA/IDR/CRA */
static bool IsKeyNal(Codec codec, int type)
{
    if (codec == Codec::Hevc) return type >= 16 && type <= 21;
    return type == 5 || type == 7;
}

static std::vector<NalSpan> SplitNals(const std::vector<BYTE> &buffer, Codec codec)
{
    std::vector<NalSpan> spans;
    size_t i = 0;
    const size_t n = buffer.size();
    while (i + 3 < n)
    {
        size_t start = SIZE_MAX;
        for (size_t k = i; k + 3 < n; k++)
        {
            if (buffer[k] == 0 && buffer[k + 1] == 0 && buffer[k + 2] == 1) { start = k; break; }
        }
        if (start == SIZE_MAX) break;
        int type = 0;
        int headerIndex = (int)start + 3;
        if (headerIndex < (int)n) type = NalTypeOf(codec, buffer[headerIndex]);
        size_t next = SIZE_MAX;
        for (size_t k = start + 3; k + 3 < n; k++)
        {
            if (buffer[k] == 0 && buffer[k + 1] == 0 && buffer[k + 2] == 1) { next = k; break; }
        }
        spans.push_back(NalSpan{ start, next == SIZE_MAX ? n : next, type });
        if (next == SIZE_MAX) break;
        i = next;
    }
    return spans;
}

// AV1 的 low-overhead 流里，sequence header OBU 只在关键帧前出现，用它判关键帧。
static bool HasSequenceHeaderObu(const BYTE *data, uint32_t size)
{
    uint32_t i = 0;
    while (i + 1 < size)
    {
        BYTE header = data[i];
        int type = (header >> 3) & 0x0F;
        bool extension = (header & 0x04) != 0;
        bool hasSize = (header & 0x02) != 0;
        if (type == 1) return true; // OBU_SEQUENCE_HEADER
        i += 1;
        if (extension) i += 1;
        if (!hasSize) return false; // 没有长度字段时无法跳过，剩下的交给下一次
        uint64_t length = 0;
        int shift = 0;
        while (i < size && shift < 56)
        {
            BYTE byte = data[i++];
            length |= (uint64_t)(byte & 0x7F) << shift;
            shift += 7;
            if ((byte & 0x80) == 0) break;
        }
        i += (uint32_t)length;
    }
    return false;
}

int main(int argc, char **argv)
{
    // WGC 起不来时会退到 GDI，那条路用 GetSystemMetrics 定抓帧尺寸。进程是 DPI-unaware 时
    // 这两个数被换算成逻辑像素（150% 下 2560×1440 变 1707×960），BitBlt 也只画到位图左上角，
    // 预览就成了「画面变小、比例不对、边上留白」。和侧车、helper 用同一档感知。
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::string ffmpeg, encoder = "h264_nvenc", logPath, ffExtra, captureMode = "auto", scaleArg;
    int fps = 30, bitrate = 8000000, port = 17800, seconds = 0, quality = 0;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--ffmpeg") && i + 1 < argc) ffmpeg = argv[++i];
        else if (!strcmp(argv[i], "--encoder") && i + 1 < argc) encoder = argv[++i];
        else if (!strcmp(argv[i], "--bitrate") && i + 1 < argc) bitrate = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--fps") && i + 1 < argc) fps = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--port") && i + 1 < argc) port = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--seconds") && i + 1 < argc) seconds = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--log") && i + 1 < argc) logPath = argv[++i];
        else if (!strcmp(argv[i], "--ffargs") && i + 1 < argc) ffExtra = argv[++i];
        else if (!strcmp(argv[i], "--capture") && i + 1 < argc) captureMode = argv[++i];
        else if (!strcmp(argv[i], "--scale") && i + 1 < argc) scaleArg = argv[++i];
    }
    if (!logPath.empty()) g_log = fopen(logPath.c_str(), "wb");
    if (ffmpeg.empty()) { Log("missing --ffmpeg"); return 2; }
    const Codec codec = CodecOf(encoder);
    int outWidth = 0, outHeight = 0;
    if (!scaleArg.empty()) sscanf(scaleArg.c_str(), "%dx%d", &outWidth, &outHeight);

    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    Log("pid=%lu session=%lu encoder=%s fps=%d bitrate=%d port=%d", GetCurrentProcessId(), sessionId, encoder.c_str(), fps, bitrate, port);

    winrt::init_apartment(winrt::apartment_type::multi_threaded);

    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    D3D_FEATURE_LEVEL got = D3D_FEATURE_LEVEL_11_0;
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                   levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    if (FAILED(hr)) hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                          levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    if (FAILED(hr)) { Log("d3d11 failed 0x%08lX", (unsigned long)hr); return 3; }
    Log("d3d11 ok feature_level=0x%04X", (unsigned)got);

    com_ptr<IDXGIDevice> dxgiDevice;
    check_hresult(device->QueryInterface(IID_PPV_ARGS(dxgiDevice.put())));
    wgdx11::IDirect3DDevice winrtDevice{ nullptr };
    check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), reinterpret_cast<::IInspectable **>(winrt::put_abi(winrtDevice))));

    // 捕获后端：WGC 是首选（GPU、变化驱动）；子会话里被系统拒绝时退回 GDI BitBlt。
    HMONITOR monitor = MonitorFromPoint(POINT{ 0, 0 }, MONITOR_DEFAULTTOPRIMARY);
    wgc::GraphicsCaptureItem item{ nullptr };
    int width = 0, height = 0;
    if (captureMode != "gdi")
    {
        try
        {
            auto interop = get_activation_factory<wgc::GraphicsCaptureItem, ::IGraphicsCaptureItemInterop>();
            check_hresult(interop->CreateForMonitor(monitor, guid_of<wgc::GraphicsCaptureItem>(), put_abi(item)));
            auto size = item.Size();
            width = size.Width;
            height = size.Height;
            Log("capture wgc %dx%d", width, height);
        }
        catch (winrt::hresult_error const &error)
        {
            Log("capture wgc failed hr=0x%08lX", (unsigned long)error.code().value);
            item = nullptr;
        }
    }
    if (!item && captureMode != "wgc")
    {
        width = GetSystemMetrics(SM_CXSCREEN);
        height = GetSystemMetrics(SM_CYSCREEN);
        Log("capture gdi %dx%d", width, height);
    }
    if (width <= 0 || height <= 0) { Log("no capture surface"); return 3; }
    const bool useWgc = item != nullptr;

    EncoderPipe encoder2;
    if (!encoder2.Start(ffmpeg, encoder, codec, width, height, outWidth, outHeight, fps, bitrate, ffExtra)) return 4;

    com_ptr<ID3D11Texture2D> staging;
    if (useWgc)
    {
        D3D11_TEXTURE2D_DESC desc = {};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
    }

    // TCP 服务：接受宿主侧插件连接（只在 loopback 上监听）
    WSADATA wsa = {};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) { Log("wsa failed"); return 5; }
    SOCKET listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((u_short)port);
    if (bind(listener, (sockaddr *)&addr, sizeof(addr)) != 0) { Log("bind %d failed err=%d", port, WSAGetLastError()); return 6; }
    listen(listener, 4);
    Log("listening 127.0.0.1:%d", port);
    std::thread acceptor([listener]()
    {
        for (;;)
        {
            SOCKET client = accept(listener, nullptr, nullptr);
            if (client == INVALID_SOCKET) return;
            int one = 1;
            setsockopt(client, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
            std::lock_guard<std::mutex> guard(g_clientsLock);
            g_clients.push_back(client);
            Log("client connected, total=%zu", g_clients.size());
        }
    });
    acceptor.detach();

    std::atomic<int> captureWidth{ width }, captureHeight{ height };
    std::atomic<double> lastFrameAt{ NowMs() };
    std::atomic<long long> captureFrames{ 0 };
    static double writeTimes[512];
    std::atomic<long long> writeSeq{ 0 };
    std::mutex writeLock;
    wgc::Direct3D11CaptureFramePool pool{ nullptr };
    wgc::GraphicsCaptureSession session{ nullptr };
    winrt::event_token token{};
    if (useWgc)
    {
        pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(winrtDevice, wgdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, item.Size());
        session = pool.CreateCaptureSession(item);
        // 光标由接手页在本地绘制；不把它合成进视频，避免视频延迟在画面上留下重影。
        try { session.IsCursorCaptureEnabled(false); } catch (...) {}
        // 关黄框要先征得同意：没问过用户，IsBorderRequired(false) 会「成功」但被忽略
        try
        {
            auto status = wgc::GraphicsCaptureAccess::RequestAccessAsync(wgc::GraphicsCaptureAccessKind::Borderless).get();
            Log("border_access status=%d", static_cast<int>(status));
        }
        catch (...) { Log("border_access unsupported"); }
        try { session.IsBorderRequired(false); } catch (...) {}

        token = pool.FrameArrived([&](wgc::Direct3D11CaptureFramePool const &, winrt::Windows::Foundation::IInspectable const &)
        {
            auto frame = pool.TryGetNextFrame();
            if (!frame) return;
            auto contentSize = frame.ContentSize();
            if (contentSize.Width != captureWidth.load() || contentSize.Height != captureHeight.load())
            {
                Log("size changed %dx%d -> %dx%d (需要外部重启流)", captureWidth.load(), captureHeight.load(), contentSize.Width, contentSize.Height);
                return;
            }
            // 桌面按刷新率送变化帧，编码器只按 fps 取：多出来的直接丢掉，
            // 否则 60 帧/秒的内容会被 ffmpeg 当成 30fps 时间轴，出流带宽翻倍。
            static double lastAccepted = 0;
            double acceptedAt = NowMs();
            double interval = 1000.0 / (fps > 0 ? fps : 30);
            if (acceptedAt - lastAccepted < interval * 0.9) return;
            lastAccepted = acceptedAt;
            auto surface = frame.Surface();
            auto access = surface.as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
            com_ptr<ID3D11Texture2D> texture;
            if (FAILED(access->GetInterface(guid_of<ID3D11Texture2D>(), texture.put_void()))) return;
            {
                std::lock_guard<std::mutex> guard(writeLock);
                context->CopyResource(staging.get(), texture.get());
                D3D11_MAPPED_SUBRESOURCE mapped = {};
                if (FAILED(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped))) return;
                const int width = captureWidth.load(), height = captureHeight.load();
                // ffmpeg 的 rawvideo 需要紧密打包的行；D3D 的行跨度通常等于 width*4，但不保证
                if ((int)mapped.RowPitch == width * 4)
                {
                    encoder2.WriteFrame((const BYTE *)mapped.pData, (size_t)width * height * 4);
                }
                else
                {
                    static std::vector<BYTE> packed;
                    if ((int)packed.size() < width * height * 4) packed.resize((size_t)width * height * 4);
                    for (int y = 0; y < height; y++)
                        memcpy(packed.data() + (size_t)y * width * 4, (const BYTE *)mapped.pData + (size_t)y * mapped.RowPitch, (size_t)width * 4);
                    encoder2.WriteFrame(packed.data(), (size_t)width * height * 4);
                }
                context->Unmap(staging.get(), 0);
            }
            writeTimes[writeSeq.load() % 512] = NowMs();
            writeSeq++;
            captureFrames++;
            lastFrameAt = NowMs();
        });

        session.StartCapture();
        Log("capture wgc started");
    }
    else
    {
        // 子会话里 WGC 被系统拒绝（E_ACCESSDENIED）时的后备：定时 BitBlt 屏幕 DC。
        // 帧直接从 DIB 进编码器，没有 GPU 拷贝，1280×800 单帧约 25 ms。
        std::thread gdi([&]()
        {
            HDC screen = GetDC(nullptr);
            HDC mem = CreateCompatibleDC(screen);
            BITMAPINFO info = {};
            info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height; // 负高度 = 自上而下，与 ffmpeg 的行序一致
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            void *bits = nullptr;
            HBITMAP dib = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
            if (dib == nullptr || bits == nullptr) { Log("gdi dib failed"); return; }
            HGDIOBJ old = SelectObject(mem, dib);
            const double interval = 1000.0 / (fps > 0 ? fps : 30);
            while (encoder2.Alive())
            {
                double started = NowMs();
                // CAPTUREBLT：不加时拿不到分层/合成窗口的内容，Chrome 的 canvas 会变成页面底色
                BitBlt(mem, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT);
                {
                    std::lock_guard<std::mutex> guard(writeLock);
                    encoder2.WriteFrame((const BYTE *)bits, (size_t)width * height * 4);
                }
                writeTimes[writeSeq.load() % 512] = started;
                writeSeq++;
                captureFrames++;
                lastFrameAt = NowMs();
                double cost = NowMs() - started;
                if (cost < interval) Sleep((DWORD)(interval - cost));
            }
            SelectObject(mem, old);
            DeleteObject(dib);
            DeleteDC(mem);
            ReleaseDC(nullptr, screen);
        });
        gdi.detach();
        Log("capture gdi started");
    }

    // 编码输出：读 ffmpeg stdout，切访问单元并广播
    std::thread reader([&]()
    {
        std::vector<BYTE> buffer;
        BYTE chunk[65536];
        // H.264/HEVC：按 Annex-B 起始码切，末尾参数集留到下一批
        auto pumpAnnexB = [&]()
        {
            auto spans = SplitNals(buffer, codec);
            if (spans.empty()) return false;
            size_t usable = spans.back().end;
            if (!IsVcl(codec, spans.back().type)) usable = spans.back().begin;
            if (usable == 0) return false;
            bool key = false;
            for (auto &span : spans) if (IsKeyNal(codec, span.type)) { key = true; break; }
            long long seq = g_outSeq++;
            double writtenAt = writeTimes[seq % 512];
            double encMs = writtenAt > 0 ? NowMs() - writtenAt : -1;
            if (seq < 5 || (seq % 30) == 0) Log("out seq=%lld enc_ms=%.1f key=%d size=%zu", seq, encMs, (int)key, (size_t)usable);
            Broadcast(buffer.data(), (int)usable, key);
            buffer.erase(buffer.begin(), buffer.begin() + usable);
            return true;
        };
        // AV1：ffmpeg 用 IVF 封装，每帧 12 字节头（u32 长度 + u64 时间戳），载荷是裸 OBU
        uint32_t ivfWidth = 0, ivfHeight = 0;
        auto pumpIvf = [&]()
        {
            if (buffer.size() >= 4 && buffer[0] == 'D' && buffer[1] == 'K' && buffer[2] == 'I' && buffer[3] == 'F')
            {
                if (buffer.size() < 32) return false;
                ivfWidth = (uint32_t)buffer[12] | (uint32_t)buffer[13] << 8 | (uint32_t)buffer[14] << 16 | (uint32_t)buffer[15] << 24;
                ivfHeight = (uint32_t)buffer[16] | (uint32_t)buffer[17] << 8 | (uint32_t)buffer[18] << 16 | (uint32_t)buffer[19] << 24;
                Log("av1 ivf %ux%u", ivfWidth, ivfHeight);
                buffer.erase(buffer.begin(), buffer.begin() + 32);
            }
            while (buffer.size() >= 12)
            {
                uint32_t size = (uint32_t)buffer[0] | (uint32_t)buffer[1] << 8 | (uint32_t)buffer[2] << 16 | (uint32_t)buffer[3] << 24;
                if (size == 0 || size > 32u * 1024u * 1024u) { Log("ivf frame size bad %u", size); return false; }
                if (buffer.size() < 12u + size) return false;
                const BYTE *payload = buffer.data() + 12;
                bool key = HasSequenceHeaderObu(payload, size);
                long long seq = g_outSeq++;
                double writtenAt = writeTimes[seq % 512];
                double encMs = writtenAt > 0 ? NowMs() - writtenAt : -1;
                if (seq < 5 || (seq % 30) == 0) Log("out seq=%lld enc_ms=%.1f key=%d size=%u", seq, encMs, (int)key, size);
                Broadcast(payload, (int)size, key);
                buffer.erase(buffer.begin(), buffer.begin() + 12 + size);
            }
            return true;
        };
        for (;;)
        {
            DWORD read = 0;
            if (!ReadFile(encoder2.Output(), chunk, sizeof(chunk), &read, nullptr) || read == 0)
            {
                Log("ffmpeg stdout ended");
                return;
            }
            buffer.insert(buffer.end(), chunk, chunk + read);
            if (codec == Codec::Av1)
            {
                if (!pumpIvf()) continue;
            }
            else if (!pumpAnnexB()) continue;
        }
    });
    reader.detach();

    double start = NowMs();
    long long lastStats = 0;
    for (;;)
    {
        Sleep(500);
        double elapsed = (NowMs() - start) / 1000.0;
        if (seconds > 0 && elapsed > seconds) break;
        if (!encoder2.Alive()) { Log("encoder exited"); break; }
        if (g_frames - lastStats >= 30 || elapsed < 2)
        {
            lastStats = g_frames;
            Log("stats t=%.1fs capture_fps=%.1f out_frames=%lld key=%lld bytes=%lld mbit=%.2f clients=%zu dropped=%d idle_ms=%.0f",
                elapsed, captureFrames / elapsed, g_frames.load(), g_keyFrames.load(), g_bytes.load(),
                elapsed > 0 ? g_bytes * 8.0 / elapsed / 1e6 : 0.0,
                (size_t)g_clients.size(), g_droppedClients.load(), NowMs() - lastFrameAt.load());
        }
    }

    if (useWgc)
    {
        session.Close();
        pool.FrameArrived(token);
    }
    Log("exit capture=%lld out=%lld", captureFrames.load(), g_frames.load());
    if (g_log) fclose(g_log);
    WSACleanup();
    return 0;
}
