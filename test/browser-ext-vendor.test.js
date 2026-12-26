// 原厂浏览器桥的接入：MiniMax relay client 与 WorkBuddy browser-mcp MCP 会话。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readMiniMaxRelayState, MiniMaxVendorConnection } from '../lib/browser-ext/minimax-vendor.js'
import { findWorkBuddyMcp, findWorkBuddyProviderEndpoint, WorkBuddyMcpClient, WorkBuddyVendorAdapter } from '../lib/browser-ext/workbuddy-vendor.js'
import { createLineSplitter } from '../lib/line-reader.js'

class FakeMiniMaxSocket extends EventEmitter {
  constructor() { super(); this.writes = []; this.destroyed = false }
  write(line) {
    this.writes.push(line)
    const message = JSON.parse(line)
    if (message.type === 'auth') queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify({ type: 'auth-ok' })}\n`)))
    else queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify({ id: message.id, ok: true, result: { text: 'ok' } })}\n`)))
    return true
  }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
}

test('读 MiniMax relay 的 pipe 状态，并用 token 作为另一个 client 调用', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'pcwork-mm-relay-'))
  await writeFile(join(runDir, 'pipe-id'), 'a'.repeat(32), 'utf8')
  await writeFile(join(runDir, 'browser-edge.json'), JSON.stringify({ browser: 'edge', token: 'secret-token' }), 'utf8')
  const state = await readMiniMaxRelayState({ runDir, browser: 'edge' })
  assert.equal(state.pipeName, `\\\\.\\pipe\\mcode-browser-edge-${'a'.repeat(32)}`)
  let socket
  const connection = await MiniMaxVendorConnection.connect({
    runDir, browser: 'edge', timeoutMs: 1000,
    createSocket: () => {
      socket = new FakeMiniMaxSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket
    },
  })
  assert.equal(connection.connected, true)
  const result = await connection.call('version', {})
  assert.equal(result.text, 'ok')
  assert.equal(JSON.parse(socket.writes[0]).token, 'secret-token')
  assert.equal(JSON.parse(socket.writes[1]).tool, 'version')
  connection.fail(new Error('done'))
  assert.equal(connection.connected, false)
})

test('按行分帧保留跨块的多字节 UTF-8，并把同一块里的多行一次切完', () => {
  const lines = []
  const split = createLineSplitter((line) => lines.push(line))
  const payload = Buffer.from('{"text":"你好"}\r\n\n{"group":"a"}\n{"tail":1}\n')
  const inside = payload.indexOf(Buffer.from('好')) + 1
  split(payload.subarray(0, inside))
  split(payload.subarray(inside))
  split('{"text":"再见"}\n')
  assert.deepEqual(lines, ['{"text":"你好"}', '{"group":"a"}', '{"tail":1}', '{"text":"再见"}'])
})

test('MiniMax relay 的响应跨 TCP 块传输时仍能还原中文', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'pcwork-mm-split-'))
  await writeFile(join(runDir, 'pipe-id'), 'b'.repeat(32), 'utf8')
  await writeFile(join(runDir, 'browser-edge.json'), JSON.stringify({ browser: 'edge', token: 'secret-token' }), 'utf8')
  class SplitSocket extends EventEmitter {
    write(line) {
      const message = JSON.parse(line)
      if (message.type === 'auth') {
        queueMicrotask(() => this.emit('data', Buffer.from(`${JSON.stringify({ type: 'auth-ok' })}\n`)))
        return true
      }
      const bytes = Buffer.from(`${JSON.stringify({ id: message.id, ok: true, result: { text: '你好' } })}\n`)
      const inside = bytes.indexOf(Buffer.from('好')) + 1
      queueMicrotask(() => {
        this.emit('data', bytes.subarray(0, inside))
        this.emit('data', bytes.subarray(inside))
      })
      return true
    }
    destroy() { this.emit('close') }
  }
  let socket
  const connection = await MiniMaxVendorConnection.connect({
    runDir,
    browser: 'edge',
    timeoutMs: 1000,
    createSocket: () => {
      socket = new SplitSocket()
      queueMicrotask(() => socket.emit('connect'))
      return socket
    },
  })
  assert.deepEqual(await connection.call('version', {}), { text: '你好' })
  connection.fail(new Error('done'))
})

