// 动作总线：信封字段、观测失效拦截、高危闸门与超时。后端用假的，不碰真桌面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { assessRisk, createActionBus, mainDesktopBlocked, REASON } from '../lib/action-bus.js'

function fakeBackend(overrides = {}) {
  const calls = []
  const backend = {
    calls,
    label: 'virtual',
    supports: () => true,
    isStale: () => false,
    observe: () => 'obs-now',
    async run(command, params) {
      calls.push({ command, params })
      return { ok: true, echo: command, observation: 'obs-after' }
    },
    ...overrides,
  }
  return backend
}

function busFor(backends) {
  return createActionBus({ backends, defaultDeadlineMs: 200 })
}

test('成功回包没有观测号时只查询一次当前观测', async () => {
  let observations = 0
  const virtual = fakeBackend({
    observe: () => {
      observations += 1
      return `obs-${observations}`
    },
    run: async () => ({ ok: true }),
  })
  const result = await busFor({ virtual }).dispatch({ command: 'click' })
  assert.equal(observations, 1)
  assert.equal(result.observation, 'obs-1')
})

test('默认落在 virtual 后端，信封字段齐全', async () => {
  const virtual = fakeBackend()
  const result = await busFor({ virtual }).dispatch({ command: 'click', params: { x: 1, y: 2 } })
  assert.equal(result.ok, true)
  assert.equal(result.lane, 'virtual')
  assert.equal(result.replaySafe, false)
  assert.equal(result.degraded, false)
  assert.equal(result.observation, 'obs-after')
  assert.equal(result.echo, 'click')
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { x: 1, y: 2 } }])
})

