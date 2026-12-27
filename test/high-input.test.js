// 提权窗口挡住 Medium 注入时的通道切换：helper 回 needs_high，插件换 High 中继重投。
// needs_high 是 JS 与 helper 之间的错误码，两边写错都会让输入静默失效，所以两边一起钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HelperClient } from '../lib/helper.js'
import { inputRelayDir, needsHighChannel } from '../lib/session.js'

const BACKSLASH = String.fromCharCode(92)

test('只有 helper 的 needs_high 才换 High 通道', () => {
  assert.equal(needsHighChannel({ ok: false, error: 'needs_high' }), true)
  // HelperClient 会把 ok:false 的应答抛成 Error，错误码同样要能识别
  const thrown = Object.assign(new Error('needs_high'), { code: 'needs_high' })
  assert.equal(needsHighChannel(thrown), true)
  assert.equal(needsHighChannel(Object.assign(new Error('move_failed'), { code: 'move_failed' })), false)
  assert.equal(needsHighChannel({ ok: true }), false)
  assert.equal(needsHighChannel({ ok: false, error: 'move_failed' }), false)
  assert.equal(needsHighChannel({ ok: false }), false)
  assert.equal(needsHighChannel(undefined), false)
})

test('HelperClient 带令牌走回环 HTTP，并把 helper 的错误码带进异常', async () => {
  const token = 'test-token-' + process.pid
  const seen = []
  const server = http.createServer((request, response) => {
    seen.push(request.headers.authorization)
    if (request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
      return
    }
    if (request.method === 'GET' && request.url === '/ping') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, pid: process.pid, session: 7 }))
      return
    }
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const message = JSON.parse(body)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: message.id, ok: false, error: 'needs_high' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const client = new HelperClient({ commandTimeoutMs: 1000, helperConnectTimeoutMs: 1000 })
  try {
    await client.open({ port, token }, 1000)
    await assert.rejects(client.request('click', {}), (error) => error.code === 'needs_high' && error.message === 'needs_high')
    // 令牌每次请求都带：漏一次就等于把命令接口开给同机进程
    assert.ok(seen.length >= 2)
    assert.ok(seen.every((value) => value === 'Bearer ' + token))
  } finally {
    client.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('令牌不对时 HelperClient 连不上', async () => {
  const server = http.createServer((request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const client = new HelperClient({ commandTimeoutMs: 500, helperConnectTimeoutMs: 500 })
  try {
    await assert.rejects(client.open({ port, token: 'wrong' }, 500))
    assert.equal(client.connected, false)
  } finally {
    client.close()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('中继目录按会话分，两个会话不会抢同一批请求文件', () => {
  const stateDir = 'C:' + BACKSLASH + 'state'
  assert.equal(inputRelayDir(stateDir, 7), join(stateDir, 'input-relay', '7'))
  assert.notEqual(inputRelayDir(stateDir, 7), inputRelayDir(stateDir, 8))
})

test('helper 在注入前判定前台与目标窗口的完整性级别', async () => {
  // Helper 拆成多个 partial 文件：主分发在 Helper.cs，NeedsHighInput / SelfBelowHigh 在 Helper.SecureDesktop.cs
  const main = await readFile(new URL('../native/helper/Helper.cs', import.meta.url), 'utf8')
  const secure = await readFile(new URL('../native/helper/Helper.SecureDesktop.cs', import.meta.url), 'utf8')
  assert.ok(main.includes('if (InputCommand(cmd) && NeedsHighInput(cmd, line))'), '主分发应在输入命令前检查 NeedsHighInput')
  assert.ok(main.includes('needs_high'), '主分发应回 needs_high 让调用方换 High 通道')
  const fn = secure.match(/private static bool NeedsHighInput\([\s\S]*?\n    \}/)?.[0] ?? ''
  const guardAt = fn.indexOf('if (!SelfBelowHigh()) return false;')
  const targetAt = fn.indexOf('WindowHigh(GetForegroundWindow())')
  assert.ok(guardAt !== -1, 'NeedsHighInput 应先判自身完整性级别：High 进程（中继）不受 UIPI 限制')
  assert.ok(targetAt !== -1 && guardAt < targetAt, 'SelfBelowHigh 保护必须在判定前台/目标窗口 High 之前返回 false')
})
