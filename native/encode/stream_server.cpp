// pcwork-stream：在虚拟桌面（独立登录的子会话）里做「WGC 捕获 → GPU 或 ffmpeg 编码 → TCP 帧服务」，支持 H.264/HEVC/AV1。
// 只负责虚拟桌面的取帧与编码；主桌面的窗口抓取由 pcwork-desktop.exe 负责。
// 鉴权与 WebSocket 桥接交给宿主侧插件（Node）。
// 帧格式：每个访问单元 = [1 字节 flags][4 字节 BE 长度][Annex-B 数据]，flags bit0 = 关键帧。
// 用法：pcwork-stream --ffmpeg <path> --encoder h264_nvenc --bitrate 8000000 --fps 30 --port 17800 [--log <path>]
//      pcwork-stream --probe 打印适配器与编码后端能力，不进入抓帧，也不需要 --ffmpeg。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <d3d11.h>
#include <d3d10.h>
#include <dxgi1_2.h>
#include <mfapi.h>
#include <mfidl.h>
#include <cstdio>
#include <cstdarg>
#include <cstring>
#include <string>
#include <vector>
#include <deque>
#include <memory>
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
#include <avrt.h>
#include <appmodel.h>
#include "encoder.h"
#include "encoder_util.h"
#include "encoder_nvenc.h"
#include "encoder_vpl.h"
#include "encoder_amf.h"
#include "mft_encoder.h"

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "windowsapp.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "avrt.lib")
#pragma comment(lib, "advapi32.lib")

namespace wgc = winrt::Windows::Graphics::Capture;
namespace wgdx = winrt::Windows::Graphics::DirectX;
namespace wgdx11 = winrt::Windows::Graphics::DirectX::Direct3D11;
using winrt::com_ptr;
using winrt::guid_of;
using winrt::put_abi;
using winrt::check_hresult;
using winrt::get_activation_factory;

// WGC 只允许 Medium 及以上完整性。进程被命令行沙箱或受限令牌降到 Low 时，
// CreateForMonitor 会回 0x80070005，日志要先能看出是哪一种令牌。
static const char *IntegrityTag()
{
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return "?";
    DWORD size = 0;
    GetTokenInformation(token, TokenIntegrityLevel, nullptr, 0, &size);
    std::vector<BYTE> buffer(size);
    const char *tag = "?";
    if (size > 0 && GetTokenInformation(token, TokenIntegrityLevel, buffer.data(), size, &size))
    {
        PSID sid = reinterpret_cast<TOKEN_MANDATORY_LABEL *>(buffer.data())->Label.Sid;
        DWORD rid = *GetSidSubAuthority(sid, *GetSidSubAuthorityCount(sid) - 1);
        if (rid >= SECURITY_MANDATORY_SYSTEM_RID) tag = "system";
        else if (rid >= SECURITY_MANDATORY_HIGH_RID) tag = "high";
        else if (rid >= SECURITY_MANDATORY_MEDIUM_RID) tag = "medium";
        else if (rid >= SECURITY_MANDATORY_LOW_RID) tag = "low";
        else tag = "untrusted";
    }
    CloseHandle(token);
    return tag;
}

