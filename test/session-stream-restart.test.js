// R7：WGC 尺寸变化会让流进程退出，已有观看端不能一直断流。onExit 负责有限次退避重建，
// 主动停流（换编码器、关会话）不进入重建。真机尺寸变化由 test:live 覆盖，这里用假流锁定路径与上限。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

const SESSION_ID = 7001
const FAKE_PID = 999999999

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessions: { get: () => undefined },
    get: () => undefined,
  }
}

function fakeSidecar(sessionId = SESSION_ID) {
  const handlers = new Set()
  return {
    closed: false,
    sessionId,
    onExit(handler) {
      handlers.add(handler)
      return () => { handlers.delete(handler) }
    },
    async close() {
      this.closed = true
    },
    async status() { return {} },
  }
}

async function makeOptions(t, { beforeCleanup } = {}) {
  const stateDir = await makeTempDir(t, 'pcwork-stream-restart-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'stream-restart-test',
    // 探测与编码器都落到不存在的文件上，测试不碰真实流进程
    streamName: 'pcwork-stream-test-missing.exe',
    streamProbeMs: 10,
    ffmpegPath: join(stateDir, 'ffmpeg-missing.exe'),
  }))
}

/** 与 PreviewStream 的 open/close/alive/stats 接口一致；exit 模拟进程自己退出（不是 close） */
class FakeStream {
  constructor(index, params) {
    this.pid = FAKE_PID + index
    this.alive = false
    this.closed = false
    this.params = params
  }

  get subscribers() { return 0 }

  async open() {
    this.alive = true
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.alive = false
    this.params.onExit?.(new Error('预览流已停止'), { code: 'stream_closed' })
  }

  exit(error = new Error('流进程已退出')) {
    this.alive = false
    this.params.onExit?.(error, { code: 'stream_closed' })
  }

  stats() {
    return { alive: this.alive, pid: this.pid }
  }
}

function attachPreviewStream(sessions) {
  sessions.attachPreviewStream(
    { url: 'http://pcwork.invalid/watch' },
    { end() {}, destroy() {} },
    Buffer.alloc(0),
  )
}

async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('等待条件超时')
}

async function makeSessions(t, overrides = {}) {
  let sessions
  const options = await makeOptions(t, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const sidecar = fakeSidecar()
  sessions = new SessionManager(stubCtx(), options, {
    sidecar,
    streamRestartBackoffMs: 10,
    ...overrides,
  })
  return { sessions, sidecar }
}

async function streamOf(sessions) {
  return (await sessions.status({ touch: false })).stream
}

test('流进程意外退出后重建一次，观看端恢复', async (t) => {
  const streams = []
  const launches = []
  const { sessions } = await makeSessions(t, {
    createStream: (params) => {
      const stream = new FakeStream(streams.length, params)
      streams.push(stream)
      return stream
    },
    launchStream: async () => {
      launches.push(1)
      return { pid: FAKE_PID }
    },
  })
  attachPreviewStream(sessions)
  await until(() => streams.length === 1 && streams[0].alive)
  streams[0].exit(new Error('尺寸变化后流进程退出'))
  await until(() => streams.length === 2 && streams[1].alive)
  assert.equal((await streamOf(sessions)).error, undefined)
  assert.equal(launches.length, 2)
  assert.equal(streams[0].closed, false, '意外退出不走 close，重建由 onExit 触发')
})

test('重启连续失败 5 次后停止，并记录流错误', async (t) => {
  const streams = []
  const launches = []
  const { sessions } = await makeSessions(t, {
    createStream: (params) => {
      const stream = new FakeStream(streams.length, params)
      streams.push(stream)
      return stream
    },
    launchStream: async () => {
      launches.push(1)
      // 首次拉起成功；之后模拟尺寸变化后连编码进程都起不来
      return launches.length === 1 ? { pid: FAKE_PID } : undefined
    },
  })
  attachPreviewStream(sessions)
  await until(() => streams.length === 1 && streams[0].alive)
  streams[0].exit(new Error('尺寸变化后流进程退出'))
  await until(async () => (await streamOf(sessions)).error?.includes('已停止重试') === true)
  const failedAt = launches.length
  assert.ok(failedAt > 5, `应至少尝试过五次重启，实际 ${failedAt}`)
  assert.equal(streams.length, 1, '重启失败不新建流对象')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(launches.length, failedAt, '超过上限后不再重启')
})

test('主动换流参数只按一次重建，旧流关闭不触发重启', async (t) => {
  const streams = []
  const launches = []
  const { sessions } = await makeSessions(t, {
    createStream: (params) => {
      const stream = new FakeStream(streams.length, params)
      streams.push(stream)
      return stream
    },
    launchStream: async () => {
      launches.push(1)
      return { pid: FAKE_PID }
    },
  })
  attachPreviewStream(sessions)
  await until(() => streams.length === 1 && streams[0].alive)
  await sessions.setStream({ fps: 15 })
  assert.equal(streams.length, 2)
  assert.equal(streams[0].closed, true)
  assert.equal(streams[1].alive, true)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(streams.length, 2, '主动关闭旧流的 onExit 不应再拉起第三条流')
  assert.equal(launches.length, 2)
})

test('原生观看端开着时不计为空闲，关掉后才收流', async (t) => {
  const streams = []
  const viewerPid = FAKE_PID + 7
  const { sessions } = await makeSessions(t, {
    createStream: (params) => {
      const stream = new FakeStream(streams.length, params)
      streams.push(stream)
      return stream
    },
    launchStream: async () => ({ pid: FAKE_PID }),
    spawnViewer: () => viewerPid,
    isViewerAlive: async (pid) => pid === viewerPid,
    streamIdleTickMs: 20,
    streamIdleStopMs: 40,
  })
  attachPreviewStream(sessions)
  await until(() => streams.length === 1 && streams[0].alive)
  const opened = await sessions.openViewer({ userInitiated: true })
  assert.equal(opened.ok, true)

  // 空闲阈值早已越过，但观看端进程还在，流不能收
  await new Promise((resolve) => setTimeout(resolve, 140))
  assert.equal(streams[0].closed, false)

  await sessions.closeViewer()
  await until(() => streams[0].closed === true, 2000)
})
