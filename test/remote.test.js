// 会话层不碰真实 socket 与浏览器：帧源、输入汇、探测函数、时钟、随机数全部注入。
// 这里验证的是票据、状态机、帧背压与输入解析。真机路径留给 e2e。
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_BUFFERED_BYTES, RemoteSession } from '../lib/remote.js'

function fakeSource() {
  const source = {
    codec: 'jpeg',
    starts: 0,
    stops: 0,
    refreshes: 0,
    options: null,
    start(options) {
      source.starts += 1
      source.options = options
    },
    stop() {
      source.stops += 1
    },
    refresh() {
      source.refreshes += 1
    },
    meta(width, height) {
      source.options.onMeta({ width, height, pageScaleFactor: 1 })
    },
    frame(kind, text) {
      source.options.onFrame({ kind, data: Buffer.from(text) })
    },
    end(reason) {
      source.options.onEnd(reason)
    },
  }
  return source
}

function fakeSink() {
  const calls = []
  return {
    calls,
    released: 0,
    pointer(value) { calls.push(['pointer', value]) },
    wheel(value) { calls.push(['wheel', value]) },
    key(value) { calls.push(['key', value]) },
    text(value) { calls.push(['text', value]) },
    release() { this.released += 1 },
  }
}

function fakeViewer() {
  const viewer = {
    sent: [],
    closed: null,
    bufferedBytes: 0,
    sendText(text) { viewer.sent.push(text) },
    sendBinary(buffer) { viewer.sent.push(Buffer.from(buffer)) },
    close(code, reason) {
      if (viewer.closed !== null) return
      viewer.closed = { code, reason }
      viewer.onclose?.()
    },
    deliver(value) {
      viewer.onmessage?.(typeof value === 'string' ? value : JSON.stringify(value), false)
    },
    raw(payload, isBinary) {
      viewer.onmessage?.(payload, isBinary)
    },
    drop() {
      viewer.onclose?.()
    },
    messages() {
      return viewer.sent.filter((item) => typeof item === 'string').map((item) => JSON.parse(item))
    },
    frames() {
      return viewer.sent.filter((item) => Buffer.isBuffer(item))
    },
  }
  return viewer
}

function makeSession(overrides = {}) {
  const source = overrides.inputOnly === true ? undefined : (overrides.source ?? fakeSource())
  const sink = overrides.sink ?? fakeSink()
  const session = new RemoteSession({
    desktop: overrides.desktop ?? 'virtual',
    target: overrides.target ?? 'page-1',
    source,
    sink,
    inputOnly: overrides.inputOnly === true,
    initialMeta: overrides.initialMeta,
    probe: overrides.probe ?? (async () => ({ url: 'https://example.test', passwordInputs: 0 })),
    cursorShape: overrides.cursorShape,
    ticketTtlMs: overrides.ticketTtlMs ?? 60_000,
    reconnectGraceMs: overrides.reconnectGraceMs ?? 10_000,
    maxBufferedBytes: overrides.maxBufferedBytes ?? MAX_BUFFERED_BYTES,
    maxMessageBytes: overrides.maxMessageBytes ?? 256 * 1024,
    inputRate: overrides.inputRate ?? 200,
    now: overrides.now ?? Date.now,
    randomBytes: overrides.randomBytes ?? (() => Buffer.alloc(32, 7)),
  })
  return { session, source, sink }
}

test('viewerUrl 带票；错票、别的桌面、过期票都不放行', (t) => {
  let clock = 1_000
  const { session } = makeSession({ now: () => clock, ticketTtlMs: 1_000 })
  t.after(() => session.dispose())
  const url = session.viewerUrl('http://127.0.0.1:8080/', '/pcwork/preview/')
  assert.equal(url, `http://127.0.0.1:8080/pcwork/preview/viewer/?ticket=${session.ticket}`)
  assert.equal(session.authenticate(session.ticket), true)
  assert.equal(session.authenticate(session.ticket, 'virtual'), true)
  assert.equal(session.authenticate(session.ticket, 'main'), false)
  assert.equal(session.authenticate('0'.repeat(64)), false)
  assert.equal(session.authenticate(null), false)
  clock = 2_001
  assert.equal(session.authenticate(session.ticket), false)
})

test('票据 TTL 到点，会话以 timeout 收尾且票失效', async (t) => {
  const { session } = makeSession({ ticketTtlMs: 20 })
  t.after(() => session.dispose())
  const result = await session.settled
  assert.equal(result.reason, 'timeout')
  assert.equal(session.state, 'ended')
  assert.equal(session.authenticate(session.ticket), false)
})

