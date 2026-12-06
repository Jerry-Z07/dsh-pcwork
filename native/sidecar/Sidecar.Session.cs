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
        // 此前验证中没有 CoInitializeSecurity 这一步；当前实现先设了 PKT_PRIVACY+IMPERSONATE。
        // PCW_NO_COINITSEC=1 跳过，=2 用默认（connect/identify）参数，用来判定它是否影响控件的传输选择。
        string secKnob = System.Environment.GetEnvironmentVariable("PCW_NO_COINITSEC") ?? "";
        if (secKnob == "1")
        {
            Diag("CoInitializeSecurity skipped");
        }
        else
        {
            int hrSec = secKnob == "2"
                ? RawCom.CoInitSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 2, 2, IntPtr.Zero, 0, IntPtr.Zero)
                : RawCom.CoInitSecurity(IntPtr.Zero, -1, IntPtr.Zero, IntPtr.Zero, 6, 3, IntPtr.Zero, 0, IntPtr.Zero);
            Diag("CoInitializeSecurity hr=0x" + hrSec.ToString("X8") + " mode=" + (secKnob == "2" ? "default" : "pktpriv"));
        }

        IntPtr atl = LoadLibraryW(Path.Combine(System.Environment.SystemDirectory, "atl100.dll"));
        if (atl == IntPtr.Zero) { Diag("atl100 not available"); return 2; }
        Diag("process session=" + Process.GetCurrentProcess().SessionId
            + " winsta=" + WindowStationName() + " desktop=" + DesktopName()
            + " user=" + Environment.UserName + " " + TokenFacts());
        // 令牌级别单独给宿主报一条：宿主据此判断这条路线值不值得等下去
        // （实测只有 Medium 能建子会话，Low/High 都会在 16 秒后拿 226/516）。
        Emit("{\"event\":\"identity\",\"il\":\"" + TokenIntegrity() + "\"}");
        Diag("AtlAxWinInit=" + AtlAxWinInit());
        if (Environment.GetEnvironmentVariable("PCW_POWER_REQUEST") == "1")
        {
            // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
            uint prev = SetThreadExecutionState(0x80000000u | 0x00000001u | 0x00000002u);
            Diag("SetThreadExecutionState prev=0x" + prev.ToString("X"));
        }

        // WS_POPUP | WS_CLIPCHILDREN | WS_VISIBLE：WS_VISIBLE 是 PrintWindow 能抓到内容的前提
        if (_windowAutoPark) ParkWindowOffscreen();
        // 实验旋钮：宿主窗口改为隐藏（可见性 False、135x37），当前实现是可见大窗。
        // PCW_HOST_HIDDEN=1 时去掉 WS_VISIBLE，用来判定可见性是否影响控件选择子会话传输。
        bool hostHidden = Environment.GetEnvironmentVariable("PCW_HOST_HIDDEN") == "1";
        // 实验旋钮：控件窗口挂在隐藏的父窗口下。style=0x46000000
        // （WS_CHILD|WS_CLIPSIBLINGS|WS_CLIPCHILDREN）、hWndParent 由调用方传入，
        // 控件被嵌进一个从不显示的父窗口里，不是顶层弹出窗。
        // PCW_CHILD_HOST=1 时先建一个不显示的父窗口，再把 AX 宿主建成它的子窗口。
        bool childHost = Environment.GetEnvironmentVariable("PCW_CHILD_HOST") == "1";
        if (childHost)
        {
            _hostParent = CreateWindowExW(0u, "STATIC", "", 0u, 0, 0, _desktopWidth, _desktopHeight,
                IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
            Diag("child host parent=0x" + _hostParent.ToString("X") + " err=" + Marshal.GetLastWin32Error());
            if (_hostParent == IntPtr.Zero) childHost = false;
        }
        uint style = childHost
            ? 0x40000000u | 0x04000000u | 0x02000000u
            : 0x80000000u | 0x02000000u | (hostHidden ? 0u : 0x10000000u);
        Diag("host window hidden=" + hostHidden + " childHost=" + childHost);
        // 宿主窗口必须留在屏幕上（完全在桌面外时 DWM 不给它建合成表面，抓帧全黑），
        // 但那条 1px 压边不该被用户看见：叠一层 WS_EX_LAYERED + alpha=0 让它隐形，
        // DWM 仍然照常合成，PrintWindow 也照常返回控件画面。
        //   NOACTIVATE 不抢焦点，TOOLWINDOW 不进 Alt+Tab，TRANSPARENT 让压边那 1px 不吃鼠标，
        //   TOPMOST 保证没有别的窗口盖住它。被遮挡的窗口 DWM 会停止更新表面。
        bool layeredHost = !childHost && Environment.GetEnvironmentVariable("PCW_NO_LAYER") != "1";
        uint exStyle = childHost ? 0u
            : 0x08000000u /*NOACTIVATE*/
              | (layeredHost ? 0x00000008u /*TOPMOST*/ | 0x00000080u /*TOOLWINDOW*/
                               | 0x00000020u /*TRANSPARENT*/ | 0x00080000u /*LAYERED*/ : 0u);
        _hwnd = CreateWindowExW(exStyle, AxWindowClass, _clsid, style,
            childHost ? 0 : _windowX, childHost ? 0 : _windowY, _desktopWidth, _desktopHeight,
            childHost ? _hostParent : IntPtr.Zero, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
        if (_hwnd == IntPtr.Zero) { Diag("CreateWindowEx failed err=" + Marshal.GetLastWin32Error()); return 3; }
        if (layeredHost)
        {
            bool layered = SetLayeredWindowAttributes(_hwnd, 0, 0, 2 /*LWA_ALPHA*/);
            Diag("SetLayeredWindowAttributes alpha=0 ok=" + layered + " err=" + Marshal.GetLastWin32Error());
        }
        PumpFor(300);
        RECT hostRect;
        GetWindowRect(_hwnd, out hostRect);
        RECT hostClient;
        GetClientRect(_hwnd, out hostClient);
        Diag("host window rect=" + (hostRect.Right - hostRect.Left) + "x" + (hostRect.Bottom - hostRect.Top) +
             " client=" + hostClient.Right + "x" + hostClient.Bottom + " dpi=" + GetDpiForWindow(_hwnd));

        // 实验旋钮：不使用 ATL 宿主（验证环境中未观察到 atl*.dll / AtlAx*），
        // 直接用 CoCreateInstance 拿控件，靠控件自建窗口。PCW_NO_ATL_HOST=1 时走这条路，
        // 判定「是否 ATL 的 in-place 激活让控件放弃了子会话传输」。
        if (Environment.GetEnvironmentVariable("PCW_NO_ATL_HOST") == "1")
        {
            Guid clsid = new Guid(_clsid.Trim('{', '}'));
            Guid iidUnknown = new Guid("00000000-0000-0000-C000-000000000046");
            int hrCi = CoCreateInstance(ref clsid, IntPtr.Zero, 1u /*CLSCTX_INPROC_SERVER*/, ref iidUnknown, out _unk);
            Diag("CoCreateInstance(no atl host) hr=0x" + hrCi.ToString("X8") + " unk=0x" + _unk.ToString("X"));
            if (_unk == IntPtr.Zero) return 4;
        }
        else
        {
            int hrGet = AtlAxGetControl(_hwnd, out _unk);
            Diag("AtlAxGetControl hr=0x" + hrGet.ToString("X8"));
            if (_unk == IntPtr.Zero) return 4;
        }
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

        // 3) 关掉凭据提示。验证记录里唯一显式设置的高级属性就是这一条
        //    （字符串表里只有 put_AllowPromptingForCredentials(false)）。
        //    不关它，非提权（Medium）令牌下控件会退回经典 TCP 回环：RDPClient 日志 226/516，
        //    子会话传输根本不会发起；同机同参数的提权运行却正常，说明差别在客户端这一层。
        //
        //    该调用之前还有一条 put_PromptForCredentials(true)，
        //    两条是配套的：允许控件走「凭据请求」这条内部路径，但不许它弹框。
        //    2026-11-18 22:15 补记：加上 put_PromptForCredentials(true) 之后，提权运行（此前一直成功）
        //    在 20:58 那次开始报 TsSslEventInitializeFailed(0x80004005)、RDPClient 无 1149 认证事件。
        //    本机 RDP-Tcp 监听器 UserAuthentication=1（强制 NLA），所以凭据路径被改动后 TLS 层直接初始化失败。
        //    PCW_NO_PROMPT=1 可以跳过这一条，用来确认它是回归点。
        //    2026-11-18 22:17 实测结论：本机 RDP-Tcp 的 UserAuthentication=1（强制 NLA）时，
        //    put_PromptForCredentials(true) 会让控件在 TLS 阶段直接失败（TsSslEventInitializeFailed
        //    0x80004005、RDPClient 只有 261 没有 1149）。关掉它，提权路径立刻恢复成功（session 4）。
        //    所以默认不设，只有 PCW_PROMPT=1 时才打开，用于继续 bisect 那组属性组合。
        if (Environment.GetEnvironmentVariable("PCW_PROMPT") == "1")
        {
            Diag("put_PromptForCredentials(true) " + TrySetPromptForCredentials(true));
        }
        else
        {
            Diag("skip put_PromptForCredentials (default)");
        }
        Diag("put_AllowPromptingForCredentials(false) " + TrySetAllowPrompting(false));

        // 4) 声明本次连接要落到子会话，并回读核对：put 返回 S_OK 不代表属性真的落地
        IMsRdpExtendedSettings ext = (IMsRdpExtendedSettings)_ocx;
        int hrPutChild = ext.put_Property("ConnectToChildSession", true);
        object childFlag;
        int hrGetChild = ext.get_Property("ConnectToChildSession", out childFlag);
        Diag("ConnectToChildSession put=0x" + hrPutChild.ToString("X8")
             + " get=0x" + hrGetChild.ToString("X8") + " value=" + VariantText(childFlag));

        // 5) CredSSP 是 Connect 的前置闸门：不开就 E_INVALIDARG
        //    诊断开关 PCW_SKIP_CREDSSP=1 跳过这一步，用来 bisect「CredSSP 与子会话传输是否互斥」。
        IntPtr pAdv;
        {
            IntPtr pClient7 = RawCom.QI(_unk, IidRdpClient7);
            if (pClient7 == IntPtr.Zero) { Diag("QI IMsRdpClient7 failed"); return 6; }
            RawCom.GetPtrFn getAdv = (RawCom.GetPtrFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pClient7, 57), typeof(RawCom.GetPtrFn));
            getAdv(pClient7, out pAdv);
            if (pAdv == IntPtr.Zero) { Diag("AdvancedSettings7 unavailable"); return 6; }
        }
        if (Environment.GetEnvironmentVariable("PCW_SKIP_CREDSSP") == "1")
        {
            Diag("skip EnableCredSspSupport (PCW_SKIP_CREDSSP=1)");
        }
        else
        {
            RawCom.PutBoolFn putCredSsp = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(RawCom.Slot(pAdv, 173), typeof(RawCom.PutBoolFn));
            string credSspRaw = Environment.GetEnvironmentVariable("PCW_CREDSSP");
            short credSspVal = credSspRaw == "0" ? (short)0 : (short)-1;
            Diag("put EnableCredSspSupport(" + credSspVal + ") hr=0x" + putCredSsp(pAdv, credSspVal).ToString("X8"));
        }

        // 5b) Connect 之前对 AdvancedSettings7 的完整写入序列（本机验证）。
        //     槽位号 = 类型库成员索引（用 .tmp/verify/tlbmap.exe 逐个核对过）：
        //     173 EnableCredSspSupport(-1)、104 SmartSizing(-1)、113 DisplayConnectionBar(0)、
        //     127 RedirectSmartCards(-1)、149 RedirectClipboard(0)、11 allowBackgroundInput(-1)。
        //     这几项此前一项都没设，用 PCW_EXTRA_PROPS=1 逐个补齐以判定它们是否影响子会话传输。
        if (Environment.GetEnvironmentVariable("PCW_EXTRA_PROPS") == "1")
        {
            PutAdvBool(pAdv, 104, -1, "SmartSizing");
            PutAdvBool(pAdv, 113, 0, "DisplayConnectionBar");
            PutAdvBool(pAdv, 127, -1, "RedirectSmartCards");
            PutAdvBool(pAdv, 149, 0, "RedirectClipboard");
            PutAdvBool(pAdv, 11, -1, "allowBackgroundInput");
        }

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
        // 诊断：在本进程里直接建子会话传输，判断 termsrv 是否拒绝我们的调用。
        // 只有 PCW_PROBE_CT=1 时才跑，用来区分「控件没调」与「调了被拒」。
        if (Environment.GetEnvironmentVariable("PCW_PROBE_CT") == "1")
        {
            IntPtr ctHandle; uint ctSession;
            bool ctOk = WinStationCreateChildSessionTransport(out ctHandle, out ctSession);
            Diag("probe createTransport ok=" + ctOk + " err=" + Marshal.GetLastWin32Error()
                 + " handle=0x" + ctHandle.ToString("X") + " sessionId=" + ctSession);
        }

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
                // 只有「这次新建出来的会话」才算就绪。若拿到的正是建连前就存在的那个 id，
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
    /// 设 PromptForCredentials=true。
    /// 验证记录里，这一条排在 put_AllowPromptingForCredentials(false) 之前，
    /// 两条配套：允许控件走内部的凭据请求路径，
    /// 但不许它弹对话框。属性声明在 IMsRdpClientNonScriptable3
    /// （IID B3378D90-0728-45C7-8ED7-B6159FB92219，类型库 idx=2 put / idx=3 get），
    /// 该接口不继承 IDispatch，只能走原生 vtable：
    /// 槽位 = 3(IUnknown) + 10(IMsTscNonScriptable) + 2(NonScriptable) + 2(NonScriptable2) + idx
    /// → put=19、get=20（与 NonScriptable5 的 63/64 同一套累加，见 TrySetAllowPrompting 注释）。
    /// </summary>
    private static string TrySetPromptForCredentials(bool prompt)
    {
        Guid iid = new Guid("B3378D90-0728-45C7-8ED7-B6159FB92219");
        IntPtr ns3;
        int hr = Marshal.QueryInterface(_pAx, ref iid, out ns3);
        if (hr != 0) return "failed: qi 0x" + hr.ToString("X8");
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns3, 19), typeof(RawCom.PutBoolFn));
            hr = put(ns3, prompt ? (short)-1 : (short)0);
            if (hr != 0) return "failed: put 0x" + hr.ToString("X8");
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(ns3, 20), typeof(RawCom.GetBoolFn));
            short back;
            hr = get(ns3, out back);
            if (hr != 0) return "failed: get 0x" + hr.ToString("X8");
            return "ok value=" + (back != 0 ? "true" : "false");
        }
        finally { Marshal.Release(ns3); }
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

    /// <summary>
    /// 在 IMsRdpClientAdvancedSettings7 上按槽位写一个 VARIANT_BOOL 属性并回读。
    /// 槽位号即类型库成员索引（.tmp/verify/tlbmap.exe 核对过：104 SmartSizing、
    /// 113 DisplayConnectionBar、127 RedirectSmartCards、149 RedirectClipboard、
    /// 11 allowBackgroundInput、173 EnableCredSspSupport）。
    /// </summary>
    private static void PutAdvBool(IntPtr pAdv, int slot, short value, string name)
    {
        try
        {
            RawCom.PutBoolFn put = (RawCom.PutBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(pAdv, slot), typeof(RawCom.PutBoolFn));
            int hr = put(pAdv, value);
            RawCom.GetBoolFn get = (RawCom.GetBoolFn)Marshal.GetDelegateForFunctionPointer(
                RawCom.Slot(pAdv, slot + 1), typeof(RawCom.GetBoolFn));
            short back;
            int hrGet = get(pAdv, out back);
            Diag("put " + name + "(" + value + ") hr=0x" + hr.ToString("X8")
                 + " get hr=0x" + hrGet.ToString("X8") + " value=" + (back != 0));
        }
        catch (Exception ex) { Diag("put " + name + " threw: " + Describe(ex)); }
    }

}
