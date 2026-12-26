// CDP 适配器：把一条常驻调试连接变成 RemoteSession 的帧源与输入汇。
// 连接、选页、时钟都可注入，单测不需要真浏览器；真机路径由 e2e 覆盖。
import { pickPage as pickPageFromPort } from './cdp.js'
import { mapPoint } from './remote.js'

export { mapPoint }

const SCREENCAST_OPTIONS = Object.freeze({
  format: 'jpeg',
  quality: 75,
  maxWidth: 1280,
  maxHeight: 1280,
  everyNthFrame: 1,
})

/** 浏览器的 key 名到 Windows 虚拟键码：CDP 的 keyParams 与桌面输入汇共用这一张表 */
export const VK = Object.freeze({
  Enter: 13,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  Escape: 27,
  Insert: 45,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Meta: 91,
  ' ': 32,
  ContextMenu: 93,
  CapsLock: 20,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
})

/** 修饰键按 CDP 的位掩码：Alt 1、Ctrl 2、Meta 4、Shift 8 */
export function modifiersOf({ alt = false, ctrl = false, meta = false, shift = false } = {}) {
  return (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0)
}

/**
 * 一个功能键的按下 / 抬起参数。回车带 text，Chrome 才会提交表单；
 * 其它功能键走 rawKeyDown，字符键才带 text。可打印字符正常由 Input.insertText 负责。
 */
export function keyParams(key, code, modifiers = 0) {
  const virtualKeyCode = VK[key] ?? 0
  const base = {
    key,
    code: code.length > 0 ? code : key,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    modifiers,
  }
  const down = key === 'Enter'
    ? { ...base, type: 'keyDown', text: '\r', unmodifiedText: '\r' }
    : key.length === 1 && key !== ' '
      ? { ...base, type: 'keyDown', text: key, unmodifiedText: key }
      : { ...base, type: 'rawKeyDown' }
  return { down, up: { ...base, type: 'keyUp' } }
}

/** 输入汇只管翻协议；传输失败不应影响接管页，记日志后丢弃这一次输入 */
export class CdpInputSink {
  #send
  #logger

  constructor({ send, logger }) {
    if (typeof send !== 'function') throw new Error('CdpInputSink 需要 send 函数')
    this.#send = send
    this.#logger = logger
  }

  pointer({ action, x, y, button, buttons, clickCount, modifiers }) {
    const type = action === 'down' ? 'mousePressed' : action === 'up' ? 'mouseReleased' : 'mouseMoved'
    this.#fire('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: button ?? (type === 'mouseMoved' ? 'none' : 'left'),
      buttons: buttons ?? 0,
      clickCount: clickCount ?? 0,
      modifiers: modifiers ?? 0,
    })
  }

  wheel({ x, y, deltaX, deltaY, modifiers }) {
    this.#fire('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
      modifiers: modifiers ?? 0,
    })
  }

  key({ action, key, code, modifiers }) {
    const params = keyParams(key, code ?? '', modifiers ?? 0)
    this.#fire('Input.dispatchKeyEvent', action === 'down' ? params.down : params.up)
  }

  text(value) {
    this.#fire('Input.insertText', { text: value })
  }

  #fire(method, params) {
    try {
      const result = this.#send(method, params)
      if (result !== undefined && typeof result.then === 'function') {
        result.catch((error) => this.#log('debug', 'CDP 输入失败', { method, error: String(error) }))
      }
    } catch (error) {
      this.#log('debug', 'CDP 输入失败', { method, error: String(error) })
    }
  }

  #log(level, message, data) {
    const write = this.#logger?.[level]
    if (typeof write === 'function') write.call(this.#logger, `[remote-cdp] ${message}`, data)
  }
}

/** 把一条 page 级 CDP 连接包装成 Promise 接口；只实现本适配器用到的子集 */
class CdpSocket {
  #url
  #socket = null
  #nextId = 1
  #pending = new Map()
  #handlers = new Map()
  #closeHandler = null
  #closed = false

