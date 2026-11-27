// 同身份互踢：认名字、认过没有、以及总线上那道闸。
import test from 'node:test'
import assert from 'node:assert/strict'
import { acknowledged, assessSameIdentity, singleInstanceOf } from '../lib/risk.js'
import { createActionBus, REASON } from '../lib/action-bus.js'

function fakeBackend() {
  const calls = []
  return {
    calls,
    label: 'virtual',
    supports: () => true,
    isStale: () => false,
    observe: () => 'obs-now',
    async run(command, params) {
      calls.push({ command, params })
      return { ok: true }
    },
  }
}

function busFor(backends) {
  return createActionBus({ backends, defaultDeadlineMs: 200 })
}

test('按 exe 名认出单实例程序，路径与大小写都不影响', () => {
  assert.equal(singleInstanceOf({ exe: 'C:\\Program Files\\WXWork\\WXWork.exe' })?.id, 'wecom')
  assert.equal(singleInstanceOf({ exe: 'Feishu.exe' })?.id, 'feishu')
})

test('按窗口类名与标题认出单实例程序', () => {
  assert.equal(singleInstanceOf({ class: 'WeChatMainWndForPC' })?.id, 'wechat')
  assert.equal(singleInstanceOf({ title: '钉钉 - 工作台' })?.id, 'dingtalk')
  assert.equal(singleInstanceOf({ app: '企业微信' })?.id, 'wecom')
})

test('认不出就不判：普通程序与空字段都回 undefined', () => {
  assert.equal(singleInstanceOf({ exe: 'notepad.exe', title: '无标题 - 记事本' }), undefined)
  assert.equal(singleInstanceOf({}), undefined)
  assert.equal(singleInstanceOf(), undefined)
})

test('ackRisk 收单值、数组与通配，空值一个都不收', () => {
  assert.deepEqual([...acknowledged('企业微信')], ['企业微信'])
  assert.deepEqual([...acknowledged([' 企业微信 ', '微信', ''])], ['企业微信', '微信'])
  assert.deepEqual([...acknowledged('*')], ['*'])
  assert.deepEqual([...acknowledged(undefined)], [])
  assert.deepEqual([...acknowledged(true)], [])
})

test('判定优先吃动作参数，其次吃观测到的窗口标题', () => {
  assert.equal(assessSameIdentity({ params: { title: '微信' } })?.app, '微信')
  assert.equal(assessSameIdentity({ observation: { title: '飞书' } })?.app, '飞书')
  assert.equal(assessSameIdentity({ params: { x: 1, y: 2 }, observation: { title: '无标题' } }), null)
})

test('没认过的单实例动作被拦下，后端一次都没调到', async () => {
  const virtual = fakeBackend()
  const result = await busFor({ virtual }).dispatch({
    command: 'click',
    params: { class: 'WeWorkWindow', x: 10, y: 20 },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.needs_confirmation)
  assert.equal(result.risk.category, 'single_instance')
  assert.equal(result.risk.app, '企业微信')
  assert.match(result.risk.message, /ackRisk/)
  assert.deepEqual(virtual.calls, [])
})

test('认过之后放行，且 ackRisk 不传给后端', async () => {
  const virtual = fakeBackend()
  const result = await busFor({ virtual }).dispatch({
    command: 'click',
    params: { class: 'WeWorkWindow', x: 10, y: 20, ackRisk: ['企业微信'] },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(virtual.calls, [{ command: 'click', params: { class: 'WeWorkWindow', x: 10, y: 20 } }])
})

test('通配 ackRisk 与认错的应用名分别是放行与拦下', async () => {
  const virtual = fakeBackend()
  const wildcard = await busFor({ virtual }).dispatch({ command: 'click', params: { exe: 'wechat.exe', ackRisk: '*' } })
  assert.equal(wildcard.ok, true)

  const wrong = await busFor({ virtual }).dispatch({ command: 'click', params: { exe: 'wechat.exe', ackRisk: ['企业微信'] } })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.risk.app, '微信')
})

test('这道闸与动作落在哪块桌面无关：主桌面同样要认', async () => {
  const main = fakeBackend()
  main.label = 'main'
  const result = await busFor({ main }).dispatch({
    desktop: 'main',
    command: 'click',
    params: { exe: 'dingtalk.exe' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, REASON.needs_confirmation)
  assert.deepEqual(main.calls, [])
})