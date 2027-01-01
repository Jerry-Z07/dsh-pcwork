// R4：keepSessionWhenClosed=true 时 close 保留子会话，名额不会释放；新实例必须报占用。
// 真机上的断开子会话由 test:live 覆盖，这里用假侧车与临时的租约文件验证收尾路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { ChildSessionCtl } from '../lib/child-session.js'
import { hostIdOf } from '../lib/lease.js'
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
  const stateDir = await makeTempDir(t, 'pcwork-keep-session-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'keep-session-test',
    keepRunWhenClosed: true,
    slotWaitMs: 0,
    slotLeaseStaleMs: 60000,
    ...overrides,
  }))
}

function fakeSidecar(sessionId = 0) {
  const handlers = new Set()
  return {
    closed: false,
    sessionId,
    closeCalls: 0,
    onExit(handler) {
      handlers.add(handler)
      return () => { handlers.delete(handler) }
    },
    exit(info) {
      this.closed = true
      for (const handler of [...handlers]) handler(info)
    },
    async close() {
      this.closeCalls += 1
      this.closed = true
    },
    async status() { return {} },
  }
}

/** 会话控制工具没有构造注入点，测试里替换原型上的三个方法并统计调用 */
function patchChildSessionCtl(t, handlers) {
  const proto = ChildSessionCtl.prototype
  const original = { status: proto.status, logoff: proto.logoff, token: proto.token }
  const calls = { status: 0, token: 0, logoff: [] }
  proto.status = async (...args) => { calls.status += 1; return await handlers.status(...args) }
  proto.logoff = async (...args) => { calls.logoff.push(args[0]); return await handlers.logoff(...args) }
  proto.token = async (...args) => { calls.token += 1; return await handlers.token(...args) }
  t.after(() => {
    proto.status = original.status
    proto.logoff = original.logoff
    proto.token = original.token
  })
  return calls
}

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

/** 预置一份本宿主持有、会话号为 sessionId 的租约，模拟上一次 open 成功后的现场 */
async function seedLease(options, token, sessionId) {
  await mkdir(options.leaseDir, { recursive: true })
  const now = new Date().toISOString()
  await writeFile(join(options.leaseDir, 'desktop.json'), JSON.stringify({
    version: 1,
    generation: 1,
    holder: {
      owner: 'agent',
      ownerName: 'keep-session-test',
      hostId: hostIdOf(),
      token,
      state: 'open',
      sessionId,
      acquiredAt: now,
      heartbeatAt: now,
    },
    queue: [],
    nextTicket: 1,
    lastClose: null,
  }), 'utf8')
}

/** 让 openSession 停在名额查询上，便于在它持有租约时执行 closeSession */
async function closeWhileOpening(t, keepSessionWhenClosed) {
  let sessions
  const options = await makeOptions(t, { keepSessionWhenClosed }, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const token = 'keep-session-test-token'
  const childSessionId = 31
  await seedLease(options, token, childSessionId)

  let releaseStatus
  const statusGate = new Promise((resolve) => { releaseStatus = resolve })
  const calls = patchChildSessionCtl(t, {
    status: async () => await statusGate,
    token: async () => {
      throw Object.assign(new Error('测试中止：名额查询之后不应继续建会话'), { code: 'test_abort' })
    },
    logoff: async () => ({ ok: true, loggedOff: true, skipped: false }),
  })

  sessions = new SessionManager(stubCtx(), options)
  const opening = sessions.openSession({ owner: 'agent' }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  )

  await until(async () => {
    const state = await sessions.status({ touch: false })
    return state.slot.mine === true && state.slot.token === token
  })
  const held = await sessions.status({ touch: false })
  const closed = await sessions.closeSession()
  releaseStatus({ ok: true, enabled: true, childSessionId: 0, enumerated: null })
  const outcome = await opening
  return { sessions, calls, closed, held, outcome, childSessionId }
}

test('keepSessionWhenClosed=true 时 closeSession 关闭侧车且不调用会话控制注销', async (t) => {
  let sessions
  const options = await makeOptions(t, { keepSessionWhenClosed: true }, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const sidecar = fakeSidecar(31)
  const calls = patchChildSessionCtl(t, {
    status: async () => { throw new Error('close 不应查询名额') },
    logoff: async () => { throw new Error('close 不应注销子会话') },
    token: async () => { throw new Error('close 不应查询令牌级别') },
  })
  sessions = new SessionManager(stubCtx(), options, { sidecar })

  const closed = await sessions.closeSession()

  assert.deepEqual(closed, { open: false })
  assert.equal(sidecar.closeCalls, 1)
  assert.equal(sidecar.closed, true)
  assert.equal(sessions.open, false)
  assert.equal(calls.logoff.length, 0)
  const state = await sessions.status({ touch: false })
  assert.equal(state.open, false)
  assert.equal(state.slot.mine, false)
  assert.equal(state.slot.lastClose, undefined)
})

test('closeSession 把保留的会话号写进 slot.lastClose，租约不再被占', async (t) => {
  const { sessions, calls, closed, held, outcome, childSessionId } = await closeWhileOpening(t, true)

  assert.deepEqual(closed, { open: false })
  assert.equal(held.slot.sessionId, childSessionId)
  assert.equal(calls.logoff.length, 0)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'test_abort')
  const state = await sessions.status({ touch: false })
  assert.equal(state.slot.mine, false)
  assert.equal(state.slot.lastClose.sessionId, childSessionId)
  assert.equal(state.slot.lastClose.by, 'agent')
})

test('keepSessionWhenClosed=false 时 closeSession 注销租约里记下的会话', async (t) => {
  const { calls, closed, outcome, childSessionId } = await closeWhileOpening(t, false)

  assert.deepEqual(closed, { open: false })
  assert.equal(calls.logoff.length, 1)
  assert.equal(calls.logoff[0].expect, childSessionId)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error.code, 'test_abort')
})

test('名额仍被占时新 SessionManager 报 child_session_occupied，不连侧车也不注销', async (t) => {
  let sessions
  const options = await makeOptions(t, { keepSessionWhenClosed: true }, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const calls = patchChildSessionCtl(t, {
    status: async () => ({
      ok: true,
      enabled: true,
      childSessionId: 42,
      enumerated: true,
      session: { id: 42, state: 'Disc', user: 'tester', domain: 'TEST' },
    }),
    logoff: async () => { throw new Error('默认不应注销别的对话的会话') },
    token: async () => { throw new Error('容量被占后不应继续建会话') },
  })
  sessions = new SessionManager(stubCtx(), options)

  await assert.rejects(
    sessions.openSession({ owner: 'agent' }),
    (error) => {
      assert.equal(error.code, 'child_session_occupied')
      assert.equal(error.details.session.id, 42)
      assert.equal(error.details.session.state, 'Disc')
      assert.equal(error.details.session.user, 'tester')
      assert.equal(error.details.session.domain, 'TEST')
      assert.equal(error.details.retryAfterMs, options.slotLeaseStaleMs)
      return true
    },
  )
  assert.equal(calls.status, 1)
  assert.equal(calls.logoff.length, 0)
  assert.equal(calls.token, 0)
  const state = await sessions.status({ touch: false })
  assert.equal(state.open, false)
  assert.equal(state.slot.mine, false)
})
