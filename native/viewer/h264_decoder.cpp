// H.264 解码实现：硬件 MFT 输出 D3D11 的 NV12 纹理，经 ID3D11VideoProcessor 转 BGRA；
// 硬件不可用或运行失败时回退到 Media Foundation 同步软解，软解结果仍是 CPU 的 BGRA。
#include "h264_decoder.h"

#include <strmif.h>
#include <codecapi.h>
#include <dxgi.h>
#include <emmintrin.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>

#include <algorithm>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <cwchar>

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "strmiids.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "d3d11.lib")

namespace
{
    const UINT32 kMaxFrameSize = 4096;

    void SetUint64(IMFMediaType *type, REFGUID key, UINT64 value)
    {
        type->SetUINT64(key, value);
    }

    double NowMs()
    {
        static const double ticksPerMs = [] {
            LARGE_INTEGER frequency = {};
            QueryPerformanceFrequency(&frequency);
            return (double)frequency.QuadPart / 1000.0;
        }();
        LARGE_INTEGER counter = {};
        QueryPerformanceCounter(&counter);
        return (double)counter.QuadPart / ticksPerMs;
    }

    std::string Narrow(const std::wstring &text)
    {
        if (text.empty()) return {};
        const int size = WideCharToMultiByte(CP_UTF8, 0, text.c_str(), (int)text.size(), nullptr, 0, nullptr, nullptr);
        if (size <= 0) return {};
        std::string out((size_t)size, '\0');
        WideCharToMultiByte(CP_UTF8, 0, text.c_str(), (int)text.size(), out.data(), size, nullptr, nullptr);
        return out;
    }

    std::wstring MftName(IMFActivate *activate)
    {
        LPWSTR name = nullptr;
        UINT32 length = 0;
        if (FAILED(activate->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &name, &length)) || name == nullptr)
            return {};
        (void)length;
        std::wstring out(name);
        CoTaskMemFree(name);
        return out;
    }

    // 硬件 MFT 的枚举 URL 里带 PCI 厂商号，和设备适配器对不上时换下一个候选。
    UINT32 MftVendor(IMFActivate *activate)
    {
        LPWSTR url = nullptr;
        UINT32 length = 0;
        if (FAILED(activate->GetAllocatedString(MFT_ENUM_HARDWARE_URL_Attribute, &url, &length)) || url == nullptr)
            return 0;
        (void)length;
        UINT32 vendor = 0;
        const wchar_t *mark = wcsstr(url, L"VEN_");
        if (mark != nullptr)
        {
            for (int i = 0; i < 4; i++)
            {
                const wchar_t ch = mark[4 + i];
                int digit = -1;
                if (ch >= L'0' && ch <= L'9') digit = ch - L'0';
                else if (ch >= L'a' && ch <= L'f') digit = ch - L'a' + 10;
                else if (ch >= L'A' && ch <= L'F') digit = ch - L'A' + 10;
                if (digit < 0)
                {
                    vendor = 0;
                    break;
                }
                vendor = (vendor << 4) | (UINT32)digit;
            }
        }
        CoTaskMemFree(url);
        return vendor;
    }

    const char *BackendTag(const std::wstring &name)
    {
        if (name.find(L"NVIDIA") != std::wstring::npos) return "nvdec";
        if (name.find(L"Intel") != std::wstring::npos) return "qsv";
        if (name.find(L"AMD") != std::wstring::npos || name.find(L"Radeon") != std::wstring::npos) return "amd";
        if (name.find(L"Microsoft") != std::wstring::npos) return "ms-d3d11";
        return "mft";
    }

    bool MakeInputSample(const BYTE *data, size_t size, IMFSample **sample)
    {
        Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
        if (FAILED(MFCreateMemoryBuffer((DWORD)size, &buffer))) return false;
        BYTE *dst = nullptr;
        if (FAILED(buffer->Lock(&dst, nullptr, nullptr))) return false;
        std::memcpy(dst, data, size);
        buffer->Unlock();
        buffer->SetCurrentLength((DWORD)size);
        Microsoft::WRL::ComPtr<IMFSample> created;
        if (FAILED(MFCreateSample(&created)) || FAILED(created->AddBuffer(buffer.Get()))) return false;
        *sample = created.Detach();
        return true;
    }

    std::string Failed(const char *what, HRESULT hr)
    {
        char text[160];
        snprintf(text, sizeof(text), "%s (0x%08lX)", what, (unsigned long)hr);
        return text;
    }
}

H264Decoder::~H264Decoder()
{
    Stop();
}

bool H264Decoder::Start(int width, int height, DecodeMode mode, ID3D11Device *device, ID3D11DeviceContext *context)
{
    Stop();
    if (width <= 0 || height <= 0 || width > (int)kMaxFrameSize || height > (int)kMaxFrameSize)
        return false;
    width_ = width;
    height_ = height;
    mode_ = mode;
    device_ = device;
    context_ = context;
    if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)))
    {
        Logf("decode mfstartup failed");
        return false;
    }
    started_ = true;
    if (StartMft()) return true;
    Stop();
    return false;
}

void H264Decoder::Stop()
{
    ReleaseMft();
    device_.Reset();
    context_.Reset();
    if (started_)
    {
        MFShutdown();
        started_ = false;
    }
    path_ = DecodePath::None;
    backend_.clear();
    fallbackReason_.clear();
    keyframeRequest_ = false;
}

void H264Decoder::Restart()
{
    if (!started_) return;
    ReleaseMft();
    StartMft();
}

void H264Decoder::OnDeviceLost()
{
    if (path_ == DecodePath::Hardware) Fallback("device_lost");
    device_.Reset();
    context_.Reset();
}

