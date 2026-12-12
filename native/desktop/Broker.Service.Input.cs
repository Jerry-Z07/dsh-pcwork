// 输入投递：B/C/D 三档合成输入。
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
    private bool ActPen(string line, IntPtr hwnd, string action, bool foreground, bool allowForeground, out string error)
    {
        error = null;
        if (!foreground && !allowForeground)
        {
            error = "合成指针会把目标窗口提到前台";
            return false;
        }
        if (action != "click" && action != "point")
        {
            error = "B 档只做点击";
            return false;
        }
        int x = Json.Int(line, "x", int.MinValue);
        int y = Json.Int(line, "y", int.MinValue);
        if (x == int.MinValue || y == int.MinValue)
        {
            error = "缺少 x / y";
            return false;
        }
        Native.POINT point = new Native.POINT();
        point.X = x;
        point.Y = y;
        if (!Native.PointOnWindow(hwnd, point))
        {
            error = "point_not_on_target";
            return false;
        }
        if (!_pen.Open())
        {
            error = "合成指针设备建不起来 err=" + _pen.LastError;
            return false;
        }
        _user.Suppress(300);
        string tapError;
        if (!_pen.Tap(x, y, Json.Int(line, "holdMs", 40), out tapError))
        {
            error = tapError;
            return false;
        }
        return true;
    }

    private bool ActMessage(string line, IntPtr hwnd, string action, bool foreground, out string error)
    {
        error = null;
        if (!foreground)
        {
            error = "消息档只对当前窗口有效";
            return false;
        }
        if (action == "type" || action == "setValue" || action == "text")
        {
            string text = Json.Str(line, "text");
            if (text == null || text.Length == 0) { error = "缺少 text"; return false; }
            for (int i = 0; i < text.Length; i++)
            {
                Native.PostMessage(hwnd, Native.WM_CHAR, new IntPtr(text[i]), IntPtr.Zero);
            }
            Native.Sleep(20);
            return true;
        }
        if (action == "key")
        {
            int vk = Json.Int(line, "vk", 0);
            if (vk == 0) { error = "缺少 vk"; return false; }
            Native.PostMessage(hwnd, Native.WM_KEYDOWN, new IntPtr(vk), IntPtr.Zero);
            Native.PostMessage(hwnd, Native.WM_KEYUP, new IntPtr(vk), IntPtr.Zero);
            return true;
        }
        if (action == "wheel" || action == "scroll")
        {
            int delta = Json.Int(line, "delta", 120);
            int x = Json.Int(line, "x", 0);
            int y = Json.Int(line, "y", 0);
            Native.POINT point = new Native.POINT();
            point.X = x;
            point.Y = y;
            Native.ScreenToClient(hwnd, ref point);
            long wparam = ((long)((delta & 0xFFFF) << 16) | (uint)(0 & 0xFFFF));
            Native.PostMessage(hwnd, Native.WM_MOUSEWHEEL, new IntPtr(wparam), new IntPtr((point.Y << 16) | (point.X & 0xFFFF)));
            return true;
        }
        error = "C 档不支持 " + action;
        return false;
    }

    private bool ActForeground(string line, IntPtr hwnd, string action, out string error)
    {
        error = null;
        int x = Json.Int(line, "x", int.MinValue);
        int y = Json.Int(line, "y", int.MinValue);
        if (action == "click" || action == "point")
        {
            if (x == int.MinValue || y == int.MinValue) { error = "缺少 x / y"; return false; }
            Native.POINT point = new Native.POINT();
            point.X = x;
            point.Y = y;
            if (!Native.PointOnWindow(hwnd, point)) { error = "point_not_on_target"; return false; }
            _user.Suppress(300);
            if (_options.Hud) PointerOverlay.FollowCursor(true);
            Native.SetCursorPos(x, y);
            Native.Sleep(20);
            Native.MouseEvent(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0);
            Native.Sleep(Json.Int(line, "holdMs", 40));
            Native.MouseEvent(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0);
            return true;
        }
        if (action == "wheel" || action == "scroll")
        {
            int delta = Json.Int(line, "delta", 120);
            _user.Suppress(300);
            Native.MouseEvent(Native.MOUSEEVENTF_WHEEL, 0, 0, delta);
            return true;
        }
        if (action == "type" || action == "text")
        {
            string text = Json.Str(line, "text");
            if (text == null || text.Length == 0) { error = "缺少 text"; return false; }
            Native.SendUnicodeText(text);
            return true;
        }
        if (action == "key")
        {
            int vk = Json.Int(line, "vk", 0);
            if (vk == 0) { error = "缺少 vk"; return false; }
            Native.SendKey(vk, false);
            Native.Sleep(10);
            Native.SendKey(vk, true);
            return true;
        }
        error = "D 档不支持 " + action;
        return false;
    }
}
