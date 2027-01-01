// 租约：强制收回写 lastClose，且关闭后 setup 缓存立即失效。
import test from 'node:test'
import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { ChildSessionCtl } from '../lib/child-session.js'
import { DesktopLease } from '../lib/lease.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

async function workspace(t) {
  return makeTempDir(t, 'pcwork-lease-reclaim-lastclose-')
}

function hostIdOf(tag) {
  const offset = [...tag].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)
  return `${hostname()}:${process.pid}:${Date.now() - offset * 1000}`
}

function lease(dir, hostId) {
  return new DesktopLease({ dir, hostId, staleMs: 30000, pollMs: 10 })
}

test('reclaim 清空持有者时写 lastClose，记下被收回的会话与 by: reclaim', async (t) => {
  let a
  let b
  const dir = await makeTempDir(t, 'pcwork-lease-reclaim-lastclose-', {
    beforeCleanup: async () => {
      await a?.close()
      await b?.close()
    },
  })
  const hostA = hostIdOf('a')
  a = lease(dir, hostA)
  b = lease(dir, hostIdOf('b'))

  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pcwork-helper-7' })

  const outcome = await b.reclaim({ token: held.token })
  assert.equal(outcome.released, true)

  const snapshot = await b.snapshot()
  assert.equal(snapshot.holder, null)
  assert.equal(snapshot.lastClose.owner, 'agent-a')
  assert.equal(snapshot.lastClose.hostId, hostA)
  assert.equal(snapshot.lastClose.sessionId, 7)
  assert.equal(snapshot.lastClose.by, 'reclaim')
  assert.equal(typeof snapshot.lastClose.at, 'string')
})

test('reclaim 令牌不匹配时直接返回，不动租约也不写 lastClose', async (t) => {
  let a
  let b
  const dir = await makeTempDir(t, 'pcwork-lease-reclaim-lastclose-', {
    beforeCleanup: async () => {
      await a?.close()
      await b?.close()
    },
  })
  a = lease(dir, hostIdOf('a'))
  b = lease(dir, hostIdOf('b'))

  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pcwork-helper-7' })

  const outcome = await b.reclaim({ token: 'nope' })
  assert.equal(outcome.released, false)

  const snapshot = await b.snapshot()
  assert.equal(snapshot.holder.owner, 'agent-a')
  assert.equal(snapshot.lastClose, null)
})

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessions: { get: () => undefined },
    get: () => undefined,
  }
}

async function makeOptions(t, overrides = {}, { beforeCleanup } = {}) {
  const stateDir = await makeTempDir(t, 'pcwork-lease-reclaim-lastclose-session-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'reclaim-lastclose-test',
    keepRunWhenClosed: true,
    keepSessionWhenClosed: true,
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

function patchChildSessionCtl(t, handler) {
  const proto = ChildSessionCtl.prototype
  const original = proto.status
  const calls = { status: 0 }
  proto.status = async function (...args) {
    calls.status += 1
    return await handler(...args)
  }
  t.after(() => { proto.status = original })
  return calls
}

test('close 后立即 setup 重新计算，不读关闭前的 60 秒缓存', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const sidecar = fakeSidecar(31)
  const calls = patchChildSessionCtl(t, async () => ({
    ok: true,
    enabled: true,
    supported: true,
    enumerated: true,
    childSessionId: calls.status === 1 ? 31 : 0,
  }))
  sessions = new SessionManager(stubCtx(), options, { sidecar })

  const before = await sessions.setup()
  assert.equal(before.childSessionId, 31)
  assert.equal(calls.status, 1)

  const closed = await sessions.closeSession()
  assert.deepEqual(closed, { open: false })
  assert.equal(sessions.open, false)

  const after = await sessions.setup()
  assert.equal(calls.status, 2)
  assert.equal(after.childSessionId, 0)
})
