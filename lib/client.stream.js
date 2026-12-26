// PCWork 客户端预览流：WebSocket 解码、WebRTC、桌面流与 JPEG 流的连接与清理。
window.__ModuleLoader__.load({
  id: "dsh-pcwork",
  chunk: "client.stream.js",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const {
      ui,
      NOTE_CODEC_REJECTED,
      NOTE_DECODE_FAILED,
      WEBRTC_CONNECT_TIMEOUT_MS,
      WEBRTC_RETRIES,
      WEBRTC_RETRY_DELAY_MS,
      WEBRTC_STALL_MS,
      boot,
      bumpCanvasFrame,
      codecLabel,
      websocketUrl,
    } = require("dsh-pcwork/client.shared.js");

    /** 帧消息头：flags(1) + 采集时刻(8, BE)，长度由消息边界给出 */
    const FRAME_HEADER_BYTES = 9;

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
        // dequeue 不可用时只能每次喂帧后看队列深度，代价是可能多送入一帧后才停止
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
     * 或裸 OBU（AV1）喂给 VideoDecoder。帧消息头是 9 字节：首字节标志位（bit0 = 关键帧），
     * 之后 8 字节大端是这一帧的采集时刻（Unix 毫秒），载荷紧接头之后。
     * 返回 stop()，组件卸载或重连时调用；解码失败、浏览器解不了某个编码、断线都通过 handlers 上报。
     */
    function connectPreview(canvas, streamUrl, handlers) {
      const state = {
        socket: null,
        decoder: null,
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
       * 硬件解码要靠码流里的 bitstream_restriction_flag 才知道没有重排帧；编码器不声明时，
       * 解码器按 level 推出 max_num_reorder_frames=4，攒满五到六帧才出图，1080p 实测多出 188ms。
       * 编码器声明之后同一段码流硬解只要 1ms，所以这里优先硬件。浏览器不认这个字段时退回只带 codec 的配置。
       */
      function configureDecoder(decoder, codec) {
        try {
          decoder.configure({
            codec,
            optimizeForLatency: true,
            hardwareAcceleration: "prefer-hardware"
          });
          return;
        } catch {
          // 有浏览器把不认识的字段当配置错误抛出来，退回最小配置
        }
        decoder.configure({ codec, optimizeForLatency: true });
      }

      /** 帧头里的采集时刻（Unix 毫秒）；旧版流不带这个字段时读出来是 0。 */
      function frameCapturedAt(bytes) {
        if (bytes.length < FRAME_HEADER_BYTES) return 0;
        let value = 0;
        for (let index = 1; index < FRAME_HEADER_BYTES; index += 1) value = value * 256 + bytes[index];
        return value;
      }

      /** 解码一帧；调用前保证 decoder 已配置。背压策略由共享控制器决定。 */
      function decodeFrame(bytes, capturedAt) {
        if (state.decoder === null || state.decoder.state !== "configured") return;
        const key = (bytes[0] & 1) === 1;
        try {
          backpressure.feed(key, () => {
            // 采集时刻直接写进时间戳：浏览器按自己的节奏输出帧，还可能丢输出，
            // 靠入队出队配对算年龄会越来越偏。时间戳要单调，补发的关键帧可能更旧。
            state.stamp = Math.max(capturedAt * 1000, state.stamp + 1);
            state.decoder.decode(new EncodedVideoChunk({
              type: key ? "key" : "delta",
              timestamp: state.stamp,
              data: bytes.subarray(FRAME_HEADER_BYTES)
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
        let decoder;
        decoder = new VideoDecoder({
          output(frame) {
            if (state.stopped || state.decoder !== decoder) {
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
          error() {
            if (state.stopped || state.decoder !== decoder) return;
            backpressure.detach();
            state.decoder = null;
            state.pendingKey = null;
            state.configVersion += 1;
            try { decoder.close(); } catch { /* 解码器已因错误关闭 */ }
            handlers.onError(NOTE_DECODE_FAILED);
            const socket = state.socket;
            if (socket === null || socket.readyState !== 1) return;
            try { socket.send(JSON.stringify({ type: "config" })); } catch { /* 连接正在关闭 */ }
          }
        });
        state.decoder = decoder;
        try {
          configureDecoder(state.decoder, message.codec);
        } catch (error) {
          backpressure.detach();
          state.decoder = null;
          state.pendingKey = null;
          state.codec = null;
          try { decoder.close(); } catch { /* 配置失败后可能已经自行关闭 */ }
          handlers.onError(NOTE_CODEC_REJECTED + codecLabel(message.codec) + ui("，在设置页换画面编码。"));
          return;
        }
        backpressure.attach(state.decoder);
        state.retries = 0;
        handlers.onError(null);
        // config 到达时可能已经收到了服务端补发的缓存关键帧；解码器现在才就绪，
        // 把它补解掉，否则要等下一个 GOP 关键帧，表现为首帧黑屏/花屏。
        if (state.pendingKey !== null) {
          const pending = state.pendingKey;
          state.pendingKey = null;
          decodeFrame(pending.bytes, pending.capturedAt);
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
          const capturedAt = frameCapturedAt(bytes);
          // 配置是异步的：等 supported() 时服务端补发的关键帧先存着，配置完再解
          if (state.decoder === null || state.decoder.state !== "configured") {
            if (key) state.pendingKey = { bytes, capturedAt };
            return;
          }
          decodeFrame(bytes, capturedAt);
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
     * 协议与 lib/remote-viewer.js 的 connectWebRtc() 相同。无法获取轨道、信令失败或 8 秒内没有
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
        stallTimer: 0,
        pendingCandidates: []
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
        state.pendingCandidates.length = 0;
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

      /**
       * 画布按显示尺寸开，不按视频分辨率：按 2560×1440 画再让 CSS 缩到卡片宽度，
       * 每帧要多写一遍全分辨率像素。面板收起或还没布局时 rect 为 0，退回视频分辨率。
       */
      function sizeCanvas(video) {
        const dpr = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();
        const width = Math.round(rect.width * dpr);
        const height = Math.round(rect.height * dpr);
        const next = width > 0 && height > 0
          ? { width, height }
          : { width: video.videoWidth, height: video.videoHeight };
        if (canvas.width !== next.width || canvas.height !== next.height) {
          canvas.width = next.width;
          canvas.height = next.height;
        }
      }

      function drawFrame() {
        state.frame = 0;
        if (state.stopped) return;
        const video = state.video;
        if (video !== null && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          sizeCanvas(video);
          try { context.drawImage(video, 0, 0, canvas.width, canvas.height); } catch { /* 首帧还没准备好 */ }
          state.lastFrameAt = Date.now();
          bumpCanvasFrame(canvas);
        }
        pump();
      }

      /**
       * 视频帧回调保证每帧只画一次；无法获取时退回按屏幕刷新率重画。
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
        state.pendingCandidates.length = 0;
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
          .then(() => {
            const queued = state.pendingCandidates.splice(0);
            for (const candidate of queued) addCandidate(pc, candidate);
            return pc.createAnswer();
          })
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
          const candidate = { candidate: message.candidate, sdpMid: message.mid };
          if (state.pc.remoteDescription === null) state.pendingCandidates.push(candidate);
          else addCandidate(state.pc, candidate);
          return;
        }
        if (message.type === "error") fail(errorReason(message.code));
      }

      /** 候选可能早于远端 SDP 到达；协议要求 remoteDescription 就绪后再调用 addIceCandidate。 */
      function addCandidate(pc, candidate) {
        try {
          const result = pc.addIceCandidate(candidate);
          if (result !== undefined) result.catch(() => {});
        } catch { /* 候选已过期 */ }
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

    exports.createDecodeBackpressure = createDecodeBackpressure;
    exports.connectPreview = connectPreview;
    exports.connectWebRtc = connectWebRtc;
    exports.connectDesktopStream = connectDesktopStream;
    exports.connectJpegStream = connectJpegStream;
    return module.exports;
  },
});
