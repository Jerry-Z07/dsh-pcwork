// 无头浏览器的画中画帧流：把 CdpFrameSource 的 JPEG 帧扇出成只读 WebSocket。
// 与 handoff 的 RemoteSession 分开：观看端不需要输入、票据与单观看者状态，重连也不影响页面。
import { CdpFrameSource } from './remote-cdp.js'
import { WsConnection, rejectUpgrade } from './ws.js'

/** 浮窗尺寸不需要 handoff 那档清晰度：降到 55 并限高 720，带宽与首帧延迟都更稳 */
const WATCH_SCREENCAST = Object.freeze({
  format: 'jpeg',
  quality: 55,
  maxWidth: 1280,
  maxHeight: 720,
  everyNthFrame: 1,
})
const WATCH_SCREENSHOT_QUALITY = 55
/** 单个客户端积压超过 1 MiB 就跳过后续帧：浮窗慢一拍没关系，不能把进程内存堆满 */
const MAX_CLIENT_BACKLOG = 1 << 20

export class BrowserWatchStream {
  #desktop
  #port
  #logger
  #createSource
  #source = null
  #starting = null
  #startingSource = null
  #stoppedSources = new WeakSet()
  #clients = new Set()
  #config = { type: 'config', codec: 'jpeg', fps: 0, width: 0, height: 0 }
  #failed = null
  #closed = false
  #frames = 0
  #bytes = 0
  #dropped = 0

  constructor({ desktop, port, logger, createSource = (options) => new CdpFrameSource(options) }) {
    this.#desktop = desktop
    this.#port = port
    this.#logger = logger
    this.#createSource = createSource
  }

  get desktop() { return this.#desktop }

  /** 失败原因：会话层据此决定下一次连接是复用还是重建 */
  get failed() { return this.#failed }

  get alive() {
    return this.#closed === false && this.#failed === null && this.#source !== null
  }

  stats() {
    return {
      alive: this.alive,
      desktop: this.#desktop,
      codec: 'jpeg',
      clients: this.#clients.size,
      frames: this.#frames,
      bytes: this.#bytes,
      dropped: this.#dropped,
      error: this.#failed?.message,
    }
  }

  /**
   * 接一条观看连接。握手失败按 HTTP 错误回绝；帧源是懒启动的，
   * 第一个观看者到达时才去连 CDP，没有用户看就不占浏览器连接。
   */
  attach(request, socket, head) {
    if (this.#closed) {
      rejectUpgrade(socket, 503, '画中画已经关闭')
      return
    }
    if (this.#failed !== null) {
      rejectUpgrade(socket, 503, '画中画画面已经断开')
      return
    }
    let peer
    try {
      peer = WsConnection.accept(request, socket, head)
    } catch (error) {
      rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '升级请求无效')
      return
    }
    this.#clients.add(peer)
    peer.onclose = () => {
      this.#clients.delete(peer)
      if (this.#clients.size === 0) this.#releaseSource()
    }
    peer.sendText(JSON.stringify(this.#config))
    void this.#ensureSource().catch((error) => this.#fail(error))
  }

  /** 懒启 CDP 帧源；并发首连只建一条连接 */
  #ensureSource() {
    if (this.#source !== null) return Promise.resolve(this.#source)
    if (this.#starting !== null) return this.#starting
    if (this.#failed !== null) return Promise.reject(new Error(this.#failed.message))
    this.#starting = (async () => {
      const source = this.#createSource({
        port: this.#port,
        logger: this.#logger,
        screencast: WATCH_SCREENCAST,
        screenshotQuality: WATCH_SCREENSHOT_QUALITY,
      })
      this.#startingSource = source
      try {
        await source.start({
          onFrame: (frame) => this.#publish(frame),
          onMeta: (meta) => this.#publishMeta(meta),
          onEnd: (reason) => this.#fail(new Error(`CDP 画面结束（${reason}）`)),
        })
      } catch (error) {
        this.#stopSource(source)
        throw error
      } finally {
        if (this.#startingSource === source) this.#startingSource = null
      }
      if (this.#closed || this.#failed !== null || this.#clients.size === 0) {
        this.#stopSource(source)
        return
      }
      this.#source = source
      return source
    })()
    // 失败要留给下一个 attach 看到；同时清掉 starting，避免之后再连永远获取到同一个 rejected promise
    this.#starting = this.#starting
      .catch((error) => {
        this.#fail(error)
        throw error
      })
      .finally(() => {
        this.#starting = null
      })
    return this.#starting
  }

  #publish(frame) {
    if (this.#closed || this.#failed !== null) return
    const data = frame?.data
    if (!Buffer.isBuffer(data) || data.length === 0) return
    this.#frames += 1
    this.#bytes += data.length
    for (const peer of this.#clients) {
      if (peer.bufferedBytes > MAX_CLIENT_BACKLOG) {
        this.#dropped += 1
        continue
      }
      try {
        peer.sendBinary(data)
      } catch (error) {
        this.#clients.delete(peer)
        try { peer.close(1011, '发送画面失败') } catch { /* 对端已经走了 */ }
      }
    }
  }

  #publishMeta(meta) {
    if (this.#closed || this.#failed !== null) return
    const width = Number(meta?.width)
    const height = Number(meta?.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const next = { ...this.#config, width: Math.round(width), height: Math.round(height) }
    if (next.width === this.#config.width && next.height === this.#config.height) return
    this.#config = next
    for (const peer of this.#clients) {
      try { peer.sendText(JSON.stringify(next)) } catch { /* 下一帧会触发重连 */ }
    }
  }

  /** 同一个帧源只停一次，避免关闭、失败与迟到启动重复收尾 */
  #stopSource(source) {
    if (source === null || source === undefined || this.#stoppedSources.has(source)) return
    this.#stoppedSources.add(source)
    try { source.stop() } catch { /* 连接可能已经关了 */ }
  }

  /** 最后一个观看端断开就停源：没有用户看时不再占着浏览器的 CDP screencast */
  #releaseSource() {
    const source = this.#source
    this.#source = null
    this.#stopSource(source)
  }

  #fail(error) {
    if (this.#closed || this.#failed !== null) return
    this.#failed = {
      code: error?.code ?? 'watch_failed',
      message: String(error?.message ?? error),
    }
    this.#logger?.warn?.(`[pcwork] 画中画帧源断开（${this.#desktop}）：${this.#failed.message}`)
    for (const peer of this.#clients) {
      try { peer.close(1011, '画面源已断开') } catch { /* 对端已经走了 */ }
    }
    this.#clients.clear()
    const starting = this.#startingSource
    this.#startingSource = null
    this.#stopSource(starting)
    this.#stopSource(this.#source)
    this.#source = null
  }

  async close() {
    if (this.#closed) return
    this.#closed = true
    for (const peer of this.#clients) {
      try { peer.close(1001, '画中画关闭') } catch { /* 对端已经走了 */ }
    }
    this.#clients.clear()
    const starting = this.#startingSource
    this.#startingSource = null
    this.#stopSource(starting)
    this.#releaseSource()
  }
}
