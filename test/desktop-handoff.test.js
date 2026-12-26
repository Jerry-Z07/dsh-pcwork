// 桌面接管：帧源把预览流的访问单元翻成帧信封，输入汇把接管页的指针与键落到 helper，
// 归属门在交接期间挡住 Agent 的动作。这里不启子会话、不碰真流：订阅端与 helper 都是桩。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopFrameSource, DesktopInputSink, vkOf } from '../lib/desktop-handoff.js'
import { RemoteSession } from '../lib/remote.js'
import { SessionManager } from '../lib/session.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'

process.env.PCWORK_NO_STAGE = '1'

/** 预览流的订阅端桩：一个 config 文本加若干条 [1B flags][8B 采集时刻][访问单元] */
function fakeStream({ codec = 'h264' } = {}) {
  const stream = {
    codec,
    listeners: [],
    subscribe(listener) {
      stream.listeners.push(listener)
      return () => {
        stream.listeners = stream.listeners.filter((item) => item !== listener)
      }
    },
    emit(text) {
      for (const listener of stream.listeners) listener.sendText(text)
    },
    emitFrame(flags, accessUnit, capturedAt = 1765000000000) {
      const header = Buffer.alloc(9)
      header[0] = flags
      header.writeBigUInt64BE(BigInt(capturedAt), 1)
      const message = Buffer.concat([header, accessUnit])
      for (const listener of stream.listeners) listener.sendBinary(message)
    },
    close(code, reason) {
      for (const listener of stream.listeners) listener.close(code, reason)
    },
    keyframeRequests: 0,
    requestKeyframe() {
      stream.keyframeRequests += 1
    },
  }
  return stream
}

const KEY_AU = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84])
const DELTA_AU = Buffer.from([0, 0, 0, 1, 0x41, 0x9a])

function collectFrames(source, size = { width: 1280, height: 800 }) {
  const frames = []
  const metas = []
  let ended = null
  source.start({
    onFrame: (frame) => frames.push(frame),
    onMeta: (meta) => metas.push(meta),
    onEnd: (reason) => { ended = reason },
  })
  return { frames, metas, ended: () => ended }
}

function makeSource(stream = fakeStream()) {
  let size = { width: 1280, height: 800 }
  const source = new DesktopFrameSource({ stream, getSize: () => size, logger: { debug() {} } })
  return { stream, source, resize: (width, height) => { size = { width, height } } }
}

test('帧源：订阅先给原生尺寸的 meta，再按 flags 最低位区分关键帧与增量帧', () => {
  const { stream, source } = makeSource()
  const seen = collectFrames(source)
  assert.deepEqual(seen.metas, [{ width: 1280, height: 800, pageScaleFactor: 1 }])
  stream.emitFrame(0x01, KEY_AU)
  stream.emitFrame(0x00, DELTA_AU)
  assert.deepEqual(seen.frames.map((frame) => frame.kind), ['key', 'delta'])
  assert.deepEqual(Buffer.from(seen.frames[0].data), KEY_AU)
  assert.deepEqual(Buffer.from(seen.frames[1].data), DELTA_AU)
  source.stop()
  assert.equal(stream.listeners.length, 0)
})

test('帧源：尺寸来自 getSize 而不是流的 config，缩放只改接管页排版', () => {
  const { stream, source, resize } = makeSource()
  const seen = collectFrames(source)
  const texts = []
  stream.emit(JSON.stringify({ type: 'config', codec: 'avc1.640028', fps: 30, width: 640, height: 400 }))
  resize(1024, 640)
  stream.emitFrame(0x01, KEY_AU)
  assert.equal(source.codec, 'avc1.640028')
  assert.deepEqual(seen.metas, [
    { width: 1280, height: 800, pageScaleFactor: 1 },
    { width: 1024, height: 640, pageScaleFactor: 1 },
  ])
  texts.push(...seen.frames.filter((frame) => frame.kind === 'config'))
  assert.equal(texts.length, 1)
  assert.match(Buffer.from(texts[0].data).toString('utf8'), /avc1\.640028/)
})

test('帧源：流断了按传输失败收尾，重发同样的尺寸不重复发 meta，刷新顺带要一帧关键帧', () => {
  const { stream, source } = makeSource()
  const seen = collectFrames(source)
  stream.emitFrame(0x01, KEY_AU)
  source.refresh()
  assert.equal(seen.metas.length, 1)
  assert.equal(stream.keyframeRequests, 1)
  stream.close(1001, '预览流已停止')
  assert.equal(seen.ended(), 'transport')
})

/** 输入汇桩：记下每条 helper 命令，move 用可控的闸门模拟「还在飞」 */
function fakeInput() {
  const calls = []
  let release = null
  const input = {
    calls,
    gate: null,
    async run(command, params) {
      calls.push([command, params])
      if (command === 'move' && input.gate !== null) await input.gate
      return { ok: true }
    },
  }
  return input
}

