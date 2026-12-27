// UIA 观测与动作：窗口树、快照 token、点击、取值与等待。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;


internal static partial class HelperStub
{
    // ---------- UIA（可访问性树） ----------
    // 快照号 -> { 节点序号 -> [x,y,w,h] }，供后续 ui_click 用 token 解析坐标
    private sealed class SnapRef
    {
        public int[] Rect;
        public AutomationElement Element;
    }

    private static readonly Dictionary<string, Dictionary<int, SnapRef>> _snapshots = new Dictionary<string, Dictionary<int, SnapRef>>();
    private static int _snapshotSeq;
    private const int MaxRetainedSnapshots = 4;

    private sealed class UiNode
    {
        public int Index;
        public int Depth;
        public string Type;
        public string Name;
        public string AutomationId;
        public int X;
        public int Y;
        public int W;
        public int H;
        public bool Enabled;
        public string[] Patterns;
        public AutomationElement Element;
        public bool Cut;
        public int Cc;
        public bool Incomplete;
        public bool Offscreen;
        public int Checked = -1;
        public int Selected = -1;
        public int Expanded = -1;
        public bool HasRange;
        public double RangeValue;
    }

    private sealed class UiStats
    {
        public int Visited;
        public int Nodes;
        public int Deepest;
        public int AutomationIds;
        public int Named;
        public int Cuts;
        public bool Truncated;
        public bool BudgetHit;
        public bool HasUnreadableElements;
        public readonly Dictionary<string, int> Types = new Dictionary<string, int>();
        public readonly List<string> Patterns = new List<string>();
    }

