// 桌面接管：帧源把预览流的访问单元翻成帧信封，输入汇把接管页的指针与键落到 helper，
// 归属门在交接期间挡住 Agent 的动作。这里不启子会话、不碰真流：订阅端与 helper 都是桩。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DesktopFrameSource, DesktopInputSink, vkOf } from '../lib/desktop-handoff.js'
import { RemoteSession } from '../lib/remote.js'
import { SessionManager } from '../lib/session.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'
import { createServer } from 'node:http'
import { createApiHandler } from '../lib/api.js'
import { WsConnection } from '../lib/ws.js'
import { registerUiTools } from '../lib/tools-ui.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

/** 预览流的订阅端桩：一个 config 文本加若干条 [1B flags][8B 采集时刻][访问单元] */
function fakeStream({ codec = 'h264' } = {}) {
  const stream = {
    codec,
    alive: true,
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

async function makeSessions(t, overrides = {}, deps = {}, extraCleanup) {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-desktop-handoff-', {
    beforeCleanup: async () => {
      await sessions?.dispose?.().catch(() => {})
      await extraCleanup?.()
    },
  })
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'handoff-test',
    ...overrides,
  }))
  const ctx = stubCtx({ webServer: { getOrigin: () => 'http://127.0.0.1:1145' } })
  sessions = new SessionManager(ctx, options, deps)
  return sessions
}

/** 等一轮微任务，让 handoffDesktop / openViewer 把请求登记进 assistState */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function fakeSidecar() {
  return { closed: false, sessionId: 42, onExit: () => () => {} }
}

function makeRemoteFactory() {
  return (init) => new RemoteSession({
    ...init,
    randomBytes: () => Buffer.alloc(32, 9),
    ticketTtlMs: 60_000,
    reconnectGraceMs: 20,
  })
}

test('请求协助：整块桌面走阻塞式请求，期间动作回 awaiting_user，完成后恢复', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面', message: '完成后点操作完成' })
  await tick()
  const state = sessions.assistState()
  assert.equal(state.requests.length, 1)
  const request = state.requests[0]
  assert.equal(request.target, 'desktop')
  assert.equal(request.title, '请操作桌面')
  assert.equal(request.message, '完成后点操作完成')
  assert.equal(request.actionLabel, '操作完成')
  assert.equal(request.viewer, undefined, 'assistState 元数据不带 viewer 活票据')
  assert.equal(request.hasViewer, true)
  assert.ok(!JSON.stringify(state).includes('ticket='), 'assistState 不得泄漏票据')
  const ownViewer = sessions.assistViewer({ id: request.id })
  assert.equal(ownViewer.ok, true)
  assert.match(ownViewer.viewer.url, /\/viewer\/\?ticket=/)
  const click = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.equal(click.ok, false)
  assert.equal(click.reason, 'awaiting_user')
  await sessions.completeAssist({ id: request.id, action: 'complete' })
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.status, 'completed')
  assert.equal(result.state, 'done')
  assert.match(result.observation, /^0-/)
  assert.equal(sessions.assistState().requests.length, 0)
  const after = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.notEqual(after.reason, 'awaiting_user')
})

test('请求协助：用户跳过时回 skipped，不把障碍当完成', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面' })
  await tick()
  const request = sessions.assistState().requests[0]
  await sessions.completeAssist({ id: request.id, action: 'skip' })
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.status, 'skipped')
  assert.match(result.detail, /跳过/)
})

test('请求协助：同一桌面同时只允许一条，可取消', async (t) => {
  const sessions = await makeSessions(t)
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面' })
  await tick()
  const busy = await sessions.handoffDesktop({ desktop: 'virtual' })
  assert.equal(busy.ok, false)
  assert.equal(busy.reason, 'handoff_busy')
  assert.equal(busy.assist?.viewer, undefined, '工具 busy 回包不能带接管画面地址')
  assert.ok(!JSON.stringify(busy).includes('ticket='), '工具 busy 回包不能带票据')
  const cancelled = await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop' })
  assert.equal(cancelled.ok, true)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'handoff_cancelled')
})

test('请求协助：预览流断开按传输失败收尾并摘掉请求', async (t) => {
  let settleTransport
  const fakeViewer = {
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop', mode: 'assist' },
    control: { holder: 'user', epoch: 1, lastInputAt: 0 },
    ticket: 'ticket-desktop',
    state: 'active',
    expiresAt: Date.now() + 60_000,
    settled: new Promise((resolve) => { settleTransport = resolve }),
    viewerUrl: (origin, route) => `${origin}${route}/viewer/?ticket=ticket-desktop`,
    authenticate: () => true,
    end: async () => {},
  }
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: () => fakeViewer,
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面' })
  await tick()
  assert.equal(sessions.assistState().requests.length, 1)
  settleTransport({ reason: 'transport' })
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'handoff_transport')
  assert.equal(sessions.assistState().requests.length, 0)
  assert.equal(sessions.viewerSession(fakeViewer.ticket), undefined)
})