function makeSink(input = fakeInput()) {
  const sink = new DesktopInputSink({ session: { input: input.run }, logger: { debug() {} } })
  return { input, sink }
}

test('输入汇：指针按下与抬起不合并，顺序照到达走', async () => {
  const { input, sink } = makeSink()
  sink.pointer({ action: 'move', x: 10, y: 20 })
  sink.pointer({ action: 'down', x: 10, y: 20, button: 'left' })
  sink.pointer({ action: 'up', x: 40, y: 60, button: 'left' })
  await sink.flush()
  assert.deepEqual(input.calls.map(([command]) => command), ['move', 'mousedown', 'mouseup'])
  assert.deepEqual(input.calls[2][1], { button: 'left', x: 40, y: 60 })
})

test('输入汇：move 在飞时只留最后一个坐标', async () => {
  const { input, sink } = makeSink()
  let open
  input.gate = new Promise((resolve) => { open = resolve })
  sink.pointer({ action: 'move', x: 1, y: 1 })
  sink.pointer({ action: 'move', x: 2, y: 2 })
  sink.pointer({ action: 'move', x: 3, y: 3 })
  open()
  input.gate = null
  await sink.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await sink.flush()
  const moves = input.calls.filter(([command]) => command === 'move')
  assert.deepEqual(moves.map(([, params]) => [params.x, params.y]), [[1, 1], [3, 3]])
})

test('输入汇：滚轮的纵向像素翻成 120 一格，横向优先', async () => {
  const { input, sink } = makeSink()
  sink.wheel({ x: 100, y: 200, deltaY: 240, deltaX: 0 })
  sink.wheel({ x: 100, y: 200, deltaY: 0, deltaX: -120 })
  await sink.flush()
  assert.deepEqual(input.calls[0], ['wheel', { x: 100, y: 200, delta: 240, horizontal: false }])
  assert.deepEqual(input.calls[1], ['wheel', { x: 100, y: 200, delta: -120, horizontal: true }])
})

test('输入汇：组合键按修饰键顺序按下、逆序抬起', async () => {
  const { input, sink } = makeSink()
  sink.key({ action: 'down', key: 'Control', code: 'ControlLeft', modifiers: 2 })
  sink.key({ action: 'down', key: 'a', code: 'KeyA', modifiers: 2 })
  sink.key({ action: 'up', key: 'a', code: 'KeyA', modifiers: 2 })
  await sink.flush()
  assert.deepEqual(input.calls.map(([command, params]) => [command, params.vk]), [
    ['keydown', 17],
    ['keydown', 65],
    ['keyup', 65],
    ['keyup', 17],
  ])
})

test('输入汇：带修饰键的点击先按住修饰键，抬起之后才松开', async () => {
  const { input, sink } = makeSink()
  sink.pointer({ action: 'down', x: 10, y: 20, button: 'left', modifiers: 8 })
  sink.pointer({ action: 'up', x: 10, y: 20, button: 'left', modifiers: 8 })
  await sink.flush()
  assert.deepEqual(input.calls.map(([command, params]) => [command, params.vk ?? params.button]),
    [['keydown', 16], ['mousedown', 'left'], ['mouseup', 'left'], ['keyup', 16]])
})

test('输入汇：release 丢弃尚未发出的合并移动，收尾后不再移动鼠标', async () => {
  const { input, sink } = makeSink()
  let open
  input.gate = new Promise((resolve) => { open = resolve })
  sink.pointer({ action: 'move', x: 1, y: 1 })
  sink.pointer({ action: 'move', x: 2, y: 2 })
  const released = sink.release()
  open()
  input.gate = null
  await released
  await sink.flush()
  await new Promise((resolve) => setTimeout(resolve, 5))
  await sink.flush()
  assert.deepEqual(input.calls.map(([command, params]) => [command, params.x, params.y]), [['move', 1, 1]])
})

test('输入汇：release 清空按下表，重复调用不再发命令', async () => {
  const { input, sink } = makeSink()
  sink.pointer({ action: 'down', x: 5, y: 6, button: 'middle' })
  sink.key({ action: 'down', key: 'Shift', code: 'ShiftLeft', modifiers: 8 })
  sink.key({ action: 'down', key: '7', code: 'Digit7', modifiers: 8 })
  await sink.flush()
  const before = input.calls.length
  sink.release()
  await sink.flush()
  assert.deepEqual(input.calls.slice(before).map(([command, params]) => [command, params.button ?? params.vk]), [
    ['mouseup', 'middle'],
    ['keyup', 55],
    ['keyup', 16],
  ])
  sink.release()
  await sink.flush()
  assert.equal(input.calls.length, before + 3)
})

