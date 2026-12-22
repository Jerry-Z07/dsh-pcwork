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
