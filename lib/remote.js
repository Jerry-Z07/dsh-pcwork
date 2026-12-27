// 一条带票据的用户输入通道：票据、观看者、帧扇出、输入解析、完成承诺。
// 传输由 source / sink 注入，所以这一层不碰 HTTP、CDP 或 socket，测试也不需要真浏览器。
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto'

/** 票据有效期：用户从看到链接到打开、登录、点完成，足够覆盖一次慢登录 */
export const TICKET_TTL_MS = 600_000
/** 页面断开后的重连宽限；超过就按「用户放弃了」收尾 */
export const RECONNECT_GRACE_MS = 10_000
/** 推荐给 Agent 的 resume 等待窗口，短于票据有效期，避免一个回合卡十分钟 */
export const RECOMMENDED_TIMEOUT_MS = 300_000
/** 单条客户端消息上限，足以容纳长文本粘贴 */
export const MAX_MESSAGE_BYTES = 256 * 1024
/** 观看端积压超过这个量就丢非关键帧，不排队 */
export const MAX_BUFFERED_BYTES = 2 * 1024 * 1024
/** 输入令牌桶：每秒 200 条，超出直接丢，不补发 */
export const INPUT_RATE_PER_SECOND = 200
/** 同一张票重新打开接管页时，旧连接用这个应用码收尾；页面据此停止重连 */
export const VIEWER_REPLACED_CLOSE_CODE = 4001

const FRAME_KIND = { jpeg: 0, config: 1, key: 2, delta: 3 }
const INPUT_TYPES = new Set(['pointer', 'wheel', 'key', 'text'])

export class RemoteViewerError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'RemoteViewerError'
    this.status = status
  }
}

/** 页面给的归一化坐标落到目标视口；越界即钳住，不把 -0.1 传给 CDP */
export function mapPoint(u, v, meta) {
  const clamp = (value) => Math.min(1, Math.max(0, value))
  return {
    x: Math.round(clamp(u) * meta.width),
    y: Math.round(clamp(v) * meta.height),
  }
}

function buttonMask(button) {
  if (button === 'right') return 2
  if (button === 'middle') return 4
  return 1
}

/** DOM 的 event.button 是数字，RemoteSession 内部按名字分左右中键 */
function buttonName(value) {
  if (typeof value === 'string') return value === 'right' || value === 'middle' ? value : 'left'
  if (value === 1) return 'middle'
  if (value === 2) return 'right'
  return 'left'
}

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback
}

/**
 * 一条会话只服务一个观看者。票据可在宽限期内重连，状态一旦进入 ending 就不再接受输入。
 * `probe` 只在用户点完成时调用一次，结果随 settled 交给 resume，避免重复探测。
 */
export class RemoteSession {
  #desktop
  #target
  #source
  #sink
  #probe
  #logger
  #inputOnly
  #presentation
  #control = { holder: 'user', epoch: 1, lastInputAt: 0 }
  #now
  #ticket
  #ticketValid = true
  #expiresAt
  #ttlTimer
  #graceTimer
  #reconnectGraceMs
  #state = 'waiting'
  #viewer = null
  #viewerOpen = false
  #viewerReady = false
  #cursorShape = null
  #cursorHash = null
  #cursorPending = false
  #meta = null
  #metaSeq = 0
  #pending = []
  #pendingBytes = 0
  #framesSent = 0
  #framesDropped = 0
  #inputs = { pointer: 0, wheel: 0, key: 0, text: 0, dropped: 0 }
  #tokens
  #lastRefill
  #inputRate
  #maxBufferedBytes
  #maxMessageBytes
  #sourceStarted = false
  #settled
  #settledResolve
  #probeError