test('vkOf：键盘表、标点、字母数字与查不到的键', () => {
  assert.equal(vkOf('Enter', 'Enter'), 13)
  assert.equal(vkOf('Escape', 'Escape'), 27)
  assert.equal(vkOf('?', 'Slash'), 191)
  assert.equal(vkOf('a', 'KeyA'), 65)
  assert.equal(vkOf('7', 'Digit7'), 55)
  assert.equal(vkOf('Unknown', 'Nope'), undefined)
})

test('输入汇：观看到的文本走 Unicode 输入，不碰键盘布局', async () => {
  const { input, sink } = makeSink()
  sink.text('中文 ok')
  await sink.flush()
  assert.deepEqual(input.calls, [['type', { text: '中文 ok' }]])
})

function fakeViewerSink() {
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

function fakeRemoteViewer(session) {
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
      viewer.onmessage?.(JSON.stringify(value), false)
    },
    messages() {
      return viewer.sent.filter((item) => typeof item === 'string').map((item) => JSON.parse(item))
    },
  }
  return viewer
}

test('RemoteSession：release 是控制消息，不耗令牌桶，直接落到 sink', async (t) => {
  const sink = fakeViewerSink()
  const session = new RemoteSession({
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop' },
    // 先给一份 meta：没有它，指针坐标无从映射，输入会被当成无效而丢弃
    source: {
      codec: 'h264',
      start({ onMeta }) { onMeta({ width: 1280, height: 800, pageScaleFactor: 1 }) },
      stop() {},
    },
    sink,
    probe: undefined,
    inputRate: 1,
    randomBytes: () => Buffer.alloc(32, 3),
  })
  t.after(() => session.dispose())
  const viewer = fakeRemoteViewer(session)
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  // 令牌桶只剩 1 条：release 不排进队列，连发两次都不该被判超频
  viewer.deliver({ type: 'release' })
  viewer.deliver({ type: 'release' })
  assert.equal(sink.released, 2)
  viewer.deliver({ type: 'pointer', action: 'move', u: 0.1, v: 0.1 })
  viewer.deliver({ type: 'pointer', action: 'move', u: 0.2, v: 0.2 })
  assert.equal(sink.calls.filter(([name]) => name === 'pointer').length, 1)
})

test('RemoteSession：观看者断开时先抬起按住的键，再停帧源', async (t) => {
  const sink = fakeViewerSink()
  const order = []
  const source = {
    codec: 'h264',
    start() {},
    stop() { order.push(['stop', sink.released]) },
  }
  const session = new RemoteSession({
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop' },
    source,
    sink,
    reconnectGraceMs: 5,
    randomBytes: () => Buffer.alloc(32, 4),
  })
  t.after(() => session.dispose())
  const viewer = fakeRemoteViewer(session)
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })
  viewer.deliver({ type: 'pointer', action: 'down', u: 0.5, v: 0.5 })
  viewer.close(1000, 'bye')
  await session.settled
  // 先抬起按住的键，再停帧源；断开与 end 都会释放一次，输入汇的 release 本就幂等
  assert.ok(sink.released >= 1)
  assert.equal(order[0][0], 'stop')
  assert.ok(order[0][1] >= 1)
})

/** 最小宿主桩：会话层只用到 logger、get 与 sessions 列表 */
function stubCtx(extra = {}) {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: (name) => extra[name],
    sessions: undefined,
    ...extra,
  }
}

async function makeSessions(t, overrides = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-desktop-handoff-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'handoff-test',
    ...overrides,
  }))
  const ctx = stubCtx({ webServer: { getOrigin: () => 'http://127.0.0.1:1145' } })
  const sessions = new SessionManager(ctx, options)
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })
  return sessions
}

/** 假的接管会话：只带 resume 用得到的成员，不连 socket */
function fakeDesktopViewer(t, { settled = Promise.resolve({ reason: 'done' }) } = {}) {
  return {
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop' },
    control: { holder: 'user', epoch: 1, lastInputAt: 0 },
    ticket: 'ticket-desktop',
    state: 'active',
    settled,
    expiresAt: Date.now() + 600_000,
    viewerUrl: (origin, route) => `${origin}${route}/viewer/?ticket=ticket-desktop`,
    authenticate: () => true,
    end: async () => {},
  }
}

function fakeCaptureViewer() {
  return {
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop', mode: 'capture' },
    control: { holder: 'user', epoch: 1, lastInputAt: 0 },
    ticket: 'ticket-capture',
    state: 'active',
    inputOnly: true,
    settled: Promise.resolve({ reason: 'done' }),
    expiresAt: Date.now() + 600_000,
    viewerUrl: (origin, route) => `${origin}${route}/viewer/?ticket=ticket-capture`,
    authenticate: () => true,
    beginControl() { return this.control },
    releaseControl() { return { holder: 'agent', epoch: 2, lastInputAt: 0 } },
    end: async () => {},
  }
}

