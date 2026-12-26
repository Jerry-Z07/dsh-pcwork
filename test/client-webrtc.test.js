// WebRTC 主路径的客户端契约：信令、候选转发、绘制、超时回退和停止清理。
// 这里用 test-support/client-loader.js 执行客户端 chunk，假的 WebSocket、RTCPeerConnection、定时器和 rAF
// 让连接过程完全可观测，不碰真实网络和真实计时器。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

/** 连等几个微任务，等 setRemoteDescription→createAnswer→setLocalDescription 这条链走完。 */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

function createTimers() {
  let nextId = 1
  const entries = []
  return {
    setTimeout(fn, ms) {
      const entry = { id: nextId, fn, ms }
      nextId += 1
      entries.push(entry)
      return entry.id
    },
    clearTimeout(id) {
      const index = entries.findIndex((entry) => entry.id === id)
      if (index >= 0) entries.splice(index, 1)
    },
    runAll() {
      const pending = entries.splice(0)
      for (const entry of pending) entry.fn()
    },
    get entries() {
      return entries
    },
  }
}

function createFrames() {
  let nextId = 1
  const pending = new Map()
  return {
    requestAnimationFrame(fn) {
      const id = nextId
      nextId += 1
      pending.set(id, fn)
      return id
    },
    cancelAnimationFrame(id) {
      pending.delete(id)
    },
    runNext() {
      const first = pending.entries().next()
      if (first.done) return false
      pending.delete(first.value[0])
      first.value[1]()
      return true
    },
    size() {
      return pending.size
    },
  }
}

function createCanvas() {
  const draws = []
  return {
    width: 320,
    height: 180,
    style: {},
    draws,
    // 默认没有布局盒子：画布按视频分辨率开，和没有 CSS 尺寸的场景一致
    getBoundingClientRect() {
      return { width: 0, height: 0 }
    },
    getContext() {
      return {
        clearRect() {},
        drawImage(...args) {
          draws.push(args)
        },
      }
    },
  }
}

function createVideo({ withFrameCallback = false } = {}) {
  const video = {
    style: {},
    muted: false,
    playsInline: false,
    autoplay: false,
    srcObject: null,
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    removed: false,
    played: false,
    setAttribute() {},
    play() {
      this.played = true
      return Promise.resolve()
    },
    remove() {
      this.removed = true
    },
  }
  if (withFrameCallback) {
    let nextId = 1
    const callbacks = new Map()
    video.frameCallbacks = callbacks
    video.requestVideoFrameCallback = (fn) => {
      const id = nextId
      nextId += 1
      callbacks.set(id, fn)
      return id
    }
    video.cancelVideoFrameCallback = (id) => {
      callbacks.delete(id)
    }
    video.runFrameCallback = () => {
      const first = callbacks.entries().next()
      if (first.done) return false
      callbacks.delete(first.value[0])
      first.value[1](0, {})
      return true
    }
  }
  return video
}