test('主桌面不走桌面接管：回 handoff_unsupported 并指向 pcwork_wait', async (t) => {
  const sessions = await makeSessions(t)
  const result = await sessions.handoffDesktop({ desktop: 'main' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'handoff_unsupported')
  assert.match(result.detail, /pcwork_wait/)
})

test('窗口模式：开观看端先出请求协助卡片，用户跳过时不强行开窗', async (t) => {
  const sessions = await makeSessions(t, {}, { sidecar: fakeSidecar() })
  const pending = sessions.openViewer({
    agent: { id: 's1', session: { header: { id: 's1', origin: 'root' } } },
    reason: '需要你确认',
    sessionId: 's1',
  })
  await tick()
  const request = sessions.assistState().requests[0]
  assert.equal(request.mode, 'viewer')
  assert.equal(request.title, '打开接管窗口')
  assert.equal(request.message, '需要你确认')
  assert.equal(request.actionLabel, '打开接管窗口')
  await sessions.completeAssist({ id: request.id, action: 'skip', sessionId: 's1' })
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.status, 'skipped')
  assert.equal(result.reason, 'user_skipped')
})

test('请求协助完成/跳过：必须给明确 id 且属于发起对话，不能省略 id 或跨对话代点', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请登录' }, { sessionId: 'session-A' })
  await tick()
  const request = sessions.assistState().requests[0]
  assert.equal(request.sessionId, 'session-A')

  const noId = await sessions.completeAssist({ action: 'skip' })
  assert.equal(noId.ok, false)
  assert.equal(noId.reason, 'assist_not_found')
  assert.equal(sessions.assistState().requests.length, 1, '省略 id 不能把进行中的请求结算掉')

  const other = await sessions.completeAssist({ id: request.id, action: 'skip', sessionId: 'session-B' })
  assert.equal(other.ok, false)
  assert.equal(other.reason, 'assist_forbidden')
  assert.equal(sessions.assistState().requests.length, 1, '别的对话不能替它跳过')

  const own = await sessions.completeAssist({ id: request.id, action: 'skip', sessionId: 'session-A' })
  assert.equal(own.ok, true)
  const result = await pending
  assert.equal(result.status, 'skipped')
  const again = await sessions.completeAssist({ id: request.id, action: 'complete', sessionId: 'session-A' })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'assist_not_found')
})

test('请求协助读侧隔离：assistState 不含活票据，assistViewer 按会话归属放行或拒绝', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请登录' }, { sessionId: 'session-A' })
  await tick()
  const request = sessions.assistState().requests[0]
  assert.equal(request.sessionId, 'session-A')
  assert.equal(request.hasViewer, true)
  assert.equal(request.viewer, undefined)
  assert.ok(!JSON.stringify(sessions.assistState()).includes('ticket='))

  const cross = sessions.assistViewer({ id: request.id, sessionId: 'session-B' })
  assert.equal(cross.ok, false)
  assert.equal(cross.reason, 'assist_forbidden')
  assert.ok(!JSON.stringify(cross).includes('ticket='), '403 回包也不能夹带 viewer 地址')
  assert.equal(sessions.assistViewer({ id: request.id }).reason, 'assist_forbidden')
  assert.equal(sessions.assistViewer({ id: 'assist-does-not-exist', sessionId: 'session-A' }).reason, 'assist_not_found')
  assert.equal(sessions.assistViewer({ id: '', sessionId: 'session-A' }).reason, 'assist_not_found')

  const own = sessions.assistViewer({ id: request.id, sessionId: 'session-A' })
  assert.equal(own.ok, true)
  assert.match(own.viewer.url, /\/viewer\/\?ticket=/)

  const wrongComplete = await sessions.completeAssist({ id: request.id, action: 'complete', sessionId: 'session-B' })
  assert.equal(wrongComplete.reason, 'assist_forbidden')
  await sessions.completeAssist({ id: request.id, action: 'complete', sessionId: 'session-A' })
  assert.equal((await pending).status, 'completed')
  assert.equal(sessions.assistViewer({ id: request.id, sessionId: 'session-A' }).reason, 'assist_not_found', '结算后 viewer 接口不再给已失效的票')
})

