// 观看端输入桥：票据校验、单连接、坐标与按键映射、剪贴板同步。
// 不启动会话，input 与 clipboard 都用记录器代替。
import test from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { createViewerBridge } from '../lib/viewer-bridge.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 连上桥并等到连接建立，返回套接字 */
function dial(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: '127.0.0.1' }, () => resolve(socket))
    socket.once('error', reject)
  })
}

/** 把命令写进桥，等记录器收到对应条数 */
async function send(socket, lines, calls, expected) {
  socket.write(lines.map((line) => `${line}\n`).join(''))
  const deadline = Date.now() + 2000
  while (calls.length < expected && Date.now() < deadline) {
    await delay(10)
  }
  assert.equal(calls.length, expected, `期望 ${expected} 条投递，实际 ${calls.length}`)
}

function fakeClipboard() {
  const state = { seq: 1, hasText: true, length: 0, text: '', writes: [] }
  return {
    state,
    async read() {
      return { seq: state.seq, hasText: state.hasText, length: state.length, text: state.text }
    },
    async write(text) {
      state.writes.push(text)
      state.text = text
      state.length = text.length
      state.hasText = true
      state.seq += 1
      return { seq: state.seq }
    },
  }
}

/** 读桥推回来的行；超时拒绝，并从等待队列里摘掉自己 */
function lineReader(socket) {
  let buffer = ''
  const lines = []
  const waiters = []
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const at = buffer.indexOf('\n')
      if (at < 0) break
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter(line)
      else lines.push(line)
    }
  })
  return {
    next(timeoutMs = 500) {
      if (lines.length > 0) return Promise.resolve(lines.shift())
      return new Promise((resolve, reject) => {
        let timer
        const waiter = (line) => {
          clearTimeout(timer)
          resolve(line)
        }
        timer = setTimeout(() => {
          const at = waiters.indexOf(waiter)
          if (at >= 0) waiters.splice(at, 1)
          reject(new Error('等待桥消息超时'))
        }, timeoutMs)
        waiters.push(waiter)
      })
    },
  }
}

async function setup(extra = {}) {
  const calls = []
  const bridge = createViewerBridge({
    input: async (action, params) => {
      calls.push({ action, ...params })
      return { ok: true }
    },
    ...extra,
  })
  const { port, token } = await bridge.open()
  return { bridge, calls, port, token }
}

test('票据正确后按行投递移动、按键、滚轮与松开', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)
  assert.equal(bridge.state().connected, true)

  await send(socket, ['m 640 360', 'd 0', 'u 0', 'w 120', 'k 65', 'K 65'], calls, 6)
  assert.deepEqual(calls[0], { action: 'move', x: 640, y: 360 })
  // 按下与松开沿用最近一次移动的坐标
  assert.deepEqual(calls[1], { action: 'mousedown', x: 640, y: 360, button: 'left' })
  assert.deepEqual(calls[2], { action: 'mouseup', x: 640, y: 360, button: 'left' })
  assert.deepEqual(calls[3], { action: 'wheel', delta: 120, x: 640, y: 360 })
  assert.deepEqual(calls[4], { action: 'keydown', vk: 65 })
  assert.deepEqual(calls[5], { action: 'keyup', vk: 65 })
})

test('连续鼠标移动只投递最新位置，不在队列里堆积', async (t) => {
  const calls = []
  const bridge = createViewerBridge({
    input: async (action, params) => {
      calls.push({ action, ...params })
      await delay(30)
      return { ok: true }
    },
  })
  const { port, token } = await bridge.open()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)

  socket.write('m 10 10\n')
  await delay(5)
  socket.write('m 20 20\nm 30 30\nm 40 40\n')
  await delay(200)
  assert.deepEqual(calls, [
    { action: 'move', x: 10, y: 10 },
    { action: 'move', x: 40, y: 40 },
  ])
})