  constructor(url) {
    this.#url = url
  }

  open(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.#url)
      const timer = setTimeout(() => {
        try { socket.close() } catch { /* 还没打开 */ }
        reject(new Error(`CDP 连接超时：${this.#url}`))
      }, timeoutMs)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        this.#socket = socket
        this.#closed = false
        resolve()
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error(`CDP 连接失败：${this.#url}`))
      })
      socket.addEventListener('message', (event) => this.#onMessage(event))
      socket.addEventListener('close', () => {
        this.#closed = true
        for (const pending of this.#pending.values()) {
          pending.reject(new Error('CDP 连接已关闭'))
        }
        this.#pending.clear()
        this.#closeHandler?.()
      })
    })
  }

  send(method, params) {
    if (this.#closed || this.#socket === null) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = this.#nextId
    this.#nextId += 1
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try {
        this.#socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.#pending.delete(id)
        reject(error)
      }
    })
  }

  on(event, handler) {
    if (event === 'close') this.#closeHandler = handler
    else this.#handlers.set(event, handler)
  }

  close() {
    this.#closed = true
    try { this.#socket?.close() } catch { /* 已经关了 */ }
  }

  #onMessage(event) {
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      if (message.error !== undefined) {
        pending.reject(new Error(`CDP 报错：${message.error.message ?? JSON.stringify(message.error)}`))
        return
      }
      pending.resolve(message.result ?? {})
      return
    }
    if (typeof message.method !== 'string') return
    const handler = this.#handlers.get(message.method)
    if (handler !== undefined) handler(message.params ?? {})
  }
}

function openCdpConnection(url) {
  return new CdpSocket(url)
}

/** 无头浏览器的帧源：首帧截取画面解决静态页空白，之后由 screencast 按重绘推帧 */
export class CdpFrameSource {
  #port
  #urlContains
  #logger
  #pickPage
  #createConnection
  #screencast
  #screenshotQuality
  #connection = null
  #stopping = false
  #ended = false
  #onFrame = null
  #onMeta = null
  #onEnd = null
  #meta = null
  #refreshing = false

  constructor({
    port,
    urlContains,
    logger,
    pickPage = pickPageFromPort,
    createConnection = openCdpConnection,
    screencast = SCREENCAST_OPTIONS,
    screenshotQuality = 75,
  }) {
    this.#port = port
    this.#urlContains = urlContains
    this.#logger = logger
    this.#pickPage = pickPage
    this.#createConnection = createConnection
    this.#screencast = screencast
    this.#screenshotQuality = screenshotQuality
  }

  get codec() { return 'jpeg' }

