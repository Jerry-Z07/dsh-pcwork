// H.264 的 Media Foundation 回退编码器。只在 NVENC、oneVPL、AMF 都不可用时使用。
#define WIN32_LEAN_AND_MEAN
#include "mft_encoder.h"
#include "encoder_util.h"
#include <windows.h>
#include <d3d11.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <icodecapi.h>
#include <codecapi.h>
#include <mferror.h>
#include <cstdio>
#include <vector>
#include <winrt/base.h>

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

MftEncoder::~MftEncoder()
{
    Stop();
}

bool MftEncoder::Start(const EncoderParams &params)
{
    Stop();
    manager_ = params.deviceManager;
    width_ = params.width;
    height_ = params.height;
    fps_ = params.fps > 0 ? params.fps : 30;
    bitrate_ = params.bitrate;
    duration_ = 10000000LL / fps_;
    if (width_ <= 0 || height_ <= 0) return Fail("invalid device or size");
    if (!CreateMft(bitrate_)) return false;
    HRESULT hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
    if (SUCCEEDED(hr)) hr = mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    if (FAILED(hr)) return Fail("start streaming failed", hr);
    return true;
}

void MftEncoder::Stop()
{
    if (mft_)
    {
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        mft_->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        mft_ = nullptr;
        eventGenerator_ = nullptr;
    }
    manager_ = nullptr;
}

EncodeStatus MftEncoder::Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe)
{
    packet.clear();
    keyframe = false;
    if (!mft_ || !frame.sample) return EncodeStatus::Failed;
    HRESULT hr = frame.sample->SetSampleTime(pts_);
    if (FAILED(hr)) { SetError("SetSampleTime failed", hr); return EncodeStatus::Failed; }
    hr = frame.sample->SetSampleDuration(duration_);
    if (FAILED(hr)) { SetError("SetSampleDuration failed", hr); return EncodeStatus::Failed; }
    pts_ += duration_;

    double inputStart = NowMs();
    hr = mft_->ProcessInput(0, frame.sample, 0);
    double inputEnd = NowMs();
    if (FAILED(hr))
    {
        if (hr == MF_E_NOTACCEPTING) return EncodeStatus::Dropped;
        SetError("ProcessInput failed", hr);
        return EncodeStatus::Failed;
    }
    if (frame.timings) frame.timings->inputUs += (long long)((inputEnd - inputStart) * 1000);

    if (!WaitOutput(frame, packet, keyframe)) return EncodeStatus::Failed;
    if (frame.timings) frame.timings->outputUs += (long long)((NowMs() - inputEnd) * 1000);
    return EncodeStatus::Ok;
}

bool MftEncoder::WaitOutput(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe)
{
    ULONGLONG deadline = GetTickCount64() + 1000;
    for (;;)
    {
        if (frame.cancel && *frame.cancel) return false;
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
            return ProcessOutput(frame, packet, keyframe);
        }
        if (type == MEError) { SetError("MFT error event", status); return false; }
    }
}

bool MftEncoder::ProcessOutput(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe)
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
                packet.assign(data, data + currentLength);
            if (data) contiguous->Unlock();
        }
    }
    if (output.pSample && output.pSample != allocated.get()) output.pSample->Release();
    if (output.pEvents) output.pEvents->Release();
    return true;
}

bool MftEncoder::RenegotiateOutput()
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

bool MftEncoder::CreateMft(int bitrate)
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

bool MftEncoder::PrepareMft(IMFTransform *candidate, int bitrate)
{
    winrt::com_ptr<IMFAttributes> attrs;
    if (FAILED(candidate->GetAttributes(attrs.put()))) return false;
    UINT32 aware = 0, async = 0;
    attrs->GetUINT32(MF_SA_D3D11_AWARE, &aware);
    if (!aware) { Log("gpu prep not d3d11 aware"); return false; }
    attrs->GetUINT32(MF_TRANSFORM_ASYNC, &async);
    if (async) attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE);

    HRESULT hr = candidate->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)manager_);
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

bool MftEncoder::Fail(const char *what, HRESULT hr)
{
    SetError(what, hr);
    return false;
}

void MftEncoder::SetError(const char *what, HRESULT hr)
{
    if (hr)
        snprintf(lastError_, sizeof(lastError_), "%s (0x%08lX)", what, (unsigned long)hr);
    else
        snprintf(lastError_, sizeof(lastError_), "%s", what);
    Log("gpu %s", lastError_);
}

std::unique_ptr<IVideoEncoder> CreateMftEncoder()
{
    return std::make_unique<MftEncoder>();
}