test('没有对应后端时回 desktop_unsupported，且不执行', async () => {
  const result = await busFor({ virtual: fakeBackend() }).dispatch({ desktop: 'main', command: 'click' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.desktop_unsupported)
  assert.equal(result.lane, 'main')
})

test('后端不支持的命令也走 desktop_unsupported', async () => {
  const virtual = fakeBackend({ supports: (command) => command === 'snapshot' })
  const result = await busFor({ virtual }).dispatch({ command: 'exec' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.desktop_unsupported)
  assert.match(result.detail, /不支持 exec/)
  assert.deepEqual(virtual.calls, [])
})

test('观测过期时回 stale，不发出任何动作', async () => {
  const virtual = fakeBackend({ isStale: () => true })
  const result = await busFor({ virtual }).dispatch({
    command: 'click', params: { x: 1, y: 1 }, observation: 'obs-old',
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.stale)
  assert.equal(result.replaySafe, false)
  assert.equal(result.observation, 'obs-now')
  assert.deepEqual(virtual.calls, [])
})

test('键盘命令不查观测号过期：焦点输入不被旧观测拦截', async () => {
  const virtual = fakeBackend({ isStale: () => true, observe: () => 'obs-1' })
  for (const command of ['type', 'key', 'chord', 'paste', 'keydown', 'keyup']) {
    const result = await busFor({ virtual }).dispatch({
      command,
      params: command === 'type' || command === 'paste' ? { text: 'a' } : { vk: 65, modifiers: [17] },
      observation: 'obs-0',
    })
    assert.equal(result.ok, true, command)
  }
  assert.equal(virtual.calls.length, 6)
})

test('stale 回包带当前观测号，重试时带它即可成功投递（不需要重新截图）', async () => {
  let current = 'obs-1'
  const virtual = fakeBackend({
    isStale: (id) => id !== undefined && id !== current,
    observe: () => current,
    run: async (command) => ({ ok: true, echo: command, observation: current }),
  })
  const bus = busFor({ virtual })
  const first = await bus.dispatch({ command: 'click', observation: 'obs-0' })
  assert.equal(first.reason, REASON.stale)
  assert.equal(first.observation, 'obs-1')
  const retried = await bus.dispatch({ command: 'click', observation: first.observation })
  assert.equal(retried.ok, true)
})

test('只读命令的 replaySafe 为真', async () => {
  const virtual = fakeBackend()
  const snapshot = await busFor({ virtual }).dispatch({ command: 'snapshot' })
  assert.equal(snapshot.replaySafe, true)
  const probe = await busFor({ virtual }).dispatch({ command: 'uiProbe' })
  assert.equal(probe.replaySafe, true)
})

test('主桌面上的高危动作要用户确认，虚拟桌面不拦', async () => {
  const main = fakeBackend({ label: 'main' })
  const virtual = fakeBackend()
  const request = { command: 'type', params: { text: '确认转账 5000 元' } }

  const blocked = await busFor({ main, virtual }).dispatch({ ...request, desktop: 'main' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, REASON.needs_confirmation)
  assert.equal(blocked.risk.category, 'payment')
  assert.deepEqual(main.calls, [])

  const allowed = await busFor({ main, virtual }).dispatch({ ...request, desktop: 'virtual' })
  assert.equal(allowed.ok, true)
  assert.equal(virtual.calls.length, 1)
})

test('超出 32 位上限的 deadline 不会溢出成 1ms 立即超时', async () => {
  const virtual = fakeBackend({
    run: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 10)),
  })
  const result = await busFor({ virtual }).dispatch({ command: 'click', deadlineMs: 2_147_483_648 })
  assert.equal(result.ok, true)
})

test('超过 deadline 回 blocked', async () => {
  const virtual = fakeBackend({ run: () => new Promise(() => {}) })
  const result = await busFor({ virtual }).dispatch({ command: 'click', deadlineMs: 50 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.blocked)
  assert.match(result.detail, /50ms/)
})

test('后端抛错回 blocked，preempted 保留原因码', async () => {
  const boom = fakeBackend({ run: async () => { throw new Error('窗口已经不在') } })
  const blocked = await busFor({ virtual: boom }).dispatch({ command: 'click' })
  assert.equal(blocked.reason, REASON.blocked)
  assert.match(blocked.detail, /窗口已经不在/)

  const preempted = fakeBackend({
    run: async () => {
      const error = new Error('用户抢先操作')
      error.code = 'preempted'
      throw error
    },
  })
  const result = await busFor({ virtual: preempted }).dispatch({ command: 'click' })
  assert.equal(result.reason, REASON.preempted)
})

test('退到像素通道时信封标 degraded', async () => {
  const virtual = fakeBackend({ run: async () => ({ ok: true, mode: 'pixel' }) })
  const result = await busFor({ virtual }).dispatch({ command: 'uiClick' })
  assert.equal(result.ok, true)
  assert.equal(result.degraded, true)
})

test('assessRisk 只看可读文本，坐标与只读动作不触发', () => {
  assert.equal(assessRisk({ command: 'click', params: { x: 1200, y: 800 } }), null)
  assert.equal(assessRisk({ command: 'snapshot', params: { text: '转账' } }), null)
  assert.equal(assessRisk({ command: 'type', params: { text: '我的密码是 123' } }).category, 'auth')
  assert.equal(assessRisk({ command: 'uiClick', observation: { title: '以管理员身份运行' } }).category, 'system')
  // waitUser 是把桌面交给用户，请求文案里出现「登录」正是要用户去做的事
  assert.equal(assessRisk({ command: 'waitUser', params: { reason: '请登录并输入密码' } }), null)
})

test('主桌面只给主 Agent：子代理会话被拒，主 Agent 与取不到会话头都放行', () => {
  const blocked = mainDesktopBlocked('main', { origin: 'subagent' })
  assert.equal(blocked.reason, REASON.desktop_unsupported)
  assert.equal(blocked.lane, 'main')
  assert.equal(mainDesktopBlocked('main', { origin: undefined }), undefined)
  assert.equal(mainDesktopBlocked('main', undefined), undefined)
  assert.equal(mainDesktopBlocked('virtual', { origin: 'subagent' }), undefined)
})
test('成功动作标 delivered_unverified，发出去了就不能重试', async () => {
  const virtual = fakeBackend()
  const result = await busFor({ virtual }).dispatch({ command: 'uiClick' })
  assert.equal(result.delivery, 'delivered_unverified')
  assert.equal(result.retry, 'unsafe')
})

test('后端回读状态后可升到 delivered_verified', async () => {
  const virtual = fakeBackend({ run: async () => ({ ok: true, delivery: 'delivered_verified' }) })
  const result = await busFor({ virtual }).dispatch({ command: 'uiSetValue' })
  assert.equal(result.delivery, 'delivered_verified')
  assert.equal(result.retry, 'unsafe')
})

test('helper 用 mode 报元素失效时算没投递，可以安全重试', async () => {
  const virtual = fakeBackend({ run: async () => ({ ok: true, mode: 'stale_ref', detail: '元素已失效' }) })
  const result = await busFor({ virtual }).dispatch({ command: 'uiClick' })
  assert.equal(result.delivery, 'not_delivered')
  assert.equal(result.retry, 'safe')
})

test('被拦下的动作标 not_delivered，可以安全重试', async () => {
  const virtual = fakeBackend({ isStale: () => true })
  const stale = await busFor({ virtual }).dispatch({ command: 'uiClick', observation: 'obs-old' })
  assert.equal(stale.delivery, 'not_delivered')
  assert.equal(stale.retry, 'safe')

  const unsupported = await busFor({ virtual: fakeBackend({ supports: () => false }) }).dispatch({ command: 'exec' })
  assert.equal(unsupported.delivery, 'not_delivered')
  assert.equal(unsupported.retry, 'safe')
})

test('超时与后端抛错不知道有没有落地，标 unknown', async () => {
  const slow = fakeBackend({ run: async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 500)) })
  const timeout = await busFor({ virtual: slow }).dispatch({ command: 'uiClick' })
  assert.equal(timeout.delivery, 'unknown')
  assert.equal(timeout.retry, 'unknown')

  const broken = fakeBackend({ run: async () => { throw new Error('boom') } })
  const failed = await busFor({ virtual: broken }).dispatch({ command: 'uiClick' })
  assert.equal(failed.delivery, 'unknown')
  assert.equal(failed.retry, 'unknown')
})

test('只读命令不带投递语义', async () => {
  const result = await busFor({ virtual: fakeBackend() }).dispatch({ command: 'uiTree' })
  assert.equal(result.ok, true)
  assert.equal(result.delivery, undefined)
  assert.equal(result.retry, undefined)
})

test('语义点击没有可见变化时给结构化下一步', async () => {
  const virtual = fakeBackend({ run: async () => ({ ok: true, mode: 'click', effect: 'no_change' }) })
  const result = await busFor({ virtual }).dispatch({ command: 'uiClick' })
  assert.deepEqual(result.escalation, {
    recommended: 'pixel',
    reason: '语义动作已投递但界面没有可见变化，改用像素点击',
  })
})

test('token 失效与元素不可见都先回读树', async () => {
  for (const mode of ['stale_ref', 'offscreen']) {
    const virtual = fakeBackend({ run: async () => ({ ok: true, mode }) })
    const result = await busFor({ virtual }).dispatch({ command: 'uiClick' })
    assert.equal(result.escalation.recommended, 'tree', mode)
  }
})

test('写值遇到不支持的元素改用输入，成功后不塞 escalation', async () => {
  const refused = fakeBackend({ run: async () => ({ ok: true, mode: 'unavailable' }) })
  const result = await busFor({ virtual: refused }).dispatch({ command: 'uiSetValue' })
  assert.equal(result.escalation.recommended, 'input')

  const changed = fakeBackend({ run: async () => ({ ok: true, verified: true, effect: 'changed' }) })
  const ok = await busFor({ virtual: changed }).dispatch({ command: 'uiSetValue' })
  assert.equal('escalation' in ok, false)
})

test('相对坐标按最近一次截取画面的区域换算后再投递', async () => {
  const virtual = fakeBackend({
    shot: () => ({ observation: 'obs-shot', region: { left: 100, top: 50, width: 1000, height: 500 } }),
  })
  const result = await busFor({ virtual }).dispatch({
    command: 'click', params: { relative: true, x: 0, y: 999 },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { x: 100, y: 50 + 499 } }])
})

