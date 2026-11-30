// WebRTC 的纯函数部分：Annex-B 切分、RTP 长度前缀和 SPS profile。
// 真实 PeerConnection 需要浏览器与 node-datachannel，留到实例里验证。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { WebRtcHub, lengthPrefixedNals, spsProfile, splitAnnexB } from '../lib/webrtc.js'

const ndc = createRequire(import.meta.url)('node-datachannel')
after(() => { ndc.cleanup?.() })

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

test('WebRtcHub 只对 H.264 报告 available，非 H.264 直接拒绝', () => {
  const h264 = new WebRtcHub({ codec: 'h264' })
  assert.equal(h264.available, true)
  h264.close()

  const hevc = new WebRtcHub({ codec: 'hevc' })
  assert.equal(hevc.available, false)
  const sent = []
  let closed = null
  hevc.attach({
    sendText: (text) => sent.push(JSON.parse(text)),
    close: (code, reason) => { closed = { code, reason } },
  })
  assert.equal(sent[0].code, 'webrtc_unavailable')
  assert.equal(closed.code, 1003)
  hevc.close()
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
