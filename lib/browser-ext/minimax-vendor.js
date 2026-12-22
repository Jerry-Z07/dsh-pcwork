// MiniMax 原厂 relay 的本地 client。relay 由 Chrome/Edge 的 native host 拉起，
// 在命名管道上已经支持多个 client；PCWork 作为另一个 client 接入，不替换原厂文件与注册项。
import { createConnection } from 'node:net'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BrowserExtError, extensionFailure } from './actions.js'

function defaultRunDir() {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  return join(local, 'mcode-browser', 'run')
}

function lineSplitter(onLine) {
  let buffer = ''
  return (chunk) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) onLine(line)
    }
  }
}

/** 读取 relay 的 pipe 名和认证 token；不存在的字段都当没有可接的 relay。 */
export async function readMiniMaxRelayState({ runDir = defaultRunDir(), browser = 'edge' } = {}) {
  try {
    const pipeId = (await readFile(join(runDir, 'pipe-id'), 'utf8')).trim()
    if (!/^[0-9a-f]{32}$/i.test(pipeId)) return undefined
    const meta = JSON.parse(await readFile(join(runDir, `browser-${browser}.json`), 'utf8'))
    if (typeof meta?.token !== 'string' || meta.token.length === 0) return undefined
    if (Number.isInteger(meta.pid) && meta.pid > 0) {
      try { process.kill(meta.pid, 0) } catch { return undefined }
    }
    return { pipeId, token: meta.token, pid: meta.pid, pipeName: `\\\\.\\pipe\\mcode-browser-${browser}-${pipeId}` }
  } catch {
    return undefined
  }
}

/** 与原厂 relay 的 pipe 协议 client；与 MiniMaxConnection 暴露同样的 call/connected 形状。 */
export class MiniMaxVendorConnection {
  constructor({ state, socket, timeoutMs = 60000, logger, onDisconnect } = {}) {
    this.state = state
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.logger = logger
    this.onDisconnect = onDisconnect
    this.connected = true
    this.nextId = 1
    this.pending = new Map()
  }

  static async connect({ runDir, browser = 'edge', timeoutMs = 60000, logger, createSocket = createConnection, onDisconnect } = {}) {
    const state = await readMiniMaxRelayState({ runDir, browser })
    if (state === undefined) throw new BrowserExtError('vendor_bridge_missing', 'MiniMax Code 原厂 relay 还没有运行')
    const socket = createSocket(state.pipeName)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 MiniMax relay 超时')), 5000)
      timer.unref?.()
      socket.once('connect', () => { clearTimeout(timer); resolve() })
      socket.once('error', (error) => { clearTimeout(timer); reject(error) })
    })
    const connection = new MiniMaxVendorConnection({ state, socket, timeoutMs, logger, onDisconnect })
    connection.#wire()
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MiniMax relay 认证超时')), 5000)
      timer.unref?.()
      connection.auth = { resolve: () => { clearTimeout(timer); resolve() }, reject: (error) => { clearTimeout(timer); reject(error) } }
      socket.write(`${JSON.stringify({ type: 'auth', token: state.token })}\n`)
    })
    connection.connected = true
    return connection
  }

  #wire() {
    this.socket.on('data', lineSplitter((line) => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message?.type === 'auth-ok') {
        this.connected = true
        this.auth?.resolve()
        return
      }
      if (message?.type === 'pong') return
      const pending = this.pending.get(message?.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.ok === true) pending.resolve(message.result ?? null)
      else pending.reject(extensionFailure(message.error))
    }))
    this.socket.on('error', (error) => this.fail(new BrowserExtError('extension_disconnected', error.message)))
    this.socket.on('close', () => this.fail(new BrowserExtError('extension_disconnected', 'MiniMax relay 连接断开')))
  }

  attach() { /* 原厂 relay 已经在扩展连接上发过 hello，不需要再发 */ }

  onMessage() { /* 兼容 MiniMaxAdapter 的接线；vendor 连接自己消费 socket 数据 */ }

  call(tool, args = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.connected) return Promise.reject(new BrowserExtError('extension_disconnected', 'MiniMax relay 已断开'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowserExtError('extension_timeout', `MiniMax Code 扩展 ${tool} 超过 ${timeoutMs}ms 未返回`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try { this.socket.write(`${JSON.stringify({ id, tool, args })}\n`) } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new BrowserExtError('extension_disconnected', error.message))
      }
    })
  }

  fail(error) {
    if (!this.connected && this.pending.size === 0) return
    this.connected = false
    this.auth?.reject?.(error)
    this.auth = undefined
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error instanceof BrowserExtError ? error : new BrowserExtError('extension_disconnected', error?.message ?? String(error)))
    }
    this.pending.clear()
    try { this.socket.destroy() } catch { /* 已断开 */ }
    this.onDisconnect?.(error)
  }
}