test('ticketTtlMs 为 0：不设票据过期，时间大幅前进后票仍有效且不自动结束', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let clock = 1_000
    const { session } = makeSession({ now: () => clock, ticketTtlMs: 0 })
    t.after(() => session.dispose())
    assert.equal(session.expiresAt, null)
    clock += 24 * 60 * 60 * 1000
    t.mock.timers.tick(24 * 60 * 60 * 1000)
    assert.equal(session.state === 'ended', false, '手动接管不该被 TTL 定时器结束')
    assert.equal(session.authenticate(session.ticket, 'virtual'), true, '一天后票据仍然可认证')
  } finally {
    t.mock.timers.reset()
  }
})

test('同一张票重开接管页时新连接接替旧连接，旧连接以 4001 收尾', (t) => {
  const { session, source } = makeSession({ reconnectGraceMs: 30 })
  t.after(() => session.dispose())
  const first = fakeViewer()
  session.attachViewer(first)
  first.deliver({ type: 'ready' })
  assert.equal(session.state, 'active')
  assert.equal(source.starts, 1)

  const second = fakeViewer()
  session.attachViewer(second)
  assert.deepEqual(first.closed, { code: 4001, reason: '查看页已在新的连接中打开' })
  assert.equal(session.viewerConnected, true)
  // 旧连接的 onclose 不能把新连接的帧源停掉
  assert.equal(source.starts, 1)
  assert.equal(source.stops, 0)
  second.deliver({ type: 'ready' })
  assert.equal(session.state, 'active')
})

test('观看者断开后 10 秒内重连不判取消', async (t) => {
  const { session, source } = makeSession({ reconnectGraceMs: 30 })
  t.after(() => session.dispose())
  const first = fakeViewer()
  session.attachViewer(first)
  first.deliver({ type: 'ready' })
  assert.equal(session.state, 'active')

  first.drop()
  assert.equal(session.viewerConnected, false)
  assert.equal(session.state, 'waiting')
  const second = fakeViewer()
  session.attachViewer(second)
  assert.equal(source.starts, 2)
  assert.equal(source.stops, 1)
  second.deliver({ type: 'ready' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(session.state, 'active')

  second.drop()
  const result = await session.settled
  assert.equal(result.reason, 'cancelled')
})

test('ready 之前的帧先缓住，ready 后按序推送；先发 meta', (t) => {
  const { session, source } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  source.meta(100, 50)
  source.frame('jpeg', 'one')
  source.frame('jpeg', 'two')
  assert.equal(viewer.frames().length, 0)

  viewer.deliver({ type: 'ready' })
  const frames = viewer.frames()
  assert.equal(frames.length, 2)
  assert.equal(frames[0][0], 0)
  assert.equal(frames[0].subarray(1).toString(), 'one')
  assert.equal(frames[1].subarray(1).toString(), 'two')
  const messages = viewer.messages()
  assert.equal(messages[0].type, 'hello')
  assert.ok(messages.some((message) => message.type === 'meta' && message.width === 100 && message.height === 50))
  assert.ok(messages.some((message) => message.type === 'status' && message.state === 'active'))
})

test('观看端积压超过 2 MB 时丢 JPEG，关键帧仍然发', (t) => {
  const { session, source } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  source.meta(10, 10)
  viewer.bufferedBytes = MAX_BUFFERED_BYTES + 1
  source.frame('jpeg', 'stale')
  assert.equal(session.droppedFrames, 1)
  assert.equal(viewer.frames().length, 0)
  source.frame('key', 'fresh')
  assert.equal(viewer.frames().length, 1)
  assert.equal(viewer.frames()[0][0], 2)
})

test('用户点完成后探一次页面，settled 只解析一次，之后输入被丢弃', async (t) => {
  let probes = 0
  const { session, sink } = makeSession({
    probe: async () => {
      probes += 1
      return { url: 'https://example.test', passwordInputs: 0 }
    },
  })
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'done' })
  const result = await session.settled
  assert.equal(result.reason, 'done')
  assert.equal(probes, 1)
  assert.deepEqual(result.probe, { url: 'https://example.test', passwordInputs: 0 })
  assert.equal(session.state, 'ended')
  assert.ok(viewer.messages().some((message) => message.type === 'status' && message.state === 'ended'))
  viewer.deliver({ type: 'pointer', action: 'down', u: 0.5, v: 0.5 })
  assert.equal(sink.calls.length, 0)
  await session.end('done')
  assert.equal(probes, 1)
})

