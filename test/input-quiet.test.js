// 输入静默期：用户刚动过键鼠时 Agent 的注入让路，安静够了立刻派发，等的时候用户接管就让开。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SessionManager } from '../lib/session.js'
import { DesktopBackend, mainDesktopBackend } from '../lib/desktop.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: () => undefined,
    sessions: undefined,
  }
}

async function makeSessions(t, overrides = {}) {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-input-quiet-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'quiet-test',
    ...overrides,
  }))
  sessions = new SessionManager(stubCtx(), options)
  return { sessions, options }
}

function desktopViewer(control) {
  return {
    desktop: 'virtual',
    target: { desktop: 'virtual', kind: 'desktop' },
    control,
    ticket: 'ticket-desktop',
    state: 'active',
    settled: new Promise(() => {}),
    expiresAt: Date.now() + 600_000,
    viewerUrl: (origin, route) => `${origin}${route}/viewer/?ticket=ticket-desktop`,
    authenticate: () => true,
    end: async () => {},
  }
}

test('用户刚在独立桌面上动过：等够静默期才派发', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 1000 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  const started = Date.now()
  const result = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 250, `等了 ${elapsed}ms，不够静默期`)
  assert.notEqual(result.reason, 'awaiting_user')
})

test('用户很久没动：立刻派发', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 1000 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() - 10_000 }))
  const started = Date.now()
  await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.ok(Date.now() - started < 250, '没有用户输入时不该等')
})

test('等的过程里用户接管：回 awaiting_user', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 2000 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: Date.now() }
  sessions.registerViewer(desktopViewer(control))
  const pending = sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  control.holder = 'user'
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'awaiting_user')
})

test('只读动作不等静默期', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 2000 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  const started = Date.now()
  await sessions.act({ desktop: 'virtual', command: 'snapshot' })
  assert.ok(Date.now() - started < 250, '截图不该等静默期')
})

test('inputQuietMs 为 0 时不等', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0, inputQuietMaxWaitMs: 500 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  const started = Date.now()
  await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.ok(Date.now() - started < 250)
})

test('主桌面按 broker 的空闲时间等', async (t) => {
  const { sessions, options } = await makeSessions(t, { inputQuietMs: 80, inputQuietMaxWaitMs: 500 })
  const backend = mainDesktopBackend(options, undefined)
  const original = backend.idleMs
  const since = Date.now()
  backend.idleMs = async () => (Date.now() - since < 120 ? 10 : 1000)
  t.after(() => { backend.idleMs = original })
  const started = Date.now()
  const result = await sessions.act({ desktop: 'main', command: 'click', params: { x: 1, y: 1 } })
  assert.ok(Date.now() - started >= 60, '主桌面刚有用户输入时也要等')
  assert.equal(result.reason, 'needs_confirmation')
})

test('主桌面静默期等满上限仍有人在动：回 user_active、not_delivered、retry safe，不硬派发', async (t) => {
  const { sessions, options } = await makeSessions(t, { inputQuietMs: 60, inputQuietMaxWaitMs: 120 })
  const backend = mainDesktopBackend(options, undefined)
  const originalRun = backend.run
  let ran = 0
  backend.run = async () => { ran += 1; return { ok: true } }
  t.after(() => { backend.run = originalRun })
  backend.idleMs = async () => 10
  t.after(() => { delete backend.idleMs })

  const started = Date.now()
  const result = await sessions.act({ desktop: 'main', command: 'click', params: { x: 10, y: 10, allowTakeover: true } })
  assert.ok(Date.now() - started >= 100, '应当先等满 inputQuietMaxWaitMs 再放弃')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'user_active')
  assert.equal(result.delivery, 'not_delivered')
  assert.equal(result.retry, 'safe')
  assert.match(result.detail, /未派发/)
  assert.equal(ran, 0, '超时拒绝后绝不能派发动作到主桌面')
})

test('主桌面 launch 只等键盘空闲：用户只动鼠标（idleMs 很小、keyIdleMs 足够）时不被静默期拦住', async (t) => {
  const { sessions, options } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 200 })
  const backend = mainDesktopBackend(options, undefined)
  const originalRun = backend.run
  const originalSupports = backend.supports
  const calls = []
  backend.run = async (command, params) => { calls.push({ command, params }); return { ok: true } }
  backend.supports = () => true
  t.after(() => { backend.run = originalRun; backend.supports = originalSupports })
  backend.idleMs = async () => 2
  backend.keyIdleMs = async () => 99999
  t.after(() => { delete backend.idleMs; delete backend.keyIdleMs })

  const started = Date.now()
  const result = await sessions.act({ desktop: 'main', command: 'launch', params: { exe: 'notepad.exe', allowTakeover: true } })
  assert.ok(Date.now() - started < 150, `launch 不该因鼠标活动等待，实际等了 ${Date.now() - started}ms`)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'launch')

  // 反过来：鼠标很久没动（idleMs 很大），但用户正在敲键盘（keyIdleMs 很小），launch 仍被静默期拦下
  backend.idleMs = async () => 99999
  backend.keyIdleMs = async () => 5
  const busy = await sessions.act({ desktop: 'main', command: 'launch', params: { exe: 'notepad.exe', allowTakeover: true } })
  assert.equal(busy.ok, false)
  assert.equal(busy.reason, 'user_active')
  assert.equal(busy.delivery, 'not_delivered')
  assert.equal(calls.length, 1, '键盘忙被拒的 launch 没有派发')
})

