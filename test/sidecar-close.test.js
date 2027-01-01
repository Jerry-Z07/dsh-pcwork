// 侧车 close 的进程等待与退出通知：service 模式必须等到进程退出，意外死亡复用 closeSession 清理。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SidecarClient } from '../lib/sidecar.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function stubCtx() {
  return {
    logger: silentLogger,
    sessions: { get() { return undefined } },
    get() { return undefined },
  }
}

async function makeOptions(t, overrides = {}, { beforeCleanup } = {}) {
  const stateDir = await makeTempDir(t, 'pcwork-sidecar-close-', { beforeCleanup })
  return resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'sidecar-close-test',
    // 单元测试不碰真实会话与登录项
    keepSessionWhenClosed: true,
    keepRunWhenClosed: true,
    ...overrides,
  }))
}

/** 从侧车命令行里取 --ipc-port 与 --ipc-token */
function parseArgs(args) {
  const values = new Map()
  let current
  for (const token of args.match(/"[^"]*"|\S+/g) ?? []) {
    const value = token.startsWith('"') ? token.slice(1, -1) : token
    if (value.startsWith('--')) {
      current = value
      values.set(current, '')
    } else if (current !== undefined) {
      values.set(current, value)
    }
  }
  return values
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/** 假的服务投递：真起一个空进程当侧车，用 TCP 走与生产相同的事件与命令行 */
function startFakeService({ killAfterMs } = {}) {
  const state = { child: undefined, socket: undefined, closeCalls: 0 }
  const launch = async (request) => {
    const args = parseArgs(request.args)
    const port = Number(args.get('--ipc-port'))
    const token = args.get('--ipc-token')
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    state.child = child
    const socket = createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write(`${token}\n`)
      socket.write(`${JSON.stringify({ event: 'ready', port: 4321, session: 88 })}\n`)
    })
    state.socket = socket
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length === 0) continue
        const message = JSON.parse(line)
        if (message.cmd !== 'close') continue
        state.closeCalls += 1
        socket.write(`${JSON.stringify({ id: message.id, ok: true, result: { closing: true } })}\n`)
        if (killAfterMs !== undefined) setTimeout(() => child.kill(), killAfterMs).unref?.()
      }
    })
    return { pid: child.pid }
  }
  const cleanup = () => {
    state.socket?.destroy()
    if (state.child !== undefined && alive(state.child.pid)) state.child.kill()
  }
  return { launch, cleanup, state }
}

function fakeSidecar() {
  const handlers = new Set()
  return {
    closed: false,
    sessionId: 0,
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

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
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

test('RequestLogoff 只注销已确认的会话号，不按现查值推断', async () => {
  const source = await readFile(new URL('../native/sidecar/Sidecar.cs', import.meta.url), 'utf8')
  const body = methodBody(source, 'private static void RequestLogoff()')

  assert.ok(body.includes('WTSLogoffSession'), '确认归属后仍要发起注销')
  assert.ok(!body.includes('WTSGetChildSessionId'), '不得现查子会话号推断归属')
  assert.ok(!body.includes('_preexistingSessionId'), '连接前已有的会话不属于本侧车，不能作为注销目标')
  assert.match(body, /_sessionId == 0[\s\S]*?Diag\(/, '无法确认归属时要留下诊断日志')
  assert.ok(!source.includes('_connectIssued'), '推断用的 _connectIssued 应已删除')
})

test('service 模式 close 等到侧车进程退出', async (t) => {
  let fake
  const options = await makeOptions(t, { sidecarCloseTimeoutMs: 3000 }, {
    beforeCleanup: async () => { fake?.cleanup() },
  })
  fake = startFakeService({ killAfterMs: 80 })
  const client = new SidecarClient(stubCtx(), options, { launchViaLauncher: fake.launch })

  const started = await client.start({ viaService: { delivery: 'launch' } })
  assert.equal(started.transport, 'service')
  assert.equal(client.closed, false)

  const began = Date.now()
  await client.close()
  const elapsed = Date.now() - began

  assert.equal(client.closed, true)
  assert.equal(fake.state.closeCalls, 1)
  assert.ok(elapsed >= 50, `close 提前返回：${elapsed}ms`)
  assert.equal(alive(fake.state.child.pid), false)
})

test('service 模式 close 超时后调用 kill', async (t) => {
  let fake
  const options = await makeOptions(t, { sidecarCloseTimeoutMs: 120 }, {
    beforeCleanup: async () => { fake?.cleanup() },
  })
  fake = startFakeService()
  const client = new SidecarClient(stubCtx(), options, { launchViaLauncher: fake.launch })
  await client.start({ viaService: { delivery: 'launch' } })

  const killed = []
  const began = Date.now()
  await client.close({
    kill: async (pid) => {
      killed.push(pid)
      fake.state.child.kill()
    },
  })
  const elapsed = Date.now() - began

  assert.deepEqual(killed, [fake.state.child.pid])
  assert.ok(elapsed >= 100, `close 没有等超时：${elapsed}ms`)
  assert.equal(client.closed, true)
  assert.equal(alive(fake.state.child.pid), false)
})

test('侧车退出后 SidecarClient.closed 与 SessionManager.open 都是 false', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose().catch(() => {}) },
  })
  const fake = fakeSidecar()
  sessions = new SessionManager(stubCtx(), options, { sidecar: fake })

  assert.equal(sessions.open, true)
  fake.closed = true
  assert.equal(sessions.open, false)
  const status = await sessions.status({ touch: false })
  assert.equal(status.open, false)
})

test('侧车意外退出触发 closeSession，重复通知只清理一次', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose().catch(() => {}) },
  })
  const fake = fakeSidecar()
  sessions = new SessionManager(stubCtx(), options, { sidecar: fake })

  fake.exit({ expected: false })
  await until(() => fake.closeCalls === 1)
  assert.equal(fake.closeCalls, 1)
  assert.equal(sessions.open, false)

  fake.exit({ expected: false })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(fake.closeCalls, 1)
})

test('主动 close 的退出通知不触发额外清理', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose().catch(() => {}) },
  })
  const fake = fakeSidecar()
  sessions = new SessionManager(stubCtx(), options, { sidecar: fake })

  fake.exit({ expected: true })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(fake.closeCalls, 0)
})

test('并发 closeSession 共用一次收尾', async (t) => {
  let sessions
  const options = await makeOptions(t, {}, {
    beforeCleanup: async () => { await sessions?.dispose().catch(() => {}) },
  })
  const fake = fakeSidecar()
  sessions = new SessionManager(stubCtx(), options, { sidecar: fake })

  const [first, second] = await Promise.all([sessions.closeSession(), sessions.closeSession()])
  assert.deepEqual(first, { open: false })
  assert.deepEqual(second, { open: false })
  assert.equal(fake.closeCalls, 1)
})
