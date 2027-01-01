// 启动器卸载：提权边界、UAC 取消不删持久数据、免 UAC 幂等、数据白名单与暂存副本保护。
import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { launcherUninstallArgs, uninstallLauncher } from '../lib/launcher.js'
import { cleanStateDirForUninstall, runUninstall } from '../lib/launcher-uninstall.js'
import { makeTempDir } from '../test-support/temp-dir.js'
import { DesktopBackend } from '../lib/desktop.js'
import { DesktopLease } from '../lib/lease.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'

process.env.PCWORK_NO_STAGE = '1'

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function withTempProgramData(t, programData) {
  const previous = process.env.ProgramData
  process.env.ProgramData = programData
  t.after(() => {
    if (previous === undefined) delete process.env.ProgramData
    else process.env.ProgramData = previous
  })
}

async function seedStateDir(stateDir) {
  await mkdir(join(stateDir, 'chrome-profile'), { recursive: true })
  await mkdir(join(stateDir, 'recipes'), { recursive: true })
  await mkdir(join(stateDir, 'frames'), { recursive: true })
  await writeFile(join(stateDir, 'credential.dpapi'), 'secret')
  await writeFile(join(stateDir, 'chrome-profile', 'Cookies'), 'cookie')
  await writeFile(join(stateDir, 'recipes', 'r.json'), '{}')
  await writeFile(join(stateDir, 'frames', 'f.bin'), 'frame')
  await writeFile(join(stateDir, 'helper-endpoint.json'), '{}')
  await writeFile(join(stateDir, 'keep-me.txt'), 'foreign')
}

test('卸载参数与 PowerShell 提权读取真实退出码和外部结果文件', async (t) => {
  const dir = await makeTempDir(t)
  const exePath = join(dir, "pcwork-launch'copy.exe")
  const resultFile = join(dir, 'result.json')
  assert.equal(launcherUninstallArgs('C:\\a b\\result.json'), '--uninstall --result-file "C:\\a b\\result.json"')

  let scriptSeen = ''
  const result = await uninstallLauncher({
    exePath,
    resultFile,
    execImpl: async (cmd, args) => {
      assert.equal(cmd, 'powershell')
      scriptSeen = args.at(-1)
      await writeFile(resultFile, JSON.stringify({ ok: true, steps: [{ name: 'service object gone', ok: true, detail: '1060' }] }))
      return { stdout: '' }
    },
  })
  assert.equal(result.ok, true)
  assert.match(scriptSeen, /-Verb RunAs -PassThru -Wait; exit \$p\.ExitCode/)
  assert.match(scriptSeen, /pcwork-launch''copy\.exe'/)
})

test('UAC 取消与超时分别映射稳定错误码，不拿旧结果冒充成功', async () => {
  await assert.rejects(
    uninstallLauncher({
      exePath: 'C:\\temp\\pcwork-launch.exe',
      resultFile: join(tmpdir(), `missing-uninstall-${Date.now()}.json`),
      execImpl: async () => { throw Object.assign(new Error('cancelled'), { code: 1223 }) },
    }),
    (error) => error.code === 'launcher_uninstall_cancelled',
  )
  await assert.rejects(
    uninstallLauncher({
      exePath: 'C:\\temp\\pcwork-launch.exe',
      resultFile: join(tmpdir(), `missing-uninstall-timeout-${Date.now()}.json`),
      execImpl: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true }) },
    }),
    (error) => error.code === 'launcher_uninstall_pending',
  )
})

test('原生卸载未通过验证时报 incomplete 并列出失败步骤名', async (t) => {
  const dir = await makeTempDir(t)
  const resultFile = join(dir, 'result.json')
  await assert.rejects(
    uninstallLauncher({
      exePath: join(dir, 'pcwork-launch.exe'),
      resultFile,
      execImpl: async () => {
        await writeFile(resultFile, JSON.stringify({
          ok: false,
          steps: [{ name: 'data dir removed', ok: false, detail: 'locked' }],
        }))
        throw Object.assign(new Error('exit 1'), { code: 1 })
      },
    }),
    (error) => error.code === 'launcher_uninstall_incomplete' && error.message.includes('data dir removed'),
  )
})

