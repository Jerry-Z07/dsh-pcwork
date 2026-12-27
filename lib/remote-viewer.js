// 接管页：只负责画面、输入采集与协议，不含业务判断。
// 页面由 DSH 的 HTTP 服务同源提供，票据从查询串读；WebSocket 不带票据，连上后先发 auth。
import { decodeBackpressureSource } from './decode-backpressure.js'

export function remoteViewerPage(options = {}) {
  const secureQuery = options.secureKey ? `?k=${options.secureKey}` : ''
  // 传输偏好：webcodecs 时页面不试 WebRTC，省掉连接失败那几秒；auto 仍然先试 WebRTC
  const transport = options.transport === 'webcodecs' ? 'webcodecs' : 'auto'
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>请求协助</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; overflow: hidden; }
  body {
    background: #000; color: #e8e8e8;
    font: 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  main { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: #000; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; object-fit: contain; background: #000; cursor: default; touch-action: none; outline: none; }
  #rtc { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  body.captured canvas { cursor: none; }
  body.unlocked canvas { cursor: default; }
  #cursor {
    position: fixed; left: 0; top: 0; display: none; width: 14px; height: 20px;
    pointer-events: none; z-index: 20; filter: drop-shadow(0 1px 1px rgba(0, 0, 0, .9));
  }
  #cursor svg { display: block; width: 100%; height: 100%; }
  /* 桌面位图自带阴影，不再叠一层 CSS 阴影 */
  #cursor.shape { filter: none; }
  #cursor img { display: none; }
  #cursor.shape svg { display: none; }
  #cursor.shape img { display: block; }
  body.captured #cursor { display: block; }
  .empty { position: absolute; color: #8a8a8a; font-size: 12px; pointer-events: none; }
  #secure { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #000; display: none; z-index: 10; }
  #banner {
    position: fixed; left: 0; right: 0; top: 0; z-index: 30; display: none; align-items: center; gap: 8px;
    min-height: 44px; padding: 8px 12px 8px 14px; background: #e8f1ff; color: #1f4fd1;
    box-shadow: 0 1px 0 rgba(0, 0, 0, .08);
  }
  #banner.show { display: flex; }
  #banner .banner-icon { display: flex; flex: none; }
  #banner .banner-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: 13px; }
  #banner button {
    flex: none; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer;
    border-radius: 6px; padding: 4px 8px; min-height: 28px; display: inline-flex; align-items: center; justify-content: center;
  }
  #banner button:hover { background: rgba(31, 79, 209, .1); }
  #banner button:focus-visible { outline: 2px solid #1f4fd1; outline-offset: 1px; }
  #banner button:disabled { opacity: .5; cursor: default; }
  #bannerAction { font-weight: 600; padding: 4px 10px; }
  #bannerClose { width: 28px; padding: 0; }
  #tools {
    position: fixed; right: 12px; top: 56px; z-index: 25; display: flex; gap: 6px;
    opacity: 0; transition: opacity .15s ease;
  }
  body:hover #tools, #tools:focus-within { opacity: 1; }
  #tools button {
    width: 34px; height: 34px; padding: 0; border: 0; border-radius: 50%; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    background: rgba(24, 24, 28, .68); color: #fff; backdrop-filter: blur(8px);
  }
  #tools button:hover { background: rgba(24, 24, 28, .86); }
  #tools button:focus-visible { outline: 2px solid #6ea8ff; outline-offset: 2px; }
  #tools button:disabled { opacity: .45; cursor: default; }
  #toast {
    position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 28;
    max-width: calc(100vw - 32px); padding: 6px 12px; border-radius: 999px;
    background: rgba(20, 20, 24, .82); color: #fff; font-size: 12px; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis; pointer-events: none; opacity: 0; transition: opacity .2s ease;
  }
  #toast.show { opacity: 1; }
  #keys { position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; background: transparent; }
  @media (prefers-color-scheme: dark) {
    #banner { background: #1b2b4d; color: #cfe0ff; }
    #banner button:hover { background: rgba(207, 224, 255, .12); }
    #banner button:focus-visible { outline-color: #cfe0ff; }
  }
</style>
</head>
<body>
<main id="stage">
  <canvas id="screen" tabindex="-1" aria-label="接管画面"></canvas>
  <video id="rtc" autoplay muted playsinline aria-hidden="true"></video>
  <iframe id="secure" title="安全桌面" aria-label="UAC 安全桌面"></iframe>
  <div id="cursor" aria-hidden="true">
    <svg viewBox="0 0 14 20"><path d="M1 1 L1 15 L5 11 L8 18 L11 16.5 L8 9.5 L13 9.5 Z" fill="#fff" stroke="#111" stroke-width="1"/></svg>
    <img id="cursorShape" alt="">
  </div>
  <div class="empty" id="empty">等待画面…</div>
</main>
<div id="banner" role="status">
  <span class="banner-icon" aria-hidden="true">
    <svg viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8 7v4M8 5.2v.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
  </span>
  <span class="banner-title" id="bannerTitle">请求协助</span>
  <button id="bannerAction" type="button">操作完成</button>
  <button id="bannerClose" type="button" title="跳过" aria-label="跳过">
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
  </button>
</div>
<div id="tools">
  <button id="refresh" type="button" title="刷新画面" aria-label="刷新画面">
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
  <button id="paste" type="button" title="粘贴" aria-label="粘贴">
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3" y="2.8" width="10" height="11.4" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.6 2.8h4.8v1.6H5.6z" fill="currentColor"/><path d="M5.5 7.2h5M5.5 9.8h3.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
  </button>
