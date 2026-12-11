// 安装前置检查：只读、可注入、给面板与工具共用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkBinaries, checkCredential, checkLauncher, parseFrameRateQuery, REQUIRED_BINARIES } from '../lib/readiness.js'
import { describeReadiness, SETUP_STATE } from '../lib/setup.js'

test('缺原生程序时先给 build，不继续谈凭据和启动器', () => {
  const setup = describeReadiness({ binaries: { ok: false, missing: ['pcwork-sidecar.exe'] } })
  assert.equal(setup.state, SETUP_STATE.binaries_missing)
  assert.deepEqual(setup.next, ['build'])
  assert.match(setup.message, /pcwork-sidecar\.exe/)
})

test('凭据缺失时给 credential，不要求用户先去装启动器', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: false, message: '找不到凭据文件' },
  })
  assert.equal(setup.state, SETUP_STATE.credential_missing)
  assert.deepEqual(setup.next, ['credential'])
})

test('env 模式的凭据缺失不给密码框入口，密码由用户写进环境变量', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: false, mode: 'env', envVar: 'PCWORK_DESKTOP_PASSWORD', message: '环境变量为空' },
  })
  assert.equal(setup.state, SETUP_STATE.credential_missing)
  assert.deepEqual(setup.next, [])
  assert.equal(setup.actionable, false)
})

test('启动器未安装时给 install，而不是把不存在路径的 --install 命令甩给用户', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true },
    launcher: { ok: false, installed: false, usable: false },
  })
  assert.equal(setup.state, SETUP_STATE.launcher_missing)
  assert.deepEqual(setup.next, ['install'])
  assert.match(setup.message, /安装并开启/)
})

test('子会话开关没开时不再假装 open 能顺手打开', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true },
    launcher: { ok: true, installed: true, usable: true },
    childSession: { state: SETUP_STATE.requires_child_session, childSessionId: 0 },
  })
  assert.equal(setup.state, SETUP_STATE.requires_child_session)
  assert.equal(setup.available, false)
  assert.deepEqual(setup.next, ['install'])
})

test('四项全绿时回 ready，并保留分项检查结果', () => {
  const checks = {
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'none' },
    launcher: { ok: true, installed: true, usable: true },
    childSession: { state: SETUP_STATE.ready, available: true, actionable: false, requiresReboot: false, childSessionId: 0, next: ['open'], message: '可以开' },
  }
  const setup = describeReadiness(checks)
  assert.equal(setup.state, SETUP_STATE.ready)
  assert.equal(setup.available, true)
  assert.deepEqual(setup.checks, checks)
})

test('passwordMode=none 时跳过启动器判定', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'none' },
    launcher: { ok: false, installed: false, usable: false, outdated: true },
    childSession: { state: SETUP_STATE.ready, available: true, actionable: false, requiresReboot: false, childSessionId: 0, next: ['open'], message: '可以开' },
  })
  assert.equal(setup.state, SETUP_STATE.ready)
})

