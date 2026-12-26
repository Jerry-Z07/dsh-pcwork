// 预览流的纯函数部分：Annex-B 切分与 codec 字符串。这两处错了浏览器就只会黑屏，
// 所以按规范的字节布局逐项断言，不依赖真实编码器。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { av1CodecString, backendOfEncoder, codecOfEncoder, codecString, findSequenceHeader, framePayload, hevcCodecString, splitNals, PreviewStream } from '../lib/stream.js'
import { WsConnection } from '../lib/ws.js'
import { encodersForCodec } from '../lib/options.js'
import { filterEncodersByProbe, parseProbeOutput, probeStream } from '../lib/stream-probe.js'

function nalsBuffer(...nals) {
  return Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 1]), Buffer.from(nal)]))
}

test('splitNals 按 3 字节起始码切分并给出 NAL 类型', () => {
  const buffer = nalsBuffer([0x67, 0x42, 0x00, 0x1e], [0x68, 0xce], [0x65, 0x88])
  const nals = splitNals(buffer)
  assert.deepEqual(nals.map((nal) => nal.type), [7, 8, 5])
  assert.deepEqual([...nals[0].data], [0x67, 0x42, 0x00, 0x1e])
})

test('splitNals 接受 4 字节起始码，且不把起始码前的零并进上一个 NAL', () => {
  const buffer = Buffer.concat([
    Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e]),
    Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]),
  ])
  const nals = splitNals(buffer)
  assert.deepEqual(nals.map((nal) => nal.type), [7, 5])
  // 4 字节起始码的最后一个零被当成上一段末尾的填充裁掉了
  assert.deepEqual([...nals[0].data], [0x67, 0x42, 0x00, 0x1e])
})

test('splitNals 对没有起始码的缓冲把整段当 NAL，空缓冲返回空数组', () => {
  assert.deepEqual(splitNals(Buffer.alloc(0)), [])
  const nals = splitNals(Buffer.from([0x65, 0x88]))
  assert.equal(nals.length, 1)
  assert.equal(nals[0].type, 5)
  assert.deepEqual([...nals[0].data], [0x65, 0x88])
})

test('codecString 用 profile / 约束 / level 三字节拼出 avc1 字符串', () => {
  const sps = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac])
  assert.equal(codecString(sps), 'avc1.640028')
})
test('framePayload 只保留一帧：前置参数集/SEI 保留，帧后 AUD 与下一帧 SEI 丢掉', () => {
  const nals = splitNals(nalsBuffer([0x09, 0xf0], [0x67, 0x64, 0x00, 0x28], [0x68, 0xee], [0x06, 0x01], [0x65, 0x88, 0x99], [0x09, 0xf0], [0x06, 0x02]))
  const frame = framePayload(nals)
  assert.deepEqual([...frame.subarray(0, 4)], [0, 0, 0, 1])
  const types = []
  let offset = 0
  while (offset < frame.length) {
    assert.deepEqual([...frame.subarray(offset, offset + 4)], [0, 0, 0, 1])
    types.push(frame[offset + 4] & 0x1f)
    offset += 4
    while (offset < frame.length && !(frame[offset] === 0 && frame[offset + 1] === 0 && frame[offset + 2] === 0 && frame[offset + 3] === 1)) offset += 1
  }
  assert.deepEqual(types, [7, 8, 6, 5])
})

test('framePayload 对只有 AUD/SEI 的单元返回 null', () => {
  const nals = splitNals(nalsBuffer([0x09, 0xf0], [0x06, 0x01]))
  assert.equal(framePayload(nals), null)
})

test('splitNals 按 codec 解析 NAL 头：HEVC 的类型在 (b0>>1)&0x3f', () => {
  const buffer = nalsBuffer([0x40, 0x01, 0xaa], [0x42, 0x01, 0xbb], [0x26, 0x01, 0xcc])
  assert.deepEqual(splitNals(buffer, 'hevc').map((nal) => nal.type), [32, 33, 19])
})