</div>
<div id="toast" role="status" aria-live="polite"></div>
<textarea id="keys" aria-hidden="true" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
<script>
(function () {
  'use strict';
  var ticket = new URLSearchParams(location.search).get('ticket') || '';
  var secureFrame = document.getElementById('secure');
  secureFrame.src = new URL('../secure' + ${JSON.stringify(secureQuery)}, location.href).href;
  secureFrame.addEventListener('load', function () {
    try { secureFrame.contentWindow.postMessage({ type: 'pcwork-secure-hello' }, '*'); } catch (e) { /* iframe 还没挂上 */ }
  });
  window.addEventListener('message', function (event) {
    if (event.source !== secureFrame.contentWindow) return;
    var data = event.data;
    if (!data || data.type !== 'pcwork-secure') return;
    setSecureMode(data.active === true);
  });
  var bannerNode = document.getElementById('banner');
  var bannerTitle = document.getElementById('bannerTitle');
  var bannerAction = document.getElementById('bannerAction');
  var bannerClose = document.getElementById('bannerClose');
  var toastNode = document.getElementById('toast');
  var canvas = document.getElementById('screen');
  var empty = document.getElementById('empty');
  var cursorNode = document.getElementById('cursor');
  var cursorImage = document.getElementById('cursorShape');
  // 位图坏了就退回内置箭头，避免在画面中显示损坏的位图
  cursorImage.addEventListener('error', function () { cursorNode.classList.remove('shape'); });
  var keys = document.getElementById('keys');
  var context = canvas.getContext('2d');
  var toastTimer = 0;
  var stickyToast = false;
  var presentation = null;
  var ws = null;
  var doneSent = false;
  var ended = false;
  var reconnectAttempts = 0;
  var reconnectTimer = null;
  var composing = false;
  var suppressInput = false;
  var allowNativePaste = false;
  var jpegPending = null;
  var jpegDecoding = false;
  var hasFrame = false;
  var twoFinger = false;
  var lastTouchY = 0;
  var lastDown = { at: 0, x: 0, y: 0 };
  var clickCountPending = 1;
  // 已经发给 guest 的按下：抬起按这张表配对，不管此时有没有获取到指针锁定
  var pressedButtons = { left: false, middle: false, right: false };
  // guest 当前的光标形状（helper 报的位图与热点）：获取到就按它画，无法获取用自绘箭头
  var cursorShape = null;
  var cursorTimer = 0;
  var movePending = null;
  var moveScheduled = false;
  var captured = false;
  // 安全桌面覆盖层活动时，主画面的接管状态必须冻结，避免两套输入状态互相抢
  var secureActive = false;
  // 本次打开页面已经接管过一次：Esc 脱离后重新接管的那一下要转发，首次接管只捕获
  var tookOver = false;
  // 指针锁定被环境拒绝时改用绝对坐标接管：内置浏览器的 session 拒绝 pointerLock，不给降级就完全不能操作
  var unlocked = false;
  // 环境明确不给指针锁定时为 true：页面加载就能查到，省掉一次无效点击
  var lockBlocked = false;
  var pointerLockPending = false;
  var virtualX = 0;
  var virtualY = 0;
  // 接管页两种画面：浏览器的 JPEG 帧，或会话桌面的视频访问单元（H.264/HEVC/AV1）
  var codec = 'jpeg';
  var transportPreference = '${transport}';
  var isVideo = false;
  var decoder = undefined;
  var videoCodec = null;
  var stamp = 0;
  var fps = 30;
  var createDecodeBackpressure = ${decodeBackpressureSource};
  var backpressure = createDecodeBackpressure({
    getDecoder: function () { return decoder; },
    onReset: function (target) {
      if (target === undefined || target === null || videoCodec === null) return;
      try { target.configure({ codec: videoCodec, optimizeForLatency: true }); } catch (error) { /* 等下一个 config 重建 */ }
    }
  });
  var meta = null;
  var rtcVideo = document.getElementById('rtc');
  var rtcActive = false;
  var rtcWs = null;
  var rtcPc = null;
  var rtcCandidates = [];
  var rtcPump = false;
  var rtcKey = ${JSON.stringify(options.secureKey ?? '')};
  // WebRTC 静默停帧不会触发 failed：媒体通道活着但不再出帧时，WebCodecs 帧又被丢弃，画面会一直停住
  var rtcLastFrameAt = 0;
  var RTC_STALL_MS = 5000;
  var FUNCTION_KEYS = {
    Enter: true, Tab: true, Backspace: true, Delete: true, Escape: true,
    ArrowLeft: true, ArrowUp: true, ArrowRight: true, ArrowDown: true,
    Home: true, End: true, PageUp: true, PageDown: true,
    F1: true, F2: true, F3: true, F4: true, F5: true, F6: true,
    F7: true, F8: true, F9: true, F10: true, F11: true, F12: true
  };

  function clearToast() {
    clearTimeout(toastTimer);
    stickyToast = false;
    toastNode.classList.remove('show');
  }

  function showToast(text, sticky) {
    if (typeof text !== 'string' || text.length === 0) { clearToast(); return; }
    toastNode.textContent = text;
    toastNode.classList.add('show');
    clearTimeout(toastTimer);
    stickyToast = sticky === true;
    if (!stickyToast) toastTimer = setTimeout(clearToast, 2400);
  }

  // 旧调用点统一收敛成必要提示：错误与安全桌面常驻，其余短暂显示后淡出
  function setStatus(text) {
    if (secureActive && text !== '安全桌面（UAC）') return;
    showToast(text, /失效|断开|不支持|失败|UAC|链接|出错/.test(text));
  }

  function setPresentation(p) {
    presentation = p !== null && typeof p === 'object' ? p : null;
    var title = presentation && typeof presentation.title === 'string' && presentation.title.length > 0
      ? presentation.title
      : "接管独立桌面";
    var action = presentation && typeof presentation.actionLabel === 'string' && presentation.actionLabel.length > 0
      ? presentation.actionLabel
      : '完成';
    bannerTitle.textContent = title;
    bannerAction.textContent = action;
    bannerNode.classList.add('show');
  }

  function setSecureMode(value) {
    if (secureActive === value) return;
    secureActive = value;
    secureFrame.style.display = value ? 'block' : 'none';
    if (value) {
      if (captured || pointerLockPending) releaseCapture();
      showToast('安全桌面（UAC）', true);
    } else {
      clearToast();
    }
  }

  function clamp01(value) { return Math.min(1, Math.max(0, value)); }

  function desktopWidth() {
    return meta !== null && meta.width > 0 ? meta.width : (canvas.width > 0 ? canvas.width : 1);
  }

  function desktopHeight() {
    return meta !== null && meta.height > 0 ? meta.height : (canvas.height > 0 ? canvas.height : 1);
  }

  // object-fit: contain 会在比例不同的窗口里留出黑边，坐标与光标只能按实际绘制区域换算。
  function contentRect() {
    var box = canvas.getBoundingClientRect();
    var dw = desktopWidth(), dh = desktopHeight();
    if (box.width <= 0 || box.height <= 0 || dw <= 0 || dh <= 0) return box;
    var scale = Math.min(box.width / dw, box.height / dh);
    var width = dw * scale, height = dh * scale;
    return {
      left: box.left + (box.width - width) / 2,
      top: box.top + (box.height - height) / 2,
      width: width,
      height: height
    };
  }

  function pointInDesktop(event) {
    var rect = contentRect();
    return {
      u: rect.width > 0 ? clamp01((event.clientX - rect.left) / rect.width) : 0,
      v: rect.height > 0 ? clamp01((event.clientY - rect.top) / rect.height) : 0
    };
  }

  function currentPoint(event) {
    if (!captured || unlocked) return pointInDesktop(event);
    return { u: clamp01(virtualX / desktopWidth()), v: clamp01(virtualY / desktopHeight()) };
  }

  // 指针锁定时系统光标被隐藏，光标由页面本地绘制，避免等待视频帧回显造成拖影。
  // 形状按 helper 报的桌面光标画，无法获取才退回内置箭头。无锁定接管时系统光标就在真实位置上，不再自绘。
  function updateCursor() {
    if (!captured || unlocked) {
      cursorNode.style.display = 'none';
      return;
    }
    var rect = contentRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    cursorNode.style.display = 'block';
    cursorNode.style.left = (rect.left + (virtualX / desktopWidth()) * rect.width) + 'px';
    cursorNode.style.top = (rect.top + (virtualY / desktopHeight()) * rect.height) + 'px';
    if (cursorShape === null) return;
    // 位图是桌面像素，热点对齐指针位置：缩放后左上角要往外挪一个热点
    var scale = rect.width / desktopWidth();
    cursorImage.style.width = (cursorShape.width * scale) + 'px';
    cursorImage.style.height = (cursorShape.height * scale) + 'px';
    cursorImage.style.transform = 'translate(' + (-cursorShape.hotspotX * scale) + 'px,'
      + (-cursorShape.hotspotY * scale) + 'px)';
  }

  function applyCursorShape(message) {
    if (typeof message.image !== 'string' || message.image.length === 0) return;
    cursorShape = {
      width: Number(message.width) || 0,
      height: Number(message.height) || 0,
      hotspotX: Number(message.hotspotX) || 0,
      hotspotY: Number(message.hotspotY) || 0,
    };
    cursorImage.src = 'data:image/png;base64,' + message.image;
    cursorNode.classList.add('shape');
    updateCursor();
  }

  function pollCursor() {
    if (!captured || unlocked || ws === null || ws.readyState !== 1) return;
    send({ type: 'cursor' });
  }

  function setCaptured(value) {
    if (captured === value) return;
    captured = value;
    if (value) {
      tookOver = true;
      document.body.classList.add('captured');
      showToast('按 Ctrl+Alt 交还控制', false);
      focusKeys();
      updateCursor();
      if (cursorTimer === 0) cursorTimer = setInterval(pollCursor, 100);
    } else {
      if (cursorTimer !== 0) { clearInterval(cursorTimer); cursorTimer = 0; }
      document.body.classList.remove('captured');
      if (!secureActive && !ended) clearToast();
      updateCursor();
    }
  }

  function enterUnlocked() {
    unlocked = true;
    document.body.classList.add('unlocked');
    setCaptured(true);
  }

  function fallbackUnlock() {
    if (captured || unlocked) return;
    // 记住这个环境无法获取指针锁定，下次接管不必再等一次异步失败
    lockBlocked = true;
    pointerLockPending = false;
    enterUnlocked();
  }

  function onPointerUnlock() {
    if (!captured && !pointerLockPending) return;
    pointerLockPending = false;
    unlocked = false;
    document.body.classList.remove('unlocked');
    setCaptured(false);
    // 桌面输入汇收到 release 会抬起所有按住的键与按钮，本地配对表跟着清空
    pressedButtons = { left: false, middle: false, right: false };
    if (!doneSent && !ended) send({ type: 'release' });
  }

  function releaseCapture() {
    if (document.pointerLockElement === canvas) {
      try { document.exitPointerLock(); } catch (error) { onPointerUnlock(); }
      return;
    }
    onPointerUnlock();
  }

  function lockPointer() {
    if (captured || pointerLockPending) return;
    pointerLockPending = true;
    function failed() {
      pointerLockPending = false;
      if (!captured) fallbackUnlock();
    }
    try {
      // 保留系统鼠标加速：movementX 与主桌面光标走同一条加速曲线。
      // 关闭加速后获取的是原始计数，灵敏度取决于鼠标 DPI，和主桌面对不上。
      var result = canvas.requestPointerLock();
      if (result !== undefined && typeof result.catch === 'function') result.catch(failed);
    } catch (error) {
      failed();
    }
  }

  function onCapturedKey(event, action) {
    if (!captured) return;
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    // Esc 是浏览器退出 Pointer Lock 的保留手势，不发给 guest；pointerlockchange 会按脱离处理。
    // 无锁定接管没有这个手势，Esc 照常发给桌面。
    if (event.key === 'Escape' && !unlocked) return;
    if (event.ctrlKey && event.altKey) {
      event.preventDefault();
      releaseCapture();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) {
      if (action === 'down' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
        if (allowNativePaste) return;
        event.preventDefault();
        void pasteFromClipboard();
        return;
      }
      event.preventDefault();
      send({ type: 'key', action: action, key: event.key, code: event.code, modifiers: modifiersOf(event) });
      return;
    }
    if (FUNCTION_KEYS[event.key] === true) {
      event.preventDefault();
      send({ type: 'key', action: action, key: event.key, code: event.code, modifiers: modifiersOf(event) });
    }
  }

  document.addEventListener('pointerlockchange', function () {
    if (document.pointerLockElement === canvas) {
      pointerLockPending = false;
      setCaptured(true);
    } else {
      onPointerUnlock();
    }
  });

  document.addEventListener('pointerlockerror', function () {
    pointerLockPending = false;
    if (!captured) fallbackUnlock();
  });

  // 权限查询能在用户点击前判断环境是否允许指针锁定，省掉一次注定失败的捕获
  function detectPointerLock() {
    if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return;
    try {
      navigator.permissions.query({ name: 'pointer-lock' }).then(function (status) {
        if (status.state === 'denied') lockBlocked = true;
      }, function () { /* 不认识的权限名就当未知 */ });
    } catch (error) { /* 老浏览器不支持这个权限名 */ }
  }
  detectPointerLock();

  document.addEventListener('keydown', function (event) { onCapturedKey(event, 'down'); }, true);
  document.addEventListener('keyup', function (event) { onCapturedKey(event, 'up'); }, true);
  window.addEventListener('resize', updateCursor);

  if (ticket.length === 0) {
    setStatus('链接缺少票据。请让 Agent 重新发起接管。');
    return;
  }

  var transport = typeof globalThis !== 'undefined' ? globalThis.__DSH_TRANSPORT__ : undefined;
  var wsOrigin = location.origin;
  if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl.length > 0) {
    try {
      var candidate = new URL(transport.streamBaseUrl);
      if (candidate.protocol === 'http:' || candidate.protocol === 'https:') wsOrigin = candidate.origin;
    } catch (error) { /* 注入值坏了就按页面 origin */ }
  }
  var wsPath = location.pathname.replace(/\/viewer\/?$/, '/viewer.ws');
  var wsUrl = new URL(wsPath, wsOrigin);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  var wsHref = wsUrl.href;

  function send(message) {
    if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  // 只有 viewer.ws 在通且拿到 hello 之后才允许点完成/跳过；断开（含被别的窗口顶下线）时禁用，避免点了静默丢。
  function updateBannerButtons() {
    var canAct = ws !== null && ws.readyState === WebSocket.OPEN && !doneSent && !ended;
    bannerAction.disabled = !canAct;
    bannerClose.disabled = !canAct;
  }

  function modifiersOf(event) {
    return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0)
      | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  }

  function point(event) {
    var rect = contentRect();
    return {
      u: rect.width > 0 ? clamp01((event.clientX - rect.left) / rect.width) : 0,
      v: rect.height > 0 ? clamp01((event.clientY - rect.top) / rect.height) : 0
    };
  }

  function buttonName(button) {
    return button === 2 ? 'right' : button === 1 ? 'middle' : 'left';
  }

  function finish(text) {
    if (document.pointerLockElement === canvas) {
      try { document.exitPointerLock(); } catch (error) { /* 已经释放 */ }
    }
    pointerLockPending = false;
    unlocked = false;
    document.body.classList.remove('unlocked');
    setCaptured(false);
    bannerAction.disabled = true;
    bannerClose.disabled = true;
    showToast(text, true);
    try { keys.blur(); } catch (error) { /* 没聚焦过 */ }
  }

  function pumpVideo() {
    if (rtcPump) return;
    rtcPump = true;
    function frame() {
      if (rtcActive && rtcVideo.readyState >= 2 && rtcVideo.videoWidth > 0) {
        if (canvas.width !== rtcVideo.videoWidth || canvas.height !== rtcVideo.videoHeight) {
          canvas.width = rtcVideo.videoWidth;
          canvas.height = rtcVideo.videoHeight;
          meta = { width: canvas.width, height: canvas.height };
          updateCursor();
        }
        try { context.drawImage(rtcVideo, 0, 0, canvas.width, canvas.height); } catch (error) { /* 首帧还没准备好 */ }
        rtcLastFrameAt = Date.now();
        if (!hasFrame) { hasFrame = true; empty.hidden = true; }
      }
      schedule();
    }
    // 视频帧回调保证每帧只画一次；无法获取时退回按屏幕刷新率重画，同一帧会被重复拷贝
    function schedule() {
      if (typeof rtcVideo.requestVideoFrameCallback === 'function') {
        rtcVideo.requestVideoFrameCallback(frame);
        return;
      }
      requestAnimationFrame(frame);
    }
    schedule();
  }

  function failRtc() {
    // 媒体通道掉线后画面由 WebCodecs 接着显示，状态栏说明当前走的是兼容路径
    var wasActive = rtcActive;
    rtcActive = false;
    try { rtcPc?.close(); } catch (error) { /* 已经关了 */ }
    rtcPc = null;
    rtcCandidates = [];
    try { rtcWs?.close(); } catch (error) { /* 已经断了 */ }
    rtcWs = null;
    if (wasActive && !ended && !doneSent) setStatus('已连接（兼容模式）');
  }

  /** 候选可能先于远端 SDP 到达；协议要求 remoteDescription 就绪后再调用 addIceCandidate。 */
  function addRtcCandidate(pc, candidate) {
    try {
      var pending = pc.addIceCandidate(candidate);
      if (pending && typeof pending.catch === 'function') pending.catch(function () {});
    } catch (error) { /* 候选已过期 */ }
  }

  function connectWebRtc() {
    if (typeof RTCPeerConnection === 'undefined') return;
    // 媒体已经连上就继续用，控制通道重连不重建 WebRTC
    if (rtcActive && rtcPc !== null && rtcPc.connectionState === 'connected') return;
    if (rtcWs !== null && (rtcWs.readyState === 0 || rtcWs.readyState === 1)) return;
    // 旧的信令可能停在半开状态，先清干净再建新的一路
    failRtc();
    var url = new URL('../webrtc.ws', location.href);
    if (rtcKey) url.searchParams.set('k', rtcKey);
    var scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    try {
      rtcWs = new WebSocket(scheme + '//' + url.host + url.pathname + url.search);
    } catch (error) {
      rtcWs = null;
      return;
    }
    rtcWs.onopen = function () { rtcWs.send(JSON.stringify({ type: 'ready' })); };
    rtcWs.onerror = failRtc;
    rtcWs.onclose = function () {
      rtcWs = null;
      // 信令断了不影响已经建立的媒体；没连上就丢掉残留的 PeerConnection
      if (!rtcActive) {
        try { rtcPc?.close(); } catch (error) { /* 已经关了 */ }
        rtcPc = null;
      }
    };
    rtcWs.onmessage = function (event) {
      var message;
      try { message = JSON.parse(event.data); } catch (error) { return; }
      if (message.type === 'offer') {
        try {
          rtcPc = new RTCPeerConnection({ iceServers: [] });
          rtcCandidates = [];
          rtcPc.ontrack = function (trackEvent) {
            rtcVideo.srcObject = trackEvent.streams[0] ?? new MediaStream([trackEvent.track]);
            rtcActive = true;
            rtcLastFrameAt = Date.now();
            setStatus('已连接');
            try { rtcVideo.play(); } catch (error) { /* 静音自动播放 */ }
            pumpVideo();
          };
          rtcPc.onicecandidate = function (candidateEvent) {
            if (candidateEvent.candidate !== null && rtcWs !== null) {
              rtcWs.send(JSON.stringify({
                type: 'candidate',
                candidate: candidateEvent.candidate.candidate,
                mid: candidateEvent.candidate.sdpMid
              }));
            }
          };
          rtcPc.onconnectionstatechange = function () {
            if (rtcPc !== null && (rtcPc.connectionState === 'failed' || rtcPc.connectionState === 'closed')) failRtc();
          };
          rtcPc.setRemoteDescription(message)
            .then(function () {
              var queued = rtcCandidates.splice(0);
              queued.forEach(function (candidate) { addRtcCandidate(rtcPc, candidate); });
              return rtcPc.createAnswer();
            })
            .then(function (answer) {
              return rtcPc.setLocalDescription(answer).then(function () {
                rtcWs?.send(JSON.stringify({ type: 'answer', sdp: answer.sdp }));
                for (var receiver of rtcPc.getReceivers()) {
                  try { receiver.jitterBufferTarget = 0; } catch (error) { /* 不支持 */ }
                  try { receiver.playoutDelayHint = 0; } catch (error) { /* 不支持 */ }
                }
              });
            })
            .catch(failRtc);
        } catch (error) {
          failRtc();
        }
        return;
      }
      if (message.type === 'candidate' && rtcPc !== null) {
        var candidate = { candidate: message.candidate, sdpMid: message.mid };
        if (rtcPc.remoteDescription === null) rtcCandidates.push(candidate);
        else addRtcCandidate(rtcPc, candidate);
        return;
      }
      if (message.type === 'error') failRtc();
    };
  }

  // 自动化与排障用的一次性状态快照，不包含票据或桌面内容。
  window.pcworkRtc = function () {
    return {
      active: rtcActive,
      state: rtcPc === null ? null : rtcPc.connectionState,
      width: rtcVideo.videoWidth,
      height: rtcVideo.videoHeight
    };
  };

  function connect() {
    if (doneSent || ended) return;
    setStatus(reconnectAttempts === 0 ? '连接中…' : '重连中…');
    ws = new WebSocket(wsHref);
    ws.binaryType = 'arraybuffer';
    ws.onopen = function () {
      reconnectAttempts = 0;
      send({ type: 'auth', ticket: ticket });
    };
    ws.onmessage = function (event) {
      if (typeof event.data === 'string') { onText(event.data); return; }
      onBinary(new Uint8Array(event.data));
    };
    ws.onclose = function (event) {
      ws = null;
      updateBannerButtons();
      if (doneSent || ended) { finish(isVideo ? '已交还独立桌面，可以关闭这个页面。' : '已交还浏览器，可以关闭这个页面。'); return; }
      if (event.code === 1008) {
        setStatus('链接已失效。请让 Agent 重新发起接管。');
        return;
      }
      // 同一张票又被打开时，服务端保留新连接，旧页面不再重连
      if (event.code === 4001) {
        setStatus('请求协助画面已在另一个窗口打开。');
        return;
      }
      reconnectAttempts += 1;
      if (reconnectAttempts > 20) { setStatus('连接已断开。刷新页面后重试。'); return; }
      var delay = Math.min(5000, 500 * reconnectAttempts);
      setStatus('连接已断开，' + (delay / 1000) + ' 秒后重连…');
      reconnectTimer = setTimeout(connect, delay);
    };
    ws.onerror = function () { /* onclose 会接管 */ };
  }

  function onText(raw) {
    var message;
    try { message = JSON.parse(raw); } catch (error) { return; }
    if (message === null || typeof message !== 'object') return;
    if (message.type === 'hello') {
      setPresentation(message.presentation);
      if (typeof message.codec === 'string') codec = message.codec;
      isVideo = codec !== 'jpeg';
      if (isVideo && typeof VideoDecoder === 'undefined') {
        showToast('当前浏览器不支持 WebCodecs，无法显示预览。', true);
        return;
      }
      if (!ended) clearToast();
      send({ type: 'ready' });
      updateBannerButtons();
      if (isVideo && transportPreference !== 'webcodecs') connectWebRtc();
      return;
    }
    if (message.type === 'meta') {
      if (Number.isFinite(message.width) && Number.isFinite(message.height)) {
        meta = { width: Math.round(message.width), height: Math.round(message.height) };
        // 桌面的画面可能被缩放编码，画布的坐标空间按会话原生尺寸算
        if (isVideo) resizeToMeta();
      }
      return;
    }
    if (message.type === 'cursor') {
      applyCursorShape(message);
      return;
    }
    if (message.type === 'status') {
      if (secureActive) return;
      if (message.state === 'active' || message.state === 'waiting') return;
      if (message.state === 'ended') {
        ended = true;
        finish('已结束，可以关闭这个页面。');
      }
      return;
    }
    if (message.type === 'error') {
      setStatus('出错：' + (message.message || message.code || '未知'));
    }
  }

  function resizeToMeta() {
    if (meta === null) return;
    if (canvas.width !== meta.width || canvas.height !== meta.height) {
      canvas.width = meta.width;
      canvas.height = meta.height;
      updateCursor();
    }
  }

  // 视频解码照预览页的做法：不带 description，关键帧里自带参数集；
  // 解码跟不上就跳到下一个关键帧，等不到时由背压控制器重置解码器。
  function configureVideo(config) {
    videoCodec = config.codec;
    backpressure.detach();
    if (decoder !== undefined) {
      try { decoder.close(); } catch (error) { /* 已经关了 */ }
      decoder = undefined;
    }
    // 切编码或切分辨率时旧解码器还在画上一套参考帧，先把画布清掉等新的关键帧
    try { context.clearRect(0, 0, canvas.width, canvas.height); } catch (error) { /* 画布还没尺寸 */ }
    try {
      decoder = new VideoDecoder({
        output: function (frame) {
          resizeToMeta();
          var width = canvas.width > 0 ? canvas.width : frame.displayWidth;
          var height = canvas.height > 0 ? canvas.height : frame.displayHeight;
          context.drawImage(frame, 0, 0, width, height);
          frame.close();
          if (!hasFrame) { hasFrame = true; empty.hidden = true; }
        },
        error: function () {
          backpressure.detach();
          decoder = undefined;
          setStatus('解码失败，等待下一个关键帧。');
        }
      });
      decoder.configure({ codec: config.codec, optimizeForLatency: true });
    } catch (error) {
      decoder = undefined;
      setStatus('当前浏览器无法解码 ' + config.codec + '。');
      return;
    }
    if (Number.isFinite(config.fps) && config.fps > 0) fps = config.fps;
    backpressure.attach(decoder);
  }

  function onVideoUnit(kindCode, payload) {
    if (decoder === undefined || decoder.state !== 'configured') return;
    var key = kindCode === 2;
    try {
      backpressure.feed(key, function () {
        stamp += Math.round(1e6 / fps);
        decoder.decode(new EncodedVideoChunk({
          type: key ? 'key' : 'delta',
          timestamp: stamp,
          data: payload
        }));
      });
    } catch (error) {
      backpressure.fail('decode-error');
    }
  }

  function onBinary(bytes) {
    if (rtcActive || bytes.length < 2) return;
    var kindCode = bytes[0];
    if (kindCode !== 0) {
      if (kindCode === 1) {
        var config;
        try { config = JSON.parse(new TextDecoder().decode(bytes.subarray(1))); } catch (error) { return; }
        if (config !== null && typeof config === 'object' && typeof config.codec === 'string') {
          configureVideo(config);
        }
        return;
      }
      onVideoUnit(kindCode, bytes.subarray(1));
      return;
    }
    // 解码跟不上时只保留最新一帧：旧帧就算解出来也已经被后面的画面覆盖。
    jpegPending = bytes.subarray(1);
    if (!jpegDecoding) {
      jpegDecoding = true;
      void drainJpeg();
    }
  }

  async function drainJpeg() {
    try {
      while (jpegPending !== null) {
        var payload = jpegPending;
        jpegPending = null;
        try {
          var bitmap = await createImageBitmap(new Blob([payload], { type: 'image/jpeg' }));
          try {
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            context.drawImage(bitmap, 0, 0);
            if (!hasFrame) { hasFrame = true; empty.hidden = true; }
          } finally {
            bitmap.close();
          }
        } catch (error) { /* 单帧坏掉不重试，继续追最新一帧 */ }
      }
    } finally {
      jpegDecoding = false;
    }
  }

  function focusKeys() {
    try { keys.focus({ preventScroll: true }); } catch (error) { keys.focus(); }
  }

  function flushMove() {
    moveScheduled = false;
    var event = movePending;
    movePending = null;
    // 没接管时鼠标划过画布只是悬停，不能把位置发成桌面移动
    if (event === null || twoFinger || !captured) return;
    var p = currentPoint(event);
    send({
      type: 'pointer', action: 'move', u: p.u, v: p.v,
      buttons: event.buttons, modifiers: modifiersOf(event)
    });
  }

  canvas.addEventListener('pointerdown', function (event) {
    if (twoFinger) return;
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
    event.preventDefault();
    if (!captured) {
      var start = pointInDesktop(event);
      virtualX = start.u * desktopWidth();
      virtualY = start.v * desktopHeight();
      if (lockBlocked) enterUnlocked();
      else lockPointer();
      // 首次接管只捕获，不转发成桌面点击，避免用户在提示层上误点图标。
      // Esc 脱离后重新接管的那一下照样转发，否则每次脱离都要多点一下才有反应
      // （浏览器还会拒绝紧跟解锁手势发出的锁定请求）。
      if (!lockBlocked && !tookOver) {
        focusKeys();
        return;
      }
    }
    focusKeys();
    // 无锁定接管时鼠标可能被拖出画布，捕获指针才能收到后续的移动和抬起
    if (unlocked) {
      try { canvas.setPointerCapture(event.pointerId); } catch (error) { /* 不支持捕获就按普通事件处理 */ }
    }
    var now = Date.now();
    var p = currentPoint(event);
    var dx = p.u * desktopWidth() - lastDown.x;
    var dy = p.v * desktopHeight() - lastDown.y;
    clickCountPending = (now - lastDown.at < 400 && Math.abs(dx) < 8 && Math.abs(dy) < 8) ? 2 : 1;
    lastDown = { at: now, x: p.u * desktopWidth(), y: p.v * desktopHeight() };
    var name = buttonName(event.button);
    pressedButtons[name] = true;
    send({
      type: 'pointer', action: 'down', u: p.u, v: p.v,
      button: name, buttons: event.buttons,
      clickCount: clickCountPending, modifiers: modifiersOf(event)
    });
  });

  canvas.addEventListener('pointerup', function (event) {
    if (twoFinger) return;
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
    var name = buttonName(event.button);
    // 按下时还没获取到指针锁定也要配对抬起，否则 guest 上的按钮会持续处于按下状态
    if (pressedButtons[name] !== true) return;
    pressedButtons[name] = false;
    if (unlocked) {
      try { canvas.releasePointerCapture(event.pointerId); } catch (error) { /* 没捕获就忽略 */ }
    }
    var p = currentPoint(event);
    send({
      type: 'pointer', action: 'up', u: p.u, v: p.v,
      button: name, buttons: event.buttons,
      clickCount: clickCountPending, modifiers: modifiersOf(event)
    });
  });

  canvas.addEventListener('pointermove', function (event) {
    if (twoFinger) return;
    if (captured && !unlocked) {
      var rect = contentRect();
      if (rect.width > 0) virtualX += (event.movementX || 0) * desktopWidth() / rect.width;
      if (rect.height > 0) virtualY += (event.movementY || 0) * desktopHeight() / rect.height;
      virtualX = Math.min(desktopWidth(), Math.max(0, virtualX));
      virtualY = Math.min(desktopHeight(), Math.max(0, virtualY));
      updateCursor();
    }
    movePending = event;
    if (!moveScheduled) {
      moveScheduled = true;
      requestAnimationFrame(flushMove);
    }
  });

  canvas.addEventListener('wheel', function (event) {
    if (!captured) return;
    event.preventDefault();
    var p = currentPoint(event);
    send({
      type: 'wheel', u: p.u, v: p.v,
      deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiersOf(event)
    });
  }, { passive: false });

  canvas.addEventListener('contextmenu', function (event) { event.preventDefault(); });

  // 两根手指上下滑当滚轮用；单指仍走 pointer 事件
  canvas.addEventListener('touchstart', function (event) {
    if (event.touches.length >= 2) {
      twoFinger = true;
      lastTouchY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
      event.preventDefault();
    }
  }, { passive: false });

  canvas.addEventListener('touchmove', function (event) {
    if (!twoFinger || event.touches.length < 2) return;
    event.preventDefault();
    var y = (event.touches[0].clientY + event.touches[1].clientY) / 2;
    var deltaY = lastTouchY - y;
    lastTouchY = y;
    if (deltaY === 0) return;
    var rect = contentRect();
    send({
      type: 'wheel',
      u: rect.width > 0 ? clamp01((event.touches[0].clientX - rect.left) / rect.width) : 0.5,
      v: rect.height > 0 ? clamp01((event.touches[0].clientY - rect.top) / rect.height) : 0.5,
      deltaX: 0, deltaY: deltaY, modifiers: 0
    });
  }, { passive: false });

  canvas.addEventListener('touchend', function (event) {
    if (event.touches.length < 2) twoFinger = false;
  }, { passive: true });

  keys.addEventListener('keydown', function (event) {
    if (captured) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Process') return;
    if (event.ctrlKey || event.metaKey || event.altKey) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
        // 剪贴板 API 被拒时改走 textarea 的原生粘贴，避免拦截下一次 Ctrl+V
        if (allowNativePaste) return;
        event.preventDefault();
        void pasteFromClipboard();
        return;
      }
      event.preventDefault();
      send({ type: 'key', action: 'down', key: event.key, code: event.code, modifiers: modifiersOf(event) });
      send({ type: 'key', action: 'up', key: event.key, code: event.code, modifiers: modifiersOf(event) });
      return;
    }
    if (FUNCTION_KEYS[event.key] === true) {
      event.preventDefault();
      send({ type: 'key', action: 'down', key: event.key, code: event.code, modifiers: modifiersOf(event) });
    }
  });

  keys.addEventListener('keyup', function (event) {
    if (captured) return;
    if (FUNCTION_KEYS[event.key] === true) {
      send({ type: 'key', action: 'up', key: event.key, code: event.code, modifiers: modifiersOf(event) });
    }
  });

  keys.addEventListener('input', function () {
    if (composing || suppressInput) return;
    var text = keys.value;
    keys.value = '';
    if (text.length > 0) send({ type: 'text', text: text });
  });

  keys.addEventListener('compositionstart', function () { composing = true; });

  keys.addEventListener('compositionend', function (event) {
    composing = false;
    suppressInput = true;
    setTimeout(function () { suppressInput = false; }, 0);
    keys.value = '';
    if (event.data) send({ type: 'text', text: event.data });
  });

  keys.addEventListener('paste', function (event) {
    event.preventDefault();
    allowNativePaste = false;
    var text = event.clipboardData ? event.clipboardData.getData('text/plain') : '';
    if (text.length > 0) send({ type: 'text', text: text });
  });

  async function pasteFromClipboard() {
    try {
      var text = await navigator.clipboard.readText();
      if (text.length === 0) { setStatus('剪贴板为空。'); return; }
      send({ type: 'text', text: text });
      setStatus('已粘贴 ' + text.length + ' 个字符。');
    } catch (error) {
      allowNativePaste = true;
      focusKeys();
      var pasteKey = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? 'Command+V' : 'Ctrl+V';
      setStatus('浏览器拒绝了剪贴板读取。已聚焦输入区，请按 ' + pasteKey + ' 粘贴。');
    }
  }

  document.getElementById('refresh').addEventListener('click', function () {
    send({ type: 'refresh' });
  });

  document.getElementById('paste').addEventListener('click', function () {
    void pasteFromClipboard();
  });

  function settle(action) {
    if (doneSent || ended) return;
    if (!send({ type: 'release' }) || !send({ type: action })) {
      updateBannerButtons();
      showToast('连接未就绪，请稍候再试', true);
      return;
    }
    doneSent = true;
    releaseCapture();
    updateBannerButtons();
  }

  bannerAction.addEventListener('click', function () { settle('done'); });
  bannerClose.addEventListener('click', function () { settle('skip'); });

  window.addEventListener('beforeunload', function () {
    if (ws !== null && ws.readyState === WebSocket.OPEN && !doneSent) {
      send({ type: 'release' });
      ws.close();
    }
  });

  // 媒体通道活着但不再出帧时切回 WebCodecs：rtcActive 期间字节帧被丢弃，不切就一直停在最后一帧
  setInterval(function () {
    if (!rtcActive || ended || doneSent) return;
    // 页面不可见时视频帧回调本来就不跑，这时按「刚出过帧」处理，免得切回标签页就误判
    if (document.visibilityState !== 'visible') { rtcLastFrameAt = Date.now(); return; }
    if (Date.now() - rtcLastFrameAt < RTC_STALL_MS) return;
    failRtc();
    // 字节帧这边从丢帧处接着来，要一帧 IDR 才能立刻解出画面
    send({ type: 'refresh' });
  }, 1000);

  updateBannerButtons();
  connect();
})();
</script>
</body>
</html>`
}
