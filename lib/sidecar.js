// 主机侧侧车的进程客户端：一进程一会话，stdout 收 JSON 事件与应答，stdin 发 JSON 命令。
// 进程由 DSH 的 subprocess 服务托管，插件卸载时随服务一起回收。
//
// 两条传输：local 由插件自己 spawn，走控制台管道；service 由已安装的 SYSTEM 服务把侧车投进
// 当前会话，没有控制台，事件与命令改走宿主在 127.0.0.1 上监听的 TCP 连接（一次性 nonce 握手）。
// 不用命名管道：客户端与侧车完整性级别可能不同，Node 建的管道 DACL 不接受跨完整性连接。
// 投递方式两条：launch 借调用方会话令牌（il=medium），token 走 WTSQueryUserToken 的完整令牌。
// 令牌级别、被投递目录的标签与 RDP 传输的实测结论见 `.trellis/spec/child-session.md`。
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { launchViaLauncher, spawnWithToken } from './launcher.js'
import { readLogTail } from './log-retention.js'
import { quoteArg, sidecarArgv } from './options.js'

/** 从一个可读流里按行切 JSON */
function lineReader(stream, onLine) {
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length > 0) onLine(line)
    }
  })
}

/** 退出码里只有 7 有确定含义：子会话开关没开。其余保持原样，细节看日志末尾。 */
function sidecarExitError(outcome) {
  if (outcome.exitCode === 7) {
    return new Error('侧车无法打开子会话开关（child sessions disabled）：在 PCWork 面板点「安装并开启」（一次 UAC，需要本机确认），或重启后再试')
  }
  return new Error(`sidecar exit code=${outcome.exitCode} signal=${outcome.signal}`)
}

export class SidecarClient {
  #ctx
  #options
  #handle = undefined
  #socket = undefined
  #server = undefined
  #ipcPort = 0
  #ipcToken = undefined
  #pending = new Map()
  #sequence = 0
  #ready
  #port = 0
  #sessionId = 0
  #closed = false
  #events = []
  #transport = 'local'
  #servicePid = 0
  #pendingPassword = undefined
  #il = undefined

  constructor(ctx, options) {
    this.#ctx = ctx
    this.#options = options
  }

