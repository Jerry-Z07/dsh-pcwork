// 桌面归属：没有本地会话的宿主也要看得出这块桌面被谁占着、是不是本对话的。
// 真机桌面由 test:live 覆盖，这里只验状态怎么拼。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager, viewerStatusFields } from '../lib/session.js'
import { DesktopLease } from '../lib/lease.js'
import { packageRoot } from '../test-support/harness.js'

process.env.PCWORK_NO_STAGE = '1'

/** 只认得 `known` 里的会话号：别的宿主的对话在本宿主的会话表里查不到，标题也就取不到 */
function stubCtx(known = []) {
  const ids = new Set(known)
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessions: { get: (id) => (ids.has(id) ? { id } : undefined) },
    get: (name) => (name === 'sessionTitle' ? { get: (session) => ({ title: `对话 ${session.id}` }) } : undefined),
  }
}

async function makeSessions(t, known) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-session-status-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'status-test',
  }))
  const sessions = new SessionManager(stubCtx(known), options)
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })
  return { sessions, options }
}

test('传输偏好默认自动，设置页改了就跟着变，非法值退回自动', async (t) => {
  const { sessions } = await makeSessions(t, [])
  assert.equal((await sessions.status()).streamTransport, 'auto')
  sessions.setStreamTransport('webcodecs')
  assert.equal((await sessions.status()).streamTransport, 'webcodecs')
  sessions.setStreamTransport('nonsense')
  assert.equal((await sessions.status()).streamTransport, 'auto')
})

test('没有占用者时 slot 只报排队，mine 为 false', async (t) => {
  const { sessions } = await makeSessions(t)
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.deepEqual(status.slot, { mine: false, waiting: 0, waitingFor: [] })
})

test('桌面没开时画中画没有可看目标，mode 跟着设置走', async (t) => {
  const { sessions } = await makeSessions(t)
  sessions.setPreviewMode('web')
  const watch = await sessions.watchState()
  assert.equal(watch.ok, true)
  assert.equal(watch.mode, 'auto')
  assert.deepEqual(watch.targets, [])
})

test('桌面模式设成网页模式后，agent 开窗被拒，画中画不再自动出现', async (t) => {
  const { sessions } = await makeSessions(t)
  assert.equal(sessions.previewMode, 'client')
  // 网页模式下这道门禁不生效，回的是桌面没开
  sessions.setPreviewMode('web')
  assert.equal((await sessions.openViewer()).reason, 'session_closed')
  sessions.setPreviewMode('client')
  const opened = await sessions.openViewer()
  assert.equal(opened.ok, false)
  assert.equal(opened.reason, 'user_required')
  assert.equal((await sessions.watchState()).mode, 'manual')
  sessions.setPreviewMode('nonsense')
  assert.equal(sessions.previewMode, 'client')
  assert.equal((await sessions.watchState()).mode, 'manual')
})

test('同一个宿主的另一个对话开着时，slot 说得对是哪个对话', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  // 同进程的第二个租约对象拿到的是同一个 hostId，正是「一个宿主、两个对话」的形状
  const holder = new DesktopLease({ dir: options.leaseDir })
  await holder.take({ owner: 'host', hostSessionId: 'conv-a' })

  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.equal(status.slot.mine, true)
  assert.equal(status.slot.owner, 'host')
  assert.equal(status.slot.hostSessionId, 'conv-a')
  assert.equal(status.slot.hostSessionTitle, '对话 conv-a')
  assert.equal(status.slot.alive, true)
  assert.equal(status.slot.state, 'claiming')
  assert.equal(typeof status.slot.token, 'string')
})

test('另一个宿主开着时 mine 为 false，令牌不外泄，标题也取不到', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  const holder = new DesktopLease({ dir: options.leaseDir, hostId: 'other-machine:4242:1' })
  await holder.take({ owner: 'reviewer', ownerName: 'reviewer/checker', hostSessionId: 'conv-b' })

  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.equal(status.slot.mine, false)
  assert.equal(status.slot.owner, 'reviewer')
  assert.equal(status.slot.ownerName, 'reviewer/checker')
  assert.equal(status.slot.hostSessionId, 'conv-b')
  assert.equal(status.slot.hostSessionTitle, undefined)
  assert.equal(status.slot.token, undefined)
})

test('桌面没开时也回生效码率：按配置的桌面尺寸推算，填了具体值就用具体值', async (t) => {
  const { sessions } = await makeSessions(t)
  const status = await sessions.status({ touch: false })
  // 1280×800 是配置写 0×0（跟随控制台）时的占位尺寸，30fps 下按每像素每帧 0.25 bit 算出 7.68Mbps
  assert.equal(status.stream.settings.bitrate, 7_680_000)
  await sessions.setStream({ bitrate: 20_000_000 })
  assert.equal((await sessions.status({ touch: false })).stream.settings.bitrate, 20_000_000)
})

