// R3：显式续期把自动注销的截止时间往后推，普通活动不会把续期缩短。
// 自动关闭要真等计时器，这里用 1 秒窗口加 2 秒续期验证，不碰真机桌面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessions: { get: () => undefined },
    get: () => undefined,
  }
}

async function makeOptions(t, overrides = {}, { beforeCleanup } = {}) {
  const stateDir = await makeTempDir(t, 'pcwork-renew-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'renew-test',
    keepSessionWhenClosed: true,
    slotWaitMs: 0,
    slotLeaseStaleMs: 60000,
    ...overrides,
  }))
}

function fakeSidecar(sessionId = 0) {
  return {
    closed: false,
    sessionId,
    closeCalls: 0,
    onExit() { return () => {} },
    async close() {
      this.closeCalls += 1
      this.closed = true
    },
    async status() { return {} },
  }
}

async function openSessions(t, overrides = {}) {
  let sessions
  const options = await makeOptions(t, overrides, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const sidecar = fakeSidecar(41)
  sessions = new SessionManager(stubCtx(), options, { sidecar })
  return { sessions, sidecar, options }
}

async function until(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('等待条件超时')
}

test('renew 把 autoCloseInMs 推到续期秒数之后，闲置秒数仍按真实活动算', async (t) => {
  const { sessions } = await openSessions(t)

  const before = await sessions.status({ touch: false })
  assert.ok(before.autoCloseInMs <= 300000)

  const renewal = sessions.renew(1800)
  assert.equal(renewal.renewed, true)
  assert.equal(renewal.seconds, 1800)
  assert.ok(renewal.autoCloseInMs > 1790000, `续期后应剩约 1800 秒，实际 ${renewal.autoCloseInMs}`)

  const after = await sessions.status({ touch: false })
  assert.ok(after.autoCloseInMs > 1790000, `status 要报续期后的剩余时间，实际 ${after.autoCloseInMs}`)
  assert.equal(after.idleSeconds, before.idleSeconds, '续期不改「最近一次使用」')
})

test('续期之后普通活动只往后推，不会把截止时间缩短回一个窗口', async (t) => {
  const { sessions } = await openSessions(t)
  sessions.renew(1800)

  // status 默认把自己算作一次使用：它会把截止时间推到至少 now+300 秒，但不能压回 300 秒
  const state = await sessions.status({})
  assert.ok(state.autoCloseInMs > 1790000, `普通活动不该缩短续期，实际 ${state.autoCloseInMs}`)
})

test('续期只推迟自动注销：1 秒窗口续到 2 秒，1.2 秒时还开着，2.5 秒内关掉', async (t) => {
  const { sessions, sidecar } = await openSessions(t, { idleCloseSeconds: 1 })
  // 先排一次 1 秒的截止时间，再续到 2 秒：不续期的话 1 秒后就会自动关闭
  await sessions.status({})
  assert.equal(sessions.renew(2).renewed, true)

  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(sessions.open, true, '续期期间不该被自动注销')

  await until(() => sessions.open === false)
  assert.equal(sidecar.closeCalls, 1)
})

test('桌面没开时续期报 session_closed', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  sessions = new SessionManager(stubCtx(), options)

  assert.throws(() => sessions.renew(60), (error) => {
    assert.equal(error.code, 'session_closed')
    return true
  })
})

test('别的对话的桌面不能续期，持有者自己可以', async (t) => {
  const { sessions } = await openSessions(t)
  // 面板开的桌面没有 Agent 身份，第一个执行操作的 Agent 认领它
  await sessions.openSession({ owner: 'agent-a' })

  assert.throws(() => sessions.renew(60, 'agent-b'), (error) => {
    assert.equal(error.code, 'desktop_not_owner')
    assert.equal(error.details.holder.owner, 'agent-a')
    return true
  })
  assert.equal(sessions.renew(60, 'agent-a').renewed, true)
})

test('超过 idleRenewMaxSeconds 报 idle_renew_too_long，非正数报 invalid_seconds', async (t) => {
  const { sessions } = await openSessions(t, { idleRenewMaxSeconds: 60 })

  assert.throws(() => sessions.renew(120), (error) => {
    assert.equal(error.code, 'idle_renew_too_long')
    assert.deepEqual(error.details, { requested: 120, limit: 60 })
    return true
  })
  assert.throws(() => sessions.renew(0), (error) => {
    assert.equal(error.code, 'invalid_seconds')
    return true
  })
  assert.equal(sessions.renew(60).renewed, true)
})

test('idleCloseSeconds=0 时没有可续的倒计时，回 renewed=false 并说明原因', async (t) => {
  const { sessions } = await openSessions(t, { idleCloseSeconds: 0 })

  const renewal = sessions.renew(60)
  assert.deepEqual(renewal, { renewed: false, seconds: 0, autoCloseInMs: 0, reason: 'idle_close_disabled' })
  const state = await sessions.status({ touch: false })
  assert.equal(state.autoCloseInMs, 0)
})

test('运行期改空闲配置：关闭兜底与续期上限立即生效', async (t) => {
  const { sessions } = await openSessions(t, { idleCloseSeconds: 300, idleRenewMaxSeconds: 3600 })

  sessions.setIdleLimits(0, 60)
  assert.deepEqual(sessions.renew(60), { renewed: false, seconds: 0, autoCloseInMs: 0, reason: 'idle_close_disabled' })

  sessions.setIdleLimits(300, 30)
  assert.throws(() => sessions.renew(60), (error) => {
    assert.equal(error.code, 'idle_renew_too_long')
    assert.deepEqual(error.details, { requested: 60, limit: 30 })
    return true
  })
  assert.equal(sessions.renew(30).renewed, true)
})

test('运行期调短空闲时长会重排当前会话的自动注销', async (t) => {
  const { sessions, sidecar } = await openSessions(t, { idleCloseSeconds: 300 })
  await sessions.status({})
  sessions.setIdleLimits(1, 3600)

  await until(() => sessions.open === false)
  assert.equal(sidecar.closeCalls, 1)
})
