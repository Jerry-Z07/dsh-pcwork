// 桌面适配器：把会话桌面的预览流与 helper 输入接到 RemoteSession 的同一条用户输入通道上。
// 帧源只做「订阅 / 转信封」，面板里的画中画与接管页共享同一条流；输入汇把接管页给的
// 归一化坐标落成会话桌面的原生像素，再按原始按下/抬起逐条投递。helper 的 click/drag
// 是把整段手势压成一个请求，表达不了用户在中途改变方向。
import { VK as VK_BY_KEY } from './remote-cdp.js'

/** 修饰键位与 CDP 一致：Alt 1、Ctrl 2、Meta 4、Shift 8 */
const MODIFIER_BITS = Object.freeze({ alt: 1, ctrl: 2, meta: 4, shift: 8 })
const MODIFIER_VK = Object.freeze({ alt: 18, ctrl: 17, meta: 91, shift: 16 })
const MODIFIER_VKS = new Set(Object.values(MODIFIER_VK))

const VK_BY_CODE = Object.freeze({
  Space: 32,
  Minus: 189,
  Equal: 187,
  BracketLeft: 219,
  BracketRight: 221,
  Backslash: 220,
  Semicolon: 186,
  Quote: 222,
  Comma: 188,
  Period: 190,
  Slash: 191,
  Backquote: 192,
})

/** 接管页给的是 DOM 的 key/code；字母与数字在画面里按 text 输入，这里只补功能键与快捷键 */
export function vkOf(key, code) {
  if (typeof key === 'string' && VK_BY_KEY[key] !== undefined) return VK_BY_KEY[key]
  if (typeof code === 'string') {
    if (VK_BY_CODE[code] !== undefined) return VK_BY_CODE[code]
    const letter = /^Key([A-Z])$/.exec(code)
    if (letter !== null) return 65 + (letter[1].charCodeAt(0) - 65)
    const digit = /^Digit([0-9])$/.exec(code)
    if (digit !== null) return 48 + Number(digit[1])
  }
  return undefined
}

/** DOM 的像素滚轮换成滚轮刻度：一格 120，触控板的小位移也至少给一格 */
function wheelDelta(px) {
  if (!Number.isFinite(px) || px === 0) return 0
  const steps = Math.sign(px) * Math.max(1, Math.round(Math.abs(px) / 100))
  return steps * 120
}

/**
 * 会话桌面的帧源：订阅 `PreviewStream`，把上游的 `[1B flags][访问单元]` 转成
 * `{kind, data}` 信封。上游的 config 文本原样交给接管页，由它配 WebCodecs。
 */
export class DesktopFrameSource {
  #stream
  #getSize
  #logger
  #unsubscribe = null
  #onFrame = null
  #onMeta = null
  #onEnd = null
  #meta = null
  #codec = 'video'
  #stopping = false
  #ended = false

  /**
   * @param {object} input
   * @param {import('./stream.js').PreviewStream} input.stream 会话的预览流
   * @param {() => {width: number, height: number}} input.getSize 会话桌面的原生尺寸
   */
  constructor({ stream, getSize, logger }) {
    if (stream === undefined) throw new Error('DesktopFrameSource 需要预览流')
    if (typeof getSize !== 'function') throw new Error('DesktopFrameSource 需要尺寸读取函数')
    this.#stream = stream
    this.#getSize = getSize
    this.#logger = logger
    if (typeof stream.codec === 'string') this.#codec = stream.codec
  }

