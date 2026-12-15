// 会话内 helper 的本机回环客户端：热路径（截取画面、移动、点击、输入）都走这里。
// 端口与令牌由 helper 自己写进登记文件，所以连接前要先读那份文件；helper 由 HKCU Run 项在子会话登录时拉起。
import http from 'node:http'

const RETRY_INTERVAL_MS = 250
// 对端按 keep-alive 关掉连接只是换一条 socket，连续失败才说明 helper 真的没了
const TRANSPORT_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE'])
const DEAD_AFTER_FAILURES = 2

export class HelperClient {
  #options
  #endpoint
  #agent
  #dead = false
  #failures = 0
  #sequence = 0

  constructor(options) {
    this.#options = options
  }

  get endpoint() { return this.#endpoint }
  get connected() { return this.#endpoint !== undefined && !this.#dead }

  /**
   * 连到指定端点；在超时窗口内反复重试，因为 helper 可能还没被登录项拉起。
   * 复用已有端点（adopt）时传短超时：那边没有“等登录”这回事，连不上就是没活着。
   */
  async open(endpoint, timeoutMs = this.#options.helperConnectTimeoutMs) {
    const deadline = Date.now() + timeoutMs
    let lastError
    for (;;) {
      try {
        await this.#ping(endpoint)
        this.#endpoint = endpoint
        this.#dead = false
        this.#agent ??= new http.Agent({ keepAlive: true, maxSockets: 16 })
        return
      } catch (error) {
        lastError = error
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, RETRY_INTERVAL_MS))
      }
    }
    throw new Error(`连不上 helper 端点 127.0.0.1:${endpoint?.port ?? '?'}：${lastError?.message ?? 'unknown'}`)
  }

  #ping(endpoint) {
    // 令牌不对时端点照样回包，200 才算连上
    return this.#call('GET', '/ping', undefined, endpoint, 3000).then((message) => {
      if (!message.ok) throw new Error(`helper 端点拒绝访问（${message.error ?? 'unauthorized'}）`)
      return message
    })
  }

  /**
   * 发一条命令并等应答。
   * timeoutMs 用于长命令（exec 要等子进程跑完）：默认值足以覆盖截取画面/点击这类热路径，
   * 但绝不能用它去卡一条跑了十几秒的命令行。
   */
  request(cmd, extra = {}, timeoutMs = this.#options.commandTimeoutMs) {
    if (!this.connected) return Promise.reject(new Error('helper 未连接'))
    const payload = Buffer.from(JSON.stringify({ id: String(++this.#sequence), cmd, ...extra }), 'utf8')
    return this.#call('POST', '/command', payload, this.#endpoint, timeoutMs).then((message) => {
      if (message.ok) return message
      const error = new Error(message.error ?? 'helper 命令失败')
      // 调用方要按错误码分流（例如 needs_high 换通道），错误码不能只留在文案里
      if (typeof message.error === 'string' && message.error.length > 0) error.code = message.error
      throw error
    })
  }

  #call(method, path, payload, endpoint, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false
      let request
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const timer = setTimeout(() => {
        request?.destroy()
        finish(reject, new Error(`helper ${path} 超时`))
      }, timeoutMs)
      request = http.request({
        host: '127.0.0.1',
        port: endpoint.port,
        path,
        method,
        agent: this.#agent,
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
        },
      }, (response) => {
        const chunks = []
        response.on('data', (chunk) => { chunks.push(chunk) })
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let message
          try { message = JSON.parse(text) } catch {
            finish(reject, new Error(`helper 回包不是 JSON（HTTP ${response.statusCode}）`))
            return
          }
          this.#failures = 0
          finish(resolve, message)
        })
        response.on('error', (error) => finish(reject, error))
      })
      request.on('error', (error) => {
        // 调用方自己的超时不改连接状态；对端关连接只记一次，连续失败才判 helper 没了
        if (TRANSPORT_ERRORS.has(error.code)) {
          this.#failures += 1
          if (this.#failures >= DEAD_AFTER_FAILURES) this.#dead = true
        }
        finish(reject, error)
      })
      request.end(payload)
    })
  }

  close() {
    if (this.#agent !== undefined) {
      try { this.#agent.destroy() } catch { /* 关闭失败不影响结果 */ }
      this.#agent = undefined
    }
    this.#endpoint = undefined
    this.#dead = false
  }
}
