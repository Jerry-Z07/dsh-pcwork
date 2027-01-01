// 主桌面「先问一次再动键鼠」：闸门放在后端，第一段操作要用户点头，同段内滑动续期。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createActionBus } from '../lib/action-bus.js'
import { DesktopBackend } from '../lib/desktop.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

/** 后端只用到 nativeDir；闸门在起 broker 之前就判，所以这条路径不会真的拉起进程。 */
function backend(t) {
  let instance
  const nativeDir = makeTempDirSync(t, 'pcwork-takeover-', { beforeCleanup: async () => { instance?.close() } })
  instance = new DesktopBackend({ nativeDir }, undefined)
  return instance
}

test('第一次动键鼠没带 allowTakeover：回 needs_confirmation 并给一句可读文本', async (t) => {
  await assert.rejects(
    () => backend(t).run('click', { x: 10, y: 10 }),
    (error) => error.code === 'needs_confirmation'
      && /ask|问/.test(error.message)
      && error.risk?.category === 'takeover',
  )
})

test('带 allowTakeover 就放行，后面同一段里不带也不再问', async (t) => {
  const instance = backend(t)
  // 放行后因为还没有租约而失败，但原因已经不是 needs_confirmation
  await assert.rejects(
    () => instance.run('click', { x: 10, y: 10, allowTakeover: true }),
    (error) => error.code !== 'needs_confirmation',
  )
  await assert.rejects(
    () => instance.run('click', { x: 10, y: 10 }),
    (error) => error.code !== 'needs_confirmation',
  )
})

test('只读动作不过这道闸', async (t) => {
  const instance = backend(t)
  await assert.rejects(
    () => instance.run('uiTree', {}),
    (error) => error.code !== 'needs_confirmation',
  )
})

test('总线把 needs_confirmation 与 risk 一起透给模型', async () => {
  const error = Object.assign(new Error('要在主桌面上动键鼠，先问用户'), {
    code: 'needs_confirmation',
    risk: { category: 'takeover', matched: ['动键鼠'] },
  })
  const bus = createActionBus({
    backends: {
      main: {
        label: 'main',
        supports: () => true,
        isStale: () => false,
        observe: () => 'main-1-0-0',
        async run() { throw error },
      },
    },
    defaultDeadlineMs: 200,
  })
  const result = await bus.dispatch({ desktop: 'main', command: 'click', params: { x: 1, y: 1 } })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'needs_confirmation')
  assert.equal(result.risk.category, 'takeover')
  assert.match(result.detail, /动键鼠/)
})
