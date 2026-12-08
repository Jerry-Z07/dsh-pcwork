// 观看端输入桥：票据校验、单连接、坐标与按键映射。不启动会话，input 用记录器代替。
import test from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { createViewerBridge } from '../lib/viewer-bridge.js'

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
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(calls.length, expected, `期望 ${expected} 条投递，实际 ${calls.length}`)
}

async function setup() {
  const calls = []
  const bridge = createViewerBridge({
    input: async (action, params) => {
      calls.push({ action, ...params })
      return { ok: true }
    },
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
  await new Promise((resolve) => setTimeout(resolve, 50))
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

test('文本按 UTF-16 码元还原后整行投递', async (t) => {
  const { bridge, calls, port, token } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write(`${token}\n`)
  await new Promise((resolve) => setTimeout(resolve, 50))

  await send(socket, ['t 0061 4e2d'], calls, 1)
  assert.deepEqual(calls[0], { action: 'type', text: 'a中' })
})

test('票据不对直接断开，不投递任何输入', async (t) => {  const { bridge, calls, port } = await setup()
  t.after(() => bridge.close())
  const socket = await dial(port)
  t.after(() => socket.destroy())
  socket.write('deadbeef\nm 10 10\n')
  await new Promise((resolve) => setTimeout(resolve, 100))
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
  await new Promise((resolve) => setTimeout(resolve, 50))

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
  await new Promise((resolve) => setTimeout(resolve, 50))
  await send(socket, ['x 1', 'm 1', 'd 9', 'w abc'], calls, 0)
  assert.equal(bridge.state().lastError, undefined)
})

test('close 断开连接并清掉端口与票据', async (t) => {
  const { bridge, port, token } = await setup()
  const socket = await dial(port)
  socket.write(`${token}\n`)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(bridge.state().connected, true)
  bridge.close()
  assert.equal(bridge.state().connected, false)
  assert.equal(bridge.state().port, undefined)
  socket.destroy()
  t.after(() => bridge.close())
})