test('findWorkBuddyMcp 先找原厂 host 同目录，再找 runtime 目录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pcwork-wb-home-'))
  const vendorDir = join(home, 'vendor')
  await mkdir(vendorDir, { recursive: true })
  const sibling = join(vendorDir, 'browser-mcp.exe')
  await writeFile(sibling, '', 'utf8')
  assert.equal(await findWorkBuddyMcp({ hostPath: join(vendorDir, 'browser-extension-native-host.exe'), home }), sibling)
  const otherHome = await mkdtemp(join(tmpdir(), 'pcwork-wb-home2-'))
  const runtimeDir = join(otherHome, '.workbuddy', 'native-runtimes', 'browser-use', 'browser-use', 'bin')
  await mkdir(runtimeDir, { recursive: true })
  const runtime = join(runtimeDir, 'browser-mcp.exe')
  await writeFile(runtime, '', 'utf8')
  assert.equal(await findWorkBuddyMcp({ hostPath: undefined, home: otherHome }), runtime)
})

test('WorkBuddy provider endpoint 只认客户端路由的 d 管道，不拿原生 host 的 p 管道冒充', () => {
  const names = [
    'wb-browser-S-1-5-21-123-456-789-1001-p-12000-6ce55f96',
    'wb-browser-c99c691c5088bec8-d-28132-d7d716a07cb1',
  ]
  assert.equal(findWorkBuddyProviderEndpoint({ pipeNames: names, hostName: 'com.workbuddy.extension' }), '\\\\.\\pipe\\wb-browser-c99c691c5088bec8-d-28132-d7d716a07cb1')
  assert.equal(findWorkBuddyProviderEndpoint({ pipeNames: [names[0]], hostName: 'com.workbuddy.extension' }), undefined)
})

test('WorkBuddyMcpClient.callTool 保留数组结果而不是展开成对象', async () => {
  const client = new WorkBuddyMcpClient({ exePath: 'x', hostName: 'x', owner: 'x' })
  client.request = async () => ({ structuredContent: { ok: true, result: [{ browser_id: 1 }] } })
  assert.deepEqual(await client.callTool('browsers_list', {}), [{ browser_id: 1 }])
})

class FakeMcpClient {
  constructor() { this.calls = []; this.stopped = false }
  async start() {}
  async callTool(name, args) {
    this.calls.push({ name, args })
    if (name === 'browsers_list') return [{ browser_id: 9, type: 'extension' }]
    if (name === 'tabs_list') return []
    if (name === 'tabs_new') return { tab_id: 7, browser_id: 9, url: args.url ?? 'about:blank', title: 'T', selected: true }
    if (name === 'dom_cua_get_visible_dom') return { snapshot: 'node_id=1 button' }
    if (name === 'tab_screenshot') return { width: 10, height: 20, image: { data: 'AAAA', mimeType: 'image/jpeg' } }
    return { ok: true }
  }
  stop() { this.stopped = true }
}

test('WorkBuddy MCP 适配器按 owner 起独立会话，映射动作并收尾', async () => {
  const clients = []
  const adapter = new WorkBuddyVendorAdapter({
    exePath: 'C:\\x\\browser-mcp.exe', hostName: 'com.workbuddy.extension',
    createClient: () => { const c = new FakeMcpClient(); clients.push(c); return c },
  })
  const a = await adapter.open('owner-a', { url: 'https://a.test' })
  const b = await adapter.open('owner-b', { url: 'https://b.test' })
  assert.equal(clients.length, 2)
  assert.equal(a.tabs[0].id, 7)
  assert.equal(b.tabs[0].id, 7)
  const snap = await adapter.perform('owner-a', 'snapshot', {})
  assert.match(snap.text, /node_id=1/)
  const client = clients[0]
  assert.deepEqual(client.calls.findLast((c) => c.name === 'dom_cua_get_visible_dom').args, { browser_id: 9, tab_id: 7 })
  await adapter.perform('owner-a', 'click', { ref: '1' })
  assert.deepEqual(client.calls.findLast((c) => c.name === 'dom_cua_click').args, { browser_id: 9, tab_id: 7, node_id: '1' })
  const shot = await adapter.perform('owner-a', 'screenshot', {})
  assert.equal(shot.data, 'AAAA')
  await adapter.close('owner-a')
  assert.equal(client.stopped, true)
  assert.ok(client.calls.some((c) => c.name === 'tabs_finalize'))
})