test('慢输入下点击不会越过它前面的移动，后续移动排在点击之后', async (t) => {
  const calls = []
  const bridge = createViewerBridge({
    input: async (action, params) => {
      calls.push({ action, ...params })
      await delay(20)
      return { ok: true }
    },
  })
  const { port, token } = await bridge.open()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)

  socket.write('m 10 10\n')
  await delay(5)
  socket.write('d 0\nm 20 20\n')
  await delay(150)
  assert.deepEqual(calls, [
    { action: 'move', x: 10, y: 10 },
    { action: 'mousedown', x: 10, y: 10, button: 'left' },
    { action: 'move', x: 20, y: 20 },
  ])
})

test('流重启后把新端口与桌面尺寸推给观看端', async (t) => {
  const { bridge, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  await delay(50)

  bridge.setStreamPort(47001)
  bridge.setDesktopSize(1920, 1080)
  assert.equal(await reader.next(), 'p 47001')
  assert.equal(await reader.next(), 'g 1920 1080')
})

test('连接前设置的端口与尺寸在认证通过后补发', async (t) => {
  const { bridge, port, token } = await setup()
  t.after(() => bridge.close())
  bridge.setStreamPort(47002)
  bridge.setDesktopSize(1280, 800)

  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  assert.equal(await reader.next(), 'p 47002')
  assert.equal(await reader.next(), 'g 1280 800')
})

test('观看端回报的解码路径与回退原因写进桥状态', async (t) => {
  const { bridge, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)
  assert.equal(bridge.state().decode, undefined)

  socket.write('s path=hardware backend=ms-d3d11\n')
  await delay(50)
  assert.equal(bridge.state().decode, 'hardware')
  assert.equal(bridge.state().backend, 'ms-d3d11')
  assert.equal(bridge.state().fallbackReason, undefined)

  socket.write('s path=software backend=mft-sw reason=process_input_failed (0x80004005)\n')
  await delay(50)
  assert.equal(bridge.state().decode, 'software')
  assert.equal(bridge.state().backend, 'mft-sw')
  assert.equal(bridge.state().fallbackReason, 'process_input_failed (0x80004005)')

  socket.write('s path=bogus\n')
  await delay(50)
  assert.equal(bridge.state().decode, 'software')
})

test('文本按 UTF-16 码元还原后整行投递', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)

  await send(socket, ['t 0061 4e2d'], calls, 1)
  assert.deepEqual(calls[0], { action: 'type', text: 'a中' })
})

test('观看端问光标位置时回桌面像素矩形，拿不到回 C none', async (t) => {
  let caret = { x: 100, y: 200, width: 2, height: 18 }
  const { bridge, port, token } = await setup({ caret: async () => caret })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)

  const lines = lineReader(socket)
  socket.write('y\n')
  assert.equal(await lines.next(), 'C 100 200 2 18')
  caret = null
  socket.write('y\n')
  assert.equal(await lines.next(), 'C none')
})

test('票据不对直接断开，不投递任何输入', async (t) => {
  const { bridge, calls, port } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write('deadbeef\nm 10 10\n')
  await delay(100)
  assert.equal(bridge.state().connected, false)
  assert.equal(bridge.state().rejected, 1)
  assert.equal(calls.length, 0)
})

test('第二条连接被拒绝，已有连接继续用', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const first = await dial(port)
  t.after(() => first.destroy())
  first.write(`${token}\n`)
  await delay(50)

  const second = await dial(port)
  const closed = new Promise((resolve) => second.once('close', resolve))
  await closed
  await send(first, ['m 1 2'], calls, 1)
  assert.equal(bridge.state().connected, true)
})

test('未知命令与非法参数被忽略', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await delay(50)
  await send(socket, ['x 1', 'm 1', 'd 9', 'w abc'], calls, 0)
  assert.equal(bridge.state().lastError, undefined)
})

test('close 断开连接并清掉端口与票据', async (t) => {
  const { bridge, port, token } = await setup()
  const socket = await dial(port)
  socket.write(`${token}\n`)
  await delay(50)
  assert.equal(bridge.state().connected, true)
  bridge.close()
  assert.equal(bridge.state().connected, false)
  assert.equal(bridge.state().port, undefined)
  socket.destroy()
  t.after(() => bridge.close())
})

