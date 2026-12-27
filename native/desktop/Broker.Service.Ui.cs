// UI 观测与自动化动作：窗口树、焦点、等待、UIA 动作。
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
    private string Tree(string id, string line)
    {
        long hwnd = Json.Long(line, "hwnd", 0);
        if (hwnd == 0) return new Out(id, false).S("reason", "blocked").S("detail", "tree 需要 hwnd").End();
        string pending = PendingElevation(id, new IntPtr(hwnd));
        if (pending != null) return pending;
        int depth = Json.Int(line, "depth", 3);
        int maxNodes = Json.Int(line, "maxNodes", 200);
        string query = Json.Str(line, "query");
        AutomationLane lane = new AutomationLane(IntPtr.Zero);
        return lane.Tree(id, new IntPtr(hwnd), depth, maxNodes, query);
    }

    /// <summary>把窗口摆到用户能看见的位置。前台锁在用户正打字时不允许抢焦点，那就只抬 Z 序并让任务栏闪。</summary>
    private string Focus(string id, string line)
    {
        IntPtr hwnd = new IntPtr(Json.Long(line, "hwnd", 0));
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "focus 需要 hwnd").End();
        if (!Native.IsWindow(hwnd)) return new Out(id, false).S("reason", "stale").S("detail", "窗口已经不在了").End();
        if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9); // SW_RESTORE
        bool raised = Native.SetWindowPos(hwnd, Native.HWND_TOP, 0, 0, 0, 0,
            Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE);
        bool ok = Native.SetForegroundWindow(hwnd);
        if (!ok)
        {
            // 前台锁：把本线程挂到当前前台线程的输入队列上再试一次
            IntPtr foreground = Native.GetForegroundWindow();
            uint pid;
            uint target = Native.GetWindowThreadProcessId(foreground, out pid);
            uint self = Native.GetCurrentThreadId();
            if (target != 0 && target != self)
            {
                Native.AttachThreadInput(self, target, true);
                ok = Native.SetForegroundWindow(hwnd);
                Native.AttachThreadInput(self, target, false);
            }
        }
        bool current = Native.GetForegroundWindow() == hwnd;
        bool flashed = false;
        if (!current)
        {
            Native.FLASHWINFO flash = new Native.FLASHWINFO();
            flash.Size = Marshal.SizeOf(typeof(Native.FLASHWINFO));
            flash.Hwnd = hwnd;
            flash.Flags = Native.FLASHW_TRAY | Native.FLASHW_TIMERNOFG;
            flash.Count = 3;
            flash.Timeout = 0;
            flashed = Native.FlashWindowEx(ref flash);
        }
        return new Out(id, true).B("foreground", current).B("set_ok", ok).B("raised", raised).B("flashed", flashed).End();
    }

    /// <summary>摆出等待态：牌子转橙，用户可以在屏幕上点「继续」或「收工」。</summary>
    private string BeginWait(string id, string line)
    {
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        string reason = Json.Str(line, "reason") ?? "";
        if (hwnd != IntPtr.Zero && !Native.IsWindow(hwnd))
            return new Out(id, false).S("reason", "stale").S("detail", "窗口已经不在了").End();
        if (_options.Hud) Hud.WaitForUser(hwnd, reason);
        if (_options.Hud) PointerOverlay.Release();
        return new Out(id, true).N("hwnd", hwndValue).S("reason", reason)
            .B("waiting", _options.Hud && Hud.Waiting()).End();
    }

    /// <summary>问一次用户有没有点按钮。点击后同时把状态牌切换为结果。</summary>
    private string PollWait(string id)
    {
        string click = _options.Hud ? Hud.TakeClick() : null;
        if (click != null && _options.Hud) Hud.WaitDone(click);
        return new Out(id, true).S("click", click).B("waiting", _options.Hud && Hud.Waiting()).End();
    }

    private string Act(string id, string line)
    {
        string wanted = Json.Str(line, "lane");
        if (wanted == null) wanted = "auto";
        long hwndValue = Json.Long(line, "hwnd", 0);
        IntPtr hwnd = new IntPtr(hwndValue);
        if (hwnd == IntPtr.Zero) return new Out(id, false).S("reason", "blocked").S("detail", "act 需要 hwnd").End();
        string pending = PendingElevation(id, hwnd);
        if (pending != null) return pending;

        long now = Native.NowMs();
        if (_user.LastUserMs > _lease.StartedMs && _lease.StartedMs > 0)
        {
            _lease.Release();
            // 这次回包已经说明了抢占，下一轮不用再提醒一遍
            ClearUserActivity();
            // 抢占就直接把「继续 / 收工」摆出来：模型调 wait 也只是接着轮询，用户可以先点。
            if (_options.Hud) Hud.WaitForUser(hwnd);
            if (_options.Hud) PointerOverlay.Release();
            return new Out(id, false).S("reason", "preempted").S("detail", "用户正在操作，桌面已交还")
                .N("hwnd", hwndValue).End();
        }
        string rejected = _lease.Check(hwnd, now);
        if (rejected != null)
        {
            if (_options.Hud) Hud.Leave(false, _lease.LastReason);
            if (_options.Hud) PointerOverlay.Release();
            return new Out(id, false).S("reason", rejected).S("detail", _lease.LastReason)
                .N("hwnd", hwndValue).End();
        }

        string action = Json.Str(line, "action");
        if (action == null) return new Out(id, false).S("reason", "blocked").S("detail", "act 需要 action").End();
        bool foreground = Native.GetForegroundWindow() == hwnd;
        bool allowForeground = Json.Bool(line, "allowForeground", false);
        _lease.Consume();
        if (_options.Hud) Hud.Progress(_lease.UsedActions, _lease.TotalActions);
        int markerX = Json.Int(line, "x", int.MinValue);
        int markerY = Json.Int(line, "y", int.MinValue);
        if (_options.Hud && markerX != int.MinValue && markerY != int.MinValue)
            PointerOverlay.BeginAction(markerX, markerY);
        try
        {
            List<string> errors = new List<string>();
            string[] order = wanted == "auto" ? new string[] { "automation", "pen", "foreground" } : new string[] { wanted };
            for (int i = 0; i < order.Length; i++)
            {
                string lane = order[i];
                string laneError;
                bool ok;
                if (lane == "automation") ok = ActAutomation(id, line, hwnd, action, out laneError);
                else if (lane == "pen") ok = ActPen(line, hwnd, action, foreground, allowForeground, out laneError);
                else if (lane == "message") ok = ActMessage(line, hwnd, action, foreground, out laneError);
                else if (lane == "foreground") ok = ActForeground(line, hwnd, action, out laneError);
                else { laneError = "不认识的档 " + lane; ok = false; }
                if (ok)
                {
                    return new Out(id, true)
                        .S("lane", lane)
                        .B("degraded", lane != "automation")
                        .S("detail", lane == "automation" ? null : "走 " + lane + " 档")
                        .End();
                }
                errors.Add(lane + ": " + laneError);
            }
            string reason = "blocked";
            if (wanted == "pen" && !foreground && !allowForeground) reason = "blocked";
            return new Out(id, false).S("reason", reason).S("detail", string.Join(" | ", errors.ToArray())).End();
        }
        finally
        {
            if (_options.Hud) PointerOverlay.EndAction();
        }
    }

    private bool ActAutomation(string id, string line, IntPtr hwnd, string action, out string error)
    {
        AutomationLane lane = new AutomationLane(hwnd);
        if (action == "expand" || action == "collapse")
        {
            return lane.SetExpanded(id, line, action == "expand", out error);
        }
        if (action == "scrollIntoView")
        {
            return lane.ScrollIntoView(id, line, out error);
        }
        if (action == "restore")
        {
            if (!Native.IsWindow(hwnd)) { error = "窗口不存在"; return false; }
            Native.ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE：恢复最小化窗口但不抢前台
            Native.SetWindowPos(hwnd, Native.HWND_TOP, 0, 0, 0, 0,
                Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE);
            error = null;
            return true;
        }
        if (action == "click" || action == "invoke" || action == "toggle" || action == "select" || action == "expand")
        {
            return lane.Trigger(id, line, out error);
        }
        if (action == "setValue" || action == "type")
        {
            return lane.SetValue(id, line, out error);
        }
        error = "A 档不支持 " + action;
        return false;
    }
}
