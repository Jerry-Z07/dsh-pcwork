// 枚举 Media Foundation 视频编码器（H.264 / HEVC / AV1），区分硬件与软件。
// 目的：为「WGC 捕获 → 硬件编码 → WebSocket → WebCodecs」确定可用的编码器。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <codecapi.h>
#include <cstdio>
#include <string>
#include <vector>

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "ole32.lib")

struct Codec
{
    const char *label;
    GUID subtype;
};

static void Dump(const Codec &codec, FILE *log)
{
    for (int hardwareOnly = 0; hardwareOnly <= 1; hardwareOnly++)
    {
        UINT32 flags = MFT_ENUM_FLAG_SORTANDFILTER | (hardwareOnly ? MFT_ENUM_FLAG_HARDWARE : MFT_ENUM_FLAG_ALL);
        MFT_REGISTER_TYPE_INFO output = { MFMediaType_Video, codec.subtype };
        IMFActivate **activates = nullptr;
        UINT32 count = 0;
        HRESULT hr = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &output, &activates, &count);
        fprintf(log, "== %s (%s) hr=0x%08lX count=%u\n", codec.label, hardwareOnly ? "hardware" : "all", (unsigned long)hr, count);
        printf("== %s (%s) count=%u\n", codec.label, hardwareOnly ? "hardware" : "all", count);
        for (UINT32 i = 0; i < count; i++)
        {
            LPWSTR name = nullptr;
            UINT32 nameLength = 0;
            if (SUCCEEDED(activates[i]->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute, &name, &nameLength)))
            {
                char narrow[512] = {};
                WideCharToMultiByte(CP_UTF8, 0, name, -1, narrow, sizeof(narrow) - 1, nullptr, nullptr);
                fprintf(log, "   [%u] %s\n", i, narrow);
                printf("   [%u] %s\n", i, narrow);
                CoTaskMemFree(name);
            }
            else
            {
                fprintf(log, "   [%u] <no name>\n", i);
            }
            activates[i]->Release();
        }
        CoTaskMemFree(activates);
    }
}

int main(int argc, char **argv)
{
    const char *outPath = nullptr;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--out") && i + 1 < argc) outPath = argv[++i];
    }
    FILE *log = outPath ? fopen(outPath, "wb") : stdout;

    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    fprintf(log, "coinit hr=0x%08lX\n", (unsigned long)hr);
    hr = MFStartup(MF_VERSION, MFSTARTUP_FULL);
    fprintf(log, "mfstartup hr=0x%08lX\n", (unsigned long)hr);
    fflush(log);

    Dump(Codec{ "H.264", MFVideoFormat_H264 }, log);
    Dump(Codec{ "HEVC", MFVideoFormat_HEVC }, log);
    Dump(Codec{ "VP9", MFVideoFormat_VP90 }, log);
    Dump(Codec{ "AV1", MFVideoFormat_AV1 }, log);

    MFShutdown();
    if (log != stdout) fclose(log);
    return 0;
}
