// 高完整性窗口：目标进程比 broker 高一级时，插件走一次 UAC 起 High 的 broker，命令改投它。
// 这里全部用脚本化的假客户端与假 spawn，真 UAC 只在真机脚本里点。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopBackend } from '../lib/desktop.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

const HIGH_PIPE = 'pcwork-desktop-high'

/** broker 回的「目标比我高」：插件据此决定提权。 */
function needsElevation() {
  return {
    ok: false,
    reason: 'blocked',
    needsElevation: true,
    targetIl: 'high',
    detail: '目标进程在 high，本进程是 medium；要碰它得先起提权代理',
  }
}

/**
 * 两个 broker 共用一台假管道：pipe 名决定是哪个角色，state 决定固定管道上有没有进程。
 * 全部方法即时返回，所以测试里不会真等超时。
 */
function fakeClient(state, script, calls) {
  const client = {
    connected: false,
    pipe: '',
    async open(pipe) {
      if (pipe === HIGH_PIPE && state.highDown) throw new Error(`连不上 ${pipe}`)
      client.pipe = pipe
      client.connected = true
    },
    async request(command, extra = {}) {
      const role = client.pipe === HIGH_PIPE ? 'high' : 'medium'
      calls.push({ role, command, extra })
      const handler = script[`${role}:${command}`]
      return handler === undefined ? { ok: true } : handler(extra)
    },
    close() { client.connected = false },
  }
  return client
}

/**
 * @param {{ refuseHigh?: boolean, pingBuild?: (n: number) => string, spawnLog?: object[] }} options
 *   refuseHigh 固定管道上有没有进程；pingBuild 提权代理回的二进制指纹
 */
function harness(t, options = {}) {
  let backend
  const dir = makeTempDirSync(t, 'pcwork-elevate-', { beforeCleanup: async () => { backend?.close() } })
  const calls = []
  const state = {
    // 固定管道默认空着：第一次撞上高 IL 目标就该真提权
    highDown: options.refuseHigh ?? true,
    build: '',
    pings: 0,
    pingBuild: options.pingBuild ?? (() => state.build),
  }
  const script = {
    'medium:ping': () => ({ ok: true, il: 'Medium(8192)', session: 1, build: state.build }),
    'medium:windows': () => ({ ok: true, windows: [], count: 0 }),
    'medium:lease': (extra) => ({ ok: true, hwnd: extra.hwnd, pid: 1 }),
    'medium:capture': () => needsElevation(),
    'medium:act': () => needsElevation(),
    'medium:release': () => ({ ok: true }),
    'medium:elevate': (extra) => {
      if (options.elevateReply !== undefined) return options.elevateReply
      state.highDown = false
      return { ok: true, started: true, pipe: extra.pipe }
    },
    'high:ping': () => {
      state.pings += 1
      return { ok: true, il: 'High(12288)', session: 1, build: state.pingBuild(state.pings) }
    },
    'high:capture': () => ({
      ok: true,
      lane: 'wgc',
      path: 'shot.png',
      hwnd: 777,
      size: [100, 50],
      origin: [0, 0],
      clientOrigin: [10, 20],
      clientSize: [100, 50],
      dpiScale: '1',
      captureStatus: 'ok',
      ms: 4,
    }),
    'high:lease': (extra) => ({ ok: true, hwnd: extra.hwnd, pid: 1 }),
    'high:act': () => ({ ok: true, lane: 'automation' }),
    'high:tree': () => ({ ok: true, route: 'uia', elements: [], truncated: false }),
    'high:shutdown': () => {
      state.highDown = true
      return { ok: true }
    },
  }
  const child = { on() {}, unref() {}, kill() {} }
  backend = new DesktopBackend({
    nativeDir: dir,
    mainDesktopHud: options.mainDesktopHud ?? false,
    mainDesktopElevate: options.elevate,
    brokerClient: () => fakeClient(state, script, calls),
    spawnBroker: (exe, argv) => {
      options.spawnLog?.push({ exe, argv })
      const at = argv.indexOf('--build')
      if (at >= 0) state.build = argv[at + 1]
      return child
    },
  }, undefined)
  return { backend, calls, state }
}

test('撞上高完整性窗口：先让 Medium 撤租约，再由它起提权代理，最后在新 broker 上重放抓帧', async (t) => {
  const { backend, calls } = harness(t)
  const shot = await backend.run('snapshot', { hwnd: 777, allowElevate: true })

  assert.equal(shot.hwnd, 777)
  assert.equal(shot.width, 100)
  assert.equal(backend.status.elevated, true)
  assert.deepEqual(
    calls.map((call) => `${call.role}:${call.command}`),
    ['medium:ping', 'medium:capture', 'medium:release', 'medium:elevate', 'high:ping', 'high:capture', 'high:lease'],
  )
})

test('拉 UAC 之前先询问：没有 allowElevate 就回 needs_confirmation，一步都不往提权的路上走', async (t) => {
  const { backend, calls } = harness(t)
  await assert.rejects(
    () => backend.run('snapshot', { hwnd: 777 }),
    (error) => error.code === 'needs_confirmation'
      && error.risk?.category === 'elevate'
      && /allowElevate/.test(error.message),
  )
  assert.deepEqual(calls.map((call) => `${call.role}:${call.command}`), ['medium:ping', 'medium:capture'])
})

