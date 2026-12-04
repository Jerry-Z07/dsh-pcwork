// 接手页脚本是模板字符串，这里只锁定重连状态机的关键分支；页面行为由实例验证覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { remoteViewerPage } from '../lib/remote-viewer.js'

test('同一张票在别的窗口打开时，旧页面停止重连', () => {
  const html = remoteViewerPage({ secureKey: 'test-key' })
  assert.match(html, /event\.code === 4001/)
  assert.match(html, /查看页已在另一个窗口打开。/)
})

test('WebRTC 信令关闭总是清掉旧引用，重建前重置残留连接', () => {
  const html = remoteViewerPage()
  assert.match(html, /rtcWs = null;\s*\n\s*\/\/ 信令断了不影响已经建立的媒体/)
  assert.match(html, /failRtc\(\);\s*\n\s*var url = new URL\('\.\.\/webrtc\.ws'/)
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

test('环境声明拒绝指针锁定时，第一次点击直接接管并转发', () => {
  const html = remoteViewerPage()
  assert.match(html, /navigator\.permissions\.query\(\{ name: 'pointer-lock' \}\)/)
  assert.match(html, /if \(!lockBlocked\) \{/)
  assert.match(html, /\n      enterUnlocked\(\);/)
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
