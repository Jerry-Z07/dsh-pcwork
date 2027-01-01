// 系统提示只留加载技能之前必须生效的规则：桌面唯一性与代价、wait 交接、主桌面授权、先试命令行。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerSystemPrompt } from '../lib/system-prompt.js'
import { createCuaProbe } from '../lib/cua.js'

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

function renderWithProbe({ provider = 'windows', tools = {}, bindings, throwOnBindings = false } = {}) {
  const baseTools = Object.fromEntries(ALL.map((name) => [name, { name }]))
  const hostTools = { ...baseTools, ...tools }
  const ctx = {
    get: (name) => (name === 'computerUse' && provider !== undefined ? { providerName: provider } : undefined),
    tools: {
      get: (name) => hostTools[name],
      selectBaseRoot: () => ({
        bindings: () => {
          if (throwOnBindings) throw new Error('ToolCompositionError')
          return bindings ?? []
        },
      }),
    },
  }
  const visibleNames = [...ALL, ...(tools.run_code === undefined ? [] : ['run_code'])]
  return render({ tools: visibleNames, cua: createCuaProbe({ ctx }) })
}

test('scope 下只有 cua_run_code 工具时提示只写 cua_run_code', () => {
  const text = renderWithProbe({ tools: { cua_run_code: { name: 'cua_run_code' } } })
  assert.match(text, /走官方 CUA：调用 cua_run_code 工具/)
  assert.match(text, /退回 desktop:"main"/)
})

test('scope 为 PTC 且 run_code 绑定里有 cua 时提示在 run_code 里用 cua', () => {
  const text = renderWithProbe({
    tools: { run_code: { name: 'run_code' } },
    bindings: [{ name: 'cua' }],
  })
  assert.match(text, /走官方 CUA：在 run_code 里用 cua/)
  assert.match(text, /退回 desktop:"main"/)
})

test('provider 在 Host 注册但当前会话预设没挂 CUA 时回落到 PCWork 主桌面', () => {
  // alpha.2 的 minimal / chat 预设即这种形态：Host provider 在场，模型看不到 CUA 工具
  const text = renderWithProbe({ provider: 'windows', tools: {} })
  assert.match(text, /desktop:"main" 是用户正在使用的主桌面/)
  assert.ok(!text.includes('cua_run_code'))
  assert.ok(!text.includes('走官方 CUA'))
})

test('PTC 会话有 run_code 但没有 cua 绑定时也不提 CUA', () => {
  const text = renderWithProbe({ tools: { run_code: { name: 'run_code' } }, bindings: [{ name: 'pcwork_ui' }] })
  assert.match(text, /desktop:"main" 是用户正在使用的主桌面/)
  assert.ok(!text.includes('走官方 CUA'))
})

test('读取 PTC 绑定异常时不阻断系统提示产出', () => {
  const text = renderWithProbe({ tools: { run_code: { name: 'run_code' } }, throwOnBindings: true })
  assert.match(text, /desktop:"main" 是用户正在使用的主桌面/)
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
