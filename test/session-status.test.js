// 桌面归属：没有本地会话的宿主也要看得出这块桌面被谁占着、是不是本对话的。
// 真机桌面由 test:live 覆盖，这里只验状态怎么拼。
import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager, viewerStatusFields } from '../lib/session.js'
import { DesktopLease } from '../lib/lease.js'
import { ChildSessionCtl } from '../lib/child-session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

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

async function makeSessions(t, known, deps = {}, configOverrides = {}) {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-session-status-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'status-test',
    ...configOverrides,
  }))
  sessions = new SessionManager(stubCtx(known), options, deps)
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

test('没有占用者时 slot 只报排队，mine 与 ownedByMe 为 false', async (t) => {
  const { sessions } = await makeSessions(t)
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.deepEqual(status.slot, { mine: false, ownedByMe: false, waiting: 0, waitingFor: [] })
})

test('同一个宿主的其他 Agent 占着时 mine 为 true，只有持有方 ownedByMe 为 true', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-b'])
  const holder = new DesktopLease({ dir: options.leaseDir })
  await holder.take({ owner: 'reviewer', hostSessionId: 'conv-b' })

  const other = await sessions.status({ touch: false, actor: 'agent-other' })
  assert.equal(other.slot.mine, true)
  assert.equal(other.slot.ownedByMe, false)

  const owner = await sessions.status({ touch: false, actor: 'reviewer' })
  assert.equal(owner.slot.mine, true)
  assert.equal(owner.slot.ownedByMe, true)

  // 没传 actor 时退回进程级 mine
  const anonymous = await sessions.status({ touch: false })
  assert.equal(anonymous.slot.mine, true)
  assert.equal(anonymous.slot.ownedByMe, true)
})

test('面板开的桌面第一个 Agent 可认领，ownedByMe 为 true', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  const holder = new DesktopLease({ dir: options.leaseDir })
  await holder.take({ owner: 'host', hostSessionId: 'conv-a' })

  const status = await sessions.status({ touch: false, actor: 'agent-a' })
  assert.equal(status.slot.mine, true)
  assert.equal(status.slot.ownedByMe, true)
})

test('openSession 已开着时回包的 ownedByMe 按发起方计算', async (t) => {
  const sidecar = {
    closed: false,
    sessionId: 7,
    onExit: () => () => {},
    async close() { this.closed = true },
    async status() { return { desktopWidth: 1280, desktopHeight: 800 } },
  }
  const { sessions, options } = await makeSessions(t, ['conv-b'], { sidecar })
  const holder = new DesktopLease({ dir: options.leaseDir })
  const taken = await holder.take({ owner: 'reviewer', hostSessionId: 'conv-b' })

  const foreign = await sessions.openSession({ owner: 'agent-a' })
  assert.equal(foreign.open, true)
  assert.equal(foreign.slot.mine, true)
  assert.equal(foreign.slot.ownedByMe, false)

  await holder.release({ token: taken.token })
  await holder.take({ owner: 'agent-a', hostSessionId: 'conv-b' })
  const owned = await sessions.openSession({ owner: 'agent-a' })
  assert.equal(owned.open, true)
  assert.equal(owned.slot.mine, true)
  assert.equal(owned.slot.ownedByMe, true)
})

test('桌面没开时画中画没有可看目标，mode 跟着设置走', async (t) => {
  const { sessions } = await makeSessions(t)
  sessions.setPreviewMode('web')
  const watch = await sessions.watchState()
  assert.equal(watch.ok, true)
  assert.equal(watch.mode, 'auto')
  assert.deepEqual(watch.targets, [])
})

test('桌面没开时 Agent 开窗被拒，窗口模式不自动出画中画', async (t) => {
  const { sessions } = await makeSessions(t)
  assert.equal(sessions.previewMode, 'client')
  sessions.setPreviewMode('web')
  assert.equal((await sessions.openViewer()).reason, 'session_closed')
  sessions.setPreviewMode('client')
  const denied = await sessions.openViewer()
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'session_closed')
  assert.equal((await sessions.watchState()).mode, 'manual')
  sessions.setPreviewMode('nonsense')
  assert.equal(sessions.previewMode, 'client')
  assert.equal((await sessions.watchState()).mode, 'manual')
})

