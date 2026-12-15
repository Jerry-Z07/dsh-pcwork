// 常驻覆盖窗口的公共骨架：类注册、建窗、消息泵、按钮条绘制与命中。
// 各窗口只提供文案、按钮数量和业务回调。
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;

internal static class OverlayWindow
{
    internal static int Px(int value, float scale)
    {
        return (int)Math.Round(value * scale);
    }

    internal static RECT NewRect(int left, int top, int width, int height)
    {
        RECT rect;
        rect.Left = left;
        rect.Top = top;
        rect.Right = left + width;
        rect.Bottom = top + height;
        return rect;
    }

    /// <summary>把一句话压平：牌面上只给一行，超长截断加省略号。</summary>
    internal static string OneLine(string text, int max)
    {
        if (string.IsNullOrEmpty(text)) return "";
        string flat = text.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ").Trim();
        while (flat.Contains("  ")) flat = flat.Replace("  ", " ");
        if (flat.Length <= max) return flat;
        return flat.Substring(0, max - 1) + "…";
    }

    internal static bool Register(string className, OverlayWndProc proc, out int error)
    {
        error = 0;
        WNDCLASSEX clasp = new WNDCLASSEX();
        clasp.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
        clasp.style = 0;
        clasp.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(proc);
        clasp.lpszClassName = className;
        clasp.hInstance = OverlayNative.GetModuleHandleW(null);
        try
        {
            if (OverlayNative.RegisterClassEx(ref clasp) == 0)
            {
                error = Marshal.GetLastWin32Error();
                return false;
            }
        }
        catch (Exception ex)
        {
            error = ex.HResult;
            return false;
        }
        return true;
    }

    internal static IntPtr Create(string className, int exStyle, int width, int height, out int error)
    {
        IntPtr hwnd = OverlayNative.CreateWindowEx(exStyle, className, "PCWork", OverlayNative.WS_POPUP, 0, 0,
            width, height, IntPtr.Zero, IntPtr.Zero, OverlayNative.GetModuleHandleW(null), IntPtr.Zero);
        if (hwnd == IntPtr.Zero)
        {
            error = Marshal.GetLastWin32Error();
            return IntPtr.Zero;
        }
        error = 0;
        return hwnd;
    }

    internal static void Run()
    {
        MSG msg;
        while (OverlayNative.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            OverlayNative.TranslateMessage(ref msg);
            OverlayNative.DispatchMessage(ref msg);
        }
    }

    internal static int HitButton(RECT first, RECT second, int count, int x, int y)
    {
        if (x >= first.Left && x < first.Right && y >= first.Top && y < first.Bottom) return 0;
        if (count == 2 && x >= second.Left && x < second.Right && y >= second.Top && y < second.Bottom) return 1;
        return -1;
    }

    /// <summary>按钮条底与按钮：count=2 时画第二个，kind 0 次要、1 常规、2 危险。</summary>
    internal static void PaintButtonBar(Graphics g, int width, int height, RECT first, RECT second,
        int count, int hover, string firstText, string secondText, int firstKind, int secondKind, float scale)
    {
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.FromArgb(24, 26, 30));
        using (Pen edge = new Pen(Color.FromArgb(58, 62, 70)))
            g.DrawRectangle(edge, 0, 0, width - 1, height - 1);
        DrawButton(g, first, firstText, hover == 0, firstKind, scale);
        if (count == 2) DrawButton(g, second, secondText, hover == 1, secondKind, scale);
    }

    internal static void DrawButton(Graphics g, RECT rect, string text, bool hot, int kind, float scale)
    {
        Color fill = hot ? Color.FromArgb(0x3A, 0x44, 0x55) : Color.FromArgb(0x2C, 0x35, 0x44);
        Color edge = Color.FromArgb(0x2F, 0x7D, 0xE1);
        Color ink = Color.FromArgb(0xFA, 0xFB, 0xFC);
        if (kind == 0)
        {
            fill = hot ? Color.FromArgb(0x3A, 0x44, 0x55) : Color.FromArgb(0x25, 0x28, 0x2E);
            edge = Color.FromArgb(0x4A, 0x4F, 0x59);
            ink = Color.FromArgb(0xD0, 0xD6, 0xDF);
        }
        else if (kind == 2)
        {
            fill = hot ? Color.FromArgb(0x6A, 0x30, 0x30) : Color.FromArgb(0x4A, 0x26, 0x28);
            edge = Color.FromArgb(0xC0, 0x4B, 0x4B);
        }
        using (SolidBrush brush = new SolidBrush(fill))
            g.FillRectangle(brush, rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
        using (Pen pen = new Pen(edge))
            g.DrawRectangle(pen, rect.Left, rect.Top, rect.Right - rect.Left - 1, rect.Bottom - rect.Top - 1);
        using (Font font = new Font("Microsoft YaHei UI", Px(13, scale), FontStyle.Regular, GraphicsUnit.Pixel))
        using (SolidBrush textBrush = new SolidBrush(ink))
        using (StringFormat format = new StringFormat())
        {
            format.Alignment = StringAlignment.Center;
            format.LineAlignment = StringAlignment.Center;
            g.DrawString(text, font, textBrush, new RectangleF(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top), format);
        }
    }

    /// <summary>画深色提示卡片：左侧强调条、边框与标题、说明、提示三行字。</summary>
    internal static void PaintCard(Graphics g, int width, int height, Color accent, string title, string note, string hint, int pad, float scale)
    {
        // 明确网格对齐的 ClearType：默认的 AntiAlias 在深色底上笔画发灰
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.FromArgb(24, 26, 30));
        using (SolidBrush bar = new SolidBrush(accent))
            g.FillRectangle(bar, 0, 0, Px(4, scale), height);
        using (Pen edge = new Pen(Color.FromArgb(58, 62, 70)))
            g.DrawRectangle(edge, 0, 0, width - 1, height - 1);
        // 字号按像素给，避免 pt → px 出现小数 em 让笔画发糊
        using (Font font = new Font("Microsoft YaHei UI", Px(17, scale), FontStyle.Bold, GraphicsUnit.Pixel))
        using (SolidBrush ink = new SolidBrush(Color.FromArgb(0xFA, 0xFB, 0xFC)))
            g.DrawString(title, font, ink, Px(pad, scale), Px(7, scale));
        bool hasNote = note != null && note.Length > 0;
        if (hasNote)
        {
            using (Font font = new Font("Microsoft YaHei UI", Px(13, scale), FontStyle.Regular, GraphicsUnit.Pixel))
            using (SolidBrush ask = new SolidBrush(Color.FromArgb(0xE8, 0xED, 0xF5)))
                g.DrawString(note, font, ask, Px(pad, scale), Px(32, scale));
        }
        if (hint != null && hint.Length > 0)
        {
            using (Font font = new Font("Microsoft YaHei UI", Px(13, scale), FontStyle.Regular, GraphicsUnit.Pixel))
            using (SolidBrush dim = new SolidBrush(Color.FromArgb(0xC2, 0xC8, 0xD2)))
                g.DrawString(hint, font, dim, Px(pad, scale), Px(hasNote ? 56 : 34, scale));
        }
    }
}