/** 加载 client 入口，返回 __testing 与所有可观测的假对象。 */
function loadClient({ withPeerConnection = true, withVideoDecoder = false, withVideoFrameCallback = false, previewKey = 'test key', rejectConfigure = false, state = null } = {}) {
  const timers = createTimers()
  const frames = createFrames()
  const clock = { now: 1_000_000 }
  const sockets = []
  const peers = []
  const videos = []
  const decoders = []
  const appended = []
  const configureFailure = { reject: rejectConfigure }

  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closed = false
      sockets.push(this)
    }

    send(data) {
      if (this.readyState !== 1) throw new Error('socket not open')
      this.sent.push(JSON.parse(data))
    }

    close(code) {
      this.closed = true
      this.readyState = 3
      this.onclose?.({ code })
    }

    open() {
      this.readyState = 1
      this.onopen?.()
    }

    emit(message) {
      this.onmessage?.({ data: JSON.stringify(message) })
    }
  }

  class FakeVideoDecoder {
    static isConfigSupported(config) {
      return Promise.resolve({ supported: true, config })
    }

    constructor(init) {
      this.init = init
      this.state = 'unconfigured'
      this.queueSize = 0
      this.listeners = new Set()
      this.decoded = []
      this.configured = []
      this.resets = 0
      this.closed = false
      this.ondequeue = null
      decoders.push(this)
    }

    configure(config) {
      if (configureFailure.reject) throw new TypeError('unsupported config')
      this.config = config
      this.configured.push(config)
      this.state = 'configured'
    }

    decode(chunk) {
      this.decoded.push(chunk)
    }

    addEventListener(type, listener) {
      if (type === 'dequeue') this.listeners.add(listener)
    }

    removeEventListener(type, listener) {
      if (type === 'dequeue') this.listeners.delete(listener)
    }

    emitDequeue() {
      for (const listener of this.listeners) listener()
    }

    reset() {
      this.resets += 1
      this.queueSize = 0
      this.state = 'unconfigured'
    }

    close() {
      this.closed = true
      this.state = 'closed'
    }

    get decodeQueueSize() {
      return this.queueSize
    }

    set decodeQueueSize(value) {
      this.queueSize = value
    }
  }

  class FakeRTCPeerConnection {
    constructor(config) {
      this.config = config
      this.remoteDescription = null
      this.localDescription = null
      this.candidates = []
      this.receivers = []
      this.closed = false
      peers.push(this)
    }

    async setRemoteDescription(description) {
      this.remoteDescription = description
    }

    async createAnswer() {
      return { type: 'answer', sdp: 'answer-sdp' }
    }

    async setLocalDescription(description) {
      this.localDescription = description
    }

    async addIceCandidate(candidate) {
      this.candidates.push(candidate)
    }

    getReceivers() {
      return this.receivers
    }

    close() {
      this.closed = true
    }
  }

  const document = {
    querySelector: () => ({}),
    createElement(tag) {
      if (tag === 'video') {
        const video = createVideo({ withFrameCallback: withVideoFrameCallback })
        videos.push(video)
        return video
      }
      return { textContent: '', setAttribute() {} }
    },
    head: { appendChild() {} },
    body: {
      appendChild(node) {
        appended.push(node)
      },
    },
  }

  const react = {
    createElement: (...args) => ({ type: args[0], props: args[1] ?? {}, children: args.slice(2) }),
    useState: () => [null, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  const client = createClientLoader({
    globals: {
      document,
      __DSH_TRANSPORT__: { streamBaseUrl: 'http://127.0.0.1:9/' },
      pcworkBoot: { previewKey },
      ...(state === null ? {} : { fetch: async () => ({ ok: true, status: 200, json: async () => state }) }),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      requestAnimationFrame: frames.requestAnimationFrame,
      cancelAnimationFrame: frames.cancelAnimationFrame,
      // 停帧看门狗按 Date.now() 判超时，假时钟让它可推进
      Date: { now: () => clock.now },
      WebSocket: FakeWebSocket,
      ...(withPeerConnection ? { RTCPeerConnection: FakeRTCPeerConnection } : {}),
      ...(withVideoDecoder ? { VideoDecoder: FakeVideoDecoder } : {}),
      EncodedVideoChunk: class FakeEncodedVideoChunk {
        constructor(init) {
          Object.assign(this, init)
        }
      },
      window: {},
    },
    react,
    primitives: {},
  }).client

  return {
    api: client.__testing,
    timers,
    frames,
    clock,
    sockets,
    peers,
    videos,
    decoders,
    configureFailure,
    appended,
    canvas: createCanvas(),
  }
}

test('offer 返回 answer，候选双向转发', async () => {
  const env = loadClient()
  const states = []
  let fellBack = false
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws?x=1', {
    onState: (state) => states.push(state),
    onFallback: () => { fellBack = true },
  })

  assert.equal(env.sockets.length, 1)
  assert.equal(env.sockets[0].url, 'ws://127.0.0.1:9/pcwork/preview/webrtc.ws?x=1&k=test%20key')
  assert.deepEqual(states, ['connecting'])

  env.sockets[0].open()
  assert.deepEqual(env.sockets[0].sent, [{ type: 'ready' }])

  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()
  const peer = env.peers[0]
  assert.equal(peer.remoteDescription.type, 'offer')
  assert.equal(peer.remoteDescription.sdp, 'offer-sdp')
  assert.equal(peer.localDescription.sdp, 'answer-sdp')
  assert.deepEqual(env.sockets[0].sent.at(-1), { type: 'answer', sdp: 'answer-sdp' })

  env.sockets[0].emit({ type: 'candidate', candidate: 'server-cand', mid: '0' })
  await flush()
  assert.equal(peer.candidates.length, 1)
  assert.equal(peer.candidates[0].candidate, 'server-cand')
  assert.equal(peer.candidates[0].sdpMid, '0')

  peer.onicecandidate({ candidate: { candidate: 'local-cand', sdpMid: '0' } })
  assert.deepEqual(env.sockets[0].sent.at(-1), { type: 'candidate', candidate: 'local-cand', mid: '0' })

  assert.equal(fellBack, false)
  stop()
})

