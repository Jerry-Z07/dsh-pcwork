// 主桌面上的用户活动：记录只发给刚在这块桌面上工作的 Agent，取一次就清空。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { SessionManager } from '../lib/session.js'
import { DesktopBackend } from '../lib/desktop.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { activityText, withActivityNotice } from '../lib/main-activity.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

/** broker 替身：activity 回一次就空，和真的那份一样。 */
function fakeBroker(rows = []) {
  let pending = rows.slice()
  const client = {
    connected: false,
    async open() { client.connected = true },
    async request(command) {
      if (command === 'ping') return { ok: true, session: 1, il: 'Medium' }
      if (command === 'activity') {
        const out = pending
        pending = []
        return { ok: true, rows: out, count: out.length }
      }
      if (command === 'idle') return { ok: true, hooks: false, idleMs: -1 }
      return { ok: true }
    },
    close() { client.connected = false },
  }
  return client
}

function backendOptions(nativeDir, client) {
  return {
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => client,
    spawnBroker: () => ({ on() {}, unref() {}, kill() {} }),
  }
}

test('提醒列出窗口号，重复的只算一次', () => {
  const text = activityText([{ hwnd: 42 }, { hwnd: 42 }, { hwnd: 7 }])
  assert.match(text, /^<system-reminder>/)
  assert.match(text, /窗口 42、7/)
  assert.match(text, /停下问用户是否继续/)
})

test('没有活动记录时这一轮输入不变', () => {
  const decision = { kind: 'enter', messages: [] }
  assert.equal(withActivityNotice(decision, [], () => assert.fail('不该造消息')), decision)
  const rejected = { kind: 'reject' }
  assert.equal(withActivityNotice(rejected, [{ hwnd: 42 }], () => assert.fail('不该造消息')), rejected)
})

test('有活动记录时提醒接在这一轮输入的最后', () => {
  const decision = { kind: 'enter', messages: [{ id: 'm1' }] }
  const created = []
  const next = withActivityNotice(decision, [{ hwnd: 42 }], (message) => {
    created.push(message)
    return { id: 'notice' }
  })
  assert.deepEqual(next.messages, [{ id: 'm1' }, { id: 'notice' }])
  assert.equal(created[0].source.kind, 'pcwork-activity')
  assert.equal(created[0].source.form, 'notice')
  assert.match(created[0].content[0].text, /窗口 42/)
})

test('broker 没连上时没有记录可读，也不为它现起一个', async (t) => {
  const client = fakeBroker([{ hwnd: 42 }])
  let backend
  const nativeDir = await makeTempDir(t, 'pcwork-activity-', { beforeCleanup: async () => { backend?.close() } })
  backend = new DesktopBackend(backendOptions(nativeDir, client), undefined)
  assert.deepEqual(await backend.activity(), [])
  assert.equal(client.connected, false)
})

test('连上之后读 broker 的记录，坏行丢掉', async (t) => {
  const client = fakeBroker([{ hwnd: 42 }, { hwnd: 0 }, { hwnd: 'x' }])
  let backend
  const nativeDir = await makeTempDir(t, 'pcwork-activity-', { beforeCleanup: async () => { backend?.close() } })
  backend = new DesktopBackend(backendOptions(nativeDir, client), undefined)
  await backend.run('focus', { hwnd: 777 })
  assert.deepEqual(await backend.activity(), [{ hwnd: 42 }])
  assert.deepEqual(await backend.activity(), [], '取过一次就空了')
})

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: () => undefined,
    sessions: undefined,
  }
}

async function makeSessions(t, client) {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-activity-session-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'activity-test',
  }))
  Object.assign(options, backendOptions(options.nativeDir, client))
  sessions = new SessionManager(stubCtx(), options)
  return sessions
}

test('记录只交给最后在主桌面上动手的那个 agent', async (t) => {
  const sessions = await makeSessions(t, fakeBroker([{ hwnd: 42 }]))
  await sessions.act({ desktop: 'main', command: 'uiProbe', params: { hwnd: 777 } }, 'agent-1')
  assert.deepEqual(await sessions.mainActivityNotice('agent-2'), [], '别的 Agent 不该拿到这条提醒')
  assert.deepEqual(await sessions.mainActivityNotice('agent-1'), [{ hwnd: 42 }])
  assert.deepEqual(await sessions.mainActivityNotice('agent-1'), [])
})

test('还没人动过主桌面时不提醒', async (t) => {
  const sessions = await makeSessions(t, fakeBroker([{ hwnd: 42 }]))
  assert.deepEqual(await sessions.mainActivityNotice('agent-1'), [])
  assert.deepEqual(await sessions.mainActivityNotice(undefined), [])
})