test('cancelAssist：按会话归属与目标过滤，批量取消同会话匹配项，不能取消其它对话', async (t) => {
  const sessions = await makeSessions(t, { browserMode: 'extension', previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  sessions.browserExt = { async perform() { return {} } }
  const pendingBrowserA = sessions.handoff({ desktop: 'virtual', title: 'A 的浏览器协助' }, 'session-A', { sessionId: 'session-A' })
  const pendingDesktopA = sessions.handoffDesktop({ desktop: 'virtual', title: 'A 的桌面协助' }, { sessionId: 'session-A' })
  await tick()
  assert.equal(sessions.assistState().requests.length, 2, '同桌面 browser 与 desktop 目标按 spec 允许并存')

  const wrongOwner = await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 'session-B' })
  assert.equal(wrongOwner.state, 'idle')
  assert.equal(sessions.assistState().requests.length, 2, 'B 取消不到 A 的请求')

  const cancelBrowserOnly = await sessions.cancelAssist({ desktop: 'virtual', target: 'browser', sessionId: 'session-A' })
  assert.equal(cancelBrowserOnly.state, 'done')
  assert.equal(cancelBrowserOnly.cancelled, 1)
  assert.equal((await pendingBrowserA).reason, 'handoff_cancelled')
  assert.equal(sessions.assistState().requests.length, 1, '只取消 browser 时 desktop 请求保留')

  const cancelAllForA = await sessions.cancelAssist({ desktop: 'virtual', sessionId: 'session-A' })
  assert.equal(cancelAllForA.cancelled, 1)
  assert.equal((await pendingDesktopA).reason, 'handoff_cancelled')
  assert.equal(sessions.assistState().requests.length, 0)
})

test('pcwork_handoff cancel 从 exec 取 sessionId 传给 cancelAssist，只取消发起对话的请求', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const pendingA = sessions.handoffDesktop({ desktop: 'virtual' }, { sessionId: 'conv-A' })
  await tick()
  const tools = []
  const ctx = { effect: (fn) => { fn() }, tools: { register: (tool) => { tools.push(tool); return () => {} } } }
  registerUiTools({
    ctx,
    config: { exposeHandoffTool: true, exposeUiTool: false },
    platformSupported: true,
    sessions,
    timed: async (_name, _action, fn) => fn(),
    runtime: {
      agentIdentityOf: (exec) => ({ sessionId: exec.sessionId }),
      ownerOf: (exec) => exec.sessionId,
      guardMain: () => ({}),
    },
  })
  const handoffTool = tools.find((tool) => tool.name === 'pcwork_handoff')
  assert.ok(handoffTool)
  const cancelledByB = await handoffTool.execute({ action: 'cancel', desktop: 'virtual' }, { sessionId: 'conv-B' })
  assert.equal(cancelledByB.state, 'idle')
  assert.equal(sessions.assistState().requests.length, 1, 'B 通过工具也取消不了 A 的协助')
  const cancelledByA = await handoffTool.execute({ action: 'cancel', desktop: 'virtual' }, { sessionId: 'conv-A' })
  assert.equal(cancelledByA.state, 'done')
  assert.equal((await pendingA).reason, 'handoff_cancelled')
})

test('并发互斥：同一 tick 两条 handoffDesktop 只建一条 pending，另一条立刻 handoff_busy', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const first = sessions.handoffDesktop({ desktop: 'virtual', title: '第一条' }, { sessionId: 's1' })
  const second = await sessions.handoffDesktop({ desktop: 'virtual', title: '第二条' }, { sessionId: 's2' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'handoff_busy')
  assert.equal(sessions.assistState().requests.length, 1)
  const id = sessions.assistState().requests[0].id
  await sessions.completeAssist({ id, action: 'complete', sessionId: 's1' })
  assert.equal((await first).status, 'completed')
})