test('framePayload 对 HEVC 保留 VPS/SPS/PPS/SEI，丢掉帧后的零碎', () => {
  const nals = splitNals(nalsBuffer(
    [0x40, 0x01, 0x01], [0x42, 0x01, 0x02], [0x44, 0x01, 0x03], [0x4e, 0x01, 0x04], [0x26, 0x01, 0x05], [0x4e, 0x01, 0x06],
  ), 'hevc')
  const frame = framePayload(nals, 'hevc')
  const types = []
  let offset = 0
  while (offset < frame.length) {
    types.push((frame[offset + 4] >> 1) & 0x3f)
    offset += 4
    while (offset < frame.length && !(frame[offset] === 0 && frame[offset + 1] === 0 && frame[offset + 2] === 0 && frame[offset + 3] === 1)) offset += 1
  }
  assert.deepEqual(types, [32, 33, 34, 39, 19])
})

test('hevcCodecString 按 ISO 14496-15 E.3 拼串：兼容位反转、level 写十进制', () => {
  // 0x42 0x01 是 NAL 头，0x01 是 vps id / sub-layers / nesting，其后才是 profile_tier_level
  const sps = Buffer.from([0x42, 0x01, 0x01, 0x21, 0x60, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5d])
  assert.equal(hevcCodecString(sps), 'hev1.1.6.H93.90')
})

test('hevcCodecString 跳过防竞争字节后再读 profile_tier_level', () => {
  // NVENC 出的真实 SPS：0x00 0x00 0x03 是防竞争字节，不跳过会把兼容位读错
  const sps = Buffer.from('420101216000000300900000030000030078a00240', 'hex')
  assert.equal(hevcCodecString(sps), 'hev1.1.6.H120.90')
})

test('av1CodecString 从 reduced_still_picture_header 的 sequence header 取 profile/level', () => {
  // OBU 头：type=1（sequence header）、has_size=1；长度 2；载荷 profile=0、reduced=1、level=8
  const obu = Buffer.from([0x0a, 0x02, 0x0a, 0x00])
  assert.equal(av1CodecString(obu), 'av01.0.08M.08')
})

test('findSequenceHeader 在访问单元里找 OBU_SEQUENCE_HEADER，找不到时返回 undefined', () => {
  const sequence = Buffer.from([0x0a, 0x02, 0x0a, 0x00])
  const frame = Buffer.from([0x32, 0x02, 0xaa, 0xbb])
  assert.deepEqual(findSequenceHeader(Buffer.concat([sequence, frame])), sequence)
  assert.equal(findSequenceHeader(frame), undefined)
})

test('codecOfEncoder 把 ffmpeg 编码器名归到三个编码族', () => {
  assert.equal(codecOfEncoder('av1_nvenc'), 'av1')
  assert.equal(codecOfEncoder('hevc_qsv'), 'hevc')
  assert.equal(codecOfEncoder('libx265'), 'hevc')
  assert.equal(codecOfEncoder('h264_nvenc'), 'h264')
  assert.equal(codecOfEncoder('libx264'), 'h264')
})

test('backendOfEncoder 把编码器名归到状态接口的四个后端', () => {
  assert.equal(backendOfEncoder('h264_nvenc'), 'nvenc')
  assert.equal(backendOfEncoder('av1_qsv'), 'onevpl')
  assert.equal(backendOfEncoder('hevc_amf'), 'amf')
  assert.equal(backendOfEncoder('libsvtav1'), 'ffmpeg')
})

test('三家硬件后端都不解析 ffmpeg，只有软件编码走 ffmpeg', () => {
  const hardware = [
    'h264_nvenc', 'hevc_nvenc', 'av1_nvenc',
    'h264_qsv', 'hevc_qsv', 'av1_qsv',
    'h264_amf', 'hevc_amf', 'av1_amf',
  ]
  for (const encoder of hardware) assert.notEqual(backendOfEncoder(encoder), 'ffmpeg', encoder)
  for (const encoder of ['libx264', 'libx265', 'libsvtav1']) {
    assert.equal(backendOfEncoder(encoder), 'ffmpeg', encoder)
  }
})