test('同一个宿主的另一个对话开着时，slot 说得对是哪个对话', async (t) => {
  const { sessions, options } = await makeSessions(t, ['conv-a'])
  // 同进程的第二个租约对象获取到的是同一个 hostId，正是「一个宿主、两个对话」的形状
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

test('窗口模式下 Agent 开观看端会留下面板能读到的请求', async (t) => {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-viewer-request-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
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
  sessions = new SessionManager(stubCtx(), options, { sidecar })

  const denied = await sessions.openViewer()
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'user_required')
  assert.equal(denied.requested, true)
  const status = await sessions.status({ touch: false })
  assert.equal(typeof status.viewerRequest?.at, 'number')
  assert.ok(status.viewerRequest.at > 0)
})

test('接管请求做成请求协助卡片时不再留下面板提示', async (t) => {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-viewer-prompt-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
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
  sessions = new SessionManager(stubCtx(), options, { sidecar })

  const agent = { id: 'root', session: { header: { id: 'root', origin: 'root' } } }
  const pending = sessions.openViewer({ agent, reason: '需要你在页面上登录' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const request = sessions.assistState().requests[0]
  assert.equal(request.mode, 'viewer')
  assert.equal(request.sessionId, 'root')
  assert.equal(request.title, '打开接管窗口')
  assert.equal(request.message, '需要你在页面上登录')
  // 卡片已经请过用户，面板不该再标一次入口
  const status = await sessions.status({ touch: false })
  assert.equal(status.viewerRequest, undefined)
  await sessions.completeAssist({ id: request.id, action: 'skip', sessionId: 'root' })
  const result = await pending
  assert.equal(result.reason, 'user_skipped')
})

test('没有对话可投递卡片时请求退回面板提示', async (t) => {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-viewer-fallback-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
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
  sessions = new SessionManager(stubCtx(), options, { sidecar })

  const result = await sessions.openViewer({ agent: { id: 'root', session: { header: { id: 'root', origin: 'subagent' } } } })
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
  assert.equal(forced.slot.ownedByMe, false)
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

test('key 带非空 modifiers 自动归一为 chord 下发，普通与显式 chord 一致', async (t) => {
  const calls = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      calls.push({ command, params })
      return { ok: true }
    },
  }
  const { sessions, options } = await makeSessions(t, [], { helper })
  // 单测没有启动器：安全桌面状态查询直接不可用，输入继续走 helper
  options.launcherRequest = async () => {
    const error = new Error('launcher unavailable')
    error.code = 'launcher_not_installed'
    throw error
  }

  const normalized = await sessions.input('key', { vk: 65, modifiers: [17] })
  assert.equal(normalized.ok, true)
  assert.deepEqual(calls, [{ command: 'chord', params: { vk: 65, modifiers: [17] } }])

  calls.length = 0
  const reply = await sessions.input('chord', { modifiers: [17], vk: 65 })
  assert.equal(reply.ok, true)
  assert.deepEqual(calls, [{ command: 'chord', params: { modifiers: [17], vk: 65 } }])

  // 高权限路径在单测无启动器：失败也只能是 launcher_not_installed，不再是 use_chord 参数拒绝
  await assert.rejects(
    () => sessions.input('key', { vk: 65, modifiers: [17], elevated: true }),
    (error) => error.code !== 'use_chord',
  )
})

const CLOSE_NODE = { i: 0, tok: 's0:0', d: 0, t: 'Button', n: 'Close', aid: 'Close', r: [0, 0, 10, 10], en: true }
const SAVE_NODE = { i: 1, tok: 's0:1', d: 0, t: 'Button', n: 'Save', aid: 'Save', r: [0, 12, 10, 10], en: true }

function treeReply(snapshot, nodes, query) {
  return {
    ok: true,
    snapshot,
    hwnd: 100,
    pid: 1,
    class: 'App',
    ...(query === undefined ? {} : { query }),
    nodes,
  }
}

test('uiTree 的 query 去掉开头 #，与不带 # 的后续读取共享 since 基线', async (t) => {
  const seen = []
  const replies = [
    treeReply('s1', [CLOSE_NODE], 'Close'),
    treeReply('s2', [CLOSE_NODE, SAVE_NODE], 'Close'),
  ]
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      assert.equal(command, 'ui_tree')
      seen.push(params)
      return replies.shift()
    },
  }
  const { sessions } = await makeSessions(t, [], { helper })

  const first = await sessions.uiTree({ hwnd: 100, query: '#Close' })
  assert.equal(first.snapshot, 's1')
  assert.deepEqual(seen[0], { hwnd: 100, query: 'Close' })

  const second = await sessions.uiTree({ hwnd: 100, query: 'Close', since: 'latest' })
  assert.equal(second.sinceStatus, 'delta')
  assert.equal(second.sinceBase, 's1')
  assert.deepEqual(second.delta, { plus: 1, changed: 0, removed: 0 })
  assert.deepEqual(seen[1], { hwnd: 100, query: 'Close' })
})

test('uiTree 的 query 只有 # 时按空查询发给 helper', async (t) => {
  const seen = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      assert.equal(command, 'ui_tree')
      seen.push(params)
      return treeReply('s1', [CLOSE_NODE])
    },
  }
  const { sessions } = await makeSessions(t, [], { helper })

  const reply = await sessions.uiTree({ hwnd: 100, query: '#' })
  assert.equal(reply.snapshot, 's1')
  assert.deepEqual(seen, [{ hwnd: 100 }])
  assert.equal(reply.sinceStatus, undefined)
})

