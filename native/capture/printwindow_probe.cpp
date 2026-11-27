// 量 PrintWindow(PW_RENDERFULLCONTENT) 作为抓帧兜底的真实代价。
//
// 要回答三件事：
//   1) 对 Chromium / Electron 这类自绘 GPU 窗口，PrintWindow 出的是真像素还是黑图/半透明；
//   2) 单帧多少毫秒，能不能撑 30fps；
//   3) 窗口最小化、被遮挡时还出不出图（DWM 停止合成后 PrintWindow 常常只是最后一帧）。
//
// 用法：
//   printwindow_probe.exe --hwnd 12345 --frames 20 [--out shot.bmp]
//   printwindow_probe.exe --self --minimize --frames 20 [--out shot.bmp]
//   printwindow_probe.exe --list            // 列出可抓的顶层窗口，按面积倒序
//
// 输出每帧耗时（min/avg/max）与像素统计（非黑占比、唯一色数、四角颜色），
// 黑图与「全是同一种颜色」能一眼看出来。
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cstdarg>
#include <cstdint>
#include <string>
#include <vector>
#include <algorithm>
#include <chrono>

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

struct WindowEntry
{
    HWND hwnd;
    RECT rect;
    std::wstring title;
    std::wstring cls;
};

static BOOL CALLBACK CollectWindow(HWND hwnd, LPARAM ctx)
{
    auto *list = reinterpret_cast<std::vector<WindowEntry> *>(ctx);
    if (!IsWindowVisible(hwnd)) return TRUE;
    RECT rect = {};
    if (!GetWindowRect(hwnd, &rect)) return TRUE;
    if ((rect.right - rect.left) < 200 || (rect.bottom - rect.top) < 120) return TRUE;
    wchar_t title[256] = L"";
    GetWindowTextW(hwnd, title, 256);
    wchar_t cls[256] = L"";
    GetClassNameW(hwnd, cls, 256);
    list->push_back(WindowEntry{ hwnd, rect, title, cls });
    return TRUE;
}

static LRESULT CALLBACK SelfWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    if (msg == WM_PAINT)
    {
        PAINTSTRUCT ps = {};
        HDC hdc = BeginPaint(hwnd, &ps);
        RECT rc = {};
        GetClientRect(hwnd, &rc);
        HBRUSH brush = CreateSolidBrush(RGB(30, 90, 160));
        FillRect(hdc, &rc, brush);
        DeleteObject(brush);
        EndPaint(hwnd, &ps);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static HWND CreateSelfWindow()
{
    WNDCLASSW wc = {};
    wc.lpfnWndProc = SelfWndProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"PwProbeSelfWindow";
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&wc);
    HWND hwnd = CreateWindowExW(0, L"PwProbeSelfWindow", L"PrintWindow probe", WS_OVERLAPPEDWINDOW,
                                260, 260, 640, 400, nullptr, nullptr, wc.hInstance, nullptr);
    if (hwnd) { ShowWindow(hwnd, SW_SHOWNOACTIVATE); UpdateWindow(hwnd); }
    return hwnd;
}

static bool SaveBmp(const char *path, const BITMAPINFOHEADER &bi, const void *bits)
{
    FILE *file = fopen(path, "wb");
    if (!file) return false;
    BITMAPFILEHEADER bf = {};
    bf.bfType = 0x4D42;
    bf.bfOffBits = sizeof(bf) + sizeof(bi);
    const DWORD imageSize = bi.biSizeImage;
    bf.bfSize = bf.bfOffBits + imageSize;
    fwrite(&bf, sizeof(bf), 1, file);
    fwrite(&bi, sizeof(bi), 1, file);
    fwrite(bits, imageSize, 1, file);
    fclose(file);
    return true;
}

// 从上到下取样的像素统计：非黑占比、唯一色数、四个角与中心的颜色
static void DescribePixels(const uint8_t *bits, int width, int height, int stride)
{
    size_t total = 0, nonBlack = 0;
    std::vector<uint32_t> seen;
    seen.reserve(4096);
    for (int y = 0; y < height; y += 4)
    {
        const uint8_t *row = bits + (size_t)y * stride;
        for (int x = 0; x < width; x += 4)
        {
            const uint8_t b = row[x * 4 + 0];
            const uint8_t g = row[x * 4 + 1];
            const uint8_t r = row[x * 4 + 2];
            total++;
            if (r > 8 || g > 8 || b > 8) nonBlack++;
            const uint32_t key = (uint32_t(r) << 16) | (uint32_t(g) << 8) | b;
            if (seen.size() < 4096)
            {
                if (std::find(seen.begin(), seen.end(), key) == seen.end()) seen.push_back(key);
            }
        }
    }
    auto at = [&](int x, int y) {
        const uint8_t *p = bits + (size_t)y * stride + (size_t)x * 4;
        return (uint32_t(p[2]) << 16) | (uint32_t(p[1]) << 8) | p[0];
    };
    Emit("pixels non_black=%.2f%% unique<=%d tl=%06X tr=%06X bl=%06X br=%06X center=%06X",
         total ? 100.0 * double(nonBlack) / double(total) : 0.0, (int)seen.size(),
         at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1),
         at(width / 2, height / 2));
}

