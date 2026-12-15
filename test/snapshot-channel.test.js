// 快照取帧通道：子会话 helper 优先、失败回落侧车，以及两条通道各自的失败码。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureSessionShot } from '../lib/snapshot.js'

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** 24 字节够 pngSize 读 IHDR；侧车通道只解析尺寸，不校验像素数据 */
function pngBytes(width, height) {
  const bytes = Buffer.alloc(24)
  Buffer.from(SIGNATURE).copy(bytes, 0)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function fetchOk(width, height) {
  return async () => new Response(pngBytes(width, height), { status: 200 })
}

test('helper 可用时走会话内取帧，不再请求侧车', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  let requested = 0
  let fetched = 0
  const shot = await captureSessionShot({
    helper: {
      request: async (cmd, params) => {
        requested += 1
        assert.equal(cmd, 'shot')
        assert.match(params.path, /shot_\d+\.png$/)
        return { path: params.path, width: 1920, height: 1080, ms: 28 }
      },
    },
    sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
    dir,
    fetch: async () => { fetched += 1; return new Response('', { status: 500 }) },
  })
  assert.equal(requested, 1)
  assert.equal(fetched, 0)
  assert.equal(shot.channel, 'helper')
  assert.equal(shot.width, 1920)
  assert.equal(shot.height, 1080)
  assert.ok(shot.path.startsWith(dir))
  t.diagnostic(`通道=${shot.channel} 尺寸=${shot.width}x${shot.height}`)
})

test('helper 取帧失败时回落侧车，把 PNG 落到快照目录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  const logs = []
  const shot = await captureSessionShot({
    helper: { request: async () => { throw new Error('BitBlt failed 0') } },
    sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
    dir,
    fetch: fetchOk(1280, 720),
    log: (message) => logs.push(message),
  })
  assert.equal(shot.channel, 'sidecar')
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 1280, height: 720 })
  assert.deepEqual(await readFile(shot.path), pngBytes(1280, 720))
  assert.match(logs[0], /会话内抓帧失败，改用侧车：BitBlt failed 0/)
})

test('没有连上 helper 时直接走侧车', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  const shot = await captureSessionShot({
    sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
    dir,
    fetch: fetchOk(1920, 1080),
  })
  assert.equal(shot.channel, 'sidecar')
  assert.equal(shot.width, 1920)
})

test('侧车回 409 时把 desktop_hidden 交给调用方', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  await assert.rejects(
    captureSessionShot({
      sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
      dir,
      fetch: async () => new Response('desktop_hidden', { status: 409 }),
    }),
    (error) => error.code === 'desktop_hidden' && /独立桌面当前不可见/.test(error.message),
  )
})

test('侧车回 409 session_disconnected 时不再落白图', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  await assert.rejects(
    captureSessionShot({
      sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
      dir,
      fetch: async () => new Response('session_disconnected', { status: 409 }),
    }),
    (error) => error.code === 'session_disconnected' && /独立桌面已经断开连接/.test(error.message),
  )
  assert.deepEqual(await readdir(dir), [])
})

test('helper 取帧把 hwnd 原样转发，并带回裁剪后的 origin', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  let seen
  const shot = await captureSessionShot({
    helper: {
      request: async (cmd, params) => {
        seen = { cmd, params }
        return { path: params.path, width: 800, height: 600, originX: 120, originY: 64 }
      },
    },
    sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
    dir,
    hwnd: 4321,
  })
  assert.equal(seen.cmd, 'shot')
  assert.equal(seen.params.hwnd, 4321)
  assert.equal(shot.channel, 'helper')
  assert.deepEqual(shot.origin, [120, 64])
  assert.equal(shot.width, 800)
})

test('helper 取帧失败回落侧车时，hwnd 裁剪标记 cropSkipped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  const shot = await captureSessionShot({
    helper: { request: async () => { throw new Error('BitBlt failed 0') } },
    sidecar: { sessionId: 7, port: 5000, previewToken: 'token' },
    dir,
    hwnd: 4321,
    fetch: fetchOk(1280, 720),
  })
  assert.equal(shot.channel, 'sidecar')
  assert.equal(shot.cropSkipped, 'hwnd')
})

test('预览令牌缺失时不发请求，回 preview_token_missing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-shot-'))
  let fetched = 0
  await assert.rejects(
    captureSessionShot({
      sidecar: { sessionId: 7, port: 5000 },
      dir,
      fetch: async () => { fetched += 1; return new Response('', { status: 200 }) },
    }),
    (error) => error.code === 'preview_token_missing',
  )
  assert.equal(fetched, 0)
})
