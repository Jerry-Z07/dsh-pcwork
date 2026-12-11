// 桌面可用性：把散在 session.js 各处的失败原因折成一组固定状态。
import test from 'node:test'
import assert from 'node:assert/strict'
import { describeReadiness, describeSetup, readSetup, SETUP_STATE } from '../lib/setup.js'

test('读不到控制工具时说状态未知，但仍允许 open 去撞', () => {
  const setup = describeSetup(undefined)
  assert.equal(setup.state, SETUP_STATE.unknown)
  assert.equal(setup.available, true)
  assert.deepEqual(setup.next, ['open'])
})

test('系统不支持会话隔离时不可用，且没有下一步', () => {
  const setup = describeSetup({ ok: true, supported: false, enabled: false, childSessionId: 0 })
  assert.equal(setup.state, SETUP_STATE.unsupported)
  assert.equal(setup.available, false)
  assert.deepEqual(setup.next, [])
})

test('名额卡在查不到的会话上时只能重启，别的动作都不提', () => {
  const setup = describeSetup({ ok: true, supported: true, enabled: true, childSessionId: 7, enumOk: false })
  assert.equal(setup.state, SETUP_STATE.requires_reboot)
  assert.equal(setup.requiresReboot, true)
  assert.deepEqual(setup.next, ['reboot'])
  assert.match(setup.message, /重启/)
})

test('注销回包用 enumerated 字段表达同一件事', () => {
  const setup = describeSetup({ childSessionId: 7, enumerated: false })
  assert.equal(setup.state, SETUP_STATE.requires_reboot)
})

test('名额被真实会话占着时给出持有者名字，并让调用方排队或等关闭', () => {
  const setup = describeSetup({ childSessionId: 3, enumerated: true, session: { user: 'alice' } })
  assert.equal(setup.state, SETUP_STATE.occupied)
  assert.equal(setup.holder, 'alice')
  assert.deepEqual(setup.next, ['wait', 'close'])
  assert.equal(setup.available, false)
  assert.equal(setup.hint, '名额被会话 3（alice）占着，等它注销后再打开')
  assert.ok(!setup.hint.includes('waitMs'))
})

test('开关没打开时给 install，不再假装 open 能顺手开启', () => {
  const setup = describeSetup({ supported: true, enabled: false, childSessionId: 0 })
  assert.equal(setup.state, SETUP_STATE.requires_child_session)
  assert.equal(setup.available, false)
  assert.equal(setup.actionable, true)
  assert.deepEqual(setup.next, ['install'])
})

test('开关与名额都就绪时回 ready', () => {
  const setup = describeSetup({ supported: true, enabled: true, childSessionId: 0, enumOk: true })
  assert.equal(setup.state, SETUP_STATE.ready)
  assert.equal(setup.available, true)
  assert.equal(setup.actionable, false)
})

test('readSetup 转调控制工具，工具缺席时不抛', async () => {
  const ready = await readSetup({ status: async () => ({ supported: true, enabled: true, childSessionId: 0 }) })
  assert.equal(ready.state, SETUP_STATE.ready)

  const missing = await readSetup(undefined)
  assert.equal(missing.state, SETUP_STATE.unknown)
})

test('名额落在本次会话自己开的子会话上时算已打开', () => {
  const childSession = describeSetup({ childSessionId: 2, enumerated: true, session: { user: 'alice' } })
  const setup = describeReadiness({ childSession }, { currentSessionId: 2 })
  assert.equal(setup.state, SETUP_STATE.ready)
  assert.equal(setup.available, true)
  assert.deepEqual(setup.next, ['open'])
  assert.equal(setup.hint, undefined, '已打开时不带占用的说法')
})

test('别的对话的会话占着名额时照旧报占用', () => {
  const childSession = describeSetup({ childSessionId: 3, enumerated: true, session: { user: 'alice' } })
  const setup = describeReadiness({ childSession }, { currentSessionId: 2 })
  assert.equal(setup.state, SETUP_STATE.occupied)
  assert.equal(setup.available, false)
  assert.equal(typeof setup.hint, 'string')
})