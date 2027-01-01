// 安全桌面桥的宿主侧逻辑：按会话的状态判定、帧缓存、输入结果回读都不依赖真实 UAC。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SecureDesktop, securePage } from '../lib/secure-desktop.js'
import { makeTempDir } from '../test-support/temp-dir.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

async function makeBridge(t, request) {
  let bridge
  const stateDir = await makeTempDir(t, 'pcwork-secure-', {
    beforeCleanup: async () => { await bridge?.dispose() },
  })
  const snapshotDir = join(stateDir, 'snapshots')
  const calls = []
  bridge = new SecureDesktop({ logger }, {
    stateDir,
    snapshotDir,
    launcherRequest: async (payload, timeoutMs) => {
      calls.push({ payload, timeoutMs })
      return await request(payload, stateDir)
    },
  })
  return { bridge, stateDir, snapshotDir, calls }
}

async function writeSessionStatus(stateDir, session, patch) {
  const dir = join(stateDir, 'secure-desktop', `s${session}`)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'status.json'), JSON.stringify({ active: true, session, width: 1920, height: 1080, seq: 7, updated: Date.now(), ...patch }))
  return dir
}

const armed = (sessions = [1]) => ({ ok: true, armed: true, active: true, helpers: sessions.map((session) => ({ session, pid: 100 + session })) })

test('状态要求启动器活动且状态文件新鲜', async (t) => {
  const { bridge, stateDir } = await makeBridge(t, async () => armed())
  bridge.noteSession(1)

  const updated = Date.now()
  await writeSessionStatus(stateDir, 1, { updated })
  const state = await bridge.state()
  assert.equal(state.available, true)
  assert.equal(state.armed, true)
  assert.equal(state.active, true)
  assert.equal(state.session, 1)
  assert.equal(state.width, 1920)
  assert.equal(state.height, 1080)
  assert.equal(state.seq, 7)
  assert.equal(state.updated, updated)

  await writeSessionStatus(stateDir, 1, { seq: 8, updated: Date.now() - 5000 })
  const stale = await bridge.state()
  assert.equal(stale.active, false)
  assert.equal(stale.width, undefined)
})

test('安全桌面刚活动过时 force 跳过缓存重读启动器', async (t) => {
  let helpers = [3]
  const { bridge, stateDir, calls } = await makeBridge(t, async () => ({
    ok: true,
    armed: true,
    active: true,
    helpers: helpers.map((session) => ({ session, pid: 100 + session })),
  }))
  bridge.noteSession(3)
  await writeSessionStatus(stateDir, 3, { updated: Date.now() })
  assert.equal(bridge.recentlyActive(), false, '还没看到过活动状态')
  assert.equal((await bridge.state()).active, true)
  assert.equal(bridge.recentlyActive(), true)

  // 启动器在 helper 重启的空档回一次空列表：缓存期内普通查询沿用旧答案，force 才重读
  helpers = []
  assert.equal((await bridge.state({ force: true })).active, false)
  const queried = calls.filter((call) => call.payload.op === 'secure-status').length
  await bridge.state()
  assert.equal(calls.filter((call) => call.payload.op === 'secure-status').length, queried, '缓存期内不重复查询')
  helpers = [3]
  assert.equal((await bridge.state({ force: true })).active, true)
})

test('装载时把调用方报告的会话一并交给启动器', async (t) => {
  const { bridge, calls } = await makeBridge(t, async () => armed())
  bridge.noteSession(19)
  bridge.noteSession(19)
  await bridge.state()
  const arm = calls.find((call) => call.payload.op === 'secure-arm')
  assert.equal(arm.payload.sessions, '19')
  const status = calls.find((call) => call.payload.op === 'secure-status')
  assert.equal(status.payload.token, arm.payload.token)
  // 同一份会话集合只装载一次
  await bridge.state()
  assert.equal(calls.filter((call) => call.payload.op === 'secure-arm').length, 1)
})

test('预览面只认虚拟桌面自己的会话，控制台会话的 UAC 不代点', async (t) => {
  const { bridge, stateDir } = await makeBridge(t, async () => armed([1, 19]))
  // 控制台的心跳更新：如果不按会话过滤，就会把用户主桌面的同意窗口顶上来
  await writeSessionStatus(stateDir, 1, { updated: Date.now() })
  await writeSessionStatus(stateDir, 19, { updated: Date.now() - 400 })
  bridge.noteSession(19)
  const state = await bridge.state()
  assert.equal(state.active, true)
  assert.equal(state.session, 19)
})