test('服务与 ProgramData 都不在时跳过 UAC，默认保留密码和个人数据只清运行垃圾', async (t) => {
  const programData = join(await makeTempDir(t), 'ProgramData')
  await withTempProgramData(t, programData)
  const stateDir = join(await makeTempDir(t), 'state')
  await mkdir(stateDir, { recursive: true })
  await seedStateDir(stateDir)

  const result = await runUninstall(
    { stateDir, removeData: false },
    {
      queryService: async () => ({ exists: false }),
      elevatedUninstall: async () => { throw new Error('不该调用提权卸载') },
      listProcessPaths: async () => [],
    },
  )
  assert.equal(result.elevatedSkipped, true)
  assert.equal(result.nativeUninstalled, false)
  assert.equal(await exists(join(stateDir, 'credential.dpapi')), true)
  assert.equal(await exists(join(stateDir, 'chrome-profile', 'Cookies')), true)
  assert.equal(await exists(join(stateDir, 'recipes', 'r.json')), true)
  assert.equal(await exists(join(stateDir, 'frames')), false)
  assert.equal(await exists(join(stateDir, 'helper-endpoint.json')), false)
})

test('勾选 removeData 时删除白名单数据但保留 stateDir 根目录和外来文件', async (t) => {
  const root = await makeTempDir(t)
  const stateDir = join(root, 'custom-state')
  await mkdir(stateDir, { recursive: true })
  await seedStateDir(stateDir)
  await symlink(join(stateDir, 'recipes'), join(stateDir, 'chrome-profile', 'junction-test'), 'junction').catch(() => {})

  const cleaned = await cleanStateDirForUninstall(stateDir, { removeData: true })
  assert.equal(await exists(stateDir), true)
  assert.equal(await exists(join(stateDir, 'credential.dpapi')), false)
  assert.equal(await exists(join(stateDir, 'chrome-profile')), false)
  assert.equal(await exists(join(stateDir, 'recipes')), false)
  assert.equal(await exists(join(stateDir, 'keep-me.txt')), true)
  assert.ok(cleaned.preserved.includes('keep-me.txt'))
})

test('数据目录里的 junction 只删链接本身，不穿透删外部目录内容', async (t) => {
  const root = await makeTempDir(t)
  const outside = join(root, 'outside')
  const stateDir = join(root, 'state')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'keep.txt'), 'keep')
  await mkdir(stateDir, { recursive: true })
  await symlink(outside, join(stateDir, 'chrome-profile'), 'junction')

  await cleanStateDirForUninstall(stateDir, { removeData: true })
  assert.equal(await exists(join(stateDir, 'chrome-profile')), false)
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep')
})

test('提权被取消或失败时即使 removeData=true 也不删密码和个人数据', async (t) => {
  const programDataRoot = await makeTempDir(t)
  await withTempProgramData(t, programDataRoot)
  const binDir = join(programDataRoot, 'PCWork', 'bin')
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, 'pcwork-launch.exe'), 'exe')
  const stateDir = join(await makeTempDir(t), 'state')
  await mkdir(stateDir, { recursive: true })
  await seedStateDir(stateDir)

  await assert.rejects(
    runUninstall(
      { stateDir, removeData: true },
      {
        queryService: async () => ({ exists: true }),
        elevatedUninstall: async () => { throw Object.assign(new Error('取消'), { code: 'launcher_uninstall_cancelled' }) },
        listProcessPaths: async () => [],
      },
    ),
    (error) => error.code === 'launcher_uninstall_cancelled',
  )
  assert.equal(await exists(join(stateDir, 'credential.dpapi')), true)
  assert.equal(await exists(join(stateDir, 'recipes')), true)
})

test('提权卸载使用临时目录里的 exe 副本和外部结果路径，成功后清掉临时目录', async (t) => {
  const programDataRoot = await makeTempDir(t)
  await withTempProgramData(t, programDataRoot)
  const binDir = join(programDataRoot, 'PCWork', 'bin')
  await mkdir(binDir, { recursive: true })
  const sourceExe = join(binDir, 'pcwork-launch.exe')
  await writeFile(sourceExe, 'exe-bytes')
  const stateDir = join(await makeTempDir(t), 'state')
  await mkdir(stateDir, { recursive: true })

  let capturedExe
  let capturedDir
  const result = await runUninstall(
    { stateDir, removeData: true },
    {
      queryService: async () => ({ exists: true }),
      elevatedUninstall: async ({ exePath, resultFile }) => {
        capturedExe = exePath
        capturedDir = dirname(exePath)
        assert.equal(basename(exePath), 'pcwork-launch.exe')
        assert.equal(resolve(dirname(resultFile)), resolve(capturedDir))
        assert.equal(resolve(dirname(exePath)).startsWith(resolve(programDataRoot)), false)
        assert.equal(await readFile(exePath, 'utf8'), 'exe-bytes')
        const payload = { ok: true, steps: [{ name: 'service object gone', ok: true, detail: '1060' }] }
        await writeFile(resultFile, JSON.stringify(payload))
        return payload
      },
      listProcessPaths: async () => [],
    },
  )
  assert.equal(result.nativeUninstalled, true)
  assert.equal(result.ok, true)
  assert.ok(capturedExe.length > 0)
  assert.equal(await exists(capturedDir), false)
})

