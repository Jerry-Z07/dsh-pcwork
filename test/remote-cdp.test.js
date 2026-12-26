import test from 'node:test'
import assert from 'node:assert/strict'
import { CdpFrameSource, CdpInputSink, keyParams, modifiersOf, mapPoint } from '../lib/remote-cdp.js'

function fakeConnection({ screenshot = 'shot', failScreenshot = false, failScreencast = false } = {}) {
  const sent = []
  const handlers = new Map()
  const connection = {
    sent,
    opened: false,
    closed: false,
    async open() { this.opened = true },
    send(method, params) {
      sent.push({ method, params })
      if (method === 'Page.getLayoutMetrics') {
        return Promise.resolve({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } })
      }
      if (method === 'Page.captureScreenshot') {
        if (failScreenshot) return Promise.reject(new Error('截图失败'))
        return Promise.resolve({ data: Buffer.from(screenshot).toString('base64') })
      }
      if (method === 'Page.startScreencast' && failScreencast) {
        return Promise.reject(new Error('推流失败'))
      }
      return Promise.resolve({})
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event).add(handler)
    },
    emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
    close() {
      this.closed = true
      this.emit('close', {})
    },
  }
  return connection
}

function fakeSource(overrides = {}) {
  const connection = fakeConnection(overrides)
  const source = new CdpFrameSource({
    port: 9222,
    urlContains: 'login',
    pickPage: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }),
    createConnection: () => connection,
  })
  return { source, connection }
}

function recordFrames() {
  const state = { frames: [], metas: [], ends: [] }
  state.onFrame = (frame) => state.frames.push(frame)
  state.onMeta = (meta) => state.metas.push(meta)
  state.onEnd = (reason) => state.ends.push(reason)
  return state
}

test('start：先 enable、量尺寸、截首帧，再开推流；首帧与尺寸都交给观看端', async () => {
  const { source, connection } = fakeSource()
  const state = recordFrames()
  await source.start(state)
  assert.deepEqual(connection.sent.slice(0, 4).map((call) => call.method), [
    'Page.enable',
    'Page.getLayoutMetrics',
    'Page.captureScreenshot',
    'Page.startScreencast',
  ])
  assert.deepEqual(state.metas, [{ width: 800, height: 600, pageScaleFactor: 1 }])
  assert.equal(state.frames.length, 1)
  assert.equal(state.frames[0].kind, 'jpeg')
  assert.equal(state.frames[0].data.toString(), 'shot')
  assert.equal(source.codec, 'jpeg')
  source.stop()
})

test('start 等待选页时 stop 直接取消，不再创建 CDP 连接', async () => {
  let resolvePage
  let created = 0
  const source = new CdpFrameSource({
    port: 9222,
    pickPage: () => new Promise((resolve) => { resolvePage = resolve }),
    createConnection: () => {
      created += 1
      return fakeConnection()
    },
  })
  const starting = source.start(recordFrames())
  source.stop()
  resolvePage({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' })
  await starting
  assert.equal(created, 0)
})

test('start 等待连接打开时 stop 关闭连接，打开后不再发送 CDP 命令', async () => {
  let resolveOpen
  let openStarted
  const opened = new Promise((resolve) => { openStarted = resolve })
  const connection = fakeConnection()
  connection.open = () => {
    openStarted()
    return new Promise((resolve) => { resolveOpen = resolve })
  }
  const source = new CdpFrameSource({
    port: 9222,
    pickPage: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }),
    createConnection: () => connection,
  })
  const starting = source.start(recordFrames())
  await opened
  source.stop()
  resolveOpen()
  await starting
  assert.equal(connection.closed, true)
  assert.deepEqual(connection.sent, [])
})