  get port() { return this.#port }
  get sessionId() { return this.#sessionId }
  get il() { return this.#il }

  /** 启动侧车并等到它报告会话与预览端口就绪 */
  async start({ passwordMode, passwordArg, resetSession, viaService } = {}) {
    if (viaService) return this.#startViaService({ resetSession, ...viaService })

    const argv = sidecarArgv(this.#options, { httpPort: 0, passwordMode, passwordArg, resetSession })
    const handle = this.#ctx.subprocess.spawn({
      argv,
      cwd: this.#options.stateDir,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 2000,
    })
    this.#handle = handle

    this.#ready = new Promise((resolve, reject) => {
      this.#settle = { resolve, reject }
    })

    lineReader(handle.stdout, (line) => this.#onLine(line))
    lineReader(handle.stderr, (line) => this.#ctx.logger?.debug?.(`[pcwork sidecar] ${line}`))

    handle.done.then((outcome) => {
      this.#closed = true
      const error = sidecarExitError(outcome)
      this.#failAll(error)
      this.#settle?.reject(error)
    }, (error) => {
      this.#closed = true
      this.#failAll(error)
      this.#settle?.reject(error)
    })

    // 密码走 stdin 首行：命令行与磁盘都不承载明文
    if (passwordMode === 'stdin') {
      handle.stdin.write(`${JSON.stringify(passwordArg)}\n`)
    }

    const timer = setTimeout(() => {
      // 先把「现在什么状态」要到日志里，再报错：侧车自己的等待窗口通常比这里长，
      // 不主动索要的话，宿主收尾时它还没写过任何结论行。
      try { this.#handle?.stdin.write('{"id":"diag","cmd":"diag"}\n') } catch { }
      this.#settle?.reject(new Error(`sidecar 未在 ${this.#options.connectTimeoutMs}ms 内就绪`))
      this.#settle = undefined
    }, this.#options.connectTimeoutMs)

    try {
      await this.#ready
      return { port: this.#port, sessionId: this.#sessionId, transport: 'local' }
    } catch (error) {
      // 建会话失败的真实原因在侧车日志末尾（RDP 状态脉冲 + 会话表）。把它带回来，
      // 宿主看到的就不再是一句「未在 N 毫秒内就绪」。留一拍让主线程把 diag 快照写下去。
      await new Promise((resolve) => setTimeout(resolve, 400))
      const tail = await readLogTail(this.#options.logDir)
      if (this.#il !== undefined && !this.#il.startsWith('Medium')) {
        error.message += `\n侧车令牌级别 ${this.#il}：子会话传输只有 Medium 能拿到，这条路线注定失败`
      }
      if (tail.includes('child sessions disabled')) {
        error.message += '\n子会话开关没开：在 PCWork 面板点「安装并开启」（一次 UAC，需要本机确认），或重启后再试'
      }
      if (tail.length > 0) error.message = `${error.message}\n侧车日志末尾:\n${tail}`
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 服务投递：宿主先在本机回环上建一条 TCP 监听当服务端，再让 SYSTEM 服务把侧车投进当前
   * 会话，侧车启动后连回这条监听（没有控制台可用）。凭据留在插件/侧车这一侧：dpapi 模式
   * 由侧车自己解，服务进程既不碰凭据，命令行上也没有明文。
   * @param {{pid?: number, session?: number, password?: string, dpapiPath?: string,
   *          dpapiEntropy?: string, resetSession?: boolean, delivery?: 'launch'}} service
   */
  async #startViaService(service) {
    const { pid, session, password, dpapiPath, dpapiEntropy, resetSession } = service
    const delivery = service.delivery ?? 'launch'
    this.#transport = 'service'

    const token = randomUUID()
    // 先把监听建起来：端口由系统分配，侧车的命令行要带着它
    await this.#listen(token)

    // 侧车自己也跑在用户会话里（完整令牌），所以 DPAPI 让侧车自己解，明文不上连接；
    // 只有 env 模式没有 blob，才把明文写在握手之后的第一行（与本地 stdin 模式同构）。
    const argv = sidecarArgv(this.#options, {
      httpPort: 0,
      passwordMode: dpapiPath ? 'dpapi' : (password ? 'stdin' : 'none'),
      passwordArg: dpapiPath ?? undefined,
      resetSession,
      ipcPort: this.#ipcPort,
      ipcToken: token,
    })
    if (!dpapiPath && password) this.#pendingPassword = password

    this.#ready = new Promise((resolve, reject) => {
      this.#settle = { resolve, reject }
    })

    let reply
    try {
      // 只让服务做一件事：把侧车拉进目标会话。delivery 决定用谁的令牌：
      //   launch：借调用方自己的登录会话令牌（il=medium），也就是「没有提权进程参与提权，
      //             只是借用一次创建进程的能力」；
      //   token ：服务端自己用 WTSQueryUserToken 的链接令牌造 High 进程。
      const request = {
        ...(pid !== undefined ? { pid } : {}),
        ...(session !== undefined ? { session } : {}),
        exe: argv[0],
        args: argv.slice(1).map(quoteArg).join(' '),
      }
      reply = delivery === 'launch'
        ? await launchViaLauncher({ ...request, il: 'medium' })
        : await spawnWithToken(request)
    } catch (error) {
      await this.#closeServer()
      throw error
    }
    this.#servicePid = reply?.pid ?? 0

    const timer = setTimeout(() => {
      try { this.#write('{"id":"diag","cmd":"diag"}') } catch { /* 通道可能已经断了 */ }
      this.#settle?.reject(new Error(
        `侧车未在 ${this.#options.connectTimeoutMs}ms 内就绪（服务投递 pid=${this.#servicePid}）`,
      ))
      this.#settle = undefined
    }, this.#options.connectTimeoutMs)

    try {
      await this.#ready
      return { port: this.#port, sessionId: this.#sessionId, transport: 'service', delivery, pid: this.#servicePid }
    } catch (error) {
      await new Promise((resolve) => setTimeout(resolve, 400))
      const tail = await readLogTail(this.#options.logDir)
      if (this.#il !== undefined && !this.#il.startsWith('Medium')) {
        error.message += `\n侧车令牌级别 ${this.#il}：子会话传输只有 Medium 能拿到，这条路线注定失败`
      }
      if (tail.includes('child sessions disabled')) {
        error.message += '\n子会话开关没开：在 PCWork 面板点「安装并开启」（一次 UAC，需要本机确认），或重启后再试'
      }
      if (tail.length > 0) error.message = `${error.message}\n侧车日志末尾:\n${tail}`
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  #listen(token) {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => this.#handshake(socket, token))
      const onError = (error) => reject(error)
      server.once('error', onError)
      // 只监听回环：端口给 0 让系统分配，侧车从命令行拿到具体端口
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError)
        server.on('error', (error) => {
          this.#ctx.logger?.debug?.(`[pcwork sidecar] ipc server ${error.message}`)
        })
        this.#server = server
        this.#ipcToken = token
        this.#ipcPort = server.address().port
        resolve()
      })
    })
  }

  /** 侧车连上来先发一行 nonce：本机任何进程都能连这个端口，握手是唯一的门。 */
  #handshake(socket, token) {
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk
      const index = buffer.indexOf('\n')
      if (index < 0) return
      const line = buffer.slice(0, index).trim()
      const rest = buffer.slice(index + 1)
      socket.removeListener('data', onData)
      socket.pause()
      if (line !== token) {
        this.#ctx.logger?.warn?.('[pcwork sidecar] ipc 握手失败，丢弃这条连接')
        socket.destroy()
        return
      }
      this.#attach(socket, rest)
    }
    socket.setEncoding('utf8')
    socket.on('data', onData)
  }

