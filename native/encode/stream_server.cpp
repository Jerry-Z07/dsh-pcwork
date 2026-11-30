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
#include <mftransform.h>
#include <icodecapi.h>
#include <codecapi.h>
#include <mferror.h>
#include <cstdio>
#include <cstdarg>
#include <cstring>
#include <string>
#include <vector>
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
#include "nvEncodeAPI.h"
#include "vpl/mfxdispatcher.h"
#include "vpl/mfxvideo.h"
#include "amf/core/Factory.h"
#include "amf/core/Context.h"
#include "amf/core/Surface.h"
#include "amf/core/Buffer.h"
#include "amf/components/VideoEncoderVCE.h"
#include "amf/components/VideoEncoderHEVC.h"
#include "amf/components/VideoEncoderAV1.h"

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

static FILE *g_log = nullptr;
static std::mutex g_logLock;
static std::atomic<bool> g_quiet{ false };

static void Log(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    char line[1024];
    vsnprintf(line, sizeof(line), fmt, args);
    va_end(args);
    std::lock_guard<std::mutex> guard(g_logLock);
    if (!g_quiet) printf("%s\n", line);
    if (g_log) { fprintf(g_log, "%s\n", line); fflush(g_log); }
}

static double QpcNowMs()
{
    static const double frequency = []
    {
        LARGE_INTEGER value = {};
        QueryPerformanceFrequency(&value);
        return value.QuadPart > 0 ? (double)value.QuadPart : 1.0;
    }();
    LARGE_INTEGER counter = {};
    QueryPerformanceCounter(&counter);
    return (double)counter.QuadPart * 1000.0 / frequency;
}

static double NowMs()
{
    return QpcNowMs();
}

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
// 观看端连上时请求下一帧强制 IDR；只对 NVENC 生效，其它编码器靠 2 秒 GOP。
static std::atomic<bool> g_keyframeRequested{ false };
static std::atomic<int> g_droppedClients{ 0 };
static std::atomic<long long> g_outSeq{ 0 };
static std::atomic<long long> g_sendUs{ 0 }, g_sendCount{ 0 };

