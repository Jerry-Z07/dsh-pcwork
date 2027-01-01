// 侧车预览 token：ready 解析、快照与预览代理带上 token、C# 端校验位置与不泄露。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SidecarClient } from '../lib/sidecar.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

async function makeOptions(t, { beforeCleanup } = {}) {
  const stateDir = await makeTempDir(t, 'pcwork-preview-token-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'preview-token-test',
    keepSessionWhenClosed: true,
    keepRunWhenClosed: true,
  }))
}

/** 假侧车进程：只提供 start 用到的流，ready 行按真实侧车的格式写进 stdout。 */
function fakeSidecarProcess(message) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  const handle = {
    pid: 4242,
    stdout,
    stderr,
    stdin,
    done: new Promise(() => {}),
    terminate() {},
    async waitForExit() {},
  }
  setImmediate(() => { stdout.write(`${JSON.stringify(message)}\n`) })
  return handle
}

function stubCtx(handle) {
  return {
    logger: silentLogger,
    subprocess: { spawn: () => handle },
    sessions: { get() { return undefined } },
    get() { return undefined },
  }
}

function fakeSidecar({ port = 0, sessionId = 0, previewToken = '' } = {}) {
  return {
    closed: false,
    port,
    sessionId,
    previewToken,
    onExit() { return () => {} },
    async close() {},
    async status() { return {} },
  }
}

/** 24 字节的 PNG 头就够 pngSize 读出宽高，避免引入图像库。 */
function pngHeader(width = 1280, height = 720) {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

/** 安全桌面桥不应由单元测试拉起：给一个立即失败的假启动器。 */
function offlineLauncher(options) {
  options.launcherRequest = async () => {
    const error = new Error('单元测试不连接启动器')
    error.code = 'launcher_unavailable'
    throw error
  }
}

/** 取 C# 方法体，按大括号配对，避免内层代码块提前截断。 */
function methodBody(source, signature) {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, `Sidecar.cs 找不到 ${signature}`)
  const open = source.indexOf('{', start)
  assert.notEqual(open, -1, `${signature} 没有方法体`)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  assert.fail(`${signature} 的大括号不配对`)
}

test('SidecarClient 从 ready 事件解析预览令牌', async (t) => {
  const client = new SidecarClient(stubCtx(fakeSidecarProcess({
    event: 'ready', port: 4567, session: 88, token: 'preview-token-abc',
  })), await makeOptions(t))

  const started = await client.start()

  assert.equal(started.port, 4567)
  assert.equal(client.port, 4567)
  assert.equal(client.sessionId, 88)
  assert.equal(client.previewToken, 'preview-token-abc')
})

test('ready 缺少 token 时预览令牌为空串', async (t) => {
  const client = new SidecarClient(stubCtx(fakeSidecarProcess({
    event: 'ready', port: 4567, session: 88,
  })), await makeOptions(t))

  await client.start()

  assert.equal(client.previewToken, '')
})

test('快照请求 /shot.png 带预览令牌', async (t) => {
  let sessions
  const options = await makeOptions(t, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  offlineLauncher(options)
  sessions = new SessionManager(stubCtx(), options, {
    sidecar: fakeSidecar({ port: 5123, sessionId: 7, previewToken: 'shot-token-1' }),
  })

  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    calls.push(new URL(String(input)))
    return new Response(pngHeader(1024, 768), { status: 200, headers: { 'content-type': 'image/png' } })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const shot = await sessions.snapshot()

  assert.equal(shot.channel, 'sidecar')
  assert.equal(shot.width, 1024)
  assert.equal(shot.height, 768)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pathname, '/shot.png')
  assert.equal(calls[0].searchParams.get('token'), 'shot-token-1')
})

test('预览代理保留原 query 并覆盖为真实令牌', async (t) => {
  let sessions
  const options = await makeOptions(t, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  offlineLauncher(options)
  sessions = new SessionManager(stubCtx(), options, {
    sidecar: fakeSidecar({ port: 5124, sessionId: 8, previewToken: 'proxy-token-1' }),
  })

  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    calls.push(new URL(String(input)))
    return new Response('{"frames":1}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const reply = await sessions.proxyPreview(new Request(
    'http://127.0.0.1:1145/pcwork/preview/stats?since=42&token=stale',
  ))

  assert.equal(reply.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].pathname, '/stats')
  assert.equal(calls[0].searchParams.get('since'), '42')
  assert.equal(calls[0].searchParams.get('token'), 'proxy-token-1')
})