test('uiClick 的 effect 读取不推进 since 历史，下一次 since:latest 能看到实际变化', async (t) => {
  const replies = [
    treeReply('s1', [CLOSE_NODE]),
    treeReply('s2', [CLOSE_NODE, SAVE_NODE]),
    treeReply('s3', [CLOSE_NODE, SAVE_NODE]),
  ]
  const commands = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      commands.push({ command, params })
      if (command === 'ui_tree') return replies.shift()
      if (command === 'ui_click') return { ok: true, mode: 'click' }
      throw new Error(`unexpected ${command}`)
    },
  }
  const { sessions } = await makeSessions(t, [], { helper })

  const before = await sessions.uiTree({ hwnd: 100 })
  assert.equal(before.snapshot, 's1')

  const click = await sessions.uiClick({ token: 's1:0' })
  assert.equal(click.ok, true)
  assert.equal(click.effect, 'changed')
  assert.deepEqual(commands.map((entry) => entry.command), ['ui_tree', 'ui_click', 'ui_tree'])

  const delta = await sessions.uiTree({ hwnd: 100, since: 'latest' })
  assert.equal(delta.sinceStatus, 'delta')
  assert.equal(delta.sinceBase, 's1')
  assert.deepEqual(delta.delta, { plus: 1, changed: 0, removed: 0 })
  assert.deepEqual(delta.nodes.map((node) => node.delta), ['+'])
})

test('uiTree 默认过滤 offscreen 节点并保留过滤计数，includeOffscreen 时原样转发', async (t) => {
  const offNode = { i: 1, tok: 's1:1', d: 0, t: 'Button', n: '关闭', aid: 'Close', r: [-2147483648, -2147483648, -2147483648, -2147483648], en: true, off: true }
  const replies = [
    treeReply('s1', [CLOSE_NODE, offNode]),
    treeReply('s2', [CLOSE_NODE, offNode]),
  ]
  const seen = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      assert.equal(command, 'ui_tree')
      seen.push(params)
      return replies.shift()
    },
  }
  const { sessions } = await makeSessions(t, [], { helper })

  const filtered = await sessions.uiTree({ hwnd: 100 })
  assert.deepEqual(seen[0], { hwnd: 100 })
  assert.equal(filtered.nodes.length, 1)
  assert.equal(filtered.matched, 1)
  assert.equal(filtered.emitted, 1)
  assert.equal(filtered.filteredOffscreen, 1)

  const all = await sessions.uiTree({ hwnd: 100, includeOffscreen: true, since: 'latest' })
  assert.equal(seen[1].includeOffscreen, 'true')
  assert.equal(all.nodes.length, 2)
  assert.equal(all.sinceStatus, 'full:scope_changed')
  assert.equal(all.filteredOffscreen, undefined)
})

test('uiClick 的 effect 会轮询异步变化并识别节点状态变化', async (t) => {
  const base = { ...CLOSE_NODE, ck: false }
  const toggled = { ...CLOSE_NODE, ck: true }
  const replies = [
    treeReply('s1', [base]),
    treeReply('s2', [base]),
    treeReply('s3', [toggled]),
  ]
  const commands = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      commands.push({ command, params })
      if (command === 'ui_tree') return replies.shift()
      if (command === 'ui_click') return { ok: true, mode: 'click' }
      throw new Error(`unexpected ${command}`)
    },
  }
  const { sessions } = await makeSessions(t, [], { helper }, { uiEffectWaitMs: 300 })

  const before = await sessions.uiTree({ hwnd: 100 })
  assert.equal(before.snapshot, 's1')

  const click = await sessions.uiClick({ token: 's1:0' })
  assert.equal(click.effect, 'changed')
  assert.equal(commands.filter((entry) => entry.command === 'ui_tree').length, 3)
})