test('还没报上子会话时不激活控制台的安全桌面', async (t) => {
  const { bridge, stateDir } = await makeBridge(t, async () => armed([1, 19]))
  await writeSessionStatus(stateDir, 1, { updated: Date.now() - 400 })
  await writeSessionStatus(stateDir, 19, { updated: Date.now() })
  const state = await bridge.state()
  assert.equal(state.active, false)
  assert.equal(state.session, undefined)
  assert.deepEqual(state.sessions, [1, 19])
})

test('启动器不可用时降级为 available=false，不抛错', async (t) => {
  const { bridge } = await makeBridge(t, async () => { throw new Error('没有安装') })
  const state = await bridge.state()
  assert.equal(state.available, false)
  assert.equal(state.active, false)
  assert.match(state.error, /没有安装/)
  assert.equal(await bridge.frame(), null)
})

test('帧按 seq 缓存，快照写入 snapshotDir', async (t) => {
  const { bridge, stateDir, snapshotDir } = await makeBridge(t, async (payload) => {
    if (payload.op === 'secure-arm' || payload.op === 'secure-status') return armed()
    return { ok: true }
  })
  bridge.noteSession(1)
  const dir = await writeSessionStatus(stateDir, 1, { width: 800, height: 600, seq: 1 })
  await writeFile(join(dir, 'frame.jpg'), Buffer.from([0xff, 0xd8, 0x01]))

  const first = await bridge.frame()
  assert.deepEqual([...first], [0xff, 0xd8, 0x01])
  // seq 没变说明解析器还没换帧，即使 mtime 变了也不能返回新内容
  await writeFile(join(dir, 'frame.jpg'), Buffer.from([0xff, 0xd8, 0x02]))
  assert.deepEqual([...(await bridge.frame())], [0xff, 0xd8, 0x01])
  await writeSessionStatus(stateDir, 1, { width: 800, height: 600, seq: 2 })
  const shot = await bridge.shot()
  assert.match(shot.path, /secure_\d+\.jpg$/)
  assert.equal(shot.width, 800)
  assert.equal(shot.session, 1)
  assert.deepEqual([...(await readFile(shot.path))], [0xff, 0xd8, 0x02])
  assert.ok(snapshotDir.length > 0)
})

test('抓帧失败时仍算活动状态，failed 透出给预览面', async (t) => {
  const { bridge, stateDir } = await makeBridge(t, async () => armed())
  bridge.noteSession(1)
  await writeSessionStatus(stateDir, 1, { failed: true, error: 'capture_failed', failures: 5, updated: Date.now() })
  const state = await bridge.state()
  assert.equal(state.active, true)
  assert.equal(state.failed, true)
  assert.equal(state.error, 'capture_failed')

  // 抓帧调用卡住时心跳会过期，failed 仍要显示失败而不是把覆盖层隐藏
  await writeSessionStatus(stateDir, 1, { failed: true, error: 'capture_failed', failures: 6, updated: Date.now() - 5000 })
  const stale = await bridge.state()
  assert.equal(stale.active, true)
  assert.equal(stale.failed, true)
})

test('输入在结果文件出现后才返回，超时报 secure_input_timeout', async (t) => {
  let id = 0
  const { bridge, stateDir } = await makeBridge(t, async (payload) => {
    if (payload.op === 'secure-arm' || payload.op === 'secure-status') return armed([19])
    if (payload.op === 'secure-input') {
      id += 1
      const dir = await writeSessionStatus(stateDir, 19, { width: 640, height: 480, seq: 2 })
      if (payload.cmd === 'type') {
        await writeFile(join(dir, `input-res-${String(id).padStart(8, '0')}.json`), JSON.stringify({ ok: true, id, length: 4 }))
      }
      return { ok: true, id, session: 19 }
    }
    return { ok: true }
  })
  bridge.noteSession(19)
  await writeSessionStatus(stateDir, 19, { width: 640, height: 480, seq: 2 })

  const reply = await bridge.input({ cmd: 'type', text: 'abcd' })
  assert.deepEqual(reply, { ok: true, id: 1, length: 4 })

  await assert.rejects(
    bridge.input({ cmd: 'click', x: 1, y: 2 }, 120),
    (error) => error.code === 'secure_input_timeout',
  )
})

