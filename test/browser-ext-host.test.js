// native messaging 帧与回环桥：长度前缀、令牌和断开都由这里兜住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BrowserHostBridge,
  bridgeFilePath,
  createNativeMessageReader,
  decodeNativeFrames,
  encodeNativeMessage,
  isLoopbackAddress,
  newBridgeToken,
  readRendezvous,
  tokenMatches,
  writeRendezvous,
} from '../lib/browser-ext/bridge.js'
import { bridgeUrl, parseHostArgs } from '../lib/browser-ext/host-entry.js'
import { makeTempDir } from '../test-support/temp-dir.js'

test('native messaging 帧处理拆帧、粘帧和超长帧', () => {
  const one = encodeNativeMessage({ type: 'hello' })
  const two = encodeNativeMessage({ type: 'call', id: 2 })
  const combined = Buffer.concat([one, two])
  const first = decodeNativeFrames(combined.subarray(0, one.length + 5))
  assert.deepEqual(first.messages, [{ type: 'hello' }])
  const second = decodeNativeFrames(Buffer.concat([first.rest, combined.subarray(one.length + 5)]))
  assert.deepEqual(second.messages, [{ type: 'call', id: 2 }])
  assert.equal(second.rest.length, 0)
  const huge = Buffer.alloc(4)
  huge.writeUInt32LE(10)
  assert.match(decodeNativeFrames(huge, 5).error.message, /too large/)
})

test('流式读取器把逐块到达的帧交给回调', () => {
  const bytes = encodeNativeMessage({ n: 1 })
  const got = []
  const errors = []
  const read = createNativeMessageReader((value) => got.push(value), { onError: (error) => errors.push(error) })
  for (const byte of bytes) read(Buffer.from([byte]))
  assert.deepEqual(got, [{ n: 1 }])
  assert.deepEqual(errors, [])
})

test('流式读取器一次切出多帧，并保留跨块的下一条尾帧', () => {
  const bytes = Buffer.concat([
    encodeNativeMessage({ n: 1 }),
    encodeNativeMessage({ n: 2 }),
    encodeNativeMessage({ n: 3, text: '你好' }),
  ])
  const got = []
  const read = createNativeMessageReader((value) => got.push(value))
  read(bytes.subarray(0, bytes.length - 3))
  assert.deepEqual(got, [{ n: 1 }, { n: 2 }])
  read(bytes.subarray(bytes.length - 3))
  assert.deepEqual(got, [{ n: 1 }, { n: 2 }, { n: 3, text: '你好' }])
})

test('令牌比较与回环地址校验不接受外来的值', () => {
  const token = newBridgeToken()
  assert.equal(tokenMatches(token, token), true)
  assert.equal(tokenMatches(token, `${token}x`), false)
  assert.equal(tokenMatches(token, '0'.repeat(token.length)), false)
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('192.168.1.2'), false)
  assert.equal(isLoopbackAddress(undefined), false)
})

test('会合文件可写可读，坏文件视为不存在', async (t) => {
  const dir = await makeTempDir(t, 'pcwork-bridge-')
  const file = bridgeFilePath(dir)
  const saved = await writeRendezvous(file, { url: 'ws://127.0.0.1:4567/bridge', token: 'abc', pid: 42 })
  assert.equal(saved.version, 1)
  assert.equal((await readRendezvous(file)).token, 'abc')
  await writeFile(file, 'not json', 'utf8')
  assert.equal(await readRendezvous(file), undefined)
})

test('桥只接受令牌正确的回环连接，并把扩展帧交给 host 回调', async () => {
  const token = newBridgeToken()
  let host
  const bridge = new BrowserHostBridge({
    token,
    onHost: (value) => { host = value },
    onDisconnect: (value) => { if (host === value) host = undefined },
  })
  const server = createServer()
  server.on('upgrade', (request, socket, head) => {
    try { bridge.handleUpgrade(request, socket, head) } catch (error) {
      socket.end(`HTTP/1.1 ${error.status ?? 400} Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`)
  await once(ws, 'open')
  const received = new Promise((resolve) => { bridge.onHost = (value) => { host = value; resolve() } })
  ws.send(JSON.stringify({ type: 'hello', adapter: 'minimax', browser: 'edge' }))
  await received
  assert.equal(host.hostId, 'minimax:edge')
  const frame = new Promise((resolve) => { host.onFrame = resolve })
  ws.send(JSON.stringify({ type: 'frame', payload: { type: 'hello' } }))
  assert.deepEqual(await frame, { type: 'hello' })
  const fromHost = new Promise((resolve) => { ws.addEventListener('message', (event) => resolve(JSON.parse(event.data)), { once: true }) })
  bridge.send('minimax:edge', { type: 'call', id: 1, tool: 'version', args: {} })
  assert.deepEqual(await fromHost, { type: 'frame', payload: { type: 'call', id: 1, tool: 'version', args: {} } })
  ws.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(host, undefined)
  bridge.close()
  server.close()
})

test('错误的令牌无法建立 host 连接', async () => {
  const bridge = new BrowserHostBridge({ token: newBridgeToken() })
  const server = createServer()
  server.on('upgrade', (request, socket, head) => {
    try { bridge.handleUpgrade(request, socket, head) } catch (error) {
      socket.end(`HTTP/1.1 ${error.status ?? 400} Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?token=wrong`)
  const [event] = await Promise.race([
    once(ws, 'error').then(([error]) => [error]),
    once(ws, 'close').then(([code]) => [code]),
  ])
  assert.ok(event !== undefined)
  assert.equal(bridge.hosts.size, 0)
  server.close()
})

test('host-entry 参数与回连 URL 带上适配器、浏览器和令牌', () => {
  const args = parseHostArgs(['--bridge', 'C:\\a\\bridge.json', '--adapter', 'minimax', '--browser', 'edge'])
  assert.deepEqual(args, { bridge: 'C:\\a\\bridge.json', adapter: 'minimax', browser: 'edge' })
  assert.throws(() => parseHostArgs(['--bridge', 'x']), /host-entry 需要/)
  const url = bridgeUrl({ url: 'ws://127.0.0.1:1234/pcwork/preview/browser-ext.ws', token: 'a b' })
  assert.match(url, /token=a\+b|token=a%20b/)
})
