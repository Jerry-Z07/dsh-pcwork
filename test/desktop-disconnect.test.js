// 主桌面 broker 断线：客户端只通知一次，后端清掉连接状态并在下一次动作重拉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { BrokerClient, DesktopBackend } from '../lib/desktop.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

const HIGH_PIPE = 'pcwork-desktop-high'
const windowsOnly = { skip: process.platform !== 'win32' && '命名管道只在 Windows 上可用' }

function disconnected(message) {
  return Object.assign(new Error(message), { code: 'desktop_disconnected' })
}

function fakeClient(state, calls) {
  const client = {
    connected: false,
    pipe: '',
    onClose: undefined,
    async open(pipe) {
      if (pipe === HIGH_PIPE && state.highDown) throw new Error(`连不上 ${pipe}`)
      client.pipe = pipe
      client.connected = true
    },
    async request(command, extra = {}) {
      const role = client.pipe === HIGH_PIPE ? 'high' : 'medium'
      calls.push(`${role}:${command}`)
      if (command === 'ping') {
        return { ok: true, il: role === 'high' ? 'High(12288)' : 'Medium(8192)', session: 1, build: state.build }
      }
      if (command === 'capture') {
        if (role === 'medium' && state.needsElevation) {
          return { ok: false, reason: 'blocked', needsElevation: true, targetIl: 'high', detail: '目标在 high' }
        }
        return {
          ok: true,
          lane: 'wgc',
          path: 'shot.png',
          hwnd: extra.hwnd ?? 777,
          size: [100, 50],
          origin: [0, 0],
          clientOrigin: [0, 0],
          clientSize: [100, 50],
          dpiScale: '1',
          captureStatus: 'ok',
          ms: 1,
        }
      }
      if (command === 'lease') return { ok: true, hwnd: extra.hwnd, pid: 1 }
      if (command === 'release') return { ok: true }
      if (command === 'elevate') {
        state.highDown = false
        return { ok: true, started: true, pipe: extra.pipe }
      }
      if (command === 'shutdown') {
        state.highDown = true
        return { ok: true }
      }
      return { ok: true }
    },
    close() {
      client.connected = false
    },
    // 模拟 broker 进程退出：管道断开，客户端回调上层
    exit(message = '模拟 broker 退出') {
      client.connected = false
      if (client.pipe === HIGH_PIPE) state.highDown = true
      client.onClose?.(disconnected(message))
    },
  }
  return client
}

function harness(t, options = {}) {
  const calls = []
  const spawns = []
  const clients = []
  const state = {
    highDown: true,
    build: '',
    needsElevation: options.needsElevation === true,
  }
  const child = { on() {}, unref() {}, kill() {} }
  let backend
  const nativeDir = makeTempDirSync(t, 'pcwork-disconnect-', { beforeCleanup: async () => { backend?.close() } })
  backend = new DesktopBackend({
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => {
      const client = fakeClient(state, calls)
      clients.push(client)
      return client
    },
    spawnBroker: (exe, argv) => {
      spawns.push({ exe, argv })
      const at = argv.indexOf('--build')
      if (at >= 0) state.build = argv[at + 1]
      return child
    },
  }, undefined)
  return { backend, calls, spawns, clients, state }
}

test('broker 断线后状态不可用，下一次动作重建客户端', async (t) => {
  const { backend, spawns, clients } = harness(t)
  const first = await backend.run('snapshot', { hwnd: 777 })
  assert.match(first.observation, /^main-777-/)
  assert.equal(backend.connected, true)
  assert.equal(backend.status.connected, true)
  assert.equal(backend.status.lastError, undefined)

  clients[0].exit()
  assert.equal(backend.connected, false)
  assert.equal(backend.status.connected, false)
  assert.equal(backend.status.lastError, '模拟 broker 退出')
  assert.match(backend.observe(), /^main-0-/, '断线后租约应当作废')

  const second = await backend.run('snapshot', { hwnd: 777 })
  assert.equal(second.hwnd, 777)
  assert.equal(clients.length, 2)
  assert.equal(spawns.length, 2)
  assert.equal(backend.connected, true)
  assert.equal(backend.status.lastError, undefined)
})

test('旧客户端的迟到断线不影响已换上的新连接', async (t) => {
  const { backend, clients } = harness(t)
  await backend.run('snapshot', { hwnd: 777 })
  clients[0].exit()
  await backend.run('snapshot', { hwnd: 777 })

  clients[0].exit('迟到的 close')
  assert.equal(backend.connected, true)
  assert.equal(backend.status.lastError, undefined)
})

test('High broker 断线后清掉提权连接，动作回到 Medium 并重新过提权闸门', async (t) => {
  const { backend, clients } = harness(t, { needsElevation: true })
  await backend.run('snapshot', { hwnd: 777, allowElevate: true })
  assert.equal(backend.status.elevated, true)
  const high = clients.find((client) => client.pipe === HIGH_PIPE && client.connected)
  assert.ok(high, '应当已经连上提权代理')

  high.exit('模拟 High broker 退出')
  assert.equal(backend.status.elevated, false)
  assert.equal(backend.connected, true, 'Medium broker 还活着')
  assert.equal(backend.status.lastError, '模拟 High broker 退出')
  assert.match(backend.observe(), /^main-0-/)

  await assert.rejects(
    () => backend.run('snapshot', { hwnd: 777 }),
    (error) => error.code === 'needs_confirmation' && /allowElevate/.test(error.message),
  )
})

async function startPipeServer(pipeName) {
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen('\\\\.\\pipe\\' + pipeName, resolve)
  })
  return { server, sockets }
}

function closePipeServer(server, sockets) {
  for (const socket of sockets) socket.destroy()
  return new Promise((resolve) => server.close(resolve))
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('BrokerClient 管道断开只通知一次，错误码是 desktop_disconnected', windowsOnly, async () => {
  const pipeName = `pcwork-test-${process.pid}-${Date.now()}`
  const { server, sockets } = await startPipeServer(pipeName)
  try {
    const errors = []
    const client = new BrokerClient({ onClose: (error) => errors.push(error) })
    await client.open(pipeName, 1000)
    await waitFor(() => sockets.size === 1)
    assert.equal(client.connected, true)

    for (const socket of sockets) socket.destroy()
    await waitFor(() => errors.length === 1)
    assert.equal(errors[0].code, 'desktop_disconnected')
    assert.match(errors[0].message, /断开/)

    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(errors.length, 1)
    assert.equal(client.connected, false)
  } finally {
    await closePipeServer(server, sockets)
  }
})

test('BrokerClient 主动 close 不触发断线回调', windowsOnly, async () => {
  const pipeName = `pcwork-test-${process.pid}-${Date.now()}-close`
  const { server, sockets } = await startPipeServer(pipeName)
  try {
    const errors = []
    const client = new BrokerClient({ onClose: (error) => errors.push(error) })
    await client.open(pipeName, 1000)
    client.close()

    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(errors.length, 0)
    assert.equal(client.connected, false)
    await assert.rejects(
      () => client.request('ping'),
      (error) => error.code === 'desktop_disconnected',
    )
  } finally {
    await closePipeServer(server, sockets)
  }
})
