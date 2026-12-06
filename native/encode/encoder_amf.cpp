#include "encoder_amf.h"
#include "encoder_util.h"
#include "amf/core/Factory.h"
#include "amf/core/Context.h"
#include "amf/core/Surface.h"
#include "amf/core/Buffer.h"
#include "amf/components/VideoEncoderVCE.h"
#include "amf/components/VideoEncoderHEVC.h"
#include "amf/components/VideoEncoderAV1.h"
#include <cstdio>
#include <utility>


// AMD 的 AMF 运行时（amfrt64.dll）随驱动安装；没有 AMD 适配器时 Start 直接失败，由调用方降级。
class AmfEncoder final : public IVideoEncoder
{
public:
    ~AmfEncoder() { Stop(); }

    bool Start(const EncoderParams &params) override
    {
        ID3D11Device *device = params.device;
        const int width = params.width;
        const int height = params.height;
        const int fps = params.fps;
        const int bitrate = params.bitrate;
        Stop();
        codec_ = params.codec;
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

    void Stop() override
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
    const char *LastError() const override { return lastError_; }
    int FrameWidth() const override { return width_; }
    int FrameHeight() const override { return height_; }

    // 输入纹理按原尺寸交给 AMF，编码器自己处理内部的 16 像素对齐。
    EncodeStatus Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe) override
    {
        ID3D11Texture2D *nv12 = frame.texture;
        const bool forceKeyframe = frame.forceKeyframe;
        packet.clear();
        keyframe = false;
        if (!encoder_) return EncodeStatus::Failed;
        amf::AMFSurface *surface = SurfaceFor(nv12);
        if (!surface) { SetError("amf surface failed"); return EncodeStatus::Failed; }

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
        if (res != AMF_OK) { char msg[64] = {}; snprintf(msg, sizeof(msg), "amf submit failed %d", (int)res); SetError(msg); return EncodeStatus::Failed; }

        for (int spin = 0; spin < 200; ++spin)
        {
            if (Pull(packet, keyframe)) return EncodeStatus::Ok;
            Sleep(1);
        }
        return EncodeStatus::Ok;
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

std::unique_ptr<IVideoEncoder> CreateAmfEncoder()
{
    return std::make_unique<AmfEncoder>();
}