test('uiEffectWaitMs 为 0 时 effect 只读一次，没有变化就是 no_change', async (t) => {
  const replies = [treeReply('s1', [CLOSE_NODE]), treeReply('s2', [CLOSE_NODE])]
  const helper = {
    connected: true,
    close() {},
    async request(command) {
      if (command === 'ui_tree') return replies.shift()
      if (command === 'ui_click') return { ok: true, mode: 'click' }
      throw new Error(`unexpected ${command}`)
    },
  }
  const { sessions } = await makeSessions(t, [], { helper }, { uiEffectWaitMs: 0 })
  await sessions.uiTree({ hwnd: 100 })
  const click = await sessions.uiClick({ token: 's1:0' })
  assert.equal(click.effect, 'no_change')
})

test('applyLiveOptions 热更新界面等待：下一次 uiClick 按新等待轮询到变化', async (t) => {
  const base = { ...CLOSE_NODE, ck: false }
  const toggled = { ...CLOSE_NODE, ck: true }
  const replies = [treeReply('s1', [base]), treeReply('s2', [base]), treeReply('s3', [toggled])]
  const commands = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      commands.push({ command, params })
      if (command === 'ui_tree') return replies.shift()
      if (command === 'ui_click') return { ok: true, mode: 'click' }
      throw new Error(`unexpected ${command}`)
    },
  }
  const { sessions, options } = await makeSessions(t, [], { helper }, { uiEffectWaitMs: 0 })
  sessions.applyLiveOptions({ ...options, uiEffectWaitMs: 300 })
  await sessions.uiTree({ hwnd: 100 })
  const click = await sessions.uiClick({ token: 's1:0' })
  assert.equal(click.effect, 'changed')
  assert.equal(commands.filter((entry) => entry.command === 'ui_tree').length, 3)
})

test('openSession 桌面服务连不上时回滚侧车、名额与租约', async (t) => {
  const proto = ChildSessionCtl.prototype
  const original = { status: proto.status, token: proto.token, logoff: proto.logoff }
  proto.status = async () => ({ ok: true, enabled: true, childSessionId: 0, enumerated: null })
  proto.token = async () => ({})
  proto.logoff = async () => ({ ok: true, loggedOff: true, skipped: false })
  t.after(() => {
    proto.status = original.status
    proto.token = original.token
    proto.logoff = original.logoff
  })
  const created = []
  const createSidecar = () => {
    const sidecar = {
      closed: false,
      sessionId: 5,
      onExit: () => () => {},
      async start() { return { port: 1234, sessionId: 5 } },
      async status() { return { desktopWidth: 1280, desktopHeight: 800, width: 1, frames: 1 } },
      async close() { this.closed = true },
    }
    created.push(sidecar)
    return sidecar
  }
  const { sessions } = await makeSessions(t, [], {
    createSidecar,
    run: async () => ({ stdout: '' }),
    spawnHelper: async () => undefined,
  }, {
    passwordMode: 'none',
    helperOpenWaitMs: 10,
    firstFrameWaitMs: 0,
    sessionHud: false,
    slotWaitMs: 0,
  })

  await assert.rejects(
    () => sessions.openSession({ owner: 'agent-a' }),
    (error) => error.code === 'helper_unavailable' && /本次打开已回滚/.test(error.message),
  )
  assert.equal(sessions.open, false)
  assert.equal(created.length, 1)
  assert.equal(created[0].closed, true)
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.equal(status.slot.mine, false)
  assert.equal(status.slot.owner, undefined)
  assert.equal(status.slot.token, undefined)
})