test('归一化坐标钳到边界，pointer / wheel / key / text 都落到 sink', (t) => {
  const { session, source, sink } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  source.meta(100, 50)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'pointer', action: 'down', u: 1.2, v: -0.1, button: 'left' })
  assert.deepEqual(sink.calls[0], ['pointer', {
    action: 'down', x: 100, y: 0, button: 'left', buttons: 1, clickCount: 1, modifiers: 0,
  }])
  viewer.deliver({ type: 'pointer', action: 'move', u: 0.5, v: 0.5, buttons: 1 })
  assert.deepEqual(sink.calls[1], ['pointer', {
    action: 'move', x: 50, y: 25, button: 'none', buttons: 1, clickCount: 0, modifiers: 0,
  }])
  viewer.deliver({ type: 'wheel', u: 0.25, v: 0.5, deltaX: 0, deltaY: 120, modifiers: 8 })
  assert.deepEqual(sink.calls[2], ['wheel', { x: 25, y: 25, deltaX: 0, deltaY: 120, modifiers: 8 }])
  viewer.deliver({ type: 'key', action: 'down', key: 'Tab', code: 'Tab', modifiers: 2 })
  assert.deepEqual(sink.calls[3], ['key', { action: 'down', key: 'Tab', code: 'Tab', modifiers: 2 }])
  viewer.deliver({ type: 'text', text: '密码\r\n' })
  assert.deepEqual(sink.calls[4], ['text', '密码\r\n'])
  assert.deepEqual(session.inputCount, { pointer: 2, wheel: 1, key: 1, text: 1, dropped: 0 })
})

test('DOM 数字 button 映射为 left / middle / right', (t) => {
  const { session, source, sink } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  source.meta(100, 50)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'pointer', action: 'down', u: 0.5, v: 0.5, button: 2, buttons: 2 })
  viewer.deliver({ type: 'pointer', action: 'up', u: 0.5, v: 0.5, button: 2, buttons: 0 })
  viewer.deliver({ type: 'pointer', action: 'down', u: 0.5, v: 0.5, button: 1, buttons: 4 })
  assert.equal(sink.calls[0][1].button, 'right')
  assert.equal(sink.calls[1][1].button, 'right')
  assert.equal(sink.calls[2][1].button, 'middle')
})

test('meta 之前输入一律丢弃，不猜尺寸', (t) => {
  const { session, sink } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'text', text: 'a' })
  assert.equal(sink.calls.length, 0)
  assert.equal(session.inputCount.dropped, 1)
})

test('非 JSON / 未知类型 / 二进制 / 超大消息分别按 1008、1008、1008、1009 关闭', (t) => {
  const { session } = makeSession()
  t.after(() => session.dispose())
  const first = fakeViewer()
  session.attachViewer(first)
  first.raw('{', false)
  assert.equal(first.closed.code, 1008)

  const second = fakeViewer()
  session.attachViewer(second)
  second.deliver({ type: 'wat' })
  assert.equal(second.closed.code, 1008)

  const third = fakeViewer()
  session.attachViewer(third)
  third.raw(Buffer.from('x'), true)
  assert.equal(third.closed.code, 1008)

  const fourth = fakeViewer()
  session.attachViewer(fourth)
  fourth.raw(JSON.stringify({ type: 'text', text: 'x'.repeat(300 * 1024) }), false)
  assert.equal(fourth.closed.code, 1009)
})

test('WebSocket 文本帧直接按原始字节限长并解码中文', (t) => {
  const frame = Buffer.from(JSON.stringify({ type: 'text', text: '中文😀' }), 'utf8')
  assert.ok(frame.length > frame.toString('utf8').length)

  const accepted = makeSession({ maxMessageBytes: frame.length })
  t.after(() => accepted.session.dispose())
  const viewer = fakeViewer()
  accepted.session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  accepted.source.meta(100, 100)
  viewer.raw(frame, false)
  assert.deepEqual(accepted.sink.calls.at(-1), ['text', '中文😀'])

  const rejected = makeSession({ maxMessageBytes: frame.length - 1 })
  t.after(() => rejected.session.dispose())
  const oversized = fakeViewer()
  rejected.session.attachViewer(oversized)
  oversized.raw(frame, false)
  assert.equal(oversized.closed.code, 1009)
})

