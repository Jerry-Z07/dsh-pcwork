// NVENC 直连编码后端。GpuEncoder 用它预注册输入纹理，其余调用走 IVideoEncoder。
#pragma once
#include "encoder.h"
#include "nvEncodeAPI.h"

class INvencEncoder : public IVideoEncoder
{
public:
    virtual bool RegisterTexture(ID3D11Texture2D *texture, void **out) = 0;
};

// NVENC 三个 codec 共用同一套会话与预设，只有 GUID 和码流配置字段不同。
inline const GUID &NvEncCodecGuid(Codec codec)
{
    if (codec == Codec::Hevc) return NV_ENC_CODEC_HEVC_GUID;
    if (codec == Codec::Av1) return NV_ENC_CODEC_AV1_GUID;
    return NV_ENC_CODEC_H264_GUID;
}

std::unique_ptr<INvencEncoder> CreateNvEncEncoder();
