// 主桌面后端：用户的交互式桌面。
//
// 与独立桌面后端的区别不在命令，而在代价：主桌面上的一次点击打到的是用户正在用的程序，
// 所以这里多做三件事。所有动作都绑在租约上（观测换租约，租约限次数与寿命）、动作前先看
// 用户有没有动过键鼠、坐标一律用屏幕物理像素并原样交给 broker。
//
// broker（native/desktop/Broker.cs）是唯一常驻进程：抓帧、UIA、合成指针、低级钩子都在它里面。
// 它必须从工作区之外启动（沙箱给工作区打的 Low 标签会让合成指针设备建不起来），所以走
// lib/native-stage.js 的暂存目录。
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { cropSnapshot } from './image-ops.js'
import { regionOfShot } from './coordinates.js'

/** 主桌面接的命令。命令行与会话控制不在这里：它们仍在独立桌面执行。 */
const MAIN_COMMANDS = new Set([
  'snapshot',
  'uiProbe', 'uiTree', 'uiClick', 'uiSetValue',
  'click', 'type', 'key', 'wheel',
  'waitUser',
])

/** 会改变桌面状态的命令：成功后观测作废，逼调用方重新看一眼再动。 */
const MUTATING = new Set(['uiClick', 'uiSetValue', 'click', 'type', 'key', 'wheel'])

/**
 * 一次允许管多久：这期间连续操作不再询问，空闲超过该时长后需要重新授权。
 * 用户被抢占、交接、关会话时也立刻作废，下一段操作重新问。
 */
const TAKEOVER_IDLE_MS = 60000

/**
 * 请求文案过管道前的上限（字符）。牌子一行只放得下 24 个字，broker 端还会再截一次；
 * 这里先收敛是为了不让整段话穿过管道、也不再回来占日志。
 */
const REASON_MAX = 200

/**
 * 撞到更高完整性级别的窗口时，Medium 的 broker 一律碰不到：UIA 读不到树、注入被丢、抓帧被拒。
 * 这时走一次 UAC 起一个 High 的 broker，它连这条固定管道；之后所有命令都改投它。
 * 管道名固定（不带随机后缀），因为新起的那份进程没法从宿主继承名字。
 */
const HIGH_PIPE = 'pcwork-desktop-high'

/** 等提权代理连上来的轮询间隔，以及默认愿意等多久（UAC 提示框在用户点之前一直挂着）。 */
const ELEVATE_POLL_MS = 400
const ELEVATE_TIMEOUT_MS = 60000

/**
 * Medium broker 多久没有命令就自己退（秒）。主桌面只是偶尔用到，常驻会白占几十 MB；
 * High broker 不设这个上限：起它要一次 UAC，退出后再用等于让用户再点一次。
 */
const MEDIUM_IDLE_SECONDS = 300

/** 提权后可以静默重放的 broker 命令：不改桌面状态，重放不会多动一下。 */
const REPLAYABLE = new Set(['capture', 'tree'])

/** 把请求文案压成一行并截断：换行、制表符、连续空格都收成一个空格。 */
export function oneLineReason(reason) {
  if (typeof reason !== 'string') return ''
  return reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX)
}

/** 还没得到用户同意就要动键鼠。动作总线把它透成 needs_confirmation，模型据此去问用户。 */
function takeoverNeeded() {
  const error = new Error('要在主桌面上动键鼠。先问用户一句，同意后带 allowTakeover: true 再调；用户已经点名了这个窗口就直接带，不用再问；这段连续操作里不再问')
  error.code = 'needs_confirmation'
  error.risk = { category: 'takeover', matched: ['动键鼠'] }
  return error
}

/**
 * 还没得到用户同意就要拉 UAC。UAC 是安全桌面上的系统框，会盖住用户正在打的字，
 * 所以它必须先问用户一句，而不是由一次读动作直接弹出来。
 */
function elevateNeeded() {
  const error = new Error('目标窗口在更高的完整性级别上，要拉起提权代理（一次 UAC）。先询问用户，同意后带 allowElevate: true 再调')
  error.code = 'needs_confirmation'
  error.risk = { category: 'elevate', matched: ['提权'] }
  return error
}

const RETRY_INTERVAL_MS = 200

