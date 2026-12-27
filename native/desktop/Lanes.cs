// 主桌面的两档注入实现。
//
// PenLane：合成笔（B 档）。Medium 及以上完整性才建得起设备；注入会把目标窗口提到前台，
// 所以调用方负责判定能不能用。序列按 HID 规范的三段：悬停 → 按下 → 抬起。
//
// AutomationLane：UIA（A 档）。不碰前台、不依赖窗口在哪一层。Chromium / Electron 的语义动作常挂在
// 最近的祖先上，所以触发时逐级上溯；遇到窗口或文档节点就停，免得把「激活窗口」当成动作成功。

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

/// <summary>合成笔注入。一个进程一个设备，反复重建会失败，所以设备缓存到进程结束。</summary>
internal sealed class PenLane
{
    private const uint PointerId = 7;

    private IntPtr _device;
    public int LastError { get; private set; }

    public bool Open()
    {
        if (_device != IntPtr.Zero) return true;
        _device = Native.CreateSyntheticPointerDevice(Native.PT_PEN, 1, Native.POINTER_FEEDBACK_NONE);
        if (_device == IntPtr.Zero)
        {
            LastError = Marshal.GetLastWin32Error();
            return false;
        }
        return true;
    }

    public bool Tap(int x, int y, int holdMs, out string error)
    {
        error = null;
        if (!Inject(x, y, Native.POINTER_FLAG_INRANGE | Native.POINTER_FLAG_UPDATE, 0))
        {
            error = "悬停注入失败 err=" + LastError;
            return false;
        }
        Native.Sleep(10);
        if (!Inject(x, y, Native.POINTER_FLAG_INRANGE | Native.POINTER_FLAG_INCONTACT
            | Native.POINTER_FLAG_DOWN | Native.POINTER_FLAG_PRIMARY, 32000))
        {
            error = "按下注入失败 err=" + LastError;
            return false;
        }
        Native.Sleep(holdMs <= 0 ? 40 : holdMs);
        if (!Inject(x, y, Native.POINTER_FLAG_UP, 0))
        {
            error = "抬起注入失败 err=" + LastError;
            return false;
        }
        Native.Sleep(10);
        return true;
    }

    private bool Inject(int x, int y, uint flags, uint pressure)
    {
        Native.POINTER_TYPE_INFO info = new Native.POINTER_TYPE_INFO();
        info.type = Native.PT_PEN;
        info.penInfo.pointerInfo.pointerType = Native.PT_PEN;
        info.penInfo.pointerInfo.pointerId = PointerId;
        info.penInfo.pointerInfo.pointerFlags = flags;
        info.penInfo.pointerInfo.hwndTarget = IntPtr.Zero;
        info.penInfo.pointerInfo.ptPixelLocation = new Native.POINT { X = x, Y = y };
        info.penInfo.pointerInfo.ptPixelLocationRaw = info.penInfo.pointerInfo.ptPixelLocation;
        info.penInfo.pointerInfo.historyCount = 1;
        info.penInfo.penMask = pressure > 0 ? Native.PEN_MASK_PRESSURE : 0;
        info.penInfo.pressure = pressure;
        Native.POINTER_TYPE_INFO[] array = new Native.POINTER_TYPE_INFO[] { info };
        bool ok = Native.InjectSyntheticPointerInput(_device, array, 1);
        if (!ok) LastError = Marshal.GetLastWin32Error();
        return ok;
    }
}

/// <summary>UIA 一档：找元素、触发默认动作、写值。</summary>
internal sealed class AutomationLane
{
    private const int MaxAncestors = 5;

    private readonly IntPtr _hwnd;

    public AutomationLane(IntPtr hwnd)
    {
        _hwnd = hwnd;
    }

    public string Tree(string id, IntPtr hwnd, int depth, int maxNodes, string query)
    {
        AutomationElement root = AutomationElement.FromHandle(hwnd);
        if (root == null) return new Out(id, false).S("reason", "blocked").S("detail", "拿不到 UIA 根元素").End();
        StringBuilder items = new StringBuilder("[");
        int count = 0;
        bool truncated = false;
        List<string> path = new List<string>();
        Walk(root, path, 0, depth, maxNodes, query, items, ref count, ref truncated);
        items.Append(']');
        return new Out(id, true)
            .Raw("elements", items.ToString())
            .N("count", count)
            .B("truncated", truncated)
            .S("route", "uia")
            .End();
    }

