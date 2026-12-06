// 观看端轨道打开后必须再要一个 IDR，否则缓存关键帧之后只剩关键帧才发，画面会停在首帧。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Module = require('node:module')
const originalLoad = Module._load

const peers = []
class FakeVideo {
  addH264Codec() {}
  addH265Codec() {}
  addAV1Codec() {}
  addSSRC() {}
}
class FakeTrack {
  constructor() { this.sent = []; this.openCallback = null }
  setMediaHandler() {}
  onOpen(callback) { this.openCallback = callback }
  onClosed() {}
  onError() {}
  sendMessageBinary(payload) { this.sent.push(payload) }
  open() { this.openCallback?.() }
}
class FakePeerConnection {
  constructor() { this.track = new FakeTrack(); peers.push(this) }
  onStateChange() {}
  onIceStateChange() {}
  addTrack() { return this.track }
  onLocalDescription(callback) { this.localDescription = callback }
  onLocalCandidate(callback) { this.localCandidate = callback }
  setLocalDescription() { this.localDescription?.('v=0', 'offer') }
  setRemoteDescription() {}
  addRemoteCandidate() {}
  close() {}
}
const fakeDatachannel = {
  initLogger() {},
  cleanup() {},
  Video: FakeVideo,
  PeerConnection: FakePeerConnection,
  RtpPacketizationConfig: class { constructor(ssrc, name, payloadType, clockRate) { Object.assign(this, { ssrc, name, payloadType, clockRate }) } },
  H264RtpPacketizer: class { constructor(kind, rtp, mtu) { Object.assign(this, { kind, rtp, mtu }) } addToChain() {} },
  H265RtpPacketizer: class { constructor(kind, rtp, mtu) { Object.assign(this, { kind, rtp, mtu }) } addToChain() {} },
  AV1RtpPacketizer: class { constructor(kind, rtp, mtu) { Object.assign(this, { kind, rtp, mtu }) } addToChain() {} },
  RtcpSrReporter: class { constructor(rtp) { this.rtp = rtp } },
  RtcpNackResponder: class {},
}
Module._load = function (request, parent, isMain) {
  if (request === 'node-datachannel') return fakeDatachannel
  return originalLoad.call(this, request, parent, isMain)
}

const { WebRtcHub } = await import('../lib/webrtc.js')
after(() => { Module._load = originalLoad })

function annexB(...nals) {
  return Buffer.concat(nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), Buffer.from(nal)]))
}

test('观看端轨道打开后补一个关键帧请求，非关键帧继续丢弃', async () => {
  let requests = 0
  const hub = new WebRtcHub({ codec: 'h264', onKeyframeRequest: () => { requests += 1 } })
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  const client = { sendText() {}, close() {} }
  hub.attach(client)
  client.onmessage(JSON.stringify({ type: 'ready' }), false)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(hub.viewers, 1)
  assert.equal(requests, 1)

  const track = peers.at(-1).track
  track.open()
  assert.equal(requests, 2, '轨道打开后要再要一个 IDR，否则后续增量帧没有参考帧')
  const sent = track.sent.length
  hub.push(0, annexB([0x41, 0x9a]))
  assert.equal(track.sent.length, sent, '等新 IDR 期间的非关键帧不能发')
  hub.push(1, annexB([0x67, 0x64, 0x00, 0x28, 0xac], [0x65, 0x88]))
  assert.equal(track.sent.length, sent + 1)
  hub.close()
})