/**
 * 命名管道客户端。和 lib/helper.js 的区别：这里要获取到完整回包（reason、lane、degraded），
 * 不能把失败折成一句 error 文案。
 */
export class BrokerClient {
  #socket
  #buffer = ''
  #pending = new Map()
  #sequence = 0
  #onClose
  #closing = false

  constructor({ onClose } = {}) {
    this.#onClose = typeof onClose === 'function' ? onClose : undefined
  }

  get connected() { return this.#socket !== undefined }

  set onClose(handler) {
    this.#onClose = typeof handler === 'function' ? handler : undefined
  }

  async open(pipeName, timeoutMs) {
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
    throw new Error(`连不上主桌面管道 ${pipeName}：${lastError?.message ?? 'unknown'}`)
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
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => this.#onData(chunk))
        socket.on('error', (error) => this.#failAll(socket, error))
        socket.on('close', () => this.#failAll(socket))
        this.#socket = socket
        this.#buffer = ''
        this.#closing = false
        resolve()
      })
    })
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
      const pending = this.#pending.get(String(message.id))
      if (pending === undefined) continue
      this.#pending.delete(String(message.id))
      pending.resolve(message)
    }
  }

  /**
   * 管道断开：在途请求一起失败，并且只向上通知一次。
   * error 与 close 常成对出现，两者都走这里；主动 close 触发的 close 不算断线。
   */
  #failAll(socket, cause) {
    if (this.#socket !== socket) return
    this.#socket = undefined
    this.#buffer = ''
    const error = new Error('主桌面 broker 连接已断开')
    error.code = 'desktop_disconnected'
    if (cause !== undefined) error.cause = cause
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    if (this.#closing) return
    this.#onClose?.(error)
  }

  request(command, extra = {}, timeoutMs = 15000) {
    if (this.#socket === undefined) {
      return Promise.reject(Object.assign(new Error('主桌面 broker 未连接'), { code: 'desktop_disconnected' }))
    }
    const id = String(++this.#sequence)
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`主桌面命令 ${command} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
    this.#socket.write(`${JSON.stringify({ id, cmd: command, ...extra })}\n`)
    return promise
  }

  close() {
    const socket = this.#socket
    this.#closing = true
    if (socket === undefined) return
    this.#socket = undefined
    this.#buffer = ''
    const error = Object.assign(new Error('主桌面 broker 客户端已关闭'), { code: 'desktop_disconnected' })
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    try { socket.destroy() } catch { /* 断开失败不影响结果 */ }
  }
}

/** broker 回的完整性级别是 "High(12288)" 这种字符串。 */
function isHigh(il) {
  return typeof il === 'string' && (il.startsWith('High') || il.startsWith('System'))
}

/** broker 的失败回包折成带原因码的错误，动作总线据此区分 preempted / stale / blocked。 */
function failOf(reply) {
  const error = new Error(reply.detail ?? reply.reason ?? '主桌面动作失败')
  if (typeof reply.reason === 'string') {
    error.code = reply.reason === 'preempted' ? 'preempted' : reply.reason === 'stale' ? 'stale' : 'blocked'
    error.reason = reply.reason
  }
  return error
}

export class DesktopBackend {
  #options
  #logger
  #child
  /** 插件自己起的 Medium broker；不提权时它是唯一后端。 */
  #medium
  /** UAC 起的高完整性 broker：起来之后命令全投它，租约与观测号随之重置。 */
  #high
  /** 正在跑的提权过程：同时撞上高 IL 目标的调用共用这一次 UAC。 */
  #elevating
  #pipeName
  #starting
  #build = ''
  #leaseHwnd = 0
  #leaseAt = 0
  #version = 0
  #permitAt = 0
  // 最近一次截取画面与它覆盖的屏幕区域：相对坐标以它作为参照系
  #shot
  #status = { session: 0, il: '' }
  #lastError

  constructor(options, logger) {
    this.#options = options
    this.#logger = logger
  }

  /** 热更新主桌面通道的两个可变开关：#call 下次立即读到，#startMedium 下次起 broker 读到。 */
  updateOptions(patch) {
    this.#options = { ...this.#options, ...patch }
  }

  get label() { return 'main' }

  /** 有没有连着的 broker：没连上时不要为了发一条 release 现起一个，那会多出一个闲置进程 */
  get connected() { return this.#medium?.connected === true || this.#high?.connected === true }

  /**
   * elevated 为真时，窗口枚举、抓帧、动作都在 High 的 broker 里做。只有它能碰高完整性窗口。
   */
  get status() {
    return {
      ...this.#status,
      connected: this.connected,
      lastError: this.#lastError?.message,
      pipe: this.#pipeName,
      running: this.#child !== undefined,
      elevated: this.#high?.connected === true,
    }
  }

  supports(command) { return MAIN_COMMANDS.has(command) }

  /**
   * 只核对是否还绑在同一块租约窗口上：主桌面 broker 自己管租约窗口、动作上限与抢占，
   * type/key 又在总线层免判 stale；不因上一次点击自增版本就把下一次同窗口操作判死。
   */
  isStale(observationId) {
    return typeof observationId !== 'string' || this.#leaseHwnd === 0 || !observationId.startsWith(`main-${this.#leaseHwnd}-`)
  }

  /** 观测号：租约窗口 + 版本 + 立租约的时刻。动作成功一次版本就加一。 */
  observe() {
    return `main-${this.#leaseHwnd}-${this.#version}-${this.#leaseAt}`
  }

  /** 最近一次截取画面的区域；没有租约时它不属于任何窗口，按没有参照系处理。 */
  shot() {
    if (this.#leaseHwnd === 0) return undefined
    return this.#shot
  }

  #exePath() {
    return join(this.#options.nativeDir ?? 'native/out', 'pcwork-desktop.exe')
  }

  /** 客户端工厂。测试替掉它就不用真起 broker。 */
  #newClient() {
    const make = this.#options.brokerClient
    let client
    const onClose = (error) => this.#onClientClosed(client, error)
    client = typeof make === 'function' ? make(onClose) : new BrokerClient()
    client.onClose = onClose
    return client
  }

  /**
   * 管道断开只处理当前 broker：旧客户端迟到的 close 不能清掉已经换上的新连接。
   * 租约与动作许可都在 broker 进程里，进程没了就一起作废。
   */
  #onClientClosed(client, error) {
    const isMedium = client === this.#medium
    if (!isMedium && client !== this.#high) return
    if (isMedium) {
      this.#medium = undefined
      this.#child = undefined
      this.#pipeName = undefined
    } else {
      this.#high = undefined
    }
    this.#leaseHwnd = 0
    this.#leaseAt = 0
    this.#version += 1
    this.#permitAt = 0
    // broker 换了进程，上一份画面的区域不再属于任何窗口
    this.#shot = undefined
    this.#status = { session: 0, il: '' }
    this.#lastError = error
    this.#logger?.warn?.(`[pcwork] 主桌面 broker 断开：${error?.message ?? '未知原因'}`)
  }

  /**
   * exe 的指纹：大小 + 修改时间。
   * 原生件只在插件启动时搬一次家，所以上一次留下的常驻提权进程跑的可能已经是旧代码；
   * 重启插件时比这个指纹就知道该复用还是让它退位。
   */
  #buildToken() {
    try {
      const stat = statSync(this.#exePath())
      return `${stat.size}-${Math.round(stat.mtimeMs)}`
    } catch {
      return ''
    }
  }

  /** 起 Medium 的 broker 并连上管道；并发调用共享同一次启动。 */
  async #ensureMedium() {
    if (this.#medium?.connected === true) return this.#medium
    if (this.#starting !== undefined) return this.#starting
    this.#starting = this.#startMedium().finally(() => { this.#starting = undefined })
    return this.#starting
  }

  /** 当前该由谁接命令：High 活着就投 High，正在提权就等它，否则 Medium。 */
  async #ensure() {
    if (this.#high?.connected === true) return this.#high
    if (this.#elevating !== undefined) return this.#elevating
    return this.#ensureMedium()
  }

  async #startMedium() {
    const exe = this.#exePath()
    const pipe = `pcwork-desktop-${randomBytes(4).toString('hex')}`
    this.#build = this.#buildToken()
    this.#logger?.info?.(`[pcwork] 启动主桌面 broker：${exe}`)
    const argv = ['--pipe', pipe, '--build', this.#build, '--tag', 'medium', '--parent-pid', String(process.pid), '--idle-timeout', String(MEDIUM_IDLE_SECONDS)]
    if (this.#options.mainDesktopHud === false) argv.push('--hud', '0')
    const spawnBroker = this.#options.spawnBroker ?? spawn
    const child = spawnBroker(exe, argv, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', (error) => {
      this.#logger?.warn?.(`[pcwork] 主桌面 broker 起不来：${error.message}`)
    })
    child.unref()
    this.#child = child
    this.#pipeName = pipe
    const client = this.#newClient()
    await client.open(pipe, this.#options.desktopConnectTimeoutMs ?? 8000)
    const info = await client.request('ping', {}, 5000)
    this.#status = { session: info.session ?? 0, il: info.il ?? '' }
    this.#lastError = undefined
    // 工作区目录带来的 Low 标签会让合成指针与 WGC 全部失败，提前说清楚
    if (typeof info.il === 'string' && info.il.startsWith('Low')) {
      this.#logger?.warn?.(`[pcwork] 主桌面 broker 跑在 ${info.il}，合成指针与抓帧会失败；exe 必须从暂存目录启动`)
    }
    this.#medium = client
    return client
  }

  /**
   * 复用上一次留下的提权代理：连固定管道，核身份与二进制指纹。
   * 指纹对不上就让它退（shutdown），否则新的那份永远抢不到同名管道。
   */
  async #reuseHigh() {
    const probe = this.#newClient()
    try {
      await probe.open(HIGH_PIPE, 600)
    } catch {
      probe.close()
      return false
    }
    const info = await probe.request('ping', {}, 3000).catch(() => undefined)
    if (info?.ok === true && isHigh(info.il) && info.build === this.#build) {
      this.#high = probe
      this.#status = { session: info.session ?? 0, il: info.il }
      this.#lastError = undefined
      this.#logger?.info?.(`[pcwork] 复用常驻提权代理（${info.il}）`)
      return true
    }
    await probe.request('shutdown', {}, 2000).catch(() => { /* 旧的可能已经在退出 */ })
    probe.close()
    await this.#waitPipeClosed(HIGH_PIPE, 5000)
    return false
  }

  /** 等固定管道真的没有用户占：shutdown 之后名字要过一会儿才空出来。 */
  async #waitPipeClosed(pipe, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const probe = this.#newClient()
      try {
        await probe.open(pipe, 200)
      } catch {
        return true
      }
      probe.close()
      if (Date.now() >= deadline) return false
      await defaultSleep(ELEVATE_POLL_MS)
    }
  }

  /**
   * 起提权代理。先把 Medium 那边的租约与提示牌收掉（换 owner 时旧的不许继续占着桌面），
   * 再由 Medium 走一次 UAC 起 High，最后以「固定管道连得上」当就绪信号。
   */
  async #startHigh() {
    if (await this.#reuseHigh()) return this.#high
    await this.#dropLease()
    const medium = await this.#ensureMedium()
    const reply = await medium.request('elevate', { pipe: HIGH_PIPE, build: this.#build }, 15000)
    if (reply.ok !== true) throw failOf(reply)
    const timeoutMs = this.#options.desktopElevateTimeoutMs ?? ELEVATE_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    let lastError
    for (;;) {
      const client = this.#newClient()
      try {
        await client.open(HIGH_PIPE, 800)
        const info = await client.request('ping', {}, 3000)
        if (info.ok === true && isHigh(info.il)) {
          this.#high = client
          this.#status = { session: info.session ?? 0, il: info.il }
          this.#lastError = undefined
          this.#logger?.info?.(`[pcwork] 提权代理就绪：${info.il}（管道 ${HIGH_PIPE}）`)
          return client
        }
        client.close()
        lastError = new Error(`提权代理回的完整性级别是 ${info.il ?? '未知'}`)
      } catch (error) {
        client.close()
        lastError = error
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(
          `UAC 之后 ${Math.round(timeoutMs / 1000)} 秒没等到提权代理：${lastError?.message ?? 'unknown'}`,
        ), { code: 'blocked' })
      }
      await defaultSleep(ELEVATE_POLL_MS)
    }
  }

  /** 提权只发生一次：同时撞上高 IL 目标的调用都挂在同一个 promise 上。 */
  #escalate() {
    if (this.#elevating === undefined) {
      this.#elevating = this.#startHigh().finally(() => { this.#elevating = undefined })
    }
    return this.#elevating
  }

  /**
   * 换 owner：把租约让出去，观测号作废、动作许可归零。
   * 旧 broker 连提示牌一起收掉。提示牌同一时刻只归持有租约的那个。
   */
  async #dropLease() {
    if (this.#medium?.connected === true) {
      await this.#medium.request('release', {}, 5000).catch(() => { /* 可能已经退出 */ })
    }
    this.#leaseHwnd = 0
    this.#version += 1
    this.#permitAt = 0
  }

  /**
   * 发命令；回包说「目标比本进程高」就先提权再说。
   * 只读命令（抓帧、拿 UIA 树）在新 broker 上重放一次；变更类不重放。观测号已经作废，
   * 让调用方重新看一眼再执行操作。提权之前要过 allowElevate 闸门：UAC 会抢走用户的键盘。
   */
  async #call(command, extra, timeoutMs, params) {
    const reply = await (await this.#ensure()).request(command, extra, timeoutMs)
    if (reply.needsElevation !== true) return reply
    if (this.#options.mainDesktopElevate === false) {
      throw Object.assign(new Error('目标窗口在更高的完整性级别上，而提权代理关着（mainDesktopElevate: false）'), { code: 'blocked' })
    }
    if (params?.allowElevate !== true) throw elevateNeeded()
    const elevated = await this.#escalate()
    if (!REPLAYABLE.has(command)) {
      throw Object.assign(new Error(
        `目标窗口在更高的完整性级别上，已经拉起提权代理（${this.#status.il}）；这次动作没有重放，先重新截取画面再动手`,
      ), { code: 'blocked' })
    }
    return elevated.request(command, extra, timeoutMs)
  }

  /** 立租约：动作必须有一份刚观测过的窗口。 */
  async #takeLease(hwnd) {
    const client = await this.#ensure()
    const reply = await client.request('lease', { hwnd }, 8000)
    if (reply.ok !== true) throw failOf(reply)
    this.#leaseHwnd = hwnd
    this.#leaseAt = Date.now()
    return reply
  }

  /**
   * 一次动作之前的三件事：确认 broker 活着、确认租约对得上、确认用户没在旁边动键鼠。
   * broker 侧还会再判一次，这里先判是为了给出能看懂的错。
   */
  async #prepare(hwnd) {
    // 租约存在 broker 内存里：先确认它活着，否则本地的租约号是上一次的
    await this.#ensure()
    if (this.#leaseHwnd === 0) {
      throw Object.assign(new Error('主桌面上没有租约，先抓一次画面或枚举一次窗口'), { code: 'blocked' })
    }
    if (hwnd !== undefined && hwnd !== 0 && hwnd !== this.#leaseHwnd) {
      throw Object.assign(new Error(`动作的窗口 ${hwnd} 与观测的窗口 ${this.#leaseHwnd} 不一致`), { code: 'stale' })
    }
  }

  async run(command, params = {}) {
    if (command === 'snapshot') return this.#snapshot(params)
    if (command === 'uiProbe') return this.#probe(params)
    if (command === 'uiTree') return this.#tree(params)
    // 交接用：把窗口提到前台，以及撤掉租约（让出控制权）
    if (command === 'focus') {
      const client = await this.#ensure()
      const reply = await client.request('focus', { hwnd: params.hwnd }, 8000)
      if (reply.ok !== true) throw failOf(reply)
      return {
        ok: true,
        hwnd: params.hwnd,
        foreground: reply.foreground === true,
        raised: reply.raised === true,
        flashed: reply.flashed === true,
        setOk: reply.set_ok === true,
      }
    }
    if (command === 'waitUser') return this.#waitUser(params)
    if (command === 'release') {
      const client = await this.#ensure()
      await client.request('release', {}, 5000).catch(() => {})
      this.#leaseHwnd = 0
      this.#version += 1
      this.#permitAt = 0
      return { ok: true, released: true }
    }
    if (MUTATING.has(command)) this.#checkTakeover(params)
    // broker 的 key 只发单个 vk；不拦下就会静默丢掉 modifiers 按成裸键
    if (command === 'key' && Array.isArray(params.modifiers) && params.modifiers.length > 0) {
      throw Object.assign(new Error('主桌面 key 只发单键、不支持 modifiers；组合键请在独立桌面用 key+modifiers 或 chord，主桌面用官方 CUA'), { code: 'modifiers_required' })
    }
    const hwnd = params.hwnd
    await this.#prepare(hwnd)
    const request = this.#actRequest(command, params)
    const reply = await this.#call('act', request, 20000, params)
    if (reply.ok !== true) {
      // 用户接管后这一段结束，下次操作需要重新询问。
      if (reply.reason === 'preempted') this.#permitAt = 0
      throw failOf(reply)
    }
    if (MUTATING.has(command)) this.#version += 1
    return {
      ok: true,
      command,
      lane: reply.lane,
      degraded: reply.degraded === true,
      observation: this.observe(),
      hwnd: this.#leaseHwnd,
      detail: reply.detail,
    }
  }

  /**
   * 等用户点屏幕上的「继续」或「收工」。
   *
   * 两种来源：用户抢了键鼠（preempted 之后），或 Agent 自己停手请用户做事（登录、验证码、输密码）。
   * 两种都先把租约撤掉。桌面在这段时间里归用户，broker 不占用配额也不执行操作。
   * 点了继续就重新观测一次：旧观测号已经作废，回去的动作必须带新号。
   */
  async #waitUser(params) {
    const client = await this.#ensure()
    const hwnd = Number.isFinite(params.hwnd) ? Math.trunc(params.hwnd) : 0
    const reason = oneLineReason(params.reason)
    if (this.#leaseHwnd !== 0) {
      await client.request('release', {}, 5000).catch(() => { /* broker 可能已经退出 */ })
      this.#leaseHwnd = 0
      this.#version += 1
    }
    this.#permitAt = 0
    try {
      const result = await waitForUserClick({
        hwnd,
        reason,
        request: (cmd, extra, timeout) => client.request(cmd, extra, timeout),
        timeoutMs: params.timeoutMs,
        pollMs: params.pollMs,
      })
      if (result.state === 'resumed') {
        // 没有窗口就没有可抓的画面：交给调用方自己重新枚举。
        if (hwnd === 0) return { ok: true, state: 'resumed', hwnd: 0, observation: this.observe() }
        const shot = await this.#snapshot({ hwnd })
        return { ok: true, state: 'resumed', ...shot }
      }
      if (result.state === 'stopped') {
        this.#permitAt = 0
        throw Object.assign(new Error('用户点了收工，桌面已交还；要接着操作先询问用户'), { code: 'preempted' })
      }
      throw Object.assign(new Error(`等了 ${result.timeoutMs}ms 用户没有点继续，PCWork 停在这里`), { code: 'user_timeout' })
    } finally {
      await client.request('waitcancel', {}, 5000).catch(() => { /* broker 可能已经退出 */ })
    }
  }

  /**
   * 牌子上是不是正等着用户点「继续」「收工」。被抢占时 broker 自己摆出按钮，所以真交接一定是 true。
   * 没连 broker 就不问，无法获取回答时回 undefined，两种情况都让调用方放行。
   */
  async waitingForUser() {
    if (!this.connected) return undefined
    const info = await (await this.#ensure()).request('info', {}, 3000).catch(() => undefined)
    if (info?.ok !== true) return undefined
    return info.hudWaiting === 1
  }

  /**
   * 用户在这块桌面上动过键鼠的记录，取一次就清空。
   * broker 没连上、命令失败都按没有记录处理：提醒不是关键路径，不该拖住这一轮。
   */
  async activity() {
    if (!this.connected) return []
    const reply = await (await this.#ensure()).request('activity', {}, 3000).catch(() => undefined)
    if (reply?.ok !== true || !Array.isArray(reply.rows)) return []
    return reply.rows.filter((row) => Number.isInteger(row?.hwnd) && row.hwnd > 0)
  }

  /**
   * 距用户最后一次在这台机器的键鼠上动过过了多少毫秒。broker 的钩子没装上、或还没见过真实输入时回 undefined，
   * 调用方按没人刚动过处理。
   */
  async idleMs() {
    if (!this.connected) return undefined
    const reply = await (await this.#ensure()).request('idle', {}, 3000).catch(() => undefined)
    if (reply?.ok !== true || reply.hooks !== true) return undefined
    const idle = Number(reply.idleMs)
    return Number.isFinite(idle) && idle >= 0 ? idle : undefined
  }

  /** 距用户最后一次真实键盘输入过了多久；从未有键盘输入或读不到时 undefined（视作安静）。 */
  async keyIdleMs() {
    if (!this.connected) return undefined
    const reply = await (await this.#ensure()).request('idle', {}, 3000).catch(() => undefined)
    if (reply?.ok !== true || reply.hooks !== true) return undefined
    const idle = Number(reply.keyIdleMs)
    return Number.isFinite(idle) && idle >= 0 ? idle : undefined
  }

  /**
   * 动键鼠前先确认用户同意过：没同意就回 needs_confirmation，同意的这一段里滑动续期。
   * 只读动作（snapshot / uiProbe / uiTree）不过这道闸。
   */
  #checkTakeover(params) {
    if (params.allowTakeover !== true && (this.#permitAt === 0 || Date.now() - this.#permitAt > TAKEOVER_IDLE_MS)) {
      throw takeoverNeeded()
    }
    this.#permitAt = Date.now()
  }

  #actRequest(command, params) {
    const base = { hwnd: this.#leaseHwnd }
    const locate = locator(params)
    if (command === 'uiClick') {
      const g = params.gesture
      if (g === 'expand' || g === 'collapse' || g === 'scrollIntoView') return { ...base, action: g, lane: 'automation', ...locate }
      if (g === 'restore') return { ...base, action: 'restore', lane: 'automation' }
    }
    if (command === 'uiClick') return { ...base, action: 'click', lane: 'automation', ...locate }
    if (command === 'uiSetValue') {
      return { ...base, action: 'setValue', lane: 'automation', ...locate, ...pick(params, ['value']) }
    }
    if (command === 'click') {
      const located = locate.path !== undefined || locate.automationId !== undefined || locate.name !== undefined
      return {
        ...base,
        action: 'click',
        lane: params.lane ?? (located ? 'automation' : 'pen'),
        ...locate,
        ...pick(params, ['holdMs', 'allowForeground']),
      }
    }
    // 文字默认走 foreground：消息档把 WM_CHAR 直接投给顶层窗口，Chromium 会按键盘布局重新翻译，非 ASCII 变成乱码
    if (command === 'type') return { ...base, action: 'type', lane: params.lane ?? 'foreground', ...pick(params, ['text']) }
    if (command === 'key') return { ...base, action: 'key', lane: params.lane ?? 'message', ...pick(params, ['vk']) }
    if (command === 'wheel') return { ...base, action: 'wheel', lane: params.lane ?? 'message', ...pick(params, ['delta', 'x', 'y']) }
    return { ...base, action: command, ...locate, ...pick(params, ['text', 'value', 'delta', 'vk']) }
  }

  async #snapshot(params) {
    const hwnd = typeof params.hwnd === 'number' && params.hwnd > 0 ? params.hwnd : 0
    const reply = await this.#call('capture', hwnd > 0 ? { hwnd } : {}, 30000, params)
    if (reply.ok !== true) throw failOf(reply)
    await this.#takeLease(reply.hwnd)
    const image = await cropSnapshot(reply.path, {
      rect: params.rect,
      maxDimension: params.maxDimension,
      timeoutMs: this.#options.commandTimeoutMs,
    })
    const origin = image?.crop === undefined
      ? reply.origin
      : [reply.origin[0] + image.crop[0], reply.origin[1] + image.crop[1]]
    const shot = {
      ok: true,
      path: reply.path,
      width: image?.width ?? reply.size[0],
      height: image?.height ?? reply.size[1],
      hwnd: reply.hwnd,
      origin,
      clientOrigin: reply.clientOrigin,
      clientSize: reply.clientSize,
      dpiScale: reply.dpiScale,
      channel: reply.lane,
      degraded: reply.lane === 'printwindow',
      captureStatus: reply.captureStatus,
      ...(image === undefined
        ? {}
        : {
            imageScale: image.imageScale,
            ...(image.crop === undefined ? {} : { crop: image.crop }),
          }),
      ms: reply.ms,
      observation: this.observe(),
      observationId: this.observe(),
    }
    this.#shot = {
      observation: shot.observation,
      region: regionOfShot({ origin, width: shot.width, height: shot.height, imageScale: image?.imageScale, crop: image?.crop }),
    }
    return shot
  }

  async #probe(params) {
    const client = await this.#ensure()
    const reply = await client.request('windows', pick(params, ['pid', 'class', 'title']), 10000)
    if (reply.ok !== true) throw failOf(reply)
    const hwnd = typeof params.hwnd === 'number' && params.hwnd > 0 ? params.hwnd : 0
    if (hwnd > 0) await this.#takeLease(hwnd)
    return {
      ok: true,
      windows: reply.windows ?? [],
      count: reply.count ?? 0,
      observation: this.observe(),
    }
  }

  async #tree(params) {
    const hwnd = typeof params.hwnd === 'number' && params.hwnd > 0 ? params.hwnd : this.#leaseHwnd
    if (hwnd === 0) throw Object.assign(new Error('uiTree 需要 hwnd'), { code: 'blocked' })
    const reply = await this.#call('tree', { hwnd, ...pick(params, ['depth', 'maxNodes', 'query']) }, 20000, params)
    if (reply.ok !== true) throw failOf(reply)
    await this.#takeLease(hwnd)
    const nodes = (reply.elements ?? []).map((element) => ({
      tok: element.token,
      t: element.controlType,
      n: element.name,
      aid: element.automationId,
      r: element.rect,
      p: element.patterns,
      offscreen: element.offscreen,
      focused: element.focused,
      value: element.value,
    }))
    return {
      ok: true,
      route: reply.route,
      nodes,
      count: nodes.length,
      truncated: reply.truncated === true,
      observation: this.observe(),
    }
  }

  /** 卸载启动器时主动关闭提权代理并断开 Medium 连接；之后再次使用时仍会按需懒重建。 */
  async shutdownElevated(timeoutMs = 2000) {
    const high = this.#high
    this.#high = undefined
    if (high?.connected === true) {
      await high.request('shutdown', {}, timeoutMs).catch(() => { /* 进程可能已经在退出 */ })
    }
    high?.close()
    this.close()
  }

  close() {
    this.#medium?.close()
    this.#medium = undefined
    // 提权代理是 UAC 起出来的 High 进程，插件不杀它：下次启动按二进制指纹决定复用还是让它退位
    this.#high?.close()
    this.#high = undefined
    if (this.#child !== undefined) {
      try { this.#child.kill() } catch { /* 进程可能已经退出 */ }
      this.#child = undefined
    }
    this.#leaseHwnd = 0
    this.#leaseAt = 0
    this.#permitAt = 0
    this.#lastError = undefined
  }
}