test('预览令牌为空时快照与预览代理都明确失败且不请求侧车', async (t) => {
  let sessions
  const options = await makeOptions(t, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  offlineLauncher(options)
  sessions = new SessionManager(stubCtx(), options, {
    sidecar: fakeSidecar({ port: 5125, sessionId: 9, previewToken: '' }),
  })

  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    calls.push(String(input))
    return new Response('', { status: 200 })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  await assert.rejects(sessions.snapshot(), (error) => {
    assert.equal(error.code, 'preview_token_missing')
    assert.match(error.message, /预览令牌/)
    return true
  })

  const reply = await sessions.proxyPreview(new Request('http://127.0.0.1:1145/pcwork/preview/stats'))
  assert.equal(reply.status, 503)
  assert.match(await reply.text(), /预览令牌/)
  assert.equal(calls.length, 0)
})

test('侧车报桌面不可见时快照直接回 desktop_hidden，不再转 helper', async (t) => {
  let sessions
  const options = await makeOptions(t, {
    beforeCleanup: async () => { await sessions?.dispose?.().catch(() => {}) },
  })
  offlineLauncher(options)
  sessions = new SessionManager(stubCtx(), options, {
    sidecar: fakeSidecar({ port: 5125, sessionId: 9, previewToken: 'shot-token' }),
  })

  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('desktop_hidden', { status: 409 })
  t.after(() => { globalThis.fetch = originalFetch })

  await assert.rejects(sessions.snapshot(), (error) => {
    assert.equal(error.code, 'desktop_hidden')
    assert.match(error.message, /不可见/)
    return true
  })
})

test('Sidecar.cs 的 /shot.png 与 /stats 都在令牌校验之后', async () => {
  const source = await readFile(new URL('../native/sidecar/Sidecar.cs', import.meta.url), 'utf8')
  const body = methodBody(source, 'private static void ServeClient(TcpClient client)')

  const guard = body.indexOf('PreviewTokenOk(QueryParam(query, "token"))')
  const shot = body.indexOf('path == "/shot.png"')
  const stats = body.indexOf('path == "/stats"')

  assert.ok(guard >= 0, 'ServeClient 必须校验 token')
  assert.ok(shot > guard, '/shot.png 必须在 token 校验之后')
  assert.ok(stats > guard, '/stats 必须在 token 校验之后')
  assert.match(body.slice(guard, shot), /401 Unauthorized/, 'token 不匹配要拒绝且不返回状态')
  assert.match(body, /WriteHttp\(ns, "401 Unauthorized", "text\/plain", new byte\[0\]\)/)
  assert.match(source, /private static bool PreviewTokenOk\(string token\)/)
  assert.match(source, /Uri\.UnescapeDataString/)
})

test('Sidecar.cs 的 token 不进入 StatusJson 与 Diag 日志', async () => {
  const source = await readFile(new URL('../native/sidecar/Sidecar.cs', import.meta.url), 'utf8')
  const status = methodBody(source, 'private static string StatusJson()')

  assert.ok(!status.includes('_previewToken'), 'StatusJson 不能带 token')
  assert.ok(!status.includes('"token"'), 'StatusJson 不能带 token 字段')
  for (const line of source.split('\n')) {
    if (!line.includes('Diag(')) continue
    assert.ok(!line.includes('_previewToken'), `Diag 行不能带 token：${line.trim()}`)
  }

  const main = methodBody(source, 'private static int Main(string[] args)')
  const assign = main.indexOf('_previewToken = Guid.NewGuid().ToString("N");')
  const startHttp = main.indexOf('StartHttp();')
  const readyField = main.indexOf(',\\"token\\":\\"')

  assert.ok(assign >= 0, 'Main 要生成随机 token')
  assert.ok(startHttp > assign, 'token 必须在 StartHttp 之前生成')
  assert.ok(readyField > startHttp, 'ready 事件要在 StartHttp 之后带 token')
  assert.ok(main.indexOf('_previewToken', readyField) > readyField, 'ready 事件要带 _previewToken')
})
