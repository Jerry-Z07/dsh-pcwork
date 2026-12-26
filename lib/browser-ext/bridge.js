// native messaging host 与插件之间的回环桥：只认本机地址与每次启动生成的随机令牌。
// host 由 Chrome/Edge 拉起，从会合文件读地址和令牌，再通过 WebSocket 把扩展的 JSON 帧转给插件。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { WsConnection, WsHandshakeError } from '../ws.js'

export const BRIDGE_FILE_NAME = 'bridge.json'
export const MAX_NATIVE_MESSAGE = 16 * 1024 * 1024

/** 每次 DSH 实例启动生成的握手令牌；不是用户凭据，只在当前进程生命周期有效。 */
export function newBridgeToken() {
  return randomBytes(32).toString('hex')
}

/** 比较两个字符串而不提前退出；长度不同直接为 false。 */
export function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || expected.length !== actual.length) return false
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

/** 只允许回环 IPv4 / IPv6 地址；IPv4 映射的 IPv6 也按回环处理。 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const value = address.toLowerCase()
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
}

/** 会合文件的路径；放在 stateDir 下，和已有 PCWork 状态文件同层。 */
export function bridgeFilePath(stateDir) {
  return join(stateDir, 'browser-ext', BRIDGE_FILE_NAME)
}

/** 把本实例的回环地址与令牌写进会合文件；文件只给当前用户读。 */
export async function writeRendezvous(file, { url, token, pid = process.pid, now = Date.now() }) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const payload = { version: 1, url, token, pid, updatedAt: now }
  await writeFile(file, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  return payload
}

/** 读会合文件并做最小校验；读不到或形状不对返回 undefined。 */
export async function readRendezvous(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (value?.version !== 1 || typeof value.url !== 'string' || typeof value.token !== 'string') return undefined
    if (!Number.isInteger(value.pid) || value.pid <= 0) return undefined
    return value
  } catch {
    return undefined
  }
}

/** 把 Chrome native messaging 的 4 字节小端长度帧编码成 Buffer。 */
export function encodeNativeMessage(value, maxBytes = MAX_NATIVE_MESSAGE) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (body.length > maxBytes) throw new Error(`native message too large: ${body.length} > ${maxBytes}`)
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

/**
 * 从一个可增长缓冲里解出尽可能多的消息；不足一帧或超长时把剩余部分留给下次。
 * @returns {{messages: unknown[], rest: Buffer, error?: Error}}
 */
export function decodeNativeFrames(buffer, maxBytes = MAX_NATIVE_MESSAGE) {
  let rest = buffer
  const messages = []
  for (;;) {
    if (rest.length < 4) return { messages, rest }
    const length = rest.readUInt32LE(0)
    if (length > maxBytes) return { messages, rest, error: new Error(`native message too large: ${length} > ${maxBytes}`) }
    if (rest.length < 4 + length) return { messages, rest }
    const body = rest.subarray(4, 4 + length)
    rest = rest.subarray(4 + length)
    try {
      messages.push(JSON.parse(body.toString('utf8')))
    } catch (error) {
      return { messages, rest, error: new Error(`invalid native message JSON: ${error.message}`) }
    }
  }
}

/** 读流上的帧并逐条交给 onMessage；onError 用来让调用方关闭连接。 */
export function createNativeMessageReader(onMessage, { maxBytes = MAX_NATIVE_MESSAGE, onError } = {}) {
  let chunks = []
  let buffered = 0
  return (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(bytes)
    buffered += bytes.length
    if (buffered < 4) return
    const head = chunks[0].length >= 4 ? chunks[0] : Buffer.concat(chunks, 4)
    const length = head.readUInt32LE(0)
    if (length > maxBytes) {
      onError?.(new Error(`native message too large: ${length} > ${maxBytes}`))
      return
    }
    if (buffered < 4 + length) return
    const result = decodeNativeFrames(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered), maxBytes)
    chunks = result.rest.length === 0 ? [] : [result.rest]
    buffered = result.rest.length
    for (const message of result.messages) onMessage(message)
    if (result.error) onError?.(result.error)
  }
}

