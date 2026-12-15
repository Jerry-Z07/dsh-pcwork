// 输入静默期：用户刚动过键鼠时 Agent 的注入让路，安静够了立刻派发，等的时候用户接管就让开。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../lib/session.js'
import { DesktopBackend, mainDesktopBackend } from '../lib/desktop.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: () => undefined,
    sessions: undefined,
  }
}

async function makeSessions(t, overrides = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-input-quiet-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'quiet-test',
    ...overrides,
  }))
  const sessions = new SessionManager(stubCtx(), options)
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })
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
  backend.idleMs = async () => 10
  t.after(() => { backend.idleMs = original })
  const started = Date.now()
  const result = await sessions.act({ desktop: 'main', command: 'click', params: { x: 1, y: 1 } })
  assert.ok(Date.now() - started >= 60, '主桌面刚有用户输入时也要等')
  assert.equal(result.reason, 'needs_confirmation')
})

test('DesktopBackend.idleMs 读 broker 的空闲时间，钩子没装回 undefined', async () => {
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
  const backend = new DesktopBackend({
    nativeDir: await mkdtemp(join(tmpdir(), 'pcwork-quiet-backend-')),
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
