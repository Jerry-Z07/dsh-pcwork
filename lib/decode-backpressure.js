// 解码背压：用 VideoDecoder 的 dequeue 事件判断积压，进入 needKey 后只放行关键帧。
// 函数体要能整体内联进浏览器模块与预览页模板，不能引用模块作用域。

/**
 * 创建解码背压控制器：dequeue 不可用时退化为喂帧后检查队列深度。
 * 超时依次 reset 解码器、调用 onReset 重建配置并请求关键帧，最多 maxResync 次。
 */
export function createDecodeBackpressure(options = {}) {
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

export const decodeBackpressureSource = `(${createDecodeBackpressure.toString()})`;