test('剪贴板先记基线，序号变化后才推给观看端', async (t) => {
  const clipboard = fakeClipboard()
  clipboard.state.seq = 7
  clipboard.state.text = '旧'
  clipboard.state.length = 1
  const { bridge, port, token } = await setup({ clipboard, clipboardPollMs: 10 })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  await delay(60)
  await assert.rejects(reader.next(60), /超时/)
  clipboard.state.seq = 8
  clipboard.state.text = '新'
  clipboard.state.length = 1
  assert.equal(await reader.next(), 'c 65b0')
})

test('观看端发来的剪贴板按 UTF-16 码元写入独立桌面', async (t) => {
  const clipboard = fakeClipboard()
  const { bridge, port, token } = await setup({ clipboard, clipboardPollMs: 10 })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\nc 0061 4e2d\n`)
  for (let i = 0; i < 20 && clipboard.state.writes.length === 0; i++) await delay(10)
  assert.deepEqual(clipboard.state.writes, ['a中'])
  assert.equal(clipboard.state.text, 'a中')
})

test('非文本与超长剪贴板不推送', async (t) => {
  const clipboard = fakeClipboard()
  const { bridge, port, token } = await setup({ clipboard, clipboardPollMs: 10 })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  await delay(40)
  clipboard.state.seq = 11
  clipboard.state.hasText = false
  clipboard.state.text = ''
  clipboard.state.length = 0
  await assert.rejects(reader.next(80), /超时/)
  clipboard.state.seq = 12
  clipboard.state.hasText = true
  clipboard.state.length = 4097
  clipboard.state.text = ''
  await assert.rejects(reader.next(80), /超时/)
})

test('剪贴板慢读保持单飞，完成后继续轮询', async (t) => {
  let calls = 0
  let active = 0
  let maxActive = 0
  let finishFirstRead
  let firstReadStarted
  const started = new Promise((resolve) => { firstReadStarted = resolve })
  const clipboard = {
    async read() {
      calls += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      if (calls === 1) {
        firstReadStarted()
        await new Promise((resolve) => { finishFirstRead = resolve })
      }
      active -= 1
      return { seq: 1, hasText: true, length: 0, text: '' }
    },
  }
  const { bridge, port, token } = await setup({ clipboard, clipboardPollMs: 5 })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await started

  await delay(50)
  assert.equal(calls, 1)
  assert.equal(maxActive, 1)

  finishFirstRead()
  const deadline = Date.now() + 500
  while (calls < 2 && Date.now() < deadline) await delay(5)
  assert.ok(calls >= 2, '完成慢读后应继续轮询')
  assert.equal(maxActive, 1)
})

test('重连后旧剪贴板读取结果不会写入新连接', async (t) => {
  const reads = []
  const clipboard = {
    read() {
      return new Promise((resolve) => reads.push(resolve))
    },
  }
  const { bridge, port, token } = await setup({ clipboard, clipboardPollMs: 5 })
  t.after(() => bridge.close())
  const first = await dial(port)
  first.write(`${token}\n`)
  const readDeadline = Date.now() + 500
  while (reads.length < 1 && Date.now() < readDeadline) await delay(5)
  assert.equal(reads.length, 1)
  const firstClosed = new Promise((resolve) => first.once('close', resolve))
  first.destroy()
  await firstClosed

  const second = await dial(port)
  t.after(() => second.destroy())
  const reader = lineReader(second)
  second.write(`${token}\n`)
  await delay(30)
  assert.equal(reads.length, 1, '前一条读取结束前不应启动并发读取')

  reads[0]({ seq: 2, hasText: true, length: 5, text: 'stale' })
  await assert.rejects(reader.next(60), /超时/)
  const reconnectDeadline = Date.now() + 500
  while (reads.length < 2 && Date.now() < reconnectDeadline) await delay(5)
  assert.equal(reads.length, 2)
  reads[1]({ seq: 3, hasText: true, length: 0, text: '' })
})

test('右键与中键按观看端的编号映射，不再互相顶替', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\nm 10 10\n`)
  await delay(50)
  calls.length = 0

  await send(socket, ['d 1', 'u 1', 'd 2', 'u 2'], calls, 4)
  assert.deepEqual(calls[0], { action: 'mousedown', x: 10, y: 10, button: 'right' })
  assert.deepEqual(calls[1], { action: 'mouseup', x: 10, y: 10, button: 'right' })
  assert.deepEqual(calls[2], { action: 'mousedown', x: 10, y: 10, button: 'middle' })
  assert.deepEqual(calls[3], { action: 'mouseup', x: 10, y: 10, button: 'middle' })
})

