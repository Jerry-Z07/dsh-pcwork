// 预览流的宿主侧桥接：把子会话里 pcwork-stream 的 TCP 帧转成浏览器可解码的 WebSocket 帧。
// 上游帧格式（native/encode/stream_server.cpp）是
// `[1B flags][4B BE len][8B BE 采集毫秒][访问单元]`：H.264/HEVC 是 Annex-B，AV1 是
// low-overhead OBU。三条路径都不带 description，WebCodecs 侧按 Annex-B / OBU 解析，
// 参数集随关键帧在带内下发。
import { connect } from 'node:net'
import { WsConnection } from './ws.js'

/** 单个访问单元上限：1080p 关键帧通常在 100 KiB 量级，超过这个数说明上游已经错位 */
const MAX_AU_BYTES = 32 * 1024 * 1024
/** 单条连接堆积到这么多字节还没发出去，就只保关键帧 */
const MAX_CLIENT_BACKLOG = 1 << 20
/** 两次索要 IDR 的最小间隔：积压时每个关键帧后都会再次触发，需避免形成请求风暴 */
const KEYFRAME_REQUEST_GAP_MS = 200
/** 上游帧头：flags + 长度 + 采集时刻 */
const FRAME_HEADER_BYTES = 13
/** 浏览器帧头：flags + 采集时刻，长度由 WebSocket 消息边界给出 */
const CLIENT_HEADER_BYTES = 9

/** 每种编码的 NAL 类型判据：VCL 决定访问单元边界，参数集与 SEI 决定帧头要保留什么 */
const CODECS = {
  h264: {
    type: (header) => header & 0x1f,
    vcl: (type) => type >= 1 && type <= 5,
    parameterSets: [7, 8],
    sei: [6],
  },
  hevc: {
    type: (header) => (header >> 1) & 0x3f,
    vcl: (type) => type >= 0 && type <= 31,
    parameterSets: [32, 33, 34],
    sei: [39],
  },
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * 按 Annex-B 起始码切 NAL。起始码前的零字节属于分隔符，不并进上一个 NAL。
 * @param {Buffer} buffer 访问单元
 * @param {'h264' | 'hevc'} codec NAL 头解析方式
 * @returns {{type: number, data: Buffer}[]}
 */
export function splitNals(buffer, codec = 'h264') {
  const spec = CODECS[codec] ?? CODECS.h264
  const starts = []
  for (let index = 0; index + 2 < buffer.length; index += 1) {
    if (buffer[index] === 0 && buffer[index + 1] === 0 && buffer[index + 2] === 1) {
      starts.push(index)
      index += 2
    }
  }
  if (starts.length === 0) {
    return buffer.length === 0 ? [] : [{ type: spec.type(buffer[0]), data: buffer }]
  }
  const nals = []
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index] + 3
    let end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    while (end > begin && buffer[end - 1] === 0) end -= 1
    if (end <= begin) continue
    nals.push({ type: spec.type(buffer[begin]), data: buffer.subarray(begin, end) })
  }
  return nals
}

/** codec 字符串：avc1.PPCCLL（profile / constraint flags / level，各一字节十六进制） */
export function codecString(sps) {
  return 'avc1.' + [sps[1], sps[2], sps[3]].map((value) => value.toString(16).padStart(2, '0')).join('')
}

/** 编码器名 → 编码族；ffmpeg 的命名是 `<codec>_<api>` 或 `lib<codec>` */
export function codecOfEncoder(encoder) {
  if (/^(hevc|libx265)/.test(encoder)) return 'hevc'
  if (/^(av1|libsvtav1|libaom)/.test(encoder)) return 'av1'
  return 'h264'
}

/** 编码器名 → 实际后端；状态接口只暴露这四个稳定值 */
export function backendOfEncoder(encoder) {
  if (encoder.endsWith('_nvenc')) return 'nvenc'
  if (encoder.endsWith('_qsv')) return 'onevpl'
  if (encoder.endsWith('_amf')) return 'amf'
  return 'ffmpeg'
}

