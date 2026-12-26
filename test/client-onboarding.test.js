// onboarding overlay 的客户端挂载：注册 shell.overlay 并导出组件。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

test('onboarding chunk 导出组件并挂到 shell.overlay', () => {
  const react = { createElement: () => null, useState: (init) => [init, () => {}], useEffect: () => {}, useCallback: (fn) => fn }
  const { loadChunk } = createClientLoader({ react })
  const onboarding = loadChunk('onboarding')
  assert.equal(typeof onboarding.PcworkOnboardingOverlay, 'function')
  let registered
  const ctx = {
    effect(fn) { fn() },
    slots: {
      inject(name, fn) { assert.equal(name, 'shell.overlay'); fn() },
      register(spec, component) { registered = { spec, component }; return () => {} },
    },
  }
  onboarding.mountOnboardingOverlay(ctx)
  assert.equal(registered.spec.id, 'pcwork-onboarding')
  assert.equal(registered.component, onboarding.PcworkOnboardingOverlay)
})

test('首次设置读取失败后可见错误并可重试进入向导', async () => {
  let calls = 0
  const hooks = createHookReact()
  const { loadChunk } = createClientLoader({
    globals: {
      fetch: async () => {
        calls += 1
        if (calls === 1) throw new TypeError('Failed to fetch')
        return { ok: true, json: async () => ({ done: false, step: 'password' }) }
      },
    },
    react: hooks.react,
  })
  const component = loadChunk('onboarding').PcworkOnboardingOverlay

  let tree = hooks.render(component)
  hooks.effects[0]()
  await new Promise((resolve) => setImmediate(resolve))
  tree = hooks.render(component)

  assert.equal(textOf(tree).includes('连不上本地服务，刷新页面后重试。'), true)
  const retry = findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === '重试')
  assert.ok(retry, '读取失败后显示重试按钮')

  await retry.props.onClick()
  tree = hooks.render(component)

  assert.equal(calls, 2)
  assert.equal(textOf(tree).includes('先填写当前 Windows 账户的登录密码。'), true)
  assert.equal(textOf(tree).includes('连不上本地服务，刷新页面后重试。'), false)
})

function createHookReact() {
  const values = []
  const effects = []
  let hookIndex = 0

  return {
    effects,
    react: {
      createElement(type, props, children) { return { type, props: props ?? {}, children } },
      useState(initial) {
        const index = hookIndex
        hookIndex += 1
        if (!(index in values)) values[index] = initial
        return [values[index], (next) => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
      },
      useEffect(effect) { effects.push(effect) },
      useCallback(callback) { return callback },
    },
    render(component) {
      hookIndex = 0
      return component()
    },
  }
}

function findAll(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  const children = Array.isArray(node.children) ? node.children : [node.children]
  for (const child of children) findAll(child, predicate, found)
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  const children = Array.isArray(node.children) ? node.children : [node.children]
  return children.map(textOf).join('')
}