int main(int argc, char **argv)
{
    HWND target = nullptr;
    int frames = 20;
    bool selfWindow = false, minimize = false, listOnly = false;
    std::string outPath;
    for (int i = 1; i < argc; i++)
    {
        if (!strcmp(argv[i], "--hwnd") && i + 1 < argc) target = (HWND)(uintptr_t)_strtoui64(argv[++i], nullptr, 10);
        else if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--out") && i + 1 < argc) outPath = argv[++i];
        else if (!strcmp(argv[i], "--self")) selfWindow = true;
        else if (!strcmp(argv[i], "--minimize")) minimize = true;
        else if (!strcmp(argv[i], "--list")) listOnly = true;
    }

    DWORD sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &sessionId);
    Emit("pid=%lu session=%lu", GetCurrentProcessId(), sessionId);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    if (listOnly)
    {
        std::vector<WindowEntry> windows;
        EnumWindows(CollectWindow, (LPARAM)&windows);
        std::sort(windows.begin(), windows.end(), [](const WindowEntry &a, const WindowEntry &b) {
            return (long long)(a.rect.right - a.rect.left) * (a.rect.bottom - a.rect.top)
                 > (long long)(b.rect.right - b.rect.left) * (b.rect.bottom - b.rect.top);
        });
        for (size_t i = 0; i < windows.size() && i < 40; i++)
        {
            DWORD pid = 0;
            GetWindowThreadProcessId(windows[i].hwnd, &pid);
            Emit("%zu hwnd=%llu pid=%lu %ldx%ld class=%ls title=%ls", i,
                 (unsigned long long)(uintptr_t)windows[i].hwnd, pid,
                 windows[i].rect.right - windows[i].rect.left, windows[i].rect.bottom - windows[i].rect.top,
                 windows[i].cls.c_str(), windows[i].title.c_str());
        }
        return 0;
    }

    if (selfWindow && !target) target = CreateSelfWindow();
    if (!target || !IsWindow(target))
    {
        Emit("target invalid");
        return 1;
    }

    wchar_t cls[256] = L"";
    GetClassNameW(target, cls, 256);
    wchar_t title[256] = L"";
    GetWindowTextW(target, title, 256);
    Emit("target hwnd=%p class=%ls title=%ls", target, cls, title);
    if (minimize) { ShowWindow(target, SW_MINIMIZE); Sleep(400); }
    if (IsIconic(target)) Emit("state=minimized");
    else if (IsZoomed(target)) Emit("state=maximized");
    else Emit("state=normal");

    RECT rect = {};
    GetWindowRect(target, &rect);
    const int width = rect.right - rect.left;
    const int height = rect.bottom - rect.top;
    Emit("size=%dx%d", width, height);
    if (width <= 0 || height <= 0) { Emit("bad size"); return 1; }

    HDC screenDc = GetDC(nullptr);
    HDC memDc = CreateCompatibleDC(screenDc);
    BITMAPINFO bi = {};
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = width;
    bi.bmiHeader.biHeight = -height;   // 负数 = 顶朝下，省掉翻转
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    bi.bmiHeader.biSizeImage = (DWORD)width * (DWORD)height * 4;
    void *bits = nullptr;
    HBITMAP bitmap = CreateDIBSection(memDc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!bitmap || !bits) { Emit("dib failed err=%lu", GetLastError()); return 1; }
    HGDIOBJ old = SelectObject(memDc, bitmap);

    std::vector<double> costs;
    int failures = 0;
    for (int i = 0; i < frames; i++)
    {
        // 每帧清成洋红：抓不到东西时能立刻看出是「没写」还是「写了黑」
        memset(bits, 0xFF, bi.bmiHeader.biSizeImage);
        const double begin = NowMs();
        const BOOL ok = PrintWindow(target, memDc, 2 /* PW_RENDERFULLCONTENT */);
        const double cost = NowMs() - begin;
        if (!ok) failures++;
        costs.push_back(cost);
        if (i == 0)
        {
            DescribePixels(static_cast<const uint8_t *>(bits), width, height, width * 4);
            if (!outPath.empty()) SaveBmp(outPath.c_str(), bi.bmiHeader, bits);
        }
        Sleep(16);
    }

    std::sort(costs.begin(), costs.end());
    double total = 0;
    for (double c : costs) total += c;
    Emit("frames=%d failures=%d min_ms=%.2f avg_ms=%.2f p50_ms=%.2f max_ms=%.2f",
         frames, failures, costs.front(), total / costs.size(), costs[costs.size() / 2], costs.back());
    Emit("fps_ceiling=%.1f", total > 0 ? 1000.0 * costs.size() / total : 0.0);

    SelectObject(memDc, old);
    DeleteObject(bitmap);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);
    if (selfWindow && IsWindow(target)) DestroyWindow(target);
    return failures == frames ? 2 : 0;
}
