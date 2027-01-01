// 主桌面 broker 的生命周期：Medium 带空闲退出参数，进程退出后下一次动作能重新拉起来。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopBackend } from '../lib/desktop.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

function fakeClient(calls) {
  const client = {
    connected: false,
    async open() {
      client.connected = true
    },
    async request(command, extra = {}) {
      calls.push({ command, extra })
      if (command === 'capture') {
        return {
          ok: true,
          lane: 'wgc',
          path: 'shot.png',
          hwnd: 777,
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
      if (command === 'ping') return { ok: true, session: 1, il: 'Medium' }
      return { ok: true }
    },
    close() {
      client.connected = false
    },
    // 模拟 broker 自己退出：管道断开，后端应当在下一次动作时重起一个
    exit() {
      client.connected = false
    },
  }
  return client
}

function harness(t) {
  const calls = []
  const spawns = []
  const clients = []
  const child = { on() {}, unref() {}, kill() {} }
  let backend
  const nativeDir = makeTempDirSync(t, 'pcwork-broker-idle-', { beforeCleanup: async () => { backend?.close() } })
  backend = new DesktopBackend({
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => {
      const client = fakeClient(calls)
      clients.push(client)
      return client
    },
    spawnBroker: (exe, argv) => {
      spawns.push({ exe, argv })
      return child
    },
  }, undefined)
  return { backend, calls, spawns, clients }
}

test('Medium broker 带空闲退出参数', async (t) => {
  const { backend, spawns } = harness(t)
  await backend.run('snapshot', { hwnd: 777 })
  assert.equal(spawns.length, 1)
  const at = spawns[0].argv.indexOf('--idle-timeout')
  assert.ok(at > 0, '缺 --idle-timeout')
  assert.equal(spawns[0].argv[at + 1], '300')
})

test('broker 自己退出后，下一次动作重新拉起一个', async (t) => {
  const { backend, spawns, clients } = harness(t)
  await backend.run('snapshot', { hwnd: 777 })
  clients[0].exit()
  const shot = await backend.run('snapshot', { hwnd: 777 })
  assert.equal(shot.hwnd, 777)
  assert.equal(spawns.length, 2)
})
