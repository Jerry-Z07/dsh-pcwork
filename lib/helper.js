// 会话内 helper 的命名管道客户端：热路径（截取画面、移动、点击、输入）都走这里。
// helper 由 HKCU Run 项在子会话登录时拉起，所以连接要允许重试等待。
import { connect } from 'node:net'

const RETRY_INTERVAL_MS = 250

export class HelperClient {
  #options
  #socket
  #buffer = ''
  #pending = new Map()
  #sequence = 0
  #pipeName
  #closed = true

  constructor(options) {
    this.#options = options
  }

  get pipeName() { return this.#pipeName }
  get connected() { return !this.#closed && this.#socket !== undefined }

  /**
   * 连到指定管道；在超时窗口内反复重试，因为 helper 可能还没被登录项拉起。
   * 复用已有管道（adopt）时传短超时：那边没有“等登录”这回事，连不上就是没活着。
   */
  async open(pipeName, timeoutMs = this.#options.helperConnectTimeoutMs) {
    this.#pipeName = pipeName
    const deadline = Date.now() + timeoutMs
    let lastError
    for (;;) {
      try {
        await this.#dial(pipeName)
        return
      } catch (error) {
        lastError = error
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS))
      }
    }
    throw new Error(`连不上 helper 管道 ${pipeName}：${lastError?.message ?? 'unknown'}`)
  }

  #dial(pipeName) {
    return new Promise((resolve, reject) => {
      const socket = connect(`\\\\.\\pipe\\${pipeName}`)
      const onError = (error) => {
        socket.destroy()
        reject(error)
      }
      socket.once('error', onError)
      socket.once('connect', () => {
        socket.off('error', onError)
        this.#adopt(socket)
        resolve()
      })
    })
  }

  #adopt(socket) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', (error) => this.#failAll(error))
    socket.on('close', () => {
      this.#closed = true
      this.#failAll(new Error('helper 管道已断开'))
    })
    this.#socket = socket
    this.#closed = false
  }

  #onData(chunk) {
    this.#buffer += chunk
    for (;;) {
      const index = this.#buffer.indexOf('\n')
      if (index < 0) break
      const line = this.#buffer.slice(0, index).trim()
      this.#buffer = this.#buffer.slice(index + 1)
      if (line.length === 0) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const key = String(message.id)
      const pending = this.#pending.get(key)
      if (pending === undefined) continue
      this.#pending.delete(key)
      if (message.ok) pending.resolve(message)
      else {
        const error = new Error(message.error ?? 'helper 命令失败')
        // 调用方要按错误码分流（例如 needs_high 换通道），错误码不能只留在文案里
        if (typeof message.error === 'string' && message.error.length > 0) error.code = message.error
        pending.reject(error)
      }
    }
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }

  /**
   * 发一条命令并等应答。
   * timeoutMs 用于长命令（exec 要等子进程跑完）：默认值对截取画面/点击这类热路径够用，
   * 但绝不能拿它去卡一条跑了十几秒的命令行。
   */
  request(cmd, extra = {}, timeoutMs = this.#options.commandTimeoutMs) {
    if (!this.connected) return Promise.reject(new Error('helper 未连接'))
    const id = String(++this.#sequence)
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`helper 命令 ${cmd} 超时`))
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
    this.#socket.write(`${JSON.stringify({ id, cmd, ...extra })}\n`)
    return promise
  }

  close() {
    if (this.#socket !== undefined) {
      try { this.#socket.destroy() } catch { /* 关闭失败不影响结果 */ }
      this.#socket = undefined
    }
    this.#closed = true
    this.#failAll(new Error('helper 已关闭'))
  }
}