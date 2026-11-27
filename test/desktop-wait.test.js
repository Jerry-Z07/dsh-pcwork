// 等用户点按钮的轮询：三分支（继续 / 收工 / 超时）与开场的失败透传。
// 用假客户端跑，不碰真 broker。
import test from 'node:test'
import assert from 'node:assert/strict'
import { oneLineReason, waitForUserClick } from '../lib/desktop.js'

/** 按剧本依次回包的假客户端，命令名记下来供断言。 */
function fakeClient(replies) {
  const calls = []
  const queue = [...replies]
  return {
    calls,
    async request(command, extra) {
      calls.push({ command, extra })
      const next = queue.shift()
      if (next === undefined) throw new Error(`剧本用完：${command}`)
      return typeof next === 'function' ? next(command, extra) : next
    },
  }
}

test('用户点继续就回 resumed，并且只在开场问一次 wait', async () => {
  const client = fakeClient([
    { ok: true, waiting: true },
    { ok: true, click: null },
    { ok: true, click: null },
    { ok: true, click: 'resume' },
  ])
  const result = await waitForUserClick({
    hwnd: 42, request: client.request, timeoutMs: 5000, sleep: async () => {},
  })
  assert.equal(result.state, 'resumed')
  assert.equal(client.calls[0].command, 'wait')
  assert.equal(client.calls[0].extra.hwnd, 42)
  assert.equal(client.calls.filter((call) => call.command === 'waitpoll').length, 3)
})

test('用户点收工就回 stopped', async () => {
  const client = fakeClient([{ ok: true }, { ok: true, click: 'stop' }])
  const result = await waitForUserClick({ hwnd: 7, request: client.request, sleep: async () => {} })
  assert.equal(result.state, 'stopped')
})

test('一直没有用户点就按 deadline 超时，不会无限轮询', async () => {
  let clock = 0
  const client = fakeClient([
    { ok: true },
    ...Array.from({ length: 20 }, () => ({ ok: true, click: null })),
  ])
  const result = await waitForUserClick({
    hwnd: 9,
    request: client.request,
    timeoutMs: 1000,
    pollMs: 250,
    now: () => clock,
    sleep: async (ms) => { clock += ms },
  })
  assert.equal(result.state, 'timeout')
  assert.equal(result.timeoutMs, 1000)
  assert.equal(client.calls.filter((call) => call.command === 'waitpoll').length, 5)
})

test('请求文案原样交给 broker，没填时就不带这个字段', async () => {
  const asked = fakeClient([{ ok: true }, { ok: true, click: 'stop' }])
  await waitForUserClick({
    hwnd: 5, reason: '请登录', request: asked.request, sleep: async () => {},
  })
  assert.equal(asked.calls[0].extra.reason, '请登录')

  const silent = fakeClient([{ ok: true }, { ok: true, click: 'stop' }])
  await waitForUserClick({ hwnd: 5, request: silent.request, sleep: async () => {} })
  assert.equal(silent.calls[0].extra.reason, undefined)
})

test('请求文案先收成一行并截断，牌子只显示前 24 字', () => {
  assert.equal(oneLineReason('  请登录  '), '请登录')
  assert.equal(oneLineReason('请先\r\n打开\t设置   面板'), '请先 打开 设置 面板')
  assert.equal(oneLineReason(undefined), '')
  assert.equal(oneLineReason(42), '')
  const long = oneLineReason('很长的说明。'.repeat(100))
  assert.ok(long.length <= 200, `管道里不该带整段话，实际 ${long.length} 字`)
  assert.ok(!long.includes('\n'))
})

test('窗口不在了：开场就失败，原因是 stale', async () => {
  const client = fakeClient([{ ok: false, reason: 'stale', detail: '窗口已经不在了' }])
  await assert.rejects(
    () => waitForUserClick({ hwnd: 3, request: client.request, sleep: async () => {} }),
    (error) => error.code === 'stale' && /窗口已经不在了/.test(error.message),
  )
})
