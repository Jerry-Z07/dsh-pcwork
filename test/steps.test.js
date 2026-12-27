// 线性步执行器与动作总线的接缝：每步要经 sessions.act 走同一条信封，
// 失败要恢复「首错即停」，主桌面的 allowTakeover 要跟着会改状态的动作走。
import test from 'node:test'
import assert from 'node:assert/strict'
import { runSteps } from '../lib/steps.js'

/** 记录 act 收到的请求，按脚本回包；不碰任何真实进程。 */
function fakeSessions(replies = []) {
  const calls = []
  const queue = [...replies]
  return {
    calls,
    async act(request) {
      calls.push(request)
      return queue.length > 0 ? queue.shift() : { ok: true, lane: request.desktop, mode: 'ok' }
    },
    async exec(params) {
      calls.push({ command: 'exec', params })
      return { exitCode: 0, stdout: 'done' }
    },
  }
}

test('默认桌面是 virtual，动作按总线命令名投递', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [{ action: 'probe' }, { action: 'tree', hwnd: 7 }, { action: 'click', token: 's1:2' }],
  })
  assert.equal(output.ok, true)
  assert.deepEqual(sessions.calls.map((call) => call.command), ['uiProbe', 'uiTree', 'uiClick'])
  assert.equal(sessions.calls.every((call) => call.desktop === 'virtual'), true)
  assert.deepEqual(sessions.calls[1].params, { hwnd: 7 })
  assert.deepEqual(sessions.calls[2].params, { token: 's1:2' })
})

test('expand/collapse/scrollIntoView/restore 在步骤里映射为带 gesture 的 uiClick 并计入改状态动作', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [
      { action: 'expand', token: 's1:1' },
      { action: 'collapse', token: 's1:1' },
      { action: 'scrollIntoView', token: 's1:2' },
      { action: 'restore', hwnd: 88 },
    ], desktop: 'main', allowTakeover: true,
  })
  assert.equal(output.ok, true)
  assert.deepEqual(sessions.calls.map((call) => call.command), ['uiClick', 'uiClick', 'uiClick', 'uiClick'])
  assert.deepEqual(sessions.calls.map((call) => call.params.gesture), ['expand', 'collapse', 'scrollIntoView', 'restore'])
  assert.equal(sessions.calls.every((call) => call.params.allowTakeover === true), true, '四个新动作都算改状态动作，主桌面随 MUTATING 带 allowTakeover')
})

test('主桌面：allowTakeover 只加在会改状态的动作上', async () => {
  const sessions = fakeSessions()
  await runSteps(sessions, {
    desktop: 'main',
    allowTakeover: true,
    steps: [
      { action: 'snapshot', hwnd: 42 },
      { action: 'click', token: 's1:2' },
      { action: 'type', text: 'hi' },
      { action: 'move', x: 10, y: 20 },
    ],
  })
  assert.equal(sessions.calls[0].command, 'snapshot')
  assert.deepEqual(sessions.calls[0].params, { hwnd: 42 })
  assert.equal(sessions.calls[1].params.allowTakeover, true)
  assert.equal(sessions.calls[2].params.allowTakeover, true)
  assert.equal(sessions.calls[3].params.allowTakeover, undefined)
})

test('总线回 ok:false 时要停下，并把原因留在回包里', async () => {
  const sessions = fakeSessions([
    { ok: true, mode: 'ok' },
    { ok: false, reason: 'stale', detail: '观测已过期，先重新抓一次画面或枚举窗口' },
    { ok: true, mode: 'ok' },
  ])
  const output = await runSteps(sessions, {
    steps: [{ action: 'probe' }, { action: 'click', token: 's1:2' }, { action: 'probe' }],
  })
  assert.equal(output.ok, false)
  assert.equal(output.stopped, true)
  assert.equal(output.executed, 2)
  assert.equal(output.failedIndex, 1)
  assert.match(output.error, /观测已过期/)
  assert.equal(output.reply.reason, 'stale')
})

test('主桌面不接 exec：如实报桌面不支持，不偷偷在虚拟桌面跑', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    desktop: 'main',
    steps: [{ action: 'exec', command: 'echo hi' }],
  })
  assert.equal(output.ok, false)
  assert.match(output.error, /exec 只在独立桌面执行/)
  assert.equal(sessions.calls.length, 0)
})

test('虚拟桌面照旧能跑 exec', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, { steps: [{ action: 'exec', command: 'echo hi' }] })
  assert.equal(output.ok, true)
  assert.equal(sessions.calls[0].command, 'exec')
  assert.match(output.steps[0].summary, /exit=0/)
})

test('步骤里的高危命令不进 helper，失败回包里带 exec_blocked', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [{ action: 'exec', command: 'taskkill /IM node.exe' }, { action: 'probe' }],
  })
  assert.equal(output.ok, false)
  assert.equal(output.failedIndex, 0)
  assert.match(output.error, /DSH 宿主/)
  assert.equal(output.reply.reason, 'exec_blocked')
  assert.equal(sessions.calls.length, 0)
})

test('步骤里的相对坐标原样带给总线，由总线换算', async () => {
  const sessions = fakeSessions()
  await runSteps(sessions, {
    steps: [{ action: 'click', x: 10, y: 20, relative: true }, { action: 'move', x: 30, y: 40, relative: true }],
  })
  assert.deepEqual(sessions.calls[0].params, { x: 10, y: 20, relative: true })
  assert.deepEqual(sessions.calls[1].params, { x: 30, y: 40, relative: true })
})

test('snapshot 步骤把裁剪矩形与长边上限原样带给总线', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [{ action: 'snapshot', hwnd: 9, rect: [10, 20, 300, 200], maxDimension: 1024 }],
  })
  assert.equal(output.ok, true)
  assert.equal(sessions.calls.length, 1)
  assert.equal(sessions.calls[0].command, 'snapshot')
  assert.deepEqual(sessions.calls[0].params, { hwnd: 9, rect: [10, 20, 300, 200], maxDimension: 1024 })
})