test('DesktopBackend.keyIdleMs 读 broker 的键盘空闲时间，无键盘输入或钩子未装回 undefined', async (t) => {
  let call = 0
  const client = {
    connected: false,
    async open() { client.connected = true },
    async request(command) {
      if (command !== 'idle') return { ok: true }
      call += 1
      if (call === 1) return { ok: true, hooks: true, idleMs: 20, keyIdleMs: 4500 }
      if (call === 2) return { ok: true, hooks: true, idleMs: 20, keyIdleMs: -1 }
      return { ok: true, hooks: false, idleMs: -1, keyIdleMs: -1 }
    },
    close() { client.connected = false },
  }
  let backend
  const nativeDir = await makeTempDir(t, 'pcwork-key-quiet-', {
    beforeCleanup: async () => { backend?.close() },
  })
  backend = new DesktopBackend({
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => client,
    spawnBroker: () => ({ on() {}, unref() {}, kill() {} }),
  }, undefined)
  await backend.run('focus', { hwnd: 777 }).catch(() => {})
  assert.equal(await backend.keyIdleMs(), 4500)
  assert.equal(await backend.keyIdleMs(), undefined)
  assert.equal(await backend.keyIdleMs(), undefined)
})

test('DesktopBackend.idleMs 读 broker 的空闲时间，钩子没装回 undefined', async (t) => {
  const replies = []
  let idleCalls = 0
  const client = {
    connected: false,
    async open() { client.connected = true },
    async request(command) {
      replies.push(command)
      if (command === 'idle') {
        idleCalls += 1
        return idleCalls === 1 ? { ok: true, hooks: true, idleMs: 123 } : { ok: true, hooks: false, idleMs: -1 }
      }
      return { ok: true }
    },
    close() { client.connected = false },
  }
  let backend
  const nativeDir = await makeTempDir(t, 'pcwork-quiet-backend-', {
    beforeCleanup: async () => { backend?.close() },
  })
  backend = new DesktopBackend({
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => client,
    spawnBroker: () => ({ on() {}, unref() {}, kill() {} }),
  }, undefined)
  // 未连上 broker 时没有空闲时间可读；连上后（任何主桌面动作都会先连）才向 broker 询问
  assert.equal(await backend.idleMs(), undefined)
  await backend.run('focus', { hwnd: 777 })
  assert.equal(await backend.idleMs(), 123)
  assert.equal(await backend.idleMs(), undefined)
  assert.equal(replies.filter((command) => command === 'idle').length, 2)
})

test('静默期等完、派发前再核一次许可：等的时候被撤销就不派发', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 2000 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  let revoked = false
  setTimeout(() => { revoked = true }, 50)
  const started = Date.now()
  const result = await sessions.act({
    desktop: 'virtual',
    command: 'click',
    params: { x: 1, y: 1 },
    permit: () => (revoked
      ? { ok: false, reason: 'token_revoked', detail: '令牌已经被撤销：这次动作没有发出；等主 Agent 重新签发', lane: 'main', delivery: 'not_delivered', retry: 'safe', replaySafe: false, degraded: false, observation: null }
      : undefined),
  })
  assert.ok(Date.now() - started >= 250, '应当先等完静默期再核许可')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'token_revoked')
  assert.equal(result.delivery, 'not_delivered')
  assert.equal(result.retry, 'safe')
})

test('许可还有效：照常派发', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0, inputQuietMaxWaitMs: 500 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  let checked = 0
  const result = await sessions.act({
    desktop: 'virtual',
    command: 'click',
    params: { x: 1, y: 1 },
    permit: () => { checked += 1; return undefined },
  })
  assert.equal(checked, 1)
  assert.notEqual(result.reason, 'token_revoked')
})

test('applyLiveOptions 热更新输入静默期：下一次输入立即按新值等待', async (t) => {
  const { sessions, options } = await makeSessions(t, { inputQuietMs: 0, inputQuietMaxWaitMs: 500 })
  sessions.registerViewer(desktopViewer({ holder: 'agent', epoch: 1, lastInputAt: Date.now() }))
  sessions.applyLiveOptions({ ...options, inputQuietMs: 250, inputQuietMaxWaitMs: 1000 })
  const started = Date.now()
  const result = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 200, `等了 ${elapsed}ms，没有采用新的静默期`)
  assert.notEqual(result.reason, 'awaiting_user')
})

test('applyLiveOptions 热更新静默期上限：等满新上限就放弃派发', async (t) => {
  const { sessions, options } = await makeSessions(t, { inputQuietMs: 60, inputQuietMaxWaitMs: 2000 })
  const backend = mainDesktopBackend(options, undefined)
  backend.idleMs = async () => 10
  t.after(() => { delete backend.idleMs })
  sessions.applyLiveOptions({ ...options, inputQuietMs: 60, inputQuietMaxWaitMs: 120 })
  const started = Date.now()
  const result = await sessions.act({
    desktop: 'main',
    command: 'click',
    params: { x: 1, y: 1, allowTakeover: true },
  })
  assert.ok(Date.now() - started < 600, '应按新的上限尽快放弃')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'user_active')
  assert.equal(result.delivery, 'not_delivered')
})