test('offer 后先到的候选等远端 SDP 就绪后再加入', async () => {
  const env = loadClient()
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => assert.fail('不应回退'),
  })
  const socket = env.sockets[0]
  socket.open()
  socket.emit({ type: 'offer', sdp: 'offer-sdp' })
  socket.emit({ type: 'candidate', candidate: 'early-cand', mid: '0' })
  await flush()

  const peer = env.peers[0]
  assert.equal(peer.remoteDescription.sdp, 'offer-sdp')
  assert.equal(peer.candidates.length, 1)
  assert.equal(peer.candidates[0].candidate, 'early-cand')
  assert.equal(peer.candidates[0].sdpMid, '0')
  stop()
})

test('ontrack 后把视频帧画到画布并上报 live', async () => {
  const env = loadClient()
  const states = []
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onState: (state) => states.push(state),
    onFallback: () => assert.fail('不应回退'),
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()

  const video = env.videos[0]
  assert.equal(video.muted, true)
  assert.equal(video.playsInline, true)
  assert.equal(env.appended[0], video)

  const stream = { id: 'remote-stream' }
  env.peers[0].ontrack({ streams: [stream], track: { kind: 'video' } })
  assert.equal(video.srcObject, stream)
  assert.equal(video.played, true)
  assert.equal(states.at(-1), 'live')
  assert.deepEqual(env.timers.entries.map((entry) => entry.ms), [1000], '收到轨道后取消连接超时，只留停帧看门狗')
  env.peers[0].ontrack({ streams: [stream], track: { kind: 'audio' } })
  assert.equal(env.frames.size(), 1, '重复的 ontrack 不叠加绘制循环')

  video.readyState = 2
  video.videoWidth = 640
  video.videoHeight = 480
  assert.equal(env.frames.runNext(), true)
  assert.equal(env.canvas.width, 640)
  assert.equal(env.canvas.height, 480)
  assert.equal(env.canvas.draws.length, 1)
  assert.equal(env.canvas.draws[0][0], video)
  stop()
})

test('有视频帧回调时只在出新帧时绘制', async () => {
  const env = loadClient({ withVideoFrameCallback: true })
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => assert.fail('不应回退'),
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()

  const video = env.videos[0]
  env.peers[0].ontrack({ streams: [{ id: 'remote' }], track: { kind: 'video' } })
  assert.equal(env.frames.size(), 0, '有视频帧回调就不排 rAF')
  assert.equal(video.frameCallbacks.size, 1, '等第一帧视频帧')

  video.readyState = 2
  video.videoWidth = 640
  video.videoHeight = 480
  assert.equal(video.runFrameCallback(), true)
  assert.equal(env.canvas.width, 640)
  assert.equal(env.canvas.height, 480)
  assert.equal(env.canvas.draws.length, 1)
  assert.equal(video.frameCallbacks.size, 1, '画完继续等下一帧')

  // 没有新帧就不画：165 Hz 的屏幕不会把同一帧重复拷贝
  assert.equal(env.canvas.draws.length, 1)

  stop()
  assert.equal(video.frameCallbacks.size, 0, 'stop() 取消挂起的帧回调')
})

