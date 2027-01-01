// 安装动作的边界：缺编译产物时不进入提权流程，凭据脚本位置不依赖当前工作目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUIRED_BINARIES } from '../lib/readiness.js'
import { launcherInstallArgs } from '../lib/launcher.js'
import {
  credentialScriptPath,
  installerFiles,
  missingInstalledLauncherFiles,
  runInstall,
} from '../lib/setup-install.js'
import { makeTempDir } from '../test-support/temp-dir.js'

const childReady = {
  status: async () => ({ supported: true, enabled: true, childSessionId: 0, enumOk: true }),
}

async function makeNativeDir(t) {
  const dir = await makeTempDir(t, 'pcwork-install-')
  await Promise.all(REQUIRED_BINARIES.map((name) => writeFile(join(dir, name), 'x')))
  return dir
}

async function withProgramData(t, run) {
  const dir = await makeTempDir(t, 'pcwork-programdata-')
  const previous = process.env.ProgramData
  process.env.ProgramData = dir
  try {
    return await run(dir)
  } finally {
    if (previous === undefined) delete process.env.ProgramData
    else process.env.ProgramData = previous
  }
}

test('缺原生程序时直接回 binaries_missing，不去拉 UAC', async (t) => {
  const dir = await makeTempDir(t, 'pcwork-install-')
  await assert.rejects(
    runInstall({ nativeDir: dir }),
    (error) => error.code === 'binaries_missing' && error.checks.binaries.missing.length > 0,
  )
})

test('passwordMode=none 且子会话已打开时，已安装的启动器文件缺失要报可操作的错误', async (t) => {
  const nativeDir = await makeNativeDir(t)
  await withProgramData(t, async () => {
    await assert.rejects(
      runInstall({ nativeDir, passwordMode: 'none' }, childReady),
      (error) => error.code === 'launcher_files_missing'
        && error.paths.length === 2
        && error.message.includes('--install'),
    )
  })
})

test('passwordMode=none 且子会话已打开时，已安装文件齐全不重复安装', async (t) => {
  const nativeDir = await makeNativeDir(t)
  await withProgramData(t, async (programData) => {
    const binDir = join(programData, 'PCWork', 'bin')
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, 'pcwork-launch.exe'), 'x')
    await writeFile(join(binDir, 'pcwork-helper.exe'), 'x')
    assert.deepEqual(await missingInstalledLauncherFiles(), [])

    const result = await runInstall({ nativeDir, passwordMode: 'none' }, childReady)
    assert.equal(result.changed, false)
    assert.equal(result.checks.childSession.state, 'ready')
  })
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

test('帧率上限只在勾选后才进安装参数', () => {
  assert.equal(launcherInstallArgs(true), '--install --frame-rate-boost')
  assert.equal(launcherInstallArgs(false), '--install')
  assert.equal(launcherInstallArgs(undefined), '--install')
})
