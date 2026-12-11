// 截图：D3D11Capture 抓帧与 PrintWindow 回退。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;

using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;


internal sealed partial class Service
{
    private string Capture(string id, string line)
    {
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) hwnd = Native.GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "没有可截取的窗口").End();
        string pending = PendingElevation(id, hwnd);
        if (pending != null) return pending;
        string path = Json.Str(line, "path");
        if (path == null)
        {
            string dir = Path.Combine(Path.GetTempPath(), "pcwork-desktop");
            Directory.CreateDirectory(dir);
            path = Path.Combine(dir, "shot-" + DateTime.Now.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + ".png");
        }
        bool wgcOnly = Json.Bool(line, "wgcOnly", false);
        Stopwatch watch = Stopwatch.StartNew();
        string error;
        _capture.Retarget(hwnd);
        bool ok = _capture.Shot(hwnd, path, out error);
        string lane = "wgc";
        if (!ok && !wgcOnly)
        {
            ok = PrintWindowShot(hwnd, path, out error);
            lane = "printwindow";
        }
        watch.Stop();
        if (!ok)
        {
            return new Out(id, false)
                .S("reason", "blocked")
                .S("detail", error == null ? "抓帧失败" : error)
                .S("lane", "none")
                .S("captureStatus", _capture.Status())
                .End();
        }
        Native.RECT frame = Native.WindowRect(hwnd);
        Native.POINT client = new Native.POINT();
        Native.RECT clientRect;
        Native.GetClientRect(hwnd, out clientRect);
        Native.ClientToScreen(hwnd, ref client);
        return new Out(id, true)
            .S("lane", lane)
            .S("path", path)
            .N("hwnd", hwndValue)
            .Raw("origin", "[" + frame.Left + "," + frame.Top + "]")
            .Raw("size", "[" + (frame.Right - frame.Left) + "," + (frame.Bottom - frame.Top) + "]")
            .Raw("clientOrigin", "[" + client.X + "," + client.Y + "]")
            .Raw("clientSize", "[" + (clientRect.Right - clientRect.Left) + "," + (clientRect.Bottom - clientRect.Top) + "]")
            .Raw("dpiScale", DpiScale(hwnd))
            .N("ms", watch.ElapsedMilliseconds)
            .S("captureStatus", _capture.Status())
            .End();
    }

    private static string DpiScale(IntPtr hwnd)
    {
        try
        {
            uint dpi = GetDpiForWindow(hwnd);
            if (dpi == 0) dpi = 96;
            return (dpi / 96.0).ToString("0.###", CultureInfo.InvariantCulture);
        }
        catch (Exception) { return "1"; }
    }

    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hwnd);

    private static bool PrintWindowShot(IntPtr hwnd, string path, out string error)
    {
        error = null;
        Native.RECT frame = Native.WindowRect(hwnd);
        int width = frame.Right - frame.Left;
        int height = frame.Bottom - frame.Top;
        if (width <= 0 || height <= 0)
        {
            error = "窗口尺寸为零";
            return false;
        }
        using (Bitmap bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                IntPtr dc = graphics.GetHdc();
                try
                {
                    // PW_RENDERFULLCONTENT：让 Chromium 这类自绘窗口也能画出内容
                    if (!PrintWindow(hwnd, dc, 2)) { error = "PrintWindow 返回假"; return false; }
                }
                finally { graphics.ReleaseHdc(dc); }
            }
            bitmap.Save(path, ImageFormat.Png);
        }
        return true;
    }

    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
}