test('并发互斥：handoff 在 await 浏览器扩展期间占位，同 tick 第二条 handoff 回 handoff_busy', async (t) => {
  let releasePerform
  const performGate = new Promise((resolve) => { releasePerform = resolve })
  let performCalls = 0
  const sessions = await makeSessions(t, { browserMode: 'extension' })
  sessions.browserExt = {
    async perform() {
      performCalls += 1
      await performGate
      return {}
    },
  }
  const first = sessions.handoff({ desktop: 'virtual', title: '第一条' }, 'sA', { sessionId: 'sA' })
  const second = await sessions.handoff({ desktop: 'virtual', title: '第二条' }, 'sB', { sessionId: 'sB' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'handoff_busy')
  assert.equal(performCalls, 1, '第二条在扩展调用前就已被占位挡住')
  releasePerform()
  await tick()
  const request = sessions.assistState().requests[0]
  assert.equal(request.title, '第一条')
  await sessions.completeAssist({ id: request.id, action: 'complete', sessionId: 'sA' })
  assert.equal((await first).status, 'completed')
  assert.equal(sessions.assistState().requests.length, 0)
})

test('openViewer / openManualAssist 与 handoffDesktop 纳入同一 (desktop,target) 互斥，跨会话手动接管不复用他人请求', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'client' }, {
    stream: fakeStream(),
    sidecar: fakeSidecar(),
    remoteSessionFactory: makeRemoteFactory(),
  })
  const agent = { id: 's1', session: { header: { id: 's1', origin: 'root' } } }
  const viewerOpen = sessions.openViewer({ agent, sessionId: 's1', reason: '请确认' })
  await tick()
  assert.equal(sessions.assistState().requests[0]?.mode, 'viewer')
  const desktopBusy = await sessions.handoffDesktop({ desktop: 'virtual' }, { sessionId: 's2' })
  assert.equal(desktopBusy.reason, 'handoff_busy')
  const manualBusy = await sessions.openManualAssist({ sessionId: 's2' })
  assert.equal(manualBusy.ok, false)
  assert.equal(manualBusy.reason, 'handoff_busy')
  await sessions.completeAssist({ id: sessions.assistState().requests[0].id, action: 'skip', sessionId: 's1' })
  assert.equal((await viewerOpen).status, 'skipped')

  const desktopP = sessions.handoffDesktop({ desktop: 'virtual' }, { sessionId: 's1' })
  await tick()
  const viewerBusy = await sessions.openViewer({ agent: { id: 's2', session: { header: { id: 's2', origin: 'root' } } }, sessionId: 's2' })
  assert.equal(viewerBusy.ok, false)
  assert.equal(viewerBusy.reason, 'handoff_busy')
  assert.equal(sessions.assistState().requests.length, 1)

  const crossManual = await sessions.openManualAssist({ sessionId: 's2' })
  assert.equal(crossManual.ok, false)
  assert.equal(crossManual.reason, 'handoff_busy')
  await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 's1' })
  assert.equal((await desktopP).reason, 'handoff_cancelled')
})

test('占位失败回滚：openManualAssist 因接管画面创建失败后释放占位，重试可再建', async (t) => {
  let shouldFail = true
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    sidecar: fakeSidecar(),
    remoteSessionFactory: (init) => {
      if (shouldFail) throw new Error('模拟创建失败')
      return makeRemoteFactory()(init)
    },
  })
  const failed = await sessions.openManualAssist({ sessionId: 's1' })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'handoff_transport')
  shouldFail = false
  const retry = await sessions.openManualAssist({ sessionId: 's1' })
  assert.equal(retry.ok, true, '前一次失败必须释放占位，不能永久 busy')
  await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 's1' })
})