static std::string PackageTag()
{
    UINT32 length = 0;
    if (GetCurrentPackageFullName(&length, nullptr) != ERROR_INSUFFICIENT_BUFFER) return "none";
    std::wstring name(length, L'\0');
    if (GetCurrentPackageFullName(&length, name.data()) != ERROR_SUCCESS) return "none";
    int size = WideCharToMultiByte(CP_UTF8, 0, name.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return "none";
    std::string text((size_t)size - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, name.c_str(), -1, text.data(), size, nullptr, nullptr);
    return text;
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
// 观看端连上时请求下一帧强制 IDR；只对 NVENC 生效，其它编码器靠 2 秒 GOP。
static std::atomic<bool> g_keyframeRequested{ false };
static std::atomic<int> g_droppedClients{ 0 };
static std::atomic<long long> g_outSeq{ 0 };
static std::atomic<long long> g_sendUs{ 0 }, g_sendCount{ 0 };

// 采集时刻随帧下发。QPC 与系统时钟同速，进程启动时算一次偏移，之后每帧只需一次加法。
static double g_qpcToEpochMs = 0;

// 采集时刻换成墙钟毫秒。没有采集时间戳的路径退回写入时刻。
static double CaptureEpochMs(double qpcMs)
{
    return (qpcMs > 0 ? qpcMs : NowMs()) + g_qpcToEpochMs;
}

static void PushRawPacket(const BYTE *payload, int size, bool key, double captureEpochMs);

static void Broadcast(const BYTE *payload, int size, bool key, double captureEpochMs)
{
    PushRawPacket(payload, size, key, captureEpochMs);
    BYTE header[13];
    header[0] = key ? 1 : 0;
    header[1] = (BYTE)((size >> 24) & 0xFF);
    header[2] = (BYTE)((size >> 16) & 0xFF);
    header[3] = (BYTE)((size >> 8) & 0xFF);
    header[4] = (BYTE)(size & 0xFF);
    const unsigned long long captured = captureEpochMs > 0 ? (unsigned long long)(captureEpochMs + 0.5) : 0ULL;
    for (int byte = 0; byte < 8; byte++)
        header[5 + byte] = (BYTE)((captured >> (56 - byte * 8)) & 0xFF);

    double started = NowMs();
    std::lock_guard<std::mutex> guard(g_clientsLock);
    for (size_t i = 0; i < g_clients.size();)
    {
        SOCKET s = g_clients[i];
        // 头和载荷一次 WSASend 发出，避免两段小包各自触发一次 TCP 推送。
        WSABUF buffers[2] = {
            { 13, (char *)header },
            { (ULONG)size, (char *)payload },
        };
        DWORD sent = 0;
        int rc = WSASend(s, buffers, 2, &sent, 0, nullptr, nullptr);
        if (rc != 0 || sent != (DWORD)(13 + size)) { closesocket(s); g_clients.erase(g_clients.begin() + i); g_droppedClients++; continue; }
        i++;
    }
    g_sendUs += (long long)((NowMs() - started) * 1000);
    g_sendCount++;
    g_frames++;
    g_bytes += size;
    if (key) g_keyFrames++;
}

// ---------------------------------------------------------------- 原生观看端原帧通道
// 观看端在控制台会话，共享纹理跨会话不可用，编码后的访问单元改走独立的 loopback 端口。
// 帧头 13 字节：[1 关键帧][4 长度 BE][8 采集时刻 BE]，载荷是 Annex-B 访问单元。
// 编码线程只拷贝一份访问单元，发送交给单独线程，慢客户端丢帧而不拖住编码。
static std::atomic<long long> g_rawFrames{ 0 }, g_rawDropped{ 0 };

class RawFramePump
{
public:
    void Start(int port)
    {
        if (port <= 0) return;
        SOCKET listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (listener == INVALID_SOCKET) { Log("raw listener failed err=%d", WSAGetLastError()); return; }
        sockaddr_in addr = {};
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons((u_short)port);
        if (bind(listener, (sockaddr *)&addr, sizeof(addr)) != 0)
        {
            Log("raw bind %d failed err=%d", port, WSAGetLastError());
            closesocket(listener);
            return;
        }
        listen(listener, 4);
        Log("raw listening 127.0.0.1:%d", port);
        std::thread([this, listener] { AcceptLoop(listener); }).detach();
        std::thread([this] { SendLoop(); }).detach();
    }

    bool HasClients()
    {
        std::lock_guard<std::mutex> guard(clientsLock_);
        return !clients_.empty();
    }

    void PushPacket(const BYTE *data, size_t size, bool key, double captureEpochMs)
    {
        if (size == 0) return;
        auto packet = std::make_shared<Packet>();
        packet->data.assign(data, data + size);
        packet->key = key;
        packet->captureMs = captureEpochMs;
        {
            std::lock_guard<std::mutex> guard(slotLock_);
            write_ = packet;
            write_.swap(read_);
            hasFrame_ = true;
        }
        {
            // 新客户端要从最近一个关键帧开始解码，缓存这一组访问单元用于补发。
            std::lock_guard<std::mutex> guard(gopLock_);
            if (key)
            {
                gop_.clear();
                gopBytes_ = 0;
                gopStarted_ = true;
            }
            if (gopStarted_)
            {
                gopBytes_ += packet->data.size();
                gop_.push_back(packet);
                if (gopBytes_ > kMaxGopBytes || gop_.size() > kMaxGopPackets)
                {
                    // 超上限时丢掉这一组，等下一个关键帧重新开始，避免补发半组解不出来的数据。
                    gop_.clear();
                    gopBytes_ = 0;
                    gopStarted_ = false;
                }
            }
        }
        frameCv_.notify_one();
        g_rawFrames++;
    }

private:
    struct Packet
    {
        std::vector<BYTE> data;
        bool key = false;
        double captureMs = 0;
    };

    void AcceptLoop(SOCKET listener)
    {
        for (;;)
        {
            SOCKET client = accept(listener, nullptr, nullptr);
            if (client == INVALID_SOCKET) return;
            int one = 1;
            setsockopt(client, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
            // 8MB 一帧，内核缓冲留太多会堆出几十毫秒排队；压到 1MB 只留不到一帧。
            int sendBuffer = 1 << 20;
            setsockopt(client, SOL_SOCKET, SO_SNDBUF, (const char *)&sendBuffer, sizeof(sendBuffer));
            DWORD sendTimeout = 100;
            setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, (const char *)&sendTimeout, sizeof(sendTimeout));
            // 观看端连上会发 1 字节请求；和主端口一样，把下一帧强制成 IDR，不用等自然 GOP。
            std::thread([client] {
                char command = 0;
                for (;;)
                {
                    const int received = recv(client, &command, 1, 0);
                    if (received <= 0) return;
                    if (command == 1) g_keyframeRequested.store(true);
                }
            }).detach();
            // 先把缓存的 GOP 补发给新客户端，再让它接后续帧：桌面静止没有新帧时也能立刻出画面。
            std::vector<std::shared_ptr<Packet>> replay;
            {
                std::lock_guard<std::mutex> gopGuard(gopLock_);
                replay.assign(gop_.begin(), gop_.end());
            }
            std::lock_guard<std::mutex> guard(clientsLock_);
            clients_.push_back(client);
            Log("raw client connected, total=%zu replay=%zu", clients_.size(), replay.size());
            if (!replay.empty() && !SendPackets(client, replay))
            {
                closesocket(client);
                clients_.pop_back();
                g_rawDropped++;
            }
        }
    }

    static void FillHeader(const Packet &packet, BYTE header[13])
    {
        const DWORD size = (DWORD)packet.data.size();
        const unsigned long long captured = packet.captureMs > 0 ? (unsigned long long)(packet.captureMs + 0.5) : 0ULL;
        header[0] = packet.key ? 1 : 0;
        header[1] = (BYTE)((size >> 24) & 0xFF);
        header[2] = (BYTE)((size >> 16) & 0xFF);
        header[3] = (BYTE)((size >> 8) & 0xFF);
        header[4] = (BYTE)(size & 0xFF);
        for (int byte = 0; byte < 8; byte++)
            header[5 + byte] = (BYTE)((captured >> (56 - byte * 8)) & 0xFF);
    }

    static bool SendPackets(SOCKET s, const std::vector<std::shared_ptr<Packet>> &packets)
    {
        for (const auto &packet : packets)
        {
            BYTE header[13];
            FillHeader(*packet, header);
            WSABUF buffers[2] = { { 13, (char *)header }, { (ULONG)packet->data.size(), (char *)packet->data.data() } };
            DWORD sent = 0;
            if (WSASend(s, buffers, 2, &sent, 0, nullptr, nullptr) != 0 || sent != (DWORD)(13 + packet->data.size()))
                return false;
        }
        return true;
    }

    void SendLoop()
    {
        for (;;)
        {
            std::shared_ptr<Packet> packet;
            {
                std::unique_lock<std::mutex> lock(slotLock_);
                frameCv_.wait(lock, [this] { return hasFrame_; });
                packet = read_;
                hasFrame_ = false;
            }
            if (!packet) continue;
            BYTE header[13];
            const DWORD size = (DWORD)packet->data.size();
            FillHeader(*packet, header);
            std::lock_guard<std::mutex> guard(clientsLock_);
            const double sendStart = CaptureEpochMs(NowMs());
            for (size_t i = 0; i < clients_.size();)
            {
                SOCKET s = clients_[i];
                WSABUF buffers[2] = { { 13, (char *)header }, { (ULONG)size, (char *)packet->data.data() } };
                DWORD sent = 0;
                int rc = WSASend(s, buffers, 2, &sent, 0, nullptr, nullptr);
                if (rc != 0 || sent != (DWORD)(13 + size))
                {
                    closesocket(s);
                    clients_.erase(clients_.begin() + i);
                    g_rawDropped++;
                    continue;
                }
                i++;
            }
            if (++rawSendCount_ % 30 == 0)
            {
                const double done = CaptureEpochMs(NowMs());
                Log("raw send queued=%.1f transfer=%.1f", sendStart - packet->captureMs, done - sendStart);
            }
        }
    }

    void DropClients()
    {
        std::lock_guard<std::mutex> guard(clientsLock_);
        for (SOCKET s : clients_) closesocket(s);
        clients_.clear();
    }

    std::mutex clientsLock_;
    std::vector<SOCKET> clients_;
    std::mutex slotLock_;
    std::condition_variable frameCv_;
    std::shared_ptr<Packet> write_, read_;
    bool hasFrame_ = false;
    // 补发上限：两秒 GOP 在 30 fps 下六十帧，留一倍余量；超过上限就等下一个关键帧。
    static constexpr size_t kMaxGopPackets = 120;
    static constexpr size_t kMaxGopBytes = 8 << 20;
    std::mutex gopLock_;
    std::deque<std::shared_ptr<Packet>> gop_;
    size_t gopBytes_ = 0;
    bool gopStarted_ = false;
    long long rawSendCount_ = 0;
};

static RawFramePump g_rawPump;

static void PushRawPacket(const BYTE *payload, int size, bool key, double captureEpochMs)
{
    g_rawPump.PushPacket(payload, (size_t)size, key, captureEpochMs);
}

// ---------------------------------------------------------------- GPU 零拷贝 H.264
// WGC 的 BGRA 纹理先拷进自建纹理，再由 ID3D11VideoProcessor 转 NV12；
// NV12 纹理用 MFCreateDXGISurfaceBuffer 包成 IMFSample 交给硬件 MFT。
// 采集线程只做 CopyResource，编码线程按 latest-frame 取帧，队列满时丢旧帧。
static std::atomic<long long> g_gpuEncUs{ 0 }, g_gpuConvertUs{ 0 }, g_gpuInputUs{ 0 }, g_gpuOutputUs{ 0 };
static std::atomic<long long> g_gpuCopyUs{ 0 }, g_gpuQueueUs{ 0 };
static std::atomic<long long> g_gpuFrames{ 0 }, g_gpuDrops{ 0 };

static void BroadcastAccessUnit(const BYTE *data, size_t size, double encMs, Codec codec, int keyHint, double captureEpochMs);

// GPU 编码编排：负责 D3D11 VideoProcessor 颜色转换、槽位排队和编码线程，编码本身交给后端实现。
class GpuEncoder
{
public:
    GpuEncoder()
        : nvEnc_(CreateNvEncEncoder()), vplEnc_(CreateVplEncoder()), amfEnc_(CreateAmfEncoder()), mftEnc_(CreateMftEncoder()) {}
    ~GpuEncoder() { Stop(); }

    bool Start(ID3D11Device *device, ID3D11DeviceContext *context, int captureWidth, int captureHeight,
               int outWidth, int outHeight, int fps, int bitrate, Codec codec)
    {
        codec_ = codec;
        device_ = device;
        context_ = context;
        inWidth_ = captureWidth;
        inHeight_ = captureHeight;
        outWidth_ = outWidth;
        outHeight_ = outHeight;
        bitrate_ = bitrate;
        width_ = outWidth > 0 ? outWidth : captureWidth;
        height_ = outHeight > 0 ? outHeight : captureHeight;
        fps_ = fps > 0 ? fps : 30;
        if (!device_ || !context_ || inWidth_ <= 0 || inHeight_ <= 0 || width_ <= 0 || height_ <= 0)
            return Fail("invalid device or size");

        winrt::com_ptr<IDXGIDevice> dxgi;
        if (FAILED(device_->QueryInterface(IID_PPV_ARGS(dxgi.put())))) return Fail("IDXGIDevice unavailable");
        UINT resetToken = 0;
        if (FAILED(MFCreateDXGIDeviceManager(&resetToken, manager_.put()))) return Fail("MFCreateDXGIDeviceManager failed");
        if (FAILED(manager_->ResetDevice(dxgi.get(), resetToken))) return Fail("ResetDevice failed");

        EncoderParams params;
        params.device = device_;
        params.context = context_;
        params.deviceManager = manager_.get();
        params.width = width_;
        params.height = height_;
        params.fps = fps_;
        params.bitrate = bitrate_;
        params.codec = codec_;
        // 后端在创建纹理前定下来：VPL 的编码表面按 16 像素对齐，槽位 NV12 纹理要按对齐后的尺寸建。
        if (nvEnc_->Start(params)) { backend_ = BackendKind::Nvenc; active_ = nvEnc_.get(); }
        else if (vplEnc_->Start(params)) { backend_ = BackendKind::Vpl; active_ = vplEnc_.get(); }
        else if (amfEnc_->Start(params)) { backend_ = BackendKind::Amf; active_ = amfEnc_.get(); }
        encWidth_ = width_;
        encHeight_ = height_;
        if (backend_ == BackendKind::Vpl || backend_ == BackendKind::Amf)
        {
            encWidth_ = active_->FrameWidth();
            encHeight_ = active_->FrameHeight();
        }

        if (!CreateProcessor()) return false;
        if (!CreateSlots()) return false;

        if (backend_ == BackendKind::Nvenc)
        {
            bool registered = true;
            for (int i = 0; i < kSlots; i++)
            {
                if (!nvEnc_->RegisterTexture(slots_[i].nv12.get(), &slots_[i].nvencResource))
                {
                    registered = false;
                    break;
                }
            }
            if (!registered) { nvEnc_->Stop(); backend_ = BackendKind::Mft; active_ = nullptr; }
        }
        // MFT 只有 H.264 编码器；HEVC/AV1 在没有 GPU 后端时交给调用方回退 ffmpeg。
        if (backend_ == BackendKind::Mft && codec_ != Codec::H264) return Fail("no gpu encoder and no MFT for this codec");
        if (backend_ == BackendKind::Mft)
        {
            if (!mftEnc_->Start(params))
            {
                snprintf(lastError_, sizeof(lastError_), "%s", mftEnc_->LastError());
                return false;
            }
            active_ = mftEnc_.get();
        }

        running_ = true;
        thread_ = std::thread(&GpuEncoder::ThreadMain, this);
        return true;
    }

    /**
     * 采集尺寸变化时重建编码器。Stop 会置 stopping_，Start 不会清，所以这里显式复位；
     * 后端选择也要清，否则 encWidth_ 会沿用上一轮 VPL/AMF 的对齐尺寸。
     */
    bool Restart(int captureWidth, int captureHeight)
    {
        ID3D11Device *device = device_;
        ID3D11DeviceContext *context = context_;
        const int outWidth = outWidth_, outHeight = outHeight_;
        const int fps = fps_, bitrate = bitrate_;
        const Codec codec = codec_;
        Stop();
        stopping_ = false;
        backend_ = BackendKind::Mft;
        active_ = nullptr;
        encWidth_ = encHeight_ = 0;
        {
            std::lock_guard<std::mutex> guard(queueLock_);
            pending_ = -1;
            for (auto &slot : slots_) slot.inFlight = false;
        }
        return Start(device, context, captureWidth, captureHeight, outWidth, outHeight, fps, bitrate, codec);
    }

    void Stop()
    {
        if (stopping_.exchange(true)) return;
        queueCv_.notify_all();
        if (thread_.joinable()) thread_.join();
        nvEnc_->Stop();
        vplEnc_->Stop();
        amfEnc_->Stop();
        mftEnc_->Stop();
        running_ = false;
    }

    bool Alive() const { return running_ && !stopping_; }
    const char *LastError() const { return lastError_; }
    const char *Backend() const
    {
        switch (backend_)
        {
        case BackendKind::Nvenc: return "nvenc";
        case BackendKind::Vpl: return "vpl";
        case BackendKind::Amf: return "amf";
        default: return "mft";
        }
    }

    // 卡住时 stats 线程只打印到最近一阶段，定位是拷贝、转换还是编码。
    const char *StageName() const
    {
        switch (stage_.load())
        {
        case 1: return "copy";
        case 2: return "convert";
        case 3: return "encode";
        case 4: return "broadcast";
        default: return "idle";
        }
    }

    double StageMs() const
    {
        double at = stageAt_.load();
        return at > 0 ? NowMs() - at : 0;
    }

    // 在 WGC 回调线程调用。只做一次 GPU 拷贝，真正的颜色转换和编码在编码线程。
    void Submit(ID3D11Texture2D *texture, double captureQpcMs)
    {
        if (!running_ || stopping_) return;
        std::lock_guard<std::mutex> guard(queueLock_);
        int slot = pending_;
        if (slot >= 0)
        {
            // 上一帧还没被编码线程取走，直接用新帧覆盖，旧帧丢弃。
            g_gpuDrops++;
        }
        else
        {
            for (int i = 0; i < kSlots; i++)
            {
                if (!slots_[i].inFlight) { slot = i; break; }
            }
            if (slot < 0) { g_gpuDrops++; return; }
        }
        SetStage(1);
        double copyStart = NowMs();
        context_->CopyResource(slots_[slot].bgra.get(), texture);
        double copyEnd = NowMs();
        SetStage(0);
        g_gpuCopyUs += (long long)((copyEnd - copyStart) * 1000);
        g_gpuQueueUs += (long long)((copyEnd - captureQpcMs) * 1000);
        slots_[slot].submittedAt = copyEnd;
        slots_[slot].captureEpochMs = captureQpcMs + g_qpcToEpochMs;
        pending_ = slot;
        queueCv_.notify_one();
    }

private:
    enum class BackendKind { Nvenc, Vpl, Amf, Mft };
    static constexpr int kSlots = 3;

    std::unique_ptr<INvencEncoder> nvEnc_;
    std::unique_ptr<IVideoEncoder> vplEnc_;
    std::unique_ptr<IVideoEncoder> amfEnc_;
    std::unique_ptr<IVideoEncoder> mftEnc_;
    BackendKind backend_ = BackendKind::Mft;
    IVideoEncoder *active_ = nullptr;
    Codec codec_ = Codec::H264;
    int encWidth_ = 0, encHeight_ = 0;
    std::atomic<int> stage_{ 0 };
    std::atomic<double> stageAt_{ 0 };

    void SetStage(int stage)
    {
        stage_ = stage;
        stageAt_ = NowMs();
    }

    struct Slot
    {
        winrt::com_ptr<ID3D11Texture2D> bgra;
        winrt::com_ptr<ID3D11Texture2D> nv12;
        winrt::com_ptr<ID3D11VideoProcessorInputView> inputView;
        winrt::com_ptr<ID3D11VideoProcessorOutputView> outputView;
        winrt::com_ptr<IMFSample> sample;
        void *nvencResource = nullptr;
        double submittedAt = 0;
        // 这一帧被采集到的墙钟毫秒；随访问单元一起发给观看端。
        double captureEpochMs = 0;
        bool inFlight = false;
    };

    bool Fail(const char *what, HRESULT hr = 0)
    {
        if (hr)
            snprintf(lastError_, sizeof(lastError_), "%s (0x%08lX)", what, (unsigned long)hr);
        else
            snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("gpu %s", lastError_);
        return false;
    }

    void SetError(const char *what, HRESULT hr = 0)
    {
        if (hr)
            snprintf(lastError_, sizeof(lastError_), "%s (0x%08lX)", what, (unsigned long)hr);
        else
            snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("gpu %s", lastError_);
    }

    bool CreateProcessor()
    {
        HRESULT hr = device_->QueryInterface(IID_PPV_ARGS(videoDevice_.put()));
        if (FAILED(hr)) return Fail("ID3D11VideoDevice unavailable", hr);
        hr = context_->QueryInterface(IID_PPV_ARGS(videoContext_.put()));
        if (FAILED(hr)) return Fail("ID3D11VideoContext unavailable", hr);
        D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc = {};
        desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        desc.InputWidth = (UINT)inWidth_;
        desc.InputHeight = (UINT)inHeight_;
        desc.OutputWidth = (UINT)encWidth_;
        desc.OutputHeight = (UINT)encHeight_;
        desc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
        hr = videoDevice_->CreateVideoProcessorEnumerator(&desc, enumerator_.put());
        if (FAILED(hr)) return Fail("CreateVideoProcessorEnumerator failed", hr);
        hr = videoDevice_->CreateVideoProcessor(enumerator_.get(), 0, processor_.put());
        if (FAILED(hr)) return Fail("CreateVideoProcessor failed", hr);

        D3D11_VIDEO_PROCESSOR_COLOR_SPACE inputColor = {};
        inputColor.Usage = 0;
        inputColor.RGB_Range = 0;
        inputColor.YCbCr_Matrix = 1;
        inputColor.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE outputColor = {};
        outputColor.Usage = 0;
        outputColor.RGB_Range = 0;
        outputColor.YCbCr_Matrix = 1;
        outputColor.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
        videoContext_->VideoProcessorSetStreamColorSpace(processor_.get(), 0, &inputColor);
        videoContext_->VideoProcessorSetOutputColorSpace(processor_.get(), &outputColor);
        videoContext_->VideoProcessorSetStreamFrameFormat(processor_.get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
        if (encWidth_ != width_ || encHeight_ != height_)
        {
            // 编码表面按 16 像素对齐，多出的边留空，由编码器的 CropW/CropH 裁掉。
            RECT target = { 0, 0, width_, height_ };
            videoContext_->VideoProcessorSetOutputTargetRect(processor_.get(), TRUE, &target);
        }
        return true;
    }

    bool CreateSlots()
    {
        for (int i = 0; i < kSlots; i++)
        {
            D3D11_TEXTURE2D_DESC desc = {};
            desc.Width = (UINT)inWidth_;
            desc.Height = (UINT)inHeight_;
            desc.MipLevels = 1;
            desc.ArraySize = 1;
            desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            desc.SampleDesc.Count = 1;
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.BindFlags = D3D11_BIND_RENDER_TARGET;
            HRESULT hr = device_->CreateTexture2D(&desc, nullptr, slots_[i].bgra.put());
            if (FAILED(hr)) return Fail("Create BGRA texture failed", hr);

            D3D11_TEXTURE2D_DESC nv12 = desc;
            nv12.Width = (UINT)encWidth_;
            nv12.Height = (UINT)encHeight_;
            nv12.Format = DXGI_FORMAT_NV12;
            nv12.BindFlags = D3D11_BIND_RENDER_TARGET;
            hr = device_->CreateTexture2D(&nv12, nullptr, slots_[i].nv12.put());
            if (FAILED(hr)) return Fail("Create NV12 texture failed", hr);

            D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inputDesc = {};
            inputDesc.FourCC = 0;
            inputDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
            inputDesc.Texture2D.MipSlice = 0;
            inputDesc.Texture2D.ArraySlice = 0;
            hr = videoDevice_->CreateVideoProcessorInputView(slots_[i].bgra.get(), enumerator_.get(), &inputDesc, slots_[i].inputView.put());
            if (FAILED(hr)) return Fail("CreateVideoProcessorInputView failed", hr);

            D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC outputDesc = {};
            outputDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
            outputDesc.Texture2D.MipSlice = 0;
            hr = videoDevice_->CreateVideoProcessorOutputView(slots_[i].nv12.get(), enumerator_.get(), &outputDesc, slots_[i].outputView.put());
            if (FAILED(hr)) return Fail("CreateVideoProcessorOutputView failed", hr);

            winrt::com_ptr<IMFMediaBuffer> mediaBuffer;
            hr = MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), slots_[i].nv12.get(), 0, FALSE, mediaBuffer.put());
            if (FAILED(hr)) return Fail("MFCreateDXGISurfaceBuffer failed", hr);
            hr = MFCreateSample(slots_[i].sample.put());
            if (FAILED(hr)) return Fail("MFCreateSample failed", hr);
            hr = slots_[i].sample->AddBuffer(mediaBuffer.get());
            if (FAILED(hr)) return Fail("AddBuffer failed", hr);
        }
        return true;
    }

    void ThreadMain()
    {
        // Video MMCSS 让编码线程在桌面繁忙时仍按媒体周期被调度；退出时归还。
        DWORD taskIndex = 0;
        HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Video", &taskIndex);
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        for (;;)
        {
            int slot = -1;
            {
                std::unique_lock<std::mutex> lock(queueLock_);
                queueCv_.wait(lock, [&] { return stopping_ || pending_ >= 0; });
                if (stopping_) break;
                slot = pending_;
                pending_ = -1;
                slots_[slot].inFlight = true;
            }
            bool ok = EncodeSlot(slot);
            {
                std::lock_guard<std::mutex> guard(queueLock_);
                slots_[slot].inFlight = false;
            }
            queueCv_.notify_all();
            if (!ok)
            {
                running_ = false;
                break;
            }
        }
        if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    }

    bool EncodeSlot(int slot)
    {
        const bool mft = backend_ == BackendKind::Mft;
        D3D11_VIDEO_PROCESSOR_STREAM stream = {};
        stream.Enable = TRUE;
        stream.OutputIndex = 0;
        stream.InputFrameOrField = 0;
        stream.pInputSurface = slots_[slot].inputView.get();
        if (!mft) SetStage(2);
        double convertStart = NowMs();
        HRESULT hr = videoContext_->VideoProcessorBlt(processor_.get(), slots_[slot].outputView.get(), 0, 1, &stream);
        double convertEnd = NowMs();
        if (!mft) SetStage(0);
        if (FAILED(hr)) { SetError("VideoProcessorBlt failed", hr); return false; }
        g_gpuConvertUs += (long long)((convertEnd - convertStart) * 1000);

        EncoderFrame frame;
        frame.texture = slots_[slot].nv12.get();
        frame.registeredResource = slots_[slot].nvencResource;
        frame.sample = slots_[slot].sample.get();
        frame.forceKeyframe = mft ? false : g_keyframeRequested.exchange(false);
        frame.cancel = &stopping_;
        EncoderTimings timings;
        frame.timings = &timings;

        std::vector<BYTE> packet;
        bool keyframe = false;
        SetStage(3);
        EncodeStatus status = active_->Encode(frame, packet, keyframe);
        SetStage(0);
        if (status == EncodeStatus::Failed)
        {
            // NVENC 与 MFT 的失败已在实现里写过日志，VPL/AMF 由这里带出错误原因。
            if (backend_ == BackendKind::Vpl || backend_ == BackendKind::Amf) SetError(active_->LastError());
            return false;
        }
        if (status == EncodeStatus::Dropped) { g_gpuDrops++; return true; }
        g_gpuInputUs += timings.mapUs + timings.encodeUs + timings.inputUs;
        g_gpuOutputUs += timings.lockUs + timings.outputUs;
        g_gpuFrames++;
        double encMs = NowMs() - slots_[slot].submittedAt;
        g_gpuEncUs += (long long)(encMs * 1000);
        if (!packet.empty())
        {
            SetStage(4);
            BroadcastAccessUnit(packet.data(), packet.size(), encMs, codec_, mft ? -1 : (keyframe ? 1 : 0), slots_[slot].captureEpochMs);
            SetStage(0);
        }
        return true;
    }

    ID3D11Device *device_ = nullptr;
    ID3D11DeviceContext *context_ = nullptr;
    winrt::com_ptr<ID3D11VideoDevice> videoDevice_;
    winrt::com_ptr<ID3D11VideoContext> videoContext_;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> enumerator_;
    winrt::com_ptr<ID3D11VideoProcessor> processor_;
    winrt::com_ptr<IMFDXGIDeviceManager> manager_;
    Slot slots_[kSlots];
    int inWidth_ = 0, inHeight_ = 0, outWidth_ = 0, outHeight_ = 0, width_ = 0, height_ = 0, fps_ = 30, bitrate_ = 0;
    std::thread thread_;
    std::mutex queueLock_;
    std::condition_variable queueCv_;
    int pending_ = -1;
    std::atomic<bool> running_{ false }, stopping_{ false };
    char lastError_[256] = "unknown";
};

// Annex-B 输出按现有协议切出访问单元；AV1 是 OBU 流，NVENC 每次 lock 就是一帧，整包发。
// keyHint 为 -1 时靠 NAL 类型判断关键帧，0/1 表示编码器已经给出答案。
static void BroadcastAccessUnit(const BYTE *data, size_t size, double encMs, Codec codec, int keyHint, double captureEpochMs)
{
    std::vector<BYTE> buffer(data, data + size);
    size_t usable = size;
    bool key = keyHint == 1;
    if (codec != Codec::Av1)
    {
        auto spans = SplitNals(buffer, codec);
        if (spans.empty()) return;
        usable = spans.back().end;
        if (!IsVcl(codec, spans.back().type)) usable = spans.back().begin;
        if (usable == 0) return;
        if (keyHint < 0)
        {
            key = false;
            for (auto &span : spans) if (IsKeyNal(codec, span.type)) { key = true; break; }
        }
    }
    long long seq = g_outSeq++;
    if (seq < 5 || (seq % 30) == 0)
        Log("out seq=%lld enc_ms=%.1f key=%d size=%zu codec=%s gpu=1", seq, encMs, (int)key, usable, CodecTag(codec));
    Broadcast(buffer.data(), (int)usable, key, captureEpochMs);
}

// ---------------------------------------------------------------- 能力探测
// --probe 只读枚举：DXGI 适配器、NVENC 真正支持的编码器与上限、其它后端运行时是否在位。
// 不进入抓帧与出流，因此可以单独跑在任何会话里，也允许省略 --ffmpeg。
static std::string Narrow(const wchar_t *text)
{
    int size = WideCharToMultiByte(CP_UTF8, 0, text, -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return std::string();
    std::string out((size_t)size - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, text, -1, out.data(), size, nullptr, nullptr);
    return out;
}

static UINT AdapterVendor(IDXGIAdapter1 *adapter)
{
    DXGI_ADAPTER_DESC1 desc = {};
    if (adapter == nullptr || FAILED(adapter->GetDesc1(&desc))) return 0;
    return desc.VendorId;
}

static std::string AdapterName(IDXGIAdapter1 *adapter)
{
    DXGI_ADAPTER_DESC1 desc = {};
    if (adapter == nullptr || FAILED(adapter->GetDesc1(&desc))) return std::string();
    return Narrow(desc.Description);
}

/** 找驱动当前显示器的适配器；多 GPU 机器上抓帧和编码要落在一块卡上。 */
static com_ptr<IDXGIAdapter1> FindAdapterForMonitor(HMONITOR monitor, UINT *index = nullptr)
{
    com_ptr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())))) return {};
    for (UINT adapterIndex = 0;; ++adapterIndex)
    {
        com_ptr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(adapterIndex, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
        for (UINT outputIndex = 0;; ++outputIndex)
        {
            com_ptr<IDXGIOutput> output;
            if (adapter->EnumOutputs(outputIndex, output.put()) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_OUTPUT_DESC desc = {};
            if (SUCCEEDED(output->GetDesc(&desc)) && desc.AttachedToDesktop && desc.Monitor == monitor)
            {
                if (index != nullptr) *index = adapterIndex;
                return adapter;
            }
        }
    }
    return {};
}

static com_ptr<IDXGIAdapter1> FindAdapterByVendor(UINT vendorId, UINT *index = nullptr)
{
    com_ptr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())))) return {};
    for (UINT adapterIndex = 0;; ++adapterIndex)
    {
        com_ptr<IDXGIAdapter1> adapter;
        if (factory->EnumAdapters1(adapterIndex, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
        DXGI_ADAPTER_DESC1 desc = {};
        if (FAILED(adapter->GetDesc1(&desc))) continue;
        if (desc.VendorId != vendorId || (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0) continue;
        if (index != nullptr) *index = adapterIndex;
        return adapter;
    }
    return {};
}

/** 编码器后端对应的显卡厂商；认不出时返回 0，表示按显示器适配器走。 */
static UINT VendorForEncoder(const std::string &encoder)
{
    if (encoder.size() >= 6 && encoder.compare(encoder.size() - 6, 6, "_nvenc") == 0) return 0x10DE;
    if (encoder.size() >= 4 && encoder.compare(encoder.size() - 4, 4, "_qsv") == 0) return 0x8086;
    if (encoder.size() >= 4 && encoder.compare(encoder.size() - 4, 4, "_amf") == 0) return 0x1002;
    return 0;
}

static std::string JsonString(const std::string &text)
{
    std::string out = "\"";
    for (char ch : text)
    {
        if (ch == '"' || ch == '\\') { out += '\\'; out += ch; }
        else if ((unsigned char)ch < 0x20) { char buffer[8]; snprintf(buffer, sizeof(buffer), "\\u%04x", (unsigned char)ch); out += buffer; }
        else out += ch;
    }
    out += '"';
    return out;
}

// 只在系统目录里找运行时：GetModuleFileName 对 LOAD_LIBRARY_AS_DATAFILE 载入的模块返回失败，
// 按路径查文件才不会把「在位」误判成「缺失」。
static std::string ModulePathIfPresent(const wchar_t *name)
{
    wchar_t root[MAX_PATH] = {};
    if (GetSystemDirectoryW(root, MAX_PATH) == 0) return std::string();
    std::wstring base(root);
    // GetSystemDirectory 给的是 System32；32 位运行时同名的副本放在 SysWOW64。
    base.resize(base.find_last_of(L'\\'));
    const wchar_t *directories[] = { L"System32", L"SysWOW64" };
    for (const wchar_t *directory : directories)
    {
        std::wstring path = base + L"\\" + directory + L"\\" + name;
        if (GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES) return Narrow(path.c_str());
    }
    return std::string();
}

struct ProbeCodec
{
    const char *id;
    const GUID *guid;
};

static int QueryNvencCaps(void *encoder, const NV_ENCODE_API_FUNCTION_LIST *functions,
                          const GUID &codec, NV_ENC_CAPS caps)
{
    NV_ENC_CAPS_PARAM param = {};
    param.version = NV_ENC_CAPS_PARAM_VER;
    param.capsToQuery = caps;
    int value = 0;
    if (functions->nvEncGetEncodeCaps(encoder, codec, &param, &value) != NV_ENC_SUCCESS) return -1;
    return value;
}

static std::string ProbeNvencCodecs(ID3D11Device *device, std::string &apiVersion, int &apiVersionRaw, std::string &reason)
{
    HMODULE module = LoadLibraryW(L"nvEncodeAPI64.dll");
    if (!module) { reason = "runtime-missing"; return "[]"; }
    auto create = reinterpret_cast<decltype(&NvEncodeAPICreateInstance)>(GetProcAddress(module, "NvEncodeAPICreateInstance"));
    auto maxVersion = reinterpret_cast<NVENCSTATUS(NVENCAPI *)(uint32_t *)>(GetProcAddress(module, "NvEncodeAPIGetMaxSupportedVersion"));
    if (!create) { reason = "entrypoint-missing"; FreeLibrary(module); return "[]"; }
    uint32_t supported = 0;
    // 驱动按 0x0XY 编码返回：高半字节主版本，低半字节次版本。
    if (maxVersion && maxVersion(&supported) == NV_ENC_SUCCESS)
    {
        apiVersion = std::to_string((supported >> 4) & 0xF) + "." + std::to_string(supported & 0xF);
        apiVersionRaw = (int)supported;
    }
    if (device == nullptr) { reason = "no-direct3d-device"; FreeLibrary(module); return "[]"; }

    NV_ENCODE_API_FUNCTION_LIST functions = {};
    functions.version = NV_ENCODE_API_FUNCTION_LIST_VER;
    if (create(&functions) != NV_ENC_SUCCESS) { reason = "create-instance-failed"; FreeLibrary(module); return "[]"; }

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = {};
    open.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
    open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
    open.device = device;
    open.apiVersion = NVENCAPI_VERSION;
    void *encoder = nullptr;
    NVENCSTATUS status = functions.nvEncOpenEncodeSessionEx(&open, &encoder);
    if (status != NV_ENC_SUCCESS) { reason = "open-session-failed"; FreeLibrary(module); return "[]"; }

    uint32_t count = 0;
    std::string codecs = "[";
    if (functions.nvEncGetEncodeGUIDCount(encoder, &count) == NV_ENC_SUCCESS && count > 0)
    {
        std::vector<GUID> guids(count);
        uint32_t filled = 0;
        if (functions.nvEncGetEncodeGUIDs(encoder, guids.data(), count, &filled) == NV_ENC_SUCCESS)
        {
            const ProbeCodec known[] = {
                { "h264", &NV_ENC_CODEC_H264_GUID },
                { "hevc", &NV_ENC_CODEC_HEVC_GUID },
                { "av1", &NV_ENC_CODEC_AV1_GUID },
            };
            bool first = true;
            for (uint32_t index = 0; index < filled; ++index)
            {
                for (const ProbeCodec &entry : known)
                {
                    if (!IsEqualGUID(guids[index], *entry.guid)) continue;
                    if (!first) codecs += ",";
                    first = false;
                    codecs += std::string("{\"id\":") + JsonString(entry.id) +
                        ",\"maxWidth\":" + std::to_string(QueryNvencCaps(encoder, &functions, guids[index], NV_ENC_CAPS_WIDTH_MAX)) +
                        ",\"maxHeight\":" + std::to_string(QueryNvencCaps(encoder, &functions, guids[index], NV_ENC_CAPS_HEIGHT_MAX)) +
                        ",\"tenBit\":" + std::to_string(QueryNvencCaps(encoder, &functions, guids[index], NV_ENC_CAPS_SUPPORT_10BIT_ENCODE)) +
                        ",\"yuv444\":" + std::to_string(QueryNvencCaps(encoder, &functions, guids[index], NV_ENC_CAPS_SUPPORT_YUV444_ENCODE)) +
                        ",\"lookahead\":" + std::to_string(QueryNvencCaps(encoder, &functions, guids[index], NV_ENC_CAPS_SUPPORT_LOOKAHEAD)) +
                        "}";
                }
            }
        }
    }
    codecs += "]";
    functions.nvEncDestroyEncoder(encoder);
    FreeLibrary(module);
    return codecs;
}

// 用真实的会话与 Init 逐档探测 oneVPL 能力；probe 只打印一行 JSON，期间静音日志。
static std::string ProbeVplCodecs(ID3D11Device *device, ID3D11DeviceContext *context, std::string &reason)
{
    struct Entry { const char *name; Codec codec; };
    static const Entry entries[] = { { "h264", Codec::H264 }, { "hevc", Codec::Hevc }, { "av1", Codec::Av1 } };
    std::string codecs = "[";
    int found = 0;
    for (const Entry &entry : entries)
    {
        auto encoder = CreateVplEncoder();
        EncoderParams params;
        params.device = device;
        params.context = context;
        params.width = 640;
        params.height = 480;
        params.fps = 30;
        params.bitrate = 1000000;
        params.codec = entry.codec;
        if (encoder->Start(params))
        {
            if (found++ > 0) codecs += ",";
            codecs += JsonString(entry.name);
            encoder->Stop();
        }
        else if (reason.empty())
        {
            reason = encoder->LastError();
        }
    }
    codecs += "]";
    return codecs;
}

static std::string ProbeAmfCodecs(ID3D11Device *device, std::string &reason)
{
    struct Entry { const char *name; Codec codec; };
    static const Entry entries[] = { { "h264", Codec::H264 }, { "hevc", Codec::Hevc }, { "av1", Codec::Av1 } };
    std::string codecs = "[";
    int found = 0;
    for (const Entry &entry : entries)
    {
        auto encoder = CreateAmfEncoder();
        EncoderParams params;
        params.device = device;
        params.width = 640;
        params.height = 480;
        params.fps = 30;
        params.bitrate = 1000000;
        params.codec = entry.codec;
        if (encoder->Start(params))
        {
            if (found++ > 0) codecs += ",";
            codecs += JsonString(entry.name);
            encoder->Stop();
        }
        else if (reason.empty())
        {
            reason = encoder->LastError();
        }
    }
    codecs += "]";
    return codecs;
}

static int PrintProbe()
{
    g_quiet = true;
    HMONITOR primaryMonitor = MonitorFromWindow(GetDesktopWindow(), MONITOR_DEFAULTTOPRIMARY);
    std::string adapters = "[";
    std::string outputs = "[";
    com_ptr<IDXGIFactory1> factory;
    bool firstAdapter = true;
    bool firstOutput = true;
    UINT primaryAdapterIndex = 0;
    com_ptr<IDXGIAdapter1> primaryAdapter;
    if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(factory.put()))))
    {
        for (UINT index = 0;; ++index)
        {
            com_ptr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(index, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_ADAPTER_DESC1 desc = {};
            if (FAILED(adapter->GetDesc1(&desc))) continue;
            std::string name = Narrow(desc.Description);
            if (!firstAdapter) adapters += ",";
            firstAdapter = false;
            char luid[32];
            snprintf(luid, sizeof(luid), "%08lx%08lx", (unsigned long)desc.AdapterLuid.HighPart, (unsigned long)desc.AdapterLuid.LowPart);
            adapters += std::string("{\"index\":") + std::to_string(index) +
                ",\"name\":" + JsonString(name) +
                ",\"vendorId\":" + std::to_string(desc.VendorId) +
                ",\"luid\":" + JsonString(luid) +
                ",\"dedicatedVideoMemory\":" + std::to_string((unsigned long long)desc.DedicatedVideoMemory) +
                ",\"software\":" + ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) ? "true" : "false") +
                "}";
            for (UINT outputIndex = 0;; ++outputIndex)
            {
                com_ptr<IDXGIOutput> output;
                if (adapter->EnumOutputs(outputIndex, output.put()) == DXGI_ERROR_NOT_FOUND) break;
                DXGI_OUTPUT_DESC outputDesc = {};
                if (FAILED(output->GetDesc(&outputDesc))) continue;
                if (!firstOutput) outputs += ",";
                firstOutput = false;
                char monitorText[32];
                snprintf(monitorText, sizeof(monitorText), "%p", outputDesc.Monitor);
                outputs += std::string("{\"adapterIndex\":") + std::to_string(index) +
                    ",\"outputIndex\":" + std::to_string(outputIndex) +
                    ",\"deviceName\":" + JsonString(Narrow(outputDesc.DeviceName)) +
                    ",\"monitor\":" + JsonString(monitorText) +
                    ",\"desktop\":" + (outputDesc.AttachedToDesktop ? "true" : "false") +
                    ",\"primary\":" + (outputDesc.Monitor == primaryMonitor ? "true" : "false") +
                    "}";
                if (outputDesc.Monitor == primaryMonitor && primaryAdapter == nullptr)
                {
                    primaryAdapter = adapter;
                    primaryAdapterIndex = index;
                }
            }
        }
    }
    adapters += "]";
    outputs += "]";

    // 探测设备优先用主显示器所在适配器；它不带 NVENC 时再退 NVIDIA，保证 NVENC 能力仍可枚举。
    com_ptr<IDXGIAdapter1> chosen;
    std::string chosenName;
    if (primaryAdapter != nullptr && AdapterVendor(primaryAdapter.get()) == 0x10DE) chosen = primaryAdapter;
    else
    {
        chosen = FindAdapterByVendor(0x10DE);
        if (chosen == nullptr) chosen = primaryAdapter;
    }
    if (chosen != nullptr) chosenName = AdapterName(chosen.get());

    std::string d3d11 = "{\"device\":false}";
    ID3D11Device *device = nullptr;
    ID3D11DeviceContext *context = nullptr;
    if (chosen != nullptr)
    {
        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        D3D_FEATURE_LEVEL reached = D3D_FEATURE_LEVEL_11_0;
        HRESULT hr = D3D11CreateDevice(chosen.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                       levels, ARRAYSIZE(levels), D3D11_SDK_VERSION, &device, &reached, &context);
        char featureLevel[16];
        snprintf(featureLevel, sizeof(featureLevel), "0x%04X", (unsigned)reached);
        d3d11 = std::string("{\"device\":") + (SUCCEEDED(hr) ? "true" : "false") +
            ",\"hr\":" + JsonString([hr] { char text[16]; snprintf(text, sizeof(text), "0x%08lX", (unsigned long)hr); return std::string(text); }()) +
            ",\"featureLevel\":" + JsonString(SUCCEEDED(hr) ? featureLevel : "") +
            ",\"adapter\":" + JsonString(chosenName) + "}";
    }

    std::string nvencReason;
    std::string nvencApi;
    int nvencApiRaw = 0;
    std::string nvencCodecs = ProbeNvencCodecs(device, nvencApi, nvencApiRaw, nvencReason);
    if (context != nullptr) context->Release();
    if (device != nullptr) device->Release();

    // oneVPL 只在 Intel 适配器上可用，探测设备要单独建在那块适配器上。
    std::string vplReason;
    std::string vplCodecs = "[]";
    com_ptr<IDXGIAdapter1> vplAdapter = FindAdapterByVendor(0x8086);
    if (vplAdapter == nullptr)
    {
        vplReason = "no-intel-adapter";
    }
    else
    {
        const D3D_FEATURE_LEVEL vplLevels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        D3D_FEATURE_LEVEL vplReached = D3D_FEATURE_LEVEL_11_0;
        ID3D11Device *vplDevice = nullptr;
        ID3D11DeviceContext *vplContext = nullptr;
        HRESULT vplHr = D3D11CreateDevice(vplAdapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                          vplLevels, ARRAYSIZE(vplLevels), D3D11_SDK_VERSION, &vplDevice, &vplReached, &vplContext);
        if (FAILED(vplHr))
        {
            vplReason = "d3d11-video-device-failed";
        }
        else
        {
            com_ptr<ID3D10Multithread> multithread;
            if (SUCCEEDED(vplContext->QueryInterface(IID_PPV_ARGS(multithread.put())))) multithread->SetMultithreadProtected(TRUE);
            vplCodecs = ProbeVplCodecs(vplDevice, vplContext, vplReason);
            vplContext->Release();
            vplDevice->Release();
        }
    }

    // AMF 只看 AMD 适配器；没有 AMD 显卡时不去加载运行时。
    std::string amfReason;
    std::string amfCodecs = "[]";
    com_ptr<IDXGIAdapter1> amfAdapter = FindAdapterByVendor(0x1002);
    if (amfAdapter == nullptr)
    {
        amfReason = "no-amd-adapter";
    }
    else
    {
        const D3D_FEATURE_LEVEL amfLevels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        D3D_FEATURE_LEVEL amfReached = D3D_FEATURE_LEVEL_11_0;
        ID3D11Device *amfDevice = nullptr;
        ID3D11DeviceContext *amfContext = nullptr;
        HRESULT amfHr = D3D11CreateDevice(amfAdapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                          amfLevels, ARRAYSIZE(amfLevels), D3D11_SDK_VERSION, &amfDevice, &amfReached, &amfContext);
        if (FAILED(amfHr))
        {
            amfReason = "d3d11-video-device-failed";
        }
        else
        {
            amfCodecs = ProbeAmfCodecs(amfDevice, amfReason);
            amfContext->Release();
            amfDevice->Release();
        }
    }

    bool nvencAvailable = nvencCodecs != "[]";
    bool vplAvailable = vplCodecs != "[]";
    bool amfAvailable = amfCodecs != "[]";
    std::string vplPath = ModulePathIfPresent(L"libvpl.dll");
    std::string amfPath = ModulePathIfPresent(L"amfrt64.dll");

    std::string backends = "[";
    backends += std::string("{\"id\":\"nvenc\",\"runtime\":\"nvEncodeAPI64.dll\",\"available\":") +
        (nvencAvailable ? "true" : "false") +
        ",\"apiVersion\":" + JsonString(nvencApi) +
        ",\"apiVersionRaw\":" + std::to_string(nvencApiRaw) +
        ",\"codecs\":" + nvencCodecs +
        ",\"reason\":" + (nvencAvailable ? std::string("null") : JsonString(nvencReason)) + "}";
    std::string vplReasonText = vplReason.empty() ? (vplPath.empty() ? "runtime-missing" : "no-hardware-encoder") : vplReason;
    backends += std::string(",{\"id\":\"onevpl\",\"runtime\":\"libvpl.dll\",\"available\":") +
        (vplAvailable ? "true" : "false") + ",\"path\":" + JsonString(vplPath) +
        ",\"codecs\":" + vplCodecs + ",\"reason\":" + (vplAvailable ? std::string("null") : JsonString(vplReasonText)) + "}";
    std::string amfReasonText = amfReason.empty() ? (amfPath.empty() ? "runtime-missing" : "no-hardware-encoder") : amfReason;
    backends += std::string(",{\"id\":\"amf\",\"runtime\":\"amfrt64.dll\",\"available\":") +
        (amfAvailable ? "true" : "false") + ",\"path\":" + JsonString(amfPath) +
        ",\"codecs\":" + amfCodecs + ",\"reason\":" + (amfAvailable ? std::string("null") : JsonString(amfReasonText)) + "}";
    backends += "]";

    std::string selected = nvencAvailable
        ? std::string("{\"backend\":\"nvenc\",\"codec\":\"h264\",\"zeroCopy\":true}")
        : vplCodecs.find("h264") != std::string::npos
            ? std::string("{\"backend\":\"onevpl\",\"codec\":\"h264\",\"zeroCopy\":true}")
            : amfCodecs.find("h264") != std::string::npos
                ? std::string("{\"backend\":\"amf\",\"codec\":\"h264\",\"zeroCopy\":true}")
                : std::string("{\"backend\":\"ffmpeg\",\"codec\":\"h264\",\"zeroCopy\":false}");

    g_quiet = false;
    printf("{\"probe\":1,\"adapters\":%s,\"outputs\":%s,\"primaryAdapter\":%u,\"d3d11\":%s,\"backends\":%s,\"selected\":%s}\n",
           adapters.c_str(), outputs.c_str(), primaryAdapterIndex, d3d11.c_str(), backends.c_str(), selected.c_str());
    fflush(stdout);
    return 0;
}

