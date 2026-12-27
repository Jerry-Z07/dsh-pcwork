// PCWork 客户端画中画：浮窗组件、目标筛选与文档画中画窗口。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.pip.js",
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
      NOTE_PIP_FAILED,
      NOTE_PIP_UNSUPPORTED,
      NOTE_POPUP_BLOCKED,
      POLL_MS,
      STREAM_RETRY_LIMIT,
      STREAM_RETRY_MS,
      SecureOverlay,
      callApi,
      explainError,
      fetchState,
      mirrorCanvas,
      openHandoffTab,
      state,
      userError,
      watchCanvasFrames,
    } = require("dsh-pcwork/client.shared.js");
    const { connectDesktopStream, connectJpegStream } = require("dsh-pcwork/client.stream.js");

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
      return title ? ui("对话：") + title : ui("对话：") + (pipShortId(target.session?.id) || ui("未知"));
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
      const [streamError, setStreamError] = react.useState(null);
      const [watchError, setWatchError] = react.useState(null);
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
            setWatchError(null);
            const gate = gateRef.current;
            gate.mode = next?.mode === "manual" ? "manual" : "auto";
            const list = pipVisibleTargets(
              Array.isArray(next?.targets) ? next.targets : [],
              gate.mode,
              gate.forced,
              closedRef.current
            );
            setTargets(list);
            if ((state.panelFeed !== null) !== feedRef.current) {
              feedRef.current = state.panelFeed !== null;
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
            if (!cancelled) setWatchError(explainError(failure));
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
        setStreamError(null);
        let retryTimer = 0;
        const handlers = {
          onError: (message) => {
            setStreamError(message);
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
          onUnsupported: (codec) => setStreamError(NOTE_CODEC_REJECTED + codec + "。")
        };
        // 无头浏览器是 JPEG 帧，没有 WebRTC 可用；独立桌面优先走 WebRTC
        if (current.kind === "browser") return connectJpegStream(canvas, current.streamUrl, handlers);
        // 面板已经在播同一块桌面：镜像它的画布，不再多开一个观看端
        if (state.panelFeed !== null) {
          setStatus("live");
          return mirrorCanvas(canvas, state.panelFeed);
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
      const error = streamError ?? watchError;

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
        const hasSidebar = Boolean(state.sidebarRight?.openTab || state.betterSidebar?.openTab);
        const tab = hasSidebar ? null : openHandoffTab();
        if (tab) tab.opener = null;
        setWindowBusy(true);
        setStreamError(null);
        void callApi("/assist/open", "POST")
          .then((target) => {
            if (target?.ok !== true) throw userError(NOTE_HANDOFF_FAILED);
            const viewer = target.assist?.viewer;
            if (viewer === undefined || typeof viewer.url !== "string" || viewer.url.length === 0) throw userError(NOTE_NO_HANDOFF_TARGET);
            if (hasSidebar) {
              if (tab) tab.close();
              return;
            }
            if (tab) {
              tab.location.href = viewer.url;
            } else {
              const opened = window.open(viewer.url, "pcwork-handoff", "popup=yes,width=1600,height=1000");
              if (opened) opened.opener = null;
              else setStreamError(NOTE_POPUP_BLOCKED);
            }
          })
          .catch((failure) => {
            if (tab) tab.close();
            setStreamError(explainError(failure));
          })
          .finally(() => setWindowBusy(false));
      }

      async function popOut() {
        const source = canvasRef.current;
        if (source === null) return;
        setStreamError(null);
        if (supportsDocumentPip()) {
          try {
            await popOutDocument(source);
            return;
          } catch (failure) {
            // 桌面端没有 Document PiP 的窗口实现，能进系统画中画就换个出口
            if (!supportsVideoPip()) {
              setStreamError(NOTE_PIP_FAILED);
              return;
            }
          }
        }
        if (!supportsVideoPip()) {
          setStreamError(NOTE_PIP_UNSUPPORTED);
          return;
        }
        // 弹出后浮窗本体只留标题行：画布得留在文档里继续出帧，系统画中画才有画面
        videoPipStopRef.current = popOutVideo(source, {
          onOpen: () => setPopped(true),
          onClose: () => setPopped(false),
          onFail: setStreamError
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
            title: ui("在独立窗口里接管桌面"),
            onClick: openWindow
          }, windowBusy ? ui("打开中…") : ui("接管桌面")),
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
              title: ui("双击在独立窗口里接管桌面")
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
              error === null ? null : h("div", { className: "pcw-pip-empty", key: "error", role: "alert" }, error)
            ])
      ]);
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

    exports.PIP_CLOSED_KEY = PIP_CLOSED_KEY;
    exports.readPipClosed = readPipClosed;
    exports.writePipClosed = writePipClosed;
    exports.supportsDocumentPip = supportsDocumentPip;
    exports.supportsVideoPip = supportsVideoPip;
    exports.popOutVideo = popOutVideo;
    exports.frameRatio = frameRatio;
    exports.pipTargetKey = pipTargetKey;
    exports.pipShortId = pipShortId;
    exports.pipAgentLabel = pipAgentLabel;
    exports.pipSessionLabel = pipSessionLabel;
    exports.pipTargetLabel = pipTargetLabel;
    exports.pipShowListeners = pipShowListeners;
    exports.requestPipShow = requestPipShow;
    exports.pipVisibleTargets = pipVisibleTargets;
    exports.PcworkPipOverlay = PcworkPipOverlay;
    exports.mountPipOverlay = mountPipOverlay;
    return module.exports;
  },
});
