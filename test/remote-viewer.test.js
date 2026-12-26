// 接管页脚本是模板字符串，这里只锁定重连状态机的关键分支；页面行为由实例验证覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteViewerPage } from '../lib/remote-viewer.js'
import { VIEWER_CSP } from '../lib/session.js'

test('同一张票在别的窗口打开时，旧页面停止重连', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /event\.code === 4001/)
  assert.match(html, /接管页已在另一个窗口打开。/)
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

test('指针锁定被拒时改用绝对坐标接管，状态栏说明指针可见', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /if \(!captured\) fallbackUnlock\(\)/)
  assert.match(html, /if \(!captured \|\| unlocked\) return pointInDesktop\(event\)/)
  assert.doesNotMatch(html, /cursor:\s*crosshair/)
  assert.match(html, /已接管鼠标键盘（浏览器禁用了指针锁定，鼠标指针保持可见）/)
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
  assert.match(html, /captureHint\.textContent = '安全桌面操作中'/)
  assert.match(html, /captureHint\.textContent = '已脱离 · 点击画面重新接管'/)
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