  #attach(socket, leftover = '') {
    this.#socket = socket
    socket.resume()
    // stdin 密码模式：侧车在启动阶段就把第一条命令行当密码读，握手通过后立刻发它
    if (this.#pendingPassword !== undefined) {
      socket.write(`${JSON.stringify(this.#pendingPassword)}\n`)
      this.#pendingPassword = undefined
    }
    socket.on('error', (error) => {
      this.#closed = true
      this.#failAll(error)
      this.#settle?.reject(error)
      this.#settle = undefined
    })
    socket.on('close', () => {
      this.#closed = true
      const error = new Error('侧车管道已断开')
      this.#failAll(error)
      this.#settle?.reject(error)
      this.#settle = undefined
    })
    lineReader(socket, (line) => this.#onLine(line))
    // 握手时可能一口气把后续事件也读进来了，先按行补喂
    for (const line of leftover.split('\n')) {
      if (line.trim().length > 0) this.#onLine(line)
    }
  }

  #write(line) {
    if (this.#socket !== undefined) {
      this.#socket.write(`${line}\n`)
      return
    }
    this.#handle.stdin.write(`${line}\n`)
  }

  async #closeServer() {
    const server = this.#server
    this.#server = undefined
    if (server === undefined) return
    await new Promise((resolve) => { server.close(() => resolve()) })
  }

  #settle

  #onLine(line) {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.event === 'ready') {
      this.#port = message.port
      this.#sessionId = message.session
      this.#settle?.resolve(message)
      this.#settle = undefined
      return
    }
    if (message.event === 'identity') {
      // 侧车自己在日志里报的令牌级别：宿主靠它判断这条路线能不能成
      this.#il = message.il
      return
    }
    if (message.event === 'session') {
      this.#sessionId = message.id
      return
    }
    if (message.event === 'error') {
      const error = new Error(`sidecar ${message.code}: ${message.message}`)
      error.code = message.code
      this.#settle?.reject(error)
      this.#settle = undefined
      return
    }
    if (typeof message.id === 'string') {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else pending.reject(new Error(message.error))
    }
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }

  /** 发一条命令并等应答 */
  async request(cmd, extra = {}) {
    if (this.#closed || (this.#handle === undefined && this.#socket === undefined)) {
      throw new Error('sidecar 未运行')
    }
    const id = String(++this.#sequence)
    const payload = JSON.stringify({ id, cmd, ...extra })
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`侧车命令 ${cmd} 超时`))
      }, this.#options.commandTimeoutMs)
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
    this.#write(payload)
    return promise
  }

  /** 抓一帧并写到指定路径，返回 {path,width,height} */
  async snapshot(path) {
    return this.request('snapshot', { path })
  }

  /** 动态改远端桌面分辨率：宿主窗口跟着改尺寸，抓帧尺寸随之变化 */
  async resize(width, height, scale = 100) {
    return this.request('display', { width, height, scale })
  }

  async status() {
    return this.request('status')
  }

  /** 断开并回收侧车进程 */
  async close() {
    if (this.#handle === undefined && this.#socket === undefined) return
    try { await this.request('close') } catch { /* 已经不在就继续收尾 */ }
    if (this.#transport === 'service') {
      // 侧车是服务投递的 High 进程，插件杀不掉它：靠 close 命令让它自己走 Cleanup 后退出
      try { this.#socket?.end() } catch { /* 收尾失败不阻塞 */ }
      await this.#closeServer()
    } else {
      try { this.#handle.terminate() } catch { /* 收尾失败不阻塞 */ }
      try { await this.#handle.waitForExit() } catch { /* 同上 */ }
    }
    this.#handle = undefined
    this.#socket = undefined
    this.#closed = true
  }
}