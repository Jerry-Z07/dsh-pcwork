// 提示牌心跳：推不上去要继续重试。以前三次失败就停表，牌面从此停在「PCWork 已断开」，
// 而会话本身还活着，用户以为桌面断了。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHud } from '../lib/hud.js'

const INTERVAL = 3000

/** 时钟从非零起步：lastOkAgoMs 用 0 表示「还没成功过」时会和真实时间撞上 */
function harness(t, impl = async (calls) => { calls.push(1) }) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 })
  const calls = []
  const logs = []
  const logger = { info: (message) => logs.push(['info', message]), warn: (message) => logs.push(['warn', message]) }
  const hud = createHud({ push: () => impl(calls), intervalMs: INTERVAL, logger })
  return { hud, calls, logs }
}

/** 等 push 的 Promise 落地；只 mock 了 setInterval 与 Date，setImmediate 还是真的 */
const flush = () => new Promise((resolve) => setImmediate(resolve))

test('开起来先推一次，之后按节拍推', async (t) => {
  const { hud, calls } = harness(t)
  await flush()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(INTERVAL)
  await flush()
  assert.equal(calls.length, 2)
  assert.deepEqual({ fails: hud.stats().fails, stalled: hud.stats().stalled }, { fails: 0, stalled: false })
  hud.stop()
})

test('推送失败后继续重试，不停表', async (t) => {
  const { hud, calls, logs } = harness(t, async (calls) => {
    calls.push(1)
    throw new Error('pipe busy')
  })
  await flush()
  for (let i = 0; i < 5; i += 1) {
    t.mock.timers.tick(INTERVAL)
    await flush()
  }
  assert.equal(calls.length, 6, '每拍都要再试一次')
  const stats = hud.stats()
  assert.equal(stats.running, true, '心跳不该被停掉')
  assert.equal(stats.fails, 6)
  assert.equal(stats.stalled, true)
  assert.equal(logs.filter(([level]) => level === 'warn').length, 1, '卡住只报一次，不刷日志')
  hud.stop()
})

test('推送恢复后清零，并记一条恢复', async (t) => {
  let broken = true
  const { hud, logs } = harness(t, async () => {
    if (broken) throw new Error('pipe busy')
  })
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  assert.equal(hud.stats().stalled, true)
  broken = false
  t.mock.timers.tick(INTERVAL)
  await flush()
  const stats = hud.stats()
  assert.equal(stats.fails, 0)
  assert.equal(stats.stalled, false)
  assert.equal(stats.lastOkAgoMs, 0)
  assert.equal(logs.filter(([level]) => level === 'info').length, 1)
  hud.stop()
})

test('没有可推的东西时不算成功，也不算失败', async (t) => {
  const { hud, calls } = harness(t, async (calls) => {
    calls.push(1)
    return 'skip'
  })
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  const stats = hud.stats()
  assert.equal(calls.length, 2)
  assert.equal(stats.fails, 0)
  assert.equal(stats.stalled, false)
  assert.equal(stats.lastOkAgoMs, undefined, '一次都没推上去过，就不该报「刚推过」')
  hud.stop()
})

test('上一拍还没回来时不叠加推送', async (t) => {
  let release
  const { hud, calls } = harness(t, async (calls) => {
    calls.push(1)
    await new Promise((resolve) => { release = resolve })
  })
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  assert.equal(calls.length, 1)
  release()
  await flush()
  t.mock.timers.tick(INTERVAL)
  await flush()
  assert.equal(calls.length, 2)
  hud.stop()
})

test('kick 立刻推一次，短时间内不重复推', async (t) => {
  const { hud, calls } = harness(t)
  await flush()
  assert.equal(calls.length, 1)
  hud.kick()
  await flush()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1000)
  hud.kick()
  await flush()
  assert.equal(calls.length, 2)
  hud.stop()
})

test('stop 之后不再推', async (t) => {
  const { hud, calls } = harness(t)
  await flush()
  hud.stop()
  t.mock.timers.tick(INTERVAL * 3)
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(hud.stats().running, false)
})
