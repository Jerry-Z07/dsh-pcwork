// 最小 WebSocket 服务端：只覆盖预览流与接手页需要的子集（RFC 6455 握手 + 帧编解码）。
// 插件解析链上没有 `ws`（它只装在 profile 与 DSH 安装的依赖树里），而这条通道只用得到
// 「服务端推二进制、收尾时读 close/ping」；接手页在 accept 时显式 opt-in，才收客户端数据帧。
import { createHash } from 'node:crypto'
import { STATUS_CODES } from 'node:http'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** 默认客户端帧上限：预览面板只在收尾时发控制帧；接手页按需调大以容纳整段粘贴 */
const MAX_CLIENT_FRAME = 65536
const OPCODE = { text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

export class WsHandshakeError extends Error {
  constructor(status, message, headers = {}) {
    super(message)
    this.name = 'WsHandshakeError'
    this.status = status
    this.headers = headers
  }
}

/** Sec-WebSocket-Accept：base64(sha1(key + GUID))，见 RFC 6455 §4.2.2 */
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

/** 握手阶段的拒绝：还没切到 WebSocket，按普通 HTTP 回包 */
export function rejectUpgrade(socket, status, message, headers = {}) {
  const body = Buffer.from(message, 'utf8')
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${body.length}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ]
  socket.end(Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'), body]))
}

/** 服务端→浏览器的帧不加掩码（RFC 6455 §5.1） */
function frameHeader(opcode, length) {
  if (length < 126) return Buffer.from([0x80 | opcode, length])
  if (length < 65536) {
    const header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
    return header
  }
  const header = Buffer.alloc(10)
  header[0] = 0x80 | opcode
  header[1] = 127
  header.writeBigUInt64BE(BigInt(length), 2)
  return header
}

function encodeFrame(opcode, payload) {
  return Buffer.concat([frameHeader(opcode, payload.length), payload])
}

function unmask(payload, key) {
  const out = Buffer.allocUnsafe(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    out[index] = payload[index] ^ key[index & 3]
  }
  return out
}

/** 一条已建立的面：发送侧只暴露二进制/文本，收尾由 close 统一处理 */
export class WsConnection {
  #socket
  #buffer = Buffer.alloc(0)
  #closed = false
  #notified = false
  #allowClientData
  #maxClientFrame
  #lastSeenAt = Date.now()
  #heartbeatTimer = null
  /** opt-in 后每条数据帧回调 `(payload, isBinary)`；默认通道不会走到这里 */
  onmessage = null
  /** 待发字节数：超过阈值时由调用方跳过非关键帧 */
  get bufferedBytes() { return this.#socket.writableLength ?? 0 }

  constructor(socket, { allowClientData = false, maxClientFrame = MAX_CLIENT_FRAME, onmessage = null } = {}) {
    this.#socket = socket
    this.#allowClientData = allowClientData === true
    this.#maxClientFrame = Number.isSafeInteger(maxClientFrame) && maxClientFrame > 0
      ? maxClientFrame
      : MAX_CLIENT_FRAME
    this.onmessage = typeof onmessage === 'function' ? onmessage : null
    socket.setNoDelay?.(true)
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', () => this.#notifyClose())
    socket.on('close', () => this.#notifyClose())
  }

  /**
   * 完成握手并接管这条 socket；head 是升级请求里已经读到、属于 WebSocket 的字节。
   * options 透传给连接：接手页传 allowClientData / maxClientFrame / onmessage，
   * 预览面板不传，保持单向。失败抛 WsHandshakeError，调用方按 status 回普通 HTTP 错误。
   */
  static accept(request, socket, head, options = {}) {
    const headers = request.headers
    if (String(headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      throw new WsHandshakeError(400, '需要 WebSocket 升级')
    }
    const connection = String(headers.connection ?? '').toLowerCase().split(',').map((value) => value.trim())
    if (!connection.includes('upgrade')) throw new WsHandshakeError(400, 'Connection 头缺少 Upgrade')
    const key = headers['sec-websocket-key']
    if (typeof key !== 'string' || key.length === 0) {
      throw new WsHandshakeError(400, '缺少 Sec-WebSocket-Key')
    }
    if (String(headers['sec-websocket-version'] ?? '') !== '13') {
      throw new WsHandshakeError(426, '只支持 WebSocket 13', { 'Sec-WebSocket-Version': '13' })
    }
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ]
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    const peer = new WsConnection(socket, options)
    if (head !== undefined && head.length > 0) peer.#onData(head)
    return peer
  }

  /**
   * 应用层心跳：定时发 ping，超过 timeoutMs 没收到任何入站帧就关闭。
   * 半开的 socket 不会产生 close 事件，靠它把过期的观看端和信令端收回。
   */
  startHeartbeat({ intervalMs = 10000, timeoutMs = 30000 } = {}) {
    if (this.#heartbeatTimer !== null || this.#closed) return
    this.#lastSeenAt = Date.now()
    const timer = setInterval(() => {
      if (this.#closed) return
      if (Date.now() - this.#lastSeenAt > timeoutMs) {
        this.close(1001, 'heartbeat timeout')
        return
      }
      this.#write(OPCODE.ping, Buffer.alloc(0))
    }, intervalMs)
    timer.unref?.()
    this.#heartbeatTimer = timer
  }

  stopHeartbeat() {
    if (this.#heartbeatTimer === null) return
    clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = null
  }

  /**
   * 发一帧二进制数据。帧头与载荷分开写再一起刷出，不为每个观看端把载荷再拼一遍：
   * 一帧几十 KB，多个观看端时这条拷贝是纯浪费。cork 保证两个 write 落进同一个 TCP 段。
   */
  sendBinary(payload) {
    if (this.#closed) return false
    const socket = this.#socket
    socket.cork?.()
    try {
      const headerOk = socket.write(frameHeader(OPCODE.binary, payload.length))
      return socket.write(payload) && headerOk
    } finally {
      socket.uncork?.()
    }
  }

  sendText(text) {
    if (this.#closed) return false
    return this.#socket.write(encodeFrame(OPCODE.text, Buffer.from(text, 'utf8')))
  }

  /** 先回 close 帧再断开：对端才能区分「正常收尾」与断线 */
  close(code = 1000, reason = '') {
    if (this.#closed) return
    this.#closed = true
    this.stopHeartbeat()
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
    payload.writeUInt16BE(code, 0)
    payload.write(reason, 2)
    try { this.#socket.write(encodeFrame(OPCODE.close, payload)) } catch { /* 对端已经走了 */ }
    this.#socket.end()
    this.#notifyClose()
  }

  #notifyClose() {
    if (this.#notified) return
    this.#notified = true
    this.onclose?.()
  }

  #write(opcode, payload) {
    if (this.#closed) return
    this.#socket.write(encodeFrame(opcode, payload))
  }

  #dispatch(opcode, payload) {
    this.#lastSeenAt = Date.now()
    if (opcode === OPCODE.ping) { this.#write(OPCODE.pong, payload); return }
    if (opcode === OPCODE.pong) return
    if (opcode === OPCODE.close) { this.close(1000); return }
    if (opcode === OPCODE.text || opcode === OPCODE.binary) {
      if (!this.#allowClientData) {
        // 预览通道是单向的：收到数据帧说明对端不是面板
        this.close(1003, 'unexpected data frame')
        return
      }
      if (typeof this.onmessage !== 'function') return
      try {
        this.onmessage(payload, opcode === OPCODE.binary)
      } catch {
        this.close(1011, 'message handler failed')
      }
      return
    }
    this.close(1002, 'unknown opcode')
  }

  #onData(chunk) {
    if (this.#closed) return
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    while (this.#buffer.length >= 2) {
      const first = this.#buffer[0]
      const second = this.#buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.#buffer.length < 4) return
        length = this.#buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.#buffer.length < 10) return
        const big = this.#buffer.readBigUInt64BE(2)
        if (big > BigInt(this.#maxClientFrame)) { this.close(1009, 'frame too large'); return }
        length = Number(big)
        offset = 10
      }
      if (length > this.#maxClientFrame) { this.close(1009, 'frame too large'); return }
      const maskLength = masked ? 4 : 0
      if (this.#buffer.length < offset + maskLength + length) return
      const raw = this.#buffer.subarray(offset + maskLength, offset + maskLength + length)
      const payload = masked ? unmask(raw, this.#buffer.subarray(offset, offset + 4)) : raw
      this.#buffer = this.#buffer.subarray(offset + maskLength + length)
      if (!fin) { this.close(1003, 'fragmented message'); return }
      this.#dispatch(opcode, payload)
    }
  }
}