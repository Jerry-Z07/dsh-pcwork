#include "encoder_nvenc.h"
#include "encoder_util.h"
#include <cstdio>
#include <utility>

// NVENC 直连编码：NVENC 自己的 D3D11 输入纹理与 VideoProcessor 输出复用同一张
// NV12 纹理，省掉 MFT 的 ProcessInput/ProcessOutput 事件往返。只加载
// nvEncodeAPI64.dll，不依赖 nvEncodeAPI.lib；驱动不支持时由调用方回退 MFT 或 ffmpeg。
class NvEncEncoder final : public INvencEncoder
{
public:
    ~NvEncEncoder() { Stop(); }

    bool Start(const EncoderParams &params) override
    {
        ID3D11Device *device = params.device;
        const int width = params.width;
        const int height = params.height;
        const int fps = params.fps;
        const int bitrate = params.bitrate;
        codec_ = params.codec;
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
        // 同时声明码流不含重排：不带这个标志时，解码器按 level 推出 max_num_reorder_frames，
        // 1080p 上是 4，硬件解码会攒满 4 到 6 帧才出图，实测多出 190ms。
        if (codec_ == Codec::H264)
        {
            config.encodeCodecConfig.h264Config.idrPeriod = (uint32_t)(fps * 2);
            config.encodeCodecConfig.h264Config.repeatSPSPPS = 1;
            config.encodeCodecConfig.h264Config.h264VUIParameters.bitstreamRestrictionFlag = 1;
        }
        else if (codec_ == Codec::Hevc)
        {
            config.encodeCodecConfig.hevcConfig.idrPeriod = (uint32_t)(fps * 2);
            config.encodeCodecConfig.hevcConfig.repeatSPSPPS = 1;
            config.encodeCodecConfig.hevcConfig.hevcVUIParameters.bitstreamRestrictionFlag = 1;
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

    void Stop() override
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

    bool RegisterTexture(ID3D11Texture2D *texture, void **out) override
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
    EncodeStatus Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe) override
    {
        NV_ENC_REGISTERED_PTR registered = frame.registeredResource;
        const bool forceIdr = frame.forceKeyframe;
        long long mapUs = 0, encodeUs = 0, lockUs = 0;
        double t0 = NowMs();
        NV_ENC_MAP_INPUT_RESOURCE map = {};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = registered;
        if (functions_.nvEncMapInputResource(encoder_, &map) != NV_ENC_SUCCESS)
            return EncodeFail("nvEncMapInputResource failed");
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
            return EncodeFail("nvEncEncodePicture failed");
        }
        double t2 = NowMs();

        NV_ENC_LOCK_BITSTREAM lock = {};
        lock.version = NV_ENC_LOCK_BITSTREAM_VER;
        lock.outputBitstream = bitstream_;
        lock.doNotWait = 0;
        if (functions_.nvEncLockBitstream(encoder_, &lock) != NV_ENC_SUCCESS)
        {
            functions_.nvEncUnmapInputResource(encoder_, map.mappedResource);
            return EncodeFail("nvEncLockBitstream failed");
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
        if (frame.timings)
        {
            frame.timings->mapUs += mapUs;
            frame.timings->encodeUs += encodeUs;
            frame.timings->lockUs += lockUs;
        }
        return EncodeStatus::Ok;
    }

    const char *LastError() const override { return lastError_; }
    int FrameWidth() const override { return width_; }
    int FrameHeight() const override { return height_; }

private:
    bool Fail(const char *what)
    {
        snprintf(lastError_, sizeof(lastError_), "%s", what);
        Log("gpu nvenc %s", what);
        return false;
    }

    EncodeStatus EncodeFail(const char *what)
    {
        Fail(what);
        return EncodeStatus::Failed;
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

std::unique_ptr<INvencEncoder> CreateNvEncEncoder()
{
    return std::make_unique<NvEncEncoder>();
}