static void Broadcast(const BYTE *payload, int size, bool key)
{
    BYTE header[5];
    header[0] = key ? 1 : 0;
    header[1] = (BYTE)((size >> 24) & 0xFF);
    header[2] = (BYTE)((size >> 16) & 0xFF);
    header[3] = (BYTE)((size >> 8) & 0xFF);
    header[4] = (BYTE)(size & 0xFF);

    double started = NowMs();
    std::lock_guard<std::mutex> guard(g_clientsLock);
    for (size_t i = 0; i < g_clients.size();)
    {
        SOCKET s = g_clients[i];
        // 头和载荷一次 WSASend 发出，避免两段小包各自触发一次 TCP 推送。
        WSABUF buffers[2] = {
            { 5, (char *)header },
            { (ULONG)size, (char *)payload },
        };
        DWORD sent = 0;
        int rc = WSASend(s, buffers, 2, &sent, 0, nullptr, nullptr);
        if (rc != 0 || sent != (DWORD)(5 + size)) { closesocket(s); g_clients.erase(g_clients.begin() + i); g_droppedClients++; continue; }
        i++;
    }
    g_sendUs += (long long)((NowMs() - started) * 1000);
    g_sendCount++;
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

// ---------------------------------------------------------------- GPU 零拷贝 H.264
// WGC 的 BGRA 纹理先拷进自建纹理，再由 ID3D11VideoProcessor 转 NV12；
// NV12 纹理用 MFCreateDXGISurfaceBuffer 包成 IMFSample 交给硬件 MFT。
// 采集线程只做 CopyResource，编码线程按 latest-frame 取帧，队列满时丢旧帧。
static std::atomic<long long> g_gpuEncUs{ 0 }, g_gpuConvertUs{ 0 }, g_gpuInputUs{ 0 }, g_gpuOutputUs{ 0 };
static std::atomic<long long> g_gpuCopyUs{ 0 }, g_gpuQueueUs{ 0 };
static std::atomic<long long> g_gpuFrames{ 0 }, g_gpuDrops{ 0 };

static void BroadcastAccessUnit(const BYTE *data, size_t size, double encMs, Codec codec, int keyHint);

static winrt::com_ptr<IMFMediaType> MakeVideoType(const GUID &subtype, UINT32 width, UINT32 height, UINT32 fps, UINT32 bitrate)
{
    winrt::com_ptr<IMFMediaType> type;
    if (FAILED(MFCreateMediaType(type.put()))) return {};
    type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    type->SetGUID(MF_MT_SUBTYPE, subtype);
    MFSetAttributeSize(type.get(), MF_MT_FRAME_SIZE, width, height);
    MFSetAttributeRatio(type.get(), MF_MT_FRAME_RATE, fps, 1);
    MFSetAttributeRatio(type.get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    if (bitrate) type->SetUINT32(MF_MT_AVG_BITRATE, bitrate);
    return type;
}

// NVENC 三个 codec 共用同一套会话与预设，只有 GUID 和码流配置字段不同。
static const GUID &NvEncCodecGuid(Codec codec)
{
    if (codec == Codec::Hevc) return NV_ENC_CODEC_HEVC_GUID;
    if (codec == Codec::Av1) return NV_ENC_CODEC_AV1_GUID;
    return NV_ENC_CODEC_H264_GUID;
}

static const char *CodecTag(Codec codec)
{
    if (codec == Codec::Hevc) return "hevc";
    if (codec == Codec::Av1) return "av1";
    return "h264";
}

// NVENC 直连编码：NVENC 自己的 D3D11 输入纹理与 VideoProcessor 输出复用同一张
// NV12 纹理，省掉 MFT 的 ProcessInput/ProcessOutput 事件往返。只加载
// nvEncodeAPI64.dll，不依赖 nvEncodeAPI.lib；驱动不支持时由调用方回退 MFT 或 ffmpeg。
class NvEncEncoder
{
public:
    ~NvEncEncoder() { Stop(); }

    bool Start(ID3D11Device *device, int width, int height, int fps, int bitrate, Codec codec)
    {
        codec_ = codec;
        module_ = LoadLibraryW(L"nvEncodeAPI64.dll");
        if (!module_) return Fail("nvEncodeAPI64.dll unavailable");
        auto create = reinterpret_cast<decltype(&NvEncodeAPICreateInstance)>(GetProcAddress(module_, "NvEncodeAPICreateInstance"));
        if (!create) return Fail("NvEncodeAPICreateInstance missing");
        functions_.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        if (create(&functions_) != NV_ENC_SUCCESS) return Fail("NvEncodeAPICreateInstance failed");

        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = {};
        open.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        open.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
        open.device = device;
        open.apiVersion = NVENCAPI_VERSION;
        if (functions_.nvEncOpenEncodeSessionEx(&open, &encoder_) != NV_ENC_SUCCESS)
            return Fail("nvEncOpenEncodeSessionEx failed");

        NV_ENC_PRESET_CONFIG preset = {};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        if (functions_.nvEncGetEncodePresetConfigEx(encoder_, NvEncCodecGuid(codec_), NV_ENC_PRESET_P4_GUID,
                                                    NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY, &preset) != NV_ENC_SUCCESS)
            return Fail("nvEncGetEncodePresetConfigEx failed");

        NV_ENC_CONFIG config = preset.presetCfg;
        config.version = NV_ENC_CONFIG_VER;
        config.frameIntervalP = 1;
        config.gopLength = (uint32_t)(fps * 2);
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
        config.rcParams.averageBitRate = (uint32_t)bitrate;
        config.rcParams.maxBitRate = (uint32_t)bitrate;
        config.rcParams.vbvBufferSize = (uint32_t)(bitrate / 32);
        config.rcParams.vbvInitialDelay = config.rcParams.vbvBufferSize;
        config.rcParams.enableLookahead = 0;
        config.rcParams.lookaheadDepth = 0;
        // 每个关键帧都重发参数集，新观看端不必等下一次 IDR 之外的东西。
        if (codec_ == Codec::H264)
        {
            config.encodeCodecConfig.h264Config.idrPeriod = (uint32_t)(fps * 2);
            config.encodeCodecConfig.h264Config.repeatSPSPPS = 1;
        }
        else if (codec_ == Codec::Hevc)
        {
            config.encodeCodecConfig.hevcConfig.idrPeriod = (uint32_t)(fps * 2);
            config.encodeCodecConfig.hevcConfig.repeatSPSPPS = 1;
        }
        else
        {
            config.encodeCodecConfig.av1Config.idrPeriod = (uint32_t)(fps * 2);
            config.encodeCodecConfig.av1Config.repeatSeqHdr = 1;
            config.encodeCodecConfig.av1Config.chromaFormatIDC = 1;
        }

        NV_ENC_INITIALIZE_PARAMS init = {};
        init.version = NV_ENC_INITIALIZE_PARAMS_VER;
        init.encodeGUID = NvEncCodecGuid(codec_);
        init.presetGUID = NV_ENC_PRESET_P4_GUID;
        init.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        init.encodeWidth = (uint32_t)width;
        init.encodeHeight = (uint32_t)height;
        init.darWidth = (uint32_t)width;
        init.darHeight = (uint32_t)height;
        init.frameRateNum = (uint32_t)fps;
        init.frameRateDen = 1;
        init.enablePTD = 1;
        init.maxEncodeWidth = (uint32_t)width;
        init.maxEncodeHeight = (uint32_t)height;
        init.encodeConfig = &config;
        if (functions_.nvEncInitializeEncoder(encoder_, &init) != NV_ENC_SUCCESS)
            return Fail("nvEncInitializeEncoder failed");

        NV_ENC_CREATE_BITSTREAM_BUFFER buffer = {};
        buffer.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        buffer.size = 4 * 1024 * 1024;
        if (functions_.nvEncCreateBitstreamBuffer(encoder_, &buffer) != NV_ENC_SUCCESS)
            return Fail("nvEncCreateBitstreamBuffer failed");
        bitstream_ = buffer.bitstreamBuffer;
        width_ = width;
        height_ = height;
        fps_ = fps > 0 ? fps : 30;
        return true;
    }

    void Stop()
    {
        if (functions_.nvEncDestroyBitstreamBuffer && bitstream_)
        {
            functions_.nvEncDestroyBitstreamBuffer(encoder_, bitstream_);
            bitstream_ = nullptr;
        }
        for (auto &item : registered_)
            if (functions_.nvEncUnregisterResource) functions_.nvEncUnregisterResource(encoder_, item.second);
        registered_.clear();
        if (functions_.nvEncDestroyEncoder && encoder_)
        {
            functions_.nvEncDestroyEncoder(encoder_);
            encoder_ = nullptr;
        }
        functions_ = {};
        if (module_)
        {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    bool RegisterTexture(ID3D11Texture2D *texture, NV_ENC_REGISTERED_PTR *out)
    {
        NV_ENC_REGISTER_RESOURCE reg = {};
        reg.version = NV_ENC_REGISTER_RESOURCE_VER;
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
        reg.resourceToRegister = texture;
        reg.width = (uint32_t)width_;
        reg.height = (uint32_t)height_;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        reg.bufferUsage = NV_ENC_INPUT_IMAGE;
        if (functions_.nvEncRegisterResource(encoder_, &reg) != NV_ENC_SUCCESS)
            return Fail("nvEncRegisterResource failed");
        registered_.push_back({texture, reg.registeredResource});
        *out = reg.registeredResource;
        return true;
    }

    // keyframe 由驱动给出：AV1 的 OBU 流没法像 Annex-B 那样扫 NAL 类型，统一用 pictureType。
    bool Encode(NV_ENC_REGISTERED_PTR registered, std::vector<BYTE> &packet, bool &keyframe, bool forceIdr,
                long long &mapUs, long long &encodeUs, long long &lockUs)
    {
        double t0 = NowMs();
        NV_ENC_MAP_INPUT_RESOURCE map = {};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = registered;
        if (functions_.nvEncMapInputResource(encoder_, &map) != NV_ENC_SUCCESS)
            return Fail("nvEncMapInputResource failed");
        double t1 = NowMs();

        NV_ENC_PIC_PARAMS picture = {};
        picture.version = NV_ENC_PIC_PARAMS_VER;
        picture.inputBuffer = map.mappedResource;
        picture.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12;
        picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        picture.inputTimeStamp = (uint64_t)(pts_ * 10000);
        picture.outputBitstream = bitstream_;
        if (forceIdr) picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR;
        if (functions_.nvEncEncodePicture(encoder_, &picture) != NV_ENC_SUCCESS)
        {
            functions_.nvEncUnmapInputResource(encoder_, map.mappedResource);
            return Fail("nvEncEncodePicture failed");
        }
        double t2 = NowMs();

        NV_ENC_LOCK_BITSTREAM lock = {};
        lock.version = NV_ENC_LOCK_BITSTREAM_VER;
        lock.outputBitstream = bitstream_;
        lock.doNotWait = 0;
        if (functions_.nvEncLockBitstream(encoder_, &lock) != NV_ENC_SUCCESS)
        {
            functions_.nvEncUnmapInputResource(encoder_, map.mappedResource);
            return Fail("nvEncLockBitstream failed");
        }
        double t3 = NowMs();
        keyframe = lock.pictureType == NV_ENC_PIC_TYPE_IDR || lock.pictureType == NV_ENC_PIC_TYPE_I;
        packet.assign((const BYTE *)lock.bitstreamBufferPtr, (const BYTE *)lock.bitstreamBufferPtr + lock.bitstreamSizeInBytes);
        functions_.nvEncUnlockBitstream(encoder_, bitstream_);
        functions_.nvEncUnmapInputResource(encoder_, map.mappedResource);
        pts_ += 1000.0 / fps_;
        mapUs = (long long)((t1 - t0) * 1000);
        encodeUs = (long long)((t2 - t1) * 1000);
        lockUs = (long long)((t3 - t2) * 1000);
        return true;
    }

    const char *LastError() const { return lastError_; }

private:
    bool Fail(const char *what)
    {
        snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("gpu nvenc %s", what);
        return false;
    }

    HMODULE module_ = nullptr;
    NV_ENCODE_API_FUNCTION_LIST functions_ = {};
    void *encoder_ = nullptr;
    NV_ENC_OUTPUT_PTR bitstream_ = nullptr;
    Codec codec_ = Codec::H264;
    std::vector<std::pair<ID3D11Texture2D *, NV_ENC_REGISTERED_PTR>> registered_;
    int width_ = 0;
    int height_ = 0;
    int fps_ = 30;
    double pts_ = 0;
    char lastError_[256] = {};
};

// Intel oneVPL 直连编码。走 2.x dispatcher（libvpl.dll），编码表面由运行时分配，
// 每帧在 GPU 内拷贝一次，不需要 ffmpeg，也不回读 CPU。
class VplEncoder
{
public:
    ~VplEncoder() { Stop(); }

    bool Start(ID3D11Device *device, ID3D11DeviceContext *context, int width, int height, int fps, int bitrate,
               Codec codec)
    {
        Stop();
        codec_ = codec;
        device_ = device;
        context_ = context;
        width_ = width;
        height_ = height;
        fps_ = fps > 0 ? fps : 30;
        if (!device_ || !context_ || width_ <= 0 || height_ <= 0) return Fail("invalid device or size");

        module_ = LoadLibraryW(L"libvpl.dll");
        if (!module_) return Fail("libvpl.dll not found");
        if (!Resolve()) return Fail("libvpl.dll missing exports");

        const mfxU32 codecId = codec == Codec::Hevc ? MFX_CODEC_HEVC : codec == Codec::Av1 ? MFX_CODEC_AV1 : MFX_CODEC_AVC;
        loader_ = Load();
        if (!loader_) return Fail("MFXLoad failed");
        mfxConfig cfg = CreateConfig(loader_);
        if (!cfg) return Fail("MFXCreateConfig failed");
        bool filtered = SetU32(cfg, "mfxImplDescription.Impl", MFX_IMPL_TYPE_HARDWARE) &&
                        SetU32(cfg, "mfxImplDescription.AccelerationMode", MFX_ACCEL_MODE_VIA_D3D11) &&
                        SetU32(cfg, "mfxImplDescription.mfxEncoderDescription.encoder.CodecID", codecId);
        if (!filtered) return Fail("vpl config filters rejected");
        mfxStatus sts = CreateSession(loader_, 0, &session_);
        if (sts != MFX_ERR_NONE || !session_) return Fail("no vpl hardware encoder for this codec");

        mfxVersion version = {};
        sts = QueryVersion(session_, &version);
        if (sts != MFX_ERR_NONE) return Fail("MFXQueryVersion failed");
        Log("vpl session api=%u.%u codec=%s", version.Major, version.Minor, CodecTag(codec));

        sts = SetHandle(session_, MFX_HANDLE_D3D11_DEVICE, device_);
        if (sts != MFX_ERR_NONE) return Fail("vpl SetHandle failed");

        mfxVideoParam par = {};
        par.AsyncDepth = 1;
        par.IOPattern = MFX_IOPATTERN_IN_VIDEO_MEMORY;
        par.mfx.CodecId = codecId;
        par.mfx.TargetUsage = MFX_TARGETUSAGE_BALANCED;
        par.mfx.TargetKbps = (mfxU16)(bitrate / 1000);
        // CBR 的 VBV 取半秒；取太大时 720p 这类低 level 的组合会被编码器直接拒掉。
        par.mfx.BufferSizeInKB = (mfxU16)(bitrate / 16384 > 64 ? bitrate / 16384 : 64);
        par.mfx.RateControlMethod = MFX_RATECONTROL_CBR;
        par.mfx.GopPicSize = (mfxU16)(fps_ * 2);
        par.mfx.GopRefDist = 1;
        par.mfx.LowPower = MFX_CODINGOPTION_ON;
        par.mfx.FrameInfo.FourCC = MFX_FOURCC_NV12;
        par.mfx.FrameInfo.ChromaFormat = MFX_CHROMAFORMAT_YUV420;
        par.mfx.FrameInfo.FrameRateExtN = (mfxU32)fps_;
        par.mfx.FrameInfo.FrameRateExtD = 1;
        par.mfx.FrameInfo.CropW = (mfxU16)width_;
        par.mfx.FrameInfo.CropH = (mfxU16)height_;
        par.mfx.FrameInfo.Width = (mfxU16)width_;
        par.mfx.FrameInfo.Height = (mfxU16)height_;
        par.mfx.FrameInfo.PicStruct = MFX_PICSTRUCT_PROGRESSIVE;
        par.mfx.FrameInfo.BitDepthLuma = 8;
        par.mfx.FrameInfo.BitDepthChroma = 8;

        sts = EncodeQuery(session_, &par, &par);
        if (sts != MFX_ERR_NONE)
        {
            // 低功耗编码器在部分老驱动上不可用，退到固定功能编码器再试一次。
            par.mfx.LowPower = MFX_CODINGOPTION_OFF;
            sts = EncodeQuery(session_, &par, &par);
        }
        if (sts != MFX_ERR_NONE) return Fail("vpl encoder query rejected");
        sts = EncodeInit(session_, &par);
        if (sts != MFX_ERR_NONE) return Fail("vpl encoder init failed");

        bits_.resize((size_t)width_ * height_ * 3 / 2 + (1 << 20));
        frameWidth_ = width_;
        frameHeight_ = height_;
        ready_ = true;
        return true;
    }

    void Stop()
    {
        ready_ = false;
        if (session_)
        {
            if (EncodeClose) EncodeClose(session_);
            Close(session_);
            session_ = nullptr;
        }
        if (loader_)
        {
            Unload(loader_);
            loader_ = nullptr;
        }
        if (module_)
        {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    bool Alive() const { return ready_; }
    const char *LastError() const { return lastError_; }
    int FrameWidth() const { return frameWidth_; }
    int FrameHeight() const { return frameHeight_; }

    // 输入纹理尺寸必须是 FrameWidth()×FrameHeight()，多余的边由 VideoProcessor 留空，
    // 编码器按 CropW/CropH 裁掉。
    bool Encode(ID3D11Texture2D *nv12, std::vector<BYTE> &packet, bool &keyframe, bool forceKeyframe)
    {
        packet.clear();
        keyframe = false;
        if (!ready_) return false;

        mfxFrameSurface1 *surface = nullptr;
        mfxStatus sts = GetSurface(session_, &surface);
        if (sts != MFX_ERR_NONE || !surface) { SetError("vpl get surface failed"); return false; }

        mfxHDL handle = nullptr;
        mfxResourceType resource = MFX_RESOURCE_SYSTEM_SURFACE;
        sts = surface->FrameInterface->GetNativeHandle(surface, &handle, &resource);
        if (sts != MFX_ERR_NONE || !handle)
        {
            surface->FrameInterface->Release(surface);
            SetError("vpl surface handle failed");
            return false;
        }
        D3D11_TEXTURE2D_DESC src = {};
        nv12->GetDesc(&src);
        D3D11_TEXTURE2D_DESC dst = {};
        ((ID3D11Texture2D *)handle)->GetDesc(&dst);
        if (dst.Width != src.Width || dst.Height != src.Height)
        {
            Log("vpl surface mismatch src=%ux%u dst=%ux%u", src.Width, src.Height, dst.Width, dst.Height);
            surface->FrameInterface->Release(surface);
            SetError("vpl surface size mismatch");
            return false;
        }
        context_->CopyResource((ID3D11Texture2D *)handle, nv12);

        mfxBitstream bitstream = {};
        bitstream.MaxLength = (mfxU32)bits_.size();
        bitstream.Data = bits_.data();
        mfxEncodeCtrl ctrl = {};
        mfxEncodeCtrl *ctrlPtr = nullptr;
        if (forceKeyframe)
        {
            ctrl.FrameType = MFX_FRAMETYPE_I | MFX_FRAMETYPE_IDR | MFX_FRAMETYPE_REF;
            ctrlPtr = &ctrl;
        }
        mfxSyncPoint sync = nullptr;
        sts = EncodeFrame(session_, ctrlPtr, surface, &bitstream, &sync);
        surface->FrameInterface->Release(surface);
        if (sts == MFX_ERR_MORE_DATA) return true;
        if (sts != MFX_ERR_NONE)
        {
            char msg[64] = {};
            snprintf(msg, sizeof(msg), "vpl encode failed %d", (int)sts);
            SetError(msg);
            return false;
        }
        if (sync)
        {
            sts = Sync(session_, sync, MFX_INFINITE);
            if (sts != MFX_ERR_NONE) { char msg[64] = {}; snprintf(msg, sizeof(msg), "vpl sync failed %d", (int)sts); SetError(msg); return false; }
        }
        if (bitstream.DataLength == 0) return true;

        packet.assign(bitstream.Data, bitstream.Data + bitstream.DataLength);
        if (codec_ == Codec::Av1) keyframe = HasSequenceHeaderObu(packet.data(), (uint32_t)packet.size());
        else
        {
            for (auto &span : SplitNals(packet, codec_))
            {
                if (IsKeyNal(codec_, span.type)) { keyframe = true; break; }
            }
        }
        return true;
    }

private:
    bool Fail(const char *what)
    {
        SetError(what);
        Stop();
        return false;
    }

    void SetError(const char *what)
    {
        snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("vpl %s", lastError_);
    }

    static int Align16(int value) { return (value + 15) & ~15; }

    template <typename T>
    bool Get(const char *name, T &fn, bool required = true)
    {
        fn = reinterpret_cast<T>(GetProcAddress(module_, name));
        if (!fn && required) { Log("vpl missing export %s", name); return false; }
        return true;
    }

    bool Resolve()
    {
        bool ok = true;
        ok &= Get("MFXLoad", Load);
        ok &= Get("MFXUnload", Unload);
        ok &= Get("MFXCreateConfig", CreateConfig);
        ok &= Get("MFXSetConfigFilterProperty", SetFilter);
        ok &= Get("MFXCreateSession", CreateSession);
        ok &= Get("MFXClose", Close);
        ok &= Get("MFXQueryVersion", QueryVersion);
        ok &= Get("MFXVideoCORE_SetHandle", SetHandle);
        ok &= Get("MFXVideoCORE_SyncOperation", Sync);
        ok &= Get("MFXMemory_GetSurfaceForEncode", GetSurface);
        ok &= Get("MFXVideoENCODE_Query", EncodeQuery);
        ok &= Get("MFXVideoENCODE_Init", EncodeInit);
        ok &= Get("MFXVideoENCODE_EncodeFrameAsync", EncodeFrame);
        ok &= Get("MFXVideoENCODE_Close", EncodeClose, false);
        return ok;
    }

    bool SetU32(mfxConfig cfg, const char *name, mfxU32 value)
    {
        mfxVariant variant = {};
        variant.Type = MFX_VARIANT_TYPE_U32;
        variant.Data.U32 = value;
        return SetFilter(cfg, (const mfxU8 *)name, variant) == MFX_ERR_NONE;
    }

    HMODULE module_ = nullptr;
    mfxLoader loader_ = nullptr;
    mfxSession session_ = nullptr;
    ID3D11Device *device_ = nullptr;
    ID3D11DeviceContext *context_ = nullptr;
    Codec codec_ = Codec::H264;
    int width_ = 0, height_ = 0, fps_ = 30, frameWidth_ = 0, frameHeight_ = 0;
    bool ready_ = false;
    std::vector<BYTE> bits_;
    char lastError_[256] = {};

    decltype(&MFXLoad) Load = nullptr;
    decltype(&MFXUnload) Unload = nullptr;
    decltype(&MFXCreateConfig) CreateConfig = nullptr;
    decltype(&MFXSetConfigFilterProperty) SetFilter = nullptr;
    decltype(&MFXCreateSession) CreateSession = nullptr;
    decltype(&MFXClose) Close = nullptr;
    decltype(&MFXQueryVersion) QueryVersion = nullptr;
    decltype(&MFXVideoCORE_SetHandle) SetHandle = nullptr;
    decltype(&MFXVideoCORE_SyncOperation) Sync = nullptr;
    decltype(&MFXMemory_GetSurfaceForEncode) GetSurface = nullptr;
    decltype(&MFXVideoENCODE_Query) EncodeQuery = nullptr;
    decltype(&MFXVideoENCODE_Init) EncodeInit = nullptr;
    decltype(&MFXVideoENCODE_EncodeFrameAsync) EncodeFrame = nullptr;
    decltype(&MFXVideoENCODE_Close) EncodeClose = nullptr;
};


// AMD 的 AMF 运行时（amfrt64.dll）随驱动安装；没有 AMD 适配器时 Start 直接失败，由调用方降级。
class AmfEncoder
{
public:
    ~AmfEncoder() { Stop(); }

    bool Start(ID3D11Device *device, int width, int height, int fps, int bitrate, Codec codec)
    {
        Stop();
        codec_ = codec;
        width_ = width;
        height_ = height;
        fps_ = fps > 0 ? fps : 30;
        if (!device || width <= 0 || height <= 0) return Fail("invalid device or size");

        module_ = LoadLibraryW(AMF_DLL_NAME);
        if (!module_) return Fail("amfrt64.dll not found");
        AMFInit_Fn init = reinterpret_cast<AMFInit_Fn>(GetProcAddress(module_, AMF_INIT_FUNCTION_NAME));
        if (!init) return Fail("amfrt64.dll missing AMFInit");
        AMF_RESULT res = init(AMF_FULL_VERSION, &factory_);
        if (res != AMF_OK || !factory_) { Log("amf AMFInit failed %d", (int)res); return Fail("AMFInit failed"); }
        res = factory_->CreateContext(&context_);
        if (res != AMF_OK || !context_) { Log("amf CreateContext failed %d", (int)res); return Fail("AMF context failed"); }
        res = context_->InitDX11(device);
        if (res != AMF_OK) { Log("amf InitDX11 failed %d", (int)res); return Fail("AMF InitDX11 failed"); }

        const wchar_t *componentId = codec_ == Codec::Hevc ? AMFVideoEncoder_HEVC
                                     : codec_ == Codec::Av1 ? AMFVideoEncoder_AV1
                                     : AMFVideoEncoderVCE_AVC;
        res = factory_->CreateComponent(context_, componentId, &encoder_);
        if (res != AMF_OK || !encoder_) { Log("amf CreateComponent failed %d", (int)res); return Fail("AMF encoder unavailable"); }
        ApplyProperties(bitrate);
        res = encoder_->Init(amf::AMF_SURFACE_NV12, width_, height_);
        if (res != AMF_OK) { Log("amf Init failed %d", (int)res); return Fail("AMF encoder Init failed"); }
        Log("amf encoder ready %dx%d codec=%s", width_, height_, CodecTag(codec_));
        return true;
    }

    void Stop()
    {
        for (auto &entry : surfaces_)
        {
            if (entry.surface) entry.surface->Release();
        }
        surfaces_.clear();
        if (encoder_)
        {
            encoder_->Terminate();
            encoder_->Release();
            encoder_ = nullptr;
        }
        if (context_)
        {
            context_->Terminate();
            context_->Release();
            context_ = nullptr;
        }
        factory_ = nullptr;
        if (module_)
        {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    bool Alive() const { return encoder_ != nullptr; }
    const char *LastError() const { return lastError_; }
    int FrameWidth() const { return width_; }
    int FrameHeight() const { return height_; }

    // 输入纹理按原尺寸交给 AMF，编码器自己处理内部的 16 像素对齐。
    bool Encode(ID3D11Texture2D *nv12, std::vector<BYTE> &packet, bool &keyframe, bool forceKeyframe)
    {
        packet.clear();
        keyframe = false;
        if (!encoder_) return false;
        amf::AMFSurface *surface = SurfaceFor(nv12);
        if (!surface) { SetError("amf surface failed"); return false; }

        if (forceKeyframe) SetForceType(true);
        AMF_RESULT res = AMF_OK;
        for (int spin = 0; spin < 200; ++spin)
        {
            res = encoder_->SubmitInput(surface);
            if (res != AMF_INPUT_FULL) break;
            Pull(packet, keyframe);
            Sleep(1);
        }
        if (forceKeyframe) SetForceType(false);
        if (res != AMF_OK) { char msg[64] = {}; snprintf(msg, sizeof(msg), "amf submit failed %d", (int)res); SetError(msg); return false; }

        for (int spin = 0; spin < 200; ++spin)
        {
            if (Pull(packet, keyframe)) return true;
            Sleep(1);
        }
        return true;
    }

private:
    struct SurfaceEntry
    {
        ID3D11Texture2D *texture;
        amf::AMFSurface *surface;
    };

    amf::AMFSurface *SurfaceFor(ID3D11Texture2D *texture)
    {
        for (auto &entry : surfaces_)
        {
            if (entry.texture == texture) return entry.surface;
        }
        amf::AMFSurface *surface = nullptr;
        AMF_RESULT res = context_->CreateSurfaceFromDX11Native(texture, &surface, nullptr);
        if (res != AMF_OK || !surface)
        {
            Log("amf CreateSurfaceFromDX11Native failed %d", (int)res);
            return nullptr;
        }
        surfaces_.push_back({ texture, surface });
        return surface;
    }

    bool Pull(std::vector<BYTE> &packet, bool &keyframe)
    {
        amf::AMFData *data = nullptr;
        AMF_RESULT res = encoder_->QueryOutput(&data);
        if (res != AMF_OK || !data)
        {
            if (data) data->Release();
            return false;
        }
        amf::AMFBuffer *buffer = nullptr;
        if (data->QueryInterface(amf::AMFBuffer::IID(), reinterpret_cast<void **>(&buffer)) == AMF_OK && buffer)
        {
            const BYTE *native = static_cast<const BYTE *>(buffer->GetNative());
            packet.assign(native, native + buffer->GetSize());
            buffer->Release();
        }
        data->Release();
        if (packet.empty()) return false;
        if (codec_ == Codec::Av1) keyframe = HasSequenceHeaderObu(packet.data(), (uint32_t)packet.size());
        else
        {
            for (auto &span : SplitNals(packet, codec_))
            {
                if (IsKeyNal(codec_, span.type)) { keyframe = true; break; }
            }
        }
        return true;
    }

    void ApplyProperties(int bitrate)
    {
        const amf_int64 idr = (amf_int64)fps_ * 2;
        switch (codec_)
        {
        case Codec::Hevc:
            Set(AMF_VIDEO_ENCODER_HEVC_USAGE, AMF_VIDEO_ENCODER_HEVC_USAGE_ULTRA_LOW_LATENCY);
            Set(AMF_VIDEO_ENCODER_HEVC_PROFILE, AMF_VIDEO_ENCODER_HEVC_PROFILE_MAIN);
            Set(AMF_VIDEO_ENCODER_HEVC_TARGET_BITRATE, bitrate);
            Set(AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD, AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CBR);
            Set(AMF_VIDEO_ENCODER_HEVC_GOP_SIZE, idr);
            break;
        case Codec::Av1:
            Set(AMF_VIDEO_ENCODER_AV1_USAGE, AMF_VIDEO_ENCODER_AV1_USAGE_ULTRA_LOW_LATENCY);
            Set(AMF_VIDEO_ENCODER_AV1_TARGET_BITRATE, bitrate);
            Set(AMF_VIDEO_ENCODER_AV1_RATE_CONTROL_METHOD, AMF_VIDEO_ENCODER_AV1_RATE_CONTROL_METHOD_CBR);
            Set(AMF_VIDEO_ENCODER_AV1_GOP_SIZE, idr);
            break;
        default:
            Set(AMF_VIDEO_ENCODER_USAGE, AMF_VIDEO_ENCODER_USAGE_ULTRA_LOW_LATENCY);
            Set(AMF_VIDEO_ENCODER_PROFILE, AMF_VIDEO_ENCODER_PROFILE_HIGH);
            Set(AMF_VIDEO_ENCODER_TARGET_BITRATE, bitrate);
            Set(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD, AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CBR);
            Set(AMF_VIDEO_ENCODER_B_PIC_PATTERN, 0);
            Set(AMF_VIDEO_ENCODER_IDR_PERIOD, idr);
            break;
        }
    }

    void Set(const wchar_t *name, amf_int64 value)
    {
        AMF_RESULT res = encoder_->SetProperty(name, amf::AMFVariant(value));
        if (res != AMF_OK) Log("amf property %ls rejected %d", name, (int)res);
    }

    void SetForceType(bool on)
    {
        const wchar_t *name = nullptr;
        amf_int64 type = 0;
        switch (codec_)
        {
        case Codec::Hevc:
            name = AMF_VIDEO_ENCODER_HEVC_FORCE_PICTURE_TYPE;
            type = on ? (amf_int64)AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_IDR : (amf_int64)AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_NONE;
            break;
        case Codec::Av1:
            name = AMF_VIDEO_ENCODER_AV1_FORCE_FRAME_TYPE;
            type = on ? (amf_int64)AMF_VIDEO_ENCODER_AV1_FORCE_FRAME_TYPE_KEY : (amf_int64)AMF_VIDEO_ENCODER_AV1_FORCE_FRAME_TYPE_NONE;
            break;
        default:
            name = AMF_VIDEO_ENCODER_FORCE_PICTURE_TYPE;
            type = on ? (amf_int64)AMF_VIDEO_ENCODER_PICTURE_TYPE_IDR : (amf_int64)AMF_VIDEO_ENCODER_PICTURE_TYPE_NONE;
            break;
        }
        encoder_->SetProperty(name, amf::AMFVariant(type));
    }

    bool Fail(const char *what)
    {
        SetError(what);
        Stop();
        return false;
    }

    void SetError(const char *what)
    {
        snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("amf %s", lastError_);
    }

    HMODULE module_ = nullptr;
    amf::AMFFactory *factory_ = nullptr;
    amf::AMFContext *context_ = nullptr;
    amf::AMFComponent *encoder_ = nullptr;
    Codec codec_ = Codec::H264;
    int width_ = 0, height_ = 0, fps_ = 30;
    std::vector<SurfaceEntry> surfaces_;
    char lastError_[256] = {};
};

class GpuEncoder
{
public:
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
        duration_ = 10000000LL / fps_;
        if (!device_ || !context_ || inWidth_ <= 0 || inHeight_ <= 0 || width_ <= 0 || height_ <= 0)
            return Fail("invalid device or size");

        winrt::com_ptr<IDXGIDevice> dxgi;
        if (FAILED(device_->QueryInterface(IID_PPV_ARGS(dxgi.put())))) return Fail("IDXGIDevice unavailable");
        UINT resetToken = 0;
        if (FAILED(MFCreateDXGIDeviceManager(&resetToken, manager_.put()))) return Fail("MFCreateDXGIDeviceManager failed");
        if (FAILED(manager_->ResetDevice(dxgi.get(), resetToken))) return Fail("ResetDevice failed");
        // 后端在创建纹理前定下来：VPL 的编码表面按 16 像素对齐，槽位 NV12 纹理要按对齐后的尺寸建。
        if (nvEnc_.Start(device_, width_, height_, fps_, bitrate, codec_)) useNvEnc_ = true;
        else if (vplEnc_.Start(device_, context_, width_, height_, fps_, bitrate, codec_)) useVpl_ = true;
        else if (amfEnc_.Start(device_, width_, height_, fps_, bitrate, codec_)) useAmf_ = true;
        encWidth_ = useVpl_ ? vplEnc_.FrameWidth() : useAmf_ ? amfEnc_.FrameWidth() : width_;
        encHeight_ = useVpl_ ? vplEnc_.FrameHeight() : useAmf_ ? amfEnc_.FrameHeight() : height_;

        if (!CreateProcessor()) return false;
        if (!CreateSlots()) return false;

        if (useNvEnc_)
        {
            bool registered = true;
            for (int i = 0; i < kSlots; i++)
            {
                if (!nvEnc_.RegisterTexture(slots_[i].nv12.get(), &slots_[i].nvencResource))
                {
                    registered = false;
                    break;
                }
            }
            if (!registered) { nvEnc_.Stop(); useNvEnc_ = false; }
        }
        // MFT 只有 H.264 编码器；HEVC/AV1 在没有 GPU 后端时交给调用方回退 ffmpeg。
        if (!useNvEnc_ && !useVpl_ && !useAmf_ && codec_ != Codec::H264) return Fail("no gpu encoder and no MFT for this codec");
        if (!useNvEnc_ && !useVpl_ && !useAmf_ && !CreateMft(bitrate)) return false;

        if (!useNvEnc_ && !useVpl_ && !useAmf_)
        {
            HRESULT hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
            if (SUCCEEDED(hr)) hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
            if (FAILED(hr)) return Fail("start streaming failed", hr);
        }

        running_ = true;
        thread_ = std::thread(&GpuEncoder::ThreadMain, this);
        return true;
    }

    /**
     * 采集尺寸变化时重建编码器。Stop 会置 stopping_，Start 不会清，所以这里显式复位；
     * 后端选择标志也要清，否则 encWidth_ 会沿用上一轮 VPL/AMF 的对齐尺寸。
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
        useNvEnc_ = false;
        useVpl_ = false;
        useAmf_ = false;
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
        nvEnc_.Stop();
        vplEnc_.Stop();
        amfEnc_.Stop();
        if (mft_)
        {
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            mft_ = nullptr;
            eventGenerator_ = nullptr;
        }
        running_ = false;
    }

    bool Alive() const { return running_ && !stopping_; }
    const char *LastError() const { return lastError_; }
    const char *Backend() const { return useNvEnc_ ? "nvenc" : useVpl_ ? "vpl" : useAmf_ ? "amf" : "mft"; }

    // 卡住时 stats 线程只打印到最近一阶段，定位是拷贝、转换还是 NVENC。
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
        pending_ = slot;
        queueCv_.notify_one();
    }

private:
    static constexpr int kSlots = 3;

    NvEncEncoder nvEnc_;
    VplEncoder vplEnc_;
    AmfEncoder amfEnc_;
    Codec codec_ = Codec::H264;
    bool useNvEnc_ = false;
    bool useVpl_ = false;
    bool useAmf_ = false;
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
        NV_ENC_REGISTERED_PTR nvencResource = nullptr;
        double submittedAt = 0;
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

    bool CreateMft(int bitrate)
    {
        MFT_REGISTER_TYPE_INFO outputInfo = { MFMediaType_Video, MFVideoFormat_H264 };
        IMFActivate **acts = nullptr;
        UINT32 count = 0;
        HRESULT hr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ALL | MFT_ENUM_FLAG_SORTANDFILTER, nullptr, &outputInfo, &acts, &count);
        if (FAILED(hr)) return Fail("MFTEnumEx failed", hr);

        // 先试 Microsoft AVC DX12 Encoder，再试 NVIDIA 的 MFT。Intel QSV 在虚拟显示器
        // 下能通过类型协商但不出帧，不能作为编码路径。
        for (int pass = 0; pass < 2 && !mft_; pass++)
        {
            for (UINT32 i = 0; i < count && !mft_; i++)
            {
                LPWSTR name = nullptr;
                UINT32 length = 0;
                acts[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &name, &length);
                bool isDx12 = name && wcsstr(name, L"DX12") != nullptr;
                bool isNvidia = name && wcsstr(name, L"NVIDIA") != nullptr;
                bool wanted = pass == 0 ? isDx12 : isNvidia;
                if (!wanted)
                {
                    if (name) CoTaskMemFree(name);
                    continue;
                }
                IMFTransform *candidate = nullptr;
                hr = acts[i]->ActivateObject(IID_PPV_ARGS(&candidate));
                if (SUCCEEDED(hr) && candidate)
                {
                    bool usable = PrepareMft(candidate, bitrate);
                    if (usable) mft_.attach(candidate);
                    else candidate->Release();
                }
                if (name)
                {
                    char narrow[256] = {};
                    WideCharToMultiByte(CP_UTF8, 0, name, -1, narrow, sizeof(narrow) - 1, nullptr, nullptr);
                    Log("gpu mft %s activate=%s usable=%d", narrow, SUCCEEDED(hr) ? "ok" : "fail", mft_ ? 1 : 0);
                    CoTaskMemFree(name);
                }
            }
        }
        for (UINT32 i = 0; i < count; i++) if (acts[i]) acts[i]->Release();
        CoTaskMemFree(acts);
        if (!mft_) return Fail("no usable DX12/NVIDIA H.264 MFT");
        return true;
    }

    bool PrepareMft(IMFTransform *candidate, int bitrate)
    {
        winrt::com_ptr<IMFAttributes> attrs;
        if (FAILED(candidate->GetAttributes(attrs.put()))) return false;
        UINT32 aware = 0, async = 0;
        attrs->GetUINT32(MF_SA_D3D11_AWARE, &aware);
        if (!aware) { Log("gpu prep not d3d11 aware"); return false; }
        attrs->GetUINT32(MF_TRANSFORM_ASYNC, &async);
        if (async) attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);

        HRESULT hr = candidate->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)manager_.get());
        if (FAILED(hr)) { Log("gpu prep set manager 0x%08lX", (unsigned long)hr); return false; }

        auto output = MakeVideoType(MFVideoFormat_H264, (UINT32)width_, (UINT32)height_, (UINT32)fps_, (UINT32)bitrate);
        if (!output) return false;
        output->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High);
        hr = candidate->SetOutputType(0, output.get(), 0);
        if (FAILED(hr)) { Log("gpu prep set output 0x%08lX", (unsigned long)hr); return false; }
        auto input = MakeVideoType(MFVideoFormat_NV12, (UINT32)width_, (UINT32)height_, (UINT32)fps_, 0);
        if (!input) return false;
        hr = candidate->SetInputType(0, input.get(), 0);
        if (FAILED(hr)) { Log("gpu prep set input 0x%08lX", (unsigned long)hr); return false; }
        // 不设它时 MFT 会先攒 8 帧才出第一个输出，端到端延迟会多出约 8 个帧间隔。
        // 类型协商之后再设，Microsoft AVC DX12 Encoder 在协商前不认这个属性。
        attrs->SetUINT32(MF_LOW_LATENCY, TRUE);

        winrt::com_ptr<ICodecAPI> codec;
        if (SUCCEEDED(candidate->QueryInterface(IID_PPV_ARGS(codec.put()))))
        {
            VARIANT value;
            VariantInit(&value);
            value.vt = VT_UI4;
            value.ulVal = eAVEncCommonRateControlMode_CBR;
            codec->SetValue(&CODECAPI_AVEncCommonRateControlMode, &value);
            value.ulVal = (ULONG)bitrate;
            codec->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &value);
            // H.264 的 HRD 缓冲以字节计；缩到四分之一秒，保持 CBR 与目标码率不变。
            value.ulVal = (ULONG)(bitrate / 32);
            codec->SetValue(&CODECAPI_AVEncCommonBufferSize, &value);
            value.ulVal = 4;
            codec->SetValue(&CODECAPI_AVEncNumWorkerThreads, &value);
            value.ulVal = 0;
            codec->SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &value);
            value.ulVal = (ULONG)(fps_ * 2);
            codec->SetValue(&CODECAPI_AVEncMPVGOPSize, &value);
            VariantClear(&value);
            value.vt = VT_BOOL;
            value.boolVal = VARIANT_TRUE;
            codec->SetValue(&CODECAPI_AVLowLatencyMode, &value);
            VariantClear(&value);
        }
        hr = candidate->QueryInterface(IID_PPV_ARGS(eventGenerator_.put()));
        if (FAILED(hr)) { Log("gpu prep event generator 0x%08lX", (unsigned long)hr); return false; }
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
        if (useNvEnc_)
        {
            D3D11_VIDEO_PROCESSOR_STREAM nvStream = {};
            nvStream.Enable = TRUE;
            nvStream.OutputIndex = 0;
            nvStream.InputFrameOrField = 0;
            nvStream.pInputSurface = slots_[slot].inputView.get();
            SetStage(2);
            double nvConvertStart = NowMs();
            HRESULT nvHr = videoContext_->VideoProcessorBlt(processor_.get(), slots_[slot].outputView.get(), 0, 1, &nvStream);
            double nvConvertEnd = NowMs();
            SetStage(0);
            if (FAILED(nvHr)) { SetError("VideoProcessorBlt failed", nvHr); return false; }
            g_gpuConvertUs += (long long)((nvConvertEnd - nvConvertStart) * 1000);

            std::vector<BYTE> packet;
            bool keyframe = false;
            long long mapUs = 0, encodeUs = 0, lockUs = 0;
            SetStage(3);
            bool encoded = nvEnc_.Encode(slots_[slot].nvencResource, packet, keyframe, g_keyframeRequested.exchange(false),
                                         mapUs, encodeUs, lockUs);
            SetStage(0);
            if (!encoded) return false;
            g_gpuInputUs += mapUs + encodeUs;
            g_gpuOutputUs += lockUs;
            g_gpuFrames++;
            double nvEncMs = NowMs() - slots_[slot].submittedAt;
            g_gpuEncUs += (long long)(nvEncMs * 1000);
            if (!packet.empty())
            {
                SetStage(4);
                BroadcastAccessUnit(packet.data(), packet.size(), nvEncMs, codec_, keyframe);
                SetStage(0);
            }
            return true;
        }

        if (useAmf_)
        {
            D3D11_VIDEO_PROCESSOR_STREAM amfStream = {};
            amfStream.Enable = TRUE;
            amfStream.OutputIndex = 0;
            amfStream.InputFrameOrField = 0;
            amfStream.pInputSurface = slots_[slot].inputView.get();
            SetStage(2);
            double amfConvertStart = NowMs();
            HRESULT amfHr = videoContext_->VideoProcessorBlt(processor_.get(), slots_[slot].outputView.get(), 0, 1, &amfStream);
            double amfConvertEnd = NowMs();
            SetStage(0);
            if (FAILED(amfHr)) { SetError("VideoProcessorBlt failed", amfHr); return false; }
            g_gpuConvertUs += (long long)((amfConvertEnd - amfConvertStart) * 1000);

            std::vector<BYTE> packet;
            bool keyframe = false;
            SetStage(3);
            bool encoded = amfEnc_.Encode(slots_[slot].nv12.get(), packet, keyframe, g_keyframeRequested.exchange(false));
            SetStage(0);
            if (!encoded) { SetError(amfEnc_.LastError()); return false; }
            g_gpuFrames++;
            double amfEncMs = NowMs() - slots_[slot].submittedAt;
            g_gpuEncUs += (long long)(amfEncMs * 1000);
            if (!packet.empty())
            {
                SetStage(4);
                BroadcastAccessUnit(packet.data(), packet.size(), amfEncMs, codec_, keyframe);
                SetStage(0);
            }
            return true;
        }

        if (useVpl_)
        {
            D3D11_VIDEO_PROCESSOR_STREAM vplStream = {};
            vplStream.Enable = TRUE;
            vplStream.OutputIndex = 0;
            vplStream.InputFrameOrField = 0;
            vplStream.pInputSurface = slots_[slot].inputView.get();
            SetStage(2);
            double vplConvertStart = NowMs();
            HRESULT vplHr = videoContext_->VideoProcessorBlt(processor_.get(), slots_[slot].outputView.get(), 0, 1, &vplStream);
            double vplConvertEnd = NowMs();
            SetStage(0);
            if (FAILED(vplHr)) { SetError("VideoProcessorBlt failed", vplHr); return false; }
            g_gpuConvertUs += (long long)((vplConvertEnd - vplConvertStart) * 1000);

            std::vector<BYTE> packet;
            bool keyframe = false;
            SetStage(3);
            bool encoded = vplEnc_.Encode(slots_[slot].nv12.get(), packet, keyframe, g_keyframeRequested.exchange(false));
            SetStage(0);
            if (!encoded) { SetError(vplEnc_.LastError()); return false; }
            g_gpuFrames++;
            double vplEncMs = NowMs() - slots_[slot].submittedAt;
            g_gpuEncUs += (long long)(vplEncMs * 1000);
            if (!packet.empty())
            {
                SetStage(4);
                BroadcastAccessUnit(packet.data(), packet.size(), vplEncMs, codec_, keyframe);
                SetStage(0);
            }
            return true;
        }

        D3D11_VIDEO_PROCESSOR_STREAM stream = {};
        stream.Enable = TRUE;
        stream.OutputIndex = 0;
        stream.InputFrameOrField = 0;
        stream.pInputSurface = slots_[slot].inputView.get();

        double convertStart = NowMs();
        HRESULT hr = videoContext_->VideoProcessorBlt(processor_.get(), slots_[slot].outputView.get(), 0, 1, &stream);
        double convertEnd = NowMs();
        if (FAILED(hr)) { SetError("VideoProcessorBlt failed", hr); return false; }
        g_gpuConvertUs += (long long)((convertEnd - convertStart) * 1000);

        hr = slots_[slot].sample->SetSampleTime(pts_);
        if (FAILED(hr)) { SetError("SetSampleTime failed", hr); return false; }
        hr = slots_[slot].sample->SetSampleDuration(duration_);
        if (FAILED(hr)) { SetError("SetSampleDuration failed", hr); return false; }
        pts_ += duration_;

        double inputStart = NowMs();
        hr = mft_->ProcessInput(0, slots_[slot].sample.get(), 0);
        double inputEnd = NowMs();
        if (FAILED(hr))
        {
            if (hr == MF_E_NOTACCEPTING) { g_gpuDrops++; return true; }
            SetError("ProcessInput failed", hr);
            return false;
        }
        g_gpuInputUs += (long long)((inputEnd - inputStart) * 1000);

        if (!WaitOutput(slot)) return false;
        double outputEnd = NowMs();
        double encMs = outputEnd - slots_[slot].submittedAt;
        g_gpuOutputUs += (long long)((outputEnd - inputEnd) * 1000);
        g_gpuEncUs += (long long)(encMs * 1000);
        g_gpuFrames++;
        return true;
    }

    bool WaitOutput(int slot)
    {
        ULONGLONG deadline = GetTickCount64() + 1000;
        for (;;)
        {
            if (stopping_) return false;
            IMFMediaEvent *event = nullptr;
            HRESULT hr = eventGenerator_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &event);
            if (hr == MF_E_NO_EVENTS_AVAILABLE)
            {
                if (GetTickCount64() > deadline) { SetError("MFT output timeout"); return false; }
                Sleep(1);
                continue;
            }
            if (FAILED(hr)) { SetError("GetEvent failed", hr); return false; }
            MediaEventType type = MEUnknown;
            HRESULT status = S_OK;
            event->GetType(&type);
            event->GetStatus(&status);
            event->Release();
            if (type == METransformHaveOutput)
            {
                if (FAILED(status)) { SetError("MFT output error", status); return false; }
                return ProcessOutput(slot);
            }
            if (type == MEError) { SetError("MFT error event", status); return false; }
        }
    }

    bool ProcessOutput(int slot)
    {
        MFT_OUTPUT_STREAM_INFO info = {};
        HRESULT hr = mft_->GetOutputStreamInfo(0, &info);
        if (FAILED(hr)) { SetError("GetOutputStreamInfo failed", hr); return false; }
        const bool providesSamples = (info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;

        MFT_OUTPUT_DATA_BUFFER output = {};
        output.dwStreamID = 0;
        winrt::com_ptr<IMFSample> allocated;
        if (!providesSamples)
        {
            hr = MFCreateSample(allocated.put());
            if (FAILED(hr)) { SetError("MFCreateSample output failed", hr); return false; }
            winrt::com_ptr<IMFMediaBuffer> outputBuffer;
            DWORD size = info.cbSize ? info.cbSize : (DWORD)(width_ * height_ * 3 / 2);
            hr = MFCreateMemoryBuffer(size, outputBuffer.put());
            if (FAILED(hr)) { SetError("MFCreateMemoryBuffer failed", hr); return false; }
            allocated->AddBuffer(outputBuffer.get());
            output.pSample = allocated.get();
        }

        DWORD status = 0;
        hr = mft_->ProcessOutput(0, 1, &output, &status);
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE)
        {
            if (output.pSample && output.pSample != allocated.get()) output.pSample->Release();
            if (output.pEvents) output.pEvents->Release();
            return RenegotiateOutput();
        }
        if (FAILED(hr))
        {
            if (output.pSample && output.pSample != allocated.get()) output.pSample->Release();
            if (output.pEvents) output.pEvents->Release();
            if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
            SetError("ProcessOutput failed", hr);
            return false;
        }

        IMFSample *sample = output.pSample ? output.pSample : allocated.get();
        if (sample)
        {
            winrt::com_ptr<IMFMediaBuffer> contiguous;
            if (SUCCEEDED(sample->ConvertToContiguousBuffer(contiguous.put())))
            {
                BYTE *data = nullptr;
                DWORD maxLength = 0, currentLength = 0;
                if (SUCCEEDED(contiguous->Lock(&data, &maxLength, &currentLength)) && currentLength > 0)
                {
                    double encMs = NowMs() - slots_[slot].submittedAt;
                    BroadcastAccessUnit(data, currentLength, encMs, Codec::H264, -1);
                }
                if (data) contiguous->Unlock();
            }
        }
        if (output.pSample && output.pSample != allocated.get()) output.pSample->Release();
        if (output.pEvents) output.pEvents->Release();
        return true;
    }

    bool RenegotiateOutput()
    {
        for (DWORD index = 0; index < 8; index++)
        {
            winrt::com_ptr<IMFMediaType> type;
            HRESULT hr = mft_->GetOutputAvailableType(0, index, type.put());
            if (hr == MF_E_NO_MORE_TYPES) break;
            if (SUCCEEDED(hr) && SUCCEEDED(mft_->SetOutputType(0, type.get(), 0))) return true;
        }
        SetError("output type renegotiation failed");
        return false;
    }

    ID3D11Device *device_ = nullptr;
    ID3D11DeviceContext *context_ = nullptr;
    winrt::com_ptr<ID3D11VideoDevice> videoDevice_;
    winrt::com_ptr<ID3D11VideoContext> videoContext_;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> enumerator_;
    winrt::com_ptr<ID3D11VideoProcessor> processor_;
    winrt::com_ptr<IMFDXGIDeviceManager> manager_;
    winrt::com_ptr<IMFTransform> mft_;
    winrt::com_ptr<IMFMediaEventGenerator> eventGenerator_;
    Slot slots_[kSlots];
    int inWidth_ = 0, inHeight_ = 0, outWidth_ = 0, outHeight_ = 0, width_ = 0, height_ = 0, fps_ = 30, bitrate_ = 0;
    LONGLONG duration_ = 0, pts_ = 0;
    std::thread thread_;
    std::mutex queueLock_;
    std::condition_variable queueCv_;
    int pending_ = -1;
    std::atomic<bool> running_{ false }, stopping_{ false };
    char lastError_[256] = "unknown";
};

// Annex-B 输出按现有协议切出访问单元；AV1 是 OBU 流，NVENC 每次 lock 就是一帧，整包发。
// keyHint 为 -1 时靠 NAL 类型判断关键帧，0/1 表示编码器已经给出答案。
static void BroadcastAccessUnit(const BYTE *data, size_t size, double encMs, Codec codec, int keyHint)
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
    Broadcast(buffer.data(), (int)usable, key);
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
        VplEncoder encoder;
        if (encoder.Start(device, context, 640, 480, 30, 1000000, entry.codec))
        {
            if (found++ > 0) codecs += ",";
            codecs += JsonString(entry.name);
            encoder.Stop();
        }
        else if (reason.empty())
        {
            reason = encoder.LastError();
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
        AmfEncoder encoder;
        if (encoder.Start(device, 640, 480, 30, 1000000, entry.codec))
        {
            if (found++ > 0) codecs += ",";
            codecs += JsonString(entry.name);
            encoder.Stop();
        }
        else if (reason.empty())
        {
            reason = encoder.LastError();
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
    int fps = 30, bitrate = 8000000, port = 17800, seconds = 0, quality = 0;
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

    std::atomic<int> captureWidth{ width }, captureHeight{ height };
    std::atomic<double> lastFrameAt{ NowMs() };
    std::atomic<long long> captureFrames{ 0 };
    std::atomic<long long> lastCaptureQpc{ 0 };
    static double writeTimes[512];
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
            // 回调被调度晚时帧池可能排着旧帧；只把最新一帧交给编码线程。
            while (auto next = pool.TryGetNextFrame()) frame = next;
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
