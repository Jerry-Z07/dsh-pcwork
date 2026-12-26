// 手写的 WebSocket 服务端：握手值、报文收发、单向通道策略。这里用裸 TCP 客户端断言字节，
// 因为它要验证的正是浏览器不会告诉我们的那些帧头细节。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { acceptKey, rejectUpgrade, WsConnection } from '../lib/ws.js'

const REQUEST_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='

function masked(opcode, payload) {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
  const body = Buffer.from(payload)
  const header = body.length < 126 ? 2 : body.length < 65536 ? 4 : 10
  const frame = Buffer.alloc(header + 4 + body.length)
  frame[0] = opcode
  if (body.length < 126) {
    frame[1] = 0x80 | body.length
  } else if (body.length < 65536) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(body.length, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(body.length), 2)
  }
  mask.copy(frame, header)
  for (let index = 0; index < body.length; index += 1) {
    frame[header + 4 + index] = body[index] ^ mask[index & 3]
  }
  return frame
}

class FakeSocket extends EventEmitter {
  writableLength = 0
  setNoDelay() {}
  write() { return true }
  end() { this.emit('close') }
}

/** 收集 socket 上的字节，直到出现指定标记（握手用的响应头） */
function readUntil(socket, marker) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => reject(new Error(`等 ${marker} 超时：${buffer.toString('latin1')}`)), 2000)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.includes(marker)) {
        clearTimeout(timer)
        resolve(buffer)
      }
    })
    socket.once('error', reject)
  })
}

function openSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', reject)
    socket.once('connect', () => resolve(socket))
  })
}

async function withServer(t, onUpgrade) {
  const server = createServer()
  // 升级后的 socket 不在 server.closeAllConnections 的管理范围内，先自己记下来
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', onUpgrade)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(resolve)
  }))
  return server.address().port
}

function handshake(socket, extra = '') {
  socket.write(
    'GET /stream.ws HTTP/1.1\r\n'
    + 'Host: 127.0.0.1\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Key: ${REQUEST_KEY}\r\n`
    + 'Sec-WebSocket-Version: 13\r\n'
    + extra
    + '\r\n',
  )
}

test('acceptKey 与 RFC 6455 的示例一致', () => {
  assert.equal(acceptKey(REQUEST_KEY), ACCEPT)
})