const char *H264Decoder::pathName() const
{
    switch (path_)
    {
    case DecodePath::Hardware: return "hardware";
    case DecodePath::Software: return "software";
    default: return "none";
    }
}

bool H264Decoder::ConsumeKeyframeRequest()
{
    const bool requested = keyframeRequest_;
    keyframeRequest_ = false;
    return requested;
}

bool H264Decoder::StartMft()
{
    fallbackReason_.clear();
    if (mode_ != DecodeMode::Software)
    {
        if (StartHardware()) return true;
        if (fallbackReason_.empty()) fallbackReason_ = "hardware_unavailable";
    }
    if (!StartSoftware())
    {
        path_ = DecodePath::None;
        Logf("decode path=none reason=software_init_failed");
        return false;
    }
    if (mode_ == DecodeMode::Software)
    {
        fallbackReason_ = "forced";
        Logf("decode path=software reason=forced backend=%s", backend_.c_str());
    }
    else
    {
        Logf("decode path=software reason=%s backend=%s", fallbackReason_.c_str(), backend_.c_str());
    }
    return true;
}

bool H264Decoder::StartHardware()
{
    if (!device_ || !context_)
    {
        fallbackReason_ = "no_d3d_device";
        return false;
    }
    deviceVendor_ = 0;
    if (FAILED(device_->QueryInterface(IID_PPV_ARGS(&videoDevice_))) || !videoDevice_)
    {
        fallbackReason_ = "no_video_device";
        return false;
    }
    if (FAILED(context_->QueryInterface(IID_PPV_ARGS(&videoContext_))) || !videoContext_)
    {
        fallbackReason_ = "no_video_context";
        ReleaseHardware();
        return false;
    }
    Microsoft::WRL::ComPtr<IDXGIDevice> dxgiDevice;
    Microsoft::WRL::ComPtr<IDXGIAdapter> adapter;
    if (SUCCEEDED(device_->QueryInterface(IID_PPV_ARGS(&dxgiDevice))) &&
        SUCCEEDED(dxgiDevice->GetAdapter(&adapter)) && adapter)
    {
        DXGI_ADAPTER_DESC desc = {};
        if (SUCCEEDED(adapter->GetDesc(&desc))) deviceVendor_ = desc.VendorId;
    }

    HRESULT hr = MFCreateDXGIDeviceManager(&resetToken_, manager_.ReleaseAndGetAddressOf());
    if (FAILED(hr) || !manager_)
    {
        fallbackReason_ = "device_manager_failed";
        Logf("decode device manager failed hr=0x%08lX", (unsigned long)hr);
        ReleaseHardware();
        return false;
    }
    hr = manager_->ResetDevice(device_.Get(), resetToken_);
    if (FAILED(hr))
    {
        fallbackReason_ = "device_manager_reset_failed";
        Logf("decode device manager reset failed hr=0x%08lX", (unsigned long)hr);
        ReleaseHardware();
        return false;
    }

    MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Video, MFVideoFormat_H264 };
    MFT_REGISTER_TYPE_INFO outInfo = { MFMediaType_Video, MFVideoFormat_NV12 };
    const UINT32 flags[2] = {
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
        MFT_ENUM_FLAG_ALL | MFT_ENUM_FLAG_SORTANDFILTER,
    };
    const char *labels[2] = { "hardware", "d3d11" };
    for (int pass = 0; pass < 2; pass++)
    {
        IMFActivate **activates = nullptr;
        UINT32 count = 0;
        hr = MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, flags[pass], &inInfo, &outInfo, &activates, &count);
        Logf("decode mft enumerate pass=%s count=%u hr=0x%08lX", labels[pass], count, (unsigned long)hr);
        if (FAILED(hr)) continue;
        for (UINT32 i = 0; i < count; i++)
        {
            if (TryHardwareMft(activates[i], labels[pass]))
            {
                for (UINT32 j = 0; j < count; j++) activates[j]->Release();
                CoTaskMemFree(activates);
                return true;
            }
        }
        for (UINT32 i = 0; i < count; i++) activates[i]->Release();
        CoTaskMemFree(activates);
    }
    if (fallbackReason_.empty()) fallbackReason_ = "no_hardware_mft";
    ReleaseHardware();
    return false;
}