test('checkBinaries 只认 nativeDir 下真实存在的文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-readiness-'))
  try {
    const missing = await checkBinaries({ nativeDir: dir })
    assert.equal(missing.ok, false)
    assert.equal(missing.missing.length, REQUIRED_BINARIES.length)
    for (const name of REQUIRED_BINARIES) await writeFile(join(dir, name), 'x')
    const ready = await checkBinaries({ nativeDir: dir })
    assert.equal(ready.ok, true)
    assert.deepEqual(ready.missing, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checkCredential：dpapi 看文件，env 看变量，none 直接可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-cred-'))
  const path = join(dir, 'credential.dpapi')
  try {
    assert.equal((await checkCredential({ passwordMode: 'dpapi', passwordBlobPath: path })).ok, false)
    await writeFile(path, 'cipher')
    assert.equal((await checkCredential({ passwordMode: 'dpapi', passwordBlobPath: path })).ok, true)
    process.env.PCWORK_TEST_PASSWORD = 'x'
    assert.equal((await checkCredential({ passwordMode: 'env', passwordEnvVar: 'PCWORK_TEST_PASSWORD' })).ok, true)
    delete process.env.PCWORK_TEST_PASSWORD
    assert.equal((await checkCredential({ passwordMode: 'env', passwordEnvVar: 'PCWORK_TEST_PASSWORD' })).ok, false)
    assert.equal((await checkCredential({ passwordMode: 'none' })).ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checkBinaries 分开看运行目录与安装源目录：启动器不参与 staging', async () => {
  const staged = await mkdtemp(join(tmpdir(), 'pcwork-staged-'))
  const source = await mkdtemp(join(tmpdir(), 'pcwork-source-'))
  try {
    for (const name of REQUIRED_BINARIES.filter((item) => item !== 'pcwork-launch.exe')) {
      await writeFile(join(staged, name), 'x')
    }
    await writeFile(join(source, 'pcwork-launch.exe'), 'x')
    const checks = await checkBinaries({ nativeDir: staged, sourceNativeDir: source })
    assert.equal(checks.ok, true)
    assert.equal(checks.nativeDir, staged)
    assert.equal(checks.sourceDir, source)
  } finally {
    await rm(staged, { recursive: true, force: true })
    await rm(source, { recursive: true, force: true })
  }
})

test('checkLauncher 以 --status 的结果为准，并指出包内安装源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-launcher-'))
  try {
    await writeFile(join(dir, 'pcwork-launch.exe'), 'x')
    const missing = await checkLauncher({ nativeDir: dir }, { status: async () => ({ installed: false, usable: false, error: 'ENOENT' }) })
    assert.equal(missing.ok, false)
    assert.equal(missing.installed, false)
    assert.equal(missing.hasSource, true)
    assert.match(missing.sourcePath, /pcwork-launch\.exe$/)

    const ready = await checkLauncher({ nativeDir: dir }, { status: async () => ({ installed: true, usable: true, serviceState: 'RUNNING' }) })
    assert.equal(ready.ok, true)
    assert.equal(ready.usable, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checkLauncher 把缺少 spawn 的旧服务判为不可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-launcher-caps-'))
  try {
    await writeFile(join(dir, 'pcwork-launch.exe'), 'x')
    const checks = await checkLauncher({ nativeDir: dir }, {
      status: async () => ({
        installed: true,
        usable: true,
        serviceState: 'RUNNING',
        pipe: JSON.stringify({ ok: true, caps: ['activate'] }),
      }),
    })
    assert.equal(checks.ok, false)
    assert.equal(checks.capsMissing, true)
    assert.deepEqual(checks.caps, ['activate'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checkLauncher 用哈希识别包内与已安装启动器是否一致', async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'pcwork-launcher-source-'))
  const installedDir = await mkdtemp(join(tmpdir(), 'pcwork-launcher-installed-'))
  const installedExe = join(installedDir, 'pcwork-launch.exe')
  try {
    await writeFile(join(sourceDir, 'pcwork-launch.exe'), 'new build')
    await writeFile(installedExe, 'old build')
    const status = async () => ({
      installed: true,
      usable: true,
      serviceState: 'RUNNING',
      exe: `${installedExe} (present)`,
    })
    const outdated = await checkLauncher({ nativeDir: sourceDir }, { status })
    assert.equal(outdated.outdated, true)
    assert.equal(outdated.ok, false)
    assert.notEqual(outdated.sourceHash, outdated.installedHash)

    await writeFile(installedExe, 'new build')
    const current = await checkLauncher({ nativeDir: sourceDir }, { status })
    assert.equal(current.outdated, false)
    assert.equal(current.ok, true)
    assert.equal(current.sourceHash, current.installedHash)
  } finally {
    await rm(sourceDir, { recursive: true, force: true })
    await rm(installedDir, { recursive: true, force: true })
  }
})

test('启动器可用但版本不一致时给更新入口', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'dpapi' },
    launcher: { ok: false, installed: true, usable: true, outdated: true },
  })
  assert.equal(setup.state, SETUP_STATE.launcher_outdated)
  assert.deepEqual(setup.next, ['install'])
  assert.match(setup.message, /更新启动器/)
})

test('启动器不可用且版本不一致时先报缺失，不掩盖未安装', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'dpapi' },
    launcher: { ok: false, installed: false, usable: false, outdated: true },
  })
  assert.equal(setup.state, SETUP_STATE.launcher_missing)
  assert.deepEqual(setup.next, ['install'])
  assert.match(setup.message, /未安装/)
})

test('旧服务缺 spawn 且版本不一致时仍报缺失，按能力缺失给提示', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'dpapi' },
    launcher: { ok: false, installed: true, usable: false, capsMissing: true, outdated: true },
  })
  assert.equal(setup.state, SETUP_STATE.launcher_missing)
  assert.deepEqual(setup.next, ['install'])
  assert.match(setup.message, /版本过旧/)
})

test('启动器缺 spawn 时给升级提示，而不是笼统的服务不可用', () => {
  const setup = describeReadiness({
    binaries: { ok: true, missing: [] },
    credential: { ok: true, mode: 'dpapi' },
    launcher: { ok: false, installed: true, usable: false, capsMissing: true },
  })
  assert.equal(setup.state, SETUP_STATE.launcher_missing)
  assert.match(setup.message, /版本过旧/)
})

test('reg query 的 DWORD 输出按十六进制与十进制都能读', () => {
  const hex = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\r\n    DWMFRAMEINTERVAL    REG_DWORD    0xf\r\n'
  assert.equal(parseFrameRateQuery(hex), 15)
  const decimal = '    DWMFRAMEINTERVAL    REG_DWORD    30\r\n'
  assert.equal(parseFrameRateQuery(decimal), 30)
})

test('注册表里没有这个值时解析不出数字，安装器据此补默认值', () => {
  assert.equal(parseFrameRateQuery('错误: 系统找不到指定的注册表项或值。'), undefined)
  assert.equal(parseFrameRateQuery(''), undefined)
})
