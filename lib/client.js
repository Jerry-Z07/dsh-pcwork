// PCWork 的客户端功能区：在 DSH 右侧边栏注册一个 PCWork tab，面板里给出会话状态、
// 实时画面（优先 WebRTC，失败时退回 WebSocket 承载的 H.264 与 WebCodecs 解码）与操作按钮（打开/关闭独立桌面、截取画面、
// 打开预览页、显示画中画）；页面级 `shell.overlay` 显示独立桌面或无头浏览器的只读画中画；
// 另外在设置菜单里挂一个 PCWork 项目：基础选项卡改出流、桌面尺寸、预览比例、画中画与会话时长，
// 高级选项卡改浏览器、子会话策略与凭据（持久化到 profile，改完即时生效）。
// 侧栏入口有两条路：装了 dsh-better-sidebar 时进它的 tab 名册，没装则注册成 shell 右栏自带的
// tab 类型（见文件末尾的 apply）。
// 这是 loader 信封格式的文件，不需要打包器：宿主按 package.json 的 dsh.client 声明加载它，
// factory 里能 require("react") 等 shell 已提供的模块。为避免 JSX 编译，全部用 createElement。
// 路径一律来自宿主 index 注入的 globalThis.pcworkBoot（见 lib/index.js），文件里不写死。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");
    // 设置页沿用宿主自带的配置表单与选择器：样式、保存语义都跟官方配置页一致
    const primitives = require("@deepseek-ai/dsh-client-ui-primitives");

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
    /** 宿主没有给出接手窗口的地址 */
    const NOTE_NO_HANDOFF_TARGET = ui("没有取到接手窗口地址");
    /** 服务端没能开出接手窗口 */
    const NOTE_HANDOFF_FAILED = ui("接手窗口没能打开，重试一次。");
    /** 浏览器拦了 window.open，需要用户允许弹出窗口 */
    const NOTE_POPUP_BLOCKED = ui("浏览器拦下了新窗口：允许弹出窗口后重试");
    /** 本地服务回了 401/403：刷新页面会重新取一次凭据 */
    const NOTE_REQUEST_REFUSED = ui("本地服务拒绝了请求，刷新页面后重试。");
    /** 常见错误码的用户说法，认不得的走 explainError 的兜底 */
    const ERROR_COPY = {
      session_required: ui("独立桌面没开，先打开它。"),
      session_closed: ui("独立桌面已经关闭，重新打开。"),
      credential_unavailable: ui("没有可用的登录密码，去设置页填写。"),
      unauthorized: NOTE_REQUEST_REFUSED,
      forbidden: NOTE_REQUEST_REFUSED,
      platform_unsupported: ui("当前系统不支持这个操作。"),
      launcher_service_stuck: ui("启动器服务没有停下，更新没有完成。再更新一次会强制结束旧服务。"),
      launcher_install_failed: ui("更新启动器没有完成，重试一次。"),
      launcher_install_pending: ui("提权窗口被安全桌面挡住，请在本机点一次「是」。"),
      launcher_install_cancelled: ui("提权被取消，启动器没有更新。"),
      launcher_not_installed: ui("启动器服务还没有安装，先安装启动器。"),
      launcher_files_missing: ui("启动器文件不完整，重新安装启动器。"),
      launcher_source_missing: ui("插件包缺少启动器，重新安装插件。")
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
.pcw-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover)}
.pcw-btn:disabled{opacity:.5;cursor:default}
.pcw-btn:focus-visible,.pcw-reset:focus-visible,.pcw-pip-btn:focus-visible,.pcw-pip-tab:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
.pcw-frame{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-base);position:relative}
.pcw-frame img{display:block;width:100%;height:auto}
.pcw-details summary{cursor:pointer;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);padding:4px 0}
.pcw-details summary:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
.pcw-empty{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.pcw-err{white-space:pre-wrap;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font:var(--dsw-font-xxs-12);padding:6px 8px}
.pcw-foot{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pcw-set-section{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
.pcw-set-section-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.pcw-set-section-intro{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
.pcw-set-tabs{display:flex;gap:20px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:4px}
.pcw-set-tab{position:relative;padding:0 2px 10px;border:0;background:none;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);cursor:pointer;color-scheme:inherit}
.pcw-set-tab[data-active="true"]{color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-strong-13)}
.pcw-set-tab[data-active="true"]::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;border-radius:1px;background:var(--dsw-alias-label-primary)}
.pcw-set-tab:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px;border-radius:2px}
.pcw-set-panel{display:flex;flex-direction:column;gap:0}
.pcw-set-panel[hidden]{display:none}
.pcw-set-group-title{margin:14px 0 0;font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-secondary)}
.pcw-set-group-title:first-of-type{margin-top:4px}
.pcw-set-group-intro{margin:0;color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-field{display:flex;flex-direction:column;gap:6px;padding:12px 0;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.2))}
.pcw-set-field:first-child{padding-top:0}
.pcw-set-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.pcw-set-label{font:var(--dsw-font-xs-strong-13)}
.pcw-set-hint{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pcw-set-sizes{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pcw-set-size{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
.pcw-set-input{width:92px;padding:5px 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12);color-scheme:inherit}
.pcw-set-input-wide{width:100%;box-sizing:border-box}
.pcw-set-input:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:1px}
.pcw-set-times{color:var(--dsw-alias-label-caption);font:var(--dsw-font-xxxs-11)}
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
          snapshotUrl: typeof raw?.snapshotUrl === "string" ? raw.snapshotUrl : fallbackApi + "/snapshot/latest"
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

    /** 面板正在播的画布：画中画镜像它，不再自己连一条流，省下一个观看端名额 */
    let panelFeed = null;

    /** 右栏浏览器标签的入口，桌面端才有；没有它就把页面交给系统浏览器 */
    let sidebarRight = null;

    /** 在右栏浏览器标签里打开地址。没有这个标签服务时返回 false，由调用方退回系统浏览器 */
    function openInBrowserTab(url) {
      if (typeof sidebarRight?.openTab !== "function") return false;
      try {
        sidebarRight.openTab("browser", { params: { url } });
        return true;
      } catch {
        return false;
      }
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
     * @param {string} [action] 用户刚做的操作，兜底句用来说明是哪一步没成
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

    /** 轮询用的状态读取：同样把 HTTP 错误抬成异常 */
    async function fetchState() {
      return callApi("/state", "GET");
    }

    // createDecodeBackpressure 的内联副本，与 lib/decode-backpressure.js 逐字一致，测试会校验
    // decode-backpressure:start
    function createDecodeBackpressure(options = {}) {
      const getDecoder = typeof options.getDecoder === "function" ? options.getDecoder : () => null;
      const onRequestKeyframe = typeof options.onRequestKeyframe === "function" ? options.onRequestKeyframe : null;
      const onReset = typeof options.onReset === "function" ? options.onReset : null;
      const onNeedKeyChange = typeof options.onNeedKeyChange === "function" ? options.onNeedKeyChange : null;
      const highWater = typeof options.highWater === "number" ? options.highWater : 8;
      const timeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : 1500;
      const maxResync = typeof options.maxResync === "number" ? options.maxResync : 3;
      const scheduleTimer = typeof options.setTimeout === "function" ? options.setTimeout : setTimeout;
      const cancelTimer = typeof options.clearTimeout === "function" ? options.clearTimeout : clearTimeout;

      let decoder = null;
      let mode = "idle";
      let needKey = true;
      let attempts = 0;
      let dropped = 0;
      let timer = 0;
      let listening = false;
      let disposed = false;

      function setNeedKey(value) {
        if (needKey === value) return;
        needKey = value;
        if (onNeedKeyChange !== null) onNeedKeyChange(value);
      }

      function clearTimer() {
        if (timer === 0) return;
        cancelTimer(timer);
        timer = 0;
      }

      function arm() {
        clearTimer();
        if (disposed || timeoutMs <= 0) return;
        timer = scheduleTimer(onTimeout, timeoutMs);
      }

      function onTimeout() {
        timer = 0;
        if (disposed || !needKey) return;
        attempts += 1;
        const current = decoder !== null ? decoder : getDecoder();
        if (current !== null && current !== undefined) {
          try {
            current.reset();
          } catch {
            // 解码器已经关闭时 reset 会抛，重新配置由 onReset 负责
          }
        }
        if (onReset !== null) onReset(current);
        if (onRequestKeyframe !== null) onRequestKeyframe("timeout");
        if (attempts < maxResync) arm();
      }

      function enterNeedKey(reason) {
        if (disposed) return;
        if (needKey) {
          if (onRequestKeyframe !== null) onRequestKeyframe(reason);
          return;
        }
        setNeedKey(true);
        attempts = 0;
        if (onRequestKeyframe !== null) onRequestKeyframe(reason);
        arm();
      }

      function queueSize() {
        const current = decoder !== null ? decoder : getDecoder();
        if (current === null || current === undefined) return 0;
        return typeof current.decodeQueueSize === "number" ? current.decodeQueueSize : 0;
      }

      function onDequeue() {
        if (disposed || needKey) return;
        if (queueSize() > highWater) enterNeedKey("dequeue");
      }

      function attach(next) {
        detach();
        if (disposed) return;
        decoder = next !== undefined ? next : getDecoder();
        setNeedKey(true);
        attempts = 0;
        mode = "poll";
        if (decoder !== null && typeof decoder.addEventListener === "function" && "ondequeue" in decoder) {
          decoder.addEventListener("dequeue", onDequeue);
          listening = true;
          mode = "event";
        } else if (decoder !== null && decoder !== undefined && "ondequeue" in decoder) {
          const previous = decoder.ondequeue;
          decoder.ondequeue = onDequeue;
          listening = () => {
            decoder.ondequeue = previous;
          };
          mode = "event";
        }
        arm();
      }

      function detach() {
        clearTimer();
        if (decoder !== null && decoder !== undefined) {
          if (listening === true) {
            try {
              decoder.removeEventListener("dequeue", onDequeue);
            } catch {
              // 解码器关闭后移除监听可能失败，忽略即可
            }
          } else if (typeof listening === "function") {
            try {
              listening();
            } catch {
              // 同上
            }
          }
        }
        listening = false;
        decoder = null;
        mode = "idle";
        setNeedKey(true);
      }

      function feed(isKey, decode) {
        if (disposed) return false;
        if (needKey && !isKey) {
          dropped += 1;
          return false;
        }
        if (typeof decode === "function") decode();
        if (isKey) {
          setNeedKey(false);
          attempts = 0;
          clearTimer();
        }
        // dequeue 不可用时只能每次喂帧后看队列深度，代价是可能多喂一帧才收手
        if (mode !== "event" && !needKey && queueSize() > highWater) enterNeedKey("poll");
        return true;
      }

      function request(reason) {
        enterNeedKey(typeof reason === "string" ? reason : "request");
      }

      function fail(reason) {
        enterNeedKey(typeof reason === "string" ? reason : "decode-error");
      }

      function dispose() {
        disposed = true;
        detach();
      }

      return {
        attach,
        detach,
        feed,
        request,
        fail,
        dispose,
        get needKey() {
          return needKey;
        },
        get mode() {
          return mode;
        },
        get attempts() {
          return attempts;
        },
        get dropped() {
          return dropped;
        },
        get queueSize() {
          return queueSize();
        }
      };
    }
    // decode-backpressure:end

    /**
     * 把画布接上预览流：服务端下发 config（codec 串）后，二进制帧按 Annex-B（H.264/HEVC）
     * 或裸 OBU（AV1）喂给 VideoDecoder。帧消息首字节是标志位（bit0 = 关键帧）。
     * 返回 stop()，组件卸载或重连时调用；解码失败、浏览器解不了某个编码、断线都通过 handlers 上报。
     */
    function connectPreview(canvas, streamUrl, handlers) {
      const state = {
        socket: null,
        decoder: null,
        fps: 30,
        stamp: 0,
        codec: null,
        pendingKey: null,
        retries: 0,
        timer: 0,
        configVersion: 0,
        stopped: false
      };
      const url = websocketUrl(streamUrl);
      const context = canvas.getContext("2d");
      const backpressure = createDecodeBackpressure({
        getDecoder: () => state.decoder,
        // 预览服务端只在下一帧编码时消费关键帧请求，这里只负责把意图发出去
        onRequestKeyframe: () => {
          const socket = state.socket;
          if (socket === null || socket.readyState !== 1) return;
          try { socket.send(JSON.stringify({ type: "keyframe" })); } catch { /* 连接正在关闭 */ }
        },
        onReset: (decoder) => {
          if (decoder === null || state.codec === null) return;
          try { configureDecoder(decoder, state.codec); } catch { /* 等下一个 config 重建 */ }
        }
      });

      /** 这个浏览器能不能解这个 codec 串：不支持时面板要换一档编码，而不是停在报错 */
      function supported(codec) {
        if (typeof VideoDecoder.isConfigSupported !== "function") return Promise.resolve(true);
        return VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true })
          .then((result) => result.supported === true)
          .catch(() => false);
      }

      /**
       * 解码器配置：不带 description，H.264/HEVC 按 Annex-B 解析，关键帧自带参数集；AV1 走裸 OBU。
       * 硬件解码与实时模式只是提示，解不动 2560×1440 时软解会把帧越压越久，所以先要硬件；
       * 浏览器不认这两个字段时退回只带 codec 的配置。
       */
      function configureDecoder(decoder, codec) {
        try {
          decoder.configure({
            codec,
            optimizeForLatency: true,
            latencyMode: "realtime",
            hardwareAcceleration: "prefer-hardware"
          });
          return;
        } catch {
          // 有浏览器把不认识的字段当配置错误抛出来，退回最小配置
        }
        decoder.configure({ codec, optimizeForLatency: true });
      }

      /** 解码一帧；调用前保证 decoder 已配置。背压策略由共享控制器决定。 */
      function decodeFrame(bytes) {
        if (state.decoder === null || state.decoder.state !== "configured") return;
        const key = (bytes[0] & 1) === 1;
        try {
          backpressure.feed(key, () => {
            state.stamp += Math.round(1e6 / state.fps);
            state.decoder.decode(new EncodedVideoChunk({
              type: key ? "key" : "delta",
              timestamp: state.stamp,
              data: bytes.subarray(1)
            }));
          });
        } catch {
          backpressure.fail("decode-error");
        }
      }

      async function configure(message) {
        const version = state.configVersion + 1;
        state.configVersion = version;
        state.codec = message.codec;
        state.pendingKey = null;
        backpressure.detach();
        if (state.decoder !== null) {
          try { state.decoder.close(); } catch { /* 已经被上一个 config 关掉 */ }
        }
        state.decoder = null;
        // 切编码或切分辨率时旧解码器还在画上一套参考帧，先把画布清掉等新的关键帧
        if (canvas.width > 0 && canvas.height > 0) context.clearRect(0, 0, canvas.width, canvas.height);
        if (!(await supported(message.codec))) {
          if (!state.stopped) handlers.onUnsupported?.(message.codec);
          return;
        }
        if (state.stopped || version !== state.configVersion) return;
        state.decoder = new VideoDecoder({
          output(frame) {
            if (state.stopped) {
              frame.close();
              return;
            }
            const aspect = `${frame.displayWidth} / ${frame.displayHeight}`;
            // 卡片可以被拖成任意形状：画布按流的分辨率定宽高比，卡片比例不同时留黑边，
            // 而不是把桌面拉扁或者裁掉任务栏
            if (canvas.style.aspectRatio !== aspect) canvas.style.aspectRatio = aspect;
            // 位图按卡片实际像素尺寸建：按 2560×1440 画再让 CSS 缩放，每帧要多做一次
            // 全分辨率重采样，核显上这一步比解码本身还贵
            const ratio = window.devicePixelRatio || 1;
            const box = canvas.getBoundingClientRect();
            const width = Math.max(1, Math.round(box.width * ratio));
            const height = Math.max(1, Math.round(box.height * ratio));
            if (box.width < 2 || box.height < 2) {
              frame.close();
              return;
            }
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width;
              canvas.height = height;
            }
            context.drawImage(frame, 0, 0, canvas.width, canvas.height);
            bumpCanvasFrame(canvas);
            frame.close();
            handlers.onState?.("live");
          },
          error(error) {
            handlers.onError(NOTE_DECODE_FAILED);
          }
        });
        try {
          configureDecoder(state.decoder, message.codec);
        } catch (error) {
          handlers.onError(ui("这个浏览器解不了 ") + message.codec + ui("，在设置页换个编码。"));
          return;
        }
        state.fps = typeof message.fps === "number" ? message.fps : 30;
        backpressure.attach(state.decoder);
        state.retries = 0;
        handlers.onError(null);
        // config 到达时可能已经收到了服务端补发的缓存关键帧；解码器现在才就绪，
        // 把它补解掉，否则要等下一个 GOP 关键帧，表现为首帧黑屏/花屏。
        if (state.pendingKey !== null) {
          const pending = state.pendingKey;
          state.pendingKey = null;
          decodeFrame(pending);
        }
      }

      function connect() {
        if (state.stopped) return;
        const socket = new WebSocket(url);
        state.socket = socket;
        socket.binaryType = "arraybuffer";
        socket.onmessage = (event) => {
          if (typeof event.data === "string") {
            const message = JSON.parse(event.data);
            if (message.type === "config") configure(message);
            return;
          }
          const bytes = new Uint8Array(event.data);
          const key = (bytes[0] & 1) === 1;
          // 配置是异步的：等 supported() 时服务端补发的关键帧先存着，配置完再解
          if (state.decoder === null || state.decoder.state !== "configured") {
            if (key) state.pendingKey = bytes;
            return;
          }
          decodeFrame(bytes);
        };
        socket.onclose = (event) => {
          if (state.stopped || event.code === 1000) return;
          // 流进程换了编码或分辨率时会主动断开旧 socket；旧解码器不能拿去解新流
          backpressure.detach();
          if (state.decoder !== null) {
            try { state.decoder.close(); } catch { /* 已经关了 */ }
          }
          state.decoder = null;
          state.pendingKey = null;
          state.configVersion += 1;
          const attempt = state.retries + 1;
          if (attempt > 5) {
            handlers.onError(ui("预览已断开：独立桌面可能已关闭。"));
            return;
          }
          // 断线先静默重连：把错误写进状态会让画布被占位符替换，重连也就跟着被卸载
          state.retries = attempt;
          state.timer = setTimeout(connect, 500 * attempt);
        };
      }

      connect();
      return function stop() {
        state.stopped = true;
        backpressure.dispose();
        state.pendingKey = null;
        clearTimeout(state.timer);
        if (state.socket !== null) state.socket.close(1000);
        if (state.decoder !== null) state.decoder.close();
        state.decoder = null;
      };
    }

    /**
     * WebRTC 主路径：信令走宿主 HTTP 下的 WebSocket，媒体由隐藏的 <video> 接收后逐帧画到画布。
     * 协议与 lib/remote-viewer.js 的 connectWebRtc() 相同。拿不到轨道、信令失败或 8 秒内没有
     * ontrack 时调用 handlers.onFallback()，由调用方改走 connectPreview()。
     * 返回 stop()，组件卸载或重连时调用。
     */
    function connectWebRtc(canvas, webRtcUrl, handlers = {}) {
      const state = {
        socket: null,
        pc: null,
        video: null,
        frame: 0,
        frameMode: "animation",
        timer: 0,
        stopped: false,
        failed: false,
        connected: false,
        lastFrameAt: 0,
        stallTimer: 0
      };
      const context = canvas.getContext("2d");

      /** 信令地址要带上预览凭据；地址本身由 /state 或 watch 目标给出，客户端不写死 */
      function signalUrl() {
        const absolute = websocketUrl(webRtcUrl);
        const key = boot().previewKey;
        if (key.length === 0) return absolute;
        return absolute + (absolute.includes("?") ? "&" : "?") + "k=" + encodeURIComponent(key);
      }

      function report(status) {
        if (!state.stopped) handlers.onState?.(status);
      }

      function stopFrame() {
        if (state.frame === 0) return;
        const video = state.video;
        if (state.frameMode === "video" && video !== null && typeof video.cancelVideoFrameCallback === "function") {
          try { video.cancelVideoFrameCallback(state.frame); } catch { /* 视频已释放 */ }
        } else {
          cancelAnimationFrame(state.frame);
        }
        state.frame = 0;
        state.frameMode = "animation";
      }

      function cleanup() {
        clearTimeout(state.timer);
        state.timer = 0;
        clearTimeout(state.stallTimer);
        state.stallTimer = 0;
        stopFrame();
        const video = state.video;
        state.video = null;
        if (video !== null) {
          try { video.srcObject = null; } catch { /* 视频已释放 */ }
          try { video.remove?.(); } catch { /* 已从文档移除 */ }
        }
        const socket = state.socket;
        state.socket = null;
        if (socket !== null) {
          try { socket.close(1000); } catch { /* 已断开的连接无需处理 */ }
        }
        const pc = state.pc;
        state.pc = null;
        if (pc !== null) {
          try { pc.close(); } catch { /* 已关闭 */ }
        }
      }

      /** reason 说明是哪一环没成，调用方据此写提示；不传按信令失败算 */
      function fail(reason) {
        if (state.stopped || state.failed) return;
        state.failed = true;
        cleanup();
        handlers.onFallback?.(reason ?? "signaling");
      }

      function drawFrame() {
        state.frame = 0;
        if (state.stopped) return;
        const video = state.video;
        if (video !== null && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
          }
          try { context.drawImage(video, 0, 0, canvas.width, canvas.height); } catch { /* 首帧还没准备好 */ }
          state.lastFrameAt = Date.now();
          bumpCanvasFrame(canvas);
        }
        pump();
      }

      /**
       * 视频帧回调保证每帧只画一次；拿不到时退回按屏幕刷新率重画。
       * 5 fps 的流按 165 Hz 重画，同一帧会被重复拷贝三十多次，核显会被这一步吃满。
       */
      function pump() {
        if (state.stopped) return;
        const video = state.video;
        if (video !== null && typeof video.requestVideoFrameCallback === "function") {
          state.frameMode = "video";
          state.frame = video.requestVideoFrameCallback(drawFrame);
          return;
        }
        state.frameMode = "animation";
        state.frame = requestAnimationFrame(drawFrame);
      }

      function send(message) {
        const socket = state.socket;
        if (socket === null) return;
        try {
          socket.send(JSON.stringify(message));
        } catch {
          fail("signaling");
        }
      }

      /** 媒体通道活着但不再出帧时回退：画布会停在最后一帧，而字节帧在 WebRTC 活动期间被丢弃 */
      function checkStall() {
        state.stallTimer = 0;
        if (state.stopped || state.failed || !state.connected) return;
        // 页面不可见时视频帧回调本来就不跑，按「刚出过帧」处理，免得切回标签页就误判
        if (document.visibilityState === "hidden") {
          state.lastFrameAt = Date.now();
        } else if (Date.now() - state.lastFrameAt >= WEBRTC_STALL_MS) {
          fail("stall");
          return;
        }
        state.stallTimer = setTimeout(checkStall, 1000);
      }

      function acceptOffer(offer) {
        let pc;
        try {
          pc = new RTCPeerConnection({ iceServers: [] });
        } catch {
          fail("ice");
          return;
        }
        state.pc = pc;
        pc.ontrack = (event) => {
          if (state.stopped || state.failed || state.connected) return;
          const video = state.video;
          if (video === null) return;
          const stream = event.streams?.[0]
            ?? (typeof MediaStream === "function" ? new MediaStream([event.track]) : null);
          if (stream === null) {
            fail("ice");
            return;
          }
          video.srcObject = stream;
          state.connected = true;
          state.lastFrameAt = Date.now();
          clearTimeout(state.stallTimer);
          state.stallTimer = setTimeout(checkStall, 1000);
          clearTimeout(state.timer);
          state.timer = 0;
          try { video.play()?.catch?.(() => {}); } catch { /* 静音自动播放被拦时仍可等首帧 */ }
          report("live");
          pump();
        };
        pc.onicecandidate = (event) => {
          if (event.candidate === null || state.stopped) return;
          send({ type: "candidate", candidate: event.candidate.candidate, mid: event.candidate.sdpMid });
        };
        pc.onconnectionstatechange = () => {
          if (state.stopped || state.failed) return;
          if (pc.connectionState === "failed") fail("ice");
        };
        pc.setRemoteDescription(offer)
          .then(() => pc.createAnswer())
          .then((answer) => pc.setLocalDescription(answer).then(() => {
            if (state.stopped || state.failed) return;
            send({ type: "answer", sdp: answer.sdp });
            for (const receiver of pc.getReceivers()) {
              try { receiver.jitterBufferTarget = 0; } catch { /* 浏览器不支持 */ }
              try { receiver.playoutDelayHint = 0; } catch { /* 浏览器不支持 */ }
            }
          }))
          .catch(() => fail("ice"));
      }

      function handleMessage(event) {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.type === "offer") {
          acceptOffer(message);
          return;
        }
        if (message.type === "candidate" && state.pc !== null) {
          try { state.pc.addIceCandidate({ candidate: message.candidate, sdpMid: message.mid }).catch(() => {}); } catch { /* 候选已过期 */ }
          return;
        }
        if (message.type === "error") fail(errorReason(message.code));
      }

      /** hub 拒绝的原因直接决定提示怎么写：等不到关键帧、观看端满了，其余算被拒 */
      function errorReason(code) {
        if (code === "webrtc_no_keyframe") return "no-keyframe";
        if (code === "viewer_limit") return "busy";
        if (code === "webrtc_unavailable") return "unavailable";
        return "refused";
      }

      if (typeof RTCPeerConnection !== "function"
        || typeof requestAnimationFrame !== "function"
        || typeof document === "undefined") {
        fail("unavailable");
        return function stop() {};
      }

      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute?.("aria-hidden", "true");
      video.style.position = "fixed";
      video.style.left = "-10000px";
      video.style.top = "0";
      video.style.width = "1px";
      video.style.height = "1px";
      video.style.opacity = "0";
      video.style.pointerEvents = "none";
      document.body?.appendChild(video);
      state.video = video;

      report("connecting");
      let socket;
      try {
        socket = new WebSocket(signalUrl());
      } catch {
        fail("signaling");
        return function stop() {};
      }
      state.socket = socket;
      socket.onopen = () => {
        if (state.stopped || state.failed) return;
        send({ type: "ready" });
      };
      socket.onmessage = handleMessage;
      socket.onerror = () => fail("signaling");
      socket.onclose = () => {
        if (state.stopped || state.failed || state.connected) return;
        fail("signaling");
      };
      state.timer = setTimeout(() => { fail("timeout"); }, WEBRTC_CONNECT_TIMEOUT_MS);

      return function stop() {
        if (state.stopped) return;
        state.stopped = true;
        cleanup();
      };
    }

    /**
     * 桌面画布接流：默认优先 WebRTC，浏览器不支持或连接失败时改走 WebCodecs。
     * transport 是设置里的偏好：webcodecs 直接走 WebSocket 解码，其余值先试 WebRTC。
     * webRtcUrl 与 webRtcAvailable 来自 /state；返回 stop()，切换路径时旧连接先停掉。
     * onPath 报当前实际走的路径与原因：null 表示还在协商，webcodecs 时第二个参数说明为什么。
     */
    function connectDesktopStream(canvas, { webRtcUrl, webRtcAvailable, transport, streamUrl, handlers = {} } = {}) {
      let stopped = false;
      let stop = null;
      let attempts = 0;
      let retryTimer = 0;
      let usingWebCodecs = false;

      function useWebCodecs(reason) {
        if (stopped) return;
        if (typeof VideoDecoder === "undefined") {
          handlers.onError?.(ui("当前浏览器不支持 WebCodecs，无法显示预览。"));
          return;
        }
        usingWebCodecs = true;
        handlers.onPath?.("webcodecs", reason);
        stop = connectPreview(canvas, streamUrl, handlers);
      }

      function fallback(reason) {
        if (stopped) return;
        handlers.onFallback?.();
        useWebCodecs(reason);
      }

      /** 每次尝试都换掉 stop：失败的那条连接在 fail() 里已经清理过 */
      function startWebRtc() {
        if (stopped) return;
        handlers.onPath?.(null);
        const stopRtc = connectWebRtc(canvas, webRtcUrl, {
          ...handlers,
          onState: (status) => {
            handlers.onState?.(status);
            if (status === "live") handlers.onPath?.("webrtc");
          },
          onFallback: (reason) => {
            if (stopped) return;
            attempts += 1;
            if (attempts > WEBRTC_RETRIES) {
              fallback(reason ?? "timeout");
              return;
            }
            retryTimer = setTimeout(() => {
              retryTimer = 0;
              startWebRtc();
            }, WEBRTC_RETRY_DELAY_MS);
          }
        });
        // connectWebRtc 可能同步回退，那时 stop 已经指向 WebCodecs，不能再覆盖
        if (usingWebCodecs) stopRtc();
        else stop = stopRtc;
      }

      const preference = transport === "webcodecs" ? "webcodecs" : "auto";
      if (preference === "webcodecs") {
        // 设置里点名要 WebCodecs：不去试 WebRTC，省掉失败重试那几秒
        useWebCodecs("preference");
      } else if (typeof RTCPeerConnection !== "function"
        || typeof requestAnimationFrame !== "function"
        || webRtcAvailable !== true
        || typeof webRtcUrl !== "string"
        || webRtcUrl.length === 0) {
        // hub 还没建好时也先给 WebCodecs 顶上：/state 刷新后可用性翻转，effect 会重建到 WebRTC
        fallback("unavailable");
      } else {
        startWebRtc();
      }

      return function disconnect() {
        if (stopped) return;
        stopped = true;
        if (retryTimer !== 0) clearTimeout(retryTimer);
        stop?.();
      };
    }

    /**
     * 无头浏览器只有 CDP 的 JPEG 帧，没有可解码的视频帧。这里按 config + 二进制图片画到
     * canvas；图片解码是异步的，积压超过两帧就丢掉，宁可掉帧也不要越追越晚。
     */
    function connectJpegStream(canvas, streamUrl, handlers = {}) {
      const state = {
        socket: null,
        stopped: false,
        retries: 0,
        timer: 0,
        pending: 0
      };
      const url = websocketUrl(streamUrl);
      const context = canvas.getContext("2d");

      function report(status) {
        if (typeof handlers.onState === "function") handlers.onState(status);
      }

      function configure(message) {
        const width = Number(message.width);
        const height = Number(message.height);
        if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
          if (canvas.width !== Math.round(width) || canvas.height !== Math.round(height)) {
            canvas.width = Math.round(width);
            canvas.height = Math.round(height);
          }
        }
        state.retries = 0;
        report("live");
      }

      function draw(event) {
        if (state.pending > 2) return;
        state.pending += 1;
        const blob = new Blob([event.data], { type: "image/jpeg" });
        createImageBitmap(blob).then((bitmap) => {
          if (state.stopped) {
            bitmap.close();
            return;
          }
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          context.drawImage(bitmap, 0, 0);
          bumpCanvasFrame(canvas);
          bitmap.close();
          handlers.onError?.(null);
          report("live");
        }).catch((error) => {
          handlers.onError?.(NOTE_DECODE_FAILED);
        }).finally(() => {
          state.pending -= 1;
        });
      }

      function connect() {
        if (state.stopped) return;
        report("connecting");
        const socket = new WebSocket(url);
        state.socket = socket;
        socket.binaryType = "arraybuffer";
        socket.onmessage = (event) => {
          if (typeof event.data === "string") {
            try {
              const message = JSON.parse(event.data);
              if (message.type === "config") configure(message);
            } catch {
              // 帧流只有 JSON config，坏消息忽略即可
            }
            return;
          }
          draw(event);
        };
        socket.onclose = (event) => {
          if (state.stopped || event.code === 1000) return;
          const attempt = state.retries + 1;
          if (attempt > 5) {
            handlers.onError?.(ui("画中画已断开：浏览器可能已关闭。"));
            report("error");
            return;
          }
          state.retries = attempt;
          state.timer = setTimeout(connect, 500 * attempt);
        };
      }

      connect();
      return function stop() {
        state.stopped = true;
        clearTimeout(state.timer);
        if (state.socket !== null) {
          try { state.socket.close(1000); } catch { /* 已断开的连接无需处理 */ }
        }
      };
    }

    /** 一个带省略号的「标签 + 值」单元 */
    function Field({ label, value, title }) {
      return h("div", { style: { display: "contents" } }, [
        h("span", { className: "pcw-k", key: "k" }, label),
        h("span", { className: "pcw-v", key: "v", title: title ?? String(value ?? "") }, value ?? "—")
      ]);
    }

    // 用户关掉过的目标记在本地：同一个会话/浏览器实例不再反复弹窗，换实例才重新出现
    const PIP_CLOSED_KEY = "pcwork.pip.closed";

    function readPipClosed() {
      try {
        const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(PIP_CLOSED_KEY);
        const list = raw === null ? [] : JSON.parse(raw);
        return new Set(Array.isArray(list) ? list : []);
      } catch {
        return new Set();
      }
    }

    function writePipClosed(keys) {
      try {
        localStorage.setItem(PIP_CLOSED_KEY, JSON.stringify([...keys].slice(-50)));
      } catch {
        // 隐私模式禁写时只影响记忆，不影响本次观看
      }
    }

    function supportsDocumentPip() {
      return typeof window !== "undefined" && window.documentPictureInPicture !== undefined;
    }

    /** 系统画中画：桌面端没有 Document PiP，但 video 元素照样能进画中画窗口 */
    function supportsVideoPip() {
      return typeof document !== "undefined"
        && document.pictureInPictureEnabled === true
        && typeof HTMLVideoElement !== "undefined"
        && typeof HTMLVideoElement.prototype.requestPictureInPicture === "function";
    }

    /**
     * 用 video 元素弹系统画中画：画面从画布抓流，离开画中画或关闭时收掉轨道。
     * @param {HTMLCanvasElement} source 正在播的画布
     * @param {{ onOpen?: () => void, onClose?: () => void, onFail?: (message: string) => void }} [events]
     * @returns {() => void} 收掉这条画中画
     */
    function popOutVideo(source, events = {}) {
      const { onOpen, onClose, onFail } = events;
      if (typeof source.captureStream !== "function") {
        onFail?.(NOTE_PIP_UNSUPPORTED);
        return () => {};
      }
      const stream = source.captureStream(10);
      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      // 画中画要求 video 在文档里且有尺寸，挪到屏幕外即可，不占布局也不挡点击
      video.style.cssText = "position:fixed;left:-10px;top:-10px;width:2px;height:2px;pointer-events:none";
      document.body.appendChild(video);
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        if (document.pictureInPictureElement === video) void document.exitPictureInPicture().catch(() => {});
        for (const track of stream.getTracks()) track.stop();
        video.srcObject = null;
        video.remove();
        onClose?.();
      };
      video.addEventListener("leavepictureinpicture", close, { once: true });
      void video.play().catch(() => {});
      // 抓流刚建立时视频轨还没有帧，requestPictureInPicture 会连拒几次；用瞬时用户手势内的
      // 几次重试顶上，超过这个窗口就只能报错
      const request = (remaining) => {
        if (closed) return;
        video.requestPictureInPicture().then(
          () => { onOpen?.(); },
          (failure) => {
            if (closed) return;
            if (remaining > 0) {
              setTimeout(() => request(remaining - 1), 200);
              return;
            }
            close();
            onFail?.(NOTE_PIP_FAILED);
          }
        );
      };
      request(15);
      return close;
    }

    /** 画面比例以画布内在尺寸为准；首帧未到时参考显示框，仍未知就按 1:1 开窗 */
    function frameRatio(canvas) {
      if (canvas.width > 0 && canvas.height > 0) return canvas.width / canvas.height;
      const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : null;
      return rect !== null && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1;
    }

    function pipTargetKey(target) {
      return target.id + "@" + target.since;
    }

    function pipShortId(id) {
      const text = typeof id === "string" ? id : "";
      // 会话 id 往往带固定前缀，取尾部才容易区分
      return text.length > 12 ? text.slice(-8) : text;
    }

    function pipAgentLabel(target) {
      const name = target.agent?.name ?? target.agent?.id ?? ui("未知 agent");
      return (target.agent?.kind === "subagent" ? ui("子代理 ") : "agent ") + name;
    }

    function pipSessionLabel(target) {
      const title = target.session?.title;
      return title ? ui("会话：") + title : ui("会话：") + (pipShortId(target.session?.id) || ui("未知"));
    }

    function pipTargetLabel(target) {
      if (target.kind !== "browser") return ui("独立桌面");
      return target.desktop === "main" ? ui("主桌面浏览器") : ui("独立桌面浏览器");
    }

    // 侧栏与浮窗在同一个模块实例里：用模块内的订阅表传「显示画中画」，不依赖 DOM 事件
    const pipShowListeners = new Set();

    /** 让浮窗重新出现：浮窗关掉之后，侧栏的「显示画中画」是唯一入口 */
    function requestPipShow() {
      for (const listener of pipShowListeners) listener();
    }

    /**
     * 这一次该显示哪些目标。manual 模式下用户没点过「显示画中画」就一个都不给；
     * auto 模式按关掉的记录过滤，同一个会话不再反复弹出来。
     */
    function pipVisibleTargets(targets, mode, forced, closed) {
      if (mode === "manual" && !forced) return [];
      return targets.filter((target) => !closed.has(pipTargetKey(target)));
    }

    /**
     * 页面内画中画浮窗：每两秒问一次 /watch，有新目标就自动显示，关掉就记住。
     * 只读画面；"接管"仍走既有 handoff，不在浮窗里接输入。
     */
    function PcworkPipOverlay() {
      // targets 是全部可看目标；current 只是当前显示的那一个。两者分开，才能在有多个
      // 会话/浏览器时用标签页切换，而不是互相顶掉。
      const [targets, setTargets] = react.useState([]);
      const [current, setCurrent] = react.useState(null);
      const [status, setStatus] = react.useState("connecting");
      const [error, setError] = react.useState(null);
      const [minimized, setMinimized] = react.useState(false);
      const [popped, setPopped] = react.useState(false);
      const [windowBusy, setWindowBusy] = react.useState(false);
      const [position, setPosition] = react.useState(null);
      const canvasRef = react.useRef(null);
      const rootRef = react.useRef(null);
      const dragRef = react.useRef(null);
      const closedRef = react.useRef(readPipClosed());
      // 重连次数与它对应的目标：流进程重建要几秒，重试几次还连不上就别再刷
      const retryCountRef = react.useRef(0);
      const retryKeyRef = react.useRef("");
      // 轮询回调是空依赖的闭包：模式与「用户点名要看」只有走 ref 才拿得到最新值
      const gateRef = react.useRef({ mode: "auto", forced: false });
      const refreshRef = react.useRef(null);
      const pipWindowRef = react.useRef(null);
      const videoPipStopRef = react.useRef(null);
      // 收起时只剩标题行，展开要把之前拖出来的尺寸写回去
      const foldSizeRef = react.useRef(null);
      // 面板出画与不出画时浮窗接法不同（镜像 / 自己连），切换时用计数触发重连
      const feedRef = react.useRef(false);
      const [feedNonce, setFeedNonce] = react.useState(0);
      // 递增它让流 effect 重开一次连接，重试定时器到点后走这里
      const [retryNonce, setRetryNonce] = react.useState(0);

      react.useEffect(() => {
        let cancelled = false;
        let timer = 0;
        const tick = async () => {
          try {
            const next = await callApi("/watch", "GET");
            if (cancelled) return;
            const gate = gateRef.current;
            gate.mode = next?.mode === "manual" ? "manual" : "auto";
            const list = pipVisibleTargets(
              Array.isArray(next?.targets) ? next.targets : [],
              gate.mode,
              gate.forced,
              closedRef.current
            );
            setTargets(list);
            if ((panelFeed !== null) !== feedRef.current) {
              feedRef.current = panelFeed !== null;
              setFeedNonce((value) => value + 1);
            }
            setCurrent((previous) => {
              const same = previous === null
                ? undefined
                : list.find((target) => target.id === previous.id && target.since === previous.since);
              if (same !== undefined) {
                // 目标没换时保留原对象，避免每两秒重连一次 WebSocket
                const identitySame = same.label === previous.label
                  && same.agent?.name === previous.agent?.name
                  && same.session?.title === previous.session?.title;
                return identitySame ? previous : same;
              }
              if (list.length === 0) return null;
              return [...list].sort((left, right) => String(right.since ?? "").localeCompare(String(left.since ?? "")))[0];
            });
          } catch (failure) {
            if (!cancelled) setError(explainError(failure));
          } finally {
            // 「显示画中画」会提前叫一次 tick：清掉上一轮的定时器，避免轮询间隔越叠越短
            clearTimeout(timer);
            if (!cancelled) timer = setTimeout(tick, POLL_MS);
          }
        };
        refreshRef.current = tick;
        void tick();
        return () => {
          cancelled = true;
          clearTimeout(timer);
          refreshRef.current = null;
        };
      }, []);

      react.useEffect(() => {
        const listener = () => {
          // 用户点名要看：忘掉之前关掉的记录，否则同一个目标还会被过滤掉
          closedRef.current = new Set();
          writePipClosed(closedRef.current);
          gateRef.current.forced = true;
          void refreshRef.current?.();
        };
        pipShowListeners.add(listener);
        return () => {
          pipShowListeners.delete(listener);
        };
      }, []);

      react.useEffect(() => {
        if (current === null) return undefined;
        const targetKey = pipTargetKey(current);
        if (retryKeyRef.current !== targetKey) {
          retryKeyRef.current = targetKey;
          retryCountRef.current = 0;
        }
        // 收起会卸载画布；已经弹出时画布得留在文档里，否则置顶窗口停在最后一帧
        if (minimized && !popped) return undefined;
        const canvas = canvasRef.current;
        if (canvas === null) return undefined;
        setStatus("connecting");
        setError(null);
        let retryTimer = 0;
        const handlers = {
          onError: (message) => {
            setError(message);
            // 流进程可能正在重建：隔一会儿重开一次连接，连不上几次就把错误留在浮窗里
            if (message === null || message === undefined) return;
            if (retryCountRef.current >= STREAM_RETRY_LIMIT) return;
            retryCountRef.current += 1;
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => setRetryNonce((value) => value + 1), STREAM_RETRY_MS);
          },
          onState: (next) => {
            if (next === "live") retryCountRef.current = 0;
            setStatus(next);
          },
          onUnsupported: (codec) => setError(NOTE_CODEC_REJECTED + codec + "。")
        };
        // 无头浏览器是 JPEG 帧，没有 WebRTC 可用；独立桌面优先走 WebRTC
        if (current.kind === "browser") return connectJpegStream(canvas, current.streamUrl, handlers);
        // 面板已经在播同一块桌面：镜像它的画布，不再多开一个观看端
        if (panelFeed !== null) {
          setStatus("live");
          return mirrorCanvas(canvas, panelFeed);
        }
        let cancelled = false;
        let stop = null;
        // 浮窗只轮询 /watch；WebRTC 的地址与可用性在 /state 里，换目标时问一次
        fetchState().then((next) => {
          if (cancelled) return;
          stop = connectDesktopStream(canvas, {
            webRtcUrl: next?.webRtcUrl,
            webRtcAvailable: next?.webRtc?.available === true,
            transport: next?.streamTransport,
            streamUrl: current.streamUrl,
            handlers
          });
        }).catch(() => {
          if (cancelled) return;
          stop = connectDesktopStream(canvas, { streamUrl: current.streamUrl, handlers });
        });
        return () => {
          cancelled = true;
          clearTimeout(retryTimer);
          stop?.();
        };
      }, [current, minimized, popped, feedNonce, retryNonce]);

      if (current === null) return null;

      function close() {
        // 关窗就是关整块浮窗：把当前所有目标都记下来，避免另一个标签页下一秒又把它弹回来
        for (const target of targets) closedRef.current.add(pipTargetKey(target));
        writePipClosed(closedRef.current);
        gateRef.current.forced = false;
        // 弹出窗是这个浮窗的另一种显示方式，一起关掉
        if (pipWindowRef.current !== null) {
          pipWindowRef.current.close();
          pipWindowRef.current = null;
        }
        if (videoPipStopRef.current !== null) {
          videoPipStopRef.current();
          videoPipStopRef.current = null;
        }
        setPopped(false);
        setTargets([]);
        setCurrent(null);
      }

      function toggleMinimized() {
        const node = rootRef.current;
        // 收起前先量一次：收起后只剩标题行，展开时按这个尺寸恢复
        if (!minimized && node !== null) {
          foldSizeRef.current = { width: node.offsetWidth, height: node.offsetHeight };
        }
        setMinimized((value) => !value);
      }

      function startDrag(event) {
        if (event.button !== 0) return;
        // 头部按钮是拖拽手柄里的控件：捕获指针会把 pointerup 重定向到头部，
        // click 于是只在头部触发，按钮自己的 onClick 永远等不到
        if (event.target?.closest?.("button")) return;
        const rect = event.currentTarget.parentElement?.getBoundingClientRect();
        dragRef.current = {
          dx: event.clientX - (rect?.left ?? 0),
          dy: event.clientY - (rect?.top ?? 0),
          width: rect?.width ?? 360
        };
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }

      function drag(event) {
        const dragState = dragRef.current;
        if (dragState === null) return;
        const maxX = Math.max(0, (window.innerWidth ?? 1280) - (dragState.width ?? 360) - 8);
        const maxY = Math.max(0, (window.innerHeight ?? 800) - 120);
        setPosition({
          x: Math.min(maxX, Math.max(8, event.clientX - dragState.dx)),
          y: Math.min(maxY, Math.max(8, event.clientY - dragState.dy))
        });
      }

      function endDrag(event) {
        dragRef.current = null;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }

      function openWindow() {
        if (typeof window === "undefined") return;
        const tab = openHandoffTab();
        if (tab) tab.opener = null;
        setWindowBusy(true);
        setError(null);
        void callApi("/window", "POST")
          .then((target) => {
            if (target?.ok !== true) throw userError(NOTE_HANDOFF_FAILED);
            if (typeof target.url !== "string" || target.url.length === 0) throw userError(NOTE_NO_HANDOFF_TARGET);
            if (target.reused === true && tab && tab.location?.href && tab.location.href !== "about:blank") {
              tab.focus?.();
            } else if (tab) {
              tab.location.href = target.url;
            } else {
              const opened = window.open(target.url, "pcwork-handoff", "popup=yes,width=1600,height=1000");
              if (opened) opened.opener = null;
              else setError(NOTE_POPUP_BLOCKED);
            }
          })
          .catch((failure) => {
            if (tab) tab.close();
            setError(explainError(failure));
          })
          .finally(() => setWindowBusy(false));
      }

      async function popOut() {
        const source = canvasRef.current;
        if (source === null) return;
        setError(null);
        if (supportsDocumentPip()) {
          try {
            await popOutDocument(source);
            return;
          } catch (failure) {
            // 桌面端没有 Document PiP 的窗口实现，能进系统画中画就换个出口
            if (!supportsVideoPip()) {
              setError(NOTE_PIP_FAILED);
              return;
            }
          }
        }
        if (!supportsVideoPip()) {
          setError(NOTE_PIP_UNSUPPORTED);
          return;
        }
        // 弹出后浮窗本体只留标题行：画布得留在文档里继续出帧，系统画中画才有画面
        videoPipStopRef.current = popOutVideo(source, {
          onOpen: () => setPopped(true),
          onClose: () => setPopped(false),
          onFail: setError
        });
      }

      /** Document PiP：弹出窗里放一块 2D 画布，逐帧镜像面板画布 */
      async function popOutDocument(source) {
        let ratio = frameRatio(source);
        // 必须在点击回调里同步发起：requestWindow 需要瞬时用户手势
        const pip = await window.documentPictureInPicture.requestWindow({
          width: 480,
          height: Math.round(480 / ratio),
          disallowReturnToOpener: true
        });
        const doc = pip.document;
        // html/body 要有确定高度，canvas 的 height:100% 才成立；窗口比例与画面比例不同时
        // 由 object-fit 留黑边，而不是把桌面拉扁或者裁掉
        const skin = doc.createElement("style");
        skin.textContent = "html,body{height:100%;margin:0;background:#000;overflow:hidden}"
          + "canvas{display:block;width:100%;height:100%;object-fit:contain;background:#000}";
        doc.head.appendChild(skin);
        // 用 2D 画布逐帧镜像，而不是 canvas.captureStream：后者在部分 Chromium
        // 版本里对异步绘制（createImageBitmap）的帧不稳定，弹出窗可能一直黑屏。
        const mirror = doc.createElement("canvas");
        const context = mirror.getContext("2d");
        doc.body.appendChild(mirror);
        // 窗口多大就画多大：固定 960 宽在放大后只剩插值，窗口改小时又会被裁掉一截
        const fit = () => {
          ratio = frameRatio(source);
          const dpr = pip.devicePixelRatio || 1;
          // 等比铺满窗口需要的像素宽；不超过源画布，画得比源还大只会更糊
          const need = Math.max(pip.innerWidth, pip.innerHeight * ratio) * dpr;
          const width = Math.round(source.width > 0 ? Math.min(source.width, need) : need);
          mirror.width = Math.max(1, width);
          mirror.height = Math.max(1, Math.round(mirror.width / ratio));
        };
        let sourceWidth = source.width;
        let sourceHeight = source.height;
        const paint = () => {
          if (source.width !== sourceWidth || source.height !== sourceHeight) {
            sourceWidth = source.width;
            sourceHeight = source.height;
            fit();
          }
          if (source.width > 0 && source.height > 0) {
            context.drawImage(source, 0, 0, mirror.width, mirror.height);
          }
        };
        // 订阅源画布的新帧：弹出窗在后台时 rAF 会停，按刷新率重画既白费又可能冻住画面
        const unwatch = watchCanvasFrames(source, paint);
        const onResize = () => {
          fit();
          paint();
        };
        const stop = () => {
          unwatch();
          pip.removeEventListener("resize", onResize);
          pipWindowRef.current = null;
          setPopped(false);
        };
        pip.addEventListener("resize", onResize);
        pip.addEventListener("pagehide", stop);
        pipWindowRef.current = pip;
        setPopped(true);
        fit();
        paint();
      }

      const style = position === null
        ? { right: 16, bottom: 16 }
        : { left: position.x, top: position.y, right: "auto", bottom: "auto" };
      if (minimized) {
        // 收起后只剩标题行：留着 min-height 与上次拖出来的高度，下面就是一块空白
        style.height = "auto";
        style.minHeight = 0;
        style.resize = "none";
      } else if (foldSizeRef.current !== null) {
        style.width = foldSizeRef.current.width;
        style.height = foldSizeRef.current.height;
      }
      // 同时有独立桌面和无头浏览器时用标签页并列，不再让后出现的顶掉正在看的
      const tabs = targets.length > 1
        ? h("div", { className: "pcw-pip-tabs", key: "tabs" }, targets.map((target) => h("button", {
          className: "pcw-pip-tab",
          key: pipTargetKey(target),
          "data-active": current !== null && target.id === current.id && target.since === current.since,
          title: `${target.label ?? ""} · ${pipAgentLabel(target)} · ${pipSessionLabel(target)}`,
          onClick: () => setCurrent(target)
        }, ui(`${pipTargetLabel(target)} · ${target.agent?.name ?? "未知 agent"}`))))
        : null;
      const meta = h("div", { className: "pcw-pip-meta", key: "meta" }, `${pipSessionLabel(current)} · ${pipAgentLabel(current)}`);
      return h("div", { className: "pcw-pip", style, ref: rootRef }, [
        h("div", {
          className: "pcw-pip-head",
          key: "head",
          onPointerDown: startDrag,
          onPointerMove: drag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag
        }, [
          h("span", { className: "pcw-pip-dot", key: "dot", "data-state": status }),
          h("span", { className: "pcw-pip-title", key: "title", title: current.label }, current.label ?? "PCWork"),
          h("span", { className: "pcw-pip-agent", key: "agent", title: pipAgentLabel(current) }, current.agent?.name ?? ui("未知 agent")),
          h("button", {
            className: "pcw-pip-btn",
            key: "window",
            disabled: windowBusy,
            title: ui("在独立窗口里接手桌面"),
            onClick: openWindow
          }, windowBusy ? ui("打开中…") : ui("接手桌面")),
          h("button", {
            className: "pcw-pip-btn",
            key: "fold",
            onClick: toggleMinimized
          }, minimized ? ui("展开") : ui("收起")),
          h("button", {
            className: "pcw-pip-btn",
            key: "pop",
            disabled: !supportsDocumentPip() && !supportsVideoPip(),
            title: supportsDocumentPip() || supportsVideoPip() ? ui("弹出为画中画") : NOTE_PIP_UNSUPPORTED,
            onClick: popOut
          }, ui("弹出")),
          h("button", { className: "pcw-pip-btn", key: "close", title: ui("关闭"), "aria-label": ui("关闭"), onClick: close }, "×")
        ]),
        minimized ? null : tabs,
        minimized ? null : meta,
        // 收起时画布仍要留在文档里（只是藏起来）：弹出窗还在从它取帧
        minimized && !popped
          ? null
          : h("div", {
              className: "pcw-pip-body",
              key: "body",
              style: minimized ? { display: "none", position: "relative" } : { position: "relative" },
              onDoubleClick: openWindow,
              title: ui("双击在独立窗口里接手桌面")
            }, [
              h("canvas", {
                className: "pcw-pip-canvas",
                key: "canvas",
                ref: canvasRef,
                width: current?.width ?? 0,
                height: current?.height ?? 0,
                "aria-label": ui("预览画面")
              }),
              h(SecureOverlay, { key: "secure" }),
              error === null ? null : h("div", { className: "pcw-pip-empty", key: "error" }, error)
            ])
      ]);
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

    /** 一盏灯装在电视下边框右下角；屏幕阅读器与悬停提示另有文字，不只靠颜色 */
    function PcworkLamp(props) {
      return h("div", { className: "pcw-lamp", role: "status", "aria-live": "polite", title: props.text }, [
        h("span", { className: "pcw-lamp-light", key: "light", "data-state": props.state }),
        h("span", { className: "pcw-sr", key: "text" }, props.text),
      ]);
    }

    /** 预览比例优先用显式配置；auto 按桌面分辨率，尺寸未知时不给比例，交给最小高度兜底 */
    function desktopAspectRatio(desktop, previewAspect) {
      if (PREVIEW_ASPECT_CSS[previewAspect] !== undefined) return PREVIEW_ASPECT_CSS[previewAspect];
      if (desktop === null || desktop === undefined) return undefined;
      if (!(desktop.width > 0) || !(desktop.height > 0)) return undefined;
      return `${desktop.width} / ${desktop.height}`;
    }

    /** 电视外壳：屏幕里放 children，下边框放指示灯 */
    function PcworkTv(props) {
      return h("div", { className: "pcw-tv" }, [
        h("div", { className: "pcw-tv-body", key: "body" }, [
          h("div", {
            className: "pcw-tv-screen",
            key: "screen",
            onDoubleClick: props.onScreenDoubleClick,
            style: props.screenStyle
          }, props.children),
          h("div", { className: "pcw-tv-bar", key: "bar" }, props.lamp ?? null),
        ]),
      ]);
    }

    function PcworkPanel(props) {
      const visible = props.visible !== false;
      // 面板所属对话。open/close 把它带给服务端，用来判断这块桌面归不归本对话
      const mySession = typeof props.sessionId === "string" && props.sessionId.length > 0 ? props.sessionId : null;
      const sessionQuery = mySession === null ? "" : "?session=" + encodeURIComponent(mySession);
      const [state, setState] = react.useState(null);
      const [pollError, setPollError] = react.useState(null);
      const [actionError, setActionError] = react.useState(null);
      const [busy, setBusy] = react.useState(null);
      const [streamError, setStreamError] = react.useState(null);
      // 重连计数：换编码、换分辨率、重试都在这里加一，画面随之重建
      const [streamNonce, setStreamNonce] = react.useState(0);
      // 一次性的提示：例如浏览器解不了 AV1，已经自动退回 H.264
      const [streamNote, setStreamNote] = react.useState(null);
      // 画面当前走哪条路，由接流那边上报；webcodecs 且有画面时才算 WebRTC 没成
      const [streamPath, setStreamPath] = react.useState(null);
      const [streamFallback, setStreamFallback] = react.useState(null);
      // 自动降级只做一次，避免「不支持 → 降级 → 又不支持」的循环
      const fallbackRef = react.useRef(false);
      const canvasRef = react.useRef(null);
      const [snapshot, setSnapshot] = react.useState(null);

      // 每 2 秒刷新状态；卸载时清掉定时器与在途请求的结果
      react.useEffect(() => {
        let cancelled = false;
        let timer = 0;
        const tick = async () => {
          try {
            const next = await fetchState();
            if (cancelled) return;
            setState(next);
            setPollError(null);
          } catch (error) {
            if (cancelled) return;
            setPollError(explainError(error));
          } finally {
            if (!cancelled) timer = setTimeout(tick, POLL_MS);
          }
        };
        void tick();
        return () => {
          cancelled = true;
          clearTimeout(timer);
        };
      }, []);

      const open = Boolean(state?.open);
      const helperConnected = Boolean(state?.helper && !state.helper.error && state.helper.pid !== undefined);
      // 同一个宿主里每个对话共用一份租约，光有 open 分不出这块桌面是谁的：
      // 只有 slot 带着本对话的会话号，或者根本没人在用，才算本对话的。
      // 占用者已经不在时不算占用：这时候打开会先收掉它留下的桌面。
      const slot = state?.slot;
      const held = slot?.owner !== undefined;
      const mine = !held
        || (slot.mine === true && (mySession === null || slot.hostSessionId === undefined || slot.hostSessionId === mySession));
      const occupied = held && !mine && slot.alive !== false;

      /** 操作按钮共用：置 busy → 请求 → 立刻刷新状态 → 复位 */
      const act = react.useCallback(async (name, path, method, label) => {
        setBusy(name);
        setActionError(null);
        try {
          await callApi(path, method);
          setState(await fetchState());
        } catch (error) {
          setActionError(explainError(error, label));
        } finally {
          setBusy(null);
        }
      }, []);

      const takeSnapshot = react.useCallback(async () => {
        setBusy("snapshot");
        setActionError(null);
        try {
          const shot = await callApi("/snapshot", "POST");
          setSnapshot({
            src: shot.url + "?t=" + shot.capturedAt,
            at: shot.capturedAt,
            width: shot.width,
            height: shot.height,
            path: shot.path
          });
          setState(await fetchState());
        } catch (error) {
          setActionError(explainError(error, ui("截取画面")));
        } finally {
          setBusy(null);
        }
      }, []);

      const retryStream = react.useCallback(() => {
        setStreamError(null);
        setStreamNonce((n) => n + 1);
      }, []);

      /**
       * 预览页另开一页。桌面端主窗口拒掉 window.open，改交右栏的内置浏览器，地址用宿主给的镜像。
       */
      const openPreviewPage = react.useCallback(async () => {
        if (typeof window === "undefined") return;
        // 先占一个空白页，等地址回来再跳，否则等 await 过了就被当成弹窗拦掉
        const tab = cannotOpenWindow() ? null : window.open("", "_blank");
        if (tab) tab.opener = null;
        setBusy("preview");
        setActionError(null);
        try {
          const target = await callApi("/preview", "GET");
          if (typeof target?.url !== "string" || target.url.length === 0) throw userError(ui("没有取到预览页地址"));
          // 桌面端的内置浏览器打不开宿主端口，宿主给的镜像地址先换 cookie 再跳
          if (typeof target.mirror === "string" && target.mirror.length > 0 && openInBrowserTab(target.mirror)) {
            if (tab) tab.close();
            return;
          }
          if (tab) tab.location.href = target.url;
          else {
            // 带 noopener 时 window.open 一律回 null，判不出成败，所以这里不带
            const opened = window.open(target.url, "_blank");
            if (opened) opened.opener = null;
            else if (!cannotOpenWindow()) setActionError(ui("浏览器拦下了新标签页：允许弹出窗口后重试"));
          }
        } catch (error) {
          if (tab) tab.close();
          setActionError(explainError(error, ui("打开接手窗口")));
        } finally {
          setBusy(null);
        }
      }, []);

      /** 接手页有完整键盘与指针。桌面端同样交右栏的内置浏览器，面板里的画面只负责看 */
      const openCaptureWindow = react.useCallback(async () => {
        if (typeof window === "undefined") return;
        const tab = cannotOpenWindow() ? null : openHandoffTab();
        if (tab) tab.opener = null;
        setBusy("window");
        setActionError(null);
        try {
          const target = await callApi("/window", "POST");
          if (target?.ok !== true) throw userError(NOTE_HANDOFF_FAILED);
          if (typeof target.url !== "string" || target.url.length === 0) throw userError(NOTE_NO_HANDOFF_TARGET);
          // 桌面端的内置浏览器打不开宿主端口，宿主给的镜像地址先换 cookie 再跳
          if (typeof target.mirror === "string" && target.mirror.length > 0 && openInBrowserTab(target.mirror)) {
            if (tab) tab.close();
            return;
          }
          if (target.reused === true && tab && tab.location?.href && tab.location.href !== "about:blank") {
            tab.focus?.();
          } else if (tab) {
            tab.location.href = target.url;
          } else {
            const opened = window.open(target.url, "pcwork-handoff", "popup=yes,width=1600,height=1000");
            if (opened) opened.opener = null;
            else if (!cannotOpenWindow()) setActionError(NOTE_POPUP_BLOCKED);
          }
        } catch (error) {
          if (tab) tab.close();
          setActionError(explainError(error, ui("打开接手窗口")));
        } finally {
          setBusy(null);
        }
      }, []);

      /** 浮窗关掉之后侧栏是唯一入口：先问一次 /watch，确认有画面再让它出现 */
      const showPip = react.useCallback(async () => {
        setBusy("pip");
        setActionError(null);
        try {
          const watch = await callApi("/watch", "GET");
          const targets = Array.isArray(watch?.targets) ? watch.targets : [];
          if (targets.length === 0) throw userError(ui("没有可看的画面，先打开独立桌面"));
          requestPipShow();
        } catch (error) {
          setActionError(explainError(error, ui("显示画中画")));
        } finally {
          setBusy(null);
        }
      }, []);

      /** 关闭前先确认：关闭会注销会话，正在运行的程序都会结束 */
      const requestClose = react.useCallback(() => {
        if (!open || !mine) return;
        const ok = typeof window === "undefined" || window.confirm(ui("关闭独立桌面？所有程序会被关闭，桌面连接会断开。"));
        if (ok) void act("close", "/close" + sessionQuery, "POST", ui("关闭独立桌面"));
      }, [open, mine, sessionQuery, act]);

      /** 浏览器解不了当前编码：退回 H.264 一次，并把原因写在画面上方 */
      const fallbackCodec = react.useCallback(async (codec) => {
        if (fallbackRef.current || String(codec).startsWith("avc")) {
          setStreamError(NOTE_CODEC_REJECTED + codec + "。");
          return;
        }
        fallbackRef.current = true;
        setStreamNote(NOTE_CODEC_REJECTED + codec + ui("，已切换到 H.264。"));
        try {
          await callApi("/stream", "POST", { codec: "h264" });
          setState(await fetchState());
          setStreamNonce((n) => n + 1);
        } catch (error) {
          setStreamError(explainError(error));
        }
      }, []);

      const showStream = open && mine && visible && streamError === null;

      // 画面只在面板可见且会话打开时连着：关掉面板就断开，不在后台白跑解码
      react.useEffect(() => {
        if (!showStream) return undefined;
        const canvas = canvasRef.current;
        if (canvas === null) return undefined;
        const stop = connectDesktopStream(canvas, {
          webRtcUrl: state?.webRtcUrl,
          webRtcAvailable: state?.webRtc?.available === true,
          streamUrl: boot().streamUrl,
          transport: state?.streamTransport,
          handlers: {
            onError: setStreamError,
            onUnsupported: fallbackCodec,
            onPath: (path, reason) => {
              setStreamPath(path);
              setStreamFallback(reason ?? null);
            }
          }
        });
        // 画中画照着这块画布画，两边不会各自占一个观看端
        panelFeed = canvas;
        return () => {
          if (panelFeed === canvas) panelFeed = null;
          stop();
        };
      }, [showStream, streamNonce, state?.webRtcUrl, state?.webRtc?.available, state?.streamTransport]);

      // 只在 WebRTC 试过但没成时提示：没有通道或按设置选了 WebCodecs 都不算回退
      const rtcNote = streamPath === "webcodecs" && state?.stream?.alive === true
        ? RTC_FALLBACK_NOTES[streamFallback] ?? null
        : null;
      const tvNote = streamNote ?? rtcNote;

      // 开关进行中显示琥珀色；被别的对话占着也显示琥珀，红只留给「没人用」
      const lamp = busy === "open" || busy === "close" || occupied
        ? "busy"
        : (open ? "open" : "closed");
      const lampText = lamp === "busy"
        ? (busy === "open" ? ui("打开中") : busy === "close" ? ui("关闭中") : ui("其他对话占用"))
        : (lamp === "open" ? ui("已打开") : ui("未打开"));

      /** 信息只用一两行：会话、帧率、尺寸一行，桌面服务断开或有人排队时才有第二行 */
      const infoLines = open && mine
        ? [
            `#${state?.sessionId ?? "?"}`
              + (state.stream?.alive ? ` · ${state.stream.fps} fps` : "")
              + (state.desktop?.width !== undefined ? ` · ${state.desktop.width}×${state.desktop.height}` : ""),
            [
              helperConnected ? null : ui("桌面服务未连接"),
              state?.slot?.waiting > 0 ? ui(`等待队列 ${state.slot.waiting} 个`) : null,
            ].filter((item) => item !== null).join(" · "),
          ].filter((line) => line.length > 0)
        : [];

      // 被别的对话占着：说清是谁占的，以及什么时候能再打开
      const occupiedText = typeof slot?.hostSessionTitle === "string" && slot.hostSessionTitle.length > 0
        ? ui(`另一个对话正在使用独立桌面（${slot.hostSessionTitle}）。等它关闭后再打开。`)
        : ui("另一个对话正在使用独立桌面。等它关闭后再打开。");

      // 电视框始终按桌面尺寸定形，关闭态和流断开时也占住同样的位置，不塌成一条
      const tvScreenAspect = desktopAspectRatio(state?.desktop, state?.previewAspect);
      const tvScreenStyle = tvScreenAspect === undefined
        ? { minHeight: "160px" }
        : { aspectRatio: tvScreenAspect };
      const tvScreen = showStream
        ? [
            h("canvas", {
              key: "canvas",
              ref: canvasRef,
              width: state?.desktop?.width ?? 1280,
              height: state?.desktop?.height ?? 800,
              "aria-label": ui("独立桌面预览画面")
            }),
            h(SecureOverlay, { key: "secure" }),
            tvNote === null ? null : h("div", { className: "pcw-tv-note", key: "note" }, tvNote)
          ]
        : h("div", {
            className: "pcw-tv-off",
            key: "off",
            role: streamError === null ? "status" : "alert",
            "aria-live": streamError === null ? "polite" : undefined,
            "data-error": String(streamError !== null)
          }, [
            h("span", { key: "msg" }, streamError !== null
              ? streamError
              : (occupied ? occupiedText : (open ? ui("面板未激活，预览暂停。") : ui("独立桌面未打开。")))),
            streamError === null
              ? null
              : h("button", { className: "pcw-btn", type: "button", onClick: retryStream, key: "retry" }, ui("重试预览"))
          ]);

      // 非 Windows 宿主：工具本来就不注册，面板只说明现状，不摆一串点了必然失败的按钮
      if (state !== null && state.supported === false) {
        return h("div", { className: "pcw-root" }, [
          h(PcworkTv, {
            key: "tv",
            lamp: h(PcworkLamp, { key: "lamp", state: "closed", text: ui("当前系统不支持") }),
            screenStyle: tvScreenStyle,
          },
            h("div", { className: "pcw-tv-off", key: "off", role: "status", "aria-live": "polite" },
              ui("PCWork 只支持 Windows，桌面工具、预览与输入都不可用。"))
          ),
          h("div", { className: "pcw-info", key: "info" }, [
            h("span", { className: "pcw-info-line", key: "os", "data-lead": "true" }, ui("当前系统：") + (state.platformName ?? ui("未知"))),
          ]),
        ]);
      }

      return h("div", { className: "pcw-root" }, [
        h(PcworkTv, {
          key: "tv",
          lamp: h(PcworkLamp, { key: "lamp", state: lamp, text: lampText }),
          screenStyle: tvScreenStyle,
          onScreenDoubleClick: showStream && busy === null ? () => void openCaptureWindow() : undefined,
        }, tvScreen),

        infoLines.length === 0
          ? null
          : h("div", { className: "pcw-info", key: "info" }, infoLines.map((line, index) =>
              h("span", { className: "pcw-info-line", key: index, "data-lead": String(index === 0), title: line }, line)
            )),

        open && mine
          ? h("details", { className: "pcw-details", key: "more" }, [
              h("summary", { key: "summary" }, ui("详细信息")),
              h("div", { className: "pcw-grid", key: "grid" }, [
                h(Field, {
                  key: "frames",
                  label: ui("累计帧"),
                  value: state?.stream?.frames !== undefined
                    ? state.stream.frames.toLocaleString()
                    : (state?.sidecar?.frames !== undefined ? state.sidecar.frames.toLocaleString() : "—"),
                }),
                h(Field, {
                  key: "mbit",
                  label: ui("码率"),
                  value: state?.stream?.mbit !== undefined ? `${state.stream.mbit} Mbit/s` : "—",
                }),
                h(Field, {
                  key: "codec",
                  label: ui("编码"),
                  value: state?.stream?.codec !== undefined
                    ? `${String(state.stream.codec).toUpperCase()}${state.stream.width ? ` ${state.stream.width}×${state.stream.height}` : ""}`
                    : "—",
                }),
                h(Field, {
                  key: "pid",
                  label: ui("桌面服务"),
                  value: helperConnected ? `pid ${state.helper.pid}` : ui("未连接"),
                }),
                h(Field, {
                  key: "fg",
                  label: ui("当前窗口"),
                  value: helperConnected && state.helper.foreground ? state.helper.foreground : "—",
                  title: state?.helper?.foreground,
                }),
              ]),
            ])
          : null,

        state?.setup !== undefined && state.setup.state !== "ready"
          ? h("div", { className: "pcw-card", key: "setup" }, [
              h("div", { className: "pcw-head", key: "head" }, [
                h("span", { className: "pcw-title", key: "t" }, ui("准备独立桌面")),
              ]),
              h("div", { className: "pcw-empty", key: "body" }, [
                h("span", { key: "msg", role: "status", "aria-live": "polite" }, state.setup.hint ?? state.setup.message ?? ""),
                h("div", { className: "pcw-actions", key: "act" }, [
                  (state.setup.next ?? []).includes("credential")
                    ? h("button", { className: "pcw-btn", type: "button", disabled: busy !== null, onClick: () => act("credential", "/credential", "POST", ui("设置登录密码")), key: "credential" }, busy === "credential" ? ui("等待输入…") : ui("设置登录密码"))
                    : null,
                  state.setup.state === "launcher_missing" || state.setup.state === "launcher_outdated" || state.setup.state === "requires_child_session"
                    ? h("button", { className: "pcw-btn", type: "button", disabled: busy !== null, onClick: () => act("install", "/install", "POST", state.setup.state === "launcher_outdated" ? ui("更新启动器") : ui("安装启动器")), key: "install" }, busy === "install"
                      ? (state.setup.state === "launcher_outdated" ? ui("更新中…") : ui("安装中…"))
                      : (state.setup.state === "launcher_outdated" ? ui("更新启动器") : ui("安装并开启")))
                    : null,
                  state.setup.state === "unknown"
                    ? h("button", { className: "pcw-btn", type: "button", disabled: busy !== null, onClick: () => act("setup", "/setup", "GET", ui("检查环境")), key: "recheck" }, busy === "setup" ? ui("检查中…") : ui("重新检查"))
                    : null,
                ]),
              ]),
            ])
          : null,

        h("div", { className: "pcw-actions", key: "actions" }, [
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || open || occupied, onClick: () => act("open", "/open" + sessionQuery, "POST", ui("打开独立桌面")), key: "open" }, busy === "open" ? ui("打开中…") : ui("打开独立桌面")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine, onClick: requestClose, key: "close" }, busy === "close" ? ui("关闭中…") : ui("关闭独立桌面")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine || !helperConnected, onClick: takeSnapshot, key: "snap" }, busy === "snapshot" ? ui("截取中…") : ui("截取画面")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine || !helperConnected, onClick: openCaptureWindow, key: "window" }, busy === "window" ? ui("打开中…") : ui("打开接手窗口")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine || !helperConnected, onClick: openPreviewPage, key: "preview" }, ui("打开预览页")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || occupied, onClick: showPip, key: "pip" }, ui("显示画中画")),
        ]),

        actionError ? h("div", { className: "pcw-err", key: "action-error", role: "alert" }, actionError) : null,
        pollError ? h("div", { className: "pcw-err", key: "poll-error", role: "alert" }, pollError) : null,

        snapshot
          ? h("div", { className: "pcw-card", key: "snapshot" }, [
              h("div", { className: "pcw-head", key: "head" }, [
                h("span", { className: "pcw-title", key: "t" }, ui("最近截取")),
                h("span", { className: "pcw-foot", key: "at" }, new Date(snapshot.at).toLocaleTimeString()),
              ]),
              h("div", { className: "pcw-frame", key: "frame" }, [
                h("img", { src: snapshot.src, alt: ui("最近截取的画面"), key: "img" }),
              ]),
              h("div", { className: "pcw-foot", key: "path", title: snapshot.path }, `${snapshot.path} · ${snapshot.width}×${snapshot.height}`),
            ])
          : null,
      ]);
    }

    /** profile 条目 id：设置服务的命名空间，与 cordis.patch.yml 里那一行同名 */
    const SETTINGS_NS = "pcwork";
    /** 设置分区文案的 locale 命名空间 */
    const SETTINGS_LOCALE = "dsh-pcwork/settings";
    /** 设置分区改的字段：键就是 profile 配置键，页面按这个顺序排 */
    const SETTINGS_FIELDS = [
      "streamCodec", "streamTransport", "streamFps", "streamWidth", "streamHeight",
      "desktopWidth", "desktopHeight", "previewAspect", "pipMode", "idleCloseSeconds", "idleRenewMaxSeconds",
      "browserPath", "browserDriver", "passwordMode", "passwordEnvVar", "keepSessionWhenClosed",
      "takeOverForeignChildSession",
    ];
    /** 出流编码族，与 Config 里那个枚举同序 */
    const CODEC_VALUES = ["auto", "h264", "hevc", "av1"];
    /** 预览传输，与 Config 里那个枚举同序 */
    const TRANSPORT_VALUES = ["auto", "webcodecs"];
    /** 画中画出现时机，与 Config 里那个枚举同序 */
    const PIP_VALUES = ["auto", "manual"];
    /** 预览比例，与 Config 里那个枚举同序 */
    const PREVIEW_VALUES = ["auto", "16:9", "16:10", "4:3", "21:9"];
    /** 网页操作驱动，与 Config 里那个枚举同序 */
    const BROWSER_DRIVER_VALUES = ["auto", "playwright-cli", "agent-browser", "none"];
    /** 凭据通道，与 Config 里那个枚举同序 */
    const PASSWORD_MODE_VALUES = ["dpapi", "env", "none"];
    /** 固定比例对应的 CSS 值；auto 不在表里，按桌面实际宽高计算 */
    const PREVIEW_ASPECT_CSS = {
      "16:9": "16 / 9",
      "16:10": "16 / 10",
      "4:3": "4 / 3",
      "21:9": "21 / 9",
    };

    /** 设置分区文案：zh 与 en 必须齐全（locale 服务的约定） */
    const SETTINGS_DICTIONARY = {
      zh: {
        nav: "PCWork",
        title: "PCWork",
        intro: "设置独立桌面的画面、尺寸、预览、画中画与会话时长。",
        codec: "画面编码",
        codecHint: "按硬件自动选择编码器；当前浏览器无法解码时切换到 H.264。",
        transport: "预览传输",
        transportHint: "自动先试 WebRTC，连不上改用 WebCodecs。本机连接时 WebCodecs 少一层抖动缓冲，延迟更低；重新打开预览生效。",
        fps: "帧率",
        fpsHint: "画面捕获的帧率，保存后立即重启预览。",
        output: "画面尺寸",
        outputHint: "预览画面的输出尺寸；原始尺寸表示不缩放，也可以直接填写宽高。",
        desktop: "桌面尺寸",
        desktopHint: "独立桌面的分辨率；跟随主显示器时使用主显示器的尺寸。也可以直接填写宽高，两项都大于 0 才生效。独立桌面开着时修改会重新设置桌面。",
        width: "宽",
        height: "高",
        previewAspect: "预览比例",
        previewAspectHint: "跟随桌面时按桌面实际分辨率显示；固定比例只改变预览外框，画面等比缩放。",
        aspectAuto: "跟随桌面",
        pip: "画中画",
        pipHint: "自动：有新画面就出现；手动：只在侧栏点「显示画中画」之后出现。",
        idleClose: "空闲自动关闭（秒）",
        idleCloseHint: "多久没有操作后自动关闭独立桌面；0 表示不自动关闭。",
        idleRenew: "单次续期上限（秒）",
        idleRenewHint: "每次续期最多延长多少秒；0 表示不能续期，更长的等待需要分次续期。",
        tabsLabel: "设置分类",
        tabBasic: "基础",
        tabAdvanced: "高级",
        advancedIntro: "以下选项从下一次打开或关闭浏览器、桌面时生效。",
        groupBrowser: "浏览器",
        browserPath: "浏览器可执行文件",
        browserPathHint: "Chrome 或 Edge 的完整路径；留空自动查找。",
        browserDriver: "页面操作驱动",
        browserDriverHint: "自动依次查找 playwright-cli 和 agent-browser；「仅 CDP」只返回调试地址，页面操作交给你的 CDP 客户端。",
        browserDriverNone: "仅 CDP",
        groupSession: "子会话",
        keepSession: "关闭时保留子会话",
        keepSessionHint: "排障用。关闭桌面后仍保留子会话，它会一直占用 Windows 唯一的子会话名额，直到手动注销或重启电脑。",
        takeOver: "强制接管被占用的会话",
        takeOverHint: "打开桌面时，如果子会话名额被其它程序或用户占用，会注销占用名额的 Windows 会话；其中运行的程序和未保存的内容都会丢失。",
        groupCredential: "凭据",
        passwordMode: "凭据通道",
        passwordModeHint: "DPAPI：使用 PCWork 面板保存的密码；环境变量：读取「密码环境变量」里填的变量名；不使用密码：跳过凭据读取，仅用于调试，DSH 宿主无法建立独立桌面。",
        env: "环境变量",
        passwordModeNone: "不使用密码（调试）",
        passwordEnvVar: "密码环境变量",
        passwordEnvVarHint: "「环境变量」通道读取的变量名。",
        on: "开启",
        off: "关闭",
        auto: "自动",
        manual: "手动",
        native: "原始尺寸",
        follow: "跟随主显示器",
        reset: "恢复默认",
        unavailable: "设置只能在插件运行时修改。",
        readOnly: "当前配置由更高优先级的来源管理，不能修改。",
        save: "保存",
        saving: "保存中…",
        saveFailed: "保存失败，草稿已保留。",
      },
      en: {
        nav: "PCWork",
        title: "PCWork",
        intro: "Configure the preview stream, desktop size, preview aspect, picture-in-picture, and session limits.",
        codec: "Stream codec",
        codecHint: "Picks an encoder for the available hardware. Falls back to H.264 when the current browser cannot decode the selected codec.",
        transport: "Preview transport",
        transportHint: "Auto tries WebRTC first and falls back to WebCodecs. On local connections, WebCodecs skips the jitter buffer and adds less latency. Reopen the preview to apply.",
        fps: "Frame rate",
        fpsHint: "Capture frame rate. Saving restarts the preview.",
        output: "Frame size",
        outputHint: "Output size of the preview stream. Original size means no scaling; you can also fill in width and height directly.",
        desktop: "Desktop size",
        desktopHint: "Resolution of the dedicated desktop. Follow primary display uses the primary display's current size. You can also enter width and height directly; both must be greater than 0. Changing it while the desktop is open resets the desktop.",
        width: "Width",
        height: "Height",
        previewAspect: "Preview aspect",
        previewAspectHint: "Follow desktop uses the desktop's actual resolution; fixed ratios change only the preview frame, with the picture scaled to fit.",
        aspectAuto: "Follow desktop",
        pip: "Picture-in-picture",
        pipHint: "Auto shows it whenever a viewable stream starts; manual shows it only after you click the picture-in-picture button in the sidebar.",
        idleClose: "Idle auto-close (seconds)",
        idleCloseHint: "Close the dedicated desktop after this many seconds without activity; 0 disables auto-close.",
        idleRenew: "Max renewal (seconds)",
        idleRenewHint: "Longest single renewal in seconds; 0 disables renewal, longer waits need multiple renewals.",
        tabsLabel: "Settings sections",
        tabBasic: "Basic",
        tabAdvanced: "Advanced",
        advancedIntro: "These options take effect the next time a browser or desktop is opened or closed.",
        groupBrowser: "Browser",
        browserPath: "Browser executable",
        browserPathHint: "Full path to Chrome or Edge; leave empty to detect automatically.",
        browserDriver: "Page driver",
        browserDriverHint: "Auto tries playwright-cli, then agent-browser. CDP only returns the debug address; use your own CDP client to drive the page.",
        browserDriverNone: "CDP only",
        groupSession: "Child session",
        keepSession: "Keep child session on close",
        keepSessionHint: "Diagnostic switch. Closing the desktop keeps the child session, which keeps occupying the single Windows child-session slot until you log it off or restart the computer.",
        takeOver: "Take over an occupied session",
        takeOverHint: "When opening the desktop, if another program or user holds the child-session slot, the Windows session holding it is logged off; running programs and unsaved work in it are lost.",
        groupCredential: "Credentials",
        passwordMode: "Credential source",
        passwordModeHint: "DPAPI: uses the password saved in the PCWork panel; Environment: reads the variable named in Password variable; No password: skips credential lookup and is for debugging only. DSH hosts cannot create a desktop with it.",
        env: "Environment",
        passwordModeNone: "No password (debug)",
        passwordEnvVar: "Password environment variable",
        passwordEnvVarHint: "Variable read when the credential source is Environment.",
        on: "On",
        off: "Off",
        auto: "Auto",
        manual: "Manual",
        native: "Original size",
        follow: "Follow primary display",
        reset: "Reset",
        unavailable: "Settings can be changed only while the plugin is running.",
        readOnly: "A higher-priority source manages this configuration.",
        save: "Save",
        saving: "Saving…",
        saveFailed: "Save failed; the draft was kept.",
      },
    };

    /**
     * 编码族字段的规格：枚举值原样读写，auto 是默认值，按 unset 提交。
     */
    const codecSpec = {
      field: "streamCodec",
      format: (value) => (CODEC_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!CODEC_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 传输偏好的规格：auto 是默认值，按 unset 提交 */
    const transportSpec = {
      field: "streamTransport",
      format: (value) => (TRANSPORT_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!TRANSPORT_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 画中画时机的规格：auto 是默认值，按 unset 提交 */
    const pipSpec = {
      field: "pipMode",
      format: (value) => (PIP_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!PIP_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /** 预览比例的规格：auto 是默认值，按 unset 提交 */
    const previewSpec = {
      field: "previewAspect",
      format: (value) => (PREVIEW_VALUES.includes(value) ? value : "auto"),
      parse: (text) => {
        if (!PREVIEW_VALUES.includes(text)) return undefined;
        return text === "auto" ? { kind: "clear" } : { kind: "set", value: text };
      },
    };

    /**
     * 数值字段的规格：屏幕上是十进制文本，提交时还原成整数。
     * 填回字段默认值等同「恢复默认」，按 unset 提交，profile 里不留这条覆盖。
     * @param {string} field 配置键
     * @param {number} fallback 该键在 Config 里的默认值
     */
    function numberSpec(field, fallback) {
      return {
        field,
        format: (value) => String(value === undefined || value === null ? fallback : value),
        parse: (text) => {
          const trimmed = String(text).trim();
          const number = Number(trimmed);
          if (trimmed === "" || !Number.isInteger(number) || number < 0) return undefined;
          return number === fallback ? { kind: "clear" } : { kind: "set", value: number };
        },
      };
    }

    /**
     * 枚举字段的规格：默认值按 unset 提交，其余值原样写入。
     * @param {string} field 配置键
     * @param {string[]} values 可选值
     * @param {string} fallback 默认值
     */
    function enumSpec(field, values, fallback) {
      return {
        field,
        format: (value) => (values.includes(value) ? value : fallback),
        parse: (text) => {
          if (!values.includes(text)) return undefined;
          return text === fallback ? { kind: "clear" } : { kind: "set", value: text };
        },
      };
    }

    /**
     * 文本字段的规格：空串与默认值按 unset 提交，保留用户填写的其余文本。
     * @param {string} field 配置键
     * @param {string} fallback 默认值
     */
    function textSpec(field, fallback) {
      return {
        field,
        format: (value) => (value === undefined || value === null ? fallback : String(value)),
        parse: (text) => {
          const value = String(text).trim();
          return value === "" || value === fallback ? { kind: "clear" } : { kind: "set", value };
        },
      };
    }

    /**
     * 布尔字段的规格：两个固定选项，默认值按 unset 提交。
     * @param {string} field 配置键
     * @param {boolean} fallback 默认值
     */
    function booleanSpec(field, fallback) {
      return {
        field,
        format: (value) => String(value === undefined || value === null ? fallback : value),
        parse: (text) => {
          if (text !== "true" && text !== "false") return undefined;
          const value = text === "true";
          return value === fallback ? { kind: "clear" } : { kind: "set", value };
        },
      };
    }

    /**
     * 设置页的控制器：把共享表单包成一个快照 store（组件读）和四个动作（组件写）。
     * 草稿、修订号与保存结果都由 SettingsFormModel 管，这里只负责投影成组件认得的形状。
     * @param {object} scope `ctx.configForms.get(命名空间)` 给的表单
     */
    function createSettingsController(scope) {
      const form = new primitives.SettingsFormModel(scope, [
        codecSpec,
        transportSpec,
        numberSpec("streamFps", 30),
        numberSpec("streamWidth", 0),
        numberSpec("streamHeight", 0),
        numberSpec("desktopWidth", 0),
        numberSpec("desktopHeight", 0),
        previewSpec,
        pipSpec,
        numberSpec("idleCloseSeconds", 300),
        numberSpec("idleRenewMaxSeconds", 3600),
        textSpec("browserPath", ""),
        enumSpec("browserDriver", BROWSER_DRIVER_VALUES, "auto"),
        enumSpec("passwordMode", PASSWORD_MODE_VALUES, "dpapi"),
        textSpec("passwordEnvVar", "PCWORK_DESKTOP_PASSWORD"),
        booleanSpec("keepSessionWhenClosed", false),
        booleanSpec("takeOverForeignChildSession", false),
      ]);
      /** 每次重渲染取一致的一帧：宿主的表单状态 + 十一个字段各自的草稿 */
      const project = () => {
        const fields = {};
        for (const field of SETTINGS_FIELDS) fields[field] = form.field(field);
        return { shell: form.shell(), fields };
      };
      return {
        hooks: { pcworkSettings: form.bind(project) },
        actions: form.actions(),
        dispose: () => form.dispose(),
      };
    }

    /**
     * 选择器的选项表：当前值不在预设里时补一项，选择器才不会出现无选中态。
     * @param {Array<object>} presets 预设项，带 value 与 label
     * @param {string} current 当前生效值
     * @param {string} currentLabel 补进来那项的文案
     */
    function withCurrent(presets, current, currentLabel) {
      if (presets.some((preset) => preset.value === current)) return presets;
      return [{ value: current, label: currentLabel }, ...presets];
    }

    /**
     * 一组预设值：标签、提示与恢复默认。选中即暂存，保存才写进配置。
     * @param {object} props {id, label, hint, extra, options, value, currentLabel, overridden, disabled, resetLabel, onSelect, onReset}
     */
    function ChoiceField(props) {
      const options = withCurrent(props.options, props.value, props.currentLabel);
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h(primitives.SegmentedControl, {
          key: "control",
          id: props.id,
          label: props.label,
          value: props.value,
          options: options.map((option) => ({ value: option.value, label: option.label })),
          disabled: props.disabled,
          onChange: (next) => props.onSelect(options.find((option) => option.value === next)),
        }),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
        props.extra ?? null,
      ]);
    }

    /**
     * 宽高直接输入：预设之外的分辨率，两个输入都大于 0 才生效。
     * @param {object} props {id, width, height, widthLabel, heightLabel, disabled, onWidth, onHeight}
     */
    function SizeRow(props) {
      return h("div", { className: "pcw-set-sizes", key: "sizes" }, [
        h("label", { className: "pcw-set-size", key: "width" }, [
          h("span", { key: "label" }, props.widthLabel),
          h("input", {
            key: "input",
            id: `${props.id}-width`,
            className: "pcw-set-input",
            type: "number",
            min: "0",
            step: "1",
            inputMode: "numeric",
            value: props.width,
            disabled: props.disabled,
            onChange: (event) => props.onWidth(event.target.value),
          }),
        ]),
        h("span", { className: "pcw-set-times", key: "times", "aria-hidden": "true" }, "×"),
        h("label", { className: "pcw-set-size", key: "height" }, [
          h("span", { key: "label" }, props.heightLabel),
          h("input", {
            key: "input",
            id: `${props.id}-height`,
            className: "pcw-set-input",
            type: "number",
            min: "0",
            step: "1",
            inputMode: "numeric",
            value: props.height,
            disabled: props.disabled,
            onChange: (event) => props.onHeight(event.target.value),
          }),
        ]),
      ]);
    }

    /**
     * 单个数值输入：标题、可选的恢复默认和输入框。
     * @param {object} props {id, label, hint, value, overridden, disabled, resetLabel, onChange, onReset}
     */
    function NumberField(props) {
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h("input", {
          key: "input",
          id: props.id,
          className: "pcw-set-input",
          type: "number",
          min: "0",
          step: "1",
          inputMode: "numeric",
          value: props.value,
          disabled: props.disabled,
          "aria-label": props.label,
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
      ]);
    }

    /**
     * 单个文本输入：标题、可选的恢复默认和输入框。
     * @param {object} props {id, label, hint, value, overridden, disabled, resetLabel, placeholder, onChange, onReset}
     */
    function TextField(props) {
      return h("div", { className: "pcw-set-field" }, [
        h("div", { className: "pcw-set-head", key: "head" }, [
          h("span", { className: "pcw-set-label", key: "label" }, props.label),
          props.overridden
            ? h("button", {
                key: "reset",
                type: "button",
                className: "pcw-reset",
                disabled: props.disabled,
                onClick: props.onReset,
              }, props.resetLabel)
            : null,
        ]),
        h("input", {
          key: "input",
          id: props.id,
          className: "pcw-set-input pcw-set-input-wide",
          type: "text",
          value: props.value,
          placeholder: props.placeholder,
          disabled: props.disabled,
          "aria-label": props.label,
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h("div", { className: "pcw-set-hint", key: "hint" }, props.hint) : null,
      ]);
    }

    /**
     * 设置分区：基础页放出流、尺寸、预览与会话时长，高级页放浏览器、凭据与名额策略。
     * props 由槽位注入：`t`，以及控制器给的 `edit / resetField / save / discard`。
     * @param {object} props 槽位注入的 props
     */
    function PcworkSettingsPage(props) {
      const t = props.t;
      const { shell, fields } = props.usePcworkSettings((snapshot) => snapshot);
      const disabled = !shell.writable;
      const [activeTab, setActiveTab] = react.useState("basic");
      const tabs = [
        { id: "basic", label: t("tabBasic") },
        { id: "advanced", label: t("tabAdvanced") },
      ];
      const onTabKeyDown = (event) => {
        const index = tabs.findIndex((tab) => tab.id === activeTab);
        let nextIndex;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
        else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = tabs.length - 1;
        else return;
        event.preventDefault();
        const next = tabs[nextIndex];
        setActiveTab(next.id);
        if (typeof document !== "undefined") document.getElementById(`pcwork-settings-tab-${next.id}`)?.focus();
      };
      const codecOptions = [
        { value: "auto", label: t("auto") },
        { value: "h264", label: "H.264" },
        { value: "hevc", label: "H.265" },
        { value: "av1", label: "AV1" },
      ];
      const transportOptions = [
        { value: "auto", label: t("auto") },
        { value: "webcodecs", label: "WebCodecs" },
      ];
      const fpsOptions = [15, 30, 60].map((value) => ({ value: String(value), label: `${value} fps` }));
      const previewOptions = [
        { value: "auto", label: t("aspectAuto") },
        { value: "16:9", label: "16:9" },
        { value: "16:10", label: "16:10" },
        { value: "4:3", label: "4:3" },
        { value: "21:9", label: "21:9" },
      ];
      const browserDriverOptions = [
        { value: "auto", label: t("auto") },
        { value: "playwright-cli", label: "playwright-cli" },
        { value: "agent-browser", label: "agent-browser" },
        { value: "none", label: t("browserDriverNone") },
      ];
      const passwordModeOptions = [
        { value: "dpapi", label: "DPAPI" },
        { value: "env", label: t("env") },
        { value: "none", label: t("passwordModeNone") },
      ];
      const booleanOptions = [
        { value: "false", label: t("off") },
        { value: "true", label: t("on") },
      ];
      // 尺寸是宽高一组：选中值就是两者拼成的键，宽对上了高没对上时不会误显示成某个预设
      const outputOptions = [
        { value: "0x0", width: 0, height: 0, label: t("native") },
        { value: "1280x720", width: 1280, height: 720, label: "1280×720" },
        { value: "1920x1080", width: 1920, height: 1080, label: "1920×1080" },
      ];
      const desktopOptions = [
        { value: "0x0", width: 0, height: 0, label: t("follow") },
        { value: "1280x800", width: 1280, height: 800, label: "1280×800" },
        { value: "1600x900", width: 1600, height: 900, label: "1600×900" },
        { value: "1920x1080", width: 1920, height: 1080, label: "1920×1080" },
        { value: "2560x1440", width: 2560, height: 1440, label: "2560×1440" },
      ];
      /** 尺寸是宽高一组：一次点击写两个字段，保存时合成同一份修改 */
      const chooseOutput = (option) => {
        props.edit("streamWidth", String(option.width));
        props.edit("streamHeight", String(option.height));
      };
      const chooseDesktop = (option) => {
        props.edit("desktopWidth", String(option.width));
        props.edit("desktopHeight", String(option.height));
      };
      /** 直接填宽高时补齐另一项，避免只改一边被当成原始尺寸或跟随主显示器 */
      const editStreamWidth = (text) => {
        props.edit("streamWidth", text);
        if (Number(text) > 0 && !(Number(fields.streamHeight.text) > 0)) props.edit("streamHeight", "720");
      };
      const editStreamHeight = (text) => {
        props.edit("streamHeight", text);
        if (Number(text) > 0 && !(Number(fields.streamWidth.text) > 0)) props.edit("streamWidth", "1280");
      };
      const editDesktopWidth = (text) => {
        props.edit("desktopWidth", text);
        if (Number(text) > 0 && !(Number(fields.desktopHeight.text) > 0)) props.edit("desktopHeight", "800");
      };
      const editDesktopHeight = (text) => {
        props.edit("desktopHeight", text);
        if (Number(text) > 0 && !(Number(fields.desktopWidth.text) > 0)) props.edit("desktopWidth", "1280");
      };
      const outside = `${fields.streamWidth.text}x${fields.streamHeight.text}`;
      const outsideLabel = `${fields.streamWidth.text}×${fields.streamHeight.text}`;
      const desktop = `${fields.desktopWidth.text}x${fields.desktopHeight.text}`;
      const desktopLabel = `${fields.desktopWidth.text}×${fields.desktopHeight.text}`;
      return h("div", { className: "pcw-set-section" }, [
        h("h2", { className: "pcw-set-section-title", key: "title" }, t("title")),
        h("p", { className: "pcw-set-section-intro", key: "intro" }, t("intro")),
        h(primitives.SettingsForm, {
          state: shell,
          labels: {
            unavailable: t("unavailable"),
            readOnly: t("readOnly"),
            save: t("save"),
            saving: t("saving"),
            saveFailed: t("saveFailed"),
          },
          onSave: props.save,
          onDiscard: props.discard,
        }, [
          h("div", {
            key: "tabs",
            className: "pcw-set-tabs",
            role: "tablist",
            "aria-label": t("tabsLabel"),
            onKeyDown: onTabKeyDown,
          }, tabs.map((tab) => h("button", {
            key: tab.id,
            id: `pcwork-settings-tab-${tab.id}`,
            type: "button",
            role: "tab",
            className: "pcw-set-tab",
            "data-active": activeTab === tab.id ? "true" : "false",
            "aria-selected": activeTab === tab.id ? "true" : "false",
            "aria-controls": `pcwork-settings-panel-${tab.id}`,
            tabIndex: activeTab === tab.id ? 0 : -1,
            onClick: () => setActiveTab(tab.id),
          }, tab.label))),
          h("div", {
            key: "basic",
            className: "pcw-set-panel",
            id: "pcwork-settings-panel-basic",
            role: "tabpanel",
            "aria-labelledby": "pcwork-settings-tab-basic",
            hidden: activeTab !== "basic",
          }, [
          h(ChoiceField, {
            key: "codec",
            id: "pcwork-settings-codec",
            label: t("codec"),
            hint: t("codecHint"),
            resetLabel: t("reset"),
            options: codecOptions,
            value: fields.streamCodec.text,
            currentLabel: fields.streamCodec.text,
            overridden: fields.streamCodec.overridden,
            disabled,
            onSelect: (option) => props.edit("streamCodec", option.value),
            onReset: () => props.resetField("streamCodec"),
          }),
          h(ChoiceField, {
            key: "transport",
            id: "pcwork-settings-transport",
            label: t("transport"),
            hint: t("transportHint"),
            resetLabel: t("reset"),
            options: transportOptions,
            value: fields.streamTransport.text,
            currentLabel: fields.streamTransport.text,
            overridden: fields.streamTransport.overridden,
            disabled,
            onSelect: (option) => props.edit("streamTransport", option.value),
            onReset: () => props.resetField("streamTransport"),
          }),
          h(ChoiceField, {
            key: "fps",
            id: "pcwork-settings-fps",
            label: t("fps"),
            hint: t("fpsHint"),
            resetLabel: t("reset"),
            options: fpsOptions,
            value: fields.streamFps.text,
            currentLabel: fields.streamFps.text,
            overridden: fields.streamFps.overridden,
            disabled,
            onSelect: (option) => props.edit("streamFps", option.value),
            onReset: () => props.resetField("streamFps"),
          }),
          h(ChoiceField, {
            key: "output",
            id: "pcwork-settings-output",
            label: t("output"),
            hint: t("outputHint"),
            resetLabel: t("reset"),
            options: outputOptions,
            value: outside,
            currentLabel: outsideLabel,
            overridden: fields.streamWidth.overridden || fields.streamHeight.overridden,
            disabled,
            onSelect: chooseOutput,
            onReset: () => {
              props.resetField("streamWidth");
              props.resetField("streamHeight");
            },
            extra: h(SizeRow, {
              id: "pcwork-settings-output",
              width: fields.streamWidth.text,
              height: fields.streamHeight.text,
              widthLabel: t("width"),
              heightLabel: t("height"),
              disabled,
              onWidth: editStreamWidth,
              onHeight: editStreamHeight,
            }),
          }),
          h(ChoiceField, {
            key: "desktop",
            id: "pcwork-settings-desktop",
            label: t("desktop"),
            hint: t("desktopHint"),
            resetLabel: t("reset"),
            options: desktopOptions,
            value: desktop,
            currentLabel: desktopLabel,
            overridden: fields.desktopWidth.overridden || fields.desktopHeight.overridden,
            disabled,
            onSelect: chooseDesktop,
            onReset: () => {
              props.resetField("desktopWidth");
              props.resetField("desktopHeight");
            },
            extra: h(SizeRow, {
              id: "pcwork-settings-desktop",
              width: fields.desktopWidth.text,
              height: fields.desktopHeight.text,
              widthLabel: t("width"),
              heightLabel: t("height"),
              disabled,
              onWidth: editDesktopWidth,
              onHeight: editDesktopHeight,
            }),
          }),
          h(ChoiceField, {
            key: "preview-aspect",
            id: "pcwork-settings-preview-aspect",
            label: t("previewAspect"),
            hint: t("previewAspectHint"),
            resetLabel: t("reset"),
            options: previewOptions,
            value: fields.previewAspect.text,
            currentLabel: fields.previewAspect.text,
            overridden: fields.previewAspect.overridden,
            disabled,
            onSelect: (option) => props.edit("previewAspect", option.value),
            onReset: () => props.resetField("previewAspect"),
          }),
          h(ChoiceField, {
            key: "pip",
            id: "pcwork-settings-pip",
            label: t("pip"),
            hint: t("pipHint"),
            resetLabel: t("reset"),
            options: [
              { value: "auto", label: t("auto") },
              { value: "manual", label: t("manual") },
            ],
            value: fields.pipMode.text,
            currentLabel: fields.pipMode.text,
            overridden: fields.pipMode.overridden,
            disabled,
            onSelect: (option) => props.edit("pipMode", option.value),
            onReset: () => props.resetField("pipMode"),
          }),
          h(NumberField, {
            key: "idle-close",
            id: "pcwork-settings-idle-close",
            label: t("idleClose"),
            hint: t("idleCloseHint"),
            value: fields.idleCloseSeconds.text,
            overridden: fields.idleCloseSeconds.overridden,
            disabled,
            resetLabel: t("reset"),
            onChange: (text) => props.edit("idleCloseSeconds", text),
            onReset: () => props.resetField("idleCloseSeconds"),
          }),
          h(NumberField, {
            key: "idle-renew",
            id: "pcwork-settings-idle-renew",
            label: t("idleRenew"),
            hint: t("idleRenewHint"),
            value: fields.idleRenewMaxSeconds.text,
            overridden: fields.idleRenewMaxSeconds.overridden,
            disabled,
            resetLabel: t("reset"),
            onChange: (text) => props.edit("idleRenewMaxSeconds", text),
            onReset: () => props.resetField("idleRenewMaxSeconds"),
          }),
          ]),
          h("div", {
            key: "advanced",
            className: "pcw-set-panel",
            id: "pcwork-settings-panel-advanced",
            role: "tabpanel",
            "aria-labelledby": "pcwork-settings-tab-advanced",
            hidden: activeTab !== "advanced",
          }, [
            h("p", { className: "pcw-set-group-intro", key: "advanced-intro" }, t("advancedIntro")),
            h("h3", { className: "pcw-set-group-title", key: "group-browser" }, t("groupBrowser")),
            h(TextField, {
              key: "browser-path",
              id: "pcwork-settings-browser-path",
              label: t("browserPath"),
              hint: t("browserPathHint"),
              value: fields.browserPath.text,
              overridden: fields.browserPath.overridden,
              disabled,
              resetLabel: t("reset"),
              placeholder: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
              onChange: (text) => props.edit("browserPath", text),
              onReset: () => props.resetField("browserPath"),
            }),
            h(ChoiceField, {
              key: "browser-driver",
              id: "pcwork-settings-browser-driver",
              label: t("browserDriver"),
              hint: t("browserDriverHint"),
              resetLabel: t("reset"),
              options: browserDriverOptions,
              value: fields.browserDriver.text,
              currentLabel: fields.browserDriver.text,
              overridden: fields.browserDriver.overridden,
              disabled,
              onSelect: (option) => props.edit("browserDriver", option.value),
              onReset: () => props.resetField("browserDriver"),
            }),
            h("h3", { className: "pcw-set-group-title", key: "group-session" }, t("groupSession")),
            h(ChoiceField, {
              key: "keep-session",
              id: "pcwork-settings-keep-session",
              label: t("keepSession"),
              hint: t("keepSessionHint"),
              resetLabel: t("reset"),
              options: booleanOptions,
              value: fields.keepSessionWhenClosed.text,
              currentLabel: fields.keepSessionWhenClosed.text,
              overridden: fields.keepSessionWhenClosed.overridden,
              disabled,
              onSelect: (option) => props.edit("keepSessionWhenClosed", option.value),
              onReset: () => props.resetField("keepSessionWhenClosed"),
            }),
            h(ChoiceField, {
              key: "take-over",
              id: "pcwork-settings-take-over",
              label: t("takeOver"),
              hint: t("takeOverHint"),
              resetLabel: t("reset"),
              options: booleanOptions,
              value: fields.takeOverForeignChildSession.text,
              currentLabel: fields.takeOverForeignChildSession.text,
              overridden: fields.takeOverForeignChildSession.overridden,
              disabled,
              onSelect: (option) => props.edit("takeOverForeignChildSession", option.value),
              onReset: () => props.resetField("takeOverForeignChildSession"),
            }),
            h("h3", { className: "pcw-set-group-title", key: "group-credential" }, t("groupCredential")),
            h(ChoiceField, {
              key: "password-mode",
              id: "pcwork-settings-password-mode",
              label: t("passwordMode"),
              hint: t("passwordModeHint"),
              resetLabel: t("reset"),
              options: passwordModeOptions,
              value: fields.passwordMode.text,
              currentLabel: fields.passwordMode.text,
              overridden: fields.passwordMode.overridden,
              disabled,
              onSelect: (option) => props.edit("passwordMode", option.value),
              onReset: () => props.resetField("passwordMode"),
            }),
            h(TextField, {
              key: "password-env-var",
              id: "pcwork-settings-password-env-var",
              label: t("passwordEnvVar"),
              hint: t("passwordEnvVarHint"),
              value: fields.passwordEnvVar.text,
              overridden: fields.passwordEnvVar.overridden,
              disabled,
              resetLabel: t("reset"),
              onChange: (text) => props.edit("passwordEnvVar", text),
              onReset: () => props.resetField("passwordEnvVar"),
            }),
          ]),
        ]),
      ]);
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

    /** 浏览器插件名（cordis 里显示的名字） */
    const name = "pcwork";
    /** tab 身份，也是它在 `sidebar.right.pane.tab` 槽里的 key */
    const TAB_ID = "dsh-pcwork";
    /** tab 的类型判别，打开这类页时传给 shell 的就是它 */
    const TAB_KIND = "pcwork";
    const TAB_TITLE = "PCWork";
    const TAB_DESCRIPTION = ui("独立桌面：预览与输入控制");
    const TAB_ORDER = 5;

    /**
     * 原生入口的 tab 内容：把 shell 给的 tab 信息折成面板认得的 props。
     * `sidebar.right.pane.tab` 是 session 作用域的槽位，标准 props 带 `sessionId`，
     * 面板据此区分「本对话的桌面」和「别的对话正在用」。
     * @param {object} props 槽位注入的 props，含 hooks.tabInfo 与 sessionId
     */
    function PcworkTabBody(props) {
      const info = props.useTabInfo();
      return h(PcworkPanel, { visible: info.tab.visible, sessionId: props.sessionId });
    }

    /** guide 入口的图标：shell 按 IconProps 传尺寸，PcworkIcon 收的是数字 */
    function PcworkGuideIcon(props) {
      return PcworkIcon(props?.size ?? 16);
    }

    /** 设置导航的图标：尺寸由设置导航行给出，颜色跟随当前项 */
    function PcworkSettingsIcon(props) {
      return PcworkIcon(props?.size ?? 16);
    }

    /**
     * 挂到 shell 右栏：一个 tab 类型 + 它的内容 + guide 页的入口。
     * 省略 patterns 即页面类型，按 kind 打开；keepMounted 让隐藏不卸载：面板握着预览流，卸载即断开。
     * @param {object} ctx 客户端上下文
     * @returns {() => void} 撤销全部注册
     */
    function mountShellTab(ctx) {
      const offType = ctx.effect(
        () =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            keepMounted: true,
            priority: "extension",
            title: () => TAB_TITLE,
            guide: [
              {
                id: TAB_KIND,
                order: TAB_ORDER,
                title: () => TAB_TITLE,
                description: () => TAB_DESCRIPTION,
                icon: PcworkGuideIcon,
              },
            ],
          }),
        "pcwork: shell 右栏 tab 类型",
      );
      const offBody = ctx.effect(
        () =>
          ctx.slots.inject("sidebar.right.pane.tab", () =>
            ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, PcworkTabBody),
          ),
        "pcwork: shell 右栏 tab 内容",
      );
      return () => {
        offBody();
        offType();
      };
    }

    /**
     * 挂到 dsh-better-sidebar 的名册：装了它时走这条，外观与从前一致。
     * @param {object} ctx 客户端上下文
     * @returns {() => void} 撤销注册
     */
    function mountBetterSidebarTab(ctx) {
      return ctx.effect(
        () =>
          ctx.betterSidebar.registerTab({
            id: TAB_KIND,
            title: TAB_TITLE,
            description: TAB_DESCRIPTION,
            order: TAB_ORDER,
            single: true,
            icon: PcworkIcon,
            // better-sidebar 把对话放在 scope 里，没有 sessionId 字段
            component: (props) => h(PcworkPanel, { visible: props.visible, sessionId: props.scope?.sessionId }),
          }),
        "pcwork: better-sidebar tab",
      );
    }

    /**
     * 挂设置分区：设置菜单按 profile 条目 id 取配置表单，页面跟着格式化表单走。
     * 宿主不再服务这个命名空间时整页撤下，所以没组合本插件的部署里不会留下任何痕迹。
     * @param {object} ctx 注入了 slots/configForms/locale 的客户端上下文
     */
    function mountSettingsPage(ctx) {
      const t = ctx.locale.bind(SETTINGS_LOCALE);
      ctx.effect(
        () => ctx.locale.register(SETTINGS_LOCALE, SETTINGS_DICTIONARY),
        "pcwork: 设置分区文案",
      );
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], (served) => {
            if (!served.has(SETTINGS_NS)) return () => {};
            const controller = createSettingsController(ctx.configForms.get(SETTINGS_NS));
            const offPage = ctx.slots.inject("settings.section", () =>
              ctx.slots.register(
                {
                  name: "settings.section",
                  id: "pcwork",
                  order: 30,
                  label: () => t("nav"),
                  locale: SETTINGS_LOCALE,
                  inject: () => ({ hooks: controller.hooks, ...controller.actions }),
                },
                PcworkSettingsPage,
              ));
            const offIcon = ctx.slots.inject("settings.section.icon", () =>
              ctx.slots.register(
                { name: "settings.section.icon", id: "pcwork", order: 30, label: "PCWork" },
                PcworkSettingsIcon,
              ));
            return () => {
              offPage();
              offIcon();
              controller.dispose();
            };
          }),
        "pcwork: 设置分区",
      );
    }

    /**
     * 页面级画中画浮窗。shell.overlay 是铺满窗口的点击穿透层，条目自己接管指针事件；
     * 显示与否由 /watch 的目标列表决定，和右栏入口互不影响。
     */
    function mountPipOverlay(ctx) {
      ctx.effect(
        () => ctx.slots.inject("shell.overlay", () =>
          ctx.slots.register(
            { name: "shell.overlay", id: "pcwork-pip", order: 500, label: "PCWork 预览画面" },
            PcworkPipOverlay,
          )),
        "pcwork: 画中画浮窗",
      );
    }

    /**
     * 注册右栏入口：装了 dsh-better-sidebar 就走它的名册，没装则退回 shell 右栏自带的 tab 类型。
     * 两条路互斥，由服务是否在场决定，与插件加载顺序无关：better-sidebar 排在 PCWork 之后
     * 也能接管：它一到，原生入口即被摘掉。反向不做：运行期卸载 better-sidebar 后入口消失，
     * 重载页面才回落到原生（在卸载收尾里新建注册会在已失活上下文上抛 INACTIVE_EFFECT）。
     * @param {import('@deepseek-ai/cordis').Context} ctx 客户端根上下文
     */
    function apply(ctx) {
      followExternalOpen();

      /** 当前入口的撤销函数，null 表示还没挂上 */
      let unmount = null;
      /** 当前入口："better" | "native"，null 表示还没挂上 */
      let mounted = null;

      const drop = () => {
        if (unmount === null) return;
        const off = unmount;
        unmount = null;
        mounted = null;
        off();
      };

      const use = (which, mount) => {
        drop();
        unmount = mount();
        mounted = which;
      };

      // 有 better-sidebar：优先用它
      ctx.inject(["betterSidebar"], (inner) => {
        use("better", () => mountBetterSidebarTab(inner));
        return () => {
          if (mounted === "better") drop();
        };
      });

      // 没有 better-sidebar：用 shell 右栏；它后到场的话，上面那条会把这个摘掉
      ctx.inject(["slots", "sidebarRightTabs"], (inner) => {
        if (mounted === null && inner.get("betterSidebar") === undefined) use("native", () => mountShellTab(inner));
        return () => {
          if (mounted === "native") drop();
        };
      });

      // 预览页与接手页交给右栏的内置浏览器：外壳只放行非宿主端口，地址走镜像
      ctx.inject(["sidebarRight"], (inner) => {
        sidebarRight = inner.sidebarRight;
        return () => {
          sidebarRight = null;
        };
      });

      // 设置分区与侧栏入口互不相干：设置菜单随时可能打开，两条入口路线都挂上它
      ctx.inject(["slots", "configForms", "locale"], (inner) => {
        mountSettingsPage(inner);
        return () => {};
      });

      // 画中画浮窗不依赖侧栏，也不依赖设置页
      ctx.inject(["slots"], (inner) => {
        mountPipOverlay(inner);
        return () => {};
      });
    }

    exports.apply = apply;
    exports.name = name;
    exports.__testing = {
      websocketUrl,
      followExternalOpen,
      pipVisibleTargets,
      connectWebRtc,
      connectDesktopStream,
      connectPreview,
      mirrorCanvas,
      bumpCanvasFrame,
      desktopAspectRatio,
      frameRatio,
      explainError,
      PcworkPanel,
      PcworkLamp,
      PcworkTv
    };
    return module.exports;
  },
});