// 主桌面文字输入走哪一档：消息档把 WM_CHAR 投给顶层窗口，Chromium 会按键盘布局重新翻译，
// 非 ASCII 变成乱码，WinUI 控件直接丢弃；默认因此改走 foreground（SendInput）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopBackend } from '../lib/desktop.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

function fakeClient(calls) {
  const client = {
    connected: false,
    pipe: '',
    async open(pipe) {
      client.pipe = pipe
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
      if (command === 'act') return { ok: true, lane: extra.lane, degraded: false, observation: 'main-777-1-0' }
      return { ok: true }
    },
    close() {
      client.connected = false
    },
  }
  return client
}

function harness(t) {
  const calls = []
  const child = { on() {}, unref() {}, kill() {} }
  let backend
  const nativeDir = makeTempDirSync(t, 'pcwork-type-lane-', { beforeCleanup: async () => { backend?.close() } })
  backend = new DesktopBackend({
    nativeDir,
    mainDesktopHud: false,
    brokerClient: () => fakeClient(calls),
    spawnBroker: () => child,
  }, undefined)
  return { backend, calls }
}

test('文字输入默认走 foreground 档', async (t) => {
  const { backend, calls } = harness(t)
  await backend.run('snapshot', { hwnd: 777 })
  await backend.run('type', { text: '中文测试', allowTakeover: true })
  const act = calls.find((entry) => entry.command === 'act')
  assert.equal(act.extra.lane, 'foreground')
  assert.equal(act.extra.text, '中文测试')
})

test('显式给 message 档时不被默认值覆盖', async (t) => {
  const { backend, calls } = harness(t)
  await backend.run('snapshot', { hwnd: 777 })
  await backend.run('type', { text: 'abc', lane: 'message', allowTakeover: true })
  const act = calls.find((entry) => entry.command === 'act')
  assert.equal(act.extra.lane, 'message')
})