/** 原生观看端 spawn 测试桩：流与 pid 都是假的，不走真实 pcwork-stream / taskkill */
async function makeNativeReadySessions(t, extraDeps = {}) {
  let nextPid = 880000
  const alivePids = new Set()
  const spawned = []
  const streams = []
  let isAliveImpl = (pid) => alivePids.has(pid)
  const sessions = await makeSessions(t, {
    previewMode: 'client',
    passwordMode: 'none',
    streamName: 'pcwork-stream-missing-for-test.exe',
    streamProbeMs: 10,
  }, {
    sidecar: { ...fakeSidecar(), async close() { this.closed = true } },
    createStream: (params) => {
      const stream = {
        params,
        alive: false,
        closed: false,
        get subscribers() { return 0 },
        async open() { stream.alive = true },
        async close() { stream.closed = true; stream.alive = false },
        requestKeyframe() {},
        attach() {},
        subscribe() { return () => {} },
      }
      streams.push(stream)
      return stream
    },
    launchStream: async () => ({ pid: 870000 }),
    spawnViewer: (_exe, argv) => {
      nextPid += 1
      spawned.push({ pid: nextPid, argv })
      alivePids.add(nextPid)
      return nextPid
    },
    isViewerAlive: (pid) => isAliveImpl(pid),
    run: async (command, args = []) => {
      if (String(command).toLowerCase() === 'taskkill.exe') {
        const at = args.indexOf('/PID')
        if (at >= 0) alivePids.delete(Number(args[at + 1]))
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    ...extraDeps,
  })
  sessions.attachPreviewStream({ url: 'http://pcwork.invalid/watch' }, { end() {}, destroy() {} }, Buffer.alloc(0))
  const deadline = Date.now() + 5000
  while ((streams.length === 0 || !streams[0].alive) && Date.now() < deadline) await tick()
  await tick()
  assert.ok(streams.length >= 1 && streams[0].alive, '测试流必须就位')
  return {
    sessions,
    spawned,
    alivePids,
    setIsAlive(fn) { isAliveImpl = fn },
    resetIsAlive() { isAliveImpl = (pid) => alivePids.has(pid) },
  }
}

test('原生观看端并发去重：并发两次 completeAssist 只 spawn 一次窗口，并发 userInitiated openViewer 也只 spawn 一次', async (t) => {
  const { sessions, spawned } = await makeNativeReadySessions(t)
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面' }, { sessionId: 's1' })
  await tick()
  const id = sessions.assistState().requests[0].id
  const [r1, r2] = await Promise.all([
    sessions.completeAssist({ id, action: 'complete', sessionId: 's1' }),
    sessions.completeAssist({ id, action: 'complete', sessionId: 's1' }),
  ])
  assert.deepEqual(r1, { ok: true, opened: true })
  assert.deepEqual(r2, { ok: true, opened: true })
  assert.equal(spawned.length, 1, '并发点同意只能开出一个原生窗口')
  assert.equal(sessions.assistState().requests.find((item) => item.id === id)?.actionLabel, '操作完成')

  await sessions.completeAssist({ id, action: 'complete', sessionId: 's1' })
  assert.equal((await pending).status, 'completed')

  const before = spawned.length
  const [o1, o2] = await Promise.all([
    sessions.openViewer({ userInitiated: true }),
    sessions.openViewer({ userInitiated: true }),
  ])
  assert.equal(o1.ok, true)
  assert.equal(o2.ok, true)
  assert.equal(spawned.length - before, 1, 'userInitiated 并发 openViewer 也只 spawn 一次')
})

test('原生开窗期间请求被取消：spawn 结束后收掉刚开的孤儿窗口并回 assist_not_found', async (t) => {
  const { sessions, spawned, alivePids, setIsAlive, resetIsAlive } = await makeNativeReadySessions(t)
  const pending = sessions.handoffDesktop({ desktop: 'virtual' }, { sessionId: 's1' })
  await tick()
  const id = sessions.assistState().requests[0].id

  let releaseAlive
  const aliveGate = new Promise((resolve) => { releaseAlive = resolve })
  let aliveEntered = false
  setIsAlive(async () => {
    aliveEntered = true
    await aliveGate
    return true
  })
  const completing = sessions.completeAssist({ id, action: 'complete', sessionId: 's1' })
  const deadline = Date.now() + 2000
  while (!aliveEntered && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(aliveEntered, true, '开窗流程已进入 viewerStatus 检查')
  assert.equal(spawned.length, 1)

  await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 's1' })
  assert.equal((await pending).reason, 'handoff_cancelled')

  resetIsAlive()
  releaseAlive()
  const late = await completing
  assert.equal(late.ok, false)
  assert.equal(late.reason, 'assist_not_found')
  assert.equal(alivePids.size, 0, '请求已取消，刚开出来的原生窗口必须被 taskkill 收掉')
})

test('closeSession 与 dispose：带 viewer 的请求按 handoff_cancelled 结算，不被 viewer.end 抢成 transport 或 skipped', async (t) => {
  const closableStream = () => ({ ...fakeStream(), close: async function () { for (const l of this.listeners) l.close(1000, 'closed') } })
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: closableStream(),
    remoteSessionFactory: makeRemoteFactory(),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  })
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请登录' }, { sessionId: 'sA' })
  await tick()
  assert.equal(sessions.assistState().requests.length, 1)
  const closePromise = sessions.closeSession('lead', {})
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, 'handoff_cancelled')
  await closePromise
  assert.equal(sessions.assistState().requests.length, 0)

  const sessions2 = await makeSessions(t, { previewMode: 'web' }, {
    stream: closableStream(),
    remoteSessionFactory: makeRemoteFactory(),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  })
  const pending2 = sessions2.handoffDesktop({ desktop: 'virtual', title: '请登录' }, { sessionId: 'sB' })
  await tick()
  await sessions2.dispose()
  const result2 = await pending2
  assert.equal(result2.status, 'cancelled', 'dispose 也必须给 cancelled 而不是 transport')
  assert.equal(result2.reason, 'handoff_cancelled')
})

