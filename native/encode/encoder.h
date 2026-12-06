// 编码后端的公共契约。stream_server 只按接口选择与驱动编码器，不区分具体实现。
#pragma once
#include <windows.h>
#include <d3d11.h>
#include <mfidl.h>
#include <atomic>
#include <memory>
#include <string>
#include <vector>

enum class Codec { H264, Hevc, Av1 };

inline Codec CodecOf(const std::string &encoder)
{
    if (encoder.rfind("hevc", 0) == 0 || encoder.rfind("libx265", 0) == 0) return Codec::Hevc;
    if (encoder.rfind("av1", 0) == 0 || encoder.rfind("libsvtav1", 0) == 0 || encoder.rfind("libaom", 0) == 0) return Codec::Av1;
    return Codec::H264;
}

inline const char *CodecTag(Codec codec)
{
    if (codec == Codec::Hevc) return "hevc";
    if (codec == Codec::Av1) return "av1";
    return "h264";
}

// 编码器启动参数。MFT 之外的实现忽略 deviceManager。
struct EncoderParams
{
    ID3D11Device *device = nullptr;
    ID3D11DeviceContext *context = nullptr;
    IMFDXGIDeviceManager *deviceManager = nullptr;
    int width = 0;
    int height = 0;
    int fps = 30;
    int bitrate = 0;
    Codec codec = Codec::H264;
};

// 各后端按需填写自己产生的阶段耗时，未使用的字段保持 0。
struct EncoderTimings
{
    long long mapUs = 0;
    long long encodeUs = 0;
    long long lockUs = 0;
    long long inputUs = 0;
    long long outputUs = 0;
};

// 一次编码输入。texture 是 NV12 纹理，registeredResource 是 NVENC 预注册句柄，sample 是 MFT 输入样本。
struct EncoderFrame
{
    ID3D11Texture2D *texture = nullptr;
    void *registeredResource = nullptr;
    IMFSample *sample = nullptr;
    bool forceKeyframe = false;
    const std::atomic<bool> *cancel = nullptr;
    EncoderTimings *timings = nullptr;
};

enum class EncodeStatus { Ok, Dropped, Failed };

class IVideoEncoder
{
public:
    virtual ~IVideoEncoder() = default;
    virtual bool Start(const EncoderParams &params) = 0;
    // packet 为完整访问单元；Ok 且 packet 为空表示编码器本次没有输出。
    virtual EncodeStatus Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe) = 0;
    virtual void Stop() = 0;
    virtual const char *LastError() const = 0;
    virtual int FrameWidth() const = 0;
    virtual int FrameHeight() const = 0;
};
