// 会话建立：RDP 控件创建、凭据推进与连接参数。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static partial class PcworkSidecar
{
    // ---------------- 会话建立 ----------------
    private static int EstablishSession()
    {
        int hrSec = RawCom.CoInitSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 6, 3, IntPtr.Zero, 0, IntPtr.Zero);
        Diag("CoInitializeSecurity hr=0x" + hrSec.ToString("X8"));

        IntPtr atl = LoadLibraryW(Path.Combine(System.Environment.SystemDirectory, "atl100.dll"));
        if (atl == IntPtr.Zero) { Diag("atl100 not available"); return 2; }
        Diag("process session=" + Process.GetCurrentProcess().SessionId
            + " winsta=" + WindowStationName() + " desktop=" + DesktopName()
            + " user=" + Environment.UserName + " " + TokenFacts());
        // 令牌级别单独给宿主报一条：宿主据此判断这条路线值不值得等下去
        // （实测只有 Medium 能建子会话，Low/High 都会在 16 秒后拿 226/516）。
        Emit("{\"event\":\"identity\",\"il\":\"" + TokenIntegrity() + "\"}");
        Diag("AtlAxWinInit=" + AtlAxWinInit());

        // WS_POPUP | WS_CLIPCHILDREN | WS_VISIBLE：WS_VISIBLE 是 PrintWindow 能抓到内容的前提
        if (_windowAutoPark) ParkWindowOffscreen();
        // 宿主窗口必须留在屏幕上（完全在桌面外时 DWM 不给它建合成表面，抓帧全黑），
        // 但那条 1px 压边不该被用户看见：叠一层 WS_EX_LAYERED + alpha=0 让它隐形，
        // DWM 仍然照常合成，PrintWindow 也照常返回控件画面。
        //   NOACTIVATE 不抢焦点，TOOLWINDOW 不进 Alt+Tab，TRANSPARENT 让压边那 1px 不吃鼠标，
        //   TOPMOST 保证没有别的窗口盖住它。被遮挡的窗口 DWM 会停止更新表面。
        const uint hostStyle = 0x80000000u | 0x02000000u | 0x10000000u;
        const uint hostExStyle = 0x08000000u | 0x00000008u | 0x00000080u | 0x00000020u | 0x00080000u;
        _hwnd = CreateWindowExW(hostExStyle, AxWindowClass, _clsid, hostStyle,
            _windowX, _windowY, _desktopWidth, _desktopHeight, IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
        if (_hwnd == IntPtr.Zero) { Diag("CreateWindowEx failed err=" + Marshal.GetLastWin32Error()); return 3; }
        bool layered = SetLayeredWindowAttributes(_hwnd, 0, 0, 2 /*LWA_ALPHA*/);
        Diag("SetLayeredWindowAttributes alpha=0 ok=" + layered + " err=" + Marshal.GetLastWin32Error());
        PumpFor(300);
        RECT hostRect;
        GetWindowRect(_hwnd, out hostRect);
        RECT hostClient;
        GetClientRect(_hwnd, out hostClient);
        Diag("host window rect=" + (hostRect.Right - hostRect.Left) + "x" + (hostRect.Bottom - hostRect.Top) +
             " client=" + hostClient.Right + "x" + hostClient.Bottom + " dpi=" + GetDpiForWindow(_hwnd));

        int hrGet = AtlAxGetControl(_hwnd, out _unk);
        Diag("AtlAxGetControl hr=0x" + hrGet.ToString("X8"));
        if (_unk == IntPtr.Zero) return 4;
        _ocx = Marshal.GetObjectForIUnknown(_unk);
        _pAx = RawCom.QI(_unk, IidIMsTscAx);
        if (_pAx == IntPtr.Zero) { Diag("QI IMsTscAx failed"); return 5; }
        // 控件的事件接口必须早挂：建连接前就 attach RdpEvents，
        // 之后靠回调推进连接（[RDP Events] Connecting/Connected/LogonError/LoginComplete）。
        Diag("attach RdpEvents " + AdviseEvents());

        // 1) 子会话开关必须比 put 更早置位：在未启用的机器上 put ConnectToChildSession
        //    会被控件静默忽略（put 仍返回 S_OK），随后 Connect 退化成「TCP 连 localhost」，
        //    而现代 Windows 会拦掉回环连接（16 秒后 E_ABORT + 断线码 516，且不留 socket）。
        if (_enableChildSessions)
        {
            bool enabled = WTSEnableChildSessions(true);
            Diag("WTSEnableChildSessions ok=" + enabled + " err=" + Marshal.GetLastWin32Error());
        }
        bool isEnabled; WTSIsChildSessionsEnabled(out isEnabled);
        Diag("child sessions enabled=" + isEnabled);
        if (!isEnabled)
        {
            Diag("child sessions disabled");
            return 7;
        }

        // 2) 目标主机先落地。属性写入顺序：
        //    Server → AllowPromptingForCredentials → ConnectToChildSession → advanced_settings
        PutBstr(_pAx, 7, _server);

        // 3) 关掉凭据提示：非提权（Medium）令牌下不关，控件会退回经典 TCP 回环而建不出子会话；
        //    强制 NLA 的机器上打开 PromptForCredentials 还会让 TLS 阶段直接失败，所以不开。
        Diag("put_AllowPromptingForCredentials(false) " + TrySetAllowPrompting(false));
        // 4) 声明本次连接要落到子会话，并回读核对：put 返回 S_OK 不代表属性真的落地
        IMsRdpExtendedSettings ext = (IMsRdpExtendedSettings)_ocx;
        int hrPutChild = ext.put_Property("ConnectToChildSession", true);
        object childFlag;
        int hrGetChild = ext.get_Property("ConnectToChildSession", out childFlag);
        Diag("ConnectToChildSession put=0x" + hrPutChild.ToString("X8")
             + " get=0x" + hrGetChild.ToString("X8") + " value=" + VariantText(childFlag));

        // 5) CredSSP 是 Connect 的前置闸门：不开就 E_INVALIDARG
        IntPtr pAdv;
        {
            IntPtr pClient7 = RawCom.QI(_unk, IidRdpClient7);
            if (pClient7 == IntPtr.Zero) { Diag("QI IMsRdpClient7 failed"); return 6; }
            RawCom.GetPtrFn getAdv = (RawCom.GetPtrFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pClient7, 57), typeof(RawCom.GetPtrFn));
            getAdv(pClient7, out pAdv);
            if (pAdv == IntPtr.Zero) { Diag("AdvancedSettings7 unavailable"); return 6; }
        }
        RawCom.PutBoolFn putCredSsp = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pAdv, 173), typeof(RawCom.PutBoolFn));
        Diag("put EnableCredSspSupport(-1) hr=0x" + putCredSsp(pAdv, (short)-1).ToString("X8"));

        // 6) 其余目标参数与凭据
        if (!string.IsNullOrEmpty(_user)) PutBstr(_pAx, 11, _user);
        if (!string.IsNullOrEmpty(_domain)) PutBstr(_pAx, 9, _domain);
        PutInt(_pAx, 18, _desktopWidth);
        PutInt(_pAx, 20, _desktopHeight);
        if (!string.IsNullOrEmpty(_password))
        {
            try
            {
                IMsTscNonScriptable ns = (IMsTscNonScriptable)_ocx;
                ns.put_ClearTextPassword(_password);
                Diag("ClearTextPassword accepted");
            }
            catch (Exception ex)
            {
                // 密码写不进控件时不能继续：RDP 会拿空密码登录，最终只报 2055，
                // 把「凭据没送达」误诊成「密码对不上账户」。
                Diag("ClearTextPassword failed: " + Describe(ex));
                EmitError("credential_unavailable", "登录密码没能写入 RDP 控件：重新设置登录密码");
                return 11;
            }
        }

        uint preexisting = 0;
        if (WTSGetChildSessionId(out preexisting)) _preexistingSessionId = preexisting;
        Diag("preexisting child session id=" + _preexistingSessionId);

        if (_resetSession)
        {
            uint stale;
            if (WTSGetChildSessionId(out stale) && stale != 0)
            {
                Diag("reset stale child session id=" + stale);
                WTSLogoffSession(IntPtr.Zero, stale, true);
                long resetDeadline = Environment.TickCount + 15000;
                uint remaining = stale;
                while (Environment.TickCount < resetDeadline)
                {
                    if (!WTSGetChildSessionId(out remaining) || remaining == 0)
                    {
                        Diag("stale child session gone");
                        break;
                    }
                    Thread.Sleep(200);
                }
            }
        }

        RawCom.NoArgFn connect = (RawCom.NoArgFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(_pAx, 33), typeof(RawCom.NoArgFn));

        int hrConnect = connect(_pAx);
        Diag("Connect hr=0x" + hrConnect.ToString("X8"));
        if (hrConnect != 0)
        {
            Diag("connect rejected by control");
            return 8;
        }

        // IMsRdpClient9 提供 UpdateSessionDisplaySettings：连接建立后即可动态改远端桌面分辨率
        _pClient9 = RawCom.QI(_unk, IidRdpClient9);
        Diag("QI IMsRdpClient9 " + (_pClient9 != IntPtr.Zero ? "ok" : "unavailable"));
        _displayWidth = _desktopWidth;
        _displayHeight = _desktopHeight;

        long startTick = Environment.TickCount;
        long deadline = startTick + _sessionWaitMs;
        long nextPulse = startTick;
        while (Environment.TickCount < deadline)
        {
            PumpFor(120);
            uint sid;
            if (WTSGetChildSessionId(out sid) && sid != 0)
            {
                // 只有「这次新建出来的会话」才算就绪。若获取到的正是建连前就存在的那个 id，
                // 它可能是上一次运行残留、或正在注销途中的会话。宿主会收到 ready 却驱动不了它。
                // 这种复用场景必须等控件自己连上（OnConnected 已 latch），否则继续等。
                if (sid != _preexistingSessionId || _preexistingSessionId == 0 || SawConnected())
                {
                    _sessionId = sid;
                    Diag("child session ready id=" + sid);
                    Emit("{\"event\":\"session\",\"id\":" + sid + "}");
                    return 0;
                }
            }
            // 每 8 秒一条状态脉冲：超时时日志里就有完整的 RDP 状态轨迹和会话表，
            // 不用再为了「为什么没建出来」单独造一次复现。
            if (_diagRequested)
            {
                _diagRequested = false;
                Diag("on-demand " + RdpState() + " " + WtsDump());
                Diag(FailureDiagnosis());
            }
            long now = Environment.TickCount;
            if (now >= nextPulse)
            {
                nextPulse = now + 8000;
                SawConnected();
                Diag("waiting " + (now - startTick) + "ms " + RdpState() + " " + WtsDump());
            }
            if (_closing) return 9;
        }
        Diag("child session did not appear within " + _sessionWaitMs + "ms");
        Diag("final " + RdpState() + " " + WtsDump());
        Diag(FailureDiagnosis());
        return 9;
    }

    // 2055 是 SSL_ERR_LOGON_FAILURE：凭据里的密码对不上 --user 指向的本机账户。
    // 它与传输层无关，处置是重跑 store-credential.ps1，不是查子会话开关。
    private static string FailureDiagnosis()
    {
        if (RdpEventSink.LastDisconnectReason == 2055)
        {
            return "诊断: RDP 登录被拒（reason=2055），--user 与凭据里的密码对不上本机账户；"
                 + "改了 Windows 密码后要重跑 native/credential/store-credential.ps1";
        }
        return SawConnected()
            ? "诊断: 控件进入过已连接状态但会话没有落地，RDP 层在协商或登录阶段断开"
            : "诊断: 控件从未进入已连接状态，回环 RDP 传输没建立起来（本机子会话未真正启用，或 RDP 监听不接受子会话连接）";
    }

    private static void PutBstr(IntPtr pUnk, int slot, string value)
    {
        RawCom.PutBstrFn fn = (RawCom.PutBstrFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pUnk, slot), typeof(RawCom.PutBstrFn));
        Diag("slot" + slot + " put hr=0x" + fn(pUnk, value).ToString("X8"));
    }

    /// <summary>
    /// 把 COM 回读出来的 VARIANT 转成一行可读文本：put 是否生效只能靠 get 回读确认，
    /// 日志里必须能一眼看出「回读为 False」和「回读失败（E_INVALIDARG）」的区别。
    /// </summary>
    private static string VariantText(object value)
    {
        if (value == null) return "<null>";
        if (value == Missing.Value || value == DBNull.Value) return "<empty>";
        try { return value.GetType().Name + ":" + Convert.ToString(value, CultureInfo.InvariantCulture); }
        catch { return value.GetType().Name; }
    }

    private static void PutInt(IntPtr pUnk, int slot, int value)
    {
        RawCom.PutIntFn fn = (RawCom.PutIntFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pUnk, slot), typeof(RawCom.PutIntFn));
        Diag("slot" + slot + " put(" + value + ") hr=0x" + fn(pUnk, value).ToString("X8"));
    }

    /// <summary>
    /// 设 AllowPromptingForCredentials=false。
    /// 这个属性声明在 IMsRdpClientNonScriptable5（IID 4F6996D5-D7B1-412C-B0FF-063718566907）上，
    /// 而这一族 NonScriptable 接口不继承 IDispatch，所以它既不在控件 IDispatch 的名字表里，
    /// 也不在 AdvancedSettings1..9 的名字表里。只能走原生 vtable。
    /// 槽位由 mstscax 类型库算出（.tmp/verify/slotcalc.cs）：3(IUnknown) + 50(基接口
    /// IMsTscNonScriptable/IMsRdpClientNonScriptable…4 的方法数之和) + 本接口序号，
    /// put=10 → 63、get=11 → 64；.tmp/verify/apsmoke.exe 实测 put/get 都返回 S_OK 且读回生效（默认 TRUE）。
    /// 为什么必须关：不关它，控件在子会话连接里可能尝试弹凭据对话框，而宿主窗口停在屏外，
    /// 握手就卡在那里，子会话在 csrss 初始化阶段被 LSM 丢弃（事件 36 / 0x800708CA）。
    /// 验证记录里也正好只有 put_AllowPromptingForCredentials(false) 这一条。
    /// </summary>
    private static string TrySetAllowPrompting(bool allow)
    {
        Guid iid = new Guid("4F6996D5-D7B1-412C-B0FF-063718566907");
        IntPtr ns5;
        int hr = Marshal.QueryInterface(_pAx, ref iid, out ns5);
        if (hr != 0) return "failed: qi 0x" + hr.ToString("X8");
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns5, 63), typeof(RawCom.PutBoolFn));
            hr = put(ns5, allow ? (short)-1 : (short)0);
            if (hr != 0) return "failed: put 0x" + hr.ToString("X8");
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns5, 64), typeof(RawCom.GetBoolFn));
            short back;
            hr = get(ns5, out back);
            if (hr != 0) return "failed: get 0x" + hr.ToString("X8");
            return "ok value=" + (back != 0 ? "true" : "false");
        }
        finally { Marshal.Release(ns5); }
    }
}
