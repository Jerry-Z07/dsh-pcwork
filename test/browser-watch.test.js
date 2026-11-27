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
    const watch = new BrowserWatchStream({
      desktop: 'virtual',
      port: 9222,
      logger: { warn: () => {} },
      createSource: (options) => {
        state.ctor = options
        return source
      },
    })
    const request = { url: '/pcwork/preview/browser.ws?desktop=virtual', headers: {} }
    const socket = { end: () => {}, destroy: () => {} }

    watch.attach(request, socket, Buffer.alloc(0))
    watch.attach(request, socket, Buffer.alloc(0))
    await new Promise((resolve) => setImmediate(resolve))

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
    assert.equal(first.closed.code, 1001)
    assert.equal(state.stopped, 1)
  } finally {
    WsConnection.accept = original
  }
})
