// 安装动作的边界：缺编译产物时不进入提权流程，凭据脚本位置不依赖当前工作目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { credentialScriptPath, installerFiles, runInstall } from '../lib/setup-install.js'

test('缺原生程序时直接回 binaries_missing，不去拉 UAC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-install-'))
  try {
    await assert.rejects(
      runInstall({ nativeDir: dir }),
      (error) => error.code === 'binaries_missing' && error.checks.binaries.missing.length > 0,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('凭据脚本从插件包定位，不依赖 cwd', () => {
  assert.match(credentialScriptPath(), /native[\\/]credential[\\/]store-credential\.ps1$/)
})

test('安装器的临时目录同时带 launcher 与 helper', () => {
  const dir = join(tmpdir(), 'pcwork-installer')
  const files = installerFiles(join(dir, 'pcwork-launch.exe'))
  assert.equal(files.launcher, join(dir, 'pcwork-launch.exe'))
  assert.equal(files.helper, join(dir, 'pcwork-helper.exe'))
})