test('begin 与 release 转成控制权切换并回执', async (t) => {
  const seen = []
  const { bridge, port, token } = await setup({
    controlHolder: () => 'agent',
    onControl: async (holder, reason) => {
      seen.push({ holder, reason })
      return { ok: true }
    },
  })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  assert.equal(await reader.next(), 'control agent')

  socket.write('begin\n')
  assert.equal(await reader.next(), 'begun')
  socket.write('release\n')
  assert.equal(await reader.next(), 'released')
  assert.deepEqual(seen, [{ holder: 'user', reason: 'viewer' }, { holder: 'agent', reason: 'viewer' }])
})

test('安全桌面出现时推状态与帧，按 seq 去重，消失时推收起', async (t) => {
  let info = { active: false }
  let frame = Buffer.from([0xff, 0xd8, 0x01])
  const { bridge, port, token } = await setup({
    securePollMs: 10,
    secure: {
      state: async () => info,
      frame: async () => frame,
    },
  })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  await delay(50)
  await assert.rejects(reader.next(60), /超时/)

  info = { active: true, width: 1920, height: 1080, seq: 1 }
  assert.equal(await reader.next(), 'S 1 1920 1080')
  assert.equal(await reader.next(), 'F /9gB')

  // 同一 seq 不重复推帧
  await assert.rejects(reader.next(80), /超时/)
  info = { active: true, width: 1920, height: 1080, seq: 2 }
  frame = Buffer.from([0xff, 0xd8, 0x02])
  assert.equal(await reader.next(), 'F /9gC')

  info = { active: false }
  assert.equal(await reader.next(), 'S 0')
  await assert.rejects(reader.next(60), /超时/)
})

test('观看端重连后重新推当前安全桌面状态与帧', async (t) => {
  const { bridge, port, token } = await setup({
    securePollMs: 10,
    secure: {
      state: async () => ({ active: true, width: 1280, height: 800, seq: 4 }),
      frame: async () => Buffer.from([0xff, 0xd8, 0x03]),
    },
  })
  t.after(() => bridge.close())
  const first = await dial(port)
  first.write(`${token}\n`)
  await delay(40)
  first.destroy()
  await delay(40)

  const second = await dial(port)
  t.after(() => second.destroy())
  const reader = lineReader(second)
  second.write(`${token}\n`)
  assert.equal(await reader.next(), 'S 1 1280 800')
  assert.equal(await reader.next(), 'F /9gD')
})

test('控制权被拒时把当前持有者推回去，按钮据此复位', async (t) => {
  const { bridge, port, token } = await setup({
    onControl: async () => ({ ok: false, holder: 'user' }),
  })
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  const reader = lineReader(socket)
  socket.write(`${token}\n`)
  socket.write('begin\n')
  assert.equal(await reader.next(), 'control user')
})

