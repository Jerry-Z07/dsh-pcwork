// H.264 解码实现：Media Foundation 同步解码器，输出 NV12 后转 BGRA。
#include "h264_decoder.h"

#include <strmif.h>
#include <codecapi.h>
#include <emmintrin.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>

#include <algorithm>
#include <cstring>

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "strmiids.lib")
#pragma comment(lib, "ole32.lib")

namespace
{
    const UINT32 kMaxFrameSize = 4096;

    void SetUint64(IMFMediaType *type, REFGUID key, UINT64 value)
    {
        type->SetUINT64(key, value);
    }

    void SetSize(IMFMediaType *type, UINT32 width, UINT32 height)
    {
        SetUint64(type, MF_MT_FRAME_SIZE, ((UINT64)width << 32) | height);
    }
}

H264Decoder::~H264Decoder()
{
    Stop();
}

bool H264Decoder::Start(int width, int height)
{
    if (width <= 0 || height <= 0 || width > (int)kMaxFrameSize || height > (int)kMaxFrameSize)
        return false;

    width_ = width;
    height_ = height;
    outputStride_ = (DWORD)width;

    if (!started_)
    {
        if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)))
            return false;
        started_ = true;
    }

    Microsoft::WRL::ComPtr<IMFMediaType> inType;
    Microsoft::WRL::ComPtr<IMFMediaType> outType;
    if (FAILED(MFCreateMediaType(&inType)) || FAILED(MFCreateMediaType(&outType)))
        return false;

    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    // 输入类型不写画面尺寸：尺寸由码流 SPS 决定，写死会在流尺寸变化后与码流不一致
    SetUint64(inType.Get(), MF_MT_FRAME_RATE, ((UINT64)30 << 32) | 1);
    SetUint64(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1 << 32) | 1);
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);

    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    SetSize(outType.Get(), (UINT32)width, (UINT32)height);
    SetUint64(outType.Get(), MF_MT_FRAME_RATE, ((UINT64)30 << 32) | 1);
    SetUint64(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1 << 32) | 1);
    outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);

    IMFActivate **activates = nullptr;
    UINT32 count = 0;
    MFT_REGISTER_TYPE_INFO inInfo = { MFMediaType_Video, MFVideoFormat_H264 };
    MFT_REGISTER_TYPE_INFO outInfo = { MFMediaType_Video, MFVideoFormat_NV12 };
    const UINT32 flags = MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, flags, &inInfo, &outInfo, &activates, &count)) || count == 0)
        return false;

    bool created = false;
    for (UINT32 i = 0; i < count && !created; i++)
    {
        Microsoft::WRL::ComPtr<IMFTransform> mft;
        if (SUCCEEDED(activates[i]->ActivateObject(IID_PPV_ARGS(&mft))) && mft)
        {
            if (SUCCEEDED(mft->SetInputType(0, inType.Get(), 0)))
            {
                mft_ = mft;
                inputSet_ = true;
                created = true;
            }
        }
    }
    for (UINT32 i = 0; i < count; i++)
        activates[i]->Release();
    CoTaskMemFree(activates);
    if (!created)
        return false;

    // 低延迟模式让解码器少攒一帧，观看端要的是最新画面而不是重排缓冲。
    Microsoft::WRL::ComPtr<ICodecAPI> codecApi;
    if (SUCCEEDED(mft_->QueryInterface(IID_PPV_ARGS(&codecApi))) && codecApi)
    {
        VARIANT value{};
        value.vt = VT_BOOL;
        value.boolVal = VARIANT_TRUE;
        codecApi->SetValue(&CODECAPI_AVLowLatencyMode, &value);
    }

    outputSet_ = SUCCEEDED(mft_->SetOutputType(0, outType.Get(), 0));
    return true;
}

void H264Decoder::Stop()
{
    pending_.Reset();
    mft_.Reset();
    inputSet_ = false;
    outputSet_ = false;
    if (started_)
    {
        MFShutdown();
        started_ = false;
    }
}

bool H264Decoder::EnsureOutputType()
{
    Microsoft::WRL::ComPtr<IMFMediaType> type;
    for (DWORD i = 0; SUCCEEDED(mft_->GetOutputAvailableType(0, i, &type)); i++)
    {
        GUID subtype{};
        if (FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != MFVideoFormat_NV12)
        {
            type.Reset();
            continue;
        }
        UINT32 w = 0, h = 0;
        if (SUCCEEDED(MFGetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, &w, &h)) && w > 0 && h > 0)
        {
            width_ = (int)w;
            height_ = (int)h;
        }
        if (SUCCEEDED(mft_->SetOutputType(0, type.Get(), 0)))
        {
            outputStride_ = (DWORD)width_;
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

bool H264Decoder::DrainOutput(std::vector<BYTE> *bgra, bool *gotFrame)
{
    *gotFrame = false;
    for (;;)
    {
        MFT_OUTPUT_STREAM_INFO info{};
        if (FAILED(mft_->GetOutputStreamInfo(0, &info)))
            return false;

        MFT_OUTPUT_DATA_BUFFER out{};
        out.dwStreamID = 0;
        Microsoft::WRL::ComPtr<IMFSample> sample;
        if ((info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) == 0)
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
        if (out.pEvents)
            out.pEvents->Release();

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT)
            return true;
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE)
        {
            if (!EnsureOutputType())
                return false;
            continue;
        }
        if (FAILED(hr))
            return false;

        Microsoft::WRL::ComPtr<IMFSample> produced = out.pSample;
        if (!produced)
            continue;

        Microsoft::WRL::ComPtr<IMFMediaBuffer> contiguous;
        if (FAILED(produced->ConvertToContiguousBuffer(&contiguous)))
            continue;
        BYTE *data = nullptr;
        DWORD maxLength = 0, currentLength = 0;
        if (FAILED(contiguous->Lock(&data, &maxLength, &currentLength)))
            continue;
        LARGE_INTEGER t0, t1, f;
        QueryPerformanceFrequency(&f);
        QueryPerformanceCounter(&t0);
        ConvertNv12ToBgra(data, currentLength, bgra);
        QueryPerformanceCounter(&t1);
        lastConvertMs_ = (double)(t1.QuadPart - t0.QuadPart) * 1000.0 / (double)f.QuadPart;
        contiguous->Unlock();
        *gotFrame = bgra->size() > 0;
    }
}

bool H264Decoder::Decode(const BYTE *data, size_t size, std::vector<BYTE> *bgra)
{
    if (!mft_ || !inputSet_ || size == 0)
        return false;

    Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(MFCreateMemoryBuffer((DWORD)size, &buffer)))
        return false;
    BYTE *dst = nullptr;
    if (FAILED(buffer->Lock(&dst, nullptr, nullptr)))
        return false;
    std::memcpy(dst, data, size);
    buffer->Unlock();
    buffer->SetCurrentLength((DWORD)size);

    Microsoft::WRL::ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(&sample)) || FAILED(sample->AddBuffer(buffer.Get())))
        return false;

    HRESULT hr = mft_->ProcessInput(0, sample.Get(), 0);
    if (hr == MF_E_NOTACCEPTING)
    {
        // 解码器还在等输出被取走，先抽一轮再重送。
        bool got = false;
        DrainOutput(bgra, &got);
        hr = mft_->ProcessInput(0, sample.Get(), 0);
        if (FAILED(hr))
            return false;
    }
    else if (FAILED(hr))
    {
        return false;
    }

    bool gotFrame = false;
    if (!DrainOutput(bgra, &gotFrame))
        return false;
    return gotFrame;
}
