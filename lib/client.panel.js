// PCWork 客户端侧栏面板：电视、指示灯、状态面板与右栏入口注册。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.panel.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");

    const {
      ui,
      h,
      NOTE_CODEC_REJECTED,
      NOTE_HANDOFF_FAILED,
      NOTE_NO_HANDOFF_TARGET,
      NOTE_POPUP_BLOCKED,
      POLL_MS,
      PREVIEW_ASPECT_CSS,
      PcworkIcon,
      RTC_FALLBACK_NOTES,
      SecureOverlay,
      boot,
      callApi,
      cannotOpenWindow,
      codecLabel,
      explainError,
      fetchState,
      openHandoffTab,
      openInBrowserTab,
      openAssistTab,
      state: sharedState,
      userError,
    } = require("dsh-pcwork/client.shared.js");
    const { connectDesktopStream } = require("dsh-pcwork/client.stream.js");
    const { requestPipShow } = require("dsh-pcwork/client.pip.js");

    /** 一个带省略号的「标签 + 值」单元 */
    function Field({ label, value, title }) {
      return h("div", { style: { display: "contents" } }, [
        h("span", { className: "pcw-k", key: "k" }, label),
        h("span", { className: "pcw-v", key: "v", title: title ?? String(value ?? "") }, value ?? "—")
      ]);
    }

    /** 一盏灯装在电视下边框右下角；屏幕阅读器与悬停提示另有文字，不只靠颜色 */
    function PcworkLamp(props) {
      return h("div", { className: "pcw-lamp", role: "status", "aria-live": "polite", title: props.text }, [
        h("span", { className: "pcw-lamp-light", key: "light", "data-state": props.state }),
        h("span", { className: "pcw-sr", key: "text" }, props.text),
      ]);
    }

    /** 预览比例优先用显式配置；auto 按桌面分辨率，尺寸未知时不设置比例，以最小高度作为后备 */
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
      // 安装/更新的确认框：null 表示不显示，否则带本次勾选状态
      const [installDialog, setInstallDialog] = react.useState(null);
      const installTriggerRef = react.useRef(null);
      const installConfirmRef = react.useRef(null);

      // 可见时每 2 秒刷新状态；隐藏或卸载时清掉定时器，不请求在途结果
      react.useEffect(() => {
        if (!visible) return undefined;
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
      }, [visible]);

      const open = Boolean(state?.open);
      const helperConnected = Boolean(state?.helper && !state.helper.error && state.helper.pid !== undefined);
      // 同一个宿主里每个对话共用一份租约，光有 open 分不出这块桌面是谁的：
      // 只有 slot 带着本对话的会话号，或者当前没有占用者，才算本对话的。
      // 占用者已经不在时不算占用：这时候打开会先收掉它留下的桌面。
      const slot = state?.slot;
      const held = slot?.owner !== undefined;
      const mine = !held
        || (slot.mine === true && (mySession === null || slot.hostSessionId === undefined || slot.hostSessionId === mySession));
      const occupied = held && !mine && slot.alive !== false;
      // 窗口模式下观看与接管都走观看端；预览页、画中画与浏览器接管入口都不出现
      const windowMode = state?.previewMode === "client";
      // Agent 只能请求用户开窗；面板把入口标出来，不让提示只留在对话里
      const viewerRequested = state?.viewerRequest !== undefined;

      /** 操作按钮共用：置 busy → 请求 → 立刻刷新状态 → 复位 */
      const act = react.useCallback(async (name, path, method, label, body) => {
        setBusy(name);
        setActionError(null);
        try {
          await callApi(path, method, body);
          setState(await fetchState());
        } catch (error) {
          setActionError(explainError(error, label));
        } finally {
          setBusy(null);
        }
      }, []);

      /**
       * 安装与更新都要一次 UAC，先把要改什么摆出来：装服务，以及可选的会话帧率上限。
       * 注册表里已有这个值时锁住勾选框，安装器也不会覆盖。
       */
      const openInstallDialog = react.useCallback((event) => {
        installTriggerRef.current = event.currentTarget;
        const frameRate = state?.setup?.checks?.frameRate ?? { present: false };
        const present = frameRate.present === true;
        setInstallDialog({
          update: state?.setup?.state === "launcher_outdated",
          frameRate,
          // 已经设成 60 fps 时勾选框显示为已生效；设成别的值就按未勾选显示，安装器也不会覆盖。
          boost: present ? Number(frameRate.intervalMs) === 15 : true
        });
      }, [state]);

      react.useEffect(() => {
        if (installDialog === null || typeof document === "undefined") return undefined;
        installConfirmRef.current?.focus();
        const onKeyDown = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            setInstallDialog(null);
            return;
          }
          if (event.key !== "Tab") return;
          const dialog = installConfirmRef.current?.closest?.('[role="dialog"]');
          const items = dialog?.querySelectorAll(
            'button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'
          );
          if (items === undefined || items.length === 0) return;
          const first = items[0];
          const last = items[items.length - 1];
          if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
            event.preventDefault();
            first.focus();
          }
        };
        document.addEventListener("keydown", onKeyDown);
        return () => {
          document.removeEventListener("keydown", onKeyDown);
          installTriggerRef.current?.focus();
        };
      }, [installDialog !== null]);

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
            else if (!cannotOpenWindow()) setActionError(NOTE_POPUP_BLOCKED);
          }
        } catch (error) {
          if (tab) tab.close();
          setActionError(explainError(error, ui("打开预览页")));
        } finally {
          setBusy(null);
        }
      }, []);

      /** 接管画面统一在右侧协助标签页打开；右栏标签打不开时退回浏览器标签或独立窗口，且只留一个画面 */
      const openCaptureWindow = react.useCallback(async () => {
        if (typeof window === "undefined") return;
        const hasSidebar = Boolean(sharedState.sidebarRight?.openTab || sharedState.betterSidebar?.openTab);
        const tab = hasSidebar || cannotOpenWindow() ? null : openHandoffTab();
        if (tab) tab.opener = null;
        setBusy("window");
        setActionError(null);
        try {
          const target = await callApi("/assist/open" + sessionQuery, "POST");
          if (target?.ok !== true) throw userError(NOTE_HANDOFF_FAILED);
          const request = target.assist;
          if (request === undefined || typeof request.id !== "string") throw userError(NOTE_NO_HANDOFF_TARGET);
          // 直接同步打开/聚焦协助标签，不等 WS 广播；避免同时开镜像 browser 标签和协助标签抢同一张票
          if (openAssistTab(request)) return;
          const viewer = request.viewer;
          if (viewer === undefined || typeof viewer.url !== "string" || viewer.url.length === 0) throw userError(NOTE_NO_HANDOFF_TARGET);
          if (typeof viewer.mirror === "string" && viewer.mirror.length > 0 && openInBrowserTab(viewer.mirror)) {
            sharedState.assist.externalOpenedIds.add(request.id);
            if (tab) tab.close();
            return;
          }
          if (tab) {
            tab.location.href = viewer.url;
            sharedState.assist.externalOpenedIds.add(request.id);
          } else {
            const opened = window.open(viewer.url, "pcwork-handoff", "popup=yes,width=1600,height=1000");
            if (opened) {
              opened.opener = null;
              sharedState.assist.externalOpenedIds.add(request.id);
            } else if (!cannotOpenWindow()) setActionError(NOTE_POPUP_BLOCKED);
          }
        } catch (error) {
          if (tab) tab.close();
          setActionError(explainError(error, ui("打开接管窗口")));
        } finally {
          setBusy(null);
        }
      }, [sessionQuery]);

      /** 窗口模式：用户点接管按钮时起原生观看端，输入与剪贴板由观看端桥回独立桌面 */
      const openViewer = react.useCallback(async () => {
        setBusy("window");
        setActionError(null);
        try {
          const result = await callApi("/viewer", "POST", { action: "open" });
          if (result?.ok !== true) {
            // 原因码交给 explainError 查表，认不得的走「没成功，重试一次」
            const failure = new Error(String(result?.reason ?? ""));
            if (typeof result?.reason === "string") failure.code = result.reason;
            throw failure;
          }
          setState(await fetchState());
        } catch (error) {
          setActionError(explainError(error, ui("打开接管窗口")));
        } finally {
          setBusy(null);
        }
      }, []);

      /** 接管入口跟着桌面模式走：窗口模式起观看端，网页模式开接管页 */
      const openHandoff = windowMode ? openViewer : openCaptureWindow;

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
        // 桌面归另一个对话时，关闭要显式带 force：会注销对方的子会话，先让用户看清是谁占着
        const foreign = occupied && !mine;
        if (!foreign && (!open || !mine)) return;
        const holder = slot?.hostSessionTitle ?? slot?.ownerName ?? slot?.owner ?? "";
        const message = foreign
          ? ui("强制关闭独立桌面？这块桌面归另一个对话") + (holder === "" ? "" : "（" + holder + "）") + ui("，关闭会注销它的子会话并打断它正在做的事。")
          : ui("关闭独立桌面？所有程序会被关闭，桌面连接会断开。");
        const ok = typeof window === "undefined" || window.confirm(message);
        if (ok) void act("close", "/close" + sessionQuery + (foreign ? "&force=1" : ""), "POST", ui("关闭独立桌面"));
      }, [open, mine, occupied, slot, sessionQuery, act]);

      /** 浏览器解不了当前编码：退回 H.264 一次，并把原因写在画面上方 */
      const fallbackCodec = react.useCallback(async (codec) => {
        if (fallbackRef.current || String(codec).startsWith("avc")) {
          setStreamError(NOTE_CODEC_REJECTED + codecLabel(codec) + "。");
          return;
        }
        fallbackRef.current = true;
        setStreamNote(NOTE_CODEC_REJECTED + codecLabel(codec) + ui("，已切换到 H.264。"));
        try {
          await callApi("/stream", "POST", { codec: "h264" });
          setState(await fetchState());
          setStreamNonce((n) => n + 1);
        } catch (error) {
          setStreamError(explainError(error));
        }
      }, []);

      // 窗口模式画面只在接管窗口里出现，面板不再连流，省一次解码也不和窗口抢带宽。
      const showStream = open && mine && visible && streamError === null && !windowMode;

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
        sharedState.panelFeed = canvas;
        return () => {
          if (sharedState.panelFeed === canvas) sharedState.panelFeed = null;
          stop();
        };
      }, [showStream, streamNonce, state?.webRtcUrl, state?.webRtc?.available, state?.streamTransport, state?.previewKey]);

      // 只在 WebRTC 试过但没成时提示：没有通道或按设置选了 WebCodecs 都不算回退
      const rtcNote = streamPath === "webcodecs" && state?.stream?.alive === true
        ? RTC_FALLBACK_NOTES[streamFallback] ?? null
        : null;
      const tvNote = streamNote ?? rtcNote;

      // 开关进行中显示琥珀色；被别的对话占着也显示琥珀，红只留给「没有占用者」
      const lamp = busy === "open" || busy === "close" || occupied
        ? "busy"
        : (open ? "open" : "closed");
      const lampText = lamp === "busy"
        ? (busy === "open" ? ui("打开中…") : busy === "close" ? ui("关闭中…") : ui("其他对话占用"))
        : (lamp === "open" ? ui("已打开") : ui("未打开"));

      /** 信息只用一两行：会话、帧率、尺寸一行，桌面服务断开或等待队列非空时才有第二行 */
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

      // 被别的对话占着：说清是谁占的，以及怎么关掉它
      const occupiedText = typeof slot?.hostSessionTitle === "string" && slot.hostSessionTitle.length > 0
        ? ui(`另一个对话正在使用独立桌面（${slot.hostSessionTitle}）。关闭它会打断那个对话。`)
        : ui("另一个对话正在使用独立桌面。关闭它会打断那个对话。");

      // 电视框始终按桌面尺寸定形，关闭态和流断开时也占住同样的位置，不塌成一条
      const tvScreenAspect = desktopAspectRatio(state?.desktop, state?.previewAspect);
      const tvScreenStyle = tvScreenAspect === undefined
        ? { minHeight: "160px" }
        : { aspectRatio: tvScreenAspect };
      const tvMessage = streamError !== null
        ? streamError
        : occupied
          ? occupiedText
          : windowMode && open && mine
            ? ui("画面在接管窗口里显示。")
            : open
              ? ui("面板未激活，预览暂停。")
              : ui("独立桌面未打开。");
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
            h("span", { key: "msg" }, tvMessage),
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
          onScreenDoubleClick: (showStream || (windowMode && open && mine)) && busy === null ? () => void openHandoff() : undefined,
        }, tvScreen),

        infoLines.length === 0
          ? null
          : h("div", { className: "pcw-info", key: "info" }, infoLines.map((line, index) =>
              h("span", { className: "pcw-info-line", key: index, "data-lead": String(index === 0), title: line }, line)
            )),

        viewerRequested && windowMode && open && mine
          ? h("div", { className: "pcw-card pcw-request", key: "viewer-request", role: "status", "aria-live": "polite" },
              ui("Agent 请求打开接管窗口，点「打开接管窗口」后直接开窗。"))
          : null,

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
                    ? `${codecLabel(state.stream.codec)}${state.stream.width ? ` ${state.stream.width}×${state.stream.height}` : ""}`
                    : "—",
                  title: state?.stream?.codec,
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
                    ? h("button", { className: "pcw-btn", type: "button", disabled: busy !== null, onClick: openInstallDialog, ref: installTriggerRef, key: "install" }, busy === "install"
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
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !((open && mine) || occupied), onClick: requestClose, key: "close" }, busy === "close" ? ui("关闭中…") : ui("关闭独立桌面")),
          h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine, onClick: takeSnapshot, key: "snap" }, busy === "snapshot" ? ui("截取中…") : ui("截取画面")),
          h("button", { type: "button", className: "pcw-btn", "data-request": String(viewerRequested && windowMode && open && mine), disabled: busy !== null || !open || !mine || !helperConnected, onClick: openHandoff, key: "window" }, busy === "window" ? ui("打开中…") : ui("打开接管窗口")),
          windowMode
            ? null
            : h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || !open || !mine || !helperConnected, onClick: openPreviewPage, key: "preview" }, busy === "preview" ? ui("打开中…") : ui("打开预览页")),
          windowMode
            ? null
            : h("button", { type: "button", className: "pcw-btn", disabled: busy !== null || occupied, onClick: showPip, key: "pip" }, busy === "pip" ? ui("显示中…") : ui("显示画中画")),
        ]),

        installDialog
          ? h("div", { className: "pcw-modal", key: "install-dialog" }, [
              h("div", { className: "pcw-card pcw-modal-card", role: "dialog", "aria-modal": "true", "aria-labelledby": "pcw-install-title", key: "card" }, [
                h("div", { className: "pcw-head", key: "head" }, [
                  h("span", { className: "pcw-title", id: "pcw-install-title", key: "t" }, installDialog.update ? ui("更新启动器服务") : ui("安装启动器服务")),
                ]),
                h("p", { className: "pcw-modal-text", key: "msg" }, installDialog.update
                  ? ui("用插件包里的版本替换本机启动器服务，正在运行的独立桌面会断开。需要一次管理员确认。")
                  : ui("在本机注册启动器服务并打开 Windows 子会话。需要一次管理员确认。")),
                h("label", { className: "pcw-check", key: "check" }, [
                  h("input", {
                    type: "checkbox",
                    key: "box",
                    checked: installDialog.boost,
                    disabled: installDialog.frameRate.present === true,
                    onChange: (event) => setInstallDialog({ ...installDialog, boost: event.target.checked }),
                  }),
                  h("span", { key: "label" }, ui("把远程会话帧率上限提高到 60 fps")),
                ]),
                h("p", { className: "pcw-modal-text", key: "note" }, installDialog.frameRate.present === true
                  ? ui(`注册表里已有该设置（${installDialog.frameRate.intervalMs} ms），不再修改。`)
                  : ui("会写入本机注册表，影响本机所有远程会话，卸载时还原。重启电脑后生效。")),
                h("div", { className: "pcw-actions", key: "actions" }, [
                  h("button", { className: "pcw-btn", type: "button", key: "cancel", disabled: busy !== null, onClick: () => setInstallDialog(null) }, ui("取消")),
                  h("button", {
                    className: "pcw-btn",
                    type: "button",
                    key: "ok",
                    ref: installConfirmRef,
                    disabled: busy !== null,
                    onClick: () => {
                      const pending = installDialog;
                      setInstallDialog(null);
                      void act("install", "/install", "POST", pending.update ? ui("更新启动器服务") : ui("安装启动器服务"), { frameRateBoost: pending.boost });
                    },
                  }, installDialog.update ? ui("更新启动器") : ui("安装并开启")),
                ]),
              ]),
            ])
          : null,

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

    exports.Field = Field;
    exports.PcworkLamp = PcworkLamp;
    exports.desktopAspectRatio = desktopAspectRatio;
    exports.PcworkTv = PcworkTv;
    exports.PcworkPanel = PcworkPanel;
    exports.TAB_ID = TAB_ID;
    exports.TAB_KIND = TAB_KIND;
    exports.TAB_TITLE = TAB_TITLE;
    exports.TAB_DESCRIPTION = TAB_DESCRIPTION;
    exports.TAB_ORDER = TAB_ORDER;
    exports.PcworkTabBody = PcworkTabBody;
    exports.PcworkGuideIcon = PcworkGuideIcon;
    exports.mountShellTab = mountShellTab;
    exports.mountBetterSidebarTab = mountBetterSidebarTab;
    return module.exports;
  },
});
