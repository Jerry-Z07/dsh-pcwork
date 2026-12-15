// 在 RDP 子会话内测试 DXGI Desktop Duplication 能否获取到画面。
// 用途：屏幕捕获是「捕获 → H.264 → WebCodecs」链路的输入端，先确认会话里有可用后端。
// 输出：stdout 与 --out 指定的日志文件，格式为 key=value 行。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <cstdio>
#include <string>
#include <chrono>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")

static FILE *g_log = nullptr;

static void Emit(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    vprintf(fmt, args);
    if (g_log) { vfprintf(g_log, fmt, args); fflush(g_log); }
    va_end(args);
    printf("\n");
    if (g_log) { fputs("\n", g_log); fflush(g_log); }
}

static double NowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

static ID3D11Device *CreateDevice(IDXGIDevice **dxgiDevice)
{
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1 };
    ID3D11Device *device = nullptr;
    ID3D11DeviceContext *context = nullptr;
    D3D_FEATURE_LEVEL got;
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels, 3,
                                   D3D11_SDK_VERSION, &device, &got, &context);
    Emit("d3d11_create_hw hr=0x%08x", (unsigned)hr);
    if (FAILED(hr))
    {
        hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags, levels, 3,
                               D3D11_SDK_VERSION, &device, &got, &context);
        Emit("d3d11_create_warp hr=0x%08x", (unsigned)hr);
        if (FAILED(hr)) return nullptr;
        Emit("d3d11_driver=warp");
    }
    else
    {
        Emit("d3d11_driver=hardware");
    }
    if (context) context->Release();
    if (dxgiDevice)
    {
        HRESULT hrQi = device->QueryInterface(__uuidof(IDXGIDevice), (void **)dxgiDevice);
        Emit("qi_idxgidevice hr=0x%08x", (unsigned)hrQi);
    }
    return device;
}

int main(int argc, char **argv)
{
    int seconds = 4;
    std::string outPath;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--seconds") && i + 1 < argc) seconds = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--out") && i + 1 < argc) outPath = argv[++i];
    }
    if (!outPath.empty()) g_log = fopen(outPath.c_str(), "wb");

    DWORD pid = GetCurrentProcessId();
    DWORD sessionId = 0;
    ProcessIdToSessionId(pid, &sessionId);
    Emit("pid=%lu session=%lu", pid, sessionId);

    IDXGIDevice *dxgiDevice = nullptr;
    ID3D11Device *device = CreateDevice(&dxgiDevice);
    if (!device || !dxgiDevice) { Emit("result=no_device"); return 1; }

    IDXGIAdapter *adapter = nullptr;
    HRESULT hr = dxgiDevice->GetAdapter(&adapter);
    Emit("get_adapter hr=0x%08x", (unsigned)hr);
    IDXGIOutput *output = nullptr;
    if (SUCCEEDED(hr)) hr = adapter->EnumOutputs(0, &output);
    Emit("enum_outputs hr=0x%08x", (unsigned)hr);
    if (!output) { Emit("result=no_output"); return 2; }

    DXGI_OUTPUT_DESC desc = {};
    output->GetDesc(&desc);
    Emit("output_device=%ls size=%ldx%ld rotation=%d attached=%d",
         desc.DeviceName, desc.DesktopCoordinates.right - desc.DesktopCoordinates.left,
         desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top, (int)desc.Rotation,
         (int)desc.AttachedToDesktop);

    IDXGIOutput1 *output1 = nullptr;
    hr = output->QueryInterface(__uuidof(IDXGIOutput1), (void **)&output1);
    Emit("qi_output1 hr=0x%08x", (unsigned)hr);
    if (!output1) { Emit("result=no_output1"); return 3; }

    IDXGIOutputDuplication *duplication = nullptr;
    hr = output1->DuplicateOutput(device, &duplication);
    Emit("duplicate_output hr=0x%08x", (unsigned)hr);
    if (!duplication)
    {
        Emit("result=duplicate_failed");
        return 4;
    }

    DXGI_OUTDUPL_DESC dupDesc = {};
    duplication->GetDesc(&dupDesc);
    Emit("dup_mode=%dx%d format=%u", dupDesc.ModeDesc.Width, dupDesc.ModeDesc.Height, (unsigned)dupDesc.ModeDesc.Format);

    ID3D11Texture2D *staging = nullptr;
    int frames = 0, timeouts = 0, nonEmpty = 0;
    double acquireTotal = 0, mapTotal = 0, copyTotal = 0;
    double deadline = NowMs() + seconds * 1000.0;
    while (NowMs() < deadline)
    {
        DXGI_OUTDUPL_FRAME_INFO info = {};
        IDXGIResource *resource = nullptr;
        double t0 = NowMs();
        hr = duplication->AcquireNextFrame(16, &info, &resource);
        double t1 = NowMs();
        if (hr == DXGI_ERROR_WAIT_TIMEOUT) { timeouts++; continue; }
        if (FAILED(hr))
        {
            Emit("acquire hr=0x%08x frames=%d", (unsigned)hr, frames);
            break;
        }
        acquireTotal += t1 - t0;
        ID3D11Texture2D *texture = nullptr;
        if (SUCCEEDED(resource->QueryInterface(__uuidof(ID3D11Texture2D), (void **)&texture)))
        {
            if (staging == nullptr)
            {
                D3D11_TEXTURE2D_DESC td = {};
                texture->GetDesc(&td);
                td.Usage = D3D11_USAGE_STAGING;
                td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                td.BindFlags = 0;
                td.MiscFlags = 0;
                td.ArraySize = 1;
                td.MipLevels = 1;
                HRESULT hrStage = device->CreateTexture2D(&td, nullptr, &staging);
                Emit("staging hr=0x%08x", (unsigned)hrStage);
            }
            if (staging)
            {
                ID3D11DeviceContext *context = nullptr;
                device->GetImmediateContext(&context);
                double c0 = NowMs();
                context->CopyResource(staging, texture);
                double c1 = NowMs();
                D3D11_MAPPED_SUBRESOURCE mapped = {};
                HRESULT hrMap = context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped);
                double c2 = NowMs();
                if (SUCCEEDED(hrMap))
                {
                    context->Unmap(staging, 0);
                    nonEmpty++;
                    copyTotal += c1 - c0;
                    mapTotal += c2 - c1;
                }
                context->Release();
            }
            texture->Release();
            frames++;
        }
        resource->Release();
        duplication->ReleaseFrame();
    }

    Emit("frames=%d timeouts=%d readable=%d", frames, timeouts, nonEmpty);
    if (frames > 0)
    {
        Emit("avg_acquire_ms=%.2f avg_copy_ms=%.2f avg_map_ms=%.2f",
             acquireTotal / frames, copyTotal / frames, mapTotal / frames);
    }
    Emit("result=%s", nonEmpty > 0 ? "ok" : "no_readable_frames");

    if (staging) staging->Release();
    duplication->Release();
    output1->Release();
    output->Release();
    adapter->Release();
    dxgiDevice->Release();
    device->Release();
    if (g_log) fclose(g_log);
    return nonEmpty > 0 ? 0 : 5;
}
