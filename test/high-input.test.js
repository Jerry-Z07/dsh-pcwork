// 提权窗口挡住 Medium 注入时的通道切换：helper 回 needs_high，插件换 High 中继重投。
// needs_high 是 JS 与 helper 之间的错误码，两边写错都会让输入静默失效，所以两边一起钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HelperClient } from '../lib/helper.js'
import { inputRelayDir, needsHighChannel } from '../lib/session.js'

const BACKSLASH = String.fromCharCode(92)
const NEWLINE = String.fromCharCode(10)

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

test('HelperClient 把 helper 的错误码带进异常', async () => {
  const pipeName = 'pcwork-test-' + process.pid + '-' + Date.now()
  const pipePath = BACKSLASH + BACKSLASH + '.' + BACKSLASH + 'pipe' + BACKSLASH + pipeName
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      const message = JSON.parse(chunk.trim())
      socket.write(JSON.stringify({ id: message.id, ok: false, error: 'needs_high' }) + NEWLINE)
    })
  })
  await new Promise((resolve) => server.listen(pipePath, resolve))
  const client = new HelperClient({ commandTimeoutMs: 1000, helperConnectTimeoutMs: 1000 })
  try {
    await client.open(pipeName, 1000)
    await assert.rejects(client.request('click', {}), (error) => error.code === 'needs_high' && error.message === 'needs_high')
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
  const source = await readFile(new URL('../native/helper/Helper.cs', import.meta.url), 'utf8')
  // 低于 High 的进程只在这些条件下改回 needs_high：High 进程自己（中继）不受限
  assert.ok(source.includes('if (InputCommand(cmd) && NeedsHighInput(cmd, line))'))
  assert.ok(source.includes('needs_high'))
  assert.ok(source.includes('if (!SelfBelowHigh()) return false;'))
})