test('start 等待 Page.enable 时 stop 停止后续启动步骤', async () => {
  let resolveEnable
  let enableStarted
  const enabling = new Promise((resolve) => { enableStarted = resolve })
  const connection = fakeConnection()
  connection.send = (method, params) => {
    connection.sent.push({ method, params })
    if (method === 'Page.enable') {
      enableStarted()
      return new Promise((resolve) => { resolveEnable = resolve })
    }
    return Promise.resolve({})
  }
  const source = new CdpFrameSource({
    port: 9222,
    pickPage: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }),
    createConnection: () => connection,
  })
  const starting = source.start(recordFrames())
  await enabling
  source.stop()
  resolveEnable({})
  await starting
  assert.deepEqual(connection.sent.map((call) => call.method), ['Page.enable'])
  assert.equal(connection.closed, true)
})

test('screencastFrame：立即 ack，尺寸变化才再发 meta，JPEG 照发', async () => {
  const { source, connection } = fakeSource()
  const state = recordFrames()
  await source.start(state)

  connection.emit('Page.screencastFrame', {
    data: Buffer.from('frame-1').toString('base64'),
    metadata: { deviceWidth: 800, deviceHeight: 600, pageScaleFactor: 1 },
    sessionId: 7,
  })
  assert.deepEqual(connection.sent.find((call) => call.method === 'Page.screencastFrameAck')?.params, { sessionId: 7 })
  assert.equal(state.metas.length, 1)
  assert.equal(state.frames.at(-1).data.toString(), 'frame-1')

  connection.emit('Page.screencastFrame', {
    data: Buffer.from('frame-2').toString('base64'),
    metadata: { deviceWidth: 1000, deviceHeight: 700, pageScaleFactor: 1 },
    sessionId: 8,
  })
  assert.deepEqual(state.metas.at(-1), { width: 1000, height: 700, pageScaleFactor: 1 })
  assert.equal(state.metas.length, 2)

  connection.emit('Page.screencastFrame', {
    data: Buffer.from('frame-3').toString('base64'),
    sessionId: 9,
  })
  assert.equal(state.metas.length, 2)
  assert.equal(state.frames.length, 4)
  source.stop()
})

test('refresh 再截一帧；stop 后不再交付帧或结束事件', async () => {
  const { source, connection } = fakeSource()
  const state = recordFrames()
  await source.start(state)
  await source.refresh()
  assert.equal(state.frames.length, 2)
  assert.equal(connection.sent.filter((call) => call.method === 'Page.captureScreenshot').length, 2)

  source.stop()
  assert.equal(connection.closed, true)
  connection.emit('Page.screencastFrame', {
    data: Buffer.from('after-stop').toString('base64'),
    sessionId: 10,
  })
  assert.equal(state.frames.length, 2)
  assert.deepEqual(state.ends, [])
})

test('调试连接意外断开时以 transport 收尾；主动 stop 不算', async () => {
  const { source, connection } = fakeSource()
  const state = recordFrames()
  await source.start(state)
  connection.close()
  assert.deepEqual(state.ends, ['transport'])

  const second = fakeSource()
  const secondState = recordFrames()
  await second.source.start(secondState)
  second.source.stop()
  assert.deepEqual(secondState.ends, [])
})

test('调试端口上没有页面目标时抛 cdp_no_page', async () => {
  const source = new CdpFrameSource({
    port: 9222,
    urlContains: 'login',
    pickPage: async () => undefined,
    createConnection: () => { throw new Error('不应连接') },
  })
  await assert.rejects(source.start(recordFrames()), (error) => error.code === 'cdp_no_page')
})

test('调试端口暂时不可用时重试选页', async () => {
  let attempts = 0
  const connection = fakeConnection()
  const source = new CdpFrameSource({
    port: 9222,
    pickPage: async () => {
      attempts += 1
      if (attempts < 3) throw new Error('fetch failed')
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }
    },
    createConnection: () => connection,
  })
  const state = recordFrames()
  await source.start(state)
  assert.equal(attempts, 3)
  assert.deepEqual(connection.sent.map((call) => call.method), [
    'Page.enable',
    'Page.getLayoutMetrics',
    'Page.captureScreenshot',
    'Page.startScreencast',
  ])
  source.stop()
})

