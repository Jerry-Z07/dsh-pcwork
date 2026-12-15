// 系统提示只留加载技能之前必须生效的规则：桌面唯一性与代价、wait 交接、主桌面授权、先试命令行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerSystemPrompt } from '../lib/system-prompt.js'

function render({ tools = ['pcwork_session'], applied = { idleCloseSeconds: 300, idleRenewMaxSeconds: 3600 }, cua, exposes } = {}) {
  const sections = []
  const ctx = {
    tools: { get: (name) => (tools.includes(name) ? { name } : undefined) },
    inject(deps, callback) {
      callback({
        effect(fn) { return fn() },
        systemPrompt: {
          getSectionOrder: () => 100,
          section(entry) { sections.push(entry); return () => {} },
        },
      })
    },
  }
  registerSystemPrompt(ctx, () => applied, cua, exposes === undefined ? undefined : { exposes })
  assert.equal(sections.length, 1)
  return sections[0].text({ scope: 'scope', toolSet: undefined })
}

const ALL = ['pcwork_session', 'pcwork_exec', 'pcwork_wait', 'skill']

test('没有 pcwork_session 时不产出段落', () => {
  assert.equal(render({ tools: ['pcwork_exec'] }), '')
})

test('段落写清桌面唯一、close 纪律与主桌面授权', () => {
  const text = render({ tools: ALL })
  assert.match(text, /全局只能存在一个/)
  assert.match(text, /做完事立刻 pcwork_session close/)
  assert.match(text, /allowTakeover: true/)
  assert.match(text, /allowElevate: true/)
  assert.match(text, /preempted/)
  assert.match(text, /pcwork_wait/)
})

test('空闲时限与续期上限读运行期配置', () => {
  const text = render({ tools: ALL, applied: { idleCloseSeconds: 120, idleRenewMaxSeconds: 900 } })
  assert.match(text, /空闲 120 秒后自动注销/)
  assert.match(text, /单次最长 900 秒/)
})

test('没有 skill 工具时不提 pcwork-desktop，命令行劝退仍在', () => {
  const text = render({ tools: ['pcwork_session', 'pcwork_exec', 'pcwork_wait'] })
  assert.ok(!text.includes('pcwork-desktop'))
  assert.match(text, /pcwork_exec/)
})

test('没有 pcwork_exec 时不提该名字', () => {
  const text = render({ tools: ['pcwork_session', 'pcwork_wait', 'skill'] })
  assert.ok(!text.includes('pcwork_exec'))
})

test('通道用法都在技能正文，不进系统提示', () => {
  const text = render({ tools: ALL })
  for (const name of ['pcwork_browser', 'pcwork_ui', 'pcwork_ui_steps', 'pcwork_route', 'pcwork_task', 'pcwork_handoff', 'pcwork_grant', 'ackRisk', 'setup.state']) {
    assert.ok(!text.includes(name), `系统提示仍提到 ${name}`)
  }
})

test('官方 CUA 可用时用户桌面归它，主桌面通道写退回规则', () => {
  const text = render({ tools: ALL, cua: { available: () => true } })
  assert.match(text, /走官方 CUA/)
  assert.match(text, /cua_run_code/)
  assert.match(text, /退回 desktop:"main"/)
  // 退回时仍然要带 observation 与授权参数，否则模型退回之后不会操作
  assert.match(text, /allowTakeover: true/)
  assert.match(text, /allowElevate: true/)
  assert.ok(!text.includes('desktop:"main" 是用户正在使用的主桌面'))
})

test('CUA 的 provider 没注册上时维持原来的主桌面写法', () => {
  const text = render({ tools: ALL, cua: { available: () => false } })
  assert.match(text, /desktop:"main" 是用户正在使用的主桌面/)
  assert.ok(!text.includes('cua_run_code'))
})

test('PTC 会话只列出 run_code，系统提示按开关认它绑定的 PCWork 工具', () => {
  const exposed = new Set(['exposeSessionTool', 'exposeExecTool', 'exposeInputTool'])
  const text = render({ tools: ['run_code'], exposes: (flag) => exposed.has(flag) })
  assert.match(text, /做完事立刻 pcwork_session close/)
  assert.match(text, /pcwork_exec/)
  assert.match(text, /pcwork_wait/)
  assert.match(text, /pcwork-desktop/)
})

test('PTC 会话里关掉开关后不再提对应的工具', () => {
  const text = render({ tools: ['run_code'], exposes: (flag) => flag === 'exposeSessionTool' })
  assert.match(text, /做完事立刻 pcwork_session close/)
  assert.ok(!text.includes('pcwork_exec'))
  assert.ok(!text.includes('pcwork_wait'))
})

test('PTC 会话里会话工具被关掉时不产出段落', () => {
  assert.equal(render({ tools: ['run_code'], exposes: () => false }), '')
})
