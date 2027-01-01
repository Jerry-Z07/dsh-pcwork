// 平台门：Windows 之外不注册任何工具，但面板与 API 要能说清「目前只支持 Windows」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { collectTools, makeConfig, packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'
import { isSupportedPlatform, platformName, platformUnsupportedMessage } from '../lib/platform.js'

process.env.PCWORK_NO_STAGE = '1'

/** 临时把 process.platform 换成给定值：平台门在 apply 里读它 */
async function withPlatform(platform, run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
}

function configFor(stateDir) {
  return makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'platform-test',
  })
}

test('平台判定与文案', () => {
  assert.equal(isSupportedPlatform('win32'), true)
  assert.equal(isSupportedPlatform('darwin'), false)
  assert.equal(isSupportedPlatform('linux'), false)

  assert.equal(platformName('win32'), 'Windows')
  assert.equal(platformName('darwin'), 'macOS')
  assert.equal(platformName('linux'), 'linux')

  const message = platformUnsupportedMessage('darwin')
  assert.match(message, /只支持 Windows/)
  assert.match(message, /macOS/)
})

test('Windows 上照常注册全部工具', async (t) => {
  let dispose
  const stateDir = await makeTempDir(t, 'pcwork-platform-win-', {
    beforeCleanup: async () => { await dispose?.() },
  })
  const collected = await withPlatform('win32', () => collectTools(configFor(stateDir)))
  dispose = collected.dispose
  const { tools } = collected
  try {
    assert.equal(tools.size, 15)
    assert.equal(tools.has('pcwork_session'), true)
    assert.equal(tools.has('pcwork_apps'), true)
    assert.equal(tools.has('pcwork_setup'), false)
  } finally {
    await dispose()
    dispose = undefined
  }
})

test('非 Windows 宿主一个工具都不注册', async (t) => {
  let dispose
  const stateDir = await makeTempDir(t, 'pcwork-platform-darwin-', {
    beforeCleanup: async () => { await dispose?.() },
  })
  const collected = await withPlatform('darwin', () => collectTools(configFor(stateDir)))
  dispose = collected.dispose
  const { tools } = collected
  try {
    assert.equal(tools.size, 0)
  } finally {
    await dispose()
    dispose = undefined
  }
})