test('normalized: true 经动作总线换算成像素并摘掉字段后再投递', async () => {
  const virtual = fakeBackend({
    shot: () => ({ observation: 'obs-shot', region: { left: 100, top: 50, width: 1000, height: 500 } }),
  })
  const result = await busFor({ virtual }).dispatch({
    command: 'click', params: { normalized: true, x: 500, y: 250 },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { x: 600, y: 50 + 125 } }])
})

test('user_active 原因码登记在 REASON，后端抛同码错误时标 not_delivered 且可安全重试', async () => {
  assert.equal(REASON.user_active, 'user_active')
  const virtual = fakeBackend({
    run: async () => { throw Object.assign(new Error('用户仍在输入'), { code: 'user_active' }) },
  })
  const result = await busFor({ virtual }).dispatch({ command: 'type', params: { text: 'a' } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'user_active')
  assert.equal(result.delivery, 'not_delivered')
  assert.equal(result.retry, 'safe')
})

test('expand/collapse/scrollIntoView/restore 的下一步不建议盲目像素点击翻转状态，优先读回或重读', async () => {
  const unavailable = fakeBackend({ run: async () => ({ ok: true, mode: 'unavailable', gesture: 'collapse' }) })
  const refused = await busFor({ virtual: unavailable }).dispatch({ command: 'uiClick', params: { gesture: 'collapse' } })
  assert.equal(refused.escalation.recommended, 'readback')

  const noChange = fakeBackend({ run: async () => ({ ok: true, mode: 'expand', gesture: 'expand', effect: 'no_change' }) })
  const unchanged = await busFor({ virtual: noChange }).dispatch({ command: 'uiClick', params: { gesture: 'expand' } })
  assert.equal(unchanged.escalation.recommended, 'readback')

  const changed = fakeBackend({ run: async () => ({ ok: true, mode: 'expand', gesture: 'expand', effect: 'changed' }) })
  const ok = await busFor({ virtual: changed }).dispatch({ command: 'uiClick', params: { gesture: 'expand' } })
  assert.equal('escalation' in ok, false, 'expand 已生效时不该建议额外动作')
})

test('相对坐标没有画面时回 screenshot_required，且不投递', async () => {
  const virtual = fakeBackend()
  const result = await busFor({ virtual }).dispatch({ command: 'click', params: { relative: true, x: 1, y: 2 } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.screenshot_required)
  assert.equal(result.delivery, 'not_delivered')
  assert.deepEqual(virtual.calls, [])
})

test('相对坐标配错观测时回 stale_snapshot，且不投递', async () => {
  const virtual = fakeBackend({
    shot: () => ({ observation: 'obs-shot', region: { left: 0, top: 0, width: 100, height: 100 } }),
  })
  const result = await busFor({ virtual }).dispatch({
    command: 'click', params: { relative: true, x: 1, y: 1 }, observation: 'obs-other',
  })
  assert.equal(result.reason, REASON.stale_snapshot)
  assert.deepEqual(virtual.calls, [])

  const matched = await busFor({ virtual }).dispatch({
    command: 'click', params: { relative: true, x: 1, y: 1 }, observation: 'obs-shot',
  })
  assert.equal(matched.ok, true)
})

test('相对坐标越界时不投递，回 blocked 带 detail', async () => {
  const virtual = fakeBackend({
    shot: () => ({ observation: 'obs-shot', region: { left: 0, top: 0, width: 100, height: 100 } }),
  })
  const result = await busFor({ virtual }).dispatch({ command: 'move', params: { relative: true, x: 1200, y: 0 } })
  assert.equal(result.reason, REASON.blocked)
  assert.match(result.detail, /超出 0 到 999/)
  assert.deepEqual(virtual.calls, [])
})

test('不带 relative 的像素坐标不受影响', async () => {
  const virtual = fakeBackend()
  await busFor({ virtual }).dispatch({ command: 'click', params: { x: 7, y: 8 } })
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { x: 7, y: 8 } }])
})

test('相对坐标配当前观测时照常换算，不误判成过期', async () => {
  const virtual = fakeBackend({
    shot: () => ({ observation: 'obs-shot', region: { left: 0, top: 0, width: 100, height: 100 } }),
  })
  const result = await busFor({ virtual }).dispatch({
    command: 'click', params: { relative: true, x: 999, y: 999 }, observation: 'obs-now',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { x: 99, y: 99 } }])
})
