// 系统提示只留加载技能之前必须生效的规则：桌面唯一性与代价、wait 交接、主桌面授权、先试命令行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerSystemPrompt } from '../lib/system-prompt.js'

function render({ tools = ['pcwork_session'], applied = { idleCloseSeconds: 300, idleRenewMaxSeconds: 3600 } } = {}) {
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
  registerSystemPrompt(ctx, () => applied)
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
