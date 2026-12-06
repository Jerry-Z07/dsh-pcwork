// WebRTC 发送端：把预览流里的访问单元打包成 RTP，浏览器用 <video> 解码。
// 只做单向视频；信令走宿主 HTTP 下的 WebSocket，ICE 用本机 host 候选。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const MTU = 1200
const MAX_VIEWERS = 3
const PROFILE_WAIT_MS = 8000

/**
 * 每种编码器的载荷类型与访问单元形态。载荷类型由发送端定，浏览器在 SDP 里回显；
 * H.264/HEVC 是 Annex-B（RTP 要长度前缀），AV1 是裸 OBU 的 temporal unit。
 */
const CODECS = {
  h264: { payloadType: 96, annexb: true },
  hevc: { payloadType: 97, annexb: true },
  av1: { payloadType: 98, annexb: false },
}

// 懒加载原生插件：只导入 session.js 的测试不该启动 libdatachannel 的后台线程。
let ndc
function loadNdc() {
  if (ndc !== undefined) return ndc
  try {
    ndc = require('node-datachannel')
    ndc.initLogger?.('Warning', () => {})
  } catch {
    ndc = null
  }
  return ndc
}

/**
 * 停掉 libdatachannel 的日志回调。initLogger 注册的 ThreadSafeCallback 会一直挂在
 * 事件循环上，插件卸载后进程不退出；下一次 loadNdc 会重新初始化。
 */
export function cleanupWebRtc() {
  if (ndc === undefined || ndc === null) return
  const module = ndc
  ndc = undefined
  try { module.cleanup?.() } catch { /* 原生库已经退出 */ }
}

/** Annex-B 访问单元切成裸 NAL；RTP 的 H.264 packetizer 要的是长度前缀。 */
export function splitAnnexB(buffer) {
  const starts = []
  for (let index = 0; index + 2 < buffer.length; index += 1) {
    if (buffer[index] === 0 && buffer[index + 1] === 0 && buffer[index + 2] === 1) {
      starts.push(index)
      index += 2
    }
  }
  if (starts.length === 0) return []
  const nals = []
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index] + 3
    let end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    while (end > begin && buffer[end - 1] === 0) end -= 1
    if (end > begin) nals.push(buffer.subarray(begin, end))
  }
  return nals
}

/** H.264 RTP 载荷：每个 NAL 前加 4 字节大端长度。HEVC 的打包方式相同。 */
export function lengthPrefixedNals(nals) {
  const parts = []
  for (const nal of nals) {
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(nal.length)
    parts.push(header, nal)
  }
  return Buffer.concat(parts)
}

/** SPS 的 profile_idc / 约束位 / level_idc，拼成 SDP 里的 profile-level-id。 */
export function spsProfile(nals) {
  const sps = nals.find((nal) => (nal[0] & 0x1f) === 7)
  if (sps === undefined || sps.length < 4) return undefined
  return `${sps[1].toString(16).padStart(2, '0')}${sps[2].toString(16).padStart(2, '0')}${sps[3].toString(16).padStart(2, '0')}`
}

/** 按编码器建 RTP packetizer：H.264/HEVC 吃长度前缀，AV1 吃整个 temporal unit。 */
export function createPacketizer(module, codec, rtp, mtu = MTU) {
  if (codec === 'h264') return new module.H264RtpPacketizer('Length', rtp, mtu)
  if (codec === 'hevc') return new module.H265RtpPacketizer('Length', rtp, mtu)
  if (codec === 'av1') return new module.AV1RtpPacketizer('TemporalUnit', rtp, mtu)
  return undefined
}

class WebRtcViewer {
  #id
  #client
  #logger
  #timestamp
  #codec
  #profile
  #peer
  #track
  #rtp
  #onOpen
  #open = false
  #needKey = true
  #cachedKey = null
  #closed = false
  #ssrc

  constructor({ id, client, logger, codec, profile, timestamp, onOpen }) {
    this.#id = id
    this.#client = client
    this.#logger = logger
    this.#codec = codec
    this.#profile = profile
    this.#timestamp = timestamp
    this.#onOpen = onOpen
    this.#ssrc = (0x10000000 + id) >>> 0
  }

