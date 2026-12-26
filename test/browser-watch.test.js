// 无头浏览器画中画：CDP 帧源的 JPEG 扇出。这里用假的 WsConnection 与假帧源，
// 验的是扇出、背压丢帧和断开收尾，不碰真实浏览器。
import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserWatchStream } from '../lib/browser-watch.js'
import { WsConnection } from '../lib/ws.js'

function peer() {
  const record = { text: [], binary: [], closed: null, bufferedBytes: 0, onclose: null }
  record.sendText = (value) => { record.text.push(value); return true }
  record.sendBinary = (value) => { record.binary.push(value); return true }
  record.close = (code, reason) => { record.closed = { code, reason } }
  return record
}

function fakeSource() {
  const state = { ctor: null, start: null, handlers: null, stopped: 0 }
  const source = {
    start(options) {
      state.start = options
      state.handlers = options
      return Promise.resolve()
    },
    stop() { state.stopped += 1 },
  }
  return { source, state }
}

test('BrowserWatchStream 扇出 JPEG、按积压丢帧并在源结束时关闭连接', async () => {
  const original = WsConnection.accept
  const first = peer()
  const second = peer()
  const queue = [first, second]
  WsConnection.accept = () => queue.shift()
  try {
    const { source, state } = fakeSource()
    let created = 0
    const watch = new BrowserWatchStream({
      desktop: 'virtual',
      port: 9222,
      logger: { warn: () => {} },
      createSource: (options) => {
        created += 1
        state.ctor = options
        return source
      },
    })
    const request = { url: '/pcwork/preview/browser.ws?desktop=virtual', headers: {} }
    const socket = { end: () => {}, destroy: () => {} }

    watch.attach(request, socket, Buffer.alloc(0))
    watch.attach(request, socket, Buffer.alloc(0))
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(created, 1, '并发首连只创建和启动一个帧源')
    assert.equal(state.ctor.screencast.quality, 55)
    assert.equal(state.ctor.screencast.maxHeight, 720)
    assert.equal(state.ctor.screenshotQuality, 55)
    assert.deepEqual(JSON.parse(first.text[0]), { type: 'config', codec: 'jpeg', fps: 0, width: 0, height: 0 })

    state.handlers.onMeta({ width: 800, height: 600 })
    assert.deepEqual(JSON.parse(first.text[1]), { type: 'config', codec: 'jpeg', fps: 0, width: 800, height: 600 })

    state.handlers.onFrame({ data: Buffer.from([1, 2, 3]) })
    assert.equal(first.binary.length, 1)
    assert.equal(second.binary.length, 1)

    second.bufferedBytes = 2 * 1024 * 1024
    state.handlers.onFrame({ data: Buffer.from([4, 5]) })
    assert.equal(first.binary.length, 2)
    assert.equal(second.binary.length, 1)
    assert.equal(watch.stats().dropped, 1)

    state.handlers.onEnd('closed')
    assert.equal(first.closed.code, 1011)
    assert.equal(second.closed.code, 1011)
    assert.equal(watch.stats().alive, false)
    assert.match(watch.stats().error, /CDP/)
    assert.equal(state.stopped, 1)
  } finally {
    WsConnection.accept = original
  }
})

test('最后一个观看端断开就停止帧源', async () => {
  const original = WsConnection.accept
  const first = peer()
  WsConnection.accept = () => first
  try {
    const { source, state } = fakeSource()
    const watch = new BrowserWatchStream({
      desktop: 'main',
      port: 9222,
      logger: { warn: () => {} },
      createSource: () => source,
    })
    watch.attach({ url: '/', headers: {} }, { end: () => {}, destroy: () => {} }, Buffer.alloc(0))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(watch.stats().alive, true)

    first.onclose()
    assert.equal(state.stopped, 1)
    assert.equal(watch.stats().alive, false)
    assert.equal(watch.stats().clients, 0)
  } finally {
    WsConnection.accept = original
  }
})

test('BrowserWatchStream.close 之后的新连接直接拒绝，不再启动帧源', async () => {
  const original = WsConnection.accept
  let accepted = false
  WsConnection.accept = () => {
    accepted = true
    return peer()
  }
  try {
    let created = 0
    const watch = new BrowserWatchStream({
      desktop: 'main',
      port: 9222,
      createSource: () => {
        created += 1
        return fakeSource().source
      },
    })
    await watch.close()
    const response = []
    watch.attach({ url: '/', headers: {} }, { end: (value) => response.push(String(value)) }, Buffer.alloc(0))
    assert.equal(accepted, false)
    assert.equal(created, 0)
    assert.ok(response[0].startsWith('HTTP/1.1 503 '))
  } finally {
    WsConnection.accept = original
  }
})

test('BrowserWatchStream.close 在 start 等待期间立即停止帧源，迟到启动不留下画面', async () => {
  const original = WsConnection.accept
  const first = peer()
  WsConnection.accept = () => first
  try {
    let resolveStart
    let stopped = 0
    let handlers
    const source = {
      start(options) {
        handlers = options
        return new Promise((resolve) => { resolveStart = resolve })
      },
      stop() { stopped += 1 },
    }
    const watch = new BrowserWatchStream({
      desktop: 'main',
      port: 9222,
      createSource: () => source,
    })
    watch.attach({ url: '/', headers: {} }, { end: () => {}, destroy: () => {} }, Buffer.alloc(0))
    const closing = watch.close()
    const closingAgain = watch.close()
    assert.equal(stopped, 1, '启动等待期间关闭应立即停止帧源')
    resolveStart()
    handlers.onFrame({ data: Buffer.from([1, 2, 3]) })
    await closing
    await closingAgain
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stopped, 1, '迟到启动与重复 close 不再重复停止')
    assert.equal(watch.stats().alive, false)
    assert.equal(first.binary.length, 0)
  } finally {
    WsConnection.accept = original
  }
})

test('BrowserWatchStream.close 关闭客户端并停止帧源', async () => {
  const original = WsConnection.accept
  const first = peer()
  WsConnection.accept = () => first
  try {
    const { source, state } = fakeSource()
    const watch = new BrowserWatchStream({
      desktop: 'main',
      port: 9222,
      logger: { warn: () => {} },
      createSource: () => source,
    })
    watch.attach({ url: '/', headers: {} }, { end: () => {}, destroy: () => {} }, Buffer.alloc(0))
    await new Promise((resolve) => setImmediate(resolve))
    await watch.close()
    await watch.close()
    assert.equal(first.closed.code, 1001)
    assert.equal(state.stopped, 1)
  } finally {
    WsConnection.accept = original
  }
})
