// 解码背压控制器的行为契约：dequeue 事件驱动 needKey、只放行关键帧、超时重置解码器。
// 用假解码器与假计时器复现浏览器里的两种接入形状，不碰真实 WebRTC。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDecodeBackpressure, decodeBackpressureSource } from '../lib/decode-backpressure.js'

class FakeDecoder {
  constructor({ events = true } = {}) {
    this.events = events
    this.listeners = new Set()
    this.queueSize = 0
    this.decoded = []
    this.configs = []
    this.resetCount = 0
    this.configureCount = 0
    this.state = 'configured'
    if (events) this.ondequeue = null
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

  configure(...args) {
    this.configureCount += 1
    this.configs.push(args)
    this.state = 'configured'
  }

  decode(chunk) {
    this.decoded.push(chunk)
  }

  reset() {
    this.resetCount += 1
    this.queueSize = 0
    this.state = 'unconfigured'
  }

  close() {
    this.state = 'closed'
  }

  get decodeQueueSize() {
    return this.queueSize
  }

  set decodeQueueSize(value) {
    this.queueSize = value
  }
}

function fakeTimers() {
  let nextId = 1
  const pending = new Map()
  return {
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      pending.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    tick() {
      const entries = [...pending.values()]
      pending.clear()
      for (const entry of entries) entry.fn()
    },
    get size() {
      return pending.size
    },
  }
}

function setup(options = {}) {
  const decoder = new FakeDecoder({ events: options.events !== false })
  const timers = fakeTimers()
  const requests = []
  const resets = []
  const controller = createDecodeBackpressure({
    getDecoder: () => decoder,
    onRequestKeyframe: (reason) => requests.push(reason),
    onReset: (target) => {
      resets.push(target)
      if (target !== null && target !== undefined) target.configure()
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    timeoutMs: 1000,
    maxResync: 3,
    ...options,
  })
  controller.attach(decoder)
  return { decoder, timers, requests, resets, controller }
}

test('dequeue 事件进入 needKey，只放行关键帧，关键帧到达后退出 needKey', () => {
  const { decoder, controller } = setup()
  assert.equal(controller.needKey, true)
  assert.equal(controller.feed(false, () => decoder.decode('delta')), false, '初始只等关键帧')
  assert.equal(controller.feed(true, () => decoder.decode('key')), true)
  assert.equal(controller.needKey, false)
  decoder.queueSize = 9
  decoder.emitDequeue()
  assert.equal(controller.needKey, true)
  assert.equal(controller.feed(false, () => decoder.decode('delta')), false)
  assert.equal(controller.feed(true, () => decoder.decode('key2')), true)
  assert.equal(controller.needKey, false)
  assert.deepEqual(decoder.decoded, ['key', 'key2'])
})

test('needKey 超时重置解码器并重新请求关键帧', () => {
  const { decoder, timers, requests, resets, controller } = setup()
  controller.feed(true, () => decoder.decode('key'))
  decoder.queueSize = 20
  decoder.emitDequeue()
  assert.equal(controller.needKey, true)
  assert.deepEqual(requests, ['dequeue'])

  timers.tick()
  assert.equal(decoder.resetCount, 1)
  assert.equal(decoder.configureCount, 1, 'onReset 用保存的 codec 重新配置同一解码器')
  assert.deepEqual(requests, ['dequeue', 'timeout'])
  assert.equal(resets[0], decoder)
  assert.equal(controller.needKey, true)

  timers.tick()
  assert.equal(decoder.resetCount, 2)
  timers.tick()
  assert.equal(decoder.resetCount, 3)
  assert.deepEqual(requests, ['dequeue', 'timeout', 'timeout', 'timeout'])
  assert.equal(timers.size, 0, '超过 maxResync 后停止重试')
})

test('remote-viewer 形状：没有关键帧请求通道时按保存的 codec 重建解码器', () => {
  const decoder = new FakeDecoder()
  const timers = fakeTimers()
  const codec = 'avc1.640028'
  const controller = createDecodeBackpressure({
    getDecoder: () => decoder,
    onReset: (target) => {
      if (target !== null) target.configure({ codec, optimizeForLatency: true })
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    timeoutMs: 1000,
  })
  controller.attach(decoder)
  controller.feed(true, () => decoder.decode('key'))
  decoder.queueSize = 12
  decoder.emitDequeue()
  timers.tick()
  assert.equal(decoder.resetCount, 1)
  assert.equal(decoder.configureCount, 1)
  assert.deepEqual(decoder.configs[0], [{ codec, optimizeForLatency: true }])
})

test('解码器没有 dequeue 事件时退化为喂帧后检查队列深度', () => {
  const { decoder, controller } = setup({ events: false })
  assert.equal(controller.mode, 'poll')
  assert.equal(controller.feed(true, () => decoder.decode('key')), true)
  assert.equal(controller.needKey, false)
  decoder.queueSize = 12
  assert.equal(controller.feed(false, () => decoder.decode('delta')), true)
  assert.equal(controller.needKey, true, '轮询在下一帧喂完后发现积压')
  assert.equal(controller.feed(false, () => decoder.decode('delta2')), false)
})

test('共享模块可直接内联并工作', () => {
  assert.doesNotThrow(() => new Function(`return ${decodeBackpressureSource}`))
  const inlineFactory = new Function(`return ${decodeBackpressureSource}`)()
  const decoder = new FakeDecoder()
  const requests = []
  const controller = inlineFactory({
    getDecoder: () => decoder,
    onRequestKeyframe: (reason) => requests.push(reason),
    timeoutMs: 0,
  })
  controller.attach(decoder)
  assert.equal(controller.feed(true, () => decoder.decode('key')), true)
  decoder.queueSize = 9
  decoder.emitDequeue()
  assert.equal(controller.needKey, true)
  assert.deepEqual(requests, ['dequeue'])
})

test('client.stream 内联副本与共享模块源码一致', () => {
  const source = readFileSync(new URL('../lib/client.stream.js', import.meta.url), 'utf8')
  const match = source.match(/\/\/ decode-backpressure:start\r?\n([\s\S]*?)\r?\n\s*[\/]{2} decode-backpressure:end/)
  assert.notEqual(match, null, 'client.stream.js 缺少内联标记')
  const normalize = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean).join('\n')
  assert.equal(normalize(match[1]), normalize(createDecodeBackpressure.toString()))
})
