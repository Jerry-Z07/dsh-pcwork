// 线性步执行器与动作总线的接缝：每步要经 sessions.act 走同一条信封，
// 失败要恢复「首错即停」，主桌面的 allowTakeover 要跟着会改状态的动作走。
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkExpect, runSteps } from '../lib/steps.js'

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

test('步骤字段预检在发出任何桌面动作前拦下串动作字段，并指出可用字段', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [{ action: 'click', token: 's1:1' }, { action: 'click', token: 's1:2', value: '多余' }],
  })
  assert.equal(output.ok, false)
  assert.equal(output.reason, 'invalid_args')
  assert.equal(output.executed, 0)
  assert.equal(output.skipped, 2)
  assert.equal(output.failedIndex, 1)
  assert.match(output.error, /value/)
  assert.match(output.error, /action="click" 可用参数/)
  assert.equal(sessions.calls.length, 0, '预检失败时一步都不发，避免前面已产生副作用')
})

test('步骤预检提前拦下未知 action 与非读动作 tryMs', async () => {
  const sessions = fakeSessions()
  const unknown = await runSteps(sessions, { steps: [{ action: 'wait', ms: 1 }, { action: 'nope' }] })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.executed, 0)
  assert.match(unknown.error, /不认识的 action/)
  const retry = await runSteps(sessions, { steps: [{ action: 'click', token: 't', tryMs: 500 }] })
  assert.equal(retry.ok, false)
  assert.match(retry.error, /不能重试/)
  assert.equal(sessions.calls.length, 0)
})

test('步骤 tree 误带文本分页参数时提示用 root/query/maxNodes 收窄', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, { steps: [{ action: 'tree', hwnd: 1, offset: 20 }] })
  assert.equal(output.ok, false)
  assert.match(output.error, /offset/)
  assert.match(output.error, /root、query、maxNodes/)
  assert.equal(sessions.calls.length, 0)
})

test('observation 只在总线步骤顶层透传：不进 params，exec/wait 拒绝带它', async () => {
  const sessions = fakeSessions()
  const ok = await runSteps(sessions, {
    steps: [{ action: 'click', token: 't', x: 1, y: 2, relative: true, observation: 'obs-42' }, { action: 'key', vk: 13 }],
  })
  assert.equal(ok.ok, true)
  assert.equal(sessions.calls[0].observation, 'obs-42')
  assert.deepEqual(sessions.calls[0].params, { token: 't', x: 1, y: 2, relative: true })
  assert.equal('observation' in sessions.calls[1], false)

  for (const bad of [{ action: 'exec', command: 'echo x', observation: 'o' }, { action: 'wait', ms: 5, observation: 'o' }]) {
    const rejected = await runSteps(fakeSessions(), { steps: [bad] })
    assert.equal(rejected.ok, false)
    assert.match(rejected.error, /observation/)
  }
})

test('probe 的 maxNodes、坐标 normalized 与主桌面 lane 在步骤里如实传给后端', async () => {
  const sessions = fakeSessions()
  await runSteps(sessions, {
    desktop: 'main',
    steps: [
      { action: 'probe', maxNodes: 40 },
      { action: 'move', x: 10, y: 20, normalized: true },
      { action: 'type', text: 'hi', lane: 'foreground' },
      { action: 'key', vk: 13, lane: 'message' },
    ],
  })
  assert.deepEqual(sessions.calls[0].params, { maxNodes: 40 })
  assert.deepEqual(sessions.calls[1].params, { x: 10, y: 20, normalized: true })
  assert.deepEqual(sessions.calls[2].params, { text: 'hi', lane: 'foreground' })
  assert.deepEqual(sessions.calls[3].params, { vk: 13, lane: 'message' })
})

test('expect 缺 field 的比较条件与未知键在预检拦下，不执行动作也不进入重试', async () => {
  for (const fieldless of [{ lte: 5 }, { notEmpty: true }, { empty: false }, { equals: 1 }]) {
    const sessions = fakeSessions()
    const result = await runSteps(sessions, { steps: [{ action: 'click', token: 't', expect: fieldless }] })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'invalid_args')
    assert.match(result.error, /必须配 field/)
    assert.equal(sessions.calls.length, 0)
    assert.equal(checkExpect(fieldless, { count: 1 }), 'expect 的 equals/gte/lte/oneOf/notEmpty/empty 必须配 field 才有效')
  }

  const sessions = fakeSessions()
  const extra = await runSteps(sessions, { steps: [{ action: 'get', token: 't', expect: { field: 'count', wrongKey: 1 } }] })
  assert.equal(extra.ok, false)
  assert.match(extra.error, /expect 不接受字段 wrongKey/)
  assert.equal(sessions.calls.length, 0)
})

test('合法的 expect 在步骤回包上判断并在 tryMs 内轮询到成立', async () => {
  const sessions = fakeSessions([{ count: 0 }, { count: 3 }])
  const result = await runSteps(sessions, {
    steps: [{ action: 'probe', expect: { field: 'count', gte: 2, notEmpty: true }, tryMs: 1500 }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.steps[0].attempts, 2)
  assert.equal(sessions.calls.length, 2)

  assert.equal(checkExpect({ notContains: 'error', empty: true, field: 'items' }, { items: [], text: 'ok' }), null)
  assert.match(String(checkExpect({ notContains: 'error' }, { text: 'an error happened' })), /不该出现/)
})

test('预检一次报出全批所有问题步骤并给出逐字段改法，任何桌面动作都不执行', async () => {
  const sessions = fakeSessions()
  const output = await runSteps(sessions, {
    steps: [
      { action: 'click', token: 's1:1' },
      { action: 'type', value: 'hello' },
      { action: 'key', text: 'a' },
      { action: 'tree', hwnd: 1, maxnodes: 50 },
    ],
  })
  assert.equal(output.ok, false)
  assert.equal(output.reason, 'invalid_args')
  assert.equal(output.executed, 0)
  assert.equal(output.failedIndex, 1)
  assert.equal(output.skipped, 4)
  assert.equal(sessions.calls.length, 0)
  assert.match(output.error, /共 3 个步骤参数有误/)
  assert.match(output.error, /把 value 改为 text/)
  assert.match(output.error, /action="type" 并写 text: "a"/)
  assert.match(output.error, /把 maxnodes 改为 maxNodes/)
  assert.match(output.error, /第 2 步失败/)
  assert.match(output.error, /第 3 步失败/)
})

test('预检对参数拼写、键名误填、clear 意图与步骤内 desktop 分别给出对应改法', async () => {
  const cases = [
    [{ action: 'click', tokens: 's1:1' }, /把 tokens 改为 token/],
    [{ action: 'key', key: 'Enter' }, /对应 vk: 13/],
    [{ action: 'key', key: 'F9' }, /填数字虚拟键码/],
    [{ action: 'type', text: 'abc', clear: true }, /vk: 65, modifiers: \[17\]/],
    [{ action: 'click', token: 't', desktop: 'main' }, /顶层参数 desktop/],
    [{ action: 'tree', hwnd: 1, offset: 20 }, /root、query、maxNodes/],
  ]
  for (const [step, pattern] of cases) {
    const sessions = fakeSessions()
    const result = await runSteps(sessions, { steps: [step] })
    assert.equal(result.reason, 'invalid_args', JSON.stringify(step))
    assert.match(result.error, pattern)
    assert.match(result.error, /可用参数：/)
    assert.equal(sessions.calls.length, 0)
  }
})