  constructor({
    desktop,
    target,
    source,
    sink,
    probe,
    logger,
    cursorShape,
    inputOnly = false,
    presentation = null,
    initialMeta = null,
    ticketTtlMs = TICKET_TTL_MS,
    reconnectGraceMs = RECONNECT_GRACE_MS,
    maxBufferedBytes = MAX_BUFFERED_BYTES,
    maxMessageBytes = MAX_MESSAGE_BYTES,
    inputRate = INPUT_RATE_PER_SECOND,
    now = Date.now,
    randomBytes = nodeRandomBytes,
  }) {
    if (desktop !== 'main' && desktop !== 'virtual') throw new Error(`未知桌面：${desktop}`)
    this.#desktop = desktop
    this.#target = target
    this.#source = source
    this.#sink = sink
    this.#probe = probe
    this.#logger = logger
    this.#cursorShape = typeof cursorShape === 'function' ? cursorShape : null
    this.#inputOnly = inputOnly === true
    this.#presentation = presentation !== null && typeof presentation === 'object' ? presentation : null
    this.#now = now
    this.#reconnectGraceMs = reconnectGraceMs
    this.#maxBufferedBytes = maxBufferedBytes
    this.#maxMessageBytes = maxMessageBytes
    this.#inputRate = inputRate
    this.#ticket = randomBytes(32).toString('hex')
    this.#tokens = inputRate
    this.#lastRefill = this.#now()
    // ticketTtlMs <= 0 表示不设票据过期（用户主动手动接管由用户自己决定何时完成）
    const hasTtl = Number.isFinite(ticketTtlMs) && ticketTtlMs > 0
    this.#expiresAt = hasTtl ? this.#now() + ticketTtlMs : null
    this.#settled = new Promise((resolve) => {
      this.#settledResolve = resolve
    })
    if (initialMeta !== null) this.#acceptMeta(initialMeta)
    if (hasTtl) {
      this.#ttlTimer = setTimeout(() => {
        void this.end('timeout')
      }, ticketTtlMs)
    }
  }

  get desktop() { return this.#desktop }
  get target() { return this.#target }
  get state() { return this.#state }
  get settled() { return this.#settled }
  get ticket() { return this.#ticket }
  get ticketId() { return createHash('sha256').update(this.#ticket).digest('hex').slice(0, 8) }
  get expiresAt() { return this.#expiresAt }
  get viewerConnected() { return this.#viewerOpen }
  get busy() { return this.#viewerOpen }
  get frameCount() { return this.#framesSent }
  get droppedFrames() { return this.#framesDropped }
  get inputCount() { return { ...this.#inputs } }
  get inputOnly() { return this.#inputOnly }
  get control() { return { ...this.#control } }

  /** 控制权只在 user 与 Agent 之间切换；真正变化才推进 epoch，调用方用它识别过期动作 */
  setControl(holder) {
    if (holder !== 'user' && holder !== 'agent') throw new Error(`未知控制方：${holder}`)
    if (this.#control.holder !== holder) {
      this.#control.holder = holder
      this.#control.epoch += 1
    }
    return this.control
  }

  /** 面板重新捕获时调用：用户重新获取到控制权，输入通道不用重建 */
  beginControl(meta) {
    if (meta !== undefined) this.#acceptMeta(meta)
    const control = this.setControl('user')
    this.#sendJson({ type: 'control', ...control })
    return control
  }

  /** 用户按 Ctrl+Alt 或离开画面：先抬起按下的键，再把控制权交回 Agent */
  releaseControl() {
    this.#releaseInputs()
    const control = this.setControl('agent')
    this.#sendJson({ type: 'control', ...control })
    return control
  }

  /** 票据比较只走 timingSafeEqual；桌面号由调用方传进来，防止一张票被挪到另一个桌面用 */
  authenticate(ticket, desktop) {
    if (!this.#ticketValid || this.#state === 'ending' || this.#state === 'ended') return false
    if (desktop !== undefined && desktop !== this.#desktop) return false
    if (typeof ticket !== 'string' || ticket.length !== this.#ticket.length) return false
    if (this.#expiresAt !== null && this.#now() >= this.#expiresAt) return false
    return timingSafeEqual(Buffer.from(ticket, 'utf8'), Buffer.from(this.#ticket, 'utf8'))
  }

  viewerUrl(origin, route) {
    const base = String(origin ?? '').replace(/\/+$/, '')
    const prefix = String(route ?? '').replace(/\/+$/, '')
    return `${base}${prefix}/viewer/?ticket=${encodeURIComponent(this.#ticket)}`
  }

  /**
   * 绑定一条已经完成 101 的观看连接。握手、认证与升级拒绝由 SessionManager 处理；
   * 这里只负责协议绑定，避免将 HTTP 语义放入会话层。
   *
   * 同一张票只保留最新连接：页面重连时旧 socket 可能已经半开，等服务端自己的 close
   * 事件会把重连堵到票据过期。旧连接先摘掉再换新，它的 onclose 会因身份不符而跳过清理。
   */
  attachViewer(connection) {
    if (this.#state === 'ending' || this.#state === 'ended') {
      throw new RemoteViewerError(410, '接管会话已经结束')
    }
    const previous = this.#viewer
    this.#viewer = connection
    this.#viewerOpen = true
    this.#viewerReady = false
    // 新页面还没收到过光标形状：清掉去重记录，刷新后重新拿一次
    this.#cursorHash = null
    clearTimeout(this.#graceTimer)
    this.#graceTimer = null
    this.#pending = []
    this.#pendingBytes = 0
    if (previous !== null && previous !== connection) {
      try {
        previous.close(VIEWER_REPLACED_CLOSE_CODE, '查看页已在新的连接中打开')
      } catch (error) {
        this.#log('debug', '关闭旧观看连接失败', { error: String(error) })
      }
    }
    connection.onclose = () => this.#onViewerClosed(connection)
    connection.onmessage = (payload, isBinary) => this.#onViewerMessage(connection, payload, isBinary)
    this.#sendJson({
      type: 'hello',
      codec: this.#inputOnly ? 'none' : (this.#source?.codec ?? 'jpeg'),
      capabilities: { paste: true, done: true, skip: true, inputOnly: this.#inputOnly },
      target: this.#target,
      control: this.control,
      ...(this.#presentation === null ? {} : { presentation: this.#presentation }),
    })
    this.#sendJson({ type: 'status', state: 'waiting', control: this.control })
    this.#ensureSource()
  }

  async end(reason, evidence) {
    if (this.#state === 'ending' || this.#state === 'ended') return this.#settled
    this.#state = 'ending'
    clearTimeout(this.#ttlTimer)
    clearTimeout(this.#graceTimer)
    this.#ttlTimer = null
    this.#graceTimer = null
    this.#releaseInputs()
    this.setControl('agent')
    this.#closeViewer(reason)
    try {
      this.#source?.stop?.()
    } catch (error) {
      this.#log('debug', 'source.stop 失败', { error: String(error) })
    }
    this.#sourceStarted = false
    let probe = evidence
    if (reason === 'done' && probe === undefined && typeof this.#probe === 'function') {
      try {
        probe = await this.#probe()
      } catch (error) {
        this.#probeError = error instanceof Error ? error.message : String(error)
      }
    }
    this.#state = 'ended'
    this.#ticketValid = false
    this.#settledResolve({
      reason,
      ...(probe !== undefined && probe !== null ? { probe } : {}),
      ...(this.#probeError !== undefined ? { probeError: this.#probeError } : {}),
    })
    return this.#settled
  }

  async dispose() {
    return this.end('disposed')
  }

  #ensureSource() {
    if (this.#inputOnly || this.#sourceStarted) return
    this.#sourceStarted = true
    try {
      const result = this.#source.start({
        onFrame: (frame) => this.#acceptFrame(frame),
        onMeta: (meta) => this.#acceptMeta(meta),
        onEnd: (reason) => {
          void this.end(reason === 'transport' ? 'transport' : reason)
        },
      })
      if (result !== undefined && typeof result.then === 'function') {
        result.catch((error) => {
          this.#log('debug', 'source.start 失败', { error: String(error) })
          void this.end('transport')
        })
      }
    } catch (error) {
      this.#log('debug', 'source.start 失败', { error: String(error) })
      void this.end('transport')
    }
  }

  #acceptMeta(meta) {
    if (meta === null || typeof meta !== 'object') return
    const width = Number(meta.width)
    const height = Number(meta.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    this.#meta = {
      width: Math.round(width),
      height: Math.round(height),
      pageScaleFactor: Number.isFinite(meta.pageScaleFactor) ? meta.pageScaleFactor : 1,
    }
    this.#metaSeq += 1
    if (this.#viewerReady) this.#sendMeta()
  }

  #acceptFrame(frame) {
    if (frame === null || typeof frame !== 'object') return
    if (this.#state !== 'waiting' && this.#state !== 'active') return
    const code = FRAME_KIND[frame.kind]
    if (code === undefined) return
    const data = Buffer.isBuffer(frame.data) ? frame.data : Buffer.from(frame.data ?? [])
    if (data.length === 0) return
    if (this.#viewer === null) {
      this.#framesDropped += 1
      return
    }
    if (!this.#viewerReady) {
      this.#pending.push({ code, data })
      this.#pendingBytes += data.length
      while (this.#pendingBytes > this.#maxBufferedBytes && this.#pending.length > 0) {
        const dropped = this.#pending.shift()
        this.#pendingBytes -= dropped.data.length
        this.#framesDropped += 1
      }
      return
    }
    if (this.#viewer.bufferedBytes > this.#maxBufferedBytes && code !== FRAME_KIND.config && code !== FRAME_KIND.key) {
      this.#framesDropped += 1
      return
    }
    this.#sendEnvelope(code, data)
  }

  #sendEnvelope(code, data) {
    const envelope = Buffer.allocUnsafe(1 + data.length)
    envelope[0] = code
    data.copy(envelope, 1)
    if (this.#viewer?.sendBinary(envelope) === false) this.#framesDropped += 1
    this.#framesSent += 1
  }

  #sendMeta() {
    if (this.#meta === null) return
    this.#sendJson({ type: 'meta', seq: this.#metaSeq, ...this.#meta })
  }

  #flushPending() {
    this.#sendMeta()
    for (const { code, data } of this.#pending) {
      const stale = this.#viewer?.bufferedBytes > this.#maxBufferedBytes
      if (stale && code !== FRAME_KIND.config && code !== FRAME_KIND.key) {
        this.#framesDropped += 1
        continue
      }
      this.#sendEnvelope(code, data)
    }
    this.#pending = []
    this.#pendingBytes = 0
  }

  #onViewerClosed(connection) {
    if (connection !== this.#viewer) return
    this.#viewer = null
    this.#viewerOpen = false
    this.#viewerReady = false
    this.#pending = []
    this.#pendingBytes = 0
    if (this.#state === 'ending' || this.#state === 'ended') return
    this.#state = 'waiting'
    // 页面走了，按下的键与按钮不会自己抬起来
    this.#releaseInputs()
    try {
      this.#source?.stop?.()
    } catch (error) {
      this.#log('debug', 'source.stop 失败', { error: String(error) })
    }
    this.#sourceStarted = false
    clearTimeout(this.#graceTimer)
    this.#graceTimer = setTimeout(() => {
      void this.end('cancelled')
    }, this.#reconnectGraceMs)
  }

  #onViewerMessage(connection, payload, isBinary) {
    if (connection !== this.#viewer || this.#state === 'ending' || this.#state === 'ended') return
    if (isBinary === true) {
      this.#closeViewerWith(1008, '只接受文本消息')
      return
    }
    let text
    let byteLength
    if (typeof payload === 'string') {
      text = payload
      byteLength = Buffer.byteLength(text, 'utf8')
    } else if (Buffer.isBuffer(payload)) {
      byteLength = payload.length
      if (byteLength <= this.#maxMessageBytes) text = payload.toString('utf8')
    } else if (ArrayBuffer.isView(payload)) {
      byteLength = payload.byteLength
      if (byteLength <= this.#maxMessageBytes) {
        text = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8')
      }
    } else {
      text = Buffer.from(payload ?? []).toString('utf8')
      byteLength = Buffer.byteLength(text, 'utf8')
    }
    if (byteLength > this.#maxMessageBytes) {
      this.#closeViewerWith(1009, '消息过大')
      return
    }
    let message
    try {
      message = JSON.parse(text)
    } catch {
      this.#closeViewerWith(1008, '不是 JSON')
      return
    }
    if (message === null || typeof message !== 'object' || typeof message.type !== 'string') {
      this.#closeViewerWith(1008, '缺少 type')
      return
    }
    if (message.type === 'ready') {
      this.#onReady()
      return
    }
    if (message.type === 'done') {
      void this.end('done')
      return
    }
    if (message.type === 'skip') {
      void this.end('skipped')
      return
    }
    if (message.type === 'refresh') {
      this.#source?.refresh?.()
      return
    }
    if (message.type === 'release') {
      this.releaseControl()
      return
    }
    if (message.type === 'cursor') {
      void this.#pushCursorShape()
      return
    }
    if (!INPUT_TYPES.has(message.type)) {
      this.#closeViewerWith(1008, `未知消息类型：${message.type}`)
      return
    }
    if (!this.#takeToken()) {
      this.#inputs.dropped += 1
      return
    }
    this.#onInput(message)
  }

  /**
   * 接管页按节拍要光标形状：形状没变就不发消息，免得每 100ms 往页面推一份位图。
   * 页面刷新后 attachViewer 会清掉去重记录，新页面重新拿一次。
   */
  async #pushCursorShape() {
    if (this.#cursorShape === null || this.#cursorPending) return
    if (this.#viewer === null) return
    this.#cursorPending = true
    try {
      const shape = await this.#cursorShape()
      if (shape === null || shape === undefined || this.#viewer === null) return
      if (shape.hash === this.#cursorHash) return
      this.#cursorHash = shape.hash
      this.#sendJson({ type: 'cursor', ...shape })
    } catch (error) {
      this.#log('debug', '光标形状查询失败', { error: String(error) })
    } finally {
      this.#cursorPending = false
    }
  }

  #releaseInputs() {
    if (typeof this.#sink.release !== 'function') return
    try {
      const result = this.#sink.release()
      if (result !== undefined && typeof result.catch === 'function') {
        result.catch((error) => this.#log('debug', 'sink.release 失败', { error: String(error) }))
      }
    } catch (error) {
      this.#log('debug', 'sink.release 失败', { error: String(error) })
    }
  }

  #onReady() {
    if (this.#viewer === null || this.#viewerReady) return
    this.#viewerReady = true
    if (this.#state === 'waiting') this.#state = 'active'
    this.#sendJson({ type: 'status', state: 'active', control: this.control })
    this.#flushPending()
  }

  #markUserInput() {
    this.#control.lastInputAt = this.#now()
    if (this.#control.holder !== 'user') {
      const control = this.setControl('user')
      this.#sendJson({ type: 'control', ...control })
    }
  }

  #onInput(message) {
    this.#markUserInput()
    if (this.#meta === null) {
      this.#inputs.dropped += 1
      return
    }
    const modifiers = Number.isInteger(message.modifiers) ? message.modifiers & 0x0f : 0
    if (message.type === 'pointer') {
      const action = message.action
      if (action !== 'move' && action !== 'down' && action !== 'up') {
        this.#closeViewerWith(1008, 'pointer.action 无效')
        return
      }
      if (!Number.isFinite(message.u) || !Number.isFinite(message.v)) {
        this.#closeViewerWith(1008, 'pointer 坐标无效')
        return
      }
      const { x, y } = mapPoint(message.u, message.v, this.#meta)
      const button = action === 'move' ? 'none' : buttonName(message.button)
      const buttons = Number.isInteger(message.buttons)
        ? message.buttons & 0xff
        : (action === 'down' ? buttonMask(button) : 0)
      const clickCount = Number.isInteger(message.clickCount)
        ? message.clickCount
        : (action === 'move' ? 0 : 1)
      this.#sink.pointer({ action, x, y, button, buttons, clickCount, modifiers })
      this.#inputs.pointer += 1
      return
    }
    if (message.type === 'wheel') {
      if (!Number.isFinite(message.u) || !Number.isFinite(message.v)) {
        this.#closeViewerWith(1008, 'wheel 坐标无效')
        return
      }
      const { x, y } = mapPoint(message.u, message.v, this.#meta)
      this.#sink.wheel({
        x,
        y,
        deltaX: finite(message.deltaX),
        deltaY: finite(message.deltaY),
        modifiers,
      })
      this.#inputs.wheel += 1
      return
    }
    if (message.type === 'key') {
      if (message.action !== 'down' && message.action !== 'up') {
        this.#closeViewerWith(1008, 'key.action 无效')
        return
      }
      if (typeof message.key !== 'string') {
        this.#closeViewerWith(1008, 'key 无效')
        return
      }
      this.#sink.key({
        action: message.action,
        key: message.key,
        code: typeof message.code === 'string' ? message.code : '',
        modifiers,
      })
      this.#inputs.key += 1
      return
    }
    if (typeof message.text !== 'string') {
      this.#closeViewerWith(1008, 'text 无效')
      return
    }
    this.#sink.text(message.text)
    this.#inputs.text += 1
  }

  #takeToken() {
    const now = this.#now()
    const elapsed = Math.max(0, now - this.#lastRefill)
    this.#lastRefill = now
    this.#tokens = Math.min(this.#inputRate, this.#tokens + (elapsed * this.#inputRate) / 1000)
    if (this.#tokens < 1) return false
    this.#tokens -= 1
    return true
  }

  #closeViewerWith(code, reason) {
    const viewer = this.#viewer
    if (viewer === null) return
    this.#viewer = null
    this.#viewerOpen = false
    this.#viewerReady = false
    try {
      viewer.close(code, reason)
    } catch (error) {
      this.#log('debug', '关闭观看连接失败', { error: String(error) })
    }
    if (this.#state === 'waiting' || this.#state === 'active') {
      this.#state = 'waiting'
      clearTimeout(this.#graceTimer)
      this.#graceTimer = setTimeout(() => {
        void this.end('cancelled')
      }, this.#reconnectGraceMs)
    }
  }

  #closeViewer(reason) {
    const viewer = this.#viewer
    this.#viewer = null
    this.#viewerOpen = false
    this.#viewerReady = false
    if (viewer === null) return
    try {
      viewer.sendText(JSON.stringify({ type: 'status', state: 'ended', reason }))
    } catch (error) {
      this.#log('debug', '发送结束状态失败', { error: String(error) })
    }
    try {
      viewer.close(1000, reason)
    } catch (error) {
      this.#log('debug', '关闭观看连接失败', { error: String(error) })
    }
  }

  #sendJson(message) {
    if (this.#viewer === null) return
    this.#viewer.sendText(JSON.stringify(message))
  }

  #log(level, message, data) {
    const write = this.#logger?.[level]
    if (typeof write !== 'function') return
    if (data === undefined) write.call(this.#logger, `[remote] ${message}`)
    else write.call(this.#logger, `[remote] ${message}`, data)
  }
}
