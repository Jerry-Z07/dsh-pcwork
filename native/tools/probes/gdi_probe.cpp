// 在 RDP 子会话内测试 GDI BitBlt 从屏幕 DC 抓帧的可行性与耗时。
// DDA 在子会话被拒（DuplicateOutput → 0x80070005），所以先看 GDI 这条路能不能扛实时编码。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cstdarg>
#include <string>
#include <chrono>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

static FILE *g_log = nullptr;

static void Emit(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    vprintf(fmt, args);
    printf("\n");
    if (g_log) { vfprintf(g_log, fmt, args); fputs("\n", g_log); fflush(g_log); }
    va_end(args);
}

static double NowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

int main(int argc, char **argv)
{
    int seconds = 4;
    std::string outPath, bmpPath;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--seconds") && i + 1 < argc) seconds = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--out") && i + 1 < argc) outPath = argv[++i];
        else if (!strcmp(argv[i], "--bmp") && i + 1 < argc) bmpPath = argv[++i];
    }
    if (!outPath.empty()) g_log = fopen(outPath.c_str(), "wb");

    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    Emit("pid=%lu session=%lu virtual_screen=%dx%d", GetCurrentProcessId(), sessionId, width, height);

    HDC screen = GetDC(nullptr);
    if (!screen) { Emit("result=no_screen_dc"); return 1; }
    HDC mem = CreateCompatibleDC(screen);
    HBITMAP bitmap = CreateCompatibleBitmap(screen, width, height);
    HGDIOBJ old = SelectObject(mem, bitmap);
    Emit("dcs ready screen=%p mem=%p", screen, mem);

    int frames = 0;
    double total = 0, worst = 0;
    double deadline = NowMs() + seconds * 1000.0;
    while (NowMs() < deadline)
    {
        double t0 = NowMs();
        BOOL ok = BitBlt(mem, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT);
        double dt = NowMs() - t0;
        if (!ok) { Emit("bitblt failed err=%lu", GetLastError()); break; }
        frames++;
        total += dt;
        if (dt > worst) worst = dt;
        Sleep(16);
    }
    Emit("frames=%d avg_ms=%.2f worst_ms=%.2f", frames, frames ? total / frames : 0.0, worst);

    // 取几个像素判断是不是全黑（黑屏时 RDP 会话尚未真正绘制）
    BITMAPINFO bi = {};
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = width;
    bi.bmiHeader.biHeight = -height;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    int sampleBytes = width * 4 * 8; // 只读前 8 行
    BYTE *buffer = (BYTE *)malloc(sampleBytes);
    int lines = GetDIBits(mem, bitmap, 0, 8, buffer, &bi, DIB_RGB_COLORS);
    long sum = 0;
    if (lines > 0) { for (int i = 0; i < width * 4 * 8; i++) sum += buffer[i]; }
    Emit("top_rows_mean=%.1f", lines > 0 ? (double)sum / (width * 4 * 8) : -1.0);
    free(buffer);

    if (!bmpPath.empty())
    {
        // 存 BMP 供肉眼确认（24bpp 头 + 32bpp 像素，简单起见直接写 32bpp）
        BITMAPFILEHEADER fh = {};
        BITMAPINFOHEADER ih = {};
        ih.biSize = sizeof(ih);
        ih.biWidth = width; ih.biHeight = -height; ih.biPlanes = 1; ih.biBitCount = 32; ih.biCompression = BI_RGB;
        ih.biSizeImage = width * height * 4;
        fh.bfType = 0x4D42;
        fh.bfOffBits = sizeof(fh) + sizeof(ih);
        fh.bfSize = fh.bfOffBits + ih.biSizeImage;
        BYTE *full = (BYTE *)malloc(ih.biSizeImage);
        int got = GetDIBits(mem, bitmap, 0, height, full, &bi, DIB_RGB_COLORS);
        FILE *f = fopen(bmpPath.c_str(), "wb");
        if (f && got > 0)
        {
            fwrite(&fh, sizeof(fh), 1, f);
            fwrite(&ih, sizeof(ih), 1, f);
            fwrite(full, ih.biSizeImage, 1, f);
        }
        if (f) fclose(f);
        free(full);
        Emit("bmp_written=%s", bmpPath.c_str());
    }

    SelectObject(mem, old);
    DeleteObject(bitmap);
    DeleteDC(mem);
    ReleaseDC(nullptr, screen);
    Emit("result=%s", frames > 0 ? "ok" : "no_frames");
    if (g_log) fclose(g_log);
    return frames > 0 ? 0 : 2;
}