test('/assist.ws 与 HTTP 集成：同源连接收不到活 ticket，viewer 地址与 complete 按会话隔离', async (t) => {
  let server
  let ws
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
  }, async () => {
    try { ws?.close() } catch {}
    await new Promise((resolve) => server?.close(resolve))
  })
  const options = { apiRoute: '/pcwork/api', previewRoute: '/pcwork/preview' }
  const apiHandler = createApiHandler({ sessions, options, logger: undefined })
  server = createServer((request, response) => { void apiHandler(request, response) })
  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname === '/pcwork/preview/assist.ws') {
      sessions.attachAssistEvents(request, socket, head)
      return
    }
    socket.destroy()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/pcwork/preview/assist.ws`)
  const frames = []
  ws.addEventListener('message', (event) => { frames.push(JSON.parse(String(event.data))) })
  const nextFrame = async (predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const hit = frames.find(predicate)
      if (hit !== undefined) return hit
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`等 WS 帧超时，已收 ${frames.length} 帧`)
  }
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  await nextFrame((frame) => frame.type === 'assist' && Array.isArray(frame.requests))

  const pendingA = sessions.handoffDesktop({ desktop: 'virtual', title: 'A 的协助' }, { sessionId: 'conv-A' })
  await tick()
  const meta = sessions.assistState().requests[0]
  const wsFrame = await nextFrame((frame) => frame.requests?.some((item) => item.id === meta.id))
  const wsItem = wsFrame.requests.find((item) => item.id === meta.id)
  assert.equal(wsItem.viewer, undefined, 'assist.ws 帧不能携带 viewer')
  assert.ok(!JSON.stringify(wsFrame).includes('ticket='), 'assist.ws 帧不能出现 ticket')
  assert.equal(wsItem.sessionId, 'conv-A')
  assert.equal(wsItem.hasViewer, true)

  const httpList = await (await fetch(`${base}/pcwork/api/assist`)).json()
  const httpItem = httpList.requests.find((item) => item.id === meta.id)
  assert.ok(httpItem, '其它对话仍能拿到元数据，不会误关标签')
  assert.equal(httpItem.viewer, undefined)
  assert.ok(!JSON.stringify(httpList).includes('ticket='))

  const bViewer = await fetch(`${base}/pcwork/api/assist/${meta.id}/viewer?session=conv-B`)
  assert.equal(bViewer.status, 403)
  assert.equal((await bViewer.json()).error.code, 'assist_forbidden')
  assert.equal((await fetch(`${base}/pcwork/api/assist/${meta.id}/viewer`)).status, 403)
  const bSkip = await fetch(`${base}/pcwork/api/assist/skip`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: meta.id, sessionId: 'conv-B' }),
  })
  assert.equal(bSkip.status, 403)

  const aViewer = await fetch(`${base}/pcwork/api/assist/${meta.id}/viewer?session=conv-A`)
  assert.equal(aViewer.status, 200)
  assert.match((await aViewer.json()).viewer.url, /ticket=/)
  const aComplete = await fetch(`${base}/pcwork/api/assist/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: meta.id, sessionId: 'conv-A' }),
  })
  assert.equal(aComplete.status, 200)
  assert.equal((await pendingA).status, 'completed')
  assert.equal((await fetch(`${base}/pcwork/api/assist/${meta.id}/viewer?session=conv-A`)).status, 404)
})