test('画布有显示尺寸时按显示尺寸开，不按视频分辨率重采样', async () => {
  const env = loadClient({ withVideoFrameCallback: true })
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => assert.fail('不应回退'),
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()

  const video = env.videos[0]
  env.peers[0].ontrack({ streams: [{ id: 'remote' }], track: { kind: 'video' } })
  video.readyState = 2
  video.videoWidth = 2560
  video.videoHeight = 1440
  env.canvas.getBoundingClientRect = () => ({ width: 640, height: 360 })

  assert.equal(video.runFrameCallback(), true)
  assert.equal(env.canvas.width, 640, '按显示盒子开画布')
  assert.equal(env.canvas.height, 360)
  assert.equal(env.canvas.draws[0][3], 640, 'drawImage 的目标尺寸与画布一致')
  assert.equal(env.canvas.draws[0][4], 360)
  stop()
})

test('镜像画布只在源画布出新帧时重画', () => {
  const env = loadClient()
  const target = createCanvas()
  const stop = env.api.mirrorCanvas(target, env.canvas)
  assert.equal(target.draws.length, 1, '先画一次当前内容')
  assert.equal(target.width, env.canvas.width)

  // 源画布没有新帧，镜像不跟着屏幕刷新率重画
  assert.equal(target.draws.length, 1)

  env.canvas.width = 800
  env.canvas.height = 600
  env.api.bumpCanvasFrame(env.canvas)
  assert.equal(target.draws.length, 2)
  assert.equal(target.width, 800)
  assert.equal(target.height, 600)

  stop()
  env.api.bumpCanvasFrame(env.canvas)
  assert.equal(target.draws.length, 2, '取消订阅后不再重画')
})

test('8 秒内没有 ontrack 触发 onFallback 并清理连接', () => {
  const env = loadClient()
  let fellBack = 0
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => { fellBack += 1 },
  })

  assert.equal(env.timers.entries.length, 1)
  assert.equal(env.timers.entries[0].ms, 8000)
  env.timers.runAll()

  assert.equal(fellBack, 1)
  assert.equal(env.sockets[0].closed, true)
  assert.equal(env.videos[0].removed, true)
  stop()
})

test('连上后画面停住 5 秒回退，未到阈值不回退', async () => {
  const env = loadClient()
  const reasons = []
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: (reason) => { reasons.push(reason) },
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()
  env.peers[0].ontrack({ streams: [{ id: 'remote' }], track: { kind: 'video' } })

  env.clock.now += 2000
  env.timers.runAll()
  assert.deepEqual(reasons, [], '2 秒没到阈值，继续等')
  assert.equal(env.peers[0].closed, false)

  env.clock.now += 4000
  env.timers.runAll()
  assert.deepEqual(reasons, ['stall'])
  assert.equal(env.peers[0].closed, true)
  assert.equal(env.videos[0].removed, true)
  stop()
})

test('信令 error 立即回退，不会重复回调', async () => {
  const env = loadClient()
  let fellBack = 0
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => { fellBack += 1 },
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'error', message: 'boom' })
  await flush()
  assert.equal(fellBack, 1)
  assert.equal(env.sockets[0].closed, true)
  stop()
  assert.equal(fellBack, 1, 'stop() 不应再次触发回退')
})

test('没有 RTCPeerConnection 时直接回退', () => {
  const env = loadClient({ withPeerConnection: false })
  let fellBack = 0
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => { fellBack += 1 },
  })
  assert.equal(fellBack, 1)
  assert.equal(env.sockets.length, 0)
  stop()
})