int main(int argc, char **argv)
{
    // WGC 起不来时会退到 GDI，那条路用 GetSystemMetrics 定抓帧尺寸。进程是 DPI-unaware 时
    // 这两个数被换算成逻辑像素（150% 下 2560×1440 变 1707×960），BitBlt 也只画到位图左上角，
    // 预览就成了「画面变小、比例不对、边上留白」。和侧车、helper 用同一档感知。
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::string ffmpeg, encoder = "h264_nvenc", logPath, ffExtra, captureMode = "auto", scaleArg;
    int fps = 30, bitrate = 8000000, port = 17800, seconds = 0, quality = 0, rawPort = 0;
    bool gpuEnabled = true;
    bool probe = false;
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
        else if (!strcmp(argv[i], "--no-gpu")) gpuEnabled = false;
        else if (!strcmp(argv[i], "--raw-port") && i + 1 < argc) rawPort = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--probe")) probe = true;
    }
    if (!logPath.empty()) g_log = fopen(logPath.c_str(), "wb");
    if (probe) return PrintProbe();
    const Codec codec = CodecOf(encoder);
    int outWidth = 0, outHeight = 0;
    if (!scaleArg.empty()) sscanf(scaleArg.c_str(), "%dx%d", &outWidth, &outHeight);

    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    Log("pid=%lu session=%lu encoder=%s fps=%d bitrate=%d port=%d integrity=%s package=%s",
        GetCurrentProcessId(), sessionId, encoder.c_str(), fps, bitrate, port, IntegrityTag(), PackageTag().c_str());

    winrt::init_apartment(winrt::apartment_type::multi_threaded);

    // QPC 与墙钟同速，只在启动时对一次表。FILETIME 是 1601 年起的 100ns。
    {
        FILETIME ft = {};
        GetSystemTimePreciseAsFileTime(&ft);
        const unsigned long long ticks = ((unsigned long long)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
        g_qpcToEpochMs = (double)ticks / 10000.0 - 11644473600000.0 - NowMs();
    }

    const HRESULT mfStart = MFStartup(MF_VERSION, MFSTARTUP_LITE);
    if (FAILED(mfStart)) Log("mfstartup failed 0x%08lX", (unsigned long)mfStart);

    com_ptr<ID3D11Device> device;
    com_ptr<ID3D11DeviceContext> context;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    D3D_FEATURE_LEVEL got = D3D_FEATURE_LEVEL_11_0;
    UINT deviceFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
    // 捕获目标固定在主显示器。先在驱动这块显示器的适配器上建设备；编码器厂商对不上时
    // 再退到该厂商的适配器，WGC 会在这块 device 上完成帧的跨适配器合成。
    HMONITOR monitor = MonitorFromWindow(GetDesktopWindow(), MONITOR_DEFAULTTOPRIMARY);
    UINT monitorAdapterIndex = 0;
    com_ptr<IDXGIAdapter1> monitorAdapter = FindAdapterForMonitor(monitor, &monitorAdapterIndex);
    UINT encodeAdapterIndex = 0;
    const UINT preferredVendor = VendorForEncoder(encoder);
    com_ptr<IDXGIAdapter1> encodeAdapter;
    if (monitorAdapter != nullptr && (preferredVendor == 0 || AdapterVendor(monitorAdapter.get()) == preferredVendor))
    {
        encodeAdapter = monitorAdapter;
        encodeAdapterIndex = monitorAdapterIndex;
    }
    else if (preferredVendor != 0)
    {
        encodeAdapter = FindAdapterByVendor(preferredVendor, &encodeAdapterIndex);
    }
    if (encodeAdapter == nullptr)
    {
        encodeAdapter = monitorAdapter;
        encodeAdapterIndex = monitorAdapterIndex;
    }
    Log("adapter monitor=%u name=%s encode=%u name=%s", monitorAdapterIndex, AdapterName(monitorAdapter.get()).c_str(),
        encodeAdapterIndex, AdapterName(encodeAdapter.get()).c_str());
    HRESULT hr = D3D11CreateDevice(encodeAdapter.get(), encodeAdapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
                                   nullptr, deviceFlags, levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    if (FAILED(hr)) hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, deviceFlags,
                                          levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
    if (FAILED(hr))
    {
        // 没有视频支持时仍可走 WGC + ffmpeg 的 CPU 回读路径。
        deviceFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
        hr = D3D11CreateDevice(encodeAdapter.get(), encodeAdapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE,
                               nullptr, deviceFlags, levels, 2, D3D11_SDK_VERSION, device.put(), &got, context.put());
        gpuEnabled = false;
    }
    if (FAILED(hr)) { Log("d3d11 failed 0x%08lX", (unsigned long)hr); return 3; }
    com_ptr<ID3D10Multithread> multithread;
    if (SUCCEEDED(context->QueryInterface(IID_PPV_ARGS(multithread.put())))) multithread->SetMultithreadProtected(TRUE);
    Log("d3d11 ok feature_level=0x%04X video=%d", (unsigned)got, gpuEnabled ? 1 : 0);

    com_ptr<IDXGIDevice> dxgiDevice;
    check_hresult(device->QueryInterface(IID_PPV_ARGS(dxgiDevice.put())));
    wgdx11::IDirect3DDevice winrtDevice{ nullptr };
    check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice.get(), reinterpret_cast<::IInspectable **>(winrt::put_abi(winrtDevice))));

    // 捕获后端：WGC 是首选（GPU、变化驱动）；子会话里被系统拒绝时退回 GDI BitBlt。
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

    // NVENC 与 oneVPL 走 GPU 直连；其它编码器保持 ffmpeg，避免忽略用户选择。
    const bool wantGpu = gpuEnabled && (encoder == "h264_nvenc" || encoder == "hevc_nvenc" || encoder == "av1_nvenc" ||
                                        encoder == "h264_qsv" || encoder == "hevc_qsv" || encoder == "av1_qsv" ||
                                        encoder == "h264_amf" || encoder == "hevc_amf" || encoder == "av1_amf");
    std::unique_ptr<GpuEncoder> gpu;
    std::unique_ptr<EncoderPipe> encoder2;
    bool gpuActive = false;
    if (wantGpu)
    {
        gpu = std::make_unique<GpuEncoder>();
        if (gpu->Start(device.get(), context.get(), width, height, outWidth, outHeight, fps, bitrate, codec)) gpuActive = true;
        else { Log("gpu %s unavailable, fallback to ffmpeg: %s", CodecTag(codec), gpu->LastError()); gpu.reset(); }
    }
    if (!gpuActive)
    {
        // GPU 直连成功时不需要 ffmpeg；只有走到这里才要求给出可执行文件。
        if (ffmpeg.empty()) { Log("missing --ffmpeg for %s", encoder.c_str()); return 4; }
        encoder2 = std::make_unique<EncoderPipe>();
        if (!encoder2->Start(ffmpeg, encoder, codec, width, height, outWidth, outHeight, fps, bitrate, ffExtra)) return 4;
    }
    if (gpuActive) Log("encode path=gpu-%s%s codec=%s", gpu->Backend(), useWgc ? "" : "-gdi", CodecTag(codec));
    else Log("encode path=ffmpeg codec=%s", CodecTag(codec));

    com_ptr<ID3D11Texture2D> staging;
    com_ptr<ID3D11Texture2D> gdiTexture;
    if (!useWgc && gpuActive)
    {
        D3D11_TEXTURE2D_DESC desc = {};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = 1;
        desc.ArraySize = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        check_hresult(device->CreateTexture2D(&desc, nullptr, gdiTexture.put()));
    }
    if (useWgc && !gpuActive)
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
            // 客户端不读时 send 不能无限期拖住编码线程。
            DWORD sendTimeout = 100;
            setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, (const char *)&sendTimeout, sizeof(sendTimeout));
            std::lock_guard<std::mutex> guard(g_clientsLock);
            g_clients.push_back(client);
            Log("client connected, total=%zu", g_clients.size());
            // 客户端只发一字节命令：0x01 请求关键帧。
            std::thread reader([client]()
            {
                char command = 0;
                for (;;)
                {
                    int received = recv(client, &command, 1, 0);
                    if (received <= 0) return;
                    if (command == 1) g_keyframeRequested.store(true);
                }
            });
            reader.detach();
        }
    });
    acceptor.detach();
    g_rawPump.Start(rawPort);

    std::atomic<int> captureWidth{ width }, captureHeight{ height };
    std::atomic<double> lastFrameAt{ NowMs() };
    std::atomic<long long> captureFrames{ 0 };
    std::atomic<long long> lastCaptureQpc{ 0 };
    static double writeTimes[512];
    // 与 writeTimes 同下标：写进去的那一帧是在什么时刻采集的。
    static double writeCaptures[512];
    std::atomic<long long> writeSeq{ 0 };
    std::mutex writeLock;
    wgc::Direct3D11CaptureFramePool pool{ nullptr };
    wgc::GraphicsCaptureSession session{ nullptr };
    winrt::event_token token{};
    std::atomic<bool> stopping{ false };
    std::thread gdi;
    if (useWgc)
    {
        // 两帧足够一帧在编码、一帧在等到编码线程；更多缓冲只会把旧帧留在队列里。
        pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(winrtDevice, wgdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, item.Size());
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
            // 一次回调只取一帧。排空帧池会把回调迟到期间到达的帧全部丢掉，实测抓帧率从 45 掉到 33；
            // 编码线程本来就只用最新一帧，过期帧由 Submit 的覆盖策略丢弃，不用在这里排空。

            auto contentSize = frame.ContentSize();
            if (contentSize.Width != captureWidth.load() || contentSize.Height != captureHeight.load())
            {
                const int oldWidth = captureWidth.load(), oldHeight = captureHeight.load();
                if (contentSize.Width <= 0 || contentSize.Height <= 0) return;
                Log("size changed %dx%d -> %dx%d", oldWidth, oldHeight, contentSize.Width, contentSize.Height);
                try
                {
                    pool.Recreate(winrtDevice, wgdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, contentSize);
                }
                catch (winrt::hresult_error const &error)
                {
                    Log("frame pool recreate failed hr=0x%08lX", (unsigned long)error.code().value);
                    stopping = true;
                    return;
                }
                captureWidth = contentSize.Width;
                captureHeight = contentSize.Height;
                if (gpuActive)
                {
                    if (!gpu->Restart(contentSize.Width, contentSize.Height))
                    {
                        Log("gpu resize failed: %s", gpu->LastError());
                        stopping = true;
                        return;
                    }
                    Log("gpu resized %dx%d -> %dx%d backend=%s", oldWidth, oldHeight, contentSize.Width, contentSize.Height, gpu->Backend());
                }
                else
                {
                    // ffmpeg 管道的输入尺寸在进程启动时固定，重建帧池后必须由上层重启流进程。
                    Log("ffmpeg path cannot resize in place, restart stream process");
                    stopping = true;
                    return;
                }
                // 这一帧属于旧帧池，尺寸与刚重建的编码器不一致，等下一帧再送。
                return;
            }
            long long captureQpc = frame.SystemRelativeTime().count();
            if (captureQpc <= 0) captureQpc = (long long)(QpcNowMs() * 10000.0);
            lastCaptureQpc = captureQpc;
            // 限帧按相位累加推进下一个可接受时刻：用「距上一帧多久」判断会让抖动累积成整帧丢失，
            // 实测 60 帧目标下只出 36 帧。WGC 的帧间隔本身在 20 到 40 毫秒之间摆动，只有不累加误差的
            // 门控才能既守住目标帧率又不白丢帧。
            static double nextDue = 0;
            double acceptedAt = NowMs();
            double interval = 1000.0 / (fps > 0 ? fps : 30);
            if (acceptedAt < nextDue) return;
            nextDue = nextDue + interval > acceptedAt - interval ? nextDue + interval : acceptedAt - interval;
            auto surface = frame.Surface();
            auto access = surface.as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
            com_ptr<ID3D11Texture2D> texture;
            if (FAILED(access->GetInterface(guid_of<ID3D11Texture2D>(), texture.put_void()))) return;
            if (gpuActive)
            {
                gpu->Submit(texture.get(), captureQpc / 10000.0);
            }
            else
            {
                std::lock_guard<std::mutex> guard(writeLock);
                context->CopyResource(staging.get(), texture.get());
                D3D11_MAPPED_SUBRESOURCE mapped = {};
                if (FAILED(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped))) return;
                const int width = captureWidth.load(), height = captureHeight.load();
                // ffmpeg 的 rawvideo 需要紧密打包的行；D3D 的行跨度通常等于 width*4，但不保证
                if ((int)mapped.RowPitch == width * 4)
                {
                    encoder2->WriteFrame((const BYTE *)mapped.pData, (size_t)width * height * 4);
                }
                else
                {
                    static std::vector<BYTE> packed;
                    if ((int)packed.size() < width * height * 4) packed.resize((size_t)width * height * 4);
                    for (int y = 0; y < height; y++)
                        memcpy(packed.data() + (size_t)y * width * 4, (const BYTE *)mapped.pData + (size_t)y * mapped.RowPitch, (size_t)width * 4);
                    encoder2->WriteFrame(packed.data(), (size_t)width * height * 4);
                }
                context->Unmap(staging.get(), 0);
            }
            writeTimes[writeSeq.load() % 512] = NowMs();
            writeCaptures[writeSeq.load() % 512] = CaptureEpochMs(lastCaptureQpc.load() / 10000.0);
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
        gdi = std::thread([&]()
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
            while (!stopping && (gpuActive ? gpu->Alive() : (encoder2 && encoder2->Alive())))
            {
                double started = NowMs();
                // CAPTUREBLT：不加时拿不到分层/合成窗口的内容，Chrome 的 canvas 会变成页面底色
                BitBlt(mem, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT);
                if (gpuActive)
                {
                    context->UpdateSubresource(gdiTexture.get(), 0, nullptr, bits, (UINT)width * 4, 0);
                    gpu->Submit(gdiTexture.get(), started);
                }
                else
                {
                    std::lock_guard<std::mutex> guard(writeLock);
                    encoder2->WriteFrame((const BYTE *)bits, (size_t)width * height * 4);
                }
                lastCaptureQpc = (long long)(started * 10000.0);
                writeTimes[writeSeq.load() % 512] = started;
                writeCaptures[writeSeq.load() % 512] = CaptureEpochMs(started);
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
        Log("capture gdi started");
    }

    // 编码输出：GPU 路径由 MFT 输出线程广播；ffmpeg 路径读 stdout 切访问单元。
    std::thread reader;
    if (!gpuActive)
    {
        reader = std::thread([&]()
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
            double captureEpoch = writeCaptures[seq % 512];
            double encMs = writtenAt > 0 ? NowMs() - writtenAt : -1;
            if (seq < 5 || (seq % 30) == 0) Log("out seq=%lld enc_ms=%.1f key=%d size=%zu", seq, encMs, (int)key, (size_t)usable);
            Broadcast(buffer.data(), (int)usable, key, captureEpoch);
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
                double captureEpoch = writeCaptures[seq % 512];
                double encMs = writtenAt > 0 ? NowMs() - writtenAt : -1;
                if (seq < 5 || (seq % 30) == 0) Log("out seq=%lld enc_ms=%.1f key=%d size=%u", seq, encMs, (int)key, size);
                Broadcast(payload, (int)size, key, captureEpoch);
                buffer.erase(buffer.begin(), buffer.begin() + 12 + size);
            }
            return true;
        };
        for (;;)
        {
            DWORD read = 0;
            if (!ReadFile(encoder2->Output(), chunk, sizeof(chunk), &read, nullptr) || read == 0)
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
    }

    double start = NowMs();
    long long lastStats = 0;
    long long lastStallFrames = -1;
    long long lastStallCaptured = -1;
    double lastStallLog = 0;
    for (;;)
    {
        if (stopping) break;
        Sleep(500);
        double elapsed = (NowMs() - start) / 1000.0;
        if (seconds > 0 && elapsed > seconds) break;
        if (gpuActive ? !gpu->Alive() : (encoder2 && !encoder2->Alive())) { Log("encoder exited"); break; }
        if (g_frames - lastStats >= 30 || elapsed < 2)
        {
            lastStats = g_frames;
            long long gpuCount = g_gpuFrames.load(), sendCount = g_sendCount.load();
            const long long captureQpc = lastCaptureQpc.load();
            const double captureAgeMs = captureQpc > 0 ? QpcNowMs() - captureQpc / 10000.0 : 0;
            Log("stats t=%.1fs capture_fps=%.1f capture_qpc=%lld capture_age_ms=%.1f out_frames=%lld key=%lld bytes=%lld mbit=%.2f clients=%zu dropped=%d idle_ms=%.0f gpu=%d gpu_drops=%lld gpu_enc_ms=%.1f gpu_copy_ms=%.2f gpu_queue_ms=%.2f gpu_convert_ms=%.2f gpu_input_ms=%.2f gpu_output_ms=%.1f tcp_send_ms=%.2f",
                elapsed, captureFrames / elapsed, captureQpc, captureAgeMs, g_frames.load(), g_keyFrames.load(), g_bytes.load(),
                elapsed > 0 ? g_bytes * 8.0 / elapsed / 1e6 : 0.0,
                (size_t)g_clients.size(), g_droppedClients.load(), NowMs() - lastFrameAt.load(),
                gpuActive ? 1 : 0, g_gpuDrops.load(),
                gpuCount > 0 ? g_gpuEncUs.load() / (double)gpuCount / 1000.0 : 0.0,
                gpuCount > 0 ? g_gpuCopyUs.load() / (double)gpuCount / 1000.0 : 0.0,
                gpuCount > 0 ? g_gpuQueueUs.load() / (double)gpuCount / 1000.0 : 0.0,
                gpuCount > 0 ? g_gpuConvertUs.load() / (double)gpuCount / 1000.0 : 0.0,
                gpuCount > 0 ? g_gpuInputUs.load() / (double)gpuCount / 1000.0 : 0.0,
                gpuCount > 0 ? g_gpuOutputUs.load() / (double)gpuCount / 1000.0 : 0.0,
                sendCount > 0 ? g_sendUs.load() / (double)sendCount / 1000.0 : 0.0);
        }
        // WGC 还在出帧但编码输出不涨，说明卡在 GPU 编码链路；只在这种时候打印，避免静置桌面刷屏。
        long long encoded = g_frames.load();
        long long captured = captureFrames.load();
        bool progressing = captured > lastStallCaptured;
        bool stuckStage = gpuActive && gpu->StageMs() > 1000;
        if (elapsed >= 2 && encoded == lastStallFrames && (progressing || stuckStage))
        {
            if (elapsed - lastStallLog >= 2)
            {
                Log("stall t=%.1fs capture_frames=%lld out_frames=%lld stage=%s stage_ms=%.0f clients=%zu",
                    elapsed, captured, encoded, gpuActive ? gpu->StageName() : "-",
                    gpuActive ? gpu->StageMs() : 0.0, (size_t)g_clients.size());
                lastStallLog = elapsed;
                lastStallCaptured = captured;
            }
        }
        else
        {
            lastStallFrames = encoded;
            lastStallCaptured = captured;
            lastStallLog = elapsed;
        }
    }

    stopping = true;
    if (gdi.joinable()) gdi.join();
    if (useWgc)
    {
        session.Close();
        pool.FrameArrived(token);
    }
    if (gpu)
    {
        gpu->Stop();
        gpu.reset();
    }
    Log("exit capture=%lld out=%lld", captureFrames.load(), g_frames.load());
    if (g_log) fclose(g_log);
    MFShutdown();
    WSACleanup();
    return 0;
}