test('open 可重入：并发多次 open 共用一次启动拿到相同有效 port/token，close 后可重新开桥', async (t) => {
  const bridge = createViewerBridge({ input: async () => ({ ok: true }) })
  t.after(() => bridge.close())

  const results = await Promise.all([bridge.open(), bridge.open(), bridge.open()])
  for (const item of results) {
    assert.equal(Number.isInteger(item.port) && item.port > 0, true, '并发 open 都拿到非 undefined 的端口')
    assert.equal(typeof item.token === 'string' && item.token.length > 0, true)
  }
  assert.equal(new Set(results.map((item) => item.port)).size, 1, '并发 open 必须共用同一个监听端口')
  assert.equal(new Set(results.map((item) => item.token)).size, 1, '并发 open 的 token 一致')
  assert.equal(bridge.state().port, results[0].port)

  // 第一次 open 后立即 close（不等 listen 完成），随后再 open 也不能拿到旧的挂起 Promise 或失效端口
  const racing = bridge.open()
  racing.catch(() => {})
  bridge.close()
  const reopened = await bridge.open()
  assert.ok(Number.isInteger(reopened.port) && reopened.port > 0)
  assert.equal(reopened.port, bridge.state().port)
  const socket = await dial(reopened.port)
  socket.destroy()
  const again = await bridge.open()
  assert.equal(again.port, reopened.port)
})

function decodeHexUnits(hex) {
  let out = ''
  for (let i = 0; i < hex.length; i += 4) out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 4), 16))
  return out
}

function decodeBannerLine(line) {
  assert.ok(line.startsWith('u '), `期望提示条 u 行，实得：${line}`)
  const [titleHex, actionHex] = line.slice(2).trim().split(/\s+/)
  return {
    title: titleHex === '-' ? '' : decodeHexUnits(titleHex),
    actionLabel: actionHex === '-' ? '' : decodeHexUnits(actionHex),
  }
}

test('setBanner：连接前缓存认证后补发，连接中立即推，close 后清缓存', async (t) => {
  const bridge = createViewerBridge({ input: async () => ({ ok: true }) })
  t.after(() => bridge.close())
  bridge.setBanner('请完成浏览器登录', '操作完成')
  const { port, token } = await bridge.open()

  const socket1 = await dial(port)
  t.after(() => socket1.destroy())
  const reader1 = lineReader(socket1)
  socket1.write(`${token}\n`)
  // 跳过 control 行（若配置 controlHolder），找到第一条 u 行
  let firstBanner = await reader1.next()
  if (firstBanner.startsWith('control ')) firstBanner = await reader1.next()
  assert.deepEqual(decodeBannerLine(firstBanner), { title: '请完成浏览器登录', actionLabel: '操作完成' })

  bridge.setBanner('桌面协助乙', '完成')
  assert.deepEqual(decodeBannerLine(await reader1.next()), { title: '桌面协助乙', actionLabel: '完成' })

  // force：文案不变也能重推一次（viewer 收到后复位按钮可用态）
  bridge.setBanner('桌面协助乙', '完成', { force: true })
  assert.deepEqual(decodeBannerLine(await reader1.next()), { title: '桌面协助乙', actionLabel: '完成' })
  socket1.destroy()

  // 桥仍在：重连后仍推最近一次文案
  await delay(30)
  const socket2 = await dial(port)
  const reader2 = lineReader(socket2)
  socket2.write(`${token}\n`)
  let replay = await reader2.next()
  if (replay.startsWith('control ')) replay = await reader2.next()
  assert.deepEqual(decodeBannerLine(replay), { title: '桌面协助乙', actionLabel: '完成' })
  socket2.destroy()

  // close 重置缓存：重新 open 后新连接不应收到上一次遗留的 u 行
  bridge.close()
  const second = await bridge.open()
  const socket3 = await dial(second.port)
  t.after(() => socket3.destroy())
  const reader3 = lineReader(socket3)
  socket3.write(`${second.token}\n`)
  await assert.rejects(reader3.next(80), /超时/, 'close 后再开桥不应残留上一次提示条文案')

  // '-' 占位在下发侧代表未指定标题时保留标题、只更新动作，这里再设一次非空标题与新动作正常送达
  bridge.setBanner('第二轮标题', '新动作')
  assert.deepEqual(decodeBannerLine(await reader3.next()), { title: '第二轮标题', actionLabel: '新动作' })
})
