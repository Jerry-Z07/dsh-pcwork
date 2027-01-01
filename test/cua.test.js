// 官方 CUA 的可用性只看 provider 有没有注册上，插件页开关不算数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCuaProbe } from '../lib/cua.js'

test('没装官方 CUA 时不可用', () => {
  const probe = createCuaProbe({ ctx: { get: () => undefined } })
  assert.equal(probe.available(), false)
  assert.equal(probe.providerName(), undefined)
})

test('provider 注册上之后可用，providerName 原样返回', () => {
  const probe = createCuaProbe({ ctx: { get: () => ({ providerName: 'windows' }) } })
  assert.equal(probe.available(), true)
  assert.equal(probe.providerName(), 'windows')
})

test('开关开着但 provider 没起来时按不可用处理，让调用方退回本插件', () => {
  const probe = createCuaProbe({ ctx: { get: () => ({ providerName: undefined }) } })
  assert.equal(probe.available(), false)
})

test('每次调用都重新读，provider 中途注册或掉下来都能跟上', () => {
  let name
  const probe = createCuaProbe({ ctx: { get: () => ({ providerName: name }) } })
  assert.equal(probe.available(), false)
  name = 'windows'
  assert.equal(probe.available(), true)
  name = undefined
  assert.equal(probe.available(), false)
})

function probeForScope({ provider = 'windows', tools = {}, bindings, throwOnGet = false } = {}) {
  const ctx = {
    get: (name) => (name === 'computerUse' && provider != null ? { providerName: provider } : undefined),
    tools: {
      get: (name, scope) => {
        if (throwOnGet) throw new Error('ToolRegistryUnavailableError')
        const entry = tools[name]
        return typeof entry === 'function' ? entry(scope) : entry
      },
      selectBaseRoot: () => (bindings === undefined ? undefined : { bindings: () => bindings }),
    },
  }
  return createCuaProbe({ ctx })
}

test('provider 在场时 cua_run_code 工具可见则 mode 为 cua_run_code', () => {
  const probe = probeForScope({ tools: { cua_run_code: { name: 'cua_run_code' } } })
  assert.equal(probe.mode('agent-1'), 'cua_run_code')
  assert.equal(probe.mode(), 'any')
})

test('PTC 下 tools.get(cua) 为空但 run_code 绑定含 cua 时 mode 为 run_code', () => {
  // PtcToolRegistry.get 只返回 run_code 条目，cua 不会出现在 tools.get('cua', scope) 里
  const probe = probeForScope({
    tools: { run_code: { name: 'run_code' } },
    bindings: [{ name: 'read' }, { name: 'cua' }],
  })
  assert.equal(probe.mode('agent-1'), 'run_code')
})

test('原生表直接注册了 cua 工具时 mode 为 cua', () => {
  const probe = probeForScope({ tools: { cua: { name: 'cua' } } })
  assert.equal(probe.mode('agent-1'), 'cua')
})

test('provider 在场但当前 scope 没有挂载任何 CUA 入口时 mode 为 undefined', () => {
  const probe = probeForScope({ provider: 'windows', tools: { pcwork_session: { name: 'pcwork_session' } } })
  assert.equal(probe.mode('agent-1'), undefined)
  assert.equal(probe.available(), true)
})

test('PTC 有 run_code 但绑定里没有 cua 时 mode 为 undefined', () => {
  const probe = probeForScope({
    tools: { run_code: { name: 'run_code' } },
    bindings: [{ name: 'read' }, { name: 'pcwork_ui' }],
  })
  assert.equal(probe.mode('agent-1'), undefined)
})

test('provider 未注册时即使工具条目残留 mode 也为 undefined', () => {
  const probe = probeForScope({ provider: null, tools: { cua_run_code: { name: 'cua_run_code' } } })
  assert.equal(probe.mode('agent-1'), undefined)
})

test('tools.get 或 PTC bindings 抛异常时按当前不可用处理而不是抛穿', () => {
  assert.equal(probeForScope({ tools: { cua_run_code: { name: 'cua_run_code' } }, throwOnGet: true }).mode('a'), undefined)
  const probe = createCuaProbe({
    ctx: {
      get: () => ({ providerName: 'windows' }),
      tools: {
        get: (name) => (name === 'run_code' ? { name: 'run_code' } : undefined),
        selectBaseRoot: () => ({
          bindings() { throw new Error('ToolCompositionError') },
        }),
      },
    },
  })
  assert.equal(probe.mode('a'), undefined)
})