    private static int ParseClamped(string text, int fallback, int min, int max)
    {
        int value;
        if (string.IsNullOrEmpty(text) || !int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value))
            value = fallback;
        if (value < min) value = min;
        if (value > max) value = max;
        return value;
    }

    private static IntPtr HwndOf(string text)
    {
        long raw;
        if (string.IsNullOrEmpty(text) || !long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out raw))
            return IntPtr.Zero;
        return new IntPtr(raw);
    }

    private static string WindowClass(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(256);
        GetClassNameW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    private static string WindowTitle(IntPtr hwnd)
    {
        StringBuilder sb = new StringBuilder(1024);
        GetWindowTextW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    private static uint WindowPid(IntPtr hwnd)
    {
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    private static string ShortType(ControlType type)
    {
        string name = type == null ? "" : (type.ProgrammaticName ?? "");
        const string prefix = "ControlType.";
        if (name.StartsWith(prefix, StringComparison.Ordinal)) name = name.Substring(prefix.Length);
        return name;
    }

    private static string ShortPattern(AutomationPattern pattern)
    {
        string name = pattern == null ? "" : (pattern.ProgrammaticName ?? "");
        const string suffix = "PatternIdentifiers.Pattern";
        int cut = name.IndexOf(suffix, StringComparison.Ordinal);
        if (cut > 0) name = name.Substring(0, cut);
        return name;
    }

    // UIA 对不可见元素给 -2147483648 这类哨兵矩形，和 IsOffscreen 一样按不可见处理
    private static bool InvalidRect(double x, double y, double width, double height)
    {
        return double.IsNaN(x) || double.IsNaN(y) || double.IsNaN(width) || double.IsNaN(height)
            || x <= -2147483000.0 || y <= -2147483000.0
            || width <= -2147483000.0 || height <= -2147483000.0;
    }

    private static bool HasPattern(string[] patterns, string name)
    {
        if (patterns == null) return false;
        for (int i = 0; i < patterns.Length; i++)
            if (patterns[i] == name) return true;
        return false;
    }

    private static string NumberJson(double value)
    {
        return Math.Round(value, 4).ToString("0.####", CultureInfo.InvariantCulture);
    }

    private static void ReadNodeState(AutomationElement element, string[] patterns, UiNode node)
    {
        if (patterns == null) return;
        if (HasPattern(patterns, "Toggle"))
        {
            TogglePattern toggle;
            if (TryPattern<TogglePattern>(element, TogglePattern.Pattern, out toggle))
            {
                try
                {
                    ToggleState state = toggle.Current.ToggleState;
                    node.Checked = state == ToggleState.On ? 1 : (state == ToggleState.Off ? 0 : 2);
                }
                catch (Exception) { }
            }
        }
        if (HasPattern(patterns, "SelectionItem"))
        {
            SelectionItemPattern select;
            if (TryPattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern, out select))
            {
                try { node.Selected = select.Current.IsSelected ? 1 : 0; }
                catch (Exception) { }
            }
        }
        if (HasPattern(patterns, "ExpandCollapse"))
        {
            ExpandCollapsePattern expand;
            if (TryPattern<ExpandCollapsePattern>(element, ExpandCollapsePattern.Pattern, out expand))
            {
                try
                {
                    ExpandCollapseState state = expand.Current.ExpandCollapseState;
                    if (state == ExpandCollapseState.Expanded || state == ExpandCollapseState.PartiallyExpanded) node.Expanded = 1;
                    else if (state == ExpandCollapseState.Collapsed) node.Expanded = 0;
                }
                catch (Exception) { }
            }
        }
        if (HasPattern(patterns, "RangeValue"))
        {
            RangeValuePattern range;
            if (TryPattern<RangeValuePattern>(element, RangeValuePattern.Pattern, out range))
            {
                try
                {
                    node.RangeValue = range.Current.Value;
                    node.HasRange = true;
                }
                catch (Exception) { }
            }
        }
    }

    private static string TypeJson(UiStats stats)
    {
        var list = new List<KeyValuePair<string, int>>(stats.Types);
        list.Sort(delegate(KeyValuePair<string, int> a, KeyValuePair<string, int> b) { return b.Value.CompareTo(a.Value); });
        StringBuilder sb = new StringBuilder("{");
        bool first = true;
        foreach (KeyValuePair<string, int> pair in list)
        {
            if (!first) sb.Append(',');
            first = false;
            sb.Append(Str(pair.Key)).Append(':').Append(pair.Value.ToString(CultureInfo.InvariantCulture));
        }
        return sb.Append('}').ToString();
    }

    private static string ListJson(List<string> items)
    {
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < items.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(Str(items[i]));
        }
        return sb.Append(']').ToString();
    }

    // 递归走树：节点数 / 深度 / 时间三重上限，任一触顶就停并标记
    // query 非空时只把匹配节点加入列表，maxNodes 限制的是匹配数，避免先截断后过滤
    private static bool Collect(AutomationElement element, int depth, int maxDepth, int maxNodes, int budgetMs,
        System.Diagnostics.Stopwatch clock, List<UiNode> nodes, UiStats stats, bool withPatterns, string query, int parentIndex)
    {
        if (stats.Truncated) return false;
        if (stats.BudgetHit || clock.ElapsedMilliseconds > budgetMs)
        {
            stats.BudgetHit = true;
            MarkIncomplete(nodes, stats, parentIndex, element, -1);
            return false;
        }

        AutomationElement.AutomationElementInformation cur;
        try { cur = element.Current; }
        catch (Exception) { MarkIncomplete(nodes, stats, parentIndex, element, 1); return false; }

        string name = cur.Name ?? "";
        string type = ShortType(cur.ControlType);
        string aid = cur.AutomationId ?? "";
        bool matched = string.IsNullOrEmpty(query) ||
            name.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0 ||
            type.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0 ||
            aid.IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0;

        stats.Visited++;
        int myIndex = parentIndex;
        UiNode node = null;
        if (matched)
        {
            if (nodes.Count >= maxNodes)
            {
                stats.Truncated = true;
                // 预算在某个子节点上耗尽时，被截断的是父节点尚未收集的兄弟，不是这个子节点自己的子级
                MarkCut(nodes, stats, parentIndex, element, 1);
                return true;
            }
            node = new UiNode();
            node.Element = element;
            node.Index = nodes.Count;
            node.Depth = depth;
            node.Name = name;
            node.Type = type;
            node.AutomationId = aid;
            System.Windows.Rect rect = cur.BoundingRectangle;
            node.X = (int)Math.Round(rect.X);
            node.Y = (int)Math.Round(rect.Y);
            node.W = (int)Math.Round(rect.Width);
            node.H = (int)Math.Round(rect.Height);
            node.Enabled = cur.IsEnabled;
            node.Offscreen = cur.IsOffscreen || InvalidRect(rect.X, rect.Y, rect.Width, rect.Height);
            if (withPatterns)
            {
                try
                {
                    AutomationPattern[] patterns = element.GetSupportedPatterns();
                    string[] names = new string[patterns.Length];
                    for (int i = 0; i < patterns.Length; i++) names[i] = ShortPattern(patterns[i]);
                    node.Patterns = names;
                    ReadNodeState(element, names, node);
                }
                catch (Exception) { node.Patterns = new string[0]; }
            }
            nodes.Add(node);
            myIndex = node.Index;

            stats.Nodes++;
            if (depth > stats.Deepest) stats.Deepest = depth;
            if (!stats.Types.ContainsKey(node.Type)) stats.Types[node.Type] = 0;
            stats.Types[node.Type] = stats.Types[node.Type] + 1;
            if (!string.IsNullOrEmpty(node.AutomationId)) stats.AutomationIds++;
            if (!string.IsNullOrEmpty(node.Name)) stats.Named++;
            if (node.Patterns != null)
            {
                foreach (string pattern in node.Patterns)
                    if (!stats.Patterns.Contains(pattern) && stats.Patterns.Count < 8) stats.Patterns.Add(pattern);
            }
        }

        if (depth >= maxDepth)
        {
            int childCount = CountChildren(element);
            if (childCount > 0) MarkCut(nodes, stats, myIndex, element, childCount);
            return false;
        }
        TreeWalker walker = TreeWalker.RawViewWalker;
        AutomationElement child;
        bool siblingError = false;
        try { child = walker.GetFirstChild(element); }
        catch (Exception) { child = null; siblingError = true; }
        while (child != null)
        {
            bool budgetCut = Collect(child, depth + 1, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, myIndex);
            if (budgetCut) return false;
            if (stats.BudgetHit) { MarkIncomplete(nodes, stats, myIndex, element, -1); return false; }
            try { child = walker.GetNextSibling(child); }
            catch (Exception) { child = null; siblingError = true; }
        }
        if (siblingError) MarkIncomplete(nodes, stats, myIndex, element, -1);
        return false;
    }

    private static int CountChildren(AutomationElement element)
    {
        try
        {
            AutomationElementCollection children = element.FindAll(TreeScope.Children, Condition.TrueCondition);
            return children == null ? 0 : children.Count;
        }
        catch (Exception) { return 0; }
    }

    // cut 只标在最近的匹配祖先上，最多 32 个，避免回包被边界信息撑大
    private static void MarkCut(List<UiNode> nodes, UiStats stats, int index, AutomationElement element, int childCount)
    {
        if (stats.Cuts >= 32) return;
        int count = childCount >= 0 ? childCount : CountChildren(element);
        if (count <= 0) return;
        if (index >= 0 && index < nodes.Count)
        {
            nodes[index].Cut = true;
            nodes[index].Cc = count;
            stats.Cuts++;
        }
    }

    // 子元素在读取中途失效或时间预算耗尽，导致子列表没读完：在父节点标不完整。
    // 否则模型看到列出来的部分兄弟，会误以为后面没有按钮了。
    private static void MarkIncomplete(List<UiNode> nodes, UiStats stats, int index, AutomationElement element, int childCount)
    {
        stats.HasUnreadableElements = true;
        if (index < 0 || index >= nodes.Count) return;
        nodes[index].Incomplete = true;
        int count = childCount >= 0 ? childCount : CountChildren(element);
        if (count > 0) { nodes[index].Cut = true; nodes[index].Cc = count; }
    }

    private static string UiTreeBody(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, string query, bool withPatterns, string rootToken, bool includeOffscreen)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        AutomationElement root;
        bool degraded = false;
        if (!string.IsNullOrEmpty(rootToken))
        {
            string detail;
            SnapRef anchor = ResolveToken(rootToken, out detail);
            if (anchor == null || anchor.Element == null)
            {
                try { root = AutomationElement.FromHandle(hwnd); }
                catch (Exception ex)
                {
                    return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
                }
                degraded = true;
            }
            else
            {
                try
                {
                    AutomationElement.AutomationElementInformation check = anchor.Element.Current;
                    root = anchor.Element;
                }
                catch (Exception)
                {
                    try { root = AutomationElement.FromHandle(hwnd); }
                    catch (Exception ex)
                    {
                        return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
                    }
                    degraded = true;
                }
            }
        }
        else
        {
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception ex)
            {
                return "\"error\":\"from_handle_failed\",\"detail\":" + Str(ex.GetType().Name) + ",\"elapsedMs\":" + clock.ElapsedMilliseconds;
            }
        }

        var nodes = new List<UiNode>();
        var stats = new UiStats();
        Collect(root, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, -1);
        // 锚点元素已失效时退回整窗读取，回包保留 degraded 让模型知道下钻没生效
        if (nodes.Count == 0 && !string.IsNullOrEmpty(rootToken) && !degraded)
        {
            try
            {
                root = AutomationElement.FromHandle(hwnd);
                nodes.Clear();
                stats = new UiStats();
                Collect(root, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, query, -1);
                degraded = true;
            }
            catch (Exception) { }
        }
        string elapsedMs = clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        _snapshotSeq++;
        string snapshotId = "s" + _snapshotSeq.ToString(CultureInfo.InvariantCulture);
        var rects = new Dictionary<int, SnapRef>();
        StringBuilder list = new StringBuilder();
        StringBuilder text = new StringBuilder();
        int emitted = 0;
        int hiddenOffscreen = 0;
        foreach (UiNode node in nodes)
        {
            if (!string.IsNullOrEmpty(query) &&
                node.Name.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                node.Type.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0 &&
                node.AutomationId.IndexOf(query, StringComparison.OrdinalIgnoreCase) < 0)
                continue;
            if (node.Offscreen && !includeOffscreen)
            {
                hiddenOffscreen++;
                continue;
            }
            rects[node.Index] = new SnapRef { Rect = new int[] { node.X, node.Y, node.W, node.H }, Element = node.Element };
            if (list.Length > 0) list.Append(',');
            list.Append("{\"i\":").Append(node.Index.ToString(CultureInfo.InvariantCulture))
                .Append(",\"tok\":").Append(Str(snapshotId + ":" + node.Index.ToString(CultureInfo.InvariantCulture)))
                .Append(",\"d\":").Append(node.Depth.ToString(CultureInfo.InvariantCulture))
                .Append(",\"t\":").Append(Str(node.Type))
                .Append(",\"n\":").Append(Str(node.Name))
                .Append(",\"r\":[").Append(node.X.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.Y.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.W.ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(node.H.ToString(CultureInfo.InvariantCulture)).Append(']')
                .Append(",\"en\":").Append(node.Enabled ? "true" : "false");
            if (!string.IsNullOrEmpty(node.AutomationId)) list.Append(",\"aid\":").Append(Str(node.AutomationId));
            if (node.Offscreen) list.Append(",\"off\":true");
            if (node.Checked >= 0) list.Append(",\"ck\":").Append(node.Checked == 2 ? "\"mixed\"" : (node.Checked == 1 ? "true" : "false"));
            if (node.Selected >= 0) list.Append(",\"sel\":").Append(node.Selected == 1 ? "true" : "false");
            if (node.Expanded >= 0) list.Append(",\"exp\":").Append(node.Expanded == 1 ? "true" : "false");
            if (node.HasRange) list.Append(",\"rv\":").Append(NumberJson(node.RangeValue));
            if (node.Cut) list.Append(",\"cut\":true,\"cc\":").Append(node.Cc.ToString(CultureInfo.InvariantCulture));
            if (node.Incomplete) list.Append(",\"inc\":true");
            if (node.Patterns != null && node.Patterns.Length > 0)
            {
                list.Append(",\"p\":[");
                for (int i = 0; i < node.Patterns.Length; i++)
                {
                    if (i > 0) list.Append(',');
                    list.Append(Str(node.Patterns[i]));
                }
                list.Append(']');
            }
            list.Append('}');

            if (text.Length > 0) text.Append(' ');
            text.Append(node.Type);
            if (!string.IsNullOrEmpty(node.Name)) text.Append(' ').Append(node.Name);
            if (!string.IsNullOrEmpty(node.AutomationId)) text.Append(" #").Append(node.AutomationId);
            emitted++;
        }
        if (rects.Count > 0) RetainSnapshot(snapshotId, rects);

        StringBuilder body = new StringBuilder();
        body.Append("\"snapshot\":").Append(Str(snapshotId))
            .Append(",\"hwnd\":").Append(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture))
            .Append(",\"pid\":").Append(WindowPid(hwnd).ToString(CultureInfo.InvariantCulture))
            .Append(",\"class\":").Append(Str(WindowClass(hwnd)))
            .Append(",\"title\":").Append(Str(WindowTitle(hwnd)))
            .Append(",\"count\":").Append(stats.Visited.ToString(CultureInfo.InvariantCulture))
            .Append(",\"matched\":").Append(emitted.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrEmpty(query)) body.Append(",\"query\":").Append(Str(query));
        if (hiddenOffscreen > 0) body.Append(",\"filteredOffscreen\":").Append(hiddenOffscreen.ToString(CultureInfo.InvariantCulture));
        body.Append(",\"emitted\":").Append(emitted.ToString(CultureInfo.InvariantCulture))
            .Append(",\"deepest\":").Append(stats.Deepest.ToString(CultureInfo.InvariantCulture))
            .Append(",\"truncated\":").Append(stats.Truncated || stats.BudgetHit ? "true" : "false")
            .Append(",\"budgetHit\":").Append(stats.BudgetHit ? "true" : "false")
            .Append(",\"cut\":").Append(stats.Cuts.ToString(CultureInfo.InvariantCulture))
            .Append(",\"hasUnreadableElements\":").Append(stats.HasUnreadableElements ? "true" : "false")
            .Append(",\"complete\":").Append(stats.Truncated || stats.BudgetHit || stats.Cuts > 0 || stats.HasUnreadableElements ? "false" : "true")
            .Append(",\"degraded\":").Append(degraded ? "true" : "false")
            .Append(",\"aids\":").Append(stats.AutomationIds.ToString(CultureInfo.InvariantCulture))
            .Append(",\"types\":").Append(TypeJson(stats))
            .Append(",\"patterns\":").Append(ListJson(stats.Patterns))
            .Append(",\"elapsedMs\":").Append(elapsedMs)
            .Append(",\"nodes\":[").Append(list).Append(']')
            .Append(",\"text\":").Append(Str(text.ToString()));
        return body.ToString();
    }

    private static void RetainSnapshot(string snapshotId, Dictionary<int, SnapRef> map)
    {
        _snapshots[snapshotId] = map;
        while (_snapshots.Count > MaxRetainedSnapshots)
        {
            string oldest = null;
            int oldestSeq = int.MaxValue;
            foreach (string key in _snapshots.Keys)
            {
                int seq;
                if (key.Length < 2 || !int.TryParse(key.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out seq))
                {
                    oldest = key;
                    break;
                }
                if (seq < oldestSeq) { oldestSeq = seq; oldest = key; }
            }
            if (oldest == null) break;
            _snapshots.Remove(oldest);
        }
    }

    private static SnapRef ResolveToken(string token, out string detail)
    {
        detail = null;
        if (string.IsNullOrEmpty(token)) { detail = "token_required"; return null; }
        int colon = token.LastIndexOf(':');
        int index;
        if (colon <= 0 || colon >= token.Length - 1 ||
            !int.TryParse(token.Substring(colon + 1), NumberStyles.Integer, CultureInfo.InvariantCulture, out index))
        {
            detail = "token_malformed";
            return null;
        }
        string snapshotId = token.Substring(0, colon);
        Dictionary<int, SnapRef> map;
        if (!_snapshots.TryGetValue(snapshotId, out map))
        {
            detail = "snapshot_expired";
            return null;
        }
        SnapRef node;
        if (!map.TryGetValue(index, out node))
        {
            detail = "index_missing";
            return null;
        }
        return node;
    }

    private static string RectJson(int[] rect)
    {
        if (rect == null) return "null";
        return "[" + rect[0].ToString(CultureInfo.InvariantCulture) + ","
            + rect[1].ToString(CultureInfo.InvariantCulture) + ","
            + rect[2].ToString(CultureInfo.InvariantCulture) + ","
            + rect[3].ToString(CultureInfo.InvariantCulture) + "]";
    }

    private static bool TryPattern<T>(AutomationElement element, AutomationPattern pattern, out T typed) where T : class
    {
        typed = null;
        try
        {
            object raw;
            if (!element.TryGetCurrentPattern(pattern, out raw) || raw == null) return false;
            typed = raw as T;
            return typed != null;
        }
        catch (Exception) { return false; }
    }

    private static bool TryAct(SnapRef node, string gesture, out string mode, out string problem)
    {
        mode = null;
        problem = null;
        AutomationElement element = node.Element;
        if (element == null) { problem = "no_element"; return false; }

        if (gesture == "expand" || gesture == "collapse")
        {
            ExpandCollapsePattern ec;
            if (!TryPattern<ExpandCollapsePattern>(element, ExpandCollapsePattern.Pattern, out ec))
            {
                problem = "no_expand_collapse_pattern";
                return false;
            }
            try
            {
                ExpandCollapseState state = ec.Current.ExpandCollapseState;
                if (gesture == "expand" && state == ExpandCollapseState.Collapsed) ec.Expand();
                else if (gesture == "collapse" && (state == ExpandCollapseState.Expanded || state == ExpandCollapseState.PartiallyExpanded)) ec.Collapse();
                mode = gesture;
                return true;
            }
            catch (Exception ex) { problem = gesture + ":" + ex.GetType().Name; return false; }
        }

        if (gesture == "scrollIntoView")
        {
            ScrollItemPattern scrollItem;
            if (!TryPattern<ScrollItemPattern>(element, ScrollItemPattern.Pattern, out scrollItem))
            {
                problem = "no_scroll_item_pattern";
                return false;
            }
            try { scrollItem.ScrollIntoView(); mode = "scrollIntoView"; return true; }
            catch (Exception ex) { problem = "scroll:" + ex.GetType().Name; return false; }
        }

        if (gesture == "restore")
        {
            WindowPattern wp;
            if (TryPattern<WindowPattern>(element, WindowPattern.Pattern, out wp))
            {
                try { wp.SetWindowVisualState(WindowVisualState.Normal); mode = "restore"; return true; }
                catch (Exception) { }
            }
            try
            {
                int handle = element.Current.NativeWindowHandle;
                if (handle > 0)
                {
                    ShowWindow(new IntPtr(handle), 4); // SW_SHOWNOACTIVATE：恢复原尺寸但不抢前台
                    mode = "restore";
                    return true;
                }
            }
            catch (Exception ex) { problem = "restore:" + ex.GetType().Name; return false; }
            problem = "no_window_pattern";
            return false;
        }

        if (gesture == "focus")
        {
            try
            {
                element.SetFocus();
                mode = "focus";
                return true;
            }
            catch (Exception ex) { problem = "focus:" + ex.GetType().Name; return false; }
        }

        if (gesture == "select")
        {
            SelectionItemPattern selectOnly;
            try
            {
                if (TryPattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern, out selectOnly))
                {
                    selectOnly.Select();
                    mode = "select";
                    return true;
                }
            }
            catch (Exception ex) { problem = "select:" + ex.GetType().Name; }
            if (problem == null) problem = "no_selection_pattern";
            return false;
        }

        InvokePattern invoke;
        try
        {
            if (TryPattern<InvokePattern>(element, InvokePattern.Pattern, out invoke))
            {
                invoke.Invoke();
                mode = "invoke";
                return true;
            }
        }
        catch (Exception ex) { problem = "invoke:" + ex.GetType().Name; }

        TogglePattern toggle;
        try
        {
            if (TryPattern<TogglePattern>(element, TogglePattern.Pattern, out toggle))
            {
                toggle.Toggle();
                mode = "toggle";
                problem = null;
                return true;
            }
        }
        catch (Exception ex) { problem = Join(problem, "toggle:" + ex.GetType().Name); }

        SelectionItemPattern select;
        try
        {
            if (TryPattern<SelectionItemPattern>(element, SelectionItemPattern.Pattern, out select))
            {
                select.Select();
                mode = "select";
                problem = null;
                return true;
            }
        }
        catch (Exception ex) { problem = Join(problem, "select:" + ex.GetType().Name); }

        if (problem == null) problem = "no_action_pattern";
        return false;
    }

    private static string Join(string head, string tail)
    {
        return string.IsNullOrEmpty(head) ? tail : head + " " + tail;
    }

    // 像素回退用动作发生时的矩形，建树时的矩形在窗口移动后会把点打偏
    private static string ClickPixel(SnapRef node, string button, int times)
    {
        int[] rect = node == null ? null : node.Rect;
        if (node != null && node.Element != null)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                if (cur.IsOffscreen) return "offscreen";
                System.Windows.Rect now = cur.BoundingRectangle;
                rect = new int[] { (int)Math.Round(now.X), (int)Math.Round(now.Y), (int)Math.Round(now.Width), (int)Math.Round(now.Height) };
            }
            catch (Exception) { return "stale_ref"; }
        }
        if (rect == null || rect[2] <= 0 || rect[3] <= 0) return "no_rect";
        int x = rect[0] + rect[2] / 2;
        int y = rect[1] + rect[3] / 2;
        if (!MoveTo(x, y)) return "cursor_failed";
        System.Threading.Thread.Sleep(30);
        for (int i = 0; i < times; i++)
        {
            if (!Click(string.IsNullOrEmpty(button) ? "left" : button)) return "send_input_failed";
            if (i + 1 < times) System.Threading.Thread.Sleep(90);
        }
        return null;
    }

    private static string ReplyAct(string id, string body)
    {
        // body 自带 ok 字段：语义模式成功或者像素回退成功才算成功，不能一律回 true
        // 语义结果放在 mode 里：unresolved / unavailable / failed 都是正常回包，
        // 用 ok:false 会被客户端当成管道级失败抛异常，反而丢掉 hint
        int cut = body.IndexOf("\"mode\"", StringComparison.Ordinal);
        if (cut > 0) body = body.Substring(cut);
        return Reply(id, true, body);
    }

    // 动作前看到的可见顶层窗口集合，动作后用它做差集，只报新出现的窗口
    private static string SurfacesJson(HashSet<IntPtr> before, uint ownerPid)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("[");
        bool first = true;
        EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
        {
            if (before.Contains(hWnd) || !IsWindowVisible(hWnd)) return true;
            if (ownerPid != 0 && WindowPid(hWnd) != ownerPid) return true;
            string cls = WindowClass(hWnd);
            string kind = cls == "#32768" ? "menu" : cls == "#32770" ? "dialog" : "window";
            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\"hwnd\":").Append(hWnd.ToInt64().ToString(CultureInfo.InvariantCulture))
                .Append(",\"class\":").Append(Str(cls))
                .Append(",\"title\":").Append(Str(WindowTitle(hWnd)))
                .Append(",\"kind\":").Append(Str(kind))
                .Append('}');
            return true;
        }, IntPtr.Zero);
        sb.Append(']');
        return sb.ToString();
    }

    private static string UiClickBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Json.Str(line, "token");
        string button = Json.Str(line, "button");
        string gesture = Json.Str(line, "gesture") ?? "click";
        bool isNewGesture = gesture == "expand" || gesture == "collapse" || gesture == "scrollIntoView" || gesture == "restore";
        if (gesture != "dblclick" && gesture != "focus" && gesture != "select" && !isNewGesture) gesture = "click";
        bool preferPixel = string.Equals(Json.Str(line, "pixel"), "true", StringComparison.OrdinalIgnoreCase) || gesture == "dblclick";
        if (isNewGesture) preferPixel = false;
        int clickHwnd;
        int.TryParse(Json.Str(line, "hwnd") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out clickHwnd);
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null)
        {
            if (gesture == "restore" && clickHwnd > 0)
            {
                ShowWindow(new IntPtr(clickHwnd), 4); // SW_SHOWNOACTIVATE：后台恢复最小化窗口，不抢前台
                return "\"ok\":true,\"mode\":\"restore\",\"gesture\":\"restore\",\"elapsedMs\":"
                    + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
            int x, y;
            if (!int.TryParse(Json.Str(line, "x") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out x) ||
                !int.TryParse(Json.Str(line, "y") ?? "", NumberStyles.Integer, CultureInfo.InvariantCulture, out y))
            {
                return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(detail)
                    + ",\"hint\":" + Str("重新 ui_tree 取新 token，或直接给 x/y")
                    + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
            node = new SnapRef { Rect = new int[] { x, y, 1, 1 } };
            preferPixel = true;
        }

        if (node.Element != null)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                System.Windows.Rect live = cur.BoundingRectangle;
                if ((cur.IsOffscreen || InvalidRect(live.X, live.Y, live.Width, live.Height)) && !isNewGesture)
                    return "\"ok\":false,\"mode\":\"offscreen\",\"token\":" + Str(token)
                        + ",\"detail\":" + Str("元素当前不可见")
                        + ",\"hint\":" + Str("重新 ui_tree 取新 token，或先把窗口滚到该元素")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                return "\"ok\":false,\"mode\":\"stale_ref\",\"token\":" + Str(token)
                    + ",\"detail\":" + Str("元素已失效")
                    + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                    + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            }
        }

        uint clickPid = clickHwnd > 0 ? WindowPid(new IntPtr(clickHwnd)) : 0;
        HashSet<IntPtr> beforeWindows = SnapshotWindows();
        string mode = null;
        string problem = null;
        if (!preferPixel) TryAct(node, gesture, out mode, out problem);
        if (mode == null && (!isNewGesture || gesture == "expand"))
        {
            string pixelProblem = ClickPixel(node, button, gesture == "dblclick" ? 2 : 1);
            if (pixelProblem == null) mode = "pixel";
            else problem = Join(problem, pixelProblem);
        }
        else if (mode == null)
        {
            if (gesture == "scrollIntoView") problem = Join(problem, "该控件不支持 ScrollItemPattern，先滚轮滚动窗口再重试");
            else if (gesture == "restore") problem = Join(problem, "窗口句柄无效或窗口不支持恢复");
            else problem = Join(problem, "元素不支持收起语义，可点击收起箭头");
        }
        if (mode != null && node.Element != null)
        {
            try
            {
                System.Windows.Rect after = node.Element.Current.BoundingRectangle;
                node.Rect = new int[] { (int)Math.Round(after.X), (int)Math.Round(after.Y), (int)Math.Round(after.Width), (int)Math.Round(after.Height) };
            }
            catch (Exception) { }
        }

        // 菜单与模态对话框常在动作返回后才出现：再看两眼，避免 surfaces 空着让上层判成没有变化
        string surfaces = SurfacesJson(beforeWindows, clickPid);
        if (surfaces == "[]")
        {
            for (int i = 0; i < 2; i++)
            {
                System.Threading.Thread.Sleep(50);
                surfaces = SurfacesJson(beforeWindows, clickPid);
                if (surfaces != "[]") break;
            }
        }
        StringBuilder body = new StringBuilder();
        string outMode = mode ?? (problem != null && problem.StartsWith("no_", StringComparison.Ordinal) ? "unavailable" : "failed");
        body.Append("\"ok\":").Append(mode == null ? "false" : "true")
            .Append(",\"mode\":").Append(Str(outMode))
            .Append(",\"gesture\":").Append(Str(gesture))
            .Append(",\"token\":").Append(Str(token))
            .Append(",\"rect\":").Append(RectJson(node.Rect))
            .Append(",\"surfaces\":").Append(surfaces)
            .Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
        if (problem != null) body.Append(",\"detail\":").Append(Str(problem));
        Log("ui_click " + (token ?? "xy") + " gesture=" + gesture + " mode=" + (mode ?? "failed"));
        return body.ToString();
    }

    private static string UiValueBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Json.Str(line, "token");
        string value = Json.Str(line, "value") ?? "";
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        ValuePattern valuePattern;
        if (!TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
            return "\"ok\":false,\"mode\":\"unavailable\",\"detail\":" + Str("no_value_pattern")
                + ",\"hint\":" + Str("该元素不接受写值，改用 ui_click 聚焦后 pcwork_input type")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        try { valuePattern.SetValue(value); }
        catch (Exception ex)
        {
            return "\"ok\":false,\"mode\":\"failed\",\"detail\":" + Str(ex.GetType().Name)
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        }

        Log("ui_value " + token + " chars=" + value.Length.ToString(CultureInfo.InvariantCulture));
        bool verified = false;
        try { verified = string.Equals(valuePattern.Current.Value ?? "", value, StringComparison.Ordinal); }
        catch (Exception) { }
        return "\"ok\":true,\"mode\":\"value\",\"token\":" + Str(token)
            + ",\"chars\":" + value.Length.ToString(CultureInfo.InvariantCulture)
            + ",\"verified\":" + (verified ? "true" : "false")
            + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
    }

    private static string UiGetBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Json.Str(line, "token");
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        try
        {
            AutomationElement.AutomationElementInformation cur = node.Element.Current;
            System.Windows.Rect rect = cur.BoundingRectangle;
            string[] patterns = new string[0];
            try
            {
                AutomationPattern[] supported = node.Element.GetSupportedPatterns();
                patterns = new string[supported.Length];
                for (int i = 0; i < supported.Length; i++) patterns[i] = ShortPattern(supported[i]);
            }
            catch (Exception) { }
            string value = null;
            ValuePattern valuePattern;
            if (TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
            {
                try { value = valuePattern.Current.Value ?? ""; } catch (Exception) { }
            }
            UiNode state = new UiNode();
            ReadNodeState(node.Element, patterns, state);
            StringBuilder body = new StringBuilder();
            body.Append("\"ok\":true,\"mode\":\"get\",\"token\":").Append(Str(token))
                .Append(",\"name\":").Append(Str(cur.Name ?? ""))
                .Append(",\"type\":").Append(Str(ShortType(cur.ControlType)))
                .Append(",\"aid\":").Append(Str(cur.AutomationId ?? ""))
                .Append(",\"enabled\":").Append(cur.IsEnabled ? "true" : "false")
                .Append(",\"offscreen\":").Append(cur.IsOffscreen || InvalidRect(rect.X, rect.Y, rect.Width, rect.Height) ? "true" : "false")
                .Append(",\"rect\":[").Append(((int)Math.Round(rect.X)).ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(((int)Math.Round(rect.Y)).ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(((int)Math.Round(rect.Width)).ToString(CultureInfo.InvariantCulture)).Append(',')
                .Append(((int)Math.Round(rect.Height)).ToString(CultureInfo.InvariantCulture)).Append(']');
            if (value != null) body.Append(",\"value\":").Append(Str(value));
            if (state.Checked == 1) body.Append(",\"checked\":true");
            else if (state.Checked == 0) body.Append(",\"checked\":false");
            else if (state.Checked == 2) body.Append(",\"toggleState\":\"indeterminate\"");
            if (state.Selected >= 0) body.Append(",\"selected\":").Append(state.Selected == 1 ? "true" : "false");
            if (state.Expanded >= 0) body.Append(",\"expanded\":").Append(state.Expanded == 1 ? "true" : "false");
            if (state.HasRange) body.Append(",\"rangeValue\":").Append(NumberJson(state.RangeValue));
            body.Append(",\"patterns\":").Append(ListJson(new List<string>(patterns)))
                .Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
            return body.ToString();
        }
        catch (Exception)
        {
            return "\"ok\":false,\"mode\":\"stale_ref\",\"detail\":" + Str("元素已失效")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
        }
    }

    private static string UiWaitBody(string line)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string token = Json.Str(line, "token");
        string predicate = Json.Str(line, "predicate") ?? "exists";
        string expected = Json.Str(line, "value") ?? "";
        int timeoutMs = ParseClamped(Json.Str(line, "timeoutMs"), 2000, 0, 10000);
        string detail;
        SnapRef node = ResolveToken(token, out detail);
        if (node == null || node.Element == null)
            return "\"ok\":false,\"mode\":\"unresolved\",\"detail\":" + Str(node == null ? detail : "no_element")
                + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);

        bool satisfied = false;
        string actual = null;
        while (true)
        {
            try
            {
                AutomationElement.AutomationElementInformation cur = node.Element.Current;
                actual = cur.Name ?? "";
                if (predicate == "exists") satisfied = true;
                else if (predicate == "enabled") satisfied = cur.IsEnabled;
                else if (predicate == "visible") satisfied = !cur.IsOffscreen;
                else if (predicate == "offscreen") satisfied = cur.IsOffscreen;
                else if (predicate == "value" || predicate == "name")
                {
                    ValuePattern valuePattern;
                    string current = predicate == "name" ? (cur.Name ?? "") : null;
                    if (predicate == "value" && TryPattern<ValuePattern>(node.Element, ValuePattern.Pattern, out valuePattern))
                    {
                        try { current = valuePattern.Current.Value ?? ""; } catch (Exception) { }
                    }
                    if (current != null) actual = current;
                    satisfied = current != null && current.IndexOf(expected, StringComparison.OrdinalIgnoreCase) >= 0;
                }
                else
                {
                    return "\"ok\":false,\"mode\":\"wait_bad_predicate\",\"detail\":" + Str(predicate)
                        + ",\"hint\":" + Str("predicate 可用 exists/enabled/visible/offscreen/value/name")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
                }
            }
            catch (Exception)
            {
                if (predicate == "gone") { satisfied = true; actual = null; }
                else
                {
                    return "\"ok\":false,\"mode\":\"stale_ref\",\"detail\":" + Str("元素已失效")
                        + ",\"hint\":" + Str("重新 ui_tree 取新 token")
                        + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
                }
            }
            if (satisfied || clock.ElapsedMilliseconds >= timeoutMs) break;
            System.Threading.Thread.Sleep(100);
        }
        if (predicate == "gone" && !satisfied)
        {
            try { node.Element.Current.Name.ToString(); }
            catch (Exception) { satisfied = true; }
        }
        return "\"ok\":true,\"mode\":\"wait\",\"token\":" + Str(token)
            + ",\"predicate\":" + Str(predicate)
            + ",\"satisfied\":" + (satisfied ? "true" : "false")
            + (actual == null ? "" : ",\"actual\":" + Str(actual))
            + ",\"elapsedMs\":" + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
    }

    private static string ProbeEntry(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, bool withPatterns)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        string stage = "from-handle";
        try
        {
            AutomationElement element = AutomationElement.FromHandle(hwnd);
            stage = "collect";
            var nodes = new List<UiNode>();
            var stats = new UiStats();
            Collect(element, 0, maxDepth, maxNodes, budgetMs, clock, nodes, stats, withPatterns, null, -1);
            bool rich = stats.Patterns.Count > 0 || stats.AutomationIds > 0;
            if (!rich)
            {
                foreach (string key in stats.Types.Keys)
                {
                    if (!string.IsNullOrEmpty(key) && key != "Pane") { rich = true; break; }
                }
            }
            stage = "body";
            StringBuilder sb = new StringBuilder();
            sb.Append("{\"hwnd\":").Append(hwnd.ToInt64().ToString(CultureInfo.InvariantCulture))
                .Append(",\"pid\":").Append(WindowPid(hwnd).ToString(CultureInfo.InvariantCulture))
                .Append(",\"class\":").Append(Str(WindowClass(hwnd)))
                .Append(",\"title\":").Append(Str(WindowTitle(hwnd)))
                .Append(",\"nodes\":").Append(stats.Nodes.ToString(CultureInfo.InvariantCulture))
                .Append(",\"deepest\":").Append(stats.Deepest.ToString(CultureInfo.InvariantCulture))
                .Append(",\"truncated\":").Append(stats.Truncated || stats.BudgetHit ? "true" : "false")
                .Append(",\"types\":").Append(TypeJson(stats))
                .Append(",\"patterns\":").Append(ListJson(stats.Patterns))
                .Append(",\"aids\":").Append(stats.AutomationIds.ToString(CultureInfo.InvariantCulture))
                .Append(",\"named\":").Append(stats.Named.ToString(CultureInfo.InvariantCulture))
                .Append(",\"rich\":").Append(rich ? "true" : "false")
                .Append(",\"walkMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
            return sb.Append('}').ToString();
        }
        catch (Exception ex)
        {
            Log("ui_probe entry failed at " + stage + " hwnd=" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) + ": " + ex.GetType().Name + ": " + ex.Message);
            string meta;
            if (_passMeta.TryGetValue(hwnd.ToInt64(), out meta))
            {
                // UIA 建不出元素（打包应用的 ApplicationFrameWindow 会在探测途中被销毁），
                // 但 EnumWindows 那一眼看到的 pid/class/title/矩形仍然有效：降级成
                // uia=false 的条目，调用方还能按 rect 中心坐标点。
                return "{\"hwnd\":" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) + ",\"uia\":false," + meta.Substring(1, meta.Length - 2) +
                       ",\"nodes\":0,\"rich\":false,\"degraded\":" + Str(stage + ": " + ex.GetType().Name + ": " + ex.Message) + "}";
            }
            return "{\"hwnd\":" + hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) +
                   ",\"pid\":0,\"class\":\"\",\"title\":\"\",\"stage\":" + Str(stage) +
                   ",\"error\":" + Str(ex.GetType().Name + ": " + ex.Message) + "}";
        }
    }

    // 能力探测：不传 hwnd 就枚举顶层窗口；给 hwnd / pid 就只测目标
    private static string UiProbe(string id, string line)
    {
        string stage = "parse";
        try
        {
            int maxNodes = ParseClamped(Json.Str(line, "maxNodes"), 250, 1, 5000);
            int maxDepth = ParseClamped(Json.Str(line, "depth"), 10, 0, 50);
            int budgetMs = ParseClamped(Json.Str(line, "budgetMs"), 800, 50, 5000);
            int maxWindows = ParseClamped(Json.Str(line, "maxWindows"), 15, 1, 100);
            bool withPatterns = (Json.Str(line, "withPatterns") ?? "true") == "true";
            IntPtr single = HwndOf(Json.Str(line, "hwnd"));
            uint pidFilter = 0;
            string pidText = Json.Str(line, "pid");
            if (!string.IsNullOrEmpty(pidText)) uint.TryParse(pidText, NumberStyles.Integer, CultureInfo.InvariantCulture, out pidFilter);

            var targets = new List<IntPtr>();
            if (single != IntPtr.Zero)
            {
                targets.Add(single);
            }
            else
            {
                stage = "root";
                AutomationElement root;
                try { root = AutomationElement.RootElement; }
                catch (Exception ex)
                {
                    return Reply(id, false, "\"error\":\"uia_unavailable\",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
                }
                stage = "find";
                AutomationElementCollection all;
                try { all = root.FindAll(TreeScope.Children, Condition.TrueCondition); }
                catch (Exception ex)
                {
                    return Reply(id, false, "\"error\":\"find_failed\",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
                }
                stage = "enumerate";
                for (int i = 0; i < all.Count && targets.Count < maxWindows; i++)
                {
                    int handle = 0;
                    int pid = 0;
                    bool offscreen = true;
                    try
                    {
                        AutomationElement.AutomationElementInformation cur = all[i].Current;
                        handle = cur.NativeWindowHandle;
                        pid = cur.ProcessId;
                        offscreen = cur.IsOffscreen;
                    }
                    catch (Exception) { continue; }
                    if (handle == 0 || offscreen) continue;
                    if (pidFilter != 0 && (uint)pid != pidFilter) continue;
                    // 没有窗口类名 / 没有进程的是隐藏宿主窗口（输入法、托盘幽灵窗口），读了也是白读
                    if (pid == 0 || string.IsNullOrEmpty(WindowClass(new IntPtr(handle)))) continue;
                    targets.Add(new IntPtr(handle));
                }
            }

            // UIA 的 RootElement 有时根本列不出打包应用的窗口（实测：计算器是
            // ApplicationFrameWindow，标题「计算器」、可见，但不在 Children 里）。
            // 用 EnumWindows 补一遍真实窗口，按 hwnd 走 FromHandle 再探一次。
            if (single == IntPtr.Zero && (Json.Str(line, "includeHwnd") ?? "true") == "true")
            {
                uint self = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
                _passMeta.Clear();
                var seen = new HashSet<IntPtr>(targets);
                EnumWindows(delegate(IntPtr handle, IntPtr data)
                {
                    if (targets.Count >= maxWindows) return false;
                    if (!IsWindowVisible(handle) || seen.Contains(handle)) return true;
                    uint pid = WindowPid(handle);
                    if (pid == 0 || pid == self) return true;
                    if (pidFilter != 0 && pid != pidFilter) return true;
                    if (string.IsNullOrEmpty(WindowClass(handle))) return true;
                    if (string.IsNullOrEmpty(WindowTitle(handle))) return true;
                    RECT rect;
                    GetWindowRect(handle, out rect);
                    _passMeta[handle.ToInt64()] = "{\"pid\":" + WindowPid(handle).ToString(CultureInfo.InvariantCulture)
                        + ",\"class\":" + Str(WindowClass(handle))
                        + ",\"title\":" + Str(WindowTitle(handle))
                        + ",\"rect\":[" + rect.Left.ToString(CultureInfo.InvariantCulture) + "," + rect.Top.ToString(CultureInfo.InvariantCulture)
                        + "," + (rect.Right - rect.Left).ToString(CultureInfo.InvariantCulture) + "," + (rect.Bottom - rect.Top).ToString(CultureInfo.InvariantCulture) + "]}";
                    targets.Add(handle);
                    seen.Add(handle);
                    return true;
                }, IntPtr.Zero);
            }

            stage = "probe";
            var clock = System.Diagnostics.Stopwatch.StartNew();
            StringBuilder body = new StringBuilder("\"windows\":[");
            for (int i = 0; i < targets.Count; i++)
            {
                if (i > 0) body.Append(',');
                body.Append(ProbeEntry(targets[i], maxNodes, maxDepth, budgetMs, withPatterns));
            }
            body.Append("],\"count\":").Append(targets.Count.ToString(CultureInfo.InvariantCulture))
                .Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture));
            return Reply(id, true, body.ToString());
        }
        catch (Exception ex)
        {
            Log("ui_probe failed at " + stage + ": " + ex.GetType().Name + ": " + ex.Message);
            return Reply(id, false, "\"error\":\"uia_failed\",\"stage\":" + Str(stage) + ",\"detail\":" + Str(ex.GetType().Name + ": " + ex.Message));
        }
    }

    private static string UiTree(string id, string line)
    {
        IntPtr hwnd = HwndOf(Json.Str(line, "hwnd"));
        if (hwnd == IntPtr.Zero) return Reply(id, false, "\"error\":\"hwnd_required\"");
        int maxNodes = ParseClamped(Json.Str(line, "maxNodes"), 250, 1, 5000);
        int maxDepth = ParseClamped(Json.Str(line, "depth"), 25, 0, 50);
        int budgetMs = ParseClamped(Json.Str(line, "budgetMs"), 1500, 100, 5000);
        bool withPatterns = (Json.Str(line, "withPatterns") ?? "true") == "true";
        bool includeOffscreen = (Json.Str(line, "includeOffscreen") ?? "false") == "true";
        return Reply(id, true, UiTreeBody(hwnd, maxNodes, maxDepth, budgetMs, Json.Str(line, "query"), withPatterns, Json.Str(line, "root"), includeOffscreen));
    }
}
