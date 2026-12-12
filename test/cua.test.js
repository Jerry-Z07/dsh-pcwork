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