test('暂存副本清理不碰正在被进程使用的目录，默认模式也不碰近期副本', async (t) => {
  const root = await makeTempDir(t)
  const stagedRoot = join(root, 'dsh-pcwork')
  const busyDir = join(stagedRoot, 'bin-aaaaaaaaaaaa')
  const freshDir = join(stagedRoot, 'bin-bbbbbbbbbbbb')
  await mkdir(busyDir, { recursive: true })
  await mkdir(freshDir, { recursive: true })
  await writeFile(join(busyDir, 'pcwork-helper.exe'), 'running')
  await writeFile(join(freshDir, 'pcwork-helper.exe'), 'recent')
  const programData = join(root, 'ProgramData')
  await withTempProgramData(t, programData)

  const keepState = join(root, 'state')
  await mkdir(keepState, { recursive: true })
  await runUninstall(
    { stateDir: keepState, removeData: false },
    {
      queryService: async () => ({ exists: false }),
      stagedRoot,
      listProcessPaths: async () => [join(busyDir, 'pcwork-helper.exe')],
    },
  )
  assert.equal(await exists(join(busyDir, 'pcwork-helper.exe')), true)
  assert.equal(await exists(join(freshDir, 'pcwork-helper.exe')), true)

  await runUninstall(
    { stateDir: keepState, removeData: true },
    {
      queryService: async () => ({ exists: false }),
      stagedRoot,
      listProcessPaths: async () => [join(busyDir, 'pcwork-helper.exe')],
    },
  )
  assert.equal(await exists(busyDir), true)
  assert.equal(await exists(freshDir), false)
  assert.equal((await stat(busyDir)).isDirectory(), true)
})

test('卸载优先使用包内新启动器（支持 --result-file），而非 ProgramData 里的旧版本', async (t) => {
  const programDataRoot = await makeTempDir(t)
  await withTempProgramData(t, programDataRoot)
  const binDir = join(programDataRoot, 'PCWork', 'bin')
  const pkgDir = await makeTempDir(t)
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, 'pcwork-launch.exe'), 'old-programdata-exe')
  await writeFile(join(pkgDir, 'pcwork-launch.exe'), 'new-package-exe')
  const stateDir = join(await makeTempDir(t), 'state')
  await mkdir(stateDir, { recursive: true })

  await runUninstall(
    { stateDir, sourceNativeDir: pkgDir, removeData: false },
    {
      queryService: async () => ({ exists: true }),
      elevatedUninstall: async ({ exePath, resultFile }) => {
        assert.equal(await readFile(exePath, 'utf8'), 'new-package-exe')
        await writeFile(resultFile, JSON.stringify({ ok: true, steps: [] }))
        return { ok: true, steps: [] }
      },
      listProcessPaths: async () => [],
    },
  )
})

test('包内缺失回退 ProgramData 旧 exe 时：未写结果文件但服务与目录已消失则兼容通过，否则仍报错不删数据', async (t) => {
  const programDataRoot = await makeTempDir(t)
  await withTempProgramData(t, programDataRoot)
  const stateDir = join(await makeTempDir(t), 'state')
  await mkdir(stateDir, { recursive: true })
  await seedStateDir(stateDir)

  for (const gone of [true, false]) {
    const binDir = join(programDataRoot, 'PCWork', 'bin')
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, 'pcwork-launch.exe'), 'old-exe')
    let servicePresent = true
    const call = runUninstall(
      { stateDir, removeData: true },
      {
        queryService: async () => ({ exists: servicePresent }),
        elevatedUninstall: async () => {
          servicePresent = !gone
          if (gone) await (await import('node:fs/promises')).rm(join(programDataRoot, 'PCWork'), { recursive: true, force: true })
          throw Object.assign(new Error('旧 exe 没写 result.json'), { code: 'launcher_uninstall_incomplete' })
        },
        listProcessPaths: async () => [],
      },
    )
    if (gone) {
      const result = await call
      assert.equal(result.legacyFallback, true)
      // 兼容通过后才清数据：这里是完整成功后 removeData=true 的正常删除。
      await seedStateDir(stateDir)
    } else {
      await assert.rejects(call, (error) => error.code === 'launcher_uninstall_incomplete')
      assert.equal(await exists(join(stateDir, 'credential.dpapi')), true, '卸载未成功验证绝不删凭据')
    }
  }
})

