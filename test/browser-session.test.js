// 浏览器登记表：热重载后靠它找回上一条通道起的浏览器，端口靠它避开用户自己占着的口。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserRegistry, pickPort } from '../lib/browser-session.js'

/** 假 CDP：/json/version 回一个带 webSocketDebuggerUrl 的对象，probeCdp 就认它 */
function fakeCdp() {
  const server = createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ Browser: 'Chrome/999.0', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/x' }))
      return
    }
    res.writeHead(404).end()
  })
  return server
}

async function listen(server, port = 0) {
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  return server.address().port
}

test('pickPort 跳过正在监听的口', async () => {
  const busy = fakeCdp()
  const busyPort = await listen(busy)
  try {
    const port = await pickPort(busyPort, 5)
    assert.notEqual(port, busyPort)
    assert.ok(port > busyPort && port < busyPort + 5)
  } finally {
    await new Promise((resolve) => busy.close(resolve))
  }
})

test('pickPort 整段被占返回 undefined', async () => {
  const servers = []
  const start = 20000 + Math.floor(Math.random() * 5000)
  try {
    for (let offset = 0; offset < 2; offset++) {
      const server = fakeCdp()
      const port = await listen(server, start + offset)
      servers.push(server)
      assert.equal(port, start + offset)
    }
    assert.equal(await pickPort(start, 2), undefined)
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  }
})

test('登记表：没登记过、端口不听、端口活着三种状态', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-browsers-'))
  const registry = createBrowserRegistry({ stateDir })
  try {
    assert.deepEqual(await registry.status('main'), { alive: false, desktop: 'main' })

    // 端口不听：记着也不算活着；归属信息要能从登记表带回来
    await registry.record('virtual', {
      port: 1, pid: 4242, profileDir: 'x',
      owner: 'agent-1', agentName: 'lead', agentKind: 'root', sessionId: 'session-1',
    })
    const dead = await registry.status('virtual')
    assert.equal(dead.alive, false)
    assert.equal(dead.pid, 4242)
    assert.equal(dead.owner, 'agent-1')
    assert.equal(dead.agentName, 'lead')
    assert.equal(dead.sessionId, 'session-1')

    // 端口活着且 CDP 应答：算活着，带回版本
    const server = fakeCdp()
    const port = await listen(server)
    await registry.record('main', { port, pid: 5252, profileDir: 'y' })
    const alive = await registry.status('main')
    assert.equal(alive.alive, true)
    assert.equal(alive.port, port)
    assert.equal(alive.browser, 'Chrome/999.0')
    assert.equal(typeof alive.since, 'string')
    await new Promise((resolve) => server.close(resolve))

    // 一个桌面一条记录，互不影响
    assert.equal((await registry.get('virtual')).pid, 4242)
    assert.equal(await registry.forget('virtual'), true)
    assert.equal(await registry.forget('virtual'), false)
    assert.equal(await registry.get('virtual'), undefined)
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})