test('assist.ws 生命周期：连接启动心跳，首帧与广播背压失败时关闭并移除 peer，dispose 关闭全部 peer', async (t) => {
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: makeRemoteFactory(),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  })
  const proto = WsConnection.prototype
  const origHeartbeat = proto.startHeartbeat
  const origSend = proto.sendText
  const origClose = proto.close
  let heartbeatCount = 0
  const closedPeers = []
  const sentByPeer = new Map()
  let failNextSends = 0
  proto.startHeartbeat = function (...args) { heartbeatCount += 1; return origHeartbeat.apply(this, args) }
  proto.sendText = function (...args) {
    sentByPeer.set(this, (sentByPeer.get(this) ?? 0) + 1)
    if (failNextSends > 0) { failNextSends -= 1; return false }
    return origSend.apply(this, args)
  }
  proto.close = function (...args) { closedPeers.push(this); return origClose.apply(this, args) }
  t.after(() => {
    proto.startHeartbeat = origHeartbeat
    proto.sendText = origSend
    proto.close = origClose
  })


  const makeRaw = () => {
    const socket = { write: () => true, end() {}, on() {}, setNoDelay() {} }
    return { request: { headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }, socket }
  }

  let lastPeer = null
  proto.sendText = function (text) {
    lastPeer = this
    sentByPeer.set(this, (sentByPeer.get(this) ?? 0) + 1)
    if (failNextSends > 0) { failNextSends -= 1; return false }
    return origSend.call(this, text)
  }

  const a = makeRaw()
  sessions.attachAssistEvents(a.request, a.socket, Buffer.alloc(0))
  const peerA = lastPeer
  const b = makeRaw()
  failNextSends = 1
  sessions.attachAssistEvents(b.request, b.socket, Buffer.alloc(0))
  const peerB = lastPeer
  assert.equal(heartbeatCount, 2, '每条 assist.ws 连接都启动心跳')
  assert.equal(closedPeers.length, 1)
  assert.ok(closedPeers.includes(peerB), '首帧背压失败关闭 peerB')
  assert.ok(!closedPeers.includes(peerA))

  // 广播时 peerA 背压失败：被移出集合并 close，后续广播不再向它 sendText
  const sendsBefore = sentByPeer.get(peerA)
  failNextSends = 1
  const pending = sessions.handoffDesktop({ desktop: 'virtual' }, { sessionId: 's1' })
  await tick()
  assert.equal(sentByPeer.get(peerA), sendsBefore + 1, 'peerA 收到了这次广播尝试')
  assert.ok(closedPeers.includes(peerA), '广播背压失败时 peerA 被 close')
  assert.equal(sentByPeer.get(peerB), 1, 'peerB 首帧失败后已不在集合里，未再收到广播')

  await sessions.cancelAssist({ desktop: 'virtual' })
  assert.equal(sentByPeer.get(peerA), sendsBefore + 1, '被移除后取消广播不再发给 peerA')
  await pending

  // dispose 关闭剩余存活 peer
  const c = makeRaw()
  failNextSends = 0
  sessions.attachAssistEvents(c.request, c.socket, Buffer.alloc(0))
  const peerC = lastPeer
  await sessions.dispose()
  assert.ok(closedPeers.includes(peerC), 'dispose 关闭存活的 assist.ws peer')
})

test('openManualAssist 默认无超时且票据不过期；显式 timeoutMs 到点仍超时收尾', async (t) => {
  let ticketSeq = 0
  const sessions = await makeSessions(t, { previewMode: 'web' }, {
    stream: fakeStream(),
    remoteSessionFactory: (init) => new RemoteSession({
      ...init,
      randomBytes: () => {
        ticketSeq += 1
        return Buffer.alloc(32, ticketSeq)
      },
      ticketTtlMs: init.ticketTtlMs !== undefined ? init.ticketTtlMs : 60_000,
      reconnectGraceMs: 20,
    }),
  })
  const manual = await sessions.openManualAssist({ sessionId: 's-man' })
  assert.equal(manual.ok, true)
  const id = manual.assist.id
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    t.mock.timers.tick(15 * 60_000)
  } finally {
    t.mock.timers.reset()
  }
  assert.ok(sessions.assistState().requests.some((item) => item.id === id && item.state === 'pending'), '15 分钟后手动接管仍 pending')
  assert.equal(sessions.assistViewer({ id, sessionId: 's-man' }).ok, true, '15 分钟后票据仍可认证')
  await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 's-man' })

  // 显式 timeoutMs 走真定时器（#createAssist 下限 1000ms），避免二次 enable mock.timers 的副作用
  const manual2 = await sessions.openManualAssist({ sessionId: 's-man2', timeoutMs: 1000 })
  assert.equal(manual2.ok, true)
  const id2 = manual2.assist.id
  const deadline = Date.now() + 5000
  while (sessions.assistState().requests.some((item) => item.id === id2) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(!sessions.assistState().requests.some((item) => item.id === id2), '显式 timeoutMs 到点后按超时收尾')
})

