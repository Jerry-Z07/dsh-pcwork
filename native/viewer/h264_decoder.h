// H.264 解码：用系统 Media Foundation 的同步解码器把 Annex-B 访问单元解成 NV12，再转 BGRA 交给观看端显示。
#pragma once

#include <windows.h>
#include <d3d11.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>

#include <vector>

class H264Decoder
{
public:
    ~H264Decoder();

    // 输入类型不写尺寸；输出类型在第一个访问单元之后按码流 SPS 协商，开始时给的尺寸只作为初始值。
    bool Start(int width, int height);
    void Stop();

    // 送入一个 Annex-B 访问单元；解出画面时写入 bgra（尺寸由 Start 决定）并返回 true。
    bool Decode(const BYTE *data, size_t size, std::vector<BYTE> *bgra);

    int width() const { return width_; }
    double lastConvertMs() const { return lastConvertMs_; }
    int height() const { return height_; }

private:
    bool EnsureOutputType();
    bool DrainOutput(std::vector<BYTE> *bgra, bool *gotFrame, bool *typeChanged);
    void ConvertNv12ToBgra(const BYTE *nv12, DWORD length, std::vector<BYTE> *bgra);

    Microsoft::WRL::ComPtr<IMFTransform> mft_;
    Microsoft::WRL::ComPtr<IMFSample> pending_;
    bool inputSet_ = false;
    bool outputSet_ = false;
    bool started_ = false;
    int width_ = 0;
    int height_ = 0;
    DWORD outputStride_ = 0;
    double lastConvertMs_ = 0;
};