test('applyLiveOptions 热更新 windowAutoPark 与 sessionHud：下次打开桌面按新值建侧车与 helper', async (t) => {
  const proto = ChildSessionCtl.prototype
  const original = { status: proto.status, token: proto.token, logoff: proto.logoff }
  proto.status = async () => ({ ok: true, enabled: true, childSessionId: 0, enumerated: null })
  proto.token = async () => ({})
  proto.logoff = async () => ({ ok: true, loggedOff: true, skipped: false })
  t.after(() => {
    proto.status = original.status
    proto.token = original.token
    proto.logoff = original.logoff
  })
  const seenOptions = []
  const createSidecar = (ctx, options) => {
    seenOptions.push(options)
    return {
      closed: false,
      sessionId: 5,
      onExit: () => () => {},
      async start() { return { port: 1234, sessionId: 5 } },
      async status() { return { desktopWidth: 1280, desktopHeight: 800, width: 1, frames: 1 } },
      async close() { this.closed = true },
    }
  }
  const runCalls = []
  const { sessions, options } = await makeSessions(t, [], {
    createSidecar,
    run: async (command, args) => { runCalls.push([command, args]); return { stdout: '' } },
    spawnHelper: async () => undefined,
  }, {
    passwordMode: 'none',
    helperOpenWaitMs: 10,
    firstFrameWaitMs: 0,
    sessionHud: true,
    windowAutoPark: true,
    slotWaitMs: 0,
    sessionAttempts: 1,
  })

  sessions.applyLiveOptions({ ...options, windowAutoPark: false, sessionHud: false })
  await assert.rejects(
    () => sessions.openSession({ owner: 'agent-a' }),
    (error) => error.code === 'helper_unavailable',
  )

  assert.equal(seenOptions.length, 1)
  assert.equal(seenOptions[0].windowAutoPark, false, '下一次打开桌面按新值传 --window-auto-park')
  assert.equal(seenOptions[0].sessionHud, false, '下一次打开桌面按新值决定是否推状态牌')
  const reg = runCalls.find(([command, args]) => command === 'reg' && args.includes('add'))
  assert.ok(reg, '应写登录项')
  const commandLine = reg[1][reg[1].indexOf('/d') + 1]
  assert.ok(commandLine.includes('--badge 0'), `登录项参数应带 --badge 0：${commandLine}`)
})

test('openSession 侧车启动超时后回滚并释放租约', async (t) => {
  const proto = ChildSessionCtl.prototype
  const original = { status: proto.status, token: proto.token, logoff: proto.logoff }
  proto.status = async () => ({ ok: true, enabled: true, childSessionId: 0, enumerated: null })
  proto.token = async () => ({})
  const logoffCalls = []
  proto.logoff = async (request) => {
    logoffCalls.push(request)
    return { ok: true, loggedOff: true, skipped: false }
  }
  t.after(() => {
    proto.status = original.status
    proto.token = original.token
    proto.logoff = original.logoff
  })
  const created = []
  const createSidecar = () => {
    const sidecar = {
      closed: false,
      sessionId: 0,
      onExit: () => () => {},
      async start() {
        // 超时后侧车才报出会话号：回滚必须用它注销
        this.sessionId = 10
        throw new Error('侧车未在 60000ms 内就绪')
      },
      async status() { return {} },
      async close() { this.closed = true },
    }
    created.push(sidecar)
    return sidecar
  }
  const { sessions } = await makeSessions(t, [], {
    createSidecar,
    run: async () => ({ stdout: '' }),
    spawnHelper: async () => undefined,
  }, {
    passwordMode: 'none',
    helperOpenWaitMs: 10,
    firstFrameWaitMs: 0,
    sessionHud: false,
    slotWaitMs: 0,
    sessionAttempts: 1,
  })

  await assert.rejects(() => sessions.openSession({ owner: 'agent-a' }), /侧车未在 60000ms 内就绪/)
  assert.equal(sessions.open, false)
  assert.ok(created.length >= 1)
  assert.ok(created.every((sidecar) => sidecar.closed === true))
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.equal(status.slot.mine, false)
  assert.equal(status.slot.token, undefined)
  assert.ok(logoffCalls.some((request) => request.expect === 10), '回滚应按迟到会话号注销')
})

