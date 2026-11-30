// WebRTC 发送端：把预览流里的 H.264 访问单元打包成 RTP，浏览器用 <video> 解码。
// 只做单向视频；信令走宿主 HTTP 下的 WebSocket，ICE 用本机 host 候选。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const MTU = 1200
const PAYLOAD_TYPE = 96
const MAX_VIEWERS = 3
const PROFILE_WAIT_MS = 8000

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

/** H.264 RTP 载荷：每个 NAL 前加 4 字节大端长度。 */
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

class WebRtcViewer {
  #id
  #client
  #logger
  #timestamp
  #profile
  #peer
  #track
  #rtp
  #open = false
  #needKey = true
  #cachedKey = null
  #closed = false
  #ssrc

  constructor({ id, client, logger, profile, timestamp }) {
    this.#id = id
    this.#client = client
    this.#logger = logger
    this.#profile = profile
    this.#timestamp = timestamp
    this.#ssrc = (0x10000000 + id) >>> 0
  }

  get id() { return this.#id }

  start() {
    if (this.#closed || ndc === null) return
    try {
      const video = new ndc.Video('video', 'SendOnly')
      video.addH264Codec(PAYLOAD_TYPE, this.#profile)
      video.addSSRC(this.#ssrc, 'pcwork', 'pcwork', 'video')
      this.#peer = new ndc.PeerConnection(`pcwork-${this.#id}`, { iceServers: [] })
      this.#peer.onStateChange((state) => this.#logger?.debug?.(`[pcwork] WebRTC 观看端 ${this.#id} 状态 ${state}`))
      this.#peer.onIceStateChange((state) => this.#logger?.debug?.(`[pcwork] WebRTC ICE ${this.#id} ${state}`))
      this.#track = this.#peer.addTrack(video)
      this.#rtp = new ndc.RtpPacketizationConfig(this.#ssrc, 'pcwork', PAYLOAD_TYPE, 90000)
      const packetizer = new ndc.H264RtpPacketizer('Length', this.#rtp, MTU)
      packetizer.addToChain(new ndc.RtcpSrReporter(this.#rtp))
      packetizer.addToChain(new ndc.RtcpNackResponder())
      this.#track.setMediaHandler(packetizer)
      this.#track.onOpen(() => {
        this.#open = true
        // 先给一帧缓存关键帧，画面立刻有内容；随后的增量先丢掉，等下一个关键帧再续播。
        if (this.#cachedKey !== null) {
          this.#sendAnnexB(this.#cachedKey)
          this.#needKey = true
        }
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
    this.#sendAnnexB(accessUnit)
    if (key) this.#needKey = false
  }

  #sendAnnexB(accessUnit) {
    const nals = splitAnnexB(accessUnit)
    if (nals.length === 0) return
    try {
      this.#rtp.timestamp = this.#timestamp()
      this.#track.sendMessageBinary(lengthPrefixedNals(nals))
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
  #profileWaiters = []
  #closed = false
  #frameSeq = 0
  #streamStartAt = 0
  #available

  constructor({ codec = 'h264', logger, onKeyframeRequest } = {}) {
    this.#codec = codec
    this.#logger = logger
    this.#onKeyframeRequest = typeof onKeyframeRequest === 'function' ? onKeyframeRequest : undefined
    this.#available = loadNdc() !== null && codec === 'h264'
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
      const profile = spsProfile(splitAnnexB(accessUnit))
      if (profile !== undefined) {
        this.#profile = profile
        const waiters = this.#profileWaiters.splice(0)
        for (const resolve of waiters) resolve(profile)
      }
      this.#latestKey = Buffer.from(accessUnit)
    }
    if (!this.#available) return
    for (const viewer of this.#viewers.values()) viewer.push(accessUnit, key)
  }

  attach(client) {
    if (this.#closed) {
      client.close(1011, '预览流已停止')
      return
    }
    if (!this.#available) {
      client.sendText(JSON.stringify({ type: 'error', code: 'webrtc_unavailable', message: 'WebRTC 目前只支持 H.264' }))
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
      let profile = this.#profile
      if (profile === undefined) {
        profile = await Promise.race([
          new Promise((resolve) => { this.#profileWaiters.push(resolve) }),
          new Promise((resolve) => { setTimeout(() => resolve(undefined), PROFILE_WAIT_MS) }),
        ])
      }
      // 等关键帧的这段时间页面可能已经关了；关闭回调当时还看不到 viewer，
      // 只能靠这个标志阻止等待结束后再建出一个永远收不到 onclose 的观看端。
      if (cancelled) return
      if (profile === undefined) {
        client.sendText(JSON.stringify({ type: 'error', code: 'webrtc_no_keyframe', message: '等不到 H.264 关键帧' }))
        client.close(1011, '等不到关键帧')
        return
      }
      if (this.#closed) return
      viewer = new WebRtcViewer({ id, client, logger: this.#logger, profile, timestamp })
      this.#viewers.set(id, viewer)
      if (this.#latestKey !== null) viewer.cacheKey(this.#latestKey)
      viewer.start()
      // 缓存关键帧只能让画面先出来；接下来这一段增量帧还缺参考帧，向编码器要一个 IDR 才能续播。
      try { this.#onKeyframeRequest?.() } catch (error) {
        this.#logger?.warn?.(`[pcwork] 请求关键帧失败：${error.message}`)
      }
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
    const waiters = this.#profileWaiters.splice(0)
    for (const resolve of waiters) resolve(undefined)
  }
}
