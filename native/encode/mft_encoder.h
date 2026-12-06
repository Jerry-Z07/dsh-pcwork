// H.264 的 Media Foundation 回退编码器。只在 NVENC、oneVPL、AMF 都不可用时使用。
#pragma once
#include "encoder.h"
#include <mftransform.h>
#include <winrt/base.h>

class MftEncoder : public IVideoEncoder
{
public:
    ~MftEncoder() override;
    bool Start(const EncoderParams &params) override;
    EncodeStatus Encode(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe) override;
    void Stop() override;
    const char *LastError() const override { return lastError_; }
    int FrameWidth() const override { return width_; }
    int FrameHeight() const override { return height_; }

private:
    bool CreateMft(int bitrate);
    bool PrepareMft(IMFTransform *candidate, int bitrate);
    bool Fail(const char *what, HRESULT hr = 0);
    void SetError(const char *what, HRESULT hr = 0);
    bool WaitOutput(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe);
    bool ProcessOutput(const EncoderFrame &frame, std::vector<BYTE> &packet, bool &keyframe);
    bool RenegotiateOutput();

    IMFDXGIDeviceManager *manager_ = nullptr;
    winrt::com_ptr<IMFTransform> mft_;
    winrt::com_ptr<IMFMediaEventGenerator> eventGenerator_;
    int width_ = 0, height_ = 0, fps_ = 30, bitrate_ = 0;
    LONGLONG duration_ = 0, pts_ = 0;
    char lastError_[256] = "unknown";
};

std::unique_ptr<IVideoEncoder> CreateMftEncoder();