function stubCtx() {
  return { logger: { debug() {}, info() {}, warn() {}, error() {} }, get: () => undefined }
}

test('其他存活持有者占用租约时卸载返回 desktop_busy，且不进入卸载执行', async (t) => {
  let foreign
  const root = await makeTempDir(t, 'pcwork-test-', { beforeCleanup: async () => { await foreign?.close().catch(() => {}) } })
  const leaseDir = join(root, 'state', 'lease')
  foreign = new DesktopLease({ dir: leaseDir })
  await foreign.take({ owner: 'other', ownerName: '另一个对话', hostSessionId: 's-other' })

  const options = resolveOptions(new Config({
    stateDir: join(root, 'state'),
    passwordMode: 'dpapi',
    userName: 'uninstall-test',
  }))
  const sessions = new SessionManager(stubCtx(), options)
  let uninstallCalled = false
  await assert.rejects(
    sessions.uninstallLauncher({}, {
      runUninstall: async () => { uninstallCalled = true },
      refreshSetup: async () => ({}),
    }),
    (error) => error.code === 'desktop_busy' && error.message.includes('其他会话'),
  )
  assert.equal(uninstallCalled, false)
  await sessions.dispose()
})

test('卸载期间忽略 keep 开关、结束后恢复 keep 策略且不销毁 SessionManager', async (t) => {
  const root = await makeTempDir(t)
  const options = resolveOptions(new Config({
    stateDir: join(root, 'state'),
    passwordMode: 'dpapi',
    userName: 'uninstall-test',
    keepSessionWhenClosed: true,
    keepRunWhenClosed: true,
  }))
  const commands = []
  let uninstallOptions
  const sessions = new SessionManager(stubCtx(), options, {
    run: async (cmd, args) => {
      commands.push([cmd, ...args].join(' '))
      return { stdout: '' }
    },
  })
  await sessions.uninstallLauncher({ removeData: true }, {
    runUninstall: async (opts) => {
      uninstallOptions = opts
      return { ok: true, warnings: [], steps: [] }
    },
    refreshSetup: async () => ({ checks: { launcher: { ok: false } } }),
  })
  assert.equal(uninstallOptions.removeData, true)
  assert.equal(uninstallOptions.keepRunWhenClosed, true, 'runUninstall 不读 keep 开关，显式删登录项放在提权成功后')
  assert.ok(commands.some((line) => line.startsWith('reg delete ')), 'keepRunWhenClosed=true 时卸载也应删 Run 项')

  // 恢复后普通清理重新尊重 keepRunWhenClosed：再跑 dispose 不应产生新的 reg delete。
  commands.length = 0
  await sessions.dispose()
  assert.equal(commands.some((line) => line.startsWith('reg delete ')), false)
})

test('DesktopBackend.shutdownElevated 关闭当前连接后，后续命令仍能按需懒重建', async (t) => {
  const clients = []
  let spawnCount = 0
  const backend = new DesktopBackend({
    nativeDir: join(tmpdir(), 'fake-native-no-exe'),
    desktopConnectTimeoutMs: 500,
    brokerClient: () => {
      const client = {
        connected: false,
        closed: false,
        onClose: undefined,
        async open(pipe) { client.connected = true; client.pipe = pipe },
        async request(cmd) {
          if (cmd === 'ping') return { ok: true, session: 1, il: 'Medium(8192)' }
          return { ok: true, windows: [] }
        },
        close() { client.connected = false; client.closed = true },
      }
      clients.push(client)
      return client
    },
    spawnBroker: () => {
      spawnCount += 1
      return { on() {}, unref() {}, kill() {} }
    },
  }, { info() {}, warn() {} })
  t.after(() => backend.close())

  await backend.run('uiProbe', {})
  assert.equal(clients.length, 1)
  assert.equal(backend.connected, true)

  await backend.shutdownElevated()
  assert.equal(clients[0].closed, true)
  assert.equal(backend.connected, false)

  await backend.run('uiProbe', {})
  assert.equal(spawnCount, 2)
  assert.equal(clients.length, 2)
  assert.equal(backend.connected, true)
})
