// 会话内截屏：helper 就在子会话里，直接 BitBlt 屏幕像素，不经过控制台会话的 PrintWindow。
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;

internal static partial class HelperStub
{
    /// <summary>
    /// 抓一帧整块会话桌面，编码成 PNG 落到 path，回传路径、字节数与像素尺寸。
    /// 像素与 pcwork_input 的桌面坐标 1:1，虚拟屏原点随 originX/originY 回传。
    /// </summary>
    private static string Shot(string line)
    {
        string path = Json.Str(line, "path");
        if (string.IsNullOrEmpty(path))
        {
            string fallback = Path.Combine(Path.GetTempPath(), "pcwork-desktop");
            Directory.CreateDirectory(fallback);
            path = Path.Combine(fallback,
                "shot-" + DateTime.Now.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + ".png");
        }
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (vw <= 0 || vh <= 0)
        {
            vx = 0;
            vy = 0;
            vw = Math.Max(1, GetSystemMetrics(0));
            vh = Math.Max(1, GetSystemMetrics(1));
        }
        int x = vx;
        int y = vy;
        int width = vw;
        int height = vh;
        string hwndText = Json.Str(line, "hwnd");
        long hwndRaw;
        if (!string.IsNullOrEmpty(hwndText) && long.TryParse(hwndText, NumberStyles.Integer, CultureInfo.InvariantCulture, out hwndRaw) && hwndRaw > 0)
        {
            IntPtr target = new IntPtr(hwndRaw);
            RECT rect;
            if (!GetWindowRect(target, out rect)) throw new InvalidOperationException("window_not_found");
            if (!IsWindowVisible(target)) throw new InvalidOperationException("window_not_visible");
            int left = Math.Max(rect.Left, vx);
            int top = Math.Max(rect.Top, vy);
            int right = Math.Min(rect.Right, vx + vw);
            int bottom = Math.Min(rect.Bottom, vy + vh);
            if (right - left <= 0 || bottom - top <= 0) throw new InvalidOperationException("window_offscreen");
            x = left;
            y = top;
            width = right - left;
            height = bottom - top;
        }
        Stopwatch watch = Stopwatch.StartNew();
        PointerOverlay.SuspendForShot();
        SessionBadge.SuspendForShot();
        try
        {
            using (Bitmap bitmap = CaptureScreen(x, y, width, height))
            {
                string folder = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(folder)) Directory.CreateDirectory(folder);
                bitmap.Save(path, ImageFormat.Png);
            }
        }
        finally
        {
            SessionBadge.ResumeAfterShot();
            PointerOverlay.ResumeAfterShot();
        }
        watch.Stop();
        return "\"path\":" + Str(path)
            + ",\"bytes\":" + new FileInfo(path).Length
            + ",\"width\":" + width + ",\"height\":" + height
            + ",\"originX\":" + x + ",\"originY\":" + y
            + ",\"ms\":" + watch.ElapsedMilliseconds;
    }

    /// <summary>
    /// 从屏幕 DC 拷一块矩形到 GDI 位图。GetDC(NULL) 获取到的是本会话桌面的 DC：
    /// 会话没有在渲染时（控制台锁屏、RDP 端已断开）BitBlt 会失败。
    /// </summary>
    private static Bitmap CaptureScreen(int x, int y, int width, int height)
    {
        IntPtr screen = GetDC(IntPtr.Zero);
        if (screen == IntPtr.Zero) throw new InvalidOperationException("GetDC failed " + Marshal.GetLastWin32Error());
        IntPtr mem = IntPtr.Zero;
        IntPtr dib = IntPtr.Zero;
        IntPtr old = IntPtr.Zero;
        try
        {
            mem = CreateCompatibleDC(screen);
            dib = CreateCompatibleBitmap(screen, width, height);
            old = SelectObject(mem, dib);
            if (!BitBlt(mem, 0, 0, width, height, screen, x, y, 0x00CC0020))
                throw new InvalidOperationException("BitBlt failed " + Marshal.GetLastWin32Error());
            return Image.FromHbitmap(dib);
        }
        finally
        {
            if (old != IntPtr.Zero) SelectObject(mem, old);
            if (dib != IntPtr.Zero) DeleteObject(dib);
            if (mem != IntPtr.Zero) DeleteDC(mem);
            ReleaseDC(IntPtr.Zero, screen);
        }
    }
}
