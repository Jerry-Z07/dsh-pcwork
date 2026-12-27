// 请求协助的客户端呈现：对话里的「请求协助」卡片与右侧「请求协助」标签页。
// 宿主状态来自同源事件通道 /assist.ws，按钮调用同源 API /assist/complete 与 /assist/skip。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.assist.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const h = react.createElement;
    const {
      ui,
      callApi,
      explainError,
      setAssistRequests,
      subscribeAssist,
      connectAssistEvents,
      closeAssistEvents,
      state: sharedState,
    } = require("dsh-pcwork/client.shared.js");

    // DSH 原生按钮与图标：可用时沿用宿主设计风格，取不到时退回主题变量样式
    let primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives/client");
    } catch {
      primitives = null;
    }

    const ASSIST_TAB_ID = "dsh-pcwork-assist";
    const ASSIST_TAB_KIND = "pcwork-assist";
    const ASSIST_TAB_TITLE = ui("请求协助");
    const NOTE_VIEWER_UNAVAILABLE = ui("取不到接管画面地址，请稍候再试");

    function InfoIcon() {
      const Icon = primitives?.IconInfoOutlineRegular;
      if (typeof Icon === "function") return h(Icon, { size: 16 });
      return h("svg", { viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": "true" },
        h("circle", { cx: 8, cy: 8, r: 6.4, fill: "none", stroke: "currentColor", strokeWidth: 1.2 }),
        h("path", { d: "M8 7v4M8 5.2v.2", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }));
    }

    function AssistButton(props) {
      const Button = primitives?.Button;
      if (typeof Button === "function") {
        return h(Button, { variant: props.variant, disabled: props.disabled, onClick: props.onClick }, props.children);
      }
      return h("button", {
        type: "button",
        className: "pcw-btn",
        "data-primary": props.variant === "primary" ? "true" : undefined,
        disabled: props.disabled,
        onClick: props.onClick,
      }, props.children);
    }

    /** 对话里的「请求协助」卡片：标题、说明、跳过 / 主操作按钮 */
    function AssistCard(props) {
      const matched = props.matched ?? {};
      const requestId = matched.requestId;
      const sessionId = matched.sessionId;
      const [busy, setBusy] = react.useState(null);
      const [error, setError] = react.useState(null);
      const busyRef = react.useRef(null);
      const send = react.useCallback((path) => {
        if (typeof requestId !== "string" || requestId.length === 0 || busyRef.current !== null) return;
        busyRef.current = path;
        setBusy(path);
        setError(null);
        callApi(path, "POST", { id: requestId, ...(sessionId !== undefined ? { sessionId } : {}) })
          .then((payload) => {
            if (payload?.ok === false) {
              setError(typeof payload.detail === "string" && payload.detail.length > 0 ? payload.detail : ui("操作没有成功"));
            }
          })
          .catch((failure) => { setError(explainError(failure, ui("操作没有成功"))); })
          .finally(() => { busyRef.current = null; setBusy(null); });
      }, [requestId, sessionId]);
      return h("div", { className: "pcw-assist-card", role: "group", "aria-label": ui("请求协助") }, [
        h("div", { className: "pcw-assist-head", key: "head" }, [
          h(InfoIcon, { key: "icon" }),
          h("span", { key: "label" }, ui("请求协助")),
        ]),
        h("h3", { className: "pcw-assist-title", key: "title" }, matched.title ?? ui("需要你协助")),
        matched.message !== undefined && matched.message !== ""
          ? h("p", { className: "pcw-assist-msg", key: "msg" }, matched.message)
          : null,
        h("div", { className: "pcw-assist-foot", key: "foot" }, [
          error === null ? null : h("span", { className: "pcw-assist-err", key: "err", role: "alert", title: error }, error),
          h(AssistButton, {
            key: "skip",
            variant: "outline",
            disabled: busy !== null,
            onClick: () => send("/assist/skip"),
          }, busy === "/assist/skip" ? ui("跳过中…") : ui("跳过")),
          h(AssistButton, {
            key: "primary",
            variant: "primary",
            disabled: busy !== null,
            onClick: () => send("/assist/complete"),
          }, busy === "/assist/complete" ? ui("处理中…") : (matched.actionLabel ?? ui("操作完成"))),
        ]),
      ]);
    }

    /** 右侧「请求协助」标签页：内嵌接管画面，页面自带顶部提示条与操作按钮 */
    function AssistTabBody(props) {
      const info = typeof props.useTabInfo === "function" ? props.useTabInfo() : null;
      const requestId = info?.tab?.navigation?.params?.requestId ?? props.tab?.meta?.requestId;
      const [request, setRequest] = react.useState(() => findRequest(requestId));
      const [frame, setFrame] = react.useState({ id: null, viewer: null, error: null });
      const closedRef = react.useRef(false);
      react.useEffect(() => {
        const closeTab = () => {
          try {
            if (typeof props.closeTab === "function") { props.closeTab(); return; }
            if (typeof info?.tab?.actions?.close === "function") info.tab.actions.close();
          } catch { /* 标签页可能已经关闭 */ }
        };
        const sync = (requests) => {
          const found = requests.find((item) => item.id === requestId) ?? null;
          setRequest(found);
          // 收到过服务端/事件快照（ready）后请求不在列表就关标签，刷新遗留的过期标签也能收掉
          if (found === null && sharedState.assist.ready && !closedRef.current) {
            closedRef.current = true;
            closeTab();
          }
        };
        sync(sharedState.assist.requests);
        return subscribeAssist(sync);
      }, [requestId]);
      const hasViewer = request?.hasViewer === true;
      const sessionId = request?.sessionId;
      // 只依赖原语：列表每次广播都会换对象引用，不能因此重拉 viewer 或重置 iframe src 造成闪烁
      react.useEffect(() => {
        if (!hasViewer || typeof requestId !== "string" || requestId.length === 0) {
          setFrame((prev) => (prev.id === requestId && prev.viewer === null && prev.error === null
            ? prev
            : { id: requestId, viewer: null, error: null }));
          return undefined;
        }
        let cancelled = false;
        const query = typeof sessionId === "string" && sessionId.length > 0
          ? "?session=" + encodeURIComponent(sessionId)
          : "";
        const failure = new Error("assist_viewer_unavailable");
        callApi("/assist/" + encodeURIComponent(requestId) + "/viewer" + query, "GET")
          .then((payload) => {
            if (cancelled) return;
            if (payload?.ok === true && payload.viewer) {
              setFrame({ id: requestId, viewer: payload.viewer, error: null });
            } else {
              if (typeof payload?.code === "string") failure.code = payload.code;
              setFrame({ id: requestId, viewer: null, error: explainError(failure, NOTE_VIEWER_UNAVAILABLE) });
            }
          })
          .catch((error) => {
            if (!cancelled) setFrame({ id: requestId, viewer: null, error: explainError(error, NOTE_VIEWER_UNAVAILABLE) });
          });
        return () => { cancelled = true; };
      }, [requestId, hasViewer, sessionId]);
      if (request === null) return h("div", { className: "pcw-assist-tab" }, h("div", { className: "pcw-assist-empty" }, ui("请求已结束")));
      const viewer = frame.id === requestId ? frame.viewer : null;
      if (viewer === null || viewer === undefined) {
        const note = frame.id === requestId && frame.error !== null ? frame.error : ui("正在准备接管画面…");
        return h("div", { className: "pcw-assist-tab" }, h("div", { className: "pcw-assist-empty" }, note));
      }
      const src = typeof viewer.mirror === "string" && viewer.mirror.length > 0 ? viewer.mirror : viewer.url;
      return h("div", { className: "pcw-assist-tab" }, h("iframe", {
        className: "pcw-assist-frame",
        src,
        title: request.title ?? ui("请求协助"),
        allow: "clipboard-read; clipboard-write; fullscreen; pointer-lock; autoplay",
      }));
    }

    function findRequest(requestId) {
      return sharedState.assist.requests.find((item) => item.id === requestId) ?? null;
    }

    function openAssistTab(request) {
      if (request?.hasViewer !== true) return false;
      const better = sharedState.betterSidebar;
      if (better !== null && typeof better.openTab === "function") {
        try {
          better.openTab({ type: ASSIST_TAB_KIND, title: ASSIST_TAB_TITLE, meta: { requestId: request.id } },
            typeof request.sessionId === "string" ? { sessionId: request.sessionId } : undefined);
          return true;
        } catch { /* 退回 shell 右栏 */ }
      }
      const sidebar = sharedState.sidebarRight;
      if (sidebar !== null && typeof sidebar.openTab === "function") {
        const mounted = sidebar.mounted?.getSnapshot?.();
        if (typeof request.sessionId === "string" && typeof mounted === "string" && mounted !== request.sessionId) return false;
        try {
          sidebar.openTab(ASSIST_TAB_KIND, { params: { requestId: request.id }, revealIfOpened: true });
          return true;
        } catch { /* 打开失败时由调用方退回弹窗 */ }
      }
      return false;
    }

    /** 新请求带接管画面时自动打开或聚焦右侧标签页 */
    const openedAssistIds = new Set();
    function openPendingTabs(requests) {
      // 后台隐藏窗口不自动开画面标签，避免两边同时连同一张票把前台窗口顶下线
      if (typeof document !== "undefined" && document.hidden === true) return;
      const alive = new Set(requests.map((request) => request.id));
      for (const id of [...openedAssistIds]) {
        if (!alive.has(id)) openedAssistIds.delete(id);
      }
      for (const request of requests) {
        if (request.state !== "pending" || request.hasViewer !== true) continue;
        if (openedAssistIds.has(request.id)) continue;
        if (openAssistTab(request)) openedAssistIds.add(request.id);
      }
    }

    function mountAssist(ctx) {
      ctx.effect(() => {
        connectAssistEvents();
        const onVisibilityChange = () => {
          if (typeof document !== "undefined" && document.hidden !== true) {
            connectAssistEvents();
            openPendingTabs(sharedState.assist.requests);
          }
        };
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVisibilityChange);
        }
        callApi("/assist", "GET")
          .then((payload) => {
            if (payload?.ok === true && Array.isArray(payload.requests)) {
              // 首帧可能已经由事件通道送达，只在事件通道没连上时兜底
              if (sharedState.assist.socket === null || sharedState.assist.socket.readyState !== 1) {
                setAssistRequests(payload.requests);
              }
            }
          })
          .catch(() => {});
        return () => {
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", onVisibilityChange);
          }
          closeAssistEvents();
        };
      }, "pcwork: 请求协助事件通道与可见性监听");

      // 对话卡片：把请求发布成待处理交互，再由 conversation.composer 接管输入区
      ctx.inject(["uiSession"], (inner) => {
        // precedence 取 0：不顶掉普通提问卡（1）或 plan-review（2）；自身的 key 按 request.id+actionLabel 去重
        const publish = inner.uiSession.registerPendingInteraction(() => 0);
        const published = new Map();
        const sync = (requests) => {
          const wanted = new Map();
          for (const request of requests) {
            if (request.state !== "pending" || request.mode === "manual") continue;
            if (typeof request.sessionId !== "string" || request.sessionId.length === 0) continue;
            const actionLabel = request.actionLabel ?? ui("操作完成");
            const key = request.id + ":" + actionLabel;
            wanted.set(key, {
              key,
              kind: "pcwork-assist",
              sessionId: request.sessionId,
              requestId: request.id,
              title: request.title,
              message: request.message,
              actionLabel,
            });
          }
          for (const [key, dispose] of [...published]) {
            if (wanted.has(key)) continue;
            published.delete(key);
            try { dispose(); } catch { /* 已撤下 */ }
          }
          for (const [key, interaction] of wanted) {
            if (published.has(key)) continue;
            try {
              const dispose = publish(interaction, async () => {});
              published.set(key, dispose);
            } catch { /* 同 key 已存在时跳过 */ }
          }
        };
        const off = subscribeAssist(sync);
        sync(sharedState.assist.requests);
        return () => {
          off();
          for (const dispose of published.values()) {
            try { dispose(); } catch { /* 已撤下 */ }
          }
          published.clear();
        };
      });

      ctx.inject(["slots"], (inner) => inner.slots.inject("conversation.composer", () => inner.slots.register({
        name: "conversation.composer",
        select: ({ pendingInteraction }) => (
          pendingInteraction !== null && typeof pendingInteraction === "object" && pendingInteraction.kind === "pcwork-assist"
            ? pendingInteraction
            : null
        ),
      }, AssistCard)));

      // 原生右栏：注册「请求协助」标签页类型与正文；better-sidebar 存在时让位
      let dropShellAssist = null;
      ctx.inject(["sidebarRightTabs", "slots"], (inner) => {
        if (typeof inner.get === "function" && inner.get("betterSidebar") !== undefined) return;
        const offType = inner.effect(() => inner.sidebarRightTabs.register({
          id: ASSIST_TAB_ID,
          kind: ASSIST_TAB_KIND,
          keepMounted: true,
          priority: "extension",
          title: () => ASSIST_TAB_TITLE,
        }), "pcwork: shell 请求协助 tab 类型");
        const offBody = inner.effect(() => inner.slots.inject("sidebar.right.pane.tab", () =>
          inner.slots.register({ name: "sidebar.right.pane.tab", key: ASSIST_TAB_ID }, AssistTabBody),
        ), "pcwork: shell 请求协助 tab 内容");
        dropShellAssist = () => { offBody(); offType(); dropShellAssist = null; };
        return () => { if (dropShellAssist !== null) dropShellAssist(); };
      });

      // dsh-better-sidebar 存在时同样注册一份
      ctx.inject(["betterSidebar"], (inner) => {
        if (dropShellAssist !== null) dropShellAssist();
        return inner.effect(() => inner.betterSidebar.registerTab({
          id: ASSIST_TAB_KIND,
          title: ASSIST_TAB_TITLE,
          description: ui("请求协助与接管画面"),
          hidden: true,
          order: 6,
          single: true,
          component: (props) => h(AssistTabBody, {
            ...props,
            closeTab: () => {
              if (typeof props.tab?.id === "string" && typeof inner.betterSidebar.closeTab === "function") {
                inner.betterSidebar.closeTab(props.tab.id, props.scope);
              }
            },
          }),
        }), "pcwork: better-sidebar 请求协助 tab");
      });

      // 新请求到达时打开标签页；右栏切到发起请求的对话时再补一次
      ctx.effect(() => subscribeAssist(openPendingTabs), "pcwork: 请求协助标签页订阅");
      openPendingTabs(sharedState.assist.requests);
      ctx.inject(["sidebarRight"], (inner) => {
        if (typeof inner.sidebarRight?.mounted?.subscribe !== "function") return;
        return inner.sidebarRight.mounted.subscribe(() => { openPendingTabs(sharedState.assist.requests); });
      });
    }

    exports.ASSIST_TAB_ID = ASSIST_TAB_ID;
    exports.ASSIST_TAB_KIND = ASSIST_TAB_KIND;
    exports.ASSIST_TAB_TITLE = ASSIST_TAB_TITLE;
    exports.AssistCard = AssistCard;
    exports.AssistTabBody = AssistTabBody;
    exports.openAssistTab = openAssistTab;
    exports.mountAssist = mountAssist;
    return module.exports;
  },
});
