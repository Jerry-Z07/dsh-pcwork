// 自动码率只依赖像素数与帧率，用几个真实分辨率把上下限和换算钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions, streamBitrateFor } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

const FAKE_PID = 999999999

/** 与 PreviewStream 的 open/close/alive/stats 接口一致；记录构造参数以便核对生效设置 */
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

  stats() {
    return { alive: this.alive, pid: this.pid }
  }
}

async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('等待条件超时')
}

test('配置了具体码率就原样使用，不再按分辨率推算', () => {
  assert.equal(streamBitrateFor({ width: 2560, height: 1440, fps: 60, bitrate: 16_000_000 }), 16_000_000)
})

test('自动码率在 1080p30 上与原来的固定 16Mbps 基本持平', () => {
  assert.equal(streamBitrateFor({ width: 1920, height: 1080, fps: 30, bitrate: 0 }), 15_552_000)
})

test('自动码率在 1440p60 上给到 55Mbps，不把 1080p 的码率摊薄到一半', () => {
  assert.equal(streamBitrateFor({ width: 2560, height: 1440, fps: 60, bitrate: 0 }), 55_296_000)
})

test('自动码率有下限，小桌面不会低到没有意义', () => {
  assert.equal(streamBitrateFor({ width: 640, height: 480, fps: 30, bitrate: 0 }), 4_000_000)
})

test('自动码率有上限，4K 高帧率不会把编码器压满', () => {
  assert.equal(streamBitrateFor({ width: 3840, height: 2160, fps: 60, bitrate: 0 }), 60_000_000)
})

test('setStream 改码率：会话开着时重启一次流，并按新码率起进程', async (t) => {
  let sessions
  const stateDir = await makeTempDir(t, 'pcwork-bitrate-', {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'none',
    userName: 'bitrate-test',
    streamName: 'pcwork-stream-test-missing.exe',
    streamProbeMs: 10,
    ffmpegPath: join(stateDir, 'ffmpeg-missing.exe'),
  }))
  const sidecar = {
    closed: false,
    sessionId: 7001,
    onExit: () => () => {},
    async close() { this.closed = true },
    async status() { return {} },
  }
  const streams = []
  const argvs = []
  sessions = new SessionManager({
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    sessions: { get: () => undefined },
    get: () => undefined,
  }, options, {
    sidecar,
    streamRestartBackoffMs: 10,
    createStream: (params) => {
      const stream = new FakeStream(streams.length, params)
      streams.push(stream)
      return stream
    },
    launchStream: async (sessionId, argv) => {
      argvs.push(argv)
      return { pid: FAKE_PID }
    },
  })
  sessions.attachPreviewStream({ url: 'http://pcwork.invalid/watch' }, { end() {}, destroy() {} }, Buffer.alloc(0))
  await until(() => streams.length === 1 && streams[0].alive)
  const beforeAt = argvs[0].indexOf('--bitrate')
  assert.equal(argvs[0][beforeAt + 1], String(streams[0].params.settings.bitrate))

  await sessions.setStream({ bitrate: 12_500_000 })
  assert.equal(streams.length, 2, '码率变化只重启一次流')
  assert.equal(streams[0].closed, true)
  assert.equal(streams[1].alive, true)
  assert.equal(streams[1].params.settings.bitrate, 12_500_000)
  const afterAt = argvs[1].indexOf('--bitrate')
  assert.equal(argvs[1][afterAt + 1], '12500000')
  assert.equal((await sessions.status({ touch: false })).stream.settings.bitrate, 12_500_000)
})
