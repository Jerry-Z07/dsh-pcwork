// 接管页脚本是模板字符串，这里只锁定重连状态机的关键分支；页面行为由实例验证覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { remoteViewerPage } from '../lib/remote-viewer.js'
import { VIEWER_CSP } from '../lib/session.js'

test('同一张票在别的窗口打开时，旧页面停止重连', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /event\.code === 4001/)
  assert.match(html, /请求协助画面已在另一个窗口打开。/)
})

test('传输偏好选 WebCodecs 时接管页不试 WebRTC', () => {
  const html = remoteViewerPage({ transport: 'webcodecs' })
  assert.match(html, /var transportPreference = 'webcodecs';/)
  assert.match(html, /if \(isVideo && transportPreference !== 'webcodecs'\) connectWebRtc\(\);/)
  // 自动仍先试 WebRTC
  assert.match(remoteViewerPage(), /var transportPreference = 'auto';/)
})

test('WebRTC 信令关闭总是清掉旧引用，重建前重置残留连接', () => {
  const html = remoteViewerPage()
  assert.match(html, /rtcWs = null;\s*\n\s*\/\/ 信令断了不影响已经建立的媒体/)
  assert.match(html, /failRtc\(\);\s*\n\s*var url = new URL\('\.\.\/webrtc\.ws'/)
})

test('WebRTC 候选早于远端 SDP 时先排队，就绪后再加入', () => {
  const html = remoteViewerPage()
  assert.match(html, /var rtcCandidates = \[\];/)
  assert.match(html, /if \(rtcPc\.remoteDescription === null\) rtcCandidates\.push\(candidate\);/)
  assert.match(html, /var queued = rtcCandidates\.splice\(0\);\s*\n\s*queued\.forEach\(function \(candidate\) \{ addRtcCandidate\(rtcPc, candidate\); \}\);/)
  assert.match(html, /rtcPc = null;\s*\n\s*rtcCandidates = \[\];/)
})

test('媒体通道掉线后回退兼容模式，并在状态栏说明', () => {
  const html = remoteViewerPage()
  assert.match(html, /var wasActive = rtcActive;/)
  assert.match(html, /if \(wasActive && !ended && !doneSent\) setStatus\('已连接（兼容模式）'\)/)
})

test('指针锁定被拒时改用绝对坐标接管，系统指针保持可见', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /if \(!captured\) fallbackUnlock\(\)/)
  assert.match(html, /if \(!captured \|\| unlocked\) return pointInDesktop\(event\)/)
  assert.doesNotMatch(html, /cursor:\s*crosshair/)
  assert.match(html, /body\.unlocked canvas \{ cursor: default; \}/)
})

test('指针锁定保留系统鼠标加速，手感与主桌面一致', () => {
  const html = remoteViewerPage()
  assert.doesNotMatch(html, /unadjustedMovement/)
  assert.match(html, /var result = canvas\.requestPointerLock\(\);/)
})

test('环境声明拒绝指针锁定时，第一次点击直接接管并转发', () => {
  const html = remoteViewerPage()
  assert.match(html, /navigator\.permissions\.query\(\{ name: 'pointer-lock' \}\)/)
  assert.match(html, /if \(lockBlocked\) enterUnlocked\(\);/)
  assert.match(html, /else lockPointer\(\);/)
})