function pick(source, keys) {
  const result = {}
  for (const key of keys) {
    if (source[key] !== undefined) result[key] = source[key]
  }
  return result
}

/** 元素定位：path / automationId / name / 屏幕点。pcwork_ui 的 token 在主桌面就是 broker 的 path。 */
function locator(params) {
  const result = pick(params, ['path', 'automationId', 'name', 'x', 'y'])
  if (result.path === undefined && typeof params.token === 'string' && params.token.length > 0) {
    result.path = params.token
  }
  return result
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 轮询 broker 的按钮队列，直到用户点了按钮或超时。
 * 拆成独立函数是因为它没有别的副作用，可以用假客户端把三条分支都测到。
 * @returns {Promise<{state: 'resumed'|'stopped'|'timeout', timeoutMs?: number}>}
 */
export async function waitForUserClick({
  hwnd,
  reason,
  request,
  timeoutMs = 120000,
  pollMs = 250,
  now = Date.now,
  sleep = defaultSleep,
} = {}) {
  if (typeof request !== 'function') throw new Error('waitForUserClick 需要 request')
  const begin = await request('wait', { hwnd, reason }, 8000)
  if (begin.ok !== true) throw failOf(begin)
  const deadline = now() + Math.max(1, Math.trunc(timeoutMs))
  for (;;) {
    const reply = await request('waitpoll', {}, 8000)
    if (reply.ok !== true) throw failOf(reply)
    if (reply.click === 'resume') return { state: 'resumed' }
    if (reply.click === 'stop') return { state: 'stopped' }
    if (now() >= deadline) return { state: 'timeout', timeoutMs: Math.max(1, Math.trunc(timeoutMs)) }
    await sleep(pollMs)
  }
}

let shared

/** 主桌面全局唯一：一个 broker、一份租约、一个观测号。 */
export function mainDesktopBackend(options, logger) {
  if (shared === undefined) shared = new DesktopBackend(options, logger)
  return shared
}