test('代理起来之后不再问：第二次抓帧不带 allowElevate 也照走', async (t) => {
  const { backend, calls } = harness(t)
  await backend.run('snapshot', { hwnd: 777, allowElevate: true })
  const before = calls.length

  const shot = await backend.run('snapshot', { hwnd: 777 })

  assert.equal(shot.width, 100)
  assert.equal(calls.slice(before).some((call) => call.command === 'elevate'), false)
})

test('变更类动作不重放：提权之后回 blocked，让用户重新看一眼再动手', async (t) => {
  const { backend, calls } = harness(t)
  // uiProbe 在 Medium 上立租约，好让后面的动作过「先观测」这道判
  await backend.run('uiProbe', { hwnd: 777 })

  await assert.rejects(
    () => backend.run('click', { x: 1, y: 1, allowTakeover: true, allowElevate: true }),
    (error) => error.code === 'blocked' && /没有重放/.test(error.message),
  )
  assert.equal(calls.filter((call) => call.command === 'act').length, 1)
  assert.equal(backend.status.elevated, true)
})

test('UAC 被用户点掉：把 broker 那句 blocked 原样透出来', async (t) => {
  const { backend, calls } = harness(t, {
    elevateReply: { ok: false, reason: 'blocked', detail: 'UAC 被取消（用户点了「否」，或这个账户不是管理员）' },
  })
  await assert.rejects(
    () => backend.run('snapshot', { hwnd: 777, allowElevate: true }),
    (error) => error.code === 'blocked' && /UAC 被取消/.test(error.message),
  )
  assert.equal(calls.some((call) => call.command === 'elevate'), true)
})

test('固定管道上是同一版二进制：直接复用，不再打扰用户去点 UAC', async (t) => {
  const { backend, calls } = harness(t, { refuseHigh: false })
  await backend.run('snapshot', { hwnd: 777, allowElevate: true })

  assert.equal(calls.some((call) => call.command === 'elevate'), false)
  assert.deepEqual(
    calls.map((call) => `${call.role}:${call.command}`),
    ['medium:ping', 'medium:capture', 'high:ping', 'high:capture', 'high:lease'],
  )
})

test('固定管道上跑的是旧二进制：先让它退位，再起新的', async (t) => {
  const { backend, calls } = harness(t, {
    refuseHigh: false,
    // 第一次 ping 回旧指纹，让复用判定失败
    pingBuild: (n) => (n === 1 ? 'old-build' : 'new-build'),
  })
  await backend.run('snapshot', { hwnd: 777, allowElevate: true })

  const names = calls.map((call) => `${call.role}:${call.command}`)
  assert.ok(names.includes('high:shutdown'))
  assert.ok(names.indexOf('high:shutdown') < names.indexOf('medium:elevate'))
  assert.equal(names.at(-1), 'high:lease')
})

test('mainDesktopElevate: false：不尝试提权，直接说这条路关着', async (t) => {
  const { backend, calls } = harness(t, { elevate: false })
  await assert.rejects(
    () => backend.run('snapshot', { hwnd: 777, allowElevate: true }),
    (error) => error.code === 'blocked' && /mainDesktopElevate/.test(error.message),
  )
  assert.equal(calls.some((call) => call.command === 'elevate'), false)
})

test('起 Medium 时把二进制指纹与身份标签传给 broker', async (t) => {
  const spawnLog = []
  const { backend } = harness(t, { spawnLog })
  await backend.run('uiProbe', {})

  assert.equal(spawnLog.length, 1)
  const { argv } = spawnLog[0]
  assert.ok(argv.includes('--build'))
  assert.deepEqual(argv.slice(argv.indexOf('--tag'), argv.indexOf('--tag') + 2), ['--tag', 'medium'])
  assert.ok(argv.includes('--hud'))
})

test('updateOptions 热更新主桌面开关：提权关闭立即生效，HUD 下次起 broker 生效', async (t) => {
  const { backend, calls } = harness(t)
  backend.updateOptions({ mainDesktopElevate: false })
  await assert.rejects(
    () => backend.run('snapshot', { hwnd: 777, allowElevate: true }),
    (error) => error.code === 'blocked' && /mainDesktopElevate/.test(error.message),
  )
  assert.equal(calls.some((call) => call.command === 'elevate'), false)

  backend.updateOptions({ mainDesktopElevate: true })
  const shot = await backend.run('snapshot', { hwnd: 777, allowElevate: true })
  assert.equal(shot.hwnd, 777)

  const spawnLog = []
  const hud = harness(t, { mainDesktopHud: true, spawnLog })
  hud.backend.updateOptions({ mainDesktopHud: false })
  await hud.backend.run('uiProbe', {})
  assert.equal(spawnLog.length, 1)
  const { argv } = spawnLog[0]
  assert.deepEqual(argv.slice(argv.indexOf('--hud'), argv.indexOf('--hud') + 2), ['--hud', '0'])
})
