// 网页驱动探测：插件只提供 CDP 端口，驱动按 browserDriver 在 PATH 里挑，挑不到就不编造命令。

import test from 'node:test'
import assert from 'node:assert/strict'
import { cdpUrl, detectDriver, driverFields } from '../lib/browser.js'

/** 只认给定的几个 exe，其余当没装 */
function pathWith(...installed) {
  const seen = []
  const probe = async (exe) => {
    seen.push(exe)
    return installed.includes(exe)
  }
  return { probe, seen }
}

test('auto 按 playwright-cli、agent-browser 的顺序挑第一个装了的', async () => {
  const { probe, seen } = pathWith('agent-browser')
  const driver = await detectDriver(9333, 'auto', probe)
  assert.deepEqual(seen, ['playwright-cli', 'agent-browser'])
  assert.equal(driver.id, 'agent-browser')
  assert.equal(driver.attachCommand, 'agent-browser connect 9333')
})

test('auto 两个都没装时不给驱动', async () => {
  const { probe } = pathWith()
  assert.equal(await detectDriver(9333, 'auto', probe), undefined)
})

test('固定驱动时只探那一个', async () => {
  const { probe, seen } = pathWith('playwright-cli')
  assert.equal(await detectDriver(9333, 'agent-browser', probe), undefined)
  assert.deepEqual(seen, ['agent-browser'])
})

test('none 不探测，也不给命令', async () => {
  const { probe, seen } = pathWith('playwright-cli')
  assert.equal(await detectDriver(9333, 'none', probe), undefined)
  assert.deepEqual(seen, [])
})

test('有驱动时回包带 cdpUrl、驱动与 attachCommand', async () => {
  const { probe } = pathWith('playwright-cli')
  const fields = await driverFields(9333, 'auto', probe)
  assert.equal(fields.channel, 'cdp')
  assert.equal(fields.cdpUrl, 'http://127.0.0.1:9333')
  assert.equal(fields.driver, 'playwright-cli')
  assert.equal(fields.attachCommand, 'playwright-cli attach --cdp=http://127.0.0.1:9333')
})

test('没驱动时只给 cdpUrl 与下一步，不编造 attachCommand', async () => {
  const { probe } = pathWith()
  const fields = await driverFields(9333, 'auto', probe)
  assert.equal(fields.cdpUrl, 'http://127.0.0.1:9333')
  assert.equal('attachCommand' in fields, false)
  assert.match(fields.driverHint, /playwright-cli 或 agent-browser/)
})

test('cdpUrl 只拼本机地址', () => {
  assert.equal(cdpUrl(9444), 'http://127.0.0.1:9444')
})