test('stop() 关闭信令与 PeerConnection，并停止 rAF', async () => {
  const env = loadClient()
  const stop = env.api.connectWebRtc(env.canvas, '/pcwork/preview/webrtc.ws', {
    onFallback: () => assert.fail('不应回退'),
  })
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()
  env.peers[0].ontrack({ streams: [{ id: 'remote' }], track: { kind: 'video' } })
  assert.equal(env.frames.size(), 1)

  stop()
  assert.equal(env.sockets[0].closed, true)
  assert.equal(env.peers[0].closed, true)
  assert.equal(env.videos[0].removed, true)
  assert.equal(env.frames.size(), 0)
})

test('connectDesktopStream 在 WebRTC 不可用时回退 WebCodecs', () => {
  const env = loadClient({ withVideoDecoder: true })
  const notes = []
  const errors = []
  const paths = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: false,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: {
      onFallback: () => notes.push('fallback'),
      onError: (message) => errors.push(message),
      onPath: (path) => paths.push(path),
    },
  })
  assert.deepEqual(notes, ['fallback'])
  assert.deepEqual(paths, ['webcodecs'])
  assert.equal(env.sockets.length, 1)
  assert.equal(env.sockets[0].url, 'ws://127.0.0.1:9/pcwork/preview/stream.ws')
  assert.deepEqual(errors, [])
  stop()
})

test('宿主重启后 /state 带回的新预览凭据用于信令连接', async () => {
  const env = loadClient({ state: { previewKey: 'fresh-key' }, previewKey: 'stale-key' })
  await env.api.fetchState()
  assert.equal(env.api.boot().previewKey, 'fresh-key')
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: {},
  })
  assert.equal(env.sockets[0].url, 'ws://127.0.0.1:9/pcwork/preview/webrtc.ws?k=fresh-key')
  stop()
})

test('传输偏好选 WebCodecs 时不去试 WebRTC，也不算回退', () => {
  const env = loadClient({ withVideoDecoder: true })
  const paths = []
  let fellBack = 0
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    transport: 'webcodecs',
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: {
      onFallback: () => { fellBack += 1 },
      onPath: (path, reason) => paths.push([path, reason]),
    },
  })
  assert.deepEqual(paths, [['webcodecs', 'preference']])
  assert.equal(fellBack, 0)
  assert.equal(env.sockets.length, 1)
  assert.equal(env.sockets[0].url, 'ws://127.0.0.1:9/pcwork/preview/stream.ws')
  stop()
})

test('没有 WebRTC 通道时把原因报成 unavailable', () => {
  const env = loadClient({ withVideoDecoder: true })
  const paths = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: false,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: { onPath: (path, reason) => paths.push([path, reason]) },
  })
  assert.deepEqual(paths, [['webcodecs', 'unavailable']])
  stop()
})

test('hub 说等不到关键帧时，回退原因报 no-keyframe 而不是超时', () => {
  const env = loadClient({ withVideoDecoder: true })
  const paths = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: {
      onPath: (path, reason) => { if (path !== null) paths.push([path, reason]) },
    },
  })
  // 信令连上了，但 hub 等不到关键帧就拒绝：不发 offer，直接发 error
  env.sockets[0].open()
  env.sockets[0].emit({ type: 'error', code: 'webrtc_no_keyframe' })
  assert.equal(env.sockets[0].closed, true)

  // 还有一次重试机会，第二次同样被拒才回退
  env.timers.runAll()
  assert.equal(env.sockets.length, 2)
  env.sockets[1].open()
  env.sockets[1].emit({ type: 'error', code: 'webrtc_no_keyframe' })
  // 面板据此把提示写成「等不到关键帧」，不是笼统的连接超时
  assert.deepEqual(paths, [['webcodecs', 'no-keyframe']])
  assert.equal(env.sockets[2].url, 'ws://127.0.0.1:9/pcwork/preview/stream.ws')
  stop()
})

