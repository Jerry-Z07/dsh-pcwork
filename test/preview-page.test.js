import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { previewPage } from '../lib/session.js'

test('预览页按实际桌面尺寸决定画布和最大宽度', () => {
  const html = previewPage({
    desktopWidth: 1024,
    desktopHeight: 768,
    streamFps: 30,
    previewRoute: '/pcwork/preview',
  })
  assert.match(html, /max-width: 1024px/)
  assert.match(html, /<canvas id="screen" width="1024" height="768"/)
  assert.doesNotMatch(html, /max-width: 1280px/)
})

test('预览页把画布宽度交给桌面宽度，画面按自身比例缩放', () => {
  const html = previewPage({
    desktopWidth: 1920,
    desktopHeight: 1080,
    streamFps: 30,
    previewRoute: '/pcwork/preview',
  })
  assert.match(html, /max-width: 1920px/)
  assert.match(html, /canvas \{ display: block; width: 100%; height: auto; background: #000 \}/)
})

test('预览页可以固定预览比例，画面等比缩放', () => {
  const html = previewPage({
    desktopWidth: 1024,
    desktopHeight: 768,
    previewAspect: '16:9',
    streamFps: 30,
    previewRoute: '/pcwork/preview',
  })
  assert.match(html, /aspect-ratio: 16 \/ 9;/)
  assert.match(html, /canvas \{ display: block; width: 100%; height: 100%; object-fit: contain; background: #000 \}/)
})

test('预览页的内联脚本能解析', () => {
  const html = previewPage({
    desktopWidth: 1024,
    desktopHeight: 768,
    streamFps: 30,
    previewRoute: '/pcwork/preview',
  })
  const match = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.notEqual(match, null)
  // 模板字符串里写正则会丢掉 \/ 的转义，脚本到浏览器里才报语法错，这里提前挡
  assert.doesNotThrow(() => new Function(match[1]))
})

test('预览页按 9 字节帧头取载荷，采集时刻来自帧头', () => {
  const html = previewPage({
    desktopWidth: 1024,
    desktopHeight: 768,
    streamFps: 30,
    previewRoute: '/pcwork/preview',
  })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.match(script, /data: bytes\.subarray\(9\)/)
  assert.doesNotMatch(script, /bytes\.subarray\(1\)/)
})

function runPreviewScript(options = {}) {
  const html = previewPage({
    desktopWidth: 1024,
    desktopHeight: 768,
    streamFps: 30,
    previewRoute: '/pcwork/preview',
    ...options,
  })
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const hint = { textContent: `${options.streamFps ?? 30} fps · 只读预览` }
  const secure = { style: {}, contentWindow: {}, onload: null }
  const canvas = {
    width: 1024,
    height: 768,
    getContext: () => ({ clearRect() {}, drawImage() {} }),
  }
  const stage = { style: {} }
  const elements = { screen: canvas, stage, hint, secure }
  const messageListeners = []
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      sockets.push(this)
    }
    send() {}
    close() { this.readyState = 3 }
  }
  FakeWebSocket.OPEN = 1
  class FakeVideoDecoder {
    constructor(init) { this.init = init; this.state = 'unconfigured' }
    configure() { this.state = 'configured' }
    decode() {}
    close() { this.state = 'closed' }
  }
  vm.runInNewContext(script, {
    document: { getElementById: (id) => elements[id] },
    window: { addEventListener: (type, listener) => { if (type === 'message') messageListeners.push(listener) } },
    location: { origin: 'http://127.0.0.1:1145', pathname: '/pcwork/preview' },
    WebSocket: FakeWebSocket,
    VideoDecoder: FakeVideoDecoder,
    EncodedVideoChunk: class {},
    URL,
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  return {
    hint,
    secure,
    socket: sockets[0],
    post(data) {
      for (const listener of messageListeners) {
        listener({ source: secure.contentWindow, data })
      }
    },
  }
}

test('安全桌面结束后恢复期间发生的最新预览状态', () => {
  const runtime = runPreviewScript()
  runtime.socket.onclose({ code: 1006 })
  assert.match(runtime.hint.textContent, /预览断开，正在重连（1\/5）/)

  runtime.post({ type: 'pcwork-secure', active: true })
  assert.equal(runtime.hint.textContent, '安全桌面（UAC）')
  assert.equal(runtime.secure.style.display, 'block')

  runtime.socket.onclose({ code: 1006 })
  assert.equal(runtime.hint.textContent, '安全桌面（UAC）', '安全桌面期间的新状态不覆盖 UAC 提示')

  runtime.post({ type: 'pcwork-secure', active: false })
  assert.match(runtime.hint.textContent, /预览断开，正在重连（2\/5）/)
  assert.equal(runtime.secure.style.display, 'none')
})