test('面板捕获：controlState 给出票据，用户持有期间 exec 不执行', async (t) => {
  const sessions = await makeSessions(t)
  assert.equal(sessions.controlState().active, false)
  sessions.registerViewer(fakeCaptureViewer())
  const state = sessions.controlState()
  assert.equal(state.active, true)
  assert.equal(state.viewer.ticket, 'ticket-capture')
  assert.equal(state.control.holder, 'user')
  const result = await sessions.exec({ command: 'echo hi' })
  assert.equal(result.kind, 'terminal')
  assert.equal(result.exitCode, 1)
  assert.match(result.note, /用户操作/)
})

test('面板捕获不参与整块接管的 resume / cancel，整块接管也避让', async (t) => {
  const sessions = await makeSessions(t)
  sessions.registerViewer(fakeCaptureViewer())
  const resumed = await sessions.resumeHandoff({ desktop: 'virtual' })
  assert.equal(resumed.reason, 'handoff_not_ready')
  const cancelled = await sessions.cancelHandoffDesktop({ desktop: 'virtual' })
  assert.equal(cancelled.state, 'idle')
  assert.equal(sessions.controlState().active, true)
  const handoff = await sessions.handoffDesktop({ desktop: 'virtual' })
  assert.equal(handoff.ok, false)
  assert.equal(handoff.reason, 'handoff_busy')
  assert.match(handoff.detail, /面板/)
})

test('主桌面不走桌面接管：回 handoff_unsupported 并指向 pcwork_wait', async (t) => {
  const sessions = await makeSessions(t)
  const result = await sessions.handoffDesktop({ desktop: 'main' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'handoff_unsupported')
  assert.match(result.detail, /pcwork_wait/)
})

test('交接期间 Agent 的动作回 awaiting_user，snapshot 照常走，resume 后恢复', async (t) => {
  const sessions = await makeSessions(t)
  const viewer = fakeDesktopViewer(t)
  sessions.registerViewer(viewer)
  const click = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.equal(click.ok, false)
  assert.equal(click.reason, 'awaiting_user')
  const shot = await sessions.act({ desktop: 'virtual', command: 'snapshot' })
  assert.notEqual(shot.reason, 'awaiting_user')
  const resumed = await sessions.resumeHandoff({ desktop: 'virtual' })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.state, 'done')
  assert.match(resumed.observation, /^0-/)
  const after = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.notEqual(after.reason, 'awaiting_user')
})

test('resume 太早回 pending：接管页还没连上', async (t) => {
  const sessions = await makeSessions(t)
  const viewer = { ...fakeDesktopViewer(t), state: 'waiting', settled: new Promise(() => {}) }
  sessions.registerViewer(viewer)
  const result = await sessions.resumeHandoff({ desktop: 'virtual' })
  assert.equal(result.ok, true)
  assert.equal(result.pending, true)
  assert.equal(result.state, 'awaiting_user')
})

test('接管页以传输失败收尾：resume 回 handoff_transport 并摘掉票据', async (t) => {
  const sessions = await makeSessions(t)
  const viewer = fakeDesktopViewer(t, { settled: Promise.resolve({ reason: 'transport' }) })
  sessions.registerViewer(viewer)
  const result = await sessions.resumeHandoff({ desktop: 'virtual' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'handoff_transport')
  assert.equal(sessions.viewerSession(viewer.ticket), undefined)
})

test('桌面接管与浏览器接管按 kind 分表：各自 resume 只认自己那个', async (t) => {
  const sessions = await makeSessions(t)
  const desktopViewer = fakeDesktopViewer(t)
  const browserViewer = {
    ...fakeDesktopViewer(t),
    ticket: 'ticket-browser',
    target: { desktop: 'virtual', kind: 'browser', port: 9333, urlContains: null },
  }
  sessions.registerViewer(browserViewer)
  sessions.registerViewer(desktopViewer)
  const result = await sessions.resumeHandoff({ desktop: 'virtual' })
  assert.equal(result.reason, 'ok')
  // 浏览器那个还在：它没被这次 resume 收走
  assert.equal(sessions.viewerSession(browserViewer.ticket)?.ticket, 'ticket-browser')
})

test('取消接管：票据当场作废，再 resume 不动其他会话', async (t) => {
  const sessions = await makeSessions(t)
  const viewer = fakeDesktopViewer(t, { settled: new Promise(() => {}) })
  sessions.registerViewer(viewer)
  const cancelled = await sessions.cancelHandoffDesktop({ desktop: 'virtual' })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'done')
  assert.equal(sessions.viewerSession(viewer.ticket), undefined)
  const empty = await sessions.cancelHandoffDesktop({ desktop: 'virtual' })
  assert.equal(empty.state, 'idle')
})