test('握手回 101 与 Sec-WebSocket-Accept，服务端二进制帧不带掩码', async (t) => {
  let peer
  const port = await withServer(t, (request, socket, head) => {
    peer = WsConnection.accept(request, socket, head)
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  const response = await readUntil(socket, '\r\n\r\n')
  const text = response.toString('latin1')
  assert.match(text, /^HTTP\/1\.1 101 Switching Protocols/)
  assert.match(text, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)

  peer.sendBinary(Buffer.from([1, 2, 3]))
  const frame = await readUntil(socket, Buffer.from([1, 2, 3]))
  const index = frame.indexOf(Buffer.from([1, 2, 3]))
  assert.equal(frame[index - 2], 0x82)
  assert.equal(frame[index - 1], 3)
})

test('客户端的 ping 得到 pong，数据帧按单向通道拒绝并回 1003', async (t) => {
  let peer
  const port = await withServer(t, (request, socket, head) => {
    peer = WsConnection.accept(request, socket, head)
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  await readUntil(socket, '\r\n\r\n')

  socket.write(masked(0x89, 'hi'))
  const pong = await readUntil(socket, 'hi')
  const pongAt = pong.indexOf('hi')
  assert.equal(pong[pongAt - 2], 0x8a)

  const closed = new Promise((resolve) => { peer.onclose = resolve })
  socket.write(masked(0x81, 'hello'))
  await closed
  const closeFrame = await readUntil(socket, Buffer.from([0x88]))
  const closeAt = closeFrame.indexOf(Buffer.from([0x88]))
  assert.equal(closeFrame.readUInt16BE(closeAt + 2), 1003)
})

test('心跳超时关闭没有响应的连接', async (t) => {
  let peer
  const port = await withServer(t, (request, socket, head) => {
    peer = WsConnection.accept(request, socket, head)
    peer.startHeartbeat({ intervalMs: 20, timeoutMs: 50 })
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  await readUntil(socket, '\r\n\r\n')
  const closed = new Promise((resolve) => { peer.onclose = resolve })
  const received = await readUntil(socket, Buffer.from([0x88]))
  await closed
  const closeAt = received.indexOf(Buffer.from([0x88]))
  assert.equal(received.readUInt16BE(closeAt + 2), 1001)
})

test('接管页 opt-in 后收到客户端文本与二进制，帧上限按连接生效', async (t) => {
  const messages = []
  let received
  const port = await withServer(t, (request, socket, head) => {
    WsConnection.accept(request, socket, head, {
      allowClientData: true,
      maxClientFrame: 1024,
      onmessage: (payload, isBinary) => {
        messages.push({ text: payload.toString(), isBinary })
        if (messages.length === 2) received?.()
      },
    })
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  await readUntil(socket, '\r\n\r\n')

  const done = new Promise((resolve) => { received = resolve })
  socket.write(masked(0x81, 'hello'))
  socket.write(masked(0x82, Buffer.from([1, 2, 3])))
  await done
  assert.deepEqual(messages, [
    { text: 'hello', isBinary: false },
    { text: '\u0001\u0002\u0003', isBinary: true },
  ])
})

test('跨 TCP 块的大帧与粘在一起的下一帧都按原始顺序还原', () => {
  const first = Buffer.alloc(4096, 0x61)
  first[0] = 0x01
  first[2047] = 0x02
  const wire = Buffer.concat([masked(0x82, first), masked(0x81, 'next')])
  const socket = new FakeSocket()
  const messages = []
  new WsConnection(socket, {
    allowClientData: true,
    maxClientFrame: 8192,
    onmessage: (payload, binary) => messages.push({ payload: Buffer.from(payload), binary }),
  })
  for (let offset = 0; offset < wire.length; offset += 113) {
    socket.emit('data', wire.subarray(offset, Math.min(wire.length, offset + 113)))
  }
  assert.equal(messages.length, 2)
  assert.equal(messages[0].binary, true)
  assert.deepEqual(messages[0].payload, first)
  assert.equal(messages[1].binary, false)
  assert.equal(messages[1].payload.toString('utf8'), 'next')
})

test('接管页的客户端帧超过上限时回 1009', async (t) => {
  let peer
  const port = await withServer(t, (request, socket, head) => {
    peer = WsConnection.accept(request, socket, head, { allowClientData: true, maxClientFrame: 4 })
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  await readUntil(socket, '\r\n\r\n')

  const closed = new Promise((resolve) => { peer.onclose = resolve })
  socket.write(masked(0x81, 'hello'))
  await closed
  const frame = await readUntil(socket, Buffer.from([0x88]))
  const at = frame.indexOf(Buffer.from([0x88]))
  assert.equal(frame.readUInt16BE(at + 2), 1009)
})

test('接管页的 onmessage 抛错时回 1011', async (t) => {
  let peer
  const port = await withServer(t, (request, socket, head) => {
    peer = WsConnection.accept(request, socket, head, {
      allowClientData: true,
      onmessage: () => { throw new Error('boom') },
    })
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  handshake(socket)
  await readUntil(socket, '\r\n\r\n')

  const closed = new Promise((resolve) => { peer.onclose = resolve })
  socket.write(masked(0x81, 'hello'))
  await closed
  const frame = await readUntil(socket, Buffer.from([0x88]))
  const at = frame.indexOf(Buffer.from([0x88]))
  assert.equal(frame.readUInt16BE(at + 2), 1011)
})

test('rejectUpgrade 写标准 HTTP 错误，连接随即关闭', async (t) => {
  const port = await withServer(t, (request, socket) => {
    rejectUpgrade(socket, 401, 'Unauthorized')
  })
  const socket = await openSocket(port)
  t.after(() => socket.destroy())
  socket.write('GET /stream.ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + REQUEST_KEY + '\r\nSec-WebSocket-Version: 13\r\n\r\n')
  const response = await readUntil(socket, 'Unauthorized')
  const text = response.toString('latin1')
  assert.match(text, /^HTTP\/1\.1 401 Unauthorized/)
  assert.match(text, /Connection: close/)
  assert.match(text, /Content-Length: 12/)
})