test('encodersForCodec 固定编码族时只试该族，auto 才走升级阶梯', () => {
  assert.deepEqual(encodersForCodec('h264'), ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'])
  assert.deepEqual(encodersForCodec('hevc'), ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'])
  assert.equal(encodersForCodec('auto')[0], 'av1_nvenc')
  assert.equal(encodersForCodec('auto').at(-1), 'libx264')
  // 未知编码名按 auto 处理，不返回空数组而阻塞流启动
  assert.deepEqual(encodersForCodec('vp9'), encodersForCodec('auto'))
})

test('parseProbeOutput 跳过日志行，只认带 probe 标记的 JSON', () => {
  const stdout = 'log line\n{"probe":1,"backends":[]}\n'
  assert.deepEqual(parseProbeOutput(stdout), { probe: 1, backends: [] })
  assert.equal(parseProbeOutput('not json'), undefined)
})

test('filterEncodersByProbe 只去掉 NVENC 明确不支持的 codec', () => {
  const probe = {
    backends: [
      { id: 'nvenc', available: true, codecs: [{ id: 'h264', maxWidth: 4096, maxHeight: 4096 }] },
      { id: 'onevpl', available: true, codecs: [] },
    ],
  }
  assert.deepEqual(filterEncodersByProbe(encodersForCodec('auto'), probe), [
    'av1_qsv', 'hevc_qsv', 'av1_amf', 'hevc_amf', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264',
  ])
})

test('filterEncodersByProbe 按 oneVPL 与 AMF 探测到的 codec 过滤', () => {
  const probe = {
    adapters: [
      { vendorId: 0x8086, software: false },
      { vendorId: 0x1002, software: false },
    ],
    backends: [
      { id: 'nvenc', available: false, codecs: [] },
      { id: 'onevpl', available: true, codecs: ['h264', 'hevc'] },
      { id: 'amf', available: true, codecs: ['h264'] },
    ],
  }
  assert.deepEqual(filterEncodersByProbe(encodersForCodec('auto'), probe), [
    'hevc_qsv', 'h264_qsv', 'h264_amf', 'libx264',
  ])
})

test('filterEncodersByProbe 在 NVENC 不可用时去掉全部 NVENC 候选', () => {
  const probe = { backends: [{ id: 'nvenc', available: false, codecs: [] }] }
  assert.deepEqual(filterEncodersByProbe(encodersForCodec('h264'), probe), ['h264_qsv', 'h264_amf', 'libx264'])
})

test('filterEncodersByProbe 没有对应厂商适配器时去掉 QSV / AMF 候选', () => {
  const probe = {
    adapters: [{ vendorId: 4318, software: false }],
    backends: [{ id: 'nvenc', available: true, codecs: [{ id: 'h264', maxWidth: 4096, maxHeight: 4096 }] }],
  }
  assert.deepEqual(filterEncodersByProbe(encodersForCodec('auto'), probe), [
    'h264_nvenc', 'libx264',
  ])
})

test('filterEncodersByProbe 没有探测结果或没有 nvenc 后端时保持原顺序', () => {
  const encoders = encodersForCodec('h264')
  assert.deepEqual(filterEncodersByProbe(encoders, undefined), encoders)
  assert.deepEqual(filterEncodersByProbe(encoders, { backends: [{ id: 'onevpl', codecs: [] }] }), encoders)
})

test('filterEncodersByProbe 按出流尺寸过滤超过编码器上限的 NVENC', () => {
  const probe = {
    backends: [{ id: 'nvenc', available: true, codecs: [{ id: 'h264', maxWidth: 4096, maxHeight: 4096 }] }],
  }
  assert.deepEqual(filterEncodersByProbe(['h264_nvenc', 'libx264'], probe, { width: 5120, height: 2880 }), ['libx264'])
  assert.deepEqual(filterEncodersByProbe(['h264_nvenc', 'libx264'], probe, { width: 2560, height: 1440 }), ['h264_nvenc', 'libx264'])
})

test('probeStream 找不到可执行文件时返回 undefined，交给原顺序兜底', async () => {
  assert.equal(await probeStream('pcwork-stream-not-installed.exe', 200), undefined)
})

// 下面两条用假的 TCP 帧服务驱动扇出：不需要编码器，只按上游协议写字节。
// 访问单元是 Annex-B 的 SPS+PPS+IDR（关键帧）与单个 slice（增量帧）。

const AU_KEY = Buffer.concat([
  Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0xac]),
  Buffer.from([0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80]),
  Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]),
])
const AU_DELTA = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x20])