    private static void Walk(AutomationElement element, List<string> path, int level, int depth, int maxNodes,
        string query, StringBuilder items, ref int count, ref bool truncated)
    {
        if (count >= maxNodes) { truncated = true; return; }
        string token = path.Count == 0 ? "root" : string.Join("/", path.ToArray());
        ElementInfo info = Describe(element, token);
        if (Matches(info, query))
        {
            if (count > 0) items.Append(',');
            items.Append(info.Json);
            count++;
        }
        if (level >= depth) return;
        AutomationElement child = TreeWalker.ControlViewWalker.GetFirstChild(element);
        int index = 0;
        while (child != null)
        {
            path.Add(index.ToString(CultureInfo.InvariantCulture));
            Walk(child, path, level + 1, depth, maxNodes, query, items, ref count, ref truncated);
            path.RemoveAt(path.Count - 1);
            if (count >= maxNodes) { truncated = true; return; }
            child = TreeWalker.ControlViewWalker.GetNextSibling(child);
            index++;
        }
    }

    private static bool Matches(ElementInfo info, string query)
    {
        if (query == null || query.Length == 0) return true;
        string[] fields = new string[] { info.Name, info.AutomationId, info.ClassName, info.ControlType };
        for (int i = 0; i < fields.Length; i++)
        {
            if (fields[i] != null && fields[i].IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0) return true;
        }
        return false;
    }

    private sealed class ElementInfo
    {
        public string Name;
        public string AutomationId;
        public string ClassName;
        public string ControlType;
        public string Json;
    }

    private static ElementInfo Describe(AutomationElement element, string token)
    {
        ElementInfo info = new ElementInfo();
        try { info.Name = element.Current.Name; }
        catch (Exception) { }
        try { info.AutomationId = element.Current.AutomationId; }
        catch (Exception) { }
        try { info.ClassName = element.Current.ClassName; }
        catch (Exception) { }
        try { info.ControlType = ShortControlType(element.Current.ControlType); }
        catch (Exception) { }

        StringBuilder sb = new StringBuilder(160);
        sb.Append('{');
        sb.Append("\"token\":\"").Append(Json.Escape(token)).Append('"');
        sb.Append(",\"name\":\"").Append(Json.Escape(info.Name)).Append('"');
        sb.Append(",\"automationId\":\"").Append(Json.Escape(info.AutomationId)).Append('"');
        sb.Append(",\"class\":\"").Append(Json.Escape(info.ClassName)).Append('"');
        sb.Append(",\"controlType\":\"").Append(Json.Escape(info.ControlType)).Append('"');
        try
        {
            System.Windows.Rect rect = element.Current.BoundingRectangle;
            sb.Append(",\"rect\":[").Append(Round(rect.Left)).Append(',').Append(Round(rect.Top)).Append(',')
                .Append(Round(rect.Right)).Append(',').Append(Round(rect.Bottom)).Append(']');
        }
        catch (Exception) { }
        try { sb.Append(",\"enabled\":").Append(element.Current.IsEnabled ? "true" : "false"); }
        catch (Exception) { }
        try { sb.Append(",\"offscreen\":").Append(element.Current.IsOffscreen ? "true" : "false"); }
        catch (Exception) { }
        try { sb.Append(",\"focused\":").Append(element.Current.HasKeyboardFocus ? "true" : "false"); }
        catch (Exception) { }
        sb.Append(",\"patterns\":[").Append(Patterns(element)).Append(']');
        string value;
        if (TryValue(element, out value)) sb.Append(",\"value\":\"").Append(Json.Escape(value)).Append('"');
        sb.Append('}');
        info.Json = sb.ToString();
        return info;
    }

    private static long Round(double value)
    {
        return (long)Math.Round(value);
    }

    private static string ShortControlType(ControlType type)
    {
        string name = type.ProgrammaticName;
        if (name != null && name.StartsWith("ControlType.", StringComparison.Ordinal)) return name.Substring("ControlType.".Length);
        return name;
    }