bool H264Decoder::TryHardwareMft(IMFActivate *activate, const char *pass)
{
    const std::wstring name = MftName(activate);
    const std::string narrow = Narrow(name);
    const UINT32 vendor = MftVendor(activate);
    if (vendor != 0 && deviceVendor_ != 0 && vendor != deviceVendor_)
    {
        Logf("decode mft skip pass=%s name=\"%s\" vendor=0x%04X device=0x%04X", pass, narrow.c_str(), vendor, deviceVendor_);
        return false;
    }

    Microsoft::WRL::ComPtr<IMFTransform> mft;
    HRESULT hr = activate->ActivateObject(IID_PPV_ARGS(&mft));
    if (FAILED(hr) || !mft)
    {
        Logf("decode mft skip pass=%s name=\"%s\" activate=0x%08lX", pass, narrow.c_str(), (unsigned long)hr);
        if (fallbackReason_.empty()) fallbackReason_ = "mft_activate_failed";
        return false;
    }
    Microsoft::WRL::ComPtr<IMFAttributes> attrs;
    if (FAILED(mft->GetAttributes(&attrs)) || !attrs)
    {
        Logf("decode mft skip pass=%s name=\"%s\" attrs=missing", pass, narrow.c_str());
        if (fallbackReason_.empty()) fallbackReason_ = "mft_attributes_missing";
        return false;
    }
    UINT32 aware = 0;
    attrs->GetUINT32(MF_SA_D3D11_AWARE, &aware);
    if (!aware)
    {
        Logf("decode mft skip pass=%s name=\"%s\" d3d11=0", pass, narrow.c_str());
        if (fallbackReason_.empty()) fallbackReason_ = "no_d3d11_mft";
        return false;
    }
    UINT32 async = 0;
    attrs->GetUINT32(MF_TRANSFORM_ASYNC, &async);
    if (async)
    {
        hr = attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);
        if (FAILED(hr))
        {
            Logf("decode mft skip pass=%s name=\"%s\" unlock=0x%08lX", pass, narrow.c_str(), (unsigned long)hr);
            if (fallbackReason_.empty()) fallbackReason_ = "async_unlock_failed";
            return false;
        }
    }
    hr = mft->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)manager_.Get());
    if (FAILED(hr))
    {
        Logf("decode mft skip pass=%s name=\"%s\" d3d_manager=0x%08lX", pass, narrow.c_str(), (unsigned long)hr);
        if (fallbackReason_.empty()) fallbackReason_ = "d3d_manager_failed";
        return false;
    }
    Microsoft::WRL::ComPtr<IMFAttributes> outAttrs;
    if (SUCCEEDED(mft->GetOutputStreamAttributes(0, &outAttrs)) && outAttrs)
        outAttrs->SetUINT32(MF_SA_D3D11_BINDFLAGS, D3D11_BIND_DECODER);
    if (!SetInputType(mft.Get()))
    {
        if (fallbackReason_.empty()) fallbackReason_ = "input_type_failed";
        return false;
    }
    attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
    Microsoft::WRL::ComPtr<ICodecAPI> codec;
    if (SUCCEEDED(mft->QueryInterface(IID_PPV_ARGS(&codec))) && codec)
    {
        VARIANT value = {};
        value.vt = VT_BOOL;
        value.boolVal = VARIANT_TRUE;
        codec->SetValue(&CODECAPI_AVLowLatencyMode, &value);
    }
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGenerator;
    if (async)
    {
        hr = mft->QueryInterface(IID_PPV_ARGS(&eventGenerator));
        if (FAILED(hr) || !eventGenerator)
        {
            Logf("decode mft skip pass=%s name=\"%s\" events=0x%08lX", pass, narrow.c_str(), (unsigned long)hr);
            if (fallbackReason_.empty()) fallbackReason_ = "event_queue_failed";
            return false;
        }
    }

    mft_ = mft;
    events_ = eventGenerator;
    async_ = async != 0;
    inputSet_ = true;
    if (!SetHardwareOutputType())
    {
        Logf("decode mft skip pass=%s name=\"%s\" output_type=missing", pass, narrow.c_str());
        if (fallbackReason_.empty()) fallbackReason_ = "output_type_failed";
        ReleaseMftOnly();
        return false;
    }
    hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    if (SUCCEEDED(hr)) hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    if (FAILED(hr))
    {
        Logf("decode mft skip pass=%s name=\"%s\" stream=0x%08lX", pass, narrow.c_str(), (unsigned long)hr);
        if (fallbackReason_.empty()) fallbackReason_ = "stream_start_failed";
        ReleaseMftOnly();
        return false;
    }

    path_ = DecodePath::Hardware;
    backend_ = BackendTag(name);
    Logf("decode path=hardware backend=%s pass=%s name=\"%s\" async=%d", backend_.c_str(), pass, narrow.c_str(), async ? 1 : 0);
    return true;
}

bool H264Decoder::StartSoftware()
{
    MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Video, MFVideoFormat_H264 };
    MFT_REGISTER_TYPE_INFO outInfo = { MFMediaType_Video, MFVideoFormat_NV12 };
    IMFActivate **activates = nullptr;
    UINT32 count = 0;
    const HRESULT enumHr = MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER,
                                     MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                                     &inInfo, &outInfo, &activates, &count);
    if (FAILED(enumHr) || count == 0)
    {
        Logf("decode software mft missing hr=0x%08lX count=%u", (unsigned long)enumHr, count);
        if (activates != nullptr) CoTaskMemFree(activates);
        return false;
    }

    bool created = false;
    for (UINT32 i = 0; i < count && !created; i++)
    {
        Microsoft::WRL::ComPtr<IMFTransform> mft;
        if (FAILED(activates[i]->ActivateObject(IID_PPV_ARGS(&mft))) || !mft) continue;
        if (!SetInputType(mft.Get())) continue;
        Microsoft::WRL::ComPtr<ICodecAPI> codec;
        if (SUCCEEDED(mft->QueryInterface(IID_PPV_ARGS(&codec))) && codec)
        {
            VARIANT value = {};
            value.vt = VT_BOOL;
            value.boolVal = VARIANT_TRUE;
            codec->SetValue(&CODECAPI_AVLowLatencyMode, &value);
        }
        mft_ = mft;
        created = true;
    }
    for (UINT32 i = 0; i < count; i++) activates[i]->Release();
    CoTaskMemFree(activates);
    if (!created) return false;

    async_ = false;
    events_.Reset();
    inputSet_ = true;
    // 输出类型留给第一个访问单元之后协商：提前写死与 SPS 不一致时，解码器会一直不出帧。
    outputSet_ = false;
    path_ = DecodePath::Software;
    backend_ = "mft-sw";
    return true;
}