const CAPTURED_AT = 1765000000000

function framed(flags, payload, capturedAt = CAPTURED_AT) {
  const header = Buffer.alloc(13)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  header.writeBigUInt64BE(BigInt(capturedAt), 5)
  return Buffer.concat([header, payload])
}

const tick = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

async function openFakeStream(extra = {}) {
  let peer
  let peerReady
  const commands = []
  const ready = new Promise((resolve) => { peerReady = resolve })
  const server = createServer((socket) => {
    peer = socket
    socket.on('data', (chunk) => { commands.push(...chunk) })
    // 先送一帧关键帧，让 open() 立刻获取到首帧与 codec 串；此时还没有订阅者
    socket.write(framed(0x01, AU_KEY))
    peerReady()
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const stream = new PreviewStream({ port: server.address().port, options: {}, logger: undefined, ...extra })
  const opened = stream.open(2000).then(() => ready)
  await opened
  return {
    stream,
    commands,
    write: (flags, payload, capturedAt) => peer.write(framed(flags, payload, capturedAt)),
    writeRaw: (bytes) => peer.write(bytes),
    async close() {
      await stream.close()
      peer?.destroy()
      await new Promise((resolve) => { server.close(resolve) })
    },
  }
}

test('TCP 分片的帧头与载荷可跨块重组，粘连帧保持顺序', async () => {
  const seen = []
  const fake = await openFakeStream({ onAccessUnit: (flags, accessUnit, capturedAt) => {
    seen.push({ flags, bytes: Buffer.from(accessUnit), capturedAt })
  } })
  try {
    const first = framed(0x00, AU_DELTA, CAPTURED_AT + 33)
    const second = framed(0x01, AU_KEY, CAPTURED_AT + 66)
    const joined = Buffer.concat([first, second])
    for (const [start, end] of [[0, 1], [1, 6], [6, 12], [12, 14], [14, 19], [19, first.length - 1], [first.length - 1, joined.length]]) {
      fake.writeRaw(joined.subarray(start, end))
      await tick(5)
    }
    assert.deepEqual(seen.map(({ flags, bytes, capturedAt }) => ({ flags, bytes: [...bytes], capturedAt })), [
      { flags: 0x01, bytes: [...AU_KEY], capturedAt: CAPTURED_AT },
      { flags: 0x00, bytes: [...AU_DELTA], capturedAt: CAPTURED_AT + 33 },
      { flags: 0x01, bytes: [...AU_KEY], capturedAt: CAPTURED_AT + 66 },
    ])
  } finally {
    await fake.close()
  }
})

test('发给浏览器的帧带采集时刻，载荷从第 9 字节开始', async () => {
  const seen = []
  const fake = await openFakeStream({ onAccessUnit: (flags, accessUnit, capturedAt) => seen.push([flags, capturedAt]) })
  const messages = []
  const off = fake.stream.subscribe({
    sendText: () => {},
    sendBinary: (buffer) => messages.push(buffer),
  })
  try {
    await tick(40)
    assert.equal(messages.length, 1)
    const [replayed] = messages
    // 补发的关键帧沿用缓存那一帧的采集时刻
    assert.equal(Number(replayed.readBigUInt64BE(1)), CAPTURED_AT)
    assert.equal(replayed.subarray(9).toString('binary'), AU_KEY.toString('binary'))

    fake.write(0x00, AU_DELTA, CAPTURED_AT + 33)
    await tick(40)
    const live = messages[1]
    assert.equal(Number(live.readBigUInt64BE(1)), CAPTURED_AT + 33)
    assert.equal(live.subarray(9).toString('binary'), AU_DELTA.toString('binary'))
    // WebRTC 发送端获取到的也是同一份采集时刻
    assert.deepEqual(seen.at(-1), [0x00, CAPTURED_AT + 33])
    off()
  } finally {
    await fake.close()
  }
})

test('观看端积压时立刻索要 IDR，不等编码器按 GOP 自己出', async () => {
  const fake = await openFakeStream()
  const listener = { bufferedBytes: 0, sendBinary: () => {} }
  const off = fake.stream.subscribe(listener)
  try {
    await tick(40)
    // 订阅时的补发不触发请求
    assert.deepEqual(fake.commands, [])

    // 这一帧开始积压：只保关键帧，同时立刻向编码器要一个 IDR
    listener.bufferedBytes = 2 << 20
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(fake.commands, [1], '积压的第一帧就发出关键帧请求')

    // 关键帧到达后仍然积压，不再重复索要，避免关键帧风暴
    fake.write(0x01, AU_KEY)
    await tick(40)
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(fake.commands, [1])
    off()
  } finally {
    await fake.close()
  }
})

test('PreviewStream 的订阅者先收 config 与最近关键帧，之后按增量收帧', async () => {
  const fake = await openFakeStream()
  const texts = []
  const kinds = []
  const off = fake.stream.subscribe({
    sendText: (text) => texts.push(JSON.parse(text)),
    sendBinary: (buffer) => kinds.push(buffer[0]),
  })
  try {
    await tick(40)
    assert.equal(texts[0].type, 'config')
    assert.equal(texts[0].codec, 'avc1.640028')
    // 订阅时补发 open() 收到的那帧关键帧，画面立刻有内容
    assert.deepEqual(kinds, [0x01])
    // 补发之后到来的 delta 有参考帧，直接转发
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(kinds, [0x01, 0x00])
    fake.write(0x01, AU_KEY)
    await tick(40)
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(kinds, [0x01, 0x00, 0x01, 0x00])
    off()
  } finally {
    await fake.close()
  }
})

test('参数集变化后不把旧分辨率关键帧补发给新订阅者', async () => {
  const fake = await openFakeStream()
  const first = []
  fake.stream.subscribe({ sendBinary: (buffer) => first.push(buffer[0]) })
  try {
    await tick(40)
    assert.deepEqual(first, [0x01])
    // 改 SPS 的 level 字节，模拟编码器切分辨率或档位后发来的新参数集
    const alt = Buffer.from(AU_KEY)
    alt[7] = 0x29
    fake.write(0x01, alt)
    await tick(40)
    const later = []
    fake.stream.subscribe({ sendBinary: (buffer) => later.push(buffer[0]) })
    await tick(40)
    // 旧关键帧属于上一套参数集，不能再补发
    assert.deepEqual(later, [])
    fake.write(0x01, AU_KEY)
    await tick(40)
    assert.deepEqual(later, [0x01])
  } finally {
    await fake.close()
  }
})

test('缓存的关键帧已经落后时，订阅者补到静帧但不放行增量，等下一个关键帧', async () => {
  const fake = await openFakeStream()
  const kinds = []
  try {
    // 订阅前又走过一帧增量：缓存的关键帧不再是当前编码位置
    fake.write(0x00, AU_DELTA)
    await tick(40)
    fake.stream.subscribe({ sendBinary: (buffer) => kinds.push(buffer[0]) })
    await tick(40)
    // 补发那帧关键帧，先给个静帧
    assert.deepEqual(kinds, [0x01])
    // 紧接着的增量缺参考帧，丢掉；放行会花屏到下一个关键帧
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(kinds, [0x01])
    // 下一个关键帧到达后恢复正常
    fake.write(0x01, AU_KEY)
    await tick(40)
    fake.write(0x00, AU_DELTA)
    await tick(40)
    assert.deepEqual(kinds, [0x01, 0x01, 0x00])
  } finally {
    await fake.close()
  }
})

test('订阅时没有最新关键帧缓存就向编码器请求关键帧', async () => {
  const fake = await openFakeStream()
  try {
    await tick(40)
    // open() 收到的那帧关键帧仍然新鲜，首个订阅者只需补发，不必再要一帧
    const off = fake.stream.subscribe({ sendBinary: () => {} })
    await tick(20)
    assert.deepEqual(fake.commands, [])
    // 走过增量后缓存不再新鲜，新订阅者要一块真关键帧才能续播
    fake.write(0x00, AU_DELTA)
    await tick(40)
    fake.stream.subscribe({ sendBinary: () => {} })
    await tick(20)
    assert.deepEqual(fake.commands, [1])
    off()
  } finally {
    await fake.close()
  }
})

test('预览连接收到 keyframe 与 config 控制消息后转给服务端和当前连接', async () => {
  const fake = await openFakeStream()
  const original = WsConnection.accept
  let connection
  WsConnection.accept = (request, socket, head, options) => {
    assert.equal(options.allowClientData, true)
    connection = {
      text: [],
      binary: [],
      bufferedBytes: 0,
      onclose: null,
      onmessage: options.onmessage,
      sendText(text) { this.text.push(JSON.parse(text)) },
      sendBinary(buffer) { this.binary.push(buffer) },
      close() {},
    }
    return connection
  }
  try {
    fake.stream.attach({ headers: {} }, {}, Buffer.alloc(0))
    await tick(40)
    const before = fake.commands.length
    connection.onmessage(Buffer.from(JSON.stringify({ type: 'config' })), false)
    assert.equal(connection.text.at(-1).type, 'config')
    connection.onmessage(Buffer.from(JSON.stringify({ type: 'keyframe' })), false)
    await tick(20)
    assert.equal(fake.commands.length, before + 1)
    assert.deepEqual(fake.commands.slice(-1), [1])
    assert.equal(connection.binary[0][0], 0x01)
  } finally {
    WsConnection.accept = original
    await fake.close()
  }
})

test('PreviewStream 统计带实际后端与传输方式', async () => {
  const fake = await openFakeStream({ backend: 'onevpl', transport: 'webrtc' })
  try {
    const stats = fake.stream.stats()
    assert.equal(stats.backend, 'onevpl')
    assert.equal(stats.transport, 'webrtc')
  } finally {
    await fake.close()
  }
})

test('慢订阅者积压超限后只保关键帧，快订阅者不受影响', async () => {
  const fake = await openFakeStream()
  const fast = []
  const slow = []
  fake.stream.subscribe({ sendBinary: (buffer) => fast.push(buffer[0]) })
  fake.stream.subscribe({ sendBinary: (buffer) => slow.push(buffer[0]), bufferedBytes: 2 * 1024 * 1024 })
  try {
    fake.write(0x01, AU_KEY)
    await tick(40)
    fake.write(0x00, AU_DELTA)
    await tick(40)
    fake.write(0x01, AU_KEY)
    await tick(40)
    // 两位订阅者加入时都先获取到补发的关键帧
    assert.deepEqual(fast, [0x01, 0x01, 0x00, 0x01])
    // 积压的那位跳过 delta 后 needKey 置真，再对齐到下一个关键帧
    assert.deepEqual(slow, [0x01, 0x01, 0x01])
    assert.ok(fake.stream.stats().dropped >= 1)
  } finally {
    await fake.close()
  }
})