/**
 * 插件侧的桥。一个 adapter + browser 对应一个 host 连接（如 workbuddy:edge）。
 * host 只负责转发帧；扩展协议与会话状态由 BrowserExtManager 里的适配器维护。
 */
export class BrowserHostBridge {
  #peers = new Map()

  constructor({ token, logger, onHost, onDisconnect } = {}) {
    this.token = token ?? newBridgeToken()
    this.logger = logger
    this.onHost = onHost
    this.onDisconnect = onDisconnect
    this.hosts = new Map()
  }

  /** 在 webServer 的 upgrade 路由里调用；先查来源与令牌，再完成 WebSocket 握手。 */
  handleUpgrade(request, socket, head) {
    let url
    try { url = new URL(request.url ?? '/', 'http://localhost') } catch { throw new WsHandshakeError(400, 'bad bridge url') }
    const address = request.socket?.remoteAddress ?? request.connection?.remoteAddress
    if (!isLoopbackAddress(address)) throw new WsHandshakeError(403, 'browser bridge is loopback only')
    if (!tokenMatches(this.token, url.searchParams.get('token'))) throw new WsHandshakeError(403, 'browser bridge token rejected')
    let peer
    peer = WsConnection.accept(request, socket, head, {
      allowClientData: true,
      maxClientFrame: MAX_NATIVE_MESSAGE,
      onmessage: (payload, binary) => {
        if (binary) { peer.close(1003, 'binary frame not supported'); return }
        this.#receive(peer, payload.toString('utf8'))
      },
    })
    peer.onclose = () => this.#close(peer)
    this.#peers.set(peer, { hostId: undefined })
    return peer
  }

  #receive(peer, text) {
    let message
    try { message = JSON.parse(text) } catch { peer.close(1003, 'invalid json'); return }
    const state = this.#peers?.get(peer)
    if (state === undefined) return
    if (state.hostId === undefined) {
      if (message?.type !== 'hello' || typeof message.adapter !== 'string' || typeof message.browser !== 'string') {
        peer.close(1008, 'hello required')
        return
      }
      if (!/^[a-z0-9-]+$/.test(message.adapter) || !['chrome', 'edge'].includes(message.browser)) {
        peer.close(1008, 'invalid host identity')
        return
      }
      const hostId = `${message.adapter}:${message.browser}`
      const previous = this.hosts.get(hostId)
      if (previous !== undefined) {
        previous.peer?.close(1000, 'replaced by new host')
      }
      const host = {
        hostId,
        adapter: message.adapter,
        browser: message.browser,
        peer,
        send(payload) { peer.sendText(JSON.stringify({ type: 'frame', payload })) },
        close(code = 1000, reason = '') { peer.close(code, reason) },
      }
      state.hostId = hostId
      this.hosts.set(hostId, host)
      this.onHost?.(host)
      return
    }
    if (message?.type === 'frame') {
      const host = this.hosts.get(state.hostId)
      host?.onFrame?.(message.payload)
    }
  }

  #close(peer) {
    const state = this.#peers?.get(peer)
    if (state === undefined) return
    this.#peers.delete(peer)
    if (state.hostId !== undefined) {
      const host = this.hosts.get(state.hostId)
      if (host?.peer === peer) {
        this.hosts.delete(state.hostId)
        this.onDisconnect?.(host)
      }
    }
  }

  /** 向一个 host 发送扩展帧；连接已断开返回 false。 */
  send(hostId, payload) {
    const host = this.hosts.get(hostId)
    if (host === undefined) return false
    host.send(payload)
    return true
  }

  close() {
    for (const host of [...this.hosts.values()]) host.close(1001, 'bridge closed')
    this.hosts.clear()
  }
}