test('状态查询失败时保留上一次的装载状态', async (t) => {
  let failing = false
  const { bridge, stateDir } = await makeBridge(t, async (payload) => {
    if (payload.op === 'secure-status' && failing) {
      const error = new Error('启动器在 2500ms 内没有应答')
      error.code = 'launcher_timeout'
      throw error
    }
    return armed()
  })
  bridge.noteSession(1)
  await writeSessionStatus(stateDir, 1, { updated: Date.now() })
  assert.equal((await bridge.state()).active, true)

  failing = true
  // 放过状态缓存的有效期，逼下一次查询真的失败
  await new Promise((resolve) => setTimeout(resolve, 1300))
  await writeSessionStatus(stateDir, 1, { updated: Date.now() })
  const state = await bridge.state()
  assert.equal(state.available, true)
  assert.equal(state.armed, true)
  assert.equal(state.active, true)
})

test('helper 回了 ok:false 时按失败返回，不当成已生效', async (t) => {
  const { bridge, stateDir } = await makeBridge(t, async (payload) => {
    if (payload.op === 'secure-input') {
      const dir = await writeSessionStatus(stateDir, 19, { seq: 3 })
      await writeFile(join(dir, 'input-res-00000001.json'), JSON.stringify({ ok: false, error: 'move_failed' }))
      return { ok: true, id: 1, session: 19 }
    }
    return armed([19])
  })
  bridge.noteSession(19)
  await writeSessionStatus(stateDir, 19, { seq: 3 })
  await assert.rejects(
    bridge.input({ cmd: 'click', x: 5, y: 6 }),
    (error) => error.code === 'move_failed',
  )
})

test('安全桌面页把输入失败显示出来', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /body\.ok === false/)
  assert.match(html, /输入没有生效/)
})

test('安全桌面页把对象错误转成可读文字', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /function describe\(value\)/)
  assert.match(html, /throw new Error\(describe\(reason\)\)/)
})

test('安全桌面页在抓帧失败时显示重试而不是等待', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /画面抓取失败/)
  assert.match(html, /state && state\.failed/)
})

test('安全桌面页把抓帧失败状态一并发给父页', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /failed: state\.failed === true/)
})

test('安全桌面页把指针移动节流后送给 helper', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /addEventListener\('pointermove'/)
  assert.match(html, /send\(\{ cmd: 'move', x: at\.x, y: at\.y \}\)/)
  assert.match(html, /now - lastMoveAt < 50/)
})

test('状态查询卡住时按不在安全桌面放行', async (t) => {
  const { bridge } = await makeBridge(t, () => new Promise(() => {}))
  bridge.noteSession(1)
  // stateWithin 的超时定时器是 unref 的，Node 22 下测试进程没有其他句柄，事件循环会先清空。
  const hold = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(hold))
  const started = Date.now()
  const state = await bridge.stateWithin(120)
  assert.equal(state.active, false)
  assert.ok(Date.now() - started < 1000, '不应等到启动器超时')
})

test('dispose 带 token 停止启动器侧桥', async (t) => {
  const { bridge, calls } = await makeBridge(t, async () => armed())
  await bridge.state()
  await bridge.dispose()
  const stop = calls.find((call) => call.payload.op === 'secure-stop')
  assert.equal(stop.payload.token, calls.find((call) => call.payload.op === 'secure-arm').payload.token)
})

test('dispose 不等待进行中的装载，装载落地后补停且只停一次', async (t) => {
  let releaseArm
  let armStarted
  const gate = new Promise((resolve) => { releaseArm = resolve })
  const started = new Promise((resolve) => { armStarted = resolve })
  const { bridge, calls } = await makeBridge(t, async (payload) => {
    if (payload.op === 'secure-arm') {
      armStarted()
      await gate
    }
    return armed()
  })
  bridge.noteSession(1)
  const warming = bridge.warm()
  await started
  const first = bridge.dispose()
  const second = bridge.dispose()
  await Promise.all([first, second])
  assert.equal(calls.filter((call) => call.payload.op === 'secure-stop').length, 0)
  releaseArm()
  await warming
  assert.equal(calls.filter((call) => call.payload.op === 'secure-arm').length, 1)
  assert.equal(calls.filter((call) => call.payload.op === 'secure-stop').length, 1)
  assert.equal((await bridge.state()).available, false)
  assert.equal(calls.filter((call) => call.payload.op === 'secure-arm').length, 1)
})

test('安全桌面页只按父页面 hello 给出的 origin 回包', () => {
  const html = securePage({ apiRoute: '/pcwork/api' })
  assert.match(html, /pcwork-secure/)
  assert.match(html, /pcwork-secure-hello/)
  assert.match(html, /parentOrigin/)
  assert.match(html, /event\.origin/)
  assert.match(html, /var apiRoute = "\/pcwork\/api"/)
  assert.match(html, /apiRoute \+ '\/secure\/input'/)
  assert.doesNotMatch(html, /'\*'/)
})