  /** 接管页据此分辨 JPEG 与视频两套解码；真正的 avc1 串在 config 帧里 */
  get codec() { return this.#codec }

  start({ onFrame, onMeta, onEnd }) {
    this.#onFrame = onFrame
    this.#onMeta = onMeta
    this.#onEnd = onEnd
    this.#stopping = false
    this.#ended = false
    // 先给尺寸：接管页从第一帧起就要能把指针坐标换算成像素
    this.#emitMeta()
    this.#unsubscribe = this.#stream.subscribe({
      sendText: (text) => this.#onText(text),
      sendBinary: (message) => this.#onBinary(message),
      close: (code, reason) => this.#onClosed(code, reason),
      // 观看端的积压由 RemoteSession 自己按 socket 水位丢帧，这里不参与
      bufferedBytes: 0,
    })
  }

  /** 重发一次尺寸，并要编码器出下一帧 IDR：接管页切回字节帧或点刷新时要立刻有画面 */
  refresh() {
    this.#emitMeta()
    this.#stream.requestKeyframe?.()
  }

  stop() {
    this.#stopping = true
    const unsubscribe = this.#unsubscribe
    this.#unsubscribe = null
    try { unsubscribe?.() } catch (error) {
      this.#log('debug', '退订预览流失败', { error: String(error) })
    }
  }

  #onText(text) {
    if (this.#stopping) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (message === null || typeof message !== 'object' || message.type !== 'config') return
    if (typeof message.codec === 'string' && message.codec.length > 0) this.#codec = message.codec
    this.#onFrame?.({ kind: 'config', data: Buffer.from(text, 'utf8') })
  }

  #onBinary(message) {
    // 帧消息头是 flags(1) + 采集时刻(8)，接管页只要 flags 和载荷
    if (this.#stopping || !Buffer.isBuffer(message) || message.length < 10) return
    const key = (message[0] & 0x01) === 1
    this.#emitMeta()
    this.#onFrame?.({ kind: key ? 'key' : 'delta', data: message.subarray(9) })
  }

  #onClosed(code, reason) {
    if (this.#stopping || this.#ended) return
    this.#log('debug', '预览流断开', { code, reason })
    this.#end('transport')
  }

  #emitMeta() {
    if (typeof this.#onMeta !== 'function') return
    const size = this.#getSize()
    if (size === null || typeof size !== 'object') return
    const width = Number(size.width)
    const height = Number(size.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const next = { width: Math.round(width), height: Math.round(height), pageScaleFactor: 1 }
    if (this.#meta !== null
      && this.#meta.width === next.width
      && this.#meta.height === next.height) return
    this.#meta = next
    this.#onMeta(next)
  }

  #end(reason) {
    if (this.#ended) return
    this.#ended = true
    this.#onEnd?.(reason)
  }

  #log(level, message, data) {
    const write = this.#logger?.[level]
    if (typeof write !== 'function') return
    if (data === undefined) write.call(this.#logger, `[desktop-handoff] ${message}`)
    else write.call(this.#logger, `[desktop-handoff] ${message}`, data)
  }
}

/**
 * 会话桌面的输入汇：坐标已经是 meta 空间的绝对像素，直接交给 helper。
 * 一条请求串一条链。helper 按行顺序执行，中间插进一个 move 会让拖拽跳到别处。
 */
export class DesktopInputSink {
  #session
  #logger
  #tail = Promise.resolve()
  #heldButtons = new Set()
  #heldKeys = new Set()
  #heldModifiers = new Set()
  #pointerModifiers = new Set()
  #moveBusy = false
  #pendingMove = null
  #releaseDepth = 0

  /** @param {{session: {input: Function}, logger?: object}} input */
  constructor({ session, logger }) {
    if (session === undefined || typeof session.input !== 'function') {
      throw new Error('DesktopInputSink 需要会话的 input 方法')
    }
    this.#session = session
    this.#logger = logger
  }

  pointer({ action, x, y, button, modifiers }) {
    if (action === 'move') {
      this.#move(x, y)
      return
    }
    if (action !== 'down' && action !== 'up') return
    const name = button === 'right' || button === 'middle' ? button : 'left'
    const mask = Number.isInteger(modifiers) ? modifiers & 0x0f : 0
    this.#enqueue(async () => {
      if (action === 'down') {
        // Shift 点击、Ctrl 加选这类手势：修饰键在按下之前就得按着，抬起之后再松
        await this.#pressModifiers(mask)
        await this.#apply('mousedown', { button: name, x, y })
        this.#heldButtons.add(name)
        return
      }
      await this.#apply('mouseup', { button: name, x, y })
      this.#heldButtons.delete(name)
      await this.#releasePointerModifiers()
    })
  }

  wheel({ x, y, deltaX, deltaY }) {
    const horizontal = Math.abs(deltaX) > Math.abs(deltaY)
    const delta = wheelDelta(horizontal ? deltaX : deltaY)
    if (delta === 0) return
    this.#enqueue(() => this.#apply('wheel', { x, y, delta, horizontal }))
  }

  key({ action, key, code, modifiers }) {
    const vk = vkOf(key, code)
    if (vk === undefined) return
    const mask = Number.isInteger(modifiers) ? modifiers & 0x0f : 0
    this.#enqueue(async () => {
      if (action === 'down') {
        // 修饰键按位补按：DOM 只告诉主键事件带了哪些修饰键，不会单独发修饰键的 down
        for (const [name, bit] of Object.entries(MODIFIER_BITS)) {
          if ((mask & bit) === 0) continue
          const modVk = MODIFIER_VK[name]
          // 按的正是修饰键本身（Shift 的 vk 就是 16）：别补按一次再按一次
          if (modVk === vk || this.#heldModifiers.has(modVk)) continue
          await this.#apply('keydown', { vk: modVk })
          this.#heldModifiers.add(modVk)
        }
        await this.#apply('keydown', { vk })
        // 用户按下的就是修饰键本身（Shift）：记在修饰键表里，抬手时随表一起抬
        if (MODIFIER_VKS.has(vk)) this.#heldModifiers.add(vk)
        else this.#heldKeys.add(vk)
        return
      }
      await this.#apply('keyup', { vk })
      this.#heldKeys.delete(vk)
      this.#heldModifiers.delete(vk)
      // 一次快捷键的修饰键随主键抬起结束；长按修饰键不在接管页的表达范围内
      await this.#releaseModifiers()
    })
  }

  text(value) {
    const text = String(value ?? '')
    if (text.length === 0) return
    this.#enqueue(() => this.#apply('type', { text }))
  }

  /** 等已经排队的输入发完：收尾与单测都要一个「全都落地了」的时刻 */
  flush() {
    return this.#tail
  }

  /** 页面断开或用户点完成：释放仍按下的按键或按钮，避免桌面保持按下状态 */
  release() {
    this.#releaseDepth += 1
    this.#pendingMove = null
    return this.#enqueue(async () => {
      try {
        for (const button of this.#heldButtons) await this.#apply('mouseup', { button })
        this.#heldButtons.clear()
        for (const vk of this.#heldKeys) await this.#apply('keyup', { vk })
        this.#heldKeys.clear()
        await this.#releaseModifiers()
      } finally {
        this.#releaseDepth -= 1
      }
    })
  }

  /** 按 mask 补按修饰键；手势结束后只松这里记下的那些 */
  async #pressModifiers(mask) {
    for (const [name, bit] of Object.entries(MODIFIER_BITS)) {
      if ((mask & bit) === 0) continue
      const modVk = MODIFIER_VK[name]
      if (this.#heldModifiers.has(modVk)) continue
      await this.#apply('keydown', { vk: modVk })
      this.#heldModifiers.add(modVk)
      this.#pointerModifiers.add(modVk)
    }
  }

  async #releasePointerModifiers() {
    for (const vk of this.#pointerModifiers) {
      if (!this.#heldModifiers.has(vk)) continue
      await this.#apply('keyup', { vk })
      this.#heldModifiers.delete(vk)
    }
    this.#pointerModifiers.clear()
  }

  async #releaseModifiers() {
    for (const vk of this.#heldModifiers) await this.#apply('keyup', { vk })
    this.#heldModifiers.clear()
  }

  /** 移动在飞的时候只记最后一个：鼠标事件比 helper 往返密得多 */
  #move(x, y) {
    if (this.#releaseDepth > 0) return
    if (this.#moveBusy) {
      this.#pendingMove = { x, y }
      return
    }
    this.#moveBusy = true
    this.#enqueue(async () => {
      try {
        await this.#apply('move', { x, y })
      } finally {
        this.#moveBusy = false
        const next = this.#pendingMove
        this.#pendingMove = null
        if (next !== null && this.#releaseDepth === 0) this.#move(next.x, next.y)
      }
    })
  }

  #enqueue(task) {
    this.#tail = this.#tail.then(task).catch((error) => {
      this.#log('debug', '桌面输入失败', { error: String(error) })
    })
    return this.#tail
  }

  #apply(command, params) {
    return this.#session.input(command, params)
  }

  #log(level, message, data) {
    const write = this.#logger?.[level]
    if (typeof write !== 'function') return
    if (data === undefined) write.call(this.#logger, `[desktop-handoff] ${message}`)
    else write.call(this.#logger, `[desktop-handoff] ${message}`, data)
  }
}