test('输入令牌桶：超出速率丢弃，时间推进后恢复', (t) => {
  let clock = 0
  const { session, source, sink } = makeSession({ now: () => clock, inputRate: 2 })
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  source.meta(10, 10)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'text', text: 'a' })
  viewer.deliver({ type: 'text', text: 'b' })
  viewer.deliver({ type: 'text', text: 'c' })
  assert.equal(sink.calls.length, 2)
  assert.equal(session.inputCount.dropped, 1)
  clock = 1_000
  viewer.deliver({ type: 'text', text: 'd' })
  assert.equal(sink.calls.length, 3)
})

test('帧源报 transport 时按传输失败收尾', async (t) => {
  const { session, source } = makeSession()
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  source.end('transport')
  const result = await session.settled
  assert.equal(result.reason, 'transport')
  assert.deepEqual(viewer.closed, { code: 1000, reason: 'transport' })
})

test('结束后的会话拒绝新观看者', async (t) => {
  const { session } = makeSession()
  t.after(() => session.dispose())
  await session.end('cancelled')
  assert.throws(() => session.attachViewer(fakeViewer()), (error) => error.status === 410)
})

test('inputOnly：不建帧源，hello 声明输入通道，用户输入与释放切换控制权', async (t) => {
  const { session, sink } = makeSession({
    inputOnly: true,
    initialMeta: { width: 1280, height: 800 },
  })
  t.after(() => session.dispose())
  assert.equal(session.inputOnly, true)
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  const hello = viewer.messages()[0]
  assert.equal(hello.type, 'hello')
  assert.equal(hello.codec, 'none')
  assert.equal(hello.capabilities.inputOnly, true)
  assert.equal(hello.control.holder, 'user')
  viewer.deliver({ type: 'ready' })
  viewer.deliver({
    type: 'pointer', action: 'down', u: 0.25, v: 0.5, button: 'left', buttons: 1,
  })
  assert.deepEqual(sink.calls[0], ['pointer', {
    action: 'down', x: 320, y: 400, button: 'left', buttons: 1, clickCount: 1, modifiers: 0,
  }])

  const released = session.releaseControl()
  assert.equal(released.holder, 'agent')
  assert.equal(released.epoch, 2)
  assert.equal(sink.released, 1)
  const recaptured = session.beginControl()
  assert.equal(recaptured.holder, 'user')
  assert.equal(recaptured.epoch, 3)
  assert.equal(viewer.messages().at(-1).type, 'control')
  assert.equal(viewer.messages().at(-1).holder, 'user')
})
test('接管页要光标形状时按 hash 去重推送，形状没变不再发', async (t) => {
  const shapes = [
    { visible: true, hash: 'a1', hotspotX: 1, hotspotY: 2, width: 32, height: 32, image: 'AAAA' },
    { visible: true, hash: 'a1', hotspotX: 1, hotspotY: 2, width: 32, height: 32, image: 'AAAA' },
    { visible: true, hash: 'b2', hotspotX: 0, hotspotY: 0, width: 32, height: 32, image: 'BBBB' },
  ]
  let index = 0
  const { session } = makeSession({
    cursorShape: async () => shapes[Math.min(index, shapes.length - 1)] ?? null,
  })
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  const flush = () => new Promise((resolve) => setImmediate(resolve))

  viewer.deliver({ type: 'cursor' })
  await flush()
  index = 1
  viewer.deliver({ type: 'cursor' })
  await flush()
  index = 2
  viewer.deliver({ type: 'cursor' })
  await flush()

  const shapesSent = viewer.messages().filter((message) => message.type === 'cursor')
  assert.equal(shapesSent.length, 2)
  assert.equal(shapesSent[0].hash, 'a1')
  assert.equal(shapesSent[0].image, 'AAAA')
  assert.equal(shapesSent[0].hotspotY, 2)
  assert.equal(shapesSent[1].hash, 'b2')
  assert.equal(shapesSent[1].image, 'BBBB')
})

test('桌面把光标藏起来时推 null，接管页保持上一个形状', async (t) => {
  const { session } = makeSession({
    cursorShape: async () => null,
  })
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'cursor' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(viewer.messages().filter((message) => message.type === 'cursor').length, 0)
})

test('没有形状来源或查询失败时，接管页收不到光标消息', async (t) => {
  const { session } = makeSession({
    cursorShape: async () => { throw new Error('helper 掉线') },
  })
  t.after(() => session.dispose())
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'cursor' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(viewer.messages().filter((message) => message.type === 'cursor').length, 0)
  assert.equal(viewer.closed, null)
})
