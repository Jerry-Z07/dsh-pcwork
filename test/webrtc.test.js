// WebRTC 的纯函数部分：Annex-B 切分、RTP 长度前缀和 SPS profile。
// 真实 PeerConnection 需要浏览器与 node-datachannel，留到实例里验证。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { cleanupWebRtc, WebRtcHub, createPacketizer, lengthPrefixedNals, spsProfile, splitAnnexB } from '../lib/webrtc.js'

const ndc = createRequire(import.meta.url)('node-datachannel')
after(() => { cleanupWebRtc() })

function annexB(...nals) {
  return Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), Buffer.from(nal)]))
}

test('splitAnnexB 切出裸 NAL，并去掉起始码前的零', () => {
  const buffer = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x65, 0x88])
  assert.deepEqual(splitAnnexB(buffer).map((nal) => [...nal]), [[0x67, 0x64, 0x00, 0x28], [0x65, 0x88]])
})

test('lengthPrefixedNals 给每个 NAL 加 4 字节大端长度', () => {
  const nals = [Buffer.from([1, 2]), Buffer.from([3])]
  assert.deepEqual([...lengthPrefixedNals(nals)], [0, 0, 0, 2, 1, 2, 0, 0, 0, 1, 3])
})

test('spsProfile 取 SPS 的 profile / 约束 / level', () => {
  const sps = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac])
  assert.equal(spsProfile([sps]), '640028')
  assert.equal(spsProfile([Buffer.from([0x65])]), undefined)
})

test('WebRtcHub 认 H.264、HEVC、AV1，其它编码器直接拒绝', () => {
  for (const codec of ['h264', 'hevc', 'av1']) {
    const hub = new WebRtcHub({ codec })
    assert.equal(hub.available, true, codec)
    assert.equal(hub.state().codec, codec)
    hub.close()
  }

  const vp9 = new WebRtcHub({ codec: 'vp9' })
  assert.equal(vp9.available, false)
  const sent = []
  let closed = null
  vp9.attach({
    sendText: (text) => sent.push(JSON.parse(text)),
    close: (code, reason) => { closed = { code, reason } },
  })
  assert.equal(sent[0].code, 'webrtc_unavailable')
  assert.equal(closed.code, 1003)
  vp9.close()
})

test('WebRtcHub 在关键帧里记录 SPS profile，状态只报概况', () => {
  const hub = new WebRtcHub({ codec: 'h264' })
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  assert.deepEqual(hub.state(), { available: true, codec: 'h264', viewers: 0, maxViewers: 3 })
  hub.close()
})

test('观看端就绪后向编码器请求关键帧', async () => {
  let requests = 0
  const hub = new WebRtcHub({ codec: 'h264', onKeyframeRequest: () => { requests += 1 } })
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  const client = {
    sendText() {},
    close() {},
  }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(requests, 1)
  hub.close()
})

test('还没关键帧时先向编码器要一个，等到后照常出画面', async () => {
  let requests = 0
  const hub = new WebRtcHub({ codec: 'h264', onKeyframeRequest: () => { requests += 1 } })
  const client = { sendText() {}, close() {} }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setImmediate(resolve))
  // 桌面空闲时编码器不出 IDR，只等着会等到超时
  assert.equal(requests, 1)
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(hub.viewers, 1)
  // 建好观看端后再要一个，补上缓存关键帧之后那段缺参考帧的增量帧
  assert.equal(requests, 2)
  hub.close()
})

test('等待关键帧期间页面断开，不会留下收不到 onclose 的观看端', async () => {
  const hub = new WebRtcHub({ codec: 'h264' })
  const client = {
    sent: [],
    closed: null,
    sendText(text) { client.sent.push(JSON.parse(text)) },
    close(code, reason) { client.closed = { code, reason } },
  }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.onclose()
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(hub.viewers, 0)
  assert.equal(client.closed, null)
  hub.close()
})

test('HEVC 关键帧到位后建观看端，不需要 H.264 的 SPS profile', async () => {
  const hub = new WebRtcHub({ codec: 'hevc' })
  // HEVC 的 VPS/SPS/PPS 与 IDR 片，NAL 头两字节里的类型位与 H.264 不同
  hub.push(1, annexB([0x40, 0x01, 0x0c], [0x42, 0x01, 0x01], [0x44, 0x01, 0xc0], [0x26, 0x01, 0xaf]))
  const client = { sent: [], sendText(text) { client.sent.push(JSON.parse(text)) }, close() {} }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(hub.viewers, 1)
  assert.equal(hub.state().codec, 'hevc')
  hub.close()
})

test('AV1 关键帧是裸 OBU，直接整包交给 packetizer', async () => {
  const hub = new WebRtcHub({ codec: 'av1' })
  hub.push(1, Buffer.from([0x12, 0x00, 0x0a, 0x0b, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00]))
  const client = { sent: [], sendText(text) { client.sent.push(JSON.parse(text)) }, close() {} }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(hub.viewers, 1)
  hub.close()
})

test('createPacketizer 按编码器选打包方式，未知编码器返回 undefined', () => {
  const rtp = new ndc.RtpPacketizationConfig(1, 'pcwork', 96, 90000)
  assert.ok(createPacketizer(ndc, 'h264', rtp) instanceof ndc.H264RtpPacketizer)
  assert.ok(createPacketizer(ndc, 'hevc', rtp) instanceof ndc.H265RtpPacketizer)
  assert.ok(createPacketizer(ndc, 'av1', rtp) instanceof ndc.AV1RtpPacketizer)
  assert.equal(createPacketizer(ndc, 'vp9', rtp), undefined)
})