  get id() { return this.#id }

  start() {
    if (this.#closed || ndc === null) return
    const spec = CODECS[this.#codec]
    if (spec === undefined) return
    try {
      const video = new ndc.Video('video', 'SendOnly')
      if (this.#codec === 'h264') video.addH264Codec(spec.payloadType, this.#profile)
      else if (this.#codec === 'hevc') video.addH265Codec(spec.payloadType)
      else video.addAV1Codec(spec.payloadType)
      video.addSSRC(this.#ssrc, 'pcwork', 'pcwork', 'video')
      this.#peer = new ndc.PeerConnection(`pcwork-${this.#id}`, { iceServers: [] })
      this.#peer.onStateChange((state) => this.#logger?.debug?.(`[pcwork] WebRTC 观看端 ${this.#id} 状态 ${state}`))
      this.#peer.onIceStateChange((state) => this.#logger?.debug?.(`[pcwork] WebRTC ICE ${this.#id} ${state}`))
      this.#track = this.#peer.addTrack(video)
      this.#rtp = new ndc.RtpPacketizationConfig(this.#ssrc, 'pcwork', spec.payloadType, 90000)
      const packetizer = createPacketizer(ndc, this.#codec, this.#rtp)
      packetizer.addToChain(new ndc.RtcpSrReporter(this.#rtp))
      packetizer.addToChain(new ndc.RtcpNackResponder())
      this.#track.setMediaHandler(packetizer)
      this.#track.onOpen(() => {
        this.#open = true
        // 缓存关键帧只够先出一帧；后续增量缺参考帧，向编码器要一个 IDR 才能续播。
        if (this.#cachedKey !== null) {
          this.#send(this.#cachedKey)
          this.#needKey = true
        }
        this.#onOpen?.()
      })
      this.#track.onClosed(() => { this.#open = false })
      this.#track.onError((error) => this.#logger?.warn?.(`[pcwork] WebRTC 轨道错误：${error}`))
      this.#peer.onLocalDescription((sdp, type) => {
        this.#client.sendText(JSON.stringify({ type, sdp }))
      })
      this.#peer.onLocalCandidate((candidate, mid) => {
        this.#client.sendText(JSON.stringify({ type: 'candidate', candidate, mid: mid ?? 'video' }))
      })
      this.#peer.setLocalDescription()
    } catch (error) {
      this.#logger?.warn?.(`[pcwork] WebRTC 启动失败：${error.message}`)
      this.#fail('webrtc_start_failed', 'WebRTC 启动失败')
    }
  }

  handle(message) {
    if (this.#closed || this.#peer === undefined) return
    try {
      if (message.type === 'answer' && typeof message.sdp === 'string') {
        this.#peer.setRemoteDescription(message.sdp, 'answer')
        return
      }
      if (message.type === 'candidate' && typeof message.candidate === 'string') {
        this.#peer.addRemoteCandidate(message.candidate, message.mid ?? 'video')
      }
    } catch (error) {
      this.#logger?.warn?.(`[pcwork] WebRTC 信令处理失败：${error.message}`)
    }
  }

  cacheKey(accessUnit) {
    this.#cachedKey = Buffer.from(accessUnit)
  }

  push(accessUnit, key) {
    if (!this.#open || this.#closed) return
    if (this.#needKey && !key) return
    this.#send(accessUnit)
    if (key) this.#needKey = false
  }

  #send(accessUnit) {
    const spec = CODECS[this.#codec]
    let payload = accessUnit
    if (spec.annexb) {
      const nals = splitAnnexB(accessUnit)
      if (nals.length === 0) return
      payload = lengthPrefixedNals(nals)
    }
    try {
      this.#rtp.timestamp = this.#timestamp()
      this.#track.sendMessageBinary(payload)
    } catch (error) {
      this.#logger?.warn?.(`[pcwork] WebRTC 发送失败：${error.message}`)
    }
  }

  #fail(code, message) {
    try { this.#client.sendText(JSON.stringify({ type: 'error', code, message })) } catch { /* 已断开 */ }
    this.close()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.#open = false
    const client = this.#client
    this.#client = undefined
    try { this.#peer?.close() } catch { /* 已关闭 */ }
    this.#peer = undefined
    this.#track = undefined
    try { client?.close(1001, '预览流已停止') } catch { /* 已断开 */ }
  }
}

/** 管理所有观看端；由 PreviewStream 的 onAccessUnit 驱动。 */
export class WebRtcHub {
  #codec
  #logger
  #onKeyframeRequest
  #viewers = new Map()
  #nextId = 1
  #latestKey = null
  #profile
  #readyWaiters = []
  #closed = false
  #frameSeq = 0
  #streamStartAt = 0
  #available

  constructor({ codec = 'h264', logger, onKeyframeRequest } = {}) {
    this.#codec = codec
    this.#logger = logger
    this.#onKeyframeRequest = typeof onKeyframeRequest === 'function' ? onKeyframeRequest : undefined
    this.#available = loadNdc() !== null && CODECS[codec] !== undefined
  }

  get available() { return this.#available }
  get viewers() { return this.#viewers.size }
  get maxViewers() { return MAX_VIEWERS }

  state() {
    return {
      available: this.#available,
      codec: this.#codec,
      viewers: this.#viewers.size,
      maxViewers: MAX_VIEWERS,
    }
  }

  push(flags, accessUnit) {
    if (this.#closed) return
    this.#frameSeq += 1
    const key = (flags & 0x01) === 1
    if (key) {
      if (this.#codec === 'h264') {
        const profile = spsProfile(splitAnnexB(accessUnit))
        if (profile !== undefined) this.#profile = profile
      }
      this.#latestKey = Buffer.from(accessUnit)
      if (this.#ready()) {
        const waiters = this.#readyWaiters.splice(0)
        for (const resolve of waiters) resolve(true)
      }
    }
    if (!this.#available) return
    for (const viewer of this.#viewers.values()) viewer.push(accessUnit, key)
  }

  /** H.264 要等 SPS 才能写 SDP 的 profile-level-id；其它编码器等第一帧关键帧就能开始。 */
  #ready() {
    return this.#codec === 'h264' ? this.#profile !== undefined : this.#latestKey !== null
  }

  /** 让编码器立刻出一个 IDR：流没在跑或已经关掉时由回调方自己忽略。 */
  #requestKeyframe() {
    try { this.#onKeyframeRequest?.() } catch (error) {
      this.#logger?.warn?.(`[pcwork] 请求关键帧失败：${error.message}`)
    }
  }

  attach(client) {
    if (this.#closed) {
      client.close(1011, '预览流已停止')
      return
    }
    if (!this.#available) {
      client.sendText(JSON.stringify({ type: 'error', code: 'webrtc_unavailable', message: '这个编码器没有 WebRTC 通道' }))
      client.close(1003, 'WebRTC 不可用')
      return
    }
    if (this.#viewers.size >= MAX_VIEWERS) {
      client.sendText(JSON.stringify({ type: 'error', code: 'viewer_limit', message: '观看端已满（最多 3 个）' }))
      client.close(1013, '观看端已满')
      return
    }
    const id = this.#nextId
    this.#nextId += 1
    let viewer
    let cancelled = false
    const timestamp = () => {
      if (this.#streamStartAt === 0) this.#streamStartAt = Date.now()
      return ((Date.now() - this.#streamStartAt) * 90) >>> 0
    }
    const start = async () => {
      if (!this.#ready()) {
        // 桌面空闲时编码器可能很久不出 IDR，干等只会等到超时、重试也还是等不到，
        // 所以先向编码器要一个关键帧再等。
        this.#requestKeyframe()
        await Promise.race([
          new Promise((resolve) => { this.#readyWaiters.push(resolve) }),
          new Promise((resolve) => { setTimeout(() => resolve(false), PROFILE_WAIT_MS) }),
        ])
      }
      // 等关键帧的这段时间页面可能已经关了；关闭回调当时还看不到 viewer，
      // 只能靠这个标志阻止等待结束后再建出一个永远收不到 onclose 的观看端。
      if (cancelled) return
      if (!this.#ready()) {
        client.sendText(JSON.stringify({ type: 'error', code: 'webrtc_no_keyframe', message: '等不到关键帧' }))
        client.close(1011, '等不到关键帧')
        return
      }
      if (this.#closed) return
      viewer = new WebRtcViewer({ id, client, logger: this.#logger, codec: this.#codec, profile: this.#profile, timestamp, onOpen: () => this.#requestKeyframe() })
      this.#viewers.set(id, viewer)
      if (this.#latestKey !== null) viewer.cacheKey(this.#latestKey)
      viewer.start()
      // 轨道打开时还会再要一个 IDR：缓存关键帧之后的增量帧缺参考帧。
      this.#requestKeyframe()
    }
    client.onmessage = (payload, isBinary) => {
      if (isBinary) return
      let message
      try { message = JSON.parse(Buffer.isBuffer(payload) ? payload.toString('utf8') : Buffer.from(payload).toString('utf8')) } catch { return }
      if (message.type === 'ready') {
        void start()
        return
      }
      viewer?.handle(message)
    }
    client.onclose = () => {
      cancelled = true
      viewer?.close()
      this.#viewers.delete(id)
      this.#logger?.debug?.(`[pcwork] WebRTC 观看端 ${id} 已断开`)
    }
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    for (const viewer of this.#viewers.values()) viewer.close()
    this.#viewers.clear()
    const waiters = this.#readyWaiters.splice(0)
    for (const resolve of waiters) resolve(undefined)
  }
}
