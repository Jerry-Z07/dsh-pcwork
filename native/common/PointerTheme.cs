// agent 指针主题：按固定文件名读取嵌入资源，缺资源时画中性占位图。
// 资源只有 idle / drag / busy 三态，淡出由覆盖层改整体透明度，不另做资源。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;

internal enum PointerVariant
{
    Agent,
    Marker,
}

internal enum PointerState
{
    Idle,
    Drag,
    Busy,
}

internal static class PointerTheme
{
    private static readonly object Sync = new object();
    private static readonly Dictionary<string, Bitmap> Loaded = new Dictionary<string, Bitmap>();
    private static readonly Dictionary<string, bool> Missing = new Dictionary<string, bool>();
    private static int _markerFrames = -1;

    private static readonly Color Accent = Color.FromArgb(0x2F, 0x7D, 0xE1);
    private static readonly Color AccentLight = Color.FromArgb(0x5B, 0x8D, 0xEF);
    private static readonly Color Ink = Color.FromArgb(0xFA, 0xFB, 0xFC);
    private static readonly Color Edge = Color.FromArgb(0x14, 0x18, 0x20);

    /// <summary>把主题画到给定尺寸的透明画布上；资源缺失时用占位图。</summary>
    internal static void Render(Graphics g, int size, PointerVariant variant, PointerState state)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        Bitmap image = Load(variant, state);
        if (image != null)
        {
            g.DrawImage(image, new Rectangle(0, 0, size, size));
            return;
        }
        DrawPlaceholder(g, size, variant, state);
    }

    /// <summary>空闲柔光层是否随包发布；缺资源时覆盖层只画静态图。</summary>
    internal static bool HasGlow(PointerVariant variant)
    {
        return LoadResource(GlowResourceName(variant)) != null;
    }

    /// <summary>柔光层的整体透明度：位图按满强度出，运行时压到官方那种"看得见但不抢眼"的力度。</summary>
    private const float GLOW_OPACITY = 0.5f;

    /// <summary>画空闲柔光层：dest 是柔光画布在窗口里的位置，缩放围绕热点，比例由覆盖层按时间给。</summary>
    internal static void RenderGlow(Graphics g, RectangleF dest, float pivotX, float pivotY, float scale, PointerVariant variant)
    {
        Bitmap image = LoadResource(GlowResourceName(variant));
        if (image == null) return;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        GraphicsState saved = g.Save();
        g.TranslateTransform(pivotX, pivotY);
        g.ScaleTransform(scale, scale);
        g.TranslateTransform(-pivotX, -pivotY);
        using (ImageAttributes attributes = new ImageAttributes())
        {
            ColorMatrix matrix = new ColorMatrix();
            matrix.Matrix33 = GLOW_OPACITY;
            attributes.SetColorMatrix(matrix, ColorMatrixFlag.Default, ColorAdjustType.Bitmap);
            PointF[] corners = new PointF[]
            {
                new PointF(dest.Left, dest.Top),
                new PointF(dest.Right, dest.Top),
                new PointF(dest.Left, dest.Bottom),
            };
            g.DrawImage(image, corners, new RectangleF(0f, 0f, image.Width, image.Height), GraphicsUnit.Pixel, attributes);
        }
        g.Restore(saved);
    }

    private static string ResourceName(PointerVariant variant, PointerState state)
    {
        string prefix = variant == PointerVariant.Marker ? "marker" : "agent";
        string name = state == PointerState.Drag ? "drag" : state == PointerState.Busy ? "busy" : "idle";
        return "pcwork.pointer." + prefix + "-" + name + ".png";
    }

    private static string GlowResourceName(PointerVariant variant)
    {
        return "pcwork.pointer." + (variant == PointerVariant.Marker ? "marker" : "agent") + "-idle-glow.png";
    }

    private static string MarkerBusyFrameName(int frame)
    {
        return "pcwork.pointer.marker-busy-" + frame.ToString("00") + ".png";
    }

    /// <summary>主桌面 marker 的忙状态帧数；helper 不嵌入这些帧，返回 0。</summary>
    internal static int MarkerBusyFrameCount()
    {
        lock (Sync)
        {
            if (_markerFrames >= 0) return _markerFrames;
            string[] names = Assembly.GetExecutingAssembly().GetManifestResourceNames();
            int count = 0;
            for (int i = 0; i < 100; i++)
            {
                string expected = MarkerBusyFrameName(i);
                bool found = false;
                for (int j = 0; j < names.Length; j++)
                {
                    if (names[j] == expected)
                    {
                        found = true;
                        break;
                    }
                }
                if (!found) break;
                count++;
            }
            _markerFrames = count;
            return count;
        }
    }

    /// <summary>只给主桌面 marker 用的忙状态动画帧；缺帧时退回静态忙状态。</summary>
    internal static void RenderMarkerBusy(Graphics g, int size, int frame)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        Bitmap image = LoadResource(MarkerBusyFrameName(frame));
        if (image == null) image = LoadResource(ResourceName(PointerVariant.Marker, PointerState.Busy));
        if (image != null)
        {
            g.DrawImage(image, new Rectangle(0, 0, size, size));
            return;
        }
        DrawPlaceholder(g, size, PointerVariant.Marker, PointerState.Busy);
    }

    private static Bitmap Load(PointerVariant variant, PointerState state)
    {
        return LoadResource(ResourceName(variant, state));
    }

    private static Bitmap LoadResource(string name)
    {
        lock (Sync)
        {
            Bitmap cached;
            if (Loaded.TryGetValue(name, out cached)) return cached;
            bool missing;
            if (Missing.TryGetValue(name, out missing) && missing) return null;
            try
            {
                using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
                {
                    if (stream == null)
                    {
                        Missing[name] = true;
                        return null;
                    }
                    using (Bitmap source = new Bitmap(stream))
                    {
                        Bitmap copy = new Bitmap(source.Width, source.Height, PixelFormat.Format32bppArgb);
                        using (Graphics g = Graphics.FromImage(copy))
                        {
                            g.CompositingMode = CompositingMode.SourceCopy;
                            g.DrawImageUnscaled(source, 0, 0);
                        }
                        Loaded[name] = copy;
                        return copy;
                    }
                }
            }
            catch (Exception)
            {
                Missing[name] = true;
                return null;
            }
        }
    }

    private static void DrawPlaceholder(Graphics g, int size, PointerVariant variant, PointerState state)
    {
        float s = size;
        Color accent = state == PointerState.Drag ? Accent : AccentLight;
        if (variant == PointerVariant.Marker)
        {
            DrawMarker(g, s, state, accent);
            return;
        }
        DrawAgent(g, s, state, accent);
    }

    private static void DrawAgent(Graphics g, float s, PointerState state, Color accent)
    {
        using (SolidBrush halo = new SolidBrush(Color.FromArgb(state == PointerState.Busy ? 82 : 46, accent)))
            g.FillEllipse(halo, s * 0.08f, s * 0.14f, s * 0.64f, s * 0.64f);

        PointF[] points = new PointF[]
        {
            new PointF(s * 0.25f, s * 0.25f),
            new PointF(s * 0.25f, s * 0.78f),
            new PointF(s * 0.38f, s * 0.63f),
            new PointF(s * 0.47f, s * 0.86f),
            new PointF(s * 0.57f, s * 0.81f),
            new PointF(s * 0.48f, s * 0.60f),
            new PointF(s * 0.66f, s * 0.60f),
        };
        using (GraphicsPath path = new GraphicsPath())
        {
            path.AddPolygon(points);
            using (SolidBrush fill = new SolidBrush(state == PointerState.Drag ? accent : Ink))
                g.FillPath(fill, path);
            using (Pen outline = new Pen(Edge, s * 0.045f))
            {
                outline.LineJoin = LineJoin.Round;
                g.DrawPath(outline, path);
            }
            using (Pen inner = new Pen(accent, s * 0.018f))
            {
                inner.LineJoin = LineJoin.Round;
                g.DrawPath(inner, path);
            }
        }
        if (state == PointerState.Busy)
        {
            using (SolidBrush dot = new SolidBrush(accent))
                g.FillEllipse(dot, s * 0.55f, s * 0.82f, s * 0.10f, s * 0.10f);
        }
    }

    private static void DrawMarker(Graphics g, float s, PointerState state, Color accent)
    {
        float cx = s * 0.5f;
        float cy = s * 0.5f;
        float radius = s * 0.33f;
        RectangleF rect = new RectangleF(cx - radius, cy - radius, radius * 2, radius * 2);
        using (Pen outer = new Pen(Ink, s * 0.075f))
            g.DrawEllipse(outer, rect);
        if (state == PointerState.Busy)
        {
            using (Pen pen = new Pen(accent, s * 0.055f))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                g.DrawArc(pen, rect, -90f, 78f);
                g.DrawArc(pen, rect, 30f, 78f);
                g.DrawArc(pen, rect, 150f, 78f);
            }
            return;
        }
        using (Pen pen = new Pen(accent, state == PointerState.Drag ? s * 0.070f : s * 0.050f))
            g.DrawEllipse(pen, rect);
    }
}