/** 大端位读取器，够解析 SPS 的 profile_tier_level 与 AV1 的 sequence header */
class BitReader {
  constructor(buffer) { this.buffer = buffer; this.bit = 0 }
  read(count) {
    let value = 0
    for (let index = 0; index < count; index += 1) {
      const byte = this.buffer[this.bit >> 3] ?? 0
      value = (value << 1) | ((byte >> (7 - (this.bit & 7))) & 1)
      this.bit += 1
    }
    return value >>> 0
  }
  skip(count) { this.bit += count }
  ue() {
    let zeros = 0
    while (this.bit + zeros < this.buffer.length * 8 && this.read(1) === 0) zeros += 1
    return zeros === 0 ? 0 : (2 ** zeros) - 1 + this.read(zeros)
  }
}

/** 去掉 Annex-B 的防竞争字节（00 00 03 → 00 00），只在解析参数集时用；转发给浏览器的仍是原始字节 */
function rbsp(data) {
  const out = Buffer.allocUnsafe(data.length)
  let length = 0
  let zeros = 0
  for (const byte of data) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    out[length] = byte
    length += 1
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return out.subarray(0, length)
}

/**
 * HEVC codec 字符串，按 ISO/IEC 14496-15 §E.3：`hev1.<space><idc>.<compat>.<tier><level>.<constraints>`。
 * 兼容位在字符串里按位序反转后写成十六进制，这就是常见串里 Main profile 的那个 `6`；
 * level 写十进制而不是十六进制。SPS 的 profile_tier_level 前面还有一个字节（vps id / sub-layers / nesting），
 * 所以位读要从第 3 个字节开始。
 */
export function hevcCodecString(sps) {
  const reader = new BitReader(rbsp(sps).subarray(3))
  const space = reader.read(2)
  const tier = reader.read(1)
  const idc = reader.read(5)
  let compatibility = 0
  for (let index = 0; index < 32; index += 1) compatibility = (compatibility << 1) | reader.read(1)
  let reversed = 0
  for (let index = 0; index < 32; index += 1) reversed = (reversed << 1) | ((compatibility >>> index) & 1)
  const constraints = []
  for (let index = 0; index < 6; index += 1) constraints.push(reader.read(8))
  const level = reader.read(8)
  let last = constraints.length - 1
  while (last >= 0 && constraints[last] === 0) last -= 1
  const tail = last >= 0 ? '.' + constraints.slice(0, last + 1).map((byte) => byte.toString(16).padStart(2, '0')).join('') : ''
  const spaceText = space === 0 ? '' : String.fromCharCode(0x40 + space)
  // 规范只留 6 位十六进制；位反转后前导零不写
  const compatibilityText = (reversed & 0xffffff).toString(16)
  return `hev1.${spaceText}${idc}.${compatibilityText}.${tier ? 'H' : 'L'}${level}${tail}`
}

/** AV1 codec 字符串：`av01.<profile>.<level><tier>.<bitDepth>`，取自 sequence header OBU */
export function av1CodecString(obu) {
  let offset = 1 // OBU 头
  if ((obu[0] & 0x04) !== 0) offset += 1 // extension header
  if ((obu[0] & 0x02) !== 0) {
    while (offset < obu.length && (obu[offset] & 0x80) !== 0) offset += 1
    offset += 1 // 长度字段的最后一个字节
  }
  const reader = new BitReader(obu.subarray(offset))
  const profile = reader.read(3)
  reader.read(1) // still_picture
  const reduced = reader.read(1)
  let level = 0
  let tier = 0
  if (reduced) {
    level = reader.read(5)
  } else {
    if (reader.read(1) === 1) {
      reader.skip(64) // num_units_in_display_tick + time_scale
      if (reader.read(1) === 1) reader.ue() // equal_picture_interval
    }
    const initialDelay = reader.read(1)
    const points = reader.read(5) + 1
    for (let index = 0; index < points; index += 1) {
      reader.read(12) // operating_point_idc
      const value = reader.read(5)
      if (index === 0) level = value
      if (value > 7) {
        const bit = reader.read(1)
        if (index === 0) tier = bit
      }
      if (initialDelay === 1) reader.read(4)
    }
  }
  // 字符串里的 level 就是 seq_level_idx 本身（08 表示 level 4.0）
  return `av01.${profile}.${String(level).padStart(2, '0')}${tier ? 'H' : 'M'}.08`
}

