#include "encoder_vpl.h"
#include "encoder_util.h"
#include "vpl/mfxdispatcher.h"
#include "vpl/mfxvideo.h"
#include <cstdio>
#include <utility>

// Intel oneVPL 直连编码。走 2.x dispatcher（libvpl.dll），编码表面由运行时分配，
// 每帧在 GPU 内拷贝一次，不需要 ffmpeg，也不回读 CPU。
class VplEncoder final : public IVideoEncoder
{
public:
    ~VplEncoder() { Stop(); }

    bool Start(const EncoderParams &params) override
    {
        ID3D11Device *device = params.device;
        ID3D11DeviceContext *context = params.context;
        const int width = params.width;
        const int height = params.height;
        const int fps = params.fps;
        const int bitrate = params.bitrate;
        const Codec codec = params.codec;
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

    void Stop() override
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
    const char *LastError() const override { return lastError_; }
    int FrameWidth() const override { return frameWidth_; }
    int FrameHeight() const override { return frameHeight_; }

    // 输入纹理尺寸必须是 FrameWidth()×FrameHeight()，多余的边由 VideoProcessor 留空，
    // 编码器按 CropW/CropH 裁掉。
    EncodeStatus Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe) override
    {
        ID3D11Texture2D *nv12 = frame.texture;
        const bool forceKeyframe = frame.forceKeyframe;
        packet.clear();
        keyframe = false;
        if (!ready_) return EncodeStatus::Failed;

        mfxFrameSurface1 *surface = nullptr;
        mfxStatus sts = GetSurface(session_, &surface);
        if (sts != MFX_ERR_NONE || !surface) { SetError("vpl get surface failed"); return EncodeStatus::Failed; }

        mfxHDL handle = nullptr;
        mfxResourceType resource = MFX_RESOURCE_SYSTEM_SURFACE;
        sts = surface->FrameInterface->GetNativeHandle(surface, &handle, &resource);
        if (sts != MFX_ERR_NONE || !handle)
        {
            surface->FrameInterface->Release(surface);
            SetError("vpl surface handle failed");
            return EncodeStatus::Failed;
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
            return EncodeStatus::Failed;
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
        if (sts == MFX_ERR_MORE_DATA) return EncodeStatus::Ok;
        if (sts != MFX_ERR_NONE)
        {
            char msg[64] = {};
            snprintf(msg, sizeof(msg), "vpl encode failed %d", (int)sts);
            SetError(msg);
            return EncodeStatus::Failed;
        }
        if (sync)
        {
            sts = Sync(session_, sync, MFX_INFINITE);
            if (sts != MFX_ERR_NONE) { char msg[64] = {}; snprintf(msg, sizeof(msg), "vpl sync failed %d", (int)sts); SetError(msg); return EncodeStatus::Failed; }
        }
        if (bitstream.DataLength == 0) return EncodeStatus::Ok;

        packet.assign(bitstream.Data, bitstream.Data + bitstream.DataLength);
        if (codec_ == Codec::Av1) keyframe = HasSequenceHeaderObu(packet.data(), (uint32_t)packet.size());
        else
        {
            for (auto &span : SplitNals(packet, codec_))
            {
                if (IsKeyNal(codec_, span.type)) { keyframe = true; break; }
            }
        }
        return EncodeStatus::Ok;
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

std::unique_ptr<IVideoEncoder> CreateVplEncoder()
{
    return std::make_unique<VplEncoder>();
}
