// keep-alive 连接被对端关掉时插件换一条 socket 就能继续用，单次重置不能判 helper 死亡：
// 判死后 connected 变 false，桌面牌子的 HUD 跟着停更，要等下一次工具调用才恢复。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { HelperClient } from '../lib/helper.js'

function startHelper() {
  const behavior = { reset: false }
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/ping') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    if (behavior.reset) {
      request.socket.destroy()
      return
    }
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, behavior, port: server.address().port }))
  })
}

// 关掉的 socket 要先从 agent 的空闲池里摘掉；真实调用间隔远大于一个 tick
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('单次连接重置不判 helper 死亡，成功应答后计数归零', async () => {
  const { server, behavior, port } = await startHelper()
  const client = new HelperClient({ commandTimeoutMs: 1000, helperConnectTimeoutMs: 1000 })
  try {
    await client.open({ port, token: 'test-token' }, 1000)

    behavior.reset = true
    await assert.rejects(client.request('echo', {}))
    assert.equal(client.connected, true)

    await settle()
    behavior.reset = false
    assert.equal((await client.request('echo', {})).ok, true)

    await settle()
    behavior.reset = true
    await assert.rejects(client.request('echo', {}))
    assert.equal(client.connected, true)
  } finally {
    client.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('连续两次传输失败才判 helper 没了', async () => {
  const { server, behavior, port } = await startHelper()
  const client = new HelperClient({ commandTimeoutMs: 1000, helperConnectTimeoutMs: 1000 })
  try {
    await client.open({ port, token: 'test-token' }, 1000)
    behavior.reset = true

    await assert.rejects(client.request('echo', {}))
    assert.equal(client.connected, true)

    await settle()
    await assert.rejects(client.request('echo', {}))
    assert.equal(client.connected, false)

    await assert.rejects(client.request('echo', {}), /helper 未连接/)
  } finally {
    client.close()
    await new Promise((resolve) => server.close(resolve))
  }
})