test('closeSession 侧车关闭失败仍按已关闭收尾并释放租约', async (t) => {
  const proto = ChildSessionCtl.prototype
  const original = { status: proto.status, token: proto.token, logoff: proto.logoff }
  proto.status = async () => ({ ok: true, enabled: true, childSessionId: 0, enumerated: null })
  proto.token = async () => ({ il: 'Medium', elevated: false })
  const logoffCalls = []
  proto.logoff = async (request) => {
    logoffCalls.push(request)
    return { ok: true, loggedOff: true, skipped: false }
  }
  t.after(() => {
    proto.status = original.status
    proto.token = original.token
    proto.logoff = original.logoff
  })

  const sidecar = {
    closed: false,
    sessionId: 7,
    onExit: () => () => {},
    async start() { return { port: 1234, sessionId: 7 } },
    async status() { return { desktopWidth: 1280, desktopHeight: 800, width: 1, frames: 1 } },
    async close() { throw new Error('侧车关闭失败') },
  }
  const helper = { connected: true, close() {}, async request() { return {} } }
  const stream = {
    pid: 12345,
    alive: true,
    stats: () => ({ alive: true }),
    async open() {},
    async close() {},
  }
  const { sessions, options } = await makeSessions(t, [], {
    createSidecar: () => sidecar,
    createStream: () => stream,
    launchStream: async () => ({ pid: stream.pid }),
    helper,
    run: async () => ({ stdout: '' }),
    spawnHelper: async () => undefined,
  }, {
    passwordMode: 'none',
    keepRunWhenClosed: true,
    sessionHud: false,
    firstFrameWaitMs: 0,
    slotWaitMs: 0,
    sessionAttempts: 1,
    streamPath: join(tmpdir(), 'pcwork-missing-stream.exe'),
    streamProbeMs: 1,
  })

  await sessions.openSession({ owner: 'agent-a' })
  assert.equal(sessions.open, true)
  const observer = new DesktopLease({ dir: options.leaseDir })
  assert.equal((await observer.snapshot()).holder.owner, 'agent-a')

  await assert.rejects(() => sessions.closeSession(), /侧车关闭失败/)

  assert.equal(sessions.open, false)
  const closed = await observer.snapshot()
  assert.equal(closed.holder, null)
  assert.equal(closed.lastClose.by, 'agent')
  assert.ok(logoffCalls.some((request) => request.expect === 7))
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
  assert.equal(status.closing, undefined)
})

test('uiClick 把 expand/collapse/scrollIntoView 等 gesture 原样传给 helper 的 ui_click', async (t) => {
  const seen = []
  const helper = {
    connected: true,
    close() {},
    async request(command, params) {
      if (command === 'ui_click') {
        seen.push(params)
        return { ok: true, mode: params.gesture ?? 'click', gesture: params.gesture }
      }
      if (command === 'ui_tree') return treeReply('s1', [CLOSE_NODE])
      throw new Error(`unexpected ${command}`)
    },
  }
  const { sessions } = await makeSessions(t, [], { helper }, { uiEffectWaitMs: 0 })
  for (const gesture of ['expand', 'collapse', 'scrollIntoView', 'restore']) {
    await sessions.uiClick({ token: 's1:0', gesture })
  }
  assert.deepEqual(seen.map((entry) => entry.gesture), ['expand', 'collapse', 'scrollIntoView', 'restore'])
})

test('hasUnreadableElements 的部分树不当增量基线，也不把没读到的兄弟误报成删除', async (t) => {
  const partialNodes = [CLOSE_NODE]
  const replies = [
    treeReply('s1', [CLOSE_NODE, SAVE_NODE]),
    { ...treeReply('s2', partialNodes), hasUnreadableElements: true, complete: false },
    { ...treeReply('s3', partialNodes), hasUnreadableElements: true, complete: false },
    treeReply('s4', [CLOSE_NODE, SAVE_NODE]),
  ]
  const helper = {
    connected: true,
    close() {},
    async request(command) {
      assert.equal(command, 'ui_tree')
      return replies.shift()
    },
  }
  const { sessions } = await makeSessions(t, [], { helper })

  const base = await sessions.uiTree({ hwnd: 100 })
  assert.equal(base.snapshot, 's1')
  const partial1 = await sessions.uiTree({ hwnd: 100, since: 'latest' })
  assert.equal(partial1.sinceStatus, 'full:unreadable')
  assert.equal(partial1.delta, undefined, '部分树不与完整基线做删除差集')
  const partial2 = await sessions.uiTree({ hwnd: 100, since: 'latest' })
  assert.equal(partial2.sinceStatus, 'full:unreadable', '部分树没有覆盖增量基线，第二次仍因部分树退全量')
  assert.equal(partial2.nodes.length, 1)
  const next = await sessions.uiTree({ hwnd: 100, since: 'latest' })
  assert.equal(next.sinceStatus, 'delta')
  assert.deepEqual(next.delta, { plus: 0, changed: 0, removed: 0 }, '基线仍是完整 s1，完整 s4 对比不出误删')
})