  /** 输入通道复用帧通道的 CDP 连接；source 还没启动时没有连接可用 */
  send(method, params) {
    if (this.#connection === null) return Promise.reject(new Error('CDP 连接还没有建立'))
    return this.#connection.send(method, params)
  }

  async start({ onFrame, onMeta, onEnd }) {
    this.#onFrame = onFrame
    this.#onMeta = onMeta
    this.#onEnd = onEnd
    this.#stopping = false
    this.#ended = false
    try {
      const page = await this.#pickPageWithRetry()
      if (this.#stopping) return
      if (page === undefined) {
        const error = new Error(`调试端口 ${this.#port} 上没有可用的页面目标`)
        error.code = 'cdp_no_page'
        throw error
      }
      const connection = this.#createConnection(page.webSocketDebuggerUrl)
      this.#connection = connection
      const active = () => !this.#stopping && this.#connection === connection
      await connection.open()
      if (!active()) return
      connection.on('Page.screencastFrame', (event) => this.#onScreencast(event))
      connection.on('close', () => this.#onClosed(connection))
      await connection.send('Page.enable')
      if (!active()) return
      try {
        const metrics = await connection.send('Page.getLayoutMetrics')
        if (!active()) return
        const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? metrics.visualViewport
        if (viewport !== undefined) {
          this.#emitMeta(viewport.clientWidth, viewport.clientHeight, 1)
        }
      } catch (error) {
        if (!active()) return
        this.#log('debug', '读取页面尺寸失败', { error: String(error) })
      }
      try {
        await this.#capture()
      } catch (error) {
        if (!active()) return
        this.#log('debug', '首帧截取画面失败', { error: String(error) })
      }
      if (!active()) return
      await connection.send('Page.startScreencast', this.#screencast)
    } catch (error) {
      if (!this.#stopping) throw error
    }
  }

  /** 调试端口刚起来时 /json/list 可能短暂拒绝连接；只对抛出的错误重试，选不到页面仍立即报错 */
  async #pickPageWithRetry(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    let lastError = null
    for (;;) {
      if (this.#stopping) return undefined
      try {
        return await this.#pickPage(this.#port, this.#urlContains)
      } catch (error) {
        if (this.#stopping) return undefined
        lastError = error
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    const error = new Error(`CDP 调试端口还不可用：${lastError?.message ?? '未知错误'}`)
    error.code = 'cdp_unavailable'
    throw error
  }

  async refresh() {
    if (this.#connection === null || this.#stopping || this.#refreshing) return
    this.#refreshing = true
    try {
      await this.#capture()
    } catch (error) {
      this.#log('debug', '刷新画面失败', { error: String(error) })
    } finally {
      this.#refreshing = false
    }
  }

  stop() {
    this.#stopping = true
    const connection = this.#connection
    this.#connection = null
    try { connection?.close() } catch (error) {
      this.#log('debug', '关闭 CDP 连接失败', { error: String(error) })
    }
  }

  async #capture() {
    const connection = this.#connection
    if (connection === null || this.#stopping) return
    const result = await connection.send('Page.captureScreenshot', { format: 'jpeg', quality: this.#screenshotQuality })
    if (this.#stopping || this.#connection !== connection) return
    if (typeof result.data === 'string') this.#emitFrame(result.data)
  }

  #onScreencast(event) {
    if (this.#connection === null || this.#stopping) return
    if (event.sessionId !== undefined) {
      const result = this.#connection.send('Page.screencastFrameAck', { sessionId: event.sessionId })
      if (result !== undefined && typeof result.catch === 'function') result.catch(() => {})
    }
    const metadata = event.metadata
    if (metadata !== undefined && metadata !== null) {
      this.#emitMeta(metadata.deviceWidth, metadata.deviceHeight, metadata.pageScaleFactor)
    }
    if (typeof event.data === 'string' && event.data.length > 0) this.#emitFrame(event.data)
  }

  #emitFrame(base64) {
    if (typeof this.#onFrame !== 'function') return
    this.#onFrame({ kind: 'jpeg', data: Buffer.from(base64, 'base64') })
  }

  #emitMeta(width, height, pageScaleFactor) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const next = {
      width: Math.round(width),
      height: Math.round(height),
      pageScaleFactor: Number.isFinite(pageScaleFactor) ? pageScaleFactor : 1,
    }
    if (this.#meta !== null
      && this.#meta.width === next.width
      && this.#meta.height === next.height
      && this.#meta.pageScaleFactor === next.pageScaleFactor) return
    this.#meta = next
    this.#onMeta?.(next)
  }

  #onClosed(connection) {
    if (connection !== this.#connection || this.#stopping) return
    this.#connection = null
    this.#end('transport')
  }

  #end(reason) {
    if (this.#ended) return
    this.#ended = true
    this.#onEnd?.(reason)
  }

  #log(level, message, data) {
    const write = this.#logger?.[level]
    if (typeof write !== 'function') return
    if (data === undefined) write.call(this.#logger, `[remote-cdp] ${message}`)
    else write.call(this.#logger, `[remote-cdp] ${message}`, data)
  }
}