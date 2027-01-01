// browserMode 的提供方仲裁：一个组合里只有一个 browserUse 提供方。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BROWSER_MODES,
  createBrowserMode,
  detectDshBrowser,
  hasDshBrowserStatusTool,
  normalizeBrowserExtension,
  normalizeBrowserMode,
} from '../lib/browser-mode.js'

/** 最小 browserUse 服务桩：登记后占用唯一槽位，disposer 清空。 */
function fakeRegistry(initial) {
  const service = {
    providerName: initial,
    register(name) {
      if (service.providerName !== undefined) throw new Error(`browser use provider "${service.providerName}" is already registered`)
      service.providerName = name
      return () => { if (service.providerName === name) service.providerName = undefined }
    },
  }
  return service
}

/** 执行 generator effect 的第一段，返回 disposer；足够验证登记与释放。 */
function runEffect(fn) {
  if (typeof fn !== 'function') return undefined
  const result = fn()
  if (result && typeof result.next === 'function') {
    const first = result.next()
    const disposer = typeof first.value === 'function' ? first.value : undefined
    if (!first.done) result.next()
    return disposer
  }
  return typeof result === 'function' ? result : undefined
}

function fakeContext(service) {
  const ctx = {
    get(name) { return name === 'browserUse' ? service : undefined },
    inject(names, callback) {
      if (names.includes('browserUse') && service !== undefined) {
        const scope = {
          browserUse: service,
          effect(fn) { return runEffect(fn) },
        }
        callback(scope)
      }
    },
  }
  return ctx
}

test('browserMode 和 browserExtension 的未知值回退到默认值：浏览器插件与自动适配', () => {
  assert.deepEqual([...BROWSER_MODES], ['cdp', 'extension', 'dsh-browser', 'none'])
  assert.equal(normalizeBrowserMode('extension'), 'extension')
  assert.equal(normalizeBrowserMode('cdp'), 'cdp')
  assert.equal(normalizeBrowserMode('unknown'), 'extension')
  assert.equal(normalizeBrowserExtension('workbuddy'), 'workbuddy')
  assert.equal(normalizeBrowserExtension('other'), 'auto')
})

test('不指定 browserMode 时默认使用浏览器插件模式', () => {
  const service = fakeRegistry(undefined)
  const state = createBrowserMode(fakeContext(service))
  assert.equal(state.mode, 'extension')
  assert.equal(service.providerName, 'pcwork')
})

test('cdp 与 extension 都登记同一个 pcwork provider，不按传输拆名', () => {
  for (const mode of ['cdp', 'extension']) {
    const service = fakeRegistry(undefined)
    const state = createBrowserMode(fakeContext(service), mode)
    assert.equal(service.providerName, 'pcwork')
    assert.equal(state.status().status, 'registered')
    assert.equal(state.status().provider, 'pcwork')
  }
})

test('dsh-browser 与 none 不登记 provider', () => {
  for (const [mode, status] of [['dsh-browser', 'delegated'], ['none', 'disabled']]) {
    const service = fakeRegistry(undefined)
    const state = createBrowserMode(fakeContext(service), mode)
    assert.equal(service.providerName, undefined)
    assert.equal(state.status().status, status)
  }
})

test('已有外部 provider 时报告冲突，不抢槽也不抛错', () => {
  const service = fakeRegistry('browser-native')
  const state = createBrowserMode(fakeContext(service), 'cdp')
  assert.equal(service.providerName, 'browser-native')
  assert.equal(state.status().status, 'provider-conflict')
  assert.equal(state.status().provider, 'browser-native')
  assert.match(state.status().conflict, /browser-native/)
})

test('没有 browserUse 服务时只记录 service-unavailable，CDP 仍可继续', () => {
  const state = createBrowserMode(fakeContext(undefined), 'cdp')
  assert.equal(state.status().status, 'service-unavailable')
})

test('browser_status 工具在场时优先让 dsh-browser，不让 PCWork 抢登记', () => {
  let injected = false
  const ctx = {
    get() { return undefined },
    tools: { get(name) { return name === 'browser_status' ? {} : undefined } },
    inject() { injected = true },
  }
  const state = createBrowserMode(ctx, 'cdp')
  assert.equal(injected, false)
  assert.equal(state.status().status, 'provider-conflict')
  assert.equal(state.status().provider, 'browser-native')
})

test('组合没有工具注册表时 ctx.tools.get 抛错，按 browser_status 不在场继续登记', () => {
  const service = fakeRegistry(undefined)
  const ctx = {
    ...fakeContext(service),
    tools: {
      get() {
        throw new Error('The selected tool registry is unavailable.')
      },
    },
  }
  assert.equal(hasDshBrowserStatusTool(ctx), false)
  const state = createBrowserMode(ctx, 'cdp')
  assert.equal(state.status().status, 'registered')
  assert.equal(service.providerName, 'pcwork')
})

test('detectDshBrowser 同时识别 provider 名和 browser_status 工具', () => {
  assert.equal(detectDshBrowser({ providerName: 'browser-native' }), true)
  assert.equal(detectDshBrowser({ hasBrowserStatusTool: true }), true)
  assert.equal(detectDshBrowser({ providerName: 'pcwork' }), false)
  assert.equal(detectDshBrowser(), false)
})