    private static string Patterns(AutomationElement element)
    {
        List<string> names = new List<string>();
        object pattern;
        if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) names.Add("invoke");
        if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) names.Add("toggle");
        if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) names.Add("select");
        if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern)) names.Add("expand");
        if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) names.Add("value");
        if (element.TryGetCurrentPattern(ScrollItemPattern.Pattern, out pattern)) names.Add("scrollItem");
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < names.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append('"').Append(names[i]).Append('"');
        }
        return sb.ToString();
    }

    private static bool TryValue(AutomationElement element, out string value)
    {
        value = null;
        object pattern;
        if (!element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) return false;
        try { value = ((ValuePattern)pattern).Current.Value; return true; }
        catch (Exception) { return false; }
    }

    public bool Trigger(string id, string line, out string error)
    {
        error = null;
        AutomationElement element;
        if (!Locate(line, out element, out error)) return false;
        AutomationElement current = element;
        for (int level = 0; level <= MaxAncestors && current != null; level++)
        {
            string pattern = TryOne(current);
            if (pattern != null) return true;
            ControlType type;
            try { type = current.Current.ControlType; }
            catch (Exception) { break; }
            if (type == ControlType.Window || type == ControlType.Document || type == ControlType.Pane && level > 0) break;
            current = TreeWalker.ControlViewWalker.GetParent(current);
        }
        error = "找不到可触发的动作（元素自身与祖先都没有默认动作）";
        return false;
    }

    private static string TryOne(AutomationElement element)
    {
        object pattern;
        try
        {
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
            {
                ((InvokePattern)pattern).Invoke();
                return "invoke";
            }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
            {
                ((TogglePattern)pattern).Toggle();
                return "toggle";
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
            {
                ((SelectionItemPattern)pattern).Select();
                return "select";
            }
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
            {
                ExpandCollapsePattern expand = (ExpandCollapsePattern)pattern;
                if (expand.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) expand.Expand();
                else expand.Collapse();
                return "expand";
            }
        }
        catch (Exception)
        {
            return null;
        }
        return null;
    }

    public bool SetExpanded(string id, string line, bool expand, out string error)
    {
        error = null;
        AutomationElement element;
        if (!Locate(line, out element, out error)) return false;
        object pattern;
        try
        {
            if (!element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
            {
                error = "元素没有 ExpandCollapsePattern";
                return false;
            }
            ExpandCollapsePattern ec = (ExpandCollapsePattern)pattern;
            ExpandCollapseState state = ec.Current.ExpandCollapseState;
            if (expand && state == ExpandCollapseState.Collapsed) ec.Expand();
            else if (!expand && (state == ExpandCollapseState.Expanded || state == ExpandCollapseState.PartiallyExpanded)) ec.Collapse();
            return true;
        }
        catch (Exception ex)
        {
            error = (expand ? "展开失败 " : "收起失败 ") + ex.GetType().Name;
            return false;
        }
    }

    public bool ScrollIntoView(string id, string line, out string error)
    {
        error = null;
        AutomationElement element;
        if (!Locate(line, out element, out error)) return false;
        object pattern;
        try
        {
            if (!element.TryGetCurrentPattern(ScrollItemPattern.Pattern, out pattern))
            {
                error = "元素没有 ScrollItemPattern";
                return false;
            }
            ((ScrollItemPattern)pattern).ScrollIntoView();
            return true;
        }
        catch (Exception ex)
        {
            error = "ScrollIntoView 失败 " + ex.GetType().Name;
            return false;
        }
    }

    public bool SetValue(string id, string line, out string error)
    {
        error = null;
        string value = Json.Str(line, "value");
        if (value == null) value = Json.Str(line, "text");
        if (value == null) { error = "缺少 value"; return false; }
        AutomationElement element;
        if (!Locate(line, out element, out error)) return false;
        object pattern;
        try
        {
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                ValuePattern valuePattern = (ValuePattern)pattern;
                if (!valuePattern.Current.IsReadOnly)
                {
                    valuePattern.SetValue(value);
                    return true;
                }
                error = "元素是只读的";
                return false;
            }
        }
        catch (Exception ex)
        {
            error = "写值失败 " + ex.GetType().Name + ": " + ex.Message;
            return false;
        }
        error = "元素没有 ValuePattern，A 档写不进去";
        return false;
    }

    private bool Locate(string line, out AutomationElement element, out string error)
    {
        element = null;
        error = null;
        AutomationElement root = null;
        try { root = AutomationElement.FromHandle(_hwnd); }
        catch (Exception) { }
        if (root == null)
        {
            error = "拿不到窗口的 UIA 根元素";
            return false;
        }

        string path = Json.Str(line, "path");
        if (!string.IsNullOrEmpty(path))
        {
            AutomationElement current = root;
            string[] parts = path.Split('/');
            for (int i = 0; i < parts.Length; i++)
            {
                if (parts[i] == "root") continue;
                int index;
                if (!int.TryParse(parts[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out index))
                {
                    error = "路径里有非法段 " + parts[i];
                    return false;
                }
                current = TreeWalker.ControlViewWalker.GetFirstChild(current);
                for (int step = 0; step < index && current != null; step++)
                {
                    current = TreeWalker.ControlViewWalker.GetNextSibling(current);
                }
                if (current == null)
                {
                    error = "路径走不到 " + path;
                    return false;
                }
            }
            element = current;
            return true;
        }

        string automationId = Json.Str(line, "automationId");
        if (!string.IsNullOrEmpty(automationId))
        {
            element = root.FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.AutomationIdProperty, automationId));
            if (element == null) { error = "找不到 automationId=" + automationId; return false; }
            return true;
        }

        string name = Json.Str(line, "name");
        if (!string.IsNullOrEmpty(name))
        {
            element = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, name));
            if (element == null) { error = "找不到 name=" + name; return false; }
            return true;
        }

        int x = Json.Int(line, "x", int.MinValue);
        int y = Json.Int(line, "y", int.MinValue);
        if (x != int.MinValue && y != int.MinValue)
        {
            element = AutomationElement.FromPoint(new System.Windows.Point(x, y));
            if (element == null) { error = "该点没有 UIA 元素"; return false; }
            return true;
        }

        error = "要指定 path / automationId / name / x,y 之一";
        return false;
    }
}