/**
 * 把一个上游访问单元裁成恰好一帧：丢掉帧后的 SEI/AUD，保留帧前的参数集与 SEI。
 * 上游按 VCL 切包，AUD 会挂在前一帧尾部；整包原样交给浏览器时，
 * Chrome 的 Annex-B 解析会把这些字节算进下一帧，解出来的画面缺片。
 * @param {{type: number, data: Buffer}[]} nals
 * @param {'h264' | 'hevc'} codec
 * @returns {Buffer | null} Annex-B 编码的单帧；没有 VCL 时返回 null
 */
export function framePayload(nals, codec = 'h264') {
  const spec = CODECS[codec] ?? CODECS.h264
  const first = nals.findIndex((nal) => spec.vcl(nal.type))
  if (first < 0) return null
  let last = first
  for (let index = first; index < nals.length; index += 1) {
    if (spec.vcl(nals[index].type)) last = index
  }
  // 先统计要保留的字节，再一次分配并写入，避免每帧创建 slice/filter/flatMap 中间数组。
  let length = 0
  for (let index = 0; index <= last; index += 1) {
    const nal = nals[index]
    const isPrefix = index < first && (spec.parameterSets.includes(nal.type) || spec.sei.includes(nal.type))
    if (isPrefix || index >= first) length += 4 + nal.data.length
  }
  const frame = Buffer.allocUnsafe(length)
  let offset = 0
  for (let index = 0; index <= last; index += 1) {
    const nal = nals[index]
    const isPrefix = index < first && (spec.parameterSets.includes(nal.type) || spec.sei.includes(nal.type))
    if (!isPrefix && index < first) continue
    frame[offset] = 0
    frame[offset + 1] = 0
    frame[offset + 2] = 0
    frame[offset + 3] = 1
    nal.data.copy(frame, offset + 4)
    offset += 4 + nal.data.length
  }
  return frame
}

/** 在 AV1 的 temporal unit 里找 OBU_SEQUENCE_HEADER，返回整个 OBU（含头与长度字段） */
export function findSequenceHeader(unit) {
  let offset = 0
  while (offset + 1 < unit.length) {
    const header = unit[offset]
    if ((header & 0x80) !== 0) return undefined // forbidden 位非零，不是 OBU 流
    const type = (header >> 3) & 0x0f
    let cursor = offset + 1
    if ((header & 0x04) !== 0) cursor += 1
    if ((header & 0x02) === 0) return undefined // 没有长度字段就走不下去
    let size = 0
    let shift = 0
    while (cursor < unit.length) {
      const byte = unit[cursor]
      cursor += 1
      size |= (byte & 0x7f) << shift
      shift += 7
      if ((byte & 0x80) === 0) break
    }
    const end = cursor + size
    if (end > unit.length) return undefined
    if (type === 1) return unit.subarray(offset, end)
    offset = end
  }
  return undefined
}

/**
 * 一路预览流：连子会话里的 TCP 帧服务，向若干监听者扇出。
 * 面板用 WebSocket 接（`attach`），桌面接管的帧源用 `subscribe` 直接拿字节；两者走同一套
 * 「先补 config、等到关键帧、慢了就只保关键帧」的规则。
 */
export class PreviewStream {
  #port
  #pid
  #codec
  #backend
  #transport
  #settings
  #options
  #logger
  #socket
  #chunks = []
  #bufferedBytes = 0
  #frameBytes = 0
  #clients = new Set()
  #sps
  #pps
  #header
  #config
  #lastKey
  #lastKeyFresh = false
  #lastKeyAt = 0
  #frames = 0
  #keyFrames = 0
  #bytes = 0
  #dropped = 0
  #keyframeRequestAt = 0
  #windowAt = Date.now()
  #windowFrames = 0
  #windowBytes = 0
  #fps = 0
  #mbit = 0
  #failed
  #stopping = false
  #onAccessUnit
  #onExit
  #exitCalled = false