test('扩展模式 handoff 完成后用扩展 DOM 快照复检：仍卡、解除、读取失败三分支', async (t) => {
  async function runCase(snapshots) {
    const calls = []
    let index = 0
    const sessions = await makeSessions(t, { browserMode: 'extension', previewMode: 'web' })
    sessions.browserExt = {
      async perform(actor, action, params) {
        calls.push([actor, action])
        if (action === 'handoff') return { ok: true }
        const next = snapshots[Math.min(index, snapshots.length - 1)]
        index += 1
        if (next instanceof Error) throw next
        return next
      },
    }
    const pending = sessions.handoff({ desktop: 'virtual', title: '请登录', message: '完成后告诉我' }, 'actor-ext', { sessionId: 's-ext' })
    for (let i = 0; i < 200 && sessions.assistState().requests.length === 0; i++) await tick()
    const req = sessions.assistState().requests[0]
    assert.ok(req, '扩展模式请求应已建立')
    assert.equal(req.hasViewer, false, '扩展协助没有网页画面')
    assert.equal(req.viewer, undefined)
    await sessions.completeAssist({ id: req.id, action: 'complete', sessionId: 's-ext' })
    const result = await pending
    assert.equal(calls.filter(([, action]) => action === 'handoff').length, 1)
    assert.ok(calls.filter(([, action]) => action === 'snapshot').length >= 2, '创建时取一次快照，完成时再复检一次')
    return result
  }

  const stillBlocked = await runCase([
    { url: 'https://site.test/login', title: '登录', text: '欢迎访问，请登录' },
    { url: 'https://site.test/login', title: '验证', text: '请完成验证码验证' },
  ])
  assert.equal(stillBlocked.ok, false)
  assert.equal(stillBlocked.reason, 'handoff_still_blocked')
  assert.ok(Array.isArray(stillBlocked.obstacle?.evidence) && stillBlocked.obstacle.evidence.length > 0)

  const resolved = await runCase([
    { url: 'https://site.test/login', title: '登录', text: '请登录账号' },
    { url: 'https://site.test/home', title: '工作台', text: '数据面板与订单列表' },
  ])
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.status, 'completed')
  assert.equal(resolved.page.url, 'https://site.test/home', '返回复检后的最新页面地址而非创建时的旧地址')

  const probeFailed = await runCase([
    { url: 'https://site.test/login', title: '登录', text: '请登录' },
    new Error('扩展断开'),
  ])
  assert.equal(probeFailed.ok, false)
  assert.equal(probeFailed.reason, 'handoff_transport')
  assert.match(probeFailed.detail, /读不到页面/)
})

test('原生窗口复用时切提示条文案、收回旧请求开窗标记，原生动作只结算当前展示的请求', async (t) => {
  const { sessions, spawned } = await makeNativeReadySessions(t, {
    browserRegistry: { status: async () => ({ alive: true, port: 19222, headless: false, pid: 4321 }) },
    probePage: async () => ({ url: 'https://site.test/login', title: '登录', text: '请登录', passwordInputs: 1, frames: [] }),
  })
  const pA = sessions.handoffDesktop({ desktop: 'virtual', title: '桌面协助甲', message: '' }, { sessionId: 's-a' })
  let aOutcome = null
  void pA.then((value) => { aOutcome = value }, (error) => { aOutcome = { error: String(error) } })
  await tick()
  const idA = sessions.assistState().requests.find((item) => item.title === '桌面协助甲').id
  const pB = sessions.handoff({ desktop: 'virtual', title: '浏览器协助乙', message: '' }, 'actor-b', { sessionId: 's-b' })
  await tick()
  const idB = sessions.assistState().requests.find((item) => item.title === '浏览器协助乙').id
  assert.ok(idA && idB && idA !== idB)

  // 先开 A 再开 B：Map 里 A 在前，但画面里最终展示的是 B（旧代码按 Map 第一条会结算错成 A）
  await sessions.completeAssist({ id: idA, action: 'complete', sessionId: 's-a' })
  assert.equal(spawned.length, 1)
  assert.equal(sessions.assistState().requests.find((item) => item.id === idA).actionLabel, '操作完成')

  await sessions.completeAssist({ id: idB, action: 'complete', sessionId: 's-b' })
  assert.equal(spawned.length, 1, '复用同一扇原生窗口，不新起进程')
  const views = sessions.assistState().requests
  assert.equal(views.find((item) => item.id === idB).actionLabel, '操作完成', 'B 的窗口已打开')
  assert.equal(views.find((item) => item.id === idA).actionLabel, '打开接管窗口', 'A 切回未开窗标记与按钮文案')

  await sessions.closeViewer()
  const resultB = await pB
  assert.equal(resultB.status, 'skipped', '原生窗口的关闭/完成操作结算的是当前展示的 B，而不是 Map 第一条的 A')
  assert.ok(sessions.assistState().requests.some((item) => item.id === idA), `A 不受 B 关窗影响仍 pending，实际 aOutcome=${JSON.stringify(aOutcome)}`)
  await sessions.cancelAssist({ desktop: 'virtual', target: 'desktop', sessionId: 's-a' })
  await pA
})