test('connectDesktopStream 在 WebRTC 协商失败后重试一次，再回退 WebCodecs', () => {
  const env = loadClient({ withVideoDecoder: true })
  let fellBack = 0
  const paths = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: {
      onFallback: () => { fellBack += 1 },
      // 每次尝试 WebRTC 都会先报一次 null（还在协商），这里只收最终路径
      onPath: (path, reason) => { if (path !== null) paths.push([path, reason]) },
    },
  })
  assert.equal(env.sockets.length, 1)
  assert.equal(env.sockets[0].url, 'ws://127.0.0.1:9/pcwork/preview/webrtc.ws?k=test%20key')

  // 第一次超时：旧连接清掉，排一次重试而不是立刻回退
  env.timers.runAll()
  assert.equal(env.sockets[0].closed, true)
  assert.equal(fellBack, 0)
  assert.equal(env.timers.entries.length, 1)
  assert.equal(env.timers.entries[0].ms, 1500)

  env.timers.runAll()
  assert.equal(env.sockets.length, 2)
  assert.equal(env.sockets[1].url, 'ws://127.0.0.1:9/pcwork/preview/webrtc.ws?k=test%20key')

  // 第二次也超时：这才回退 WebCodecs
  env.timers.runAll()
  assert.equal(fellBack, 1)
  // 连不上和没有通道是两件事，面板据此换文案
  assert.deepEqual(paths, [['webcodecs', 'timeout']])
  assert.equal(env.sockets.length, 3)
  assert.equal(env.sockets[2].url, 'ws://127.0.0.1:9/pcwork/preview/stream.ws')
  stop()
  assert.equal(env.sockets[2].closed, true)
})

test('stop() 取消待重试的 WebRTC 连接', () => {
  const env = loadClient({ withVideoDecoder: true })
  let fellBack = 0
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: { onFallback: () => { fellBack += 1 } },
  })
  env.timers.runAll()
  assert.equal(env.timers.entries.length, 1)

  stop()
  assert.equal(env.timers.entries.length, 0)
  env.timers.runAll()
  assert.equal(env.sockets.length, 1, 'stop() 之后不应再发起信令连接')
  assert.equal(fellBack, 0)
})

test('没有 WebCodecs 时把原因上报为错误', () => {
  const env = loadClient()
  const errors = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: false,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: { onError: (message) => errors.push(message) },
  })
  assert.deepEqual(errors, ['当前浏览器不支持 WebCodecs，无法显示预览。'])
  stop()
})

test('connectDesktopStream 优先走 WebRTC，stop 后连接关闭', () => {
  const env = loadClient()
  const states = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: { onState: (state) => states.push(state) },
  })
  assert.equal(env.sockets.length, 1)
  assert.deepEqual(states, ['connecting'])
  stop()
  assert.equal(env.sockets[0].closed, true)
})

test('connectDesktopStream 收到轨道后把路径报成 webrtc', async () => {
  const env = loadClient()
  const paths = []
  const stop = env.api.connectDesktopStream(env.canvas, {
    webRtcUrl: '/pcwork/preview/webrtc.ws',
    webRtcAvailable: true,
    streamUrl: '/pcwork/preview/stream.ws',
    handlers: { onPath: (path) => paths.push(path) },
  })
  assert.deepEqual(paths, [null], '协商开始时先撤掉回退提示')

  env.sockets[0].open()
  env.sockets[0].emit({ type: 'offer', sdp: 'offer-sdp' })
  await flush()
  env.peers[0].ontrack({ streams: [{ id: 'remote' }], track: { kind: 'video' } })
  assert.deepEqual(paths, [null, 'webrtc'])
  stop()
})

