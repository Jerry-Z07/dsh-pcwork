// pcwork_wait 的准入：桌面上没有牌子在等用户、又没写 reason 时拒绝，真交接照旧放行。
// 用假会话登记工具，不碰真 broker。
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { registerSessionTools } from '../lib/tools-session.js'
import { createSkillGate } from '../lib/skill.js'

/** 登记工具的最小宿主桩：只收工具定义，不启动任何服务。 */
function buildTool(sessions) {
  const tools = new Map()
  const ctx = {
    effect(fn) { fn(); return () => {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  }
  registerSessionTools({
    ctx,
    config: { exposeSessionTool: true, exposeInputTool: true },
    platformSupported: true,
    sessions,
    timed: (name, action, run) => run(),
    runtime: {
      agentIdentityOf: () => ({ owner: 'host' }),
      ownerOf: () => 'host',
      guardMain: () => ({ blocked: undefined, ticket: undefined }),
      // 未启用的闸门：这里测的是 wait 的准入，不是技能回执
      skillGate: createSkillGate(),
      settle: (ticket, value) => value,
    },
  })
  return tools.get('pcwork_wait')
}

/** 记下交出去的每一次 waitUser，回一个 resumed 的成功信封。 */
function fakeSessions(waiting) {
  const calls = []
  return {
    calls,
    waitingForUser: async () => waiting,
    act: async (request) => {
      calls.push(request)
      return { ok: true, lane: 'main', state: 'resumed', observation: 'main-1-1-0' }
    },
  }
}

test('没写 reason、桌面上也没牌子：拒绝，且不把桌面交出去', async () => {
  const sessions = fakeSessions(false)
  const result = await buildTool(sessions).execute({}, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'blocked')
  assert.match(result.detail, /pcwork_wait 只把桌面交出去/)
  assert.match(result.detail, /pcwork_exec 的后台任务/)
  assert.deepEqual(sessions.calls, [])
})

test('牌子上已经在等用户（被抢占）：没写 reason 也放行', async () => {
  const sessions = fakeSessions(true)
  const result = await buildTool(sessions).execute({}, undefined)
  assert.equal(result.ok, true)
  assert.equal(sessions.calls.length, 1)
  assert.equal(sessions.calls[0].command, 'waitUser')
})

test('问不到牌子（没连 broker）：放行，不拦真交接', async () => {
  const sessions = fakeSessions(undefined)
  const result = await buildTool(sessions).execute({}, undefined)
  assert.equal(result.ok, true)
  assert.equal(sessions.calls.length, 1)
})

test('写了 reason：请用户做事本来就要摆牌子，直接放行', async () => {
  const sessions = fakeSessions(false)
  const result = await buildTool(sessions).execute({ reason: '请在窗口里登录' }, undefined)
  assert.equal(result.ok, true)
  assert.equal(sessions.calls[0].params.reason, '请在窗口里登录')
})

test('空白 reason 按没写处理', async () => {
  const sessions = fakeSessions(false)
  const result = await buildTool(sessions).execute({ reason: '   ' }, undefined)
  assert.equal(result.ok, false)
  assert.deepEqual(sessions.calls, [])
})

test('拒绝信封过自己的 output.schema，render 说清失败原因', () => {
  const tool = buildTool(fakeSessions(false))
  const envelope = {
    ok: false,
    lane: 'main',
    replaySafe: true,
    degraded: false,
    observation: null,
    reason: 'blocked',
    detail: '桌面没有在等你接手，也没写 reason：pcwork_wait 只把桌面交出去。',
    delivery: 'not_delivered',
    retry: 'safe',
  }
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, envelope, 'value'), [])
  const [rendered] = tool.output.render({}, envelope)
  assert.match(rendered.text, /^pcwork_wait 失败：blocked /)
})