test('首次接管只捕获，Esc 脱离后重新接管的那一下照样转发', () => {
  const html = remoteViewerPage()
  assert.match(html, /var tookOver = false;/)
  assert.match(html, /if \(!lockBlocked && !tookOver\) \{/)
  assert.match(html, /tookOver = true;/)
})

test('按下与抬起按按钮配对，没有锁定时也能收到抬起', () => {
  const html = remoteViewerPage()
  assert.match(html, /var pressedButtons = \{ left: false, middle: false, right: false \};/)
  assert.match(html, /pressedButtons\[name\] = true;/)
  assert.match(html, /if \(pressedButtons\[name\] !== true\) return;/)
})

test('无锁定接管时系统光标保持可见', () => {
  const html = remoteViewerPage()
  assert.match(html, /body\.unlocked canvas \{ cursor: default; \}/)
})

test('无锁定接管时 Esc 照常发给桌面', () => {
  const html = remoteViewerPage()
  assert.match(html, /if \(event\.key === 'Escape' && !unlocked\) return;/)
})

test('没接管时鼠标划过画布不发移动，滚轮也不转发', () => {
  const html = remoteViewerPage()
  assert.match(html, /if \(event === null \|\| twoFinger \|\| !captured\) return;/)
  assert.match(html, /canvas\.addEventListener\('wheel', function \(event\) \{\n    if \(!captured\) return;/)
})

test('接管页的 CSP 放行光标位图，其余资源仍然只认自己', () => {
  assert.match(VIEWER_CSP, /img-src data:;/)
  assert.match(VIEWER_CSP, /default-src 'none';/)
  assert.match(VIEWER_CSP, /connect-src 'self'/)
})

test('视频解码走共享背压控制器，内联源码可解析', () => {
  const html = remoteViewerPage()
  assert.match(html, /function createDecodeBackpressure/)
  assert.match(html, /var backpressure = createDecodeBackpressure/)
  assert.match(html, /backpressure\.attach\(decoder\)/)
  assert.match(html, /backpressure\.feed\(key,/)
  assert.doesNotMatch(html, /decodeQueueSize > 8/)
  const match = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.notEqual(match, null)
  assert.doesNotThrow(() => new Function(match[1]))
})

test('JPEG 解码跟不上时只保留最新一帧', () => {
  const html = remoteViewerPage()
  assert.match(html, /var jpegPending = null;\s*\n\s*var jpegDecoding = false;/)
  assert.match(html, /jpegPending = bytes\.subarray\(1\);/)
  assert.match(html, /if \(!jpegDecoding\) \{\s*\n\s*jpegDecoding = true;\s*\n\s*void drainJpeg\(\);/)
  assert.match(html, /while \(jpegPending !== null\)/)
  assert.match(html, /jpegPending = null;\s*\n\s*try \{\s*\n\s*var bitmap = await createImageBitmap/)
  assert.doesNotMatch(html, /decoding = decoding\.then/)
})

test('安全桌面出现时冻结主画面接管状态，退出后交回点击重新接管', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /var secureActive = false;/)
  assert.match(html, /setSecureMode\(data\.active === true\)/)
  assert.match(html, /showToast\('安全桌面（UAC）', true\)/)
  assert.match(html, /clearToast\(\);/)
  assert.doesNotMatch(html, /captureHint/)
  // 不允许再由安全消息直接改 captured，否则状态栏和按钮锁会互相打架
  assert.doesNotMatch(html, /if \(data\.active\) \{\s*captured = false;/)
})

test('安全桌面期间连接状态不能覆盖 UAC 状态', () => {
  const html = remoteViewerPage()
  assert.match(html, /if \(secureActive && text !== '安全桌面（UAC）'\) return;/)
  assert.match(html, /if \(message\.type === 'status'\) \{\s*if \(secureActive\) return;/)
})

test('拿到桌面光标形状后按真实位图绘制，拿不到保留内置箭头', () => {
  const html = remoteViewerPage()
  assert.match(html, /<img id="cursorShape" alt="">/)
  assert.match(html, /cursorImage\.src = 'data:image\/png;base64,' \+ message\.image;/)
  assert.match(html, /cursorImage\.style\.transform = 'translate\('/)
  assert.match(html, /cursorNode\.classList\.add\('shape'\)/)
  assert.match(html, /if \(cursorTimer === 0\) cursorTimer = setInterval\(pollCursor, 100\);/)
  assert.match(html, /cursorImage\.addEventListener\('error', function \(\) \{ cursorNode\.classList\.remove\('shape'\); \}\);/)
  assert.match(html, /send\(\{ type: 'cursor' \}\)/)
  // 桌面把光标藏起来时不推形状，页面保留上一个，指针位置一直看得见
  assert.match(html, /function applyCursorShape\(message\) \{\n    if \(typeof message\.image !== 'string' \|\| message\.image\.length === 0\) return;/)
})

/** 在 Node vm 里执行接管页内联脚本，只提供它用到的最小 DOM/WebSocket/定时器桩 */
async function bootViewerPage({ width = 647, height = 862, left = 10, top = 100 } = {}) {
  const html = remoteViewerPage({ secureKey: 'test-key', transport: 'webcodecs' })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script, '接管页应包含内联脚本')

  const elements = new Map()
  function makeElement(id) {
    const listeners = new Map()
    const classes = new Set()
    return {
      id,
      disabled: false,
      hidden: false,
      textContent: '',
      style: {},
      width: 1920,
      height: 1080,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(fn)
      },
      removeEventListener() {},
      dispatch(type, extra = {}) {
        for (const fn of [...(listeners.get(type) ?? [])]) {
          fn({ preventDefault() {}, stopPropagation() {}, button: 0, buttons: 0, modifiers: 0, ...extra })
        }
      },
      click() {
        if (!this.disabled) this.dispatch('click')
      },
      focus() {},
      blur() {},
      setPointerCapture() {},
      releasePointerCapture() {},
      requestPointerLock() { return Promise.resolve() },
      getContext() { return new Proxy({}, { get: () => () => ({ data: new Uint8ClampedArray(4) }) }) },
      getBoundingClientRect() { return { left, top, width, height, right: left + width, bottom: top + height } },
    }
  }

  const sockets = []
  class FakeWebSocket {
    static OPEN = 1
    constructor(url) {
      this.url = String(url)
      this.readyState = 0
      this.sent = []
      sockets.push(this)
    }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
  }

  let nextTimer = 1
  const timeouts = new Map()
  const intervals = []
  const documentListeners = new Map()
  const doc = {
    pointerLockElement: null,
    visibilityState: 'visible',
    exitPointerLock() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    },
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      documentListeners.get(type).push(fn)
    },
    removeEventListener() {},
  }
  doc.body = doc.getElementById('body')

  const sandbox = {
    URL,
    URLSearchParams,
    console,
    WebSocket: FakeWebSocket,
    document: doc,
    navigator: {
      userAgent: 'node-test',
      platform: 'Win32',
      permissions: { query: async () => ({ state: 'denied' }) },
      clipboard: { readText: async () => '' },
    },
    location: {
      search: '?ticket=test-ticket',
      pathname: '/pcwork/preview/viewer/',
      href: 'http://127.0.0.1:1145/pcwork/preview/viewer/?ticket=test-ticket',
      origin: 'http://127.0.0.1:1145',
    },
    window: { addEventListener() {}, removeEventListener() {} },
    setTimeout(fn) { const id = nextTimer++; timeouts.set(id, fn); return id },
    clearTimeout(id) { timeouts.delete(id) },
    setInterval(fn) { intervals.push(fn); return intervals.length },
    clearInterval() {},
    requestAnimationFrame(fn) { fn(); return 1 },
  }
  vm.runInNewContext(script, sandbox, { filename: 'remote-viewer-inline.js' })
  await new Promise((resolve) => setImmediate(resolve))

  const el = (id) => doc.getElementById(id)
  const runQueuedTimeouts = () => {
    const batch = [...timeouts.entries()]
    timeouts.clear()
    for (const [, fn] of batch) fn()
  }
  return { el, sockets, runQueuedTimeouts }
}

test('接管页 contain 黑边：坐标按实际画面区域换算，黑边内点击钳到边缘', async () => {
  const { el, sockets } = await bootViewerPage({ width: 647, height: 862, left: 10, top: 100 })
  const canvas = el('screen')
  const ws = sockets.find((s) => s.url.includes('viewer.ws'))
  assert.ok(ws, '脚本应连 viewer.ws')
  ws.readyState = 1
  ws.onopen({})
  ws.onmessage({ data: JSON.stringify({ type: 'hello', codec: 'jpeg', capabilities: { done: true, skip: true } }) })

  // 1920x1080 画面在 647x862 盒子内实际绘制为宽 647、高 364.0625，垂直偏移约 248.96875
  const drawnH = (647 * 1080) / 1920
  const drawnTop = 100 + (862 - drawnH) / 2
  const x = 10 + 647 * 0.1
  const y = drawnTop + drawnH * 0.1

  // 权限桩回 denied，第一次按下直接进无锁定接管并发送当前点坐标
  canvas.dispatch('pointerdown', { button: 0, buttons: 1, clientX: x, clientY: y, pointerId: 1 })
  canvas.dispatch('pointerup', { button: 0, buttons: 0, clientX: x, clientY: y, pointerId: 1 })
  canvas.dispatch('wheel', { clientX: x, clientY: y, deltaX: 0, deltaY: 120 })

  const down = ws.sent.find((m) => m.type === 'pointer' && m.action === 'down')
  assert.ok(down, '接管后应发送 pointer down')
  assert.ok(Math.abs(down.u - 0.1) < 1e-4 && Math.abs(down.v - 0.1) < 1e-4, `期望 u/v≈0.1，实得 ${down.u}, ${down.v}`)

  const wheel = ws.sent.filter((m) => m.type === 'wheel').at(-1)
  assert.ok(Math.abs(wheel.u - 0.1) < 1e-4 && Math.abs(wheel.v - 0.1) < 1e-4, `滚轮坐标同样按画面换算，实得 ${wheel.u}, ${wheel.v}`)

  // 黑边区域（y=120 在画面绘制上边缘 348.97 之上）点击应钳到 v=0 而不是负数
  canvas.dispatch('wheel', { clientX: x, clientY: 120, deltaX: 0, deltaY: 120 })
  const barWheel = ws.sent.filter((m) => m.type === 'wheel').at(-1)
  assert.equal(barWheel.v, 0)
  assert.ok(Math.abs(barWheel.u - 0.1) < 1e-4)
})

test('提示条按钮：未连上禁用、hello 后可用、断线点击不静默丢弃、重连后恢复可点', async () => {
  const { el, sockets, runQueuedTimeouts } = await bootViewerPage()
  const actionBtn = el('bannerAction')
  const closeBtn = el('bannerClose')
  assert.equal(actionBtn.disabled, true)
  assert.equal(closeBtn.disabled, true)

  const ws1 = sockets.find((s) => s.url.includes('viewer.ws'))
  ws1.readyState = 1
  ws1.onopen({})
  assert.equal(actionBtn.disabled, true, '拿到 hello 完成认证前按钮仍不可用')
  ws1.onmessage({ data: JSON.stringify({ type: 'hello', codec: 'jpeg', capabilities: { done: true, skip: true }, presentation: { title: '请登录', actionLabel: '操作完成' } }) })
  assert.equal(actionBtn.disabled, false)
  assert.equal(el('bannerTitle').textContent, '请登录')

  // 模拟 onclose 尚未派发的竞态：直接触发 click 监听，操作未送达不应发送 done、不应锁死
  ws1.readyState = 3
  actionBtn.dispatch('click')
  assert.equal(ws1.sent.filter((m) => m.type === 'done').length, 0, '连接已断时不应伪造已发送 done')
  assert.match(el('toast').textContent, /连接未就绪/)

  // 正式 onclose 触发重连：按钮保持禁用，重连拿到 hello 后恢复可点并真能发出 done
  ws1.onclose({ code: 1006 })
  assert.equal(actionBtn.disabled, true)
  runQueuedTimeouts()
  const viewers = sockets.filter((s) => s.url.includes('viewer.ws'))
  assert.equal(viewers.length, 2, '应发起重连')
  const ws2 = viewers[1]
  ws2.readyState = 1
  ws2.onopen({})
  ws2.onmessage({ data: JSON.stringify({ type: 'hello', codec: 'jpeg', capabilities: { done: true, skip: true } }) })
  assert.equal(actionBtn.disabled, false)
  actionBtn.click()
  assert.equal(ws2.sent.filter((m) => m.type === 'done').length, 1, '恢复后点击应发出 done')
  assert.equal(actionBtn.disabled, true)
})

test('提示条按钮：被另一个窗口顶下线（4001）后禁用按钮且不重连', async () => {
  const { el, sockets, runQueuedTimeouts } = await bootViewerPage()
  const ws = sockets.find((s) => s.url.includes('viewer.ws'))
  ws.readyState = 1
  ws.onopen({})
  ws.onmessage({ data: JSON.stringify({ type: 'hello', codec: 'jpeg', capabilities: { done: true, skip: true } }) })
  assert.equal(el('bannerAction').disabled, false)

  ws.readyState = 3
  ws.onclose({ code: 4001 })
  runQueuedTimeouts()
  assert.equal(sockets.filter((s) => s.url.includes('viewer.ws')).length, 1, '4001 不得重连抢回票')
  assert.equal(el('bannerAction').disabled, true)
  assert.equal(el('bannerClose').disabled, true)
  assert.match(el('toast').textContent, /另一个窗口/)
})