test('首帧截图失败不影响推流；开推流失败则启动失败', async () => {
  const first = fakeSource({ failScreenshot: true })
  const firstState = recordFrames()
  await first.source.start(firstState)
  assert.equal(firstState.frames.length, 0)
  assert.equal(first.connection.sent.some((call) => call.method === 'Page.startScreencast'), true)
  first.source.stop()

  const second = fakeSource({ failScreencast: true })
  await assert.rejects(second.source.start(recordFrames()), /推流失败/)
  second.source.stop()
})

test('输入汇：四种输入翻成 CDP 参数', () => {
  const calls = []
  const sink = new CdpInputSink({
    send: (method, params) => {
      calls.push({ method, params })
      return Promise.resolve({})
    },
  })

  sink.pointer({ action: 'down', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 })
  assert.deepEqual(calls.pop(), {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 },
  })

  sink.pointer({ action: 'move', x: 3, y: 4, buttons: 1 })
  assert.deepEqual(calls.pop(), {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 3, y: 4, button: 'none', buttons: 1, clickCount: 0, modifiers: 0 },
  })

  sink.wheel({ x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: 2 })
  assert.deepEqual(calls.pop().params, {
    type: 'mouseWheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: 2,
  })

  sink.text('中文\n')
  assert.deepEqual(calls.pop(), { method: 'Input.insertText', params: { text: '中文\n' } })
})

test('输入汇：Enter 带 text，字符键带 text，功能键 rawKeyDown', () => {
  const calls = []
  const sink = new CdpInputSink({
    send: (method, params) => {
      calls.push({ method, params })
      return Promise.resolve({})
    },
  })

  sink.key({ action: 'down', key: 'Enter', code: 'Enter', modifiers: 0 })
  const enter = calls.pop().params
  assert.equal(enter.type, 'keyDown')
  assert.equal(enter.key, 'Enter')
  assert.equal(enter.windowsVirtualKeyCode, 13)
  assert.equal(enter.text, '\r')

  sink.key({ action: 'up', key: 'Enter', code: 'Enter', modifiers: 0 })
  const enterUp = calls.pop().params
  assert.equal(enterUp.type, 'keyUp')
  assert.equal(enterUp.text, undefined)

  sink.key({ action: 'down', key: 'Tab', code: 'Tab', modifiers: 8 })
  const tab = calls.pop().params
  assert.equal(tab.type, 'rawKeyDown')
  assert.equal(tab.windowsVirtualKeyCode, 9)
  assert.equal(tab.modifiers, 8)

  sink.key({ action: 'down', key: 'a', code: 'KeyA', modifiers: 2 })
  const letter = calls.pop().params
  assert.equal(letter.type, 'keyDown')
  assert.equal(letter.text, 'a')
  assert.equal(letter.modifiers, 2)
})

test('keyParams / modifiersOf / mapPoint 的纯函数边界', () => {
  const space = keyParams(' ', 'Space', 0)
  assert.equal(space.down.type, 'rawKeyDown')
  assert.equal(space.down.windowsVirtualKeyCode, 32)
  assert.equal(keyParams('ArrowLeft', 'ArrowLeft', 0).down.windowsVirtualKeyCode, 37)
  assert.equal(keyParams('', '', 0).down.type, 'rawKeyDown')

  assert.equal(modifiersOf({ ctrl: true, shift: true }), 10)
  assert.equal(modifiersOf({ alt: true, meta: true }), 5)
  assert.equal(modifiersOf(), 0)

  assert.deepEqual(mapPoint(0.5, 0.5, { width: 800, height: 600 }), { x: 400, y: 300 })
  assert.deepEqual(mapPoint(-1, 2, { width: 800, height: 600 }), { x: 0, y: 600 })
})

test('输入汇吞掉发送失败，不让一次输入拖垮会话', () => {
  const sink = new CdpInputSink({ send: () => { throw new Error('拒绝') } })
  assert.doesNotThrow(() => sink.text('x'))
  const asyncSink = new CdpInputSink({ send: () => Promise.reject(new Error('拒绝')) })
  assert.doesNotThrow(() => asyncSink.text('x'))
  assert.throws(() => new CdpInputSink({}))
})