// 首次引导状态机：密码 → 安装 → 浏览器方式，老用户迁移与完成标记。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { completeOnboarding, nextOnboardingStep, onboardingStatus, readOnboardingFile } from '../lib/onboarding.js'

test('setup 状态映射到向导步骤', () => {
  assert.equal(nextOnboardingStep({ state: 'credential_missing', next: ['credential'] }), 'password')
  assert.equal(nextOnboardingStep({ state: 'launcher_missing', next: ['install'] }), 'install')
  assert.equal(nextOnboardingStep({ state: 'requires_child_session', next: ['install'] }), 'install')
  assert.equal(nextOnboardingStep({ state: 'requires_reboot', next: ['reboot'], requiresReboot: true }), 'install')
  assert.equal(nextOnboardingStep({ state: 'ready', next: ['open'] }), 'browser')
})

test('新用户未设密码时先停在 password，完成会写入选择并调用持久化', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-onboarding-'))
  const setup = { state: 'credential_missing', available: false, next: ['credential'], message: '缺密码' }
  let status = await onboardingStatus({ stateDir, setup })
  assert.equal(status.done, false)
  assert.equal(status.step, 'password')
  let persisted
  await completeOnboarding({ stateDir, browserMode: 'extension', browserExtension: 'minimax', persist: async (value) => { persisted = value } })
  assert.deepEqual(persisted, { browserMode: 'extension', browserExtension: 'minimax' })
  status = await onboardingStatus({ stateDir, setup })
  assert.equal(status.done, true)
  assert.equal(status.step, 'done')
  const file = await readOnboardingFile(stateDir)
  assert.equal(file.browserMode, 'extension')
})

test('新用户装完启动器后仍停在 browser 选择，不会被迁移逻辑当成老用户', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-onboarding-progress-'))
  const first = await onboardingStatus({ stateDir, setup: { state: 'credential_missing', next: ['credential'] } })
  assert.equal(first.step, 'password')
  const second = await onboardingStatus({ stateDir, setup: { state: 'ready', available: true, next: ['open'] } })
  assert.equal(second.done, false)
  assert.equal(second.step, 'browser')
})

test('升级前 setup 已 ready 的老用户迁移为已完成，不重复弹', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-onboarding-old-'))
  const status = await onboardingStatus({ stateDir, setup: { state: 'ready', available: true, next: ['open'] } })
  assert.equal(status.done, true)
  const saved = JSON.parse(await readFile(join(stateDir, 'onboarding.json'), 'utf8'))
  assert.equal(saved.migrated, true)
  assert.equal(saved.version, 1)
})

test('未知浏览器方式不落盘', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-onboarding-bad-'))
  await assert.rejects(() => completeOnboarding({ stateDir, browserMode: 'nope' }), /未知的浏览器方式/)
  assert.equal(await readOnboardingFile(stateDir), undefined)
})