test('connectPreview 按 dequeue 背压进入 needKey，只解关键帧并请求新关键帧', async () => {
  const env = loadClient({ withVideoDecoder: true })
  const errors = []
  const stop = env.api.connectPreview(env.canvas, '/pcwork/preview/stream.ws', {
    onError: (message) => errors.push(message),
  })
  const socket = env.sockets[0]
  const send = (bytes) => socket.onmessage({
    data: Uint8Array.from(bytes).buffer,
  })

  socket.open()
  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()
  const decoder = env.decoders[0]
  assert.equal(decoder.state, 'configured')

  send([0x00, 0x41])
  assert.equal(decoder.decoded.length, 0, '初始缺参考帧，增量不解')
  send([0x01, 0x65])
  assert.equal(decoder.decoded.length, 1)
  assert.equal(decoder.decoded[0].type, 'key')

  decoder.queueSize = 9
  decoder.emitDequeue()
  send([0x00, 0x41])
  assert.equal(decoder.decoded.length, 1, '积压后只等关键帧')
  assert.ok(socket.sent.some((message) => message.type === 'keyframe'))

  send([0x01, 0x65])
  send([0x00, 0x41])
  assert.equal(decoder.decoded.length, 3)
  assert.equal(decoder.decoded[2].type, 'delta')
  assert.deepEqual(errors, [null])
  stop()
})

test('connectPreview 解码器故障后请求新配置并重建', async () => {
  const env = loadClient({ withVideoDecoder: true })
  const errors = []
  const stop = env.api.connectPreview(env.canvas, '/pcwork/preview/stream.ws', {
    onError: (message) => errors.push(message),
  })
  const socket = env.sockets[0]
  const send = (bytes) => socket.onmessage({
    data: Uint8Array.from(bytes).buffer,
  })
  socket.open()
  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()

  const failed = env.decoders[0]
  failed.state = 'closed'
  failed.init.error(new Error('decode failed'))
  assert.equal(failed.closed, true)
  assert.deepEqual(socket.sent.at(-1), { type: 'config' })
  assert.equal(errors.at(-1), '画面解码失败，重新打开预览。')

  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()
  const rebuilt = env.decoders[1]
  assert.notEqual(rebuilt, failed)
  assert.equal(rebuilt.state, 'configured')
  assert.equal(errors.at(-1), null)

  send([0x00, 0x41])
  assert.equal(rebuilt.decoded.length, 0, '重建后先等关键帧')
  send([0x01, 0x65])
  assert.equal(rebuilt.decoded.length, 1)
  assert.equal(rebuilt.decoded[0].type, 'key')
  stop()
})

test('connectPreview 配置解码器失败后清掉半初始化状态', async () => {
  const env = loadClient({ withVideoDecoder: true, rejectConfigure: true })
  const errors = []
  const stop = env.api.connectPreview(env.canvas, '/pcwork/preview/stream.ws', {
    onError: (message) => errors.push(message),
  })
  const socket = env.sockets[0]
  socket.open()
  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()

  const failed = env.decoders[0]
  assert.equal(failed.closed, true, '配置失败后关闭未启用的解码器')
  assert.match(errors.at(-1), /H\.264/)
  assert.equal(env.timers.entries.length, 0, '失败配置不应留下背压或重配定时器')

  env.configureFailure.reject = false
  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()
  assert.equal(env.decoders[1].state, 'configured', '后续配置能重新建立解码器')
  stop()
})

test('connectPreview 的 needKey 超时会 reset 解码器并重新请求关键帧', async () => {
  const env = loadClient({ withVideoDecoder: true })
  const stop = env.api.connectPreview(env.canvas, '/pcwork/preview/stream.ws', { onError: () => {} })
  const socket = env.sockets[0]
  socket.open()
  socket.emit({ type: 'config', codec: 'avc1.640028', fps: 30 })
  await flush()
  const decoder = env.decoders[0]

  env.timers.runAll()
  assert.equal(decoder.resets, 1)
  assert.ok(socket.sent.some((message) => message.type === 'keyframe'))
  stop()
})
