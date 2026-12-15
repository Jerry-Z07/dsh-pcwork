// 按住不放的键与鼠标键：跨调用记着，离开独立桌面、用户接管或会话关闭时按相反顺序松开。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noteHeld, releaseSteps } from '../lib/held-inputs.js'
import { SessionManager } from '../lib/session.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'

test('按住表：重复按下不叠加，抬起后从表里去掉', () => {
  let held = noteHeld([], 'keydown', { vk: 17 })
  assert.deepEqual(held, [{ kind: 'key', vk: 17 }])
  held = noteHeld(held, 'keydown', { vk: 17 })
  assert.deepEqual(held, [{ kind: 'key', vk: 17 }])
  held = noteHeld(held, 'keydown', { vk: 65 })
  held = noteHeld(held, 'mousedown', { button: 'right' })
  assert.deepEqual(held, [{ kind: 'key', vk: 17 }, { kind: 'key', vk: 65 }, { kind: 'mouse', button: 'right' }])
  held = noteHeld(held, 'keyup', { vk: 17 })
  assert.deepEqual(held, [{ kind: 'key', vk: 65 }, { kind: 'mouse', button: 'right' }])
  held = noteHeld(held, 'mouseup', { button: 'right' })
  assert.deepEqual(held, [{ kind: 'key', vk: 65 }])
  held = noteHeld(held, 'keyup', { vk: 65 })
  assert.deepEqual(held, [])
})

test('按住表：抬起没按着的键、缺 vk 的按下都不改表', () => {
  const held = noteHeld([], 'keydown', { vk: 65 })
  assert.equal(noteHeld(held, 'keyup', { vk: 17 }), held)
  assert.equal(noteHeld(held, 'keydown', {}), held)
  assert.equal(noteHeld(held, 'keydown', { vk: 'x' }), held)
  assert.equal(noteHeld(held, 'click', { vk: 65 }), held)
})

test('松开顺序：后按下的先松开', () => {
  const held = noteHeld(noteHeld(noteHeld([], 'keydown', { vk: 17 }), 'keydown', { vk: 65 }), 'mousedown', { button: 'left' })
  assert.deepEqual(releaseSteps(held), [
    { command: 'mouseup', params: { button: 'left' } },
    { command: 'keyup', params: { vk: 65 } },
    { command: 'keyup', params: { vk: 17 } },
  ])
  assert.deepEqual(releaseSteps([]), [])
})

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: () => undefined,
    sessions: undefined,
  }
}

async function makeSessions(t, overrides = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-held-inputs-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'held-test',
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

/** 换掉真正的键鼠投递：记下每次调用，全部当成功。 */
function recordInput(sessions) {
  const calls = []
  sessions.input = async (command, params) => {
    calls.push([command, params])
    return { ok: true }
  }
  return calls
}

test('按下后回包带上还按着的键，抬起后没有 held 字段', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: 0 }
  sessions.registerViewer(desktopViewer(control))
  const calls = recordInput(sessions)

  const down = await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  assert.equal(down.ok, true)
  assert.deepEqual(down.held, [{ kind: 'key', vk: 17 }])
  const second = await sessions.act({ desktop: 'virtual', command: 'mousedown', params: { button: 'left' } })
  assert.deepEqual(second.held, [{ kind: 'key', vk: 17 }, { kind: 'mouse', button: 'left' }])
  const up = await sessions.act({ desktop: 'virtual', command: 'keyup', params: { vk: 17 } })
  assert.deepEqual(up.held, [{ kind: 'mouse', button: 'left' }])
  const allUp = await sessions.act({ desktop: 'virtual', command: 'mouseup', params: {} })
  assert.equal('held' in allUp, false)
  assert.deepEqual(calls.map(([command]) => command), ['keydown', 'mousedown', 'keyup', 'mouseup'])
})

test('没发出去的按下不进按住表', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: 0 }
  sessions.registerViewer(desktopViewer(control))
  sessions.input = async () => { const error = new Error('helper 未连接'); error.code = 'helper_unavailable'; throw error }
  const result = await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  assert.equal(result.ok, false)
  assert.equal('held' in result, false)
})

test('用户接管：先松开按着的键再回 awaiting_user', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: 0 }
  sessions.registerViewer(desktopViewer(control))
  const calls = recordInput(sessions)
  await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 65 } })
  await sessions.act({ desktop: 'virtual', command: 'mousedown', params: { button: 'left' } })
  calls.length = 0

  control.holder = 'user'
  control.epoch = 2
  const result = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'awaiting_user')
  assert.deepEqual(calls.map(([command]) => command), ['mouseup', 'keyup', 'keyup'])
  assert.deepEqual(calls.map(([, params]) => params), [{ button: 'left' }, { vk: 65 }, { vk: 17 }])

  calls.length = 0
  await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.deepEqual(calls, [])
})

test('会话关闭：按相反顺序松开按着的键', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: 0 }
  sessions.registerViewer(desktopViewer(control))
  const calls = recordInput(sessions)
  await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 65 } })
  calls.length = 0

  await sessions.closeSession()
  assert.deepEqual(calls, [['keyup', { vk: 65 }], ['keyup', { vk: 17 }]])
})

test('动作期间用户接管：回 preempted，并按相反顺序松开', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: 0 }
  sessions.registerViewer(desktopViewer(control))
  const calls = []
  sessions.input = async (command, params) => {
    calls.push([command, params])
    if (command === 'click') {
      control.holder = 'user'
      control.epoch = 2
    }
    return { ok: true }
  }
  await sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  const result = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'preempted')
  assert.deepEqual(calls.map(([command]) => command), ['keydown', 'click', 'keyup'])
})

test('静默期里用户接管：松开按着的键并回 awaiting_user', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 300, inputQuietMaxWaitMs: 1000 })
  const control = { holder: 'agent', epoch: 1, lastInputAt: Date.now() }
  sessions.registerViewer(desktopViewer(control))
  const calls = recordInput(sessions)
  const first = sessions.act({ desktop: 'virtual', command: 'keydown', params: { vk: 17 } })
  const down = await first
  assert.deepEqual(down.held, [{ kind: 'key', vk: 17 }])
  calls.length = 0

  control.lastInputAt = Date.now()
  const pending = sessions.act({ desktop: 'virtual', command: 'click', params: { x: 1, y: 1 } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  control.holder = 'user'
  control.epoch = 2
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'awaiting_user')
  assert.deepEqual(calls, [['keyup', { vk: 17 }]])
})

test('主桌面不支持分开按下与抬起', async (t) => {
  const { sessions } = await makeSessions(t, { inputQuietMs: 0 })
  const result = await sessions.act({ desktop: 'main', command: 'keydown', params: { vk: 17 } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'desktop_unsupported')
  assert.equal('held' in result, false)
})