bool H264Decoder::SetInputType(IMFTransform *mft)
{
    Microsoft::WRL::ComPtr<IMFMediaType> inType;
    if (FAILED(MFCreateMediaType(&inType))) return false;
    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    // 输入类型不写画面尺寸：尺寸由码流 SPS 决定，写死会在流尺寸变化后与码流不一致。
    SetUint64(inType.Get(), MF_MT_FRAME_RATE, ((UINT64)30 << 32) | 1);
    SetUint64(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1 << 32) | 1);
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    const HRESULT hr = mft->SetInputType(0, inType.Get(), 0);
    if (FAILED(hr))
    {
        Logf("decode set input type failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }
    return true;
}

bool H264Decoder::SetHardwareOutputType()
{
    outputSet_ = false;
    if (!mft_) return false;
    for (DWORD i = 0;; i++)
    {
        Microsoft::WRL::ComPtr<IMFMediaType> type;
        const HRESULT hr = mft_->GetOutputAvailableType(0, i, &type);
        if (hr == MF_E_NO_MORE_TYPES) break;
        if (FAILED(hr)) break;
        GUID subtype = {};
        if (FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != MFVideoFormat_NV12) continue;
        if (SUCCEEDED(mft_->SetOutputType(0, type.Get(), 0)))
        {
            outputSet_ = true;
            return true;
        }
    }
    return false;
}

bool H264Decoder::EnsureProcessor(UINT width, UINT height)
{
    if (processor_ && processorWidth_ == width && processorHeight_ == height) return true;
    inputViews_.clear();
    outputView_.Reset();
    bgraTexture_.Reset();
    processor_.Reset();
    processorEnum_.Reset();
    if (!videoDevice_ || !videoContext_ || !device_) return false;

    D3D11_VIDEO_PROCESSOR_CONTENT_DESC content = {};
    content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    content.InputWidth = width;
    content.InputHeight = height;
    content.OutputWidth = width;
    content.OutputHeight = height;
    content.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
    HRESULT hr = videoDevice_->CreateVideoProcessorEnumerator(&content, &processorEnum_);
    if (FAILED(hr))
    {
        Logf("decode processor enumerator failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }
    hr = videoDevice_->CreateVideoProcessor(processorEnum_.Get(), 0, &processor_);
    if (FAILED(hr))
    {
        Logf("decode processor failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }
    // 码流是 BT.709 有限范围，交换链要全范围 BGRA。
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE inputColor = {};
    inputColor.Usage = 0;
    inputColor.YCbCr_Matrix = 1;
    inputColor.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE outputColor = {};
    outputColor.Usage = 0;
    outputColor.RGB_Range = 0;
    outputColor.YCbCr_Matrix = 1;
    outputColor.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
    videoContext_->VideoProcessorSetStreamColorSpace(processor_.Get(), 0, &inputColor);
    videoContext_->VideoProcessorSetOutputColorSpace(processor_.Get(), &outputColor);
    videoContext_->VideoProcessorSetStreamFrameFormat(processor_.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);

    D3D11_TEXTURE2D_DESC texture = {};
    texture.Width = width;
    texture.Height = height;
    texture.MipLevels = 1;
    texture.ArraySize = 1;
    texture.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    texture.SampleDesc.Count = 1;
    texture.Usage = D3D11_USAGE_DEFAULT;
    texture.BindFlags = D3D11_BIND_RENDER_TARGET;
    hr = device_->CreateTexture2D(&texture, nullptr, &bgraTexture_);
    if (FAILED(hr))
    {
        Logf("decode bgra texture failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view = {};
    view.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    view.Texture2D.MipSlice = 0;
    hr = videoDevice_->CreateVideoProcessorOutputView(bgraTexture_.Get(), processorEnum_.Get(), &view, &outputView_);
    if (FAILED(hr))
    {
        Logf("decode output view failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }
    processorWidth_ = width;
    processorHeight_ = height;
    return true;
}

ID3D11VideoProcessorInputView *H264Decoder::HardwareInputView(ID3D11Texture2D *texture, UINT slice)
{
    for (const InputView &cached : inputViews_)
        if (cached.texture == texture && cached.slice == slice) return cached.view.Get();
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc = {};
    desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    desc.Texture2D.MipSlice = 0;
    desc.Texture2D.ArraySlice = slice;
    Microsoft::WRL::ComPtr<ID3D11VideoProcessorInputView> view;
    const HRESULT hr = videoDevice_->CreateVideoProcessorInputView(texture, processorEnum_.Get(), &desc, &view);
    if (FAILED(hr))
    {
        Logf("decode input view failed hr=0x%08lX", (unsigned long)hr);
        return nullptr;
    }
    if (inputViews_.size() >= 64) inputViews_.clear();
    inputViews_.push_back(InputView{ texture, slice, view });
    return inputViews_.back().view.Get();
}

bool H264Decoder::ConvertHardwareFrame(IMFSample *sample, DecodeFrame *frame)
{
    if (sample == nullptr) return false;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(sample->GetBufferByIndex(0, &buffer)) || !buffer)
    {
        Logf("decode hardware sample has no buffer");
        return false;
    }
    Microsoft::WRL::ComPtr<IMFDXGIBuffer> dxgi;
    if (FAILED(buffer->QueryInterface(IID_PPV_ARGS(&dxgi))) || !dxgi)
    {
        Logf("decode hardware output is not d3d11");
        return false;
    }
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    if (FAILED(dxgi->GetResource(IID_PPV_ARGS(&texture))) || !texture)
    {
        Logf("decode hardware output resource failed");
        return false;
    }
    UINT slice = 0;
    dxgi->GetSubresourceIndex(&slice);
    D3D11_TEXTURE2D_DESC desc = {};
    texture->GetDesc(&desc);
    if (desc.Format != DXGI_FORMAT_NV12)
    {
        Logf("decode hardware output format=%u", (unsigned)desc.Format);
        return false;
    }
    if (!EnsureProcessor(desc.Width, desc.Height)) return false;
    ID3D11VideoProcessorInputView *inputView = HardwareInputView(texture.Get(), slice);
    if (inputView == nullptr) return false;

    D3D11_VIDEO_PROCESSOR_STREAM stream = {};
    stream.Enable = TRUE;
    stream.OutputIndex = 0;
    stream.InputFrameOrField = 0;
    stream.pInputSurface = inputView;
    const double start = NowMs();
    const HRESULT hr = videoContext_->VideoProcessorBlt(processor_.Get(), outputView_.Get(), 0, 1, &stream);
    lastConvertMs_ = NowMs() - start;
    if (FAILED(hr))
    {
        Logf("decode video processor failed hr=0x%08lX", (unsigned long)hr);
        return false;
    }

    width_ = (int)desc.Width;
    height_ = (int)desc.Height;
    frame->produced = true;
    frame->gpu = true;
    frame->texture = bgraTexture_.Get();
    frame->width = width_;
    frame->height = height_;
    return true;
}

bool H264Decoder::ProcessHardwareOutput(DecodeFrame *frame, bool *produced)
{
    *produced = false;
    if (!mft_) return false;
    for (int attempt = 0; attempt < 4; attempt++)
    {
        MFT_OUTPUT_STREAM_INFO info = {};
        const HRESULT infoHr = mft_->GetOutputStreamInfo(0, &info);
        if (FAILED(infoHr))
        {
            Logf("decode output info failed hr=0x%08lX", (unsigned long)infoHr);
            return false;
        }
        const bool providesSamples = (info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;
        MFT_OUTPUT_DATA_BUFFER output = {};
        output.dwStreamID = 0;
        Microsoft::WRL::ComPtr<IMFSample> allocated;
        if (!providesSamples)
        {
            const DWORD bufferSize = info.cbSize ? info.cbSize : (DWORD)((size_t)width_ * height_ * 3 / 2);
            Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
            if (FAILED(MFCreateMemoryBuffer(bufferSize, &buffer)) ||
                FAILED(MFCreateSample(&allocated)) ||
                FAILED(allocated->AddBuffer(buffer.Get())))
            {
                Logf("decode output sample failed");
                return false;
            }
            output.pSample = allocated.Get();
        }
        DWORD status = 0;
        const HRESULT hr = mft_->ProcessOutput(0, 1, &output, &status);
        if (output.pEvents) output.pEvents->Release();
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE || hr == MF_E_TRANSFORM_TYPE_NOT_SET)
        {
            if (providesSamples && output.pSample) output.pSample->Release();
            if (!SetHardwareOutputType())
            {
                Logf("decode output type failed");
                return false;
            }
            continue;
        }
        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT || hr == E_UNEXPECTED)
        {
            if (providesSamples && output.pSample) output.pSample->Release();
            return true;
        }
        if (FAILED(hr))
        {
            if (providesSamples && output.pSample) output.pSample->Release();
            Logf("decode process output failed hr=0x%08lX", (unsigned long)hr);
            return false;
        }
        Microsoft::WRL::ComPtr<IMFSample> sample;
        if (providesSamples)
        {
            if (output.pSample == nullptr) return true;
            sample.Attach(output.pSample);
        }
        else
        {
            sample = allocated;
        }
        const bool converted = ConvertHardwareFrame(sample.Get(), frame);
        if (converted) *produced = frame->produced;
        return converted;
    }
    Logf("decode output type not settled");
    return false;
}

H264Decoder::HardwareEvent H264Decoder::PumpHardwareEvent(double timeoutMs, DecodeFrame *frame)
{
    if (!events_) return HardwareEvent::Error;
    const ULONGLONG deadline = GetTickCount64() + (ULONGLONG)timeoutMs;
    for (;;)
    {
        IMFMediaEvent *event = nullptr;
        const HRESULT hr = events_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &event);
        if (hr == MF_E_NO_EVENTS_AVAILABLE)
        {
            if (GetTickCount64() >= deadline) return HardwareEvent::Timeout;
            Sleep(1);
            continue;
        }
        if (FAILED(hr))
        {
            Logf("decode event queue failed hr=0x%08lX", (unsigned long)hr);
            return HardwareEvent::Error;
        }
        if (event == nullptr) continue;
        MediaEventType type = MEUnknown;
        HRESULT status = S_OK;
        event->GetType(&type);
        event->GetStatus(&status);
        event->Release();
        if (FAILED(status))
        {
            Logf("decode event status failed hr=0x%08lX", (unsigned long)status);
            return HardwareEvent::Error;
        }
        if (type == METransformNeedInput)
        {
            needInput_++;
            return HardwareEvent::NeedInput;
        }
        if (type == METransformHaveOutput)
        {
            bool produced = false;
            if (!ProcessHardwareOutput(frame, &produced)) return HardwareEvent::Error;
            if (produced) return HardwareEvent::Output;
            continue;
        }
        if (type == MEError)
        {
            Logf("decode mft error hr=0x%08lX", (unsigned long)status);
            return HardwareEvent::Error;
        }
    }
}

bool H264Decoder::DecodeHardware(const BYTE *data, size_t size, DecodeFrame *frame)
{
    *frame = {};
    Microsoft::WRL::ComPtr<IMFSample> sample;
    if (!MakeInputSample(data, size, sample.GetAddressOf()))
    {
        Fallback("input_sample_failed");
        return false;
    }

    const ULONGLONG feedDeadline = GetTickCount64() + 500;
    bool accepted = false;
    while (!accepted)
    {
        if (!async_ || needInput_ > 0)
        {
            const HRESULT hr = mft_->ProcessInput(0, sample.Get(), 0);
            if (SUCCEEDED(hr))
            {
                if (async_ && needInput_ > 0) needInput_--;
                accepted = true;
                inputsWithoutOutput_++;
                hardwareIdleWaits_ = 0;
                break;
            }
            if (hr == MF_E_NOTACCEPTING)
            {
                if (async_)
                {
                    const HardwareEvent event = PumpHardwareEvent(100.0, frame);
                    if (event == HardwareEvent::Error)
                    {
                        Fallback("event_failed");
                        return false;
                    }
                    if (event == HardwareEvent::Output) inputsWithoutOutput_ = 0;
                }
                else
                {
                    bool produced = false;
                    if (!ProcessHardwareOutput(frame, &produced))
                    {
                        Fallback("process_input_blocked");
                        return false;
                    }
                    if (produced) inputsWithoutOutput_ = 0;
                }
                if (GetTickCount64() > feedDeadline)
                {
                    Fallback("process_input_timeout");
                    return false;
                }
                continue;
            }
            const std::string reason = Failed("process_input_failed", hr);
            Fallback(reason.c_str());
            return false;
        }

        const HardwareEvent event = PumpHardwareEvent(100.0, frame);
        if (event == HardwareEvent::Error)
        {
            Fallback("event_failed");
            return false;
        }
        if (event == HardwareEvent::Output) inputsWithoutOutput_ = 0;
        if (GetTickCount64() > feedDeadline)
        {
            hardwareIdleWaits_++;
            if (hardwareIdleWaits_ > 30)
            {
                Fallback("need_input_timeout");
                return false;
            }
            return true;
        }
    }

    if (frame->produced) return true;

    if (!async_)
    {
        bool produced = false;
        if (!ProcessHardwareOutput(frame, &produced))
        {
            Fallback("process_output_failed");
            return false;
        }
        if (produced) inputsWithoutOutput_ = 0;
    }
    else
    {
        const ULONGLONG outputDeadline = GetTickCount64() + 200;
        for (;;)
        {
            const HardwareEvent event = PumpHardwareEvent(50.0, frame);
            if (event == HardwareEvent::Error)
            {
                Fallback("event_failed");
                return false;
            }
            if (event == HardwareEvent::Output)
            {
                inputsWithoutOutput_ = 0;
                hardwareIdleWaits_ = 0;
                break;
            }
            if (event == HardwareEvent::NeedInput) break;
            if (GetTickCount64() >= outputDeadline) break;
        }
    }

    if (!frame->produced && inputsWithoutOutput_ > 120)
    {
        Fallback("no_output");
        return false;
    }
    return true;
}

DecodeFrame H264Decoder::Decode(const BYTE *data, size_t size, std::vector<BYTE> *bgra)
{
    if (data == nullptr || size == 0) return {};
    if (path_ == DecodePath::Hardware)
    {
        DecodeFrame frame;
        if (DecodeHardware(data, size, &frame)) return frame;
        // 硬件失败时 DecodeHardware 已经切到软解，当前访问单元继续交给软解。
    }
    if (path_ == DecodePath::Software) return DecodeSoftware(data, size, bgra);
    return {};
}

DecodeFrame H264Decoder::DecodeSoftware(const BYTE *data, size_t size, std::vector<BYTE> *bgra)
{
    DecodeFrame frame;
    if (!mft_ || !inputSet_ || size == 0) return frame;
    Microsoft::WRL::ComPtr<IMFSample> sample;
    if (!MakeInputSample(data, size, sample.GetAddressOf()))
    {
        Logf("decode software sample failed");
        return frame;
    }
    HRESULT hr = mft_->ProcessInput(0, sample.Get(), 0);
    if (hr == MF_E_NOTACCEPTING)
    {
        // 解码器还在等输出被取走，先抽一轮再送；这一轮若协商出输出类型，下面的输入就是协商后的第一次。
        bool got = false, changed = false;
        if (!ProcessSoftwareOutput(bgra, &got, &changed)) return frame;
        hr = mft_->ProcessInput(0, sample.Get(), 0);
    }
    if (FAILED(hr))
    {
        Logf("decode software input failed hr=0x%08lX", (unsigned long)hr);
        return frame;
    }

    bool gotFrame = false;
    // 协商输出类型会把刚送进去的访问单元丢掉；MFT 可能先给默认类型、读到 SPS 后再换一次，
    // 所以按新类型重送，最多几轮，避免死循环。
    for (int attempt = 0; attempt < 4; attempt++)
    {
        bool got = false, typeChanged = false;
        if (!ProcessSoftwareOutput(bgra, &got, &typeChanged)) break;
        gotFrame = gotFrame || got;
        if (!typeChanged) break;
        if (FAILED(mft_->ProcessInput(0, sample.Get(), 0))) break;
    }
    if (gotFrame)
    {
        frame.produced = true;
        frame.width = width_;
        frame.height = height_;
    }
    return frame;
}

bool H264Decoder::ProcessSoftwareOutput(std::vector<BYTE> *bgra, bool *gotFrame, bool *typeChanged)
{
    *gotFrame = false;
    *typeChanged = false;
    for (;;)
    {
        MFT_OUTPUT_STREAM_INFO info = {};
        if (FAILED(mft_->GetOutputStreamInfo(0, &info))) return false;

        MFT_OUTPUT_DATA_BUFFER out = {};
        out.dwStreamID = 0;
        const bool providesSamples = (info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;
        Microsoft::WRL::ComPtr<IMFSample> sample;
        if (!providesSamples)
        {
            DWORD bufferSize = info.cbSize ? info.cbSize : (DWORD)((size_t)width_ * height_ * 3 / 2);
            Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
            if (FAILED(MFCreateMemoryBuffer(bufferSize, &buffer)) || FAILED(MFCreateSample(&sample)) ||
                FAILED(sample->AddBuffer(buffer.Get())))
                return false;
            out.pSample = sample.Get();
        }

        DWORD status = 0;
        HRESULT hr = mft_->ProcessOutput(0, 1, &out, &status);
        Microsoft::WRL::ComPtr<IMFSample> provided;
        if (providesSamples && out.pSample != nullptr) provided.Attach(out.pSample);
        if (out.pEvents) out.pEvents->Release();

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE || hr == MF_E_TRANSFORM_TYPE_NOT_SET)
        {
            // 第一帧可能还没有 SPS，取不到类型就等下一帧；协商成功后由调用方重送当前访问单元。
            if (!EnsureSoftwareOutputType()) return true;
            *typeChanged = true;
            return true;
        }
        if (FAILED(hr)) return false;

        IMFSample *produced = providesSamples ? provided.Get() : sample.Get();
        if (!produced) continue;

        Microsoft::WRL::ComPtr<IMFMediaBuffer> contiguous;
        if (FAILED(produced->ConvertToContiguousBuffer(&contiguous))) continue;
        BYTE *data = nullptr;
        DWORD maxLength = 0, currentLength = 0;
        if (FAILED(contiguous->Lock(&data, &maxLength, &currentLength))) continue;
        const double start = NowMs();
        ConvertNv12ToBgra(data, currentLength, bgra);
        lastConvertMs_ = NowMs() - start;
        contiguous->Unlock();
        *gotFrame = bgra->size() > 0;
    }
}

bool H264Decoder::EnsureSoftwareOutputType()
{
    Microsoft::WRL::ComPtr<IMFMediaType> type;
    for (DWORD i = 0; SUCCEEDED(mft_->GetOutputAvailableType(0, i, &type)); i++)
    {
        GUID subtype = {};
        if (FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != MFVideoFormat_NV12)
        {
            type.Reset();
            continue;
        }
        if (SUCCEEDED(mft_->SetOutputType(0, type.Get(), 0)))
        {
            UINT32 width = 0, height = 0;
            if (SUCCEEDED(MFGetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, &width, &height)) &&
                width > 0 && height > 0 && width <= kMaxFrameSize && height <= kMaxFrameSize)
            {
                width_ = (int)width;
                height_ = (int)height;
            }
            outputSet_ = true;
            return true;
        }
        type.Reset();
    }
    return false;
}

void H264Decoder::ConvertNv12ToBgra(const BYTE *nv12, DWORD length, std::vector<BYTE> *bgra)
{
    const int w = width_;
    const int h = height_;
    const size_t ySize = (size_t)w * h;
    const size_t need = ySize + ySize / 2;
    if (!nv12 || length < need || w <= 0 || h <= 0)
        return;

    bgra->resize((size_t)w * h * 4);
    const BYTE *yPlane = nv12;
    const BYTE *uvPlane = nv12 + ySize;
    BYTE *dst = bgra->data();

    // 系数与标量路径相同，都是 BT.709 有限范围。Y 乘 298 会超过 16 位，
    // 所以用 pmaddwd 把成对乘积累加成 32 位；packus 的饱和与 std::clamp 等价。
    const __m128i zero = _mm_setzero_si128();
    const __m128i sixteen = _mm_set1_epi16(16);
    const __m128i chromaBias = _mm_set1_epi16(128);
    const __m128i rounding = _mm_set1_epi32(128);
    const __m128i coeffRY = _mm_setr_epi16(298, 459, 298, 459, 298, 459, 298, 459);
    const __m128i coeffBY = _mm_setr_epi16(298, 541, 298, 541, 298, 541, 298, 541);
    const __m128i coeffGY = _mm_setr_epi16(298, -55, 298, -55, 298, -55, 298, -55);
    const __m128i coeffV = _mm_setr_epi16(-136, 0, -136, 0, -136, 0, -136, 0);
    const __m128i alpha = _mm_set1_epi8((char)0xFF);

    for (int y = 0; y < h; y++)
    {
        const BYTE *yRow = yPlane + (size_t)y * w;
        const BYTE *uvRow = uvPlane + (size_t)(y / 2) * (w / 2) * 2;
        BYTE *out = dst + (size_t)y * w * 4;
        int x = 0;
        for (; x + 8 <= w; x += 8)
        {
            const __m128i y16 =
                _mm_subs_epu16(_mm_unpacklo_epi8(_mm_loadl_epi64((const __m128i *)(yRow + x)), zero), sixteen);
            const __m128i uv16 =
                _mm_sub_epi16(_mm_unpacklo_epi8(_mm_loadl_epi64((const __m128i *)(uvRow + x)), zero), chromaBias);

            // 把 4 组 UV 重复成逐像素的 UV，像素 0 到 3 与 4 到 7 各取一半。
            const __m128i uvLo = _mm_unpacklo_epi16(uv16, uv16);
            const __m128i uvHi = _mm_unpackhi_epi16(uv16, uv16);
            const __m128i u16 = _mm_unpacklo_epi64(_mm_shuffle_epi32(uvLo, _MM_SHUFFLE(3, 1, 2, 0)),
                                                   _mm_shuffle_epi32(uvHi, _MM_SHUFFLE(3, 1, 2, 0)));
            const __m128i v16 = _mm_unpacklo_epi64(_mm_shuffle_epi32(uvLo, _MM_SHUFFLE(2, 0, 3, 1)),
                                                   _mm_shuffle_epi32(uvHi, _MM_SHUFFLE(2, 0, 3, 1)));

            const __m128i cLo = _mm_unpacklo_epi16(y16, v16);
            const __m128i cHi = _mm_unpackhi_epi16(y16, v16);
            const __m128i cuLo = _mm_unpacklo_epi16(y16, u16);
            const __m128i cuHi = _mm_unpackhi_epi16(y16, u16);
            const __m128i vLo = _mm_unpacklo_epi16(v16, zero);
            const __m128i vHi = _mm_unpackhi_epi16(v16, zero);

            const __m128i rLo = _mm_srai_epi32(_mm_add_epi32(_mm_madd_epi16(cLo, coeffRY), rounding), 8);
            const __m128i rHi = _mm_srai_epi32(_mm_add_epi32(_mm_madd_epi16(cHi, coeffRY), rounding), 8);
            const __m128i bLo = _mm_srai_epi32(_mm_add_epi32(_mm_madd_epi16(cuLo, coeffBY), rounding), 8);
            const __m128i bHi = _mm_srai_epi32(_mm_add_epi32(_mm_madd_epi16(cuHi, coeffBY), rounding), 8);
            const __m128i gLo = _mm_srai_epi32(
                _mm_add_epi32(_mm_add_epi32(_mm_madd_epi16(cuLo, coeffGY), _mm_madd_epi16(vLo, coeffV)), rounding), 8);
            const __m128i gHi = _mm_srai_epi32(
                _mm_add_epi32(_mm_add_epi32(_mm_madd_epi16(cuHi, coeffGY), _mm_madd_epi16(vHi, coeffV)), rounding), 8);

            const __m128i r16 = _mm_packs_epi32(rLo, rHi);
            const __m128i g16 = _mm_packs_epi32(gLo, gHi);
            const __m128i b16 = _mm_packs_epi32(bLo, bHi);
            // packus 先饱和到 0 到 255；B、G 拼好后与 R、A 交错成 8 个 BGRA 像素。
            const __m128i bgBytes = _mm_packus_epi16(b16, g16);
            const __m128i rBytes = _mm_packus_epi16(r16, r16);
            const __m128i bg = _mm_unpacklo_epi8(bgBytes, _mm_srli_si128(bgBytes, 8));
            const __m128i ra = _mm_unpacklo_epi8(rBytes, alpha);
            _mm_storeu_si128((__m128i *)(out + (size_t)x * 4), _mm_unpacklo_epi16(bg, ra));
            _mm_storeu_si128((__m128i *)(out + ((size_t)x + 4) * 4), _mm_unpackhi_epi16(bg, ra));
        }
        for (; x < w; x++)
        {
            const int c = yRow[x] - 16;
            const int u = uvRow[(x / 2) * 2] - 128;
            const int v = uvRow[(x / 2) * 2 + 1] - 128;
            const int yy = c < 0 ? 0 : c * 298;
            int r = (yy + 459 * v + 128) >> 8;
            int g = (yy - 55 * u - 136 * v + 128) >> 8;
            int b = (yy + 541 * u + 128) >> 8;
            out[x * 4 + 0] = (BYTE)std::clamp(b, 0, 255);
            out[x * 4 + 1] = (BYTE)std::clamp(g, 0, 255);
            out[x * 4 + 2] = (BYTE)std::clamp(r, 0, 255);
            out[x * 4 + 3] = 255;
        }
    }
}

void H264Decoder::Fallback(const char *reason)
{
    if (path_ != DecodePath::Hardware) return;
    fallbackReason_ = reason ? reason : "hardware_failed";
    keyframeRequest_ = true;
    Logf("decode path=software reason=%s", fallbackReason_.c_str());
    ReleaseMft();
    if (!StartSoftware())
    {
        path_ = DecodePath::None;
        Logf("decode path=none reason=software_init_failed");
        return;
    }
    Logf("decode backend=%s", backend_.c_str());
}

void H264Decoder::ReleaseMft()
{
    ReleaseMftOnly();
    ReleaseHardware();
    path_ = DecodePath::None;
    backend_.clear();
}

void H264Decoder::ReleaseMftOnly()
{
    if (mft_)
    {
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
    }
    mft_.Reset();
    events_.Reset();
    ReleaseProcessor();
    inputSet_ = false;
    outputSet_ = false;
    async_ = false;
    needInput_ = 0;
    inputsWithoutOutput_ = 0;
    hardwareIdleWaits_ = 0;
}

void H264Decoder::ReleaseProcessor()
{
    inputViews_.clear();
    outputView_.Reset();
    bgraTexture_.Reset();
    processor_.Reset();
    processorEnum_.Reset();
    processorWidth_ = 0;
    processorHeight_ = 0;
}

void H264Decoder::ReleaseHardware()
{
    ReleaseProcessor();
    videoContext_.Reset();
    videoDevice_.Reset();
    events_.Reset();
    manager_.Reset();
    resetToken_ = 0;
    async_ = false;
}

void H264Decoder::Logf(const char *format, ...)
{
    if (log_ == nullptr) return;
    char line[640];
    va_list args;
    va_start(args, format);
    vsnprintf(line, sizeof(line), format, args);
    va_end(args);
    log_(line);
}
