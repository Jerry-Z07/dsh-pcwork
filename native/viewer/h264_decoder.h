// H.264 解码：优先硬件 MFT，D3D11 解码纹理经 ID3D11VideoProcessor 转 BGRA；
// 硬件不可用或运行失败时回退到同步软解。两种路径的输出都交给观看端呈现。
#pragma once

#include <windows.h>
#include <d3d11.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>

#include <string>
#include <vector>

enum class DecodeMode { Auto, Hardware, Software };

enum class DecodePath { None, Hardware, Software };

struct DecodeFrame
{
    bool produced = false;
    // gpu 为 true 时 texture 指向解码器自己的 BGRA 纹理，下一次 Decode 前有效；
    // 为 false 时画面在调用方传入的 bgra 缓冲里。
    bool gpu = false;
    ID3D11Texture2D *texture = nullptr;
    int width = 0;
    int height = 0;
};

class H264Decoder
{
public:
    using LogFn = void (*)(const char *line);

    H264Decoder() = default;
    ~H264Decoder();

    void SetLog(LogFn log) { log_ = log; }

    // 输入类型不写尺寸；输出类型在第一个访问单元之后按码流 SPS 协商，开始时给的尺寸只作为初始值。
    bool Start(int width, int height, DecodeMode mode, ID3D11Device *device, ID3D11DeviceContext *context);
    void Stop();
    // 流重启或换端口时重建解码器：硬件路径重新尝试，失败自动回退软解。
    void Restart();
    // 设备丢失时释放硬件资源并回退软解，避免继续使用失效纹理。
    void OnDeviceLost();

    // 送入一个 Annex-B 访问单元；解出画面时返回 produced。
    DecodeFrame Decode(const BYTE *data, size_t size, std::vector<BYTE> *bgra);

    int width() const { return width_; }
    int height() const { return height_; }
    double lastConvertMs() const { return lastConvertMs_; }
    DecodePath path() const { return path_; }
    const char *pathName() const;
    const std::string &backend() const { return backend_; }
    const std::string &fallbackReason() const { return fallbackReason_; }
    bool hardware() const { return path_ == DecodePath::Hardware; }
    // 回退后向流请求关键帧；观看端读完即清。
    bool ConsumeKeyframeRequest();

private:
    enum class HardwareEvent { Error, Output, NeedInput, Timeout };

    bool StartMft();
    bool StartHardware();
    bool TryHardwareMft(IMFActivate *activate, const char *pass);
    bool StartSoftware();
    bool SetInputType(IMFTransform *mft);
    bool SetHardwareOutputType();
    bool EnsureSoftwareOutputType();
    bool EnsureProcessor(UINT width, UINT height);
    ID3D11VideoProcessorInputView *HardwareInputView(ID3D11Texture2D *texture, UINT slice);
    bool ConvertHardwareFrame(IMFSample *sample, DecodeFrame *frame);
    bool ProcessHardwareOutput(DecodeFrame *frame, bool *produced);
    HardwareEvent PumpHardwareEvent(double timeoutMs, DecodeFrame *frame);
    bool DecodeHardware(const BYTE *data, size_t size, DecodeFrame *frame);
    DecodeFrame DecodeSoftware(const BYTE *data, size_t size, std::vector<BYTE> *bgra);
    bool ProcessSoftwareOutput(std::vector<BYTE> *bgra, bool *gotFrame, bool *typeChanged);
    void ConvertNv12ToBgra(const BYTE *nv12, DWORD length, std::vector<BYTE> *bgra);
    void Fallback(const char *reason);
    void ReleaseMft();
    void ReleaseMftOnly();
    void ReleaseProcessor();
    void ReleaseHardware();
    void Logf(const char *format, ...);

    Microsoft::WRL::ComPtr<IMFTransform> mft_;
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> events_;
    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
    Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> manager_;
    Microsoft::WRL::ComPtr<ID3D11VideoDevice> videoDevice_;
    Microsoft::WRL::ComPtr<ID3D11VideoContext> videoContext_;
    Microsoft::WRL::ComPtr<ID3D11VideoProcessorEnumerator> processorEnum_;
    Microsoft::WRL::ComPtr<ID3D11VideoProcessor> processor_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> bgraTexture_;
    Microsoft::WRL::ComPtr<ID3D11VideoProcessorOutputView> outputView_;

    struct InputView
    {
        ID3D11Texture2D *texture = nullptr;
        UINT slice = 0;
        Microsoft::WRL::ComPtr<ID3D11VideoProcessorInputView> view;
    };
    std::vector<InputView> inputViews_;

    DecodeMode mode_ = DecodeMode::Auto;
    DecodePath path_ = DecodePath::None;
    bool started_ = false;
    bool inputSet_ = false;
    bool outputSet_ = false;
    bool async_ = false;
    UINT resetToken_ = 0;
    UINT processorWidth_ = 0;
    UINT processorHeight_ = 0;
    UINT deviceVendor_ = 0;
    int needInput_ = 0;
    int inputsWithoutOutput_ = 0;
    int hardwareIdleWaits_ = 0;
    int width_ = 0;
    int height_ = 0;
    double lastConvertMs_ = 0;
    bool keyframeRequest_ = false;
    std::string backend_;
    std::string fallbackReason_;
    LogFn log_ = nullptr;
};