  /**
   * @param {{port: number, pid?: number, codec?: 'h264' | 'hevc' | 'av1', backend?: 'nvenc' | 'onevpl' | 'amf' | 'ffmpeg', transport?: 'webrtc' | 'websocket', settings?: {fps?: number, width?: number, height?: number}, options: Record<string, unknown>, logger?: {warn?: Function, info?: Function}, onAccessUnit?: (flags: number, accessUnit: Buffer, capturedAt: number) => void, onExit?: (error: Error, info: {code: 'stream_closed' | 'stream_failed'}) => void}} params
   */
  constructor({ port, pid, codec = 'h264', backend, transport, settings = {}, options, logger, onAccessUnit, onExit }) {
    this.#port = port
    this.#pid = pid
    this.#codec = codec
    this.#backend = backend
    this.#transport = transport
    this.#settings = settings
    this.#options = options
    this.#logger = logger
    this.#onAccessUnit = typeof onAccessUnit === 'function' ? onAccessUnit : undefined
    this.#onExit = typeof onExit === 'function' ? onExit : undefined
  }

  /** 流进程的 pid（启动器回包中返回的 PID） */
  get pid() { return this.#pid }
  /** 码流封装：H.264/HEVC 为 Annex-B，AV1 为裸 OBU */
  get codec() { return this.#codec }
  get settings() { return this.#settings }
  get alive() { return this.#failed === undefined && this.#socket !== undefined }

  /** 正在收帧的观看端数量：会话靠它判断要不要继续编码 */
  get subscribers() { return this.#clients.size }

  /**
   * 连上流服务并等第一个访问单元。编码器起不来时流进程会自己退出，这里表现为连不上或
   * 连接提前关闭；桌面静止时 WGC 不出帧，所以超时且有连接也算就绪，等画面变化后再补帧。
   * @param {number} timeoutMs 等首帧的上限
   * @param {() => Promise<boolean>} [alive] 判断流进程是否还在，用来在编码器起不来时立刻失败
   */
  async open(timeoutMs, alive) {
    const deadline = Date.now() + timeoutMs
    const socket = await this.#connect(deadline, alive)
    this.#socket = socket
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', (error) => this.#fail(error))
    socket.on('close', () => { if (!this.#stopping) this.#fail(new Error('流进程已退出'), 'stream_closed') })
    while (this.#frames === 0 && Date.now() < deadline) {
      if (this.#failed !== undefined) throw this.#failed
      await sleep(50)
    }
    if (this.#frames === 0) {
      if (this.#failed !== undefined) throw this.#failed
      this.#logger?.info?.(`预览流已连接，${timeoutMs}ms 内桌面没有变化，等首帧`)
    }
  }

  async #connect(deadline, alive) {
    for (;;) {
      try {
        return await new Promise((resolve, reject) => {
          const socket = connect({ port: this.#port, host: '127.0.0.1' })
          // 帧要立刻转发：默认的 Nagle 算法会为节省数据包而延迟发送小数据块，中转链路不能有这种等待
          socket.setNoDelay(true)
          // 连上之前先挂一个空 handler：connect 到 open 之间若来 error，不能让它成为未捕获异常
          socket.on('error', () => {})
          socket.once('connect', () => resolve(socket))
          socket.once('error', reject)
        })
      } catch (error) {
        // 编码器不支持时 ffmpeg 立刻退出、流进程随之结束：此时不必等满超时
        if (alive !== undefined && !(await alive())) {
          const wrapped = new Error(`流进程已退出（编码器启动失败）`)
          wrapped.code = 'stream_exited'
          wrapped.cause = error
          throw wrapped
        }
        if (Date.now() >= deadline) {
          const wrapped = new Error(`连不上流端口 ${this.#port}：${error.message}`)
          wrapped.code = 'stream_connect_failed'
          throw wrapped
        }
        await sleep(100)
      }
    }
  }

  /**
   * 接一条升级请求：完成握手后按普通监听者登记。
   * 客户端可发 keyframe 请求关键帧，或发 config 重新取当前配置。
   * @returns {WsConnection}
   */
  attach(request, socket, head) {
    let client
    const connection = WsConnection.accept(request, socket, head, {
      allowClientData: true,
      onmessage: (payload, isBinary) => {
        if (isBinary) return
        let message
        try {
          message = JSON.parse(payload.toString('utf8'))
        } catch {
          return
        }
        if (message === null || typeof message !== 'object') return
        if (message.type === 'keyframe') {
          this.requestKeyframe()
          return
        }
        // 预览面板解码器重建后要一份新 config，不依赖下一帧参数集变化
        if (message.type === 'config' && client !== undefined && this.#config !== undefined) {
          client.sendText(JSON.stringify(this.#config))
        }
      },
    })
    client = connection
    const unsubscribe = this.subscribe(client)
    client.onclose = () => unsubscribe()
    return client
  }

  /**
   * 登记一个监听者。它要实现 `sendText(text)`、`sendBinary(buffer)`、`close(code, reason)`，
   * 可选 `bufferedBytes`（读不到时按 0 算，等于不丢帧）。
   * @param {{sendText?: Function, sendBinary?: Function, close?: Function, bufferedBytes?: number}} listener
   * @returns {() => void} 退订
   */
  subscribe(listener) {
    const client = {
      needKey: true,
      dropped: 0,
      sendText: (text) => listener.sendText?.(text),
      sendBinary: (buffer) => listener.sendBinary?.(buffer),
      close: (code, reason) => listener.close?.(code, reason),
      get bufferedBytes() {
        const value = listener.bufferedBytes
        return typeof value === 'number' ? value : 0
      },
    }
    this.#clients.add(client)
    if (this.#config !== undefined) client.sendText(JSON.stringify(this.#config))
    // 桌面静止时 WGC 不出帧，新订阅者可能一直等不到关键帧；把最近一帧关键帧补发，先让画面有内容。
    // 补发的这一帧不是当前编码位置的参考帧，中间隔着一段没收到的增量帧，所以不能就此放行增量：
    // 保留 needKey，等下一个真关键帧再续播，否则解码器使用错误参考帧会花屏到下一个关键帧。
    if (this.#lastKey !== undefined) {
      client.sendBinary(this.#frameMessage(true, this.#lastKey, this.#lastKeyAt))
      if (this.#lastKeyFresh) client.needKey = false
    }
    // 没有可用缓存时让编码器尽快出 IDR；WGC 静止时也能靠这一帧恢复画面
    if (this.#lastKey === undefined || !this.#lastKeyFresh) this.requestKeyframe()
    return () => this.#clients.delete(client)
  }

  /** 请求编码器在下一帧输出 IDR；NVENC 与 oneVPL 路径都支持。短时间内只发一次。 */
  requestKeyframe() {
    const socket = this.#socket
    if (socket === undefined || socket.destroyed) return false
    const now = Date.now()
    if (now - this.#keyframeRequestAt < KEYFRAME_REQUEST_GAP_MS) return false
    this.#keyframeRequestAt = now
    socket.write(Buffer.from([1]))
    return true
  }

  stats() {
    const elapsed = Date.now() - this.#windowAt
    if (elapsed >= 500) {
      this.#fps = Math.round((this.#windowFrames * 1000) / elapsed)
      this.#mbit = Number(((this.#windowBytes * 8) / elapsed / 1000).toFixed(1))
      this.#windowAt = Date.now()
      this.#windowFrames = 0
      this.#windowBytes = 0
    }
    return {
      alive: this.alive,
      pid: this.#pid,
      codec: this.#codec,
      ...(this.#backend === undefined ? {} : { backend: this.#backend }),
      ...(this.#transport === undefined ? {} : { transport: this.#transport }),
      width: this.#settings.width ?? 0,
      height: this.#settings.height ?? 0,
      targetFps: this.#settings.fps ?? this.#options.streamFps,
      clients: this.#clients.size,
      fps: this.#fps,
      mbit: this.#mbit,
      frames: this.#frames,
      keyFrames: this.#keyFrames,
      bytes: this.#bytes,
      dropped: this.#dropped,
      ...(this.#failed === undefined ? {} : { error: this.#failed.message }),
    }
  }

  async close() {
    this.#stopping = true
    for (const client of this.#clients) client.close(1001, '预览流已停止')
    this.#clients.clear()
    const socket = this.#socket
    this.#socket = undefined
    socket?.destroy()
    this.#notifyExit(new Error('预览流已停止'), 'stream_closed')
  }

  #fail(error, code = 'stream_failed') {
    if (this.#failed !== undefined || this.#stopping) return
    this.#failed = error
    this.#logger?.warn?.(`[pcwork] 预览流中断：${error.message}`)
    for (const client of this.#clients) client.close(1011, '预览流中断')
    this.#clients.clear()
    this.#socket?.destroy()
    this.#notifyExit(error, code)
  }

  /** 流结束只通知一次：先经过 #fail 的看端断开与主动 close 都不再重复触发。 */
  #notifyExit(error, code) {
    if (this.#exitCalled) return
    this.#exitCalled = true
    this.#onExit?.(error, { code })
  }

  #onData(chunk) {
    let offset = 0
    while (offset < chunk.length) {
      if (this.#bufferedBytes > 0) {
        if (this.#frameBytes === 0) {
          const headerBytes = Math.min(FRAME_HEADER_BYTES - this.#bufferedBytes, chunk.length - offset)
          this.#chunks.push(chunk.subarray(offset, offset + headerBytes))
          this.#bufferedBytes += headerBytes
          offset += headerBytes
          if (this.#bufferedBytes < FRAME_HEADER_BYTES) continue
          const header = Buffer.concat(this.#chunks, FRAME_HEADER_BYTES)
          const length = header.readUInt32BE(1)
          if (length > MAX_AU_BYTES) {
            this.#fail(new Error(`上游帧长度异常：${length}`))
            return
          }
          this.#frameBytes = FRAME_HEADER_BYTES + length
        }

        const copied = Math.min(this.#frameBytes - this.#bufferedBytes, chunk.length - offset)
        if (copied > 0) this.#chunks.push(chunk.subarray(offset, offset + copied))
        this.#bufferedBytes += copied
        offset += copied
        if (this.#bufferedBytes < this.#frameBytes) continue
        this.#publishBufferedFrame()
        continue
      }

      const remaining = chunk.length - offset
      if (remaining < FRAME_HEADER_BYTES) {
        this.#chunks = [chunk.subarray(offset)]
        this.#bufferedBytes = remaining
        return
      }
      const length = chunk.readUInt32BE(offset + 1)
      if (length > MAX_AU_BYTES) {
        this.#fail(new Error(`上游帧长度异常：${length}`))
        return
      }
      const frameBytes = FRAME_HEADER_BYTES + length
      if (remaining < frameBytes) {
        this.#chunks = [chunk.subarray(offset)]
        this.#bufferedBytes = remaining
        this.#frameBytes = frameBytes
        return
      }
      this.#publishFrame(chunk, offset, length)
      offset += frameBytes
    }
  }

  #publishBufferedFrame() {
    const buffer = Buffer.concat(this.#chunks, this.#frameBytes)
    const length = buffer.readUInt32BE(1)
    this.#chunks = []
    this.#bufferedBytes = 0
    this.#frameBytes = 0
    this.#publishFrame(buffer, 0, length)
  }

  #publishFrame(buffer, offset, length) {
    const flags = buffer[offset]
    // 采集时刻是上游用 QPC 换出来的墙钟毫秒；老版本流进程不发这个字段，读出来是 0
    const capturedAt = Number(buffer.readBigUInt64BE(offset + 5))
    const accessUnit = buffer.subarray(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + length)
    this.#publish(flags, accessUnit, capturedAt)
  }

  #publish(flags, accessUnit, capturedAt) {
    this.#onAccessUnit?.(flags, accessUnit, capturedAt)
    this.#frames += 1
    this.#bytes += accessUnit.length
    this.#windowFrames += 1
    this.#windowBytes += accessUnit.length
    const key = (flags & 0x01) === 1
    // 缓存的关键帧后面还有帧时，它已经不是当前编码位置，补发只能当静帧看。
    this.#lastKeyFresh = key
    if (key) {
      this.#keyFrames += 1
      this.#lastKey = Buffer.from(accessUnit)
      this.#lastKeyAt = capturedAt
    }

    if (this.#codec === 'av1') {
      // AV1 的访问单元已经是裸 OBU，原样转发；codec 串取自单元里的 sequence header。
      const header = findSequenceHeader(accessUnit)
      if (header !== undefined && (this.#header === undefined || !header.equals(this.#header))) {
        this.#header = header
        this.#updateConfig(av1CodecString(header))
      }
      if (this.#config === undefined) return
      this.#send(key, accessUnit, capturedAt)
      return
    }

    const nals = splitNals(accessUnit, this.#codec)
    const sps = nals.find((nal) => nal.type === (this.#codec === 'hevc' ? 33 : 7))
    const pps = nals.find((nal) => nal.type === (this.#codec === 'hevc' ? 34 : 8))
    if (sps !== undefined && pps !== undefined && (this.#sps === undefined || !this.#sps.equals(sps.data))) {
      this.#sps = sps.data
      this.#pps = pps.data
      this.#updateConfig(this.#codec === 'hevc' ? hevcCodecString(sps.data) : codecString(sps.data))
    }
    // 不带 description 时 WebCodecs 按 Annex-B 解析；这里保证每条
    // 二进制消息恰好是一帧，帧前的参数集与 SEI 保留，跨帧的零碎字节丢掉。
    if (this.#config === undefined) return
    const frame = framePayload(nals, this.#codec)
    if (frame === null || frame.length === 0) return
    this.#send(key, frame, capturedAt)
  }

  #updateConfig(codec) {
    const previous = this.#config
    this.#config = {
      type: 'config',
      codec,
      fps: this.#settings.fps ?? this.#options.streamFps,
      ...(this.#settings.width > 0 && this.#settings.height > 0
        ? { width: this.#settings.width, height: this.#settings.height }
        : {}),
    }
    // 参数集变了说明分辨率或编码档位换了，旧缓存关键帧不能再补发给新订阅者
    if (previous !== undefined
      && (previous.codec !== this.#config.codec
        || previous.width !== this.#config.width
        || previous.height !== this.#config.height)) {
      this.#lastKey = undefined
      this.#lastKeyFresh = false
      this.#lastKeyAt = 0
    }
    for (const client of this.#clients) {
      client.sendText(JSON.stringify(this.#config))
      client.needKey = true
    }
  }

  /**
   * 组一条浏览器帧：`[1B flags][8B BE 采集毫秒][访问单元]`。
   * 采集时刻让接收端算出这一帧从采集到现在过了多久。
   */
  #frameMessage(key, payload, capturedAt) {
    const message = Buffer.allocUnsafe(CLIENT_HEADER_BYTES + payload.length)
    message[0] = key ? 0x01 : 0x00
    message.writeBigUInt64BE(BigInt(Math.max(0, Math.round(capturedAt || 0))), 1)
    payload.copy(message, CLIENT_HEADER_BYTES)
    return message
  }

  #send(key, payload, capturedAt) {
    const message = this.#frameMessage(key, payload, capturedAt)

    for (const client of this.#clients) {
      if (client.needKey && !key) { client.dropped += 1; this.#dropped += 1; continue }
      if (client.bufferedBytes > MAX_CLIENT_BACKLOG) {
        client.dropped += 1
        this.#dropped += 1
        // 跳过的 delta 帧会断掉参考链，客户端后续解出来的全是残缺画面：
        // 从这里开始一路跳到下一个关键帧，等于让客户端重新对齐。
        // 同时立刻索要 IDR：等编码器按 GOP 自己出关键帧要两秒，观看端就停这么久。
        if (!client.needKey) this.requestKeyframe()
        client.needKey = true
        if (!key) continue
      }
      client.sendBinary(message)
      if (key) client.needKey = false
    }
  }
}