test('窗口模式下 agent 开观看端会留下面板能读到的请求', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-viewer-request-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'viewer-request-test',
  }))
  const sidecar = {
    sessionId: 1,
    closed: false,
    onExit: () => () => {},
    async status() { return { desktopWidth: 1920, desktopHeight: 1080 } },
  }
  const sessions = new SessionManager(stubCtx(), options, { sidecar })
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })

  const denied = await sessions.openViewer()
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'user_required')
  assert.equal(denied.requested, true)
  const status = await sessions.status({ touch: false })
  assert.equal(typeof status.viewerRequest?.at, 'number')
  assert.ok(status.viewerRequest.at > 0)
})

test('接手请求做成答题卡时不再留下面板提示', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-viewer-prompt-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'viewer-prompt-test',
  }))
  const sidecar = {
    sessionId: 1,
    closed: false,
    onExit: () => () => {},
    async status() { return { desktopWidth: 1920, desktopHeight: 1080 } },
  }
  const asked = []
  const prompts = {
    requestOpen(params) { asked.push(params); return true },
    cancel() {},
  }
  const sessions = new SessionManager(stubCtx(), options, { sidecar, prompts })
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })

  const agent = { id: 'root' }
  const result = await sessions.openViewer({ agent, reason: '需要你在页面上登录' })
  assert.equal(result.reason, 'user_required')
  assert.equal(result.requested, true)
  assert.match(result.detail, /对话/)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].agent, agent)
  assert.equal(asked[0].reason, '需要你在页面上登录')
  // 卡片已经请过用户，面板不该再标一次入口
  const status = await sessions.status({ touch: false })
  assert.equal(status.viewerRequest, undefined)
})

test('接不下答题卡时请求退回面板提示', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-viewer-fallback-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'viewer-fallback-test',
  }))
  const sidecar = {
    sessionId: 1,
    closed: false,
    onExit: () => () => {},
    async status() { return { desktopWidth: 1920, desktopHeight: 1080 } },
  }
  const prompts = { requestOpen: () => false, cancel() {} }
  const sessions = new SessionManager(stubCtx(), options, { sidecar, prompts })
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })

  const result = await sessions.openViewer({ agent: { id: 'root' } })
  assert.match(result.detail, /面板/)
  const status = await sessions.status({ touch: false })
  assert.equal(typeof status.viewerRequest?.at, 'number')
})

test('观看端状态统一报 transport、decode、backend 与回退原因', () => {
  assert.deepEqual(
    viewerStatusFields({ decode: 'hardware', backend: 'ms-d3d11' }, true),
    { transport: 'raw', decode: 'hardware', backend: 'ms-d3d11' },
  )
  assert.deepEqual(
    viewerStatusFields({ decode: 'software', backend: 'mft-sw', fallbackReason: 'forced' }, true),
    { transport: 'raw', decode: 'software', backend: 'mft-sw', fallbackReason: 'forced' },
  )
  assert.deepEqual(viewerStatusFields(undefined, true), { transport: 'raw', decode: 'unknown' })
  assert.deepEqual(viewerStatusFields({ decode: 'hardware' }, false), {})
})

test('另一个对话占着时 close 报 desktop_busy，带 force 才收回租约', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  const holder = new DesktopLease({ dir: options.leaseDir })
  await holder.take({ owner: 'host', ownerName: 'reviewer/checker', hostSessionId: 'conv-b' })

  await assert.rejects(
    () => sessions.closeSession(undefined, { sessionId: 'conv-a' }),
    (error) => {
      assert.equal(error.code, 'desktop_busy')
      assert.equal(error.details.holder.hostSessionId, 'conv-b')
      assert.equal(error.details.holder.ownerName, 'reviewer/checker')
      assert.equal(error.details.next, 'pcwork_session close force=true')
      return true
    },
  )

  const forced = await sessions.closeSession(undefined, { sessionId: 'conv-a', force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.closed, true)
  assert.equal(forced.reason, 'closed')
  const status = await sessions.status({ touch: false })
  assert.equal(status.slot.mine, false)
  assert.equal(status.slot.owner, undefined)
})

test('桌面本来就是这个对话开的，重载后 close 直接收，不用 force', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  const holder = new DesktopLease({ dir: options.leaseDir })
  await holder.take({ owner: 'host', hostSessionId: 'conv-a' })

  const closed = await sessions.closeSession(undefined, { sessionId: 'conv-a' })
  assert.equal(closed.ok, true)
  assert.equal(closed.closed, true)
  assert.equal((await sessions.status({ touch: false })).slot.owner, undefined)
})
