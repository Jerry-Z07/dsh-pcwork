// PCWork 客户端公共层：界面文案标记、样式、宿主路由、HTTP 调用与画布辅助。
// 其余 client.*.js 从这里取公共件；本文件不依赖任何 chunk。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.shared.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");

    const h = react.createElement;

    /**
     * 标记面板上给用户看的中文，原样返回；文案闸门按它取面板文案。
     * 日志、槽位描述这类给开发看的字不要包。
     * @param {string} text 界面文案
     * @returns {string}
     */
    const ui = (text) => text;

    /** 状态轮询间隔：面板开着时每 2 秒问一次宿主 */
    const POLL_MS = 2000;

    /** WebRTC 在这么久内还没有收到轨道就回退 WebCodecs，避免画布一直黑着 */
    const WEBRTC_CONNECT_TIMEOUT_MS = 8000;

    /** 第一次协商失败后隔这么久再连一次：hub 常常还在等关键帧，第二次就能成 */
    const WEBRTC_RETRY_DELAY_MS = 1500;

    const WEBRTC_RETRIES = 1;

    /** WebRTC 媒体通道不再出帧这么久就回退：连接活着但停帧时画布会一直停在最后一帧 */
    const WEBRTC_STALL_MS = 5000;

    /** 三条回退键说的都是「连接没成」，共用一句，免得同一句写三遍 */
    const RTC_NOTE_DISCONNECTED = ui("WebRTC 连不上，已用 WebCodecs");

    /** 回退提示按失败的那一环写：信令、关键帧和连接本身要分开，否则只剩一句连不上 */
    const RTC_FALLBACK_NOTES = {
      "no-keyframe": ui("WebRTC 等不到关键帧，已用 WebCodecs"),
      "signaling": ui("WebRTC 信令没连上，已用 WebCodecs"),
      "busy": ui("WebRTC 观看端已满，已用 WebCodecs"),
      "ice": RTC_NOTE_DISCONNECTED,
      "timeout": RTC_NOTE_DISCONNECTED,
      "refused": RTC_NOTE_DISCONNECTED,
      "stall": ui("WebRTC 画面停住，已用 WebCodecs")
    };

    /** 浏览器没有画中画通道：浮窗按钮与两个弹出入口共用 */
    const NOTE_PIP_UNSUPPORTED = ui("这个浏览器不支持画中画");

    /** 解码器拒绝当前编码，后面接编码名，句末由调用点补 */
    const NOTE_CODEC_REJECTED = ui("当前浏览器无法解码 ");

    /**
     * 编码串换成设置页里的名字：avc1 是 H.264，hvc1 是 H.265，av01 是 AV1。
     * 用户按这三个名字挑编码，界面里就不该只丢一串 avc1 码。
     * @param {string} codec 流上报的编码串
     * @returns {string} 编码名，认不出时原样返回
     */
    function codecLabel(codec) {
      const text = String(codec ?? "");
      if (text.startsWith("avc1")) return "H.264";
      if (text.startsWith("hvc1")) return "H.265";
      if (text.startsWith("av01")) return "AV1";
      return text;
    }

    /** 宿主没有给出接管窗口的地址 */
    const NOTE_NO_HANDOFF_TARGET = ui("没有取到接管窗口地址");

    /** 服务端没能开出接管窗口 */
    const NOTE_HANDOFF_FAILED = ui("接管窗口没能打开，重试一次。");

    /** 浏览器拦了 window.open，需要用户允许弹出窗口 */
    const NOTE_POPUP_BLOCKED = ui("浏览器拦下了新窗口：允许弹出窗口后重试");

    /** 本地服务回了 401/403：刷新页面会重新取一次凭据 */
    const NOTE_REQUEST_REFUSED = ui("本地服务拒绝了请求，刷新页面后重试。");

    /** 常见错误码的用户说法，无法识别的交由 explainError 统一处理 */
    const ERROR_COPY = {
      session_required: ui("独立桌面没开，先打开它。"),
      session_closed: ui("独立桌面已经关闭，重新打开。"),
      stream_unavailable: ui("画面流没有起来，重试一次。"),
      credential_unavailable: ui("没有可用的登录密码：DPAPI 通道在面板点「设置登录密码」或在设置页填写，环境变量通道把密码放进设置页指定的环境变量。"),
      credential_empty: ui("密码为空：先输入当前 Windows 账户的密码。"),
      credential_mode_not_dpapi: ui("当前凭据通道不是 DPAPI：先把凭据通道改成 DPAPI，再保存密码。"),
      unauthorized: NOTE_REQUEST_REFUSED,
      forbidden: NOTE_REQUEST_REFUSED,
      platform_unsupported: ui("当前系统不支持这个操作。"),
      launcher_service_stuck: ui("启动器服务没有停下，更新没有成功。再更新一次会强制结束旧服务。"),
      launcher_install_failed: ui("启动器没有安装成功，重试一次。"),
      launcher_install_pending: ui("提权窗口被安全桌面挡住，请在本机点一次「是」。"),
      launcher_install_cancelled: ui("提权被取消，启动器没有更新。"),
      launcher_not_installed: ui("启动器服务还没有安装，在 PCWork 面板点「安装并开启」。"),
      launcher_files_missing: ui("启动器文件不完整，重新安装启动器。"),
      launcher_source_missing: ui("插件包缺少启动器，重新安装插件。"),
      launcher_uninstall_cancelled: ui("提权被取消，启动器没有卸载。"),
      launcher_uninstall_pending: ui("提权窗口被安全桌面挡住，请在本机确认后再卸载一次。"),
      launcher_uninstall_incomplete: ui("启动器没有卸载干净，部分服务或文件还在。")
    };

    /** 认不得的错误统一说这一句，原始报错不上界面 */
    const NOTE_FAILED = ui("没有成功，重试一次。");

    /** 解码器起不来：重开预览会重建解码器 */
    const NOTE_DECODE_FAILED = ui("画面解码失败，重新打开预览。");

    /** 画中画窗口没能弹出 */
    const NOTE_PIP_FAILED = ui("画中画没能弹出，重试一次。");

    /** 预览流断了自己重连的间隔：流进程空闲收掉后重建要几秒，浮窗按这个节拍重试 */
    const STREAM_RETRY_MS = 1500;

    /** 连不上最多重试几次，之后把错误留在浮窗里，等用户手动重开 */
    const STREAM_RETRY_LIMIT = 4;

    /** 面板样式：只用宿主主题变量，深浅色跟随 color-scheme，不写死颜色 */
    const css = `
.pcw-root{display:flex;flex-direction:column;gap:8px;height:100%;overflow:auto;box-sizing:border-box;padding:10px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);color-scheme:inherit}
.pcw-card{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:8px 10px}
.pcw-modal{position:fixed;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.42)}
.pcw-modal-card{display:flex;flex-direction:column;gap:8px;width:100%;max-width:320px;box-shadow:0 12px 32px rgba(0,0,0,.32)}
.pcw-modal-text{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:1.5}
.pcw-check{display:flex;align-items:flex-start;gap:6px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);line-height:1.5}
.pcw-check input{margin:2px 0 0;flex:none}
.pcw-check input:disabled+span{color:var(--dsw-alias-label-tertiary)}
.pcw-check input:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
.pcw-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px}
.pcw-title{font:var(--dsw-font-xs-strong-13)}
.pcw-grid{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;margin:0}
.pcw-k{color:var(--dsw-alias-label-tertiary)}
.pcw-v{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pcw-tv{display:flex;flex-direction:column;flex:none}
.pcw-tv-body{box-sizing:border-box;width:100%;padding:5px 5px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 1px rgba(0,0,0,.16)}
.pcw-tv-screen{position:relative;display:flex;align-items:center;justify-content:center;width:100%;overflow:hidden;border-radius:4px;background:#000}
.pcw-tv-screen canvas{display:block;width:100%;height:100%;object-fit:contain;background:#000}
.pcw-tv-off{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:12px;overflow:auto;text-align:center;color:rgba(255,255,255,.82);font:var(--dsw-font-xxs-12)}
.pcw-tv-off[data-error="true"]{color:#ffb0b0}
.pcw-tv-note{position:absolute;left:0;right:0;bottom:0;padding:4px 8px;background:rgba(0,0,0,.62);color:#fff;font:var(--dsw-font-xxxs-11)}
.pcw-tv-bar{display:flex;align-items:center;justify-content:flex-end;height:14px;padding:0 5px}
.pcw-lamp{display:flex;align-items:center}
.pcw-lamp-light{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}
.pcw-lamp-light[data-state="closed"]{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 6px 0 var(--dsw-alias-state-error-primary)}
.pcw-lamp-light[data-state="busy"]{background:var(--dsw-alias-state-warn-primary);box-shadow:0 0 6px 0 var(--dsw-alias-state-warn-primary)}
.pcw-lamp-light[data-state="open"]{background:var(--dsw-alias-state-success-primary);box-shadow:0 0 6px 0 var(--dsw-alias-state-success-primary)}
.pcw-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.pcw-info{display:flex;flex-direction:column;gap:2px;min-width:0}
.pcw-info-line{margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);font-variant-numeric:tabular-nums}
.pcw-info-line[data-lead="true"]{color:var(--dsw-alias-label-primary)}
.pcw-actions{display:flex;flex-wrap:wrap;gap:6px}
.pcw-btn{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 10px;cursor:pointer;color-scheme:inherit}
.pcw-btn[data-request="true"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.pcw-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.pcw-btn:disabled{opacity:.5;cursor:default}
.pcw-btn:focus-visible,.pcw-reset:focus-visible,.pcw-pip-btn:focus-visible,.pcw-pip-tab:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
.pcw-frame{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-base);position:relative}
.pcw-frame img{display:block;width:100%;height:auto}
.pcw-details summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);padding:4px 0}
.pcw-details summary:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
.pcw-empty{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.pcw-err{white-space:pre-wrap;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);padding:6px 8px}
.pcw-request{color:var(--dsw-alias-state-warn-primary);font:var(--dsw-font-xxs-12)}
.pcw-foot{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pcw-set-form{display:flex;flex-direction:column;gap:14px;min-width:0;color:var(--dsw-alias-label-primary)}
.pcw-set-status{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.pcw-set-card{display:flex;flex-direction:column;gap:2px;min-width:0;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.pcw-set-group-title{margin:0 0 4px;font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.pcw-set-field{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.pcw-set-field:last-child{border-bottom:0;padding-bottom:0}
.pcw-set-switch{flex-direction:row;align-items:center;justify-content:space-between;gap:16px}
.pcw-set-switch-copy{min-width:0;flex:1}
.pcw-set-switch>button{flex:none}
.pcw-set-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.pcw-set-label{font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.pcw-set-hint{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-badges{display:inline-flex;align-items:center;gap:6px;flex:none}
.pcw-set-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pcw-set-choice{max-width:100%;min-width:0;overflow-x:auto;overflow-y:hidden;padding-bottom:2px;scrollbar-width:thin}
.pcw-set-browser-apply{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.pcw-set-browser-apply .pcw-set-hint{flex:1;min-width:160px}
.pcw-set-sizes{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.pcw-set-size{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-input{width:92px;max-width:100%;padding:5px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);color-scheme:inherit}
.pcw-set-input-wide{width:100%;box-sizing:border-box}
.pcw-set-input:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}
.pcw-set-times{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-launcher{display:flex;flex-direction:column;gap:8px;padding-top:4px}
.pcw-set-launcher-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.pcw-set-launcher-msg{margin:0}
.pcw-launcher-dialog{width:min(360px,calc(100vw - 32px));max-width:calc(100vw - 32px);box-sizing:border-box;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.pcw-launcher-dialog:modal{overscroll-behavior:contain}
.pcw-launcher-dialog::backdrop{background:rgba(0,0,0,.42);overscroll-behavior:contain}
.pcw-launcher-dialog-body{display:flex;flex-direction:column;gap:10px}
.pcw-launcher-dialog-body p{margin:0}
.pcw-launcher-dialog-title{margin:0;font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.pcw-launcher-dialog-actions{display:flex;justify-content:flex-end;gap:8px}
.pcw-set-launcher-check{display:flex;align-items:center;gap:8px;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary);cursor:pointer}
.pcw-set-readonly,.pcw-set-note{margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.pcw-set-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;position:sticky;bottom:0;z-index:2;padding:10px 0;background:var(--dsw-alias-bg-layer-1);border-top:1px solid var(--dsw-alias-border-l1)}
.pcw-set-footer-status{min-width:0;flex:1}
.pcw-set-footer-status p{margin:0;font:var(--dsw-font-xxs-12)}
.pcw-set-unsaved{color:var(--dsw-alias-label-secondary)}
.pcw-set-failed{color:var(--dsw-alias-state-error-primary)}
.pcw-set-footer-actions{display:flex;align-items:center;gap:8px;flex:none}
.pcw-reset{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-tertiary);background:none;border:0;padding:0;cursor:pointer;text-decoration:underline;color-scheme:inherit}
.pcw-reset:hover:enabled{color:var(--dsw-alias-label-primary)}
.pcw-reset:disabled{opacity:.5;cursor:default}
.pcw-pip{position:fixed;z-index:60;display:flex;flex-direction:column;width:360px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);min-width:240px;min-height:160px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.35);overflow:hidden;resize:both;pointer-events:auto;color:var(--dsw-alias-label-primary);color-scheme:inherit}
.pcw-pip-head{display:flex;align-items:center;gap:6px;padding:6px 8px;background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxs-12);cursor:grab;user-select:none}
.pcw-pip-head:active{cursor:grabbing}
.pcw-pip-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.pcw-pip-dot[data-state="live"]{background:var(--dsw-alias-state-success-primary)}
.pcw-pip-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary)}
.pcw-pip-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pcw-pip-agent{flex:none;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 5px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11)}
.pcw-pip-tabs{display:flex;gap:4px;padding:4px 6px;background:var(--dsw-alias-bg-layer-2);overflow-x:auto;flex:none}
.pcw-pip-tab{flex:none;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-11);cursor:pointer;color-scheme:inherit}
.pcw-pip-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.pcw-pip-meta{flex:none;padding:3px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxxs-11)}
.pcw-pip-btn{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:5px;padding:2px 6px;cursor:pointer;color-scheme:inherit}
.pcw-pip-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.pcw-pip-btn:disabled{opacity:.45;cursor:default}
.pcw-pip-body{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000}
.pcw-pip-canvas{display:block;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;background:#000}
.pcw-pip-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);text-align:center;background:rgba(0,0,0,.55)}
.pcw-assist-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 4px 16px rgba(0,0,0,.12);font:var(--dsw-font-xxs-12);line-height:1.5}
.pcw-assist-head{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.pcw-assist-title{margin:0;font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.pcw-assist-msg{margin:0;color:var(--dsw-alias-label-secondary);white-space:pre-wrap}
.pcw-assist-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.pcw-assist-err{flex:1;color:var(--dsw-alias-state-error-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pcw-assist-tab{display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:#000}
.pcw-assist-frame{display:block;width:100%;height:100%;border:0;flex:1;min-height:0;background:#000}
.pcw-assist-empty{display:flex;align-items:center;justify-content:center;flex:1;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);background:var(--dsw-alias-bg-layer-1)}
`;

    const tagId = "dsh-pcwork/panel.css";
    if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
      const tag = document.createElement("style");
      tag.dataset.plugin = "dsh-pcwork";
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    /**
     * 面板要用的路由。宿主在 index.html 里以
     * `globalThis.pcworkBoot = {...}` 注入（经典脚本先于模块脚本执行），
     * 因此这里读得到；读不到时退回插件 Config 的默认值，保证面板不至于整个不可用。
     */
    let bootCache = null;

    function boot() {
      if (bootCache === null) {
        const raw = typeof globalThis !== "undefined" ? globalThis.pcworkBoot : undefined;
        const fallbackApi = "/pcwork/api";
        const fallbackPreview = "/pcwork/preview";
        bootCache = {
          apiRoute: typeof raw?.apiRoute === "string" ? raw.apiRoute : fallbackApi,
          previewRoute: typeof raw?.previewRoute === "string" ? raw.previewRoute : fallbackPreview,
          previewKey: typeof raw?.previewKey === "string" ? raw.previewKey : "",
          streamUrl: typeof raw?.streamUrl === "string" ? raw.streamUrl : fallbackPreview + "/stream.ws",
          snapshotUrl: typeof raw?.snapshotUrl === "string" ? raw.snapshotUrl : fallbackApi + "/snapshot/latest",
          browserMode: typeof raw?.browserMode === "string" ? raw.browserMode : "extension",
          browserExtension: typeof raw?.browserExtension === "string" ? raw.browserExtension : "auto"
        };
      }
      return bootCache;
    }

    /** 接管窗口固定名字，按钮和双击都复用它，避免弹出多个接管页 */
    function openHandoffTab() {
      if (typeof window === "undefined") return null;
      return window.open("", "pcwork-handoff", "popup=yes,width=1600,height=1000");
    }

    /** 桌面端主窗口把 window.open 一律拒掉，也没有能拉起外部浏览器的桥 */
    function cannotOpenWindow() {
      return typeof location !== "undefined" && location.protocol === "dsh-app:";
    }

    /** 右栏服务与面板画布的共享状态：跨 chunk 赋值，读的时刻取最新值 */
    const ASSIST_TAB_KIND = "pcwork-assist";
    const state = { panelFeed: null, sidebarRight: null, betterSidebar: null, assist: { requests: [], listeners: new Set(), socket: null, retry: 0, timer: 0, ready: false, openedIds: new Set(), externalOpenedIds: new Set() } };

    /** 请求协助列表变化时通知卡片与标签页 */
    function setAssistRequests(requests) {
      state.assist.requests = Array.isArray(requests) ? requests : [];
      state.assist.ready = true;
      for (const listener of [...state.assist.listeners]) {
        try { listener(state.assist.requests); } catch { /* 单个订阅者出错不影响其他订阅者 */ }
      }
    }

    function subscribeAssist(listener) {
      state.assist.listeners.add(listener);
      return () => { state.assist.listeners.delete(listener); };
    }

    /** 连上同源请求协助事件通道；断开后按退避重连，首帧就是全量列表 */
    function connectAssistEvents() {
      if (typeof WebSocket === "undefined" || state.assist.socket !== null) return;
      let socket;
      try {
        socket = new WebSocket(websocketUrl(boot().previewRoute + "/assist.ws"));
      } catch {
        return;
      }
      state.assist.socket = socket;
      socket.onopen = () => { state.assist.retry = 0; };
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message !== null && typeof message === "object" && message.type === "assist") setAssistRequests(message.requests);
        } catch { /* 忽略坏消息 */ }
      };
      socket.onclose = () => {
        if (state.assist.socket !== socket) return;
        state.assist.socket = null;
        if (typeof document !== "undefined" && document.hidden === true) return;
        state.assist.retry = Math.min(state.assist.retry + 1, 6);
        clearTimeout(state.assist.timer);
        state.assist.timer = setTimeout(connectAssistEvents, 500 * state.assist.retry);
      };
      socket.onerror = () => { /* onclose 会接手重连 */ };
    }

    /** 插件卸载/HMR 时关闭 assist.ws：置空句柄再摘回调，onclose 不再触发自动重连 */
    function closeAssistEvents() {
      clearTimeout(state.assist.timer);
      state.assist.timer = 0;
      state.assist.retry = 0;
      const socket = state.assist.socket;
      state.assist.socket = null;
      if (socket !== null) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try { socket.close(); } catch { /* 已关闭的套接字忽略 */ }
      }
    }

    /** 在右栏浏览器标签里打开地址。没有这个标签服务时返回 false，由调用方退回系统浏览器 */
    function openInBrowserTab(url) {
      if (typeof state.sidebarRight?.openTab !== "function") return false;
      try {
        state.sidebarRight.openTab("browser", { params: { url } });
        return true;
      } catch {
        return false;
      }
    }

    /**
     * 在右侧「接管画面」标签页打开并聚焦某条请求的画面。
     * better-sidebar 用按请求 id 区分的稳定标签 id 去重（重复打开只聚焦，不复用别人的 meta），
     * 避免单标签复用时后一条请求挤掉前一条或被前一条的收尾关掉。
     */
    function openAssistTab(request) {
      if (request?.hasViewer !== true || typeof request.id !== "string" || request.id.length === 0) return false;
      const better = state.betterSidebar;
      if (better !== null && typeof better.openTab === "function") {
        try {
          better.openTab({
            id: "pcwork-assist-" + request.id,
            type: ASSIST_TAB_KIND,
            title: request.title || ui("请求协助"),
            meta: { requestId: request.id },
          }, typeof request.sessionId === "string" ? { sessionId: request.sessionId } : undefined);
          state.assist.openedIds.add(request.id);
          return true;
        } catch { /* 退回 shell 右栏 */ }
      }
      const sidebar = state.sidebarRight;
      if (sidebar !== null && typeof sidebar.openTab === "function") {
        const mounted = sidebar.mounted?.getSnapshot?.();
        if (typeof request.sessionId === "string" && typeof mounted === "string" && mounted !== request.sessionId) return false;
        try {
          sidebar.openTab(ASSIST_TAB_KIND, { params: { requestId: request.id }, revealIfOpened: true });
          state.assist.openedIds.add(request.id);
          return true;
        } catch { /* 打开失败时由调用方退回弹窗 */ }
      }
      return false;
    }

    /** 画布新帧订阅表，键是正在播的画布 */
    const canvasFrameListeners = new WeakMap();

    /**
     * 声明画布上刚画进一帧新内容。没有订阅者时是空操作。
     * @param {HTMLCanvasElement} canvas 刚画过的画布
     */
    function bumpCanvasFrame(canvas) {
      const listeners = canvasFrameListeners.get(canvas);
      if (listeners === undefined) return;
      for (const listener of listeners) listener();
    }

    /**
     * 订阅源画布的新帧。
     * @param {HTMLCanvasElement} canvas 正在播的画布
     * @param {() => void} listener 有新帧时调用
     * @returns {() => void} 取消订阅
     */
    function watchCanvasFrames(canvas, listener) {
      let listeners = canvasFrameListeners.get(canvas);
      if (listeners === undefined) {
        listeners = new Set();
        canvasFrameListeners.set(canvas, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) canvasFrameListeners.delete(canvas);
      };
    }

    /**
     * 把一块在播的画布画到另一块上，只在源画布出新帧时画一次。
     * 尺寸跟着源走，源画布换分辨率时同步改。
     * @param {HTMLCanvasElement} target 要画的画布
     * @param {HTMLCanvasElement} source 正在播的画布
     * @returns {() => void} 停止镜像
     */
    function mirrorCanvas(target, source) {
      const paint = () => {
        if (source.width === 0 || source.height === 0) return;
        if (target.width !== source.width || target.height !== source.height) {
          target.width = source.width;
          target.height = source.height;
        }
        const context = target.getContext("2d");
        if (context !== null) context.drawImage(source, 0, 0, target.width, target.height);
      };
      paint();
      return watchCanvasFrames(source, paint);
    }

    /**
     * 把 WebSocket 路径补成绝对地址。Desktop 主窗口由 dsh-app://app 提供，location.host
     * 只是 app；相对路径必须用宿主注入的 streamBaseUrl 找回 HTTP origin，再换成 ws。
     */
    function websocketUrl(streamUrl) {
      if (/^wss?:\/\//.test(streamUrl)) return streamUrl;
      const transport = typeof globalThis !== "undefined" ? globalThis.__DSH_TRANSPORT__ : undefined;
      let base = "";
      if (typeof transport?.streamBaseUrl === "string" && transport.streamBaseUrl.length > 0) {
        try {
          const candidate = new URL(transport.streamBaseUrl);
          if (candidate.protocol === "http:" || candidate.protocol === "https:") base = candidate.href;
        } catch { /* 注入值坏了就退回 location */ }
      }
      if (base.length === 0 && typeof location !== "undefined"
        && (location.protocol === "http:" || location.protocol === "https:")) {
        base = location.origin;
      }
      if (base.length === 0) return streamUrl;
      try {
        const url = new URL(streamUrl, base);
        if (url.protocol === "http:") url.protocol = "ws:";
        else if (url.protocol === "https:") url.protocol = "wss:";
        return url.href;
      } catch {
        return streamUrl;
      }
    }

    /**
     * Desktop 的外部打开地址先用宿主 launch token 换 cookie，再回到宿主根页面；
     * 客户端在这里读回目标页。只接受同源 http(s)，不把 hash 变成开放重定向。
     */
    function followExternalOpen() {
      if (typeof location === "undefined") return;
      const prefix = "#pcwork-open=";
      if (typeof location.hash !== "string" || !location.hash.startsWith(prefix)) return;
      let target;
      try {
        target = new URL(decodeURIComponent(location.hash.slice(prefix.length)));
      } catch {
        return;
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") return;
      let hostOrigin = typeof location.origin === "string" ? location.origin : "";
      const transport = typeof globalThis !== "undefined" ? globalThis.__DSH_TRANSPORT__ : undefined;
      if (typeof transport?.streamBaseUrl === "string" && transport.streamBaseUrl.length > 0) {
        try {
          const candidate = new URL(transport.streamBaseUrl);
          if (candidate.protocol === "http:" || candidate.protocol === "https:") hostOrigin = candidate.origin;
        } catch { /* 注入值坏了就按页面 origin 判断 */ }
      }
      if (hostOrigin.length === 0 || target.origin !== hostOrigin) return;
      location.replace(target.href);
    }

    /** 同源 JSON 请求：浏览器自带登录 cookie；失败时把 {error:{code,message}} 抬成异常 */
    async function callApi(path, method, body) {
      const response = await fetch(boot().apiRoute + path, {
        method,
        cache: "no-store",
        credentials: "same-origin",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const error = new Error(payload?.error?.message ?? "HTTP " + response.status);
        error.code = payload?.error?.code;
        throw error;
      }
      return payload;
    }

    /**
     * 把错误翻成用户能照做的一句话，原始报错不上界面。
     * @param {unknown} error callApi 或浏览器抛出的错误
     * @param {string} [action] 用户刚做的操作，默认说明用于指出失败的步骤
     * @returns {string}
     */
    function explainError(error, action) {
      if (error?.userCopy === true) return String(error.message);
      const code = typeof error?.code === "string" ? error.code : "";
      if (Object.prototype.hasOwnProperty.call(ERROR_COPY, code)) return ERROR_COPY[code];
      const message = String(error?.message ?? error ?? "");
      if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) {
        return ui("连不上本地服务，刷新页面后重试。");
      }
      if (/abort|timed? ?out/i.test(message)) return ui("等太久没有响应，重试一次。");
      if (/^HTTP 5\d\d$/.test(message)) return ui("本地服务出错了，重试一次。");
      return action ? String(action) + NOTE_FAILED : NOTE_FAILED;
    }

    /**
     * 已经是用户说法的错误，explainError 原样返回。
     * @param {string} text 面向用户的一句话
     * @returns {Error}
     */
    function userError(text) {
      const error = new Error(text);
      error.userCopy = true;
      return error;
    }

    /** 轮询用的状态读取：同样把 HTTP 错误抬成异常；预览凭据跟着宿主的最新值走 */
    async function fetchState() {
      const next = await callApi("/state", "GET");
      if (typeof next?.previewKey === "string" && next.previewKey.length > 0 && next.previewKey !== boot().previewKey) {
        boot().previewKey = next.previewKey;
      }
      return next;
    }

    /** 安全桌面页的地址：从流地址换出同源 HTTP 路径，桌面端也要经过注入的 streamBaseUrl */
    function secureViewUrl() {
      const absolute = websocketUrl(boot().streamUrl).replace(/^ws/, "http");
      const key = boot().previewKey ? "?k=" + encodeURIComponent(boot().previewKey) : "";
      try {
        const url = new URL(absolute);
        url.pathname = url.pathname.replace(/\/stream\.ws$/, "/secure");
        url.search = key;
        return url.href;
      } catch {
        return boot().previewRoute + "/secure" + key;
      }
    }

    /** UAC 同意窗口出现时盖住整个预览面，点击与按键由页内转发到安全桌面 */
    function SecureOverlay() {
      const ref = react.useRef(null);
      const [active, setActive] = react.useState(false);
      /** 父页面和 iframe 可能不同源，先发 hello 让安全页记住回包 origin */
      const sendHello = () => {
        try {
          ref.current?.contentWindow?.postMessage({ type: "pcwork-secure-hello" }, "*");
        } catch { /* iframe 还没挂上时忽略 */ }
      };
      react.useEffect(() => {
        const onMessage = (event) => {
          const frame = ref.current;
          if (frame === null || event.source !== frame.contentWindow) return;
          const data = event.data;
          if (!data || data.type !== "pcwork-secure") return;
          setActive(data.active === true);
        };
        window.addEventListener("message", onMessage);
        sendHello();
        return () => window.removeEventListener("message", onMessage);
      }, []);
      return h("iframe", {
        ref,
        src: secureViewUrl(),
        title: ui("安全桌面"),
        "aria-label": ui("UAC 安全桌面"),
        onLoad: sendHello,
        style: {
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          border: 0,
          background: "#000",
          display: active ? "block" : "none",
        },
      });
    }

    /** 侧边栏 tab 图标：显示器 + 中心点，随字号取色（currentColor） */
    function PcworkIcon(size) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.2,
          strokeLinejoin: "round",
          strokeLinecap: "round",
          "aria-hidden": "true",
        },
        [
          h("rect", { x: 1.6, y: 3.2, width: 12.8, height: 8.6, rx: 1.2, key: "screen" }),
          h("path", { d: "M5.6 14h4.8", key: "stand" }),
          h("circle", { cx: 8, cy: 7.5, r: 1.5, fill: "currentColor", stroke: "none", key: "dot" }),
        ],
      );
    }

    /** 固定比例对应的 CSS 值；auto 不在表里，按桌面实际宽高计算 */
    const PREVIEW_ASPECT_CSS = {
      "16:9": "16 / 9",
      "16:10": "16 / 10",
      "4:3": "4 / 3",
      "21:9": "21 / 9",
    };

    exports.h = h;
    exports.ui = ui;
    exports.css = css;
    exports.POLL_MS = POLL_MS;
    exports.WEBRTC_CONNECT_TIMEOUT_MS = WEBRTC_CONNECT_TIMEOUT_MS;
    exports.WEBRTC_RETRY_DELAY_MS = WEBRTC_RETRY_DELAY_MS;
    exports.WEBRTC_RETRIES = WEBRTC_RETRIES;
    exports.WEBRTC_STALL_MS = WEBRTC_STALL_MS;
    exports.RTC_NOTE_DISCONNECTED = RTC_NOTE_DISCONNECTED;
    exports.RTC_FALLBACK_NOTES = RTC_FALLBACK_NOTES;
    exports.NOTE_PIP_UNSUPPORTED = NOTE_PIP_UNSUPPORTED;
    exports.NOTE_CODEC_REJECTED = NOTE_CODEC_REJECTED;
    exports.codecLabel = codecLabel;
    exports.NOTE_NO_HANDOFF_TARGET = NOTE_NO_HANDOFF_TARGET;
    exports.NOTE_HANDOFF_FAILED = NOTE_HANDOFF_FAILED;
    exports.NOTE_POPUP_BLOCKED = NOTE_POPUP_BLOCKED;
    exports.NOTE_REQUEST_REFUSED = NOTE_REQUEST_REFUSED;
    exports.ERROR_COPY = ERROR_COPY;
    exports.NOTE_FAILED = NOTE_FAILED;
    exports.NOTE_DECODE_FAILED = NOTE_DECODE_FAILED;
    exports.NOTE_PIP_FAILED = NOTE_PIP_FAILED;
    exports.STREAM_RETRY_MS = STREAM_RETRY_MS;
    exports.STREAM_RETRY_LIMIT = STREAM_RETRY_LIMIT;
    exports.tagId = tagId;
    exports.bootCache = bootCache;
    exports.boot = boot;
    exports.openHandoffTab = openHandoffTab;
    exports.cannotOpenWindow = cannotOpenWindow;
    exports.openInBrowserTab = openInBrowserTab;
    exports.canvasFrameListeners = canvasFrameListeners;
    exports.bumpCanvasFrame = bumpCanvasFrame;
    exports.watchCanvasFrames = watchCanvasFrames;
    exports.mirrorCanvas = mirrorCanvas;
    exports.websocketUrl = websocketUrl;
    exports.followExternalOpen = followExternalOpen;
    exports.callApi = callApi;
    exports.explainError = explainError;
    exports.userError = userError;
    exports.fetchState = fetchState;
    exports.secureViewUrl = secureViewUrl;
    exports.SecureOverlay = SecureOverlay;
    exports.PcworkIcon = PcworkIcon;
    exports.PREVIEW_ASPECT_CSS = PREVIEW_ASPECT_CSS;
    exports.state = state;
    exports.ASSIST_TAB_KIND = ASSIST_TAB_KIND;
    exports.openAssistTab = openAssistTab;
    exports.setAssistRequests = setAssistRequests;
    exports.subscribeAssist = subscribeAssist;
    exports.connectAssistEvents = connectAssistEvents;
    exports.closeAssistEvents = closeAssistEvents;
    return module.exports;
  },
});
