// 启动器卸载的用户态收尾：原生层卸载成功后，按明确归属清理用户态残留。
// 不碰其他 profile 共享或正在运行的暂存二进制，也不清空 stateDir 根目录。
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdtemp, readdir, readFile, rm, stat, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { launcherDataDir, launcherExePath, uninstallLauncher } from './launcher.js'

const execFileAsync = promisify(execFile)

// 暂存目录可能被别的 DSH 会话共用：只清 bin-<hash> 子目录，且确认没有进程在里面运行。
const STAGED_BIN_DIR = /^bin-[0-9a-f]{12}$/
const STAGED_STALE_MS = 24 * 60 * 60 * 1000

const RUNTIME_JUNK_ENTRIES = ['frames', 'input-relay']
const DATA_ENTRIES = [
  'credential.dpapi',
  'chrome-profile',
  'chrome-profile-main',
  'logs',
  'snapshots',
  'exec',
  'recipes',
  'secure-desktop',
  'browser-ext',
  'lease',
  'metrics.jsonl',
  'browsers.json',
  'onboarding.json',
]
const ROOT_JUNK_FILE = /^helper-endpoint.*\.json$|^helper-pipe\.txt$/
const DATA_FILE = /^metrics\.jsonl(\.\d+)?$|^helper-.+\.cmd$/

function errorWithCode(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, extra)
  return error
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export function launcherStagedRoot() {
  const local = process.env.LOCALAPPDATA
  return join(local && local.length > 0 ? local : join(homedir(), 'AppData', 'Local'), 'dsh-pcwork')
}

async function defaultQueryService() {
  try {
    await execFileAsync('sc.exe', ['query', 'pcwork-launch'], { timeout: 10000, windowsHide: true })
    return { exists: true }
  } catch (error) {
    if (error.code === 1060 || String(error.stdout ?? '').includes('1060')) return { exists: false }
    throw error
  }
}

async function defaultListProcessPaths() {
  const { stdout } = await execFileAsync('powershell', [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }',
  ], { timeout: 15000, windowsHide: true })
  return String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

/** 删 stateDir 下已知归属的子项：只删常量白名单，根目录和清单外文件保留。 */
export async function cleanStateDirForUninstall(stateDir, { removeData = false } = {}) {
  const root = resolve(stateDir)
  const removed = []
  const warnings = []
  const removedNames = new Set(removeData ? [...RUNTIME_JUNK_ENTRIES, ...DATA_ENTRIES] : RUNTIME_JUNK_ENTRIES)
  const matchFile = (name) => ROOT_JUNK_FILE.test(name) || (removeData && DATA_FILE.test(name))
  let entries = []
  try {
    entries = await readdir(root)
  } catch (error) {
    if (error.code !== 'ENOENT') warnings.push(`读取数据目录失败：${error.message}`)
    return { removed, warnings, preserved: [] }
  }
  const targets = entries.filter((name) => removedNames.has(name) || matchFile(name))
  for (const name of targets) {
    const target = resolve(root, name)
    const rel = relative(root, target)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      warnings.push(`跳过越界路径：${name}`)
      continue
    }
    try {
      const info = await lstat(target)
      if (info.isSymbolicLink()) await unlink(target)
      else await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      removed.push(name)
    } catch (error) {
      warnings.push(`数据项没删掉（${name}）：${error.message}`)
    }
  }
  const preserved = entries.filter((name) => !targets.includes(name))
  return { removed, warnings, preserved }
}

async function cleanStagedBinaries(root, { removeData, listProcessPaths, now }, result) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error.code !== 'ENOENT') result.warnings.push(`读取暂存目录失败：${error.message}`)
    return
  }
  const binDirs = entries.filter((entry) => entry.isDirectory() && STAGED_BIN_DIR.test(entry.name)).map((entry) => entry.name)
  if (binDirs.length === 0) return
  let processPaths
  try {
    processPaths = await listProcessPaths()
  } catch {
    processPaths = null
  }
  if (!Array.isArray(processPaths)) {
    result.skipped.push({ path: root, reason: '无法确认运行中的进程路径，暂存副本全部保留' })
    return
  }
  for (const name of binDirs) {
    const dir = join(root, name)
    const prefix = `${resolve(dir).toLowerCase()}${sep}`
    const inUse = processPaths.some((p) => typeof p === 'string' && resolve(p).toLowerCase().startsWith(prefix))
    let age = Infinity
    try { age = now - (await stat(dir)).mtimeMs } catch { continue }
    if (inUse || (!removeData && age < STAGED_STALE_MS)) {
      result.skipped.push({ path: dir, reason: inUse ? '正在被进程使用' : '近期仍在使用' })
      continue
    }
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    } catch (error) {
      result.warnings.push(`暂存副本没删掉（${name}）：${error.message}`)
    }
  }
}

/**
 * 卸载启动器与系统级挂载。调用方必须先关闭本插件的活动会话并处理外部占用。
 * 不变式：提权卸载失败/取消/超时时，绝不删除密码或个人数据等持久文件。
 */
export async function runUninstall(options = {}, deps = {}) {
  if (typeof options.stateDir !== 'string' || options.stateDir.length === 0) {
    throw errorWithCode('launcher_uninstall_invalid_args', '卸载启动器缺少 stateDir')
  }
  const removeData = options.removeData === true
  const queryService = deps.queryService ?? defaultQueryService
  const elevatedUninstall = deps.elevatedUninstall ?? uninstallLauncher
  const result = {
    ok: true,
    nativeUninstalled: false,
    elevatedSkipped: false,
    steps: [],
    warnings: [],
    skipped: [],
    removedData: removeData,
  }

  const dataDir = launcherDataDir()
  const service = await queryService()
  const dataDirExists = await exists(dataDir)
  if (!service.exists && !dataDirExists) {
    result.elevatedSkipped = true
    result.steps.push({ name: 'launcher service', ok: true, detail: 'not installed' })
  } else {
    const candidates = [
      typeof options.sourceNativeDir === 'string' && options.sourceNativeDir.length > 0 ? join(options.sourceNativeDir, 'pcwork-launch.exe') : undefined,
      typeof options.nativeDir === 'string' && options.nativeDir.length > 0 ? join(options.nativeDir, 'pcwork-launch.exe') : undefined,
      launcherExePath(),
    ].filter(Boolean)
    let sourceExe
    for (const candidate of candidates) {
      if (await exists(candidate)) { sourceExe = candidate; break }
    }
    if (sourceExe === undefined) {
      throw errorWithCode('launcher_source_missing', `找不到可用于卸载的 pcwork-launch.exe：${candidates.join('、')}`)
    }
    const tempDir = await mkdtemp(join(tmpdir(), 'pcwork-uninstall-'))
    const tempExe = join(tempDir, 'pcwork-launch.exe')
    const resultFile = join(tempDir, 'result.json')
    const isLegacyFallback = resolve(sourceExe) === resolve(launcherExePath())
    try {
      await copyFile(sourceExe, tempExe)
      const nativeResult = await elevatedUninstall({ exePath: tempExe, resultFile })
      if (Array.isArray(nativeResult?.steps)) result.steps.push(...nativeResult.steps)
    } catch (error) {
      // 兜底只有 ProgramData 里的旧 exe 时，它可能还不认识 --result-file：删完不写结果文件。
      // 这时用独立的服务查询和目录检查核实，确实卸干净了就不误报失败，也绝不删持久数据。
      if (isLegacyFallback && error.code === 'launcher_uninstall_incomplete' && error.result === undefined) {
        const afterService = await queryService()
        if (!afterService.exists && !(await exists(dataDir))) {
          result.legacyFallback = true
          result.steps.push({ name: 'legacy launcher uninstalled', ok: true, detail: 'verified service and data dir gone' })
        } else {
          throw error
        }
      } else {
      if (!error.nativeSteps) {
        const partial = await readFile(resultFile, 'utf8').then((text) => JSON.parse(text)).catch(() => undefined)
        if (Array.isArray(partial?.steps)) error.nativeSteps = partial.steps
      }
      throw error
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {})
    }
    result.nativeUninstalled = true
  }

  await cleanStagedBinaries(deps.stagedRoot ?? launcherStagedRoot(), {
    removeData,
    listProcessPaths: deps.listProcessPaths ?? defaultListProcessPaths,
    now: typeof deps.now === 'function' ? deps.now() : Date.now(),
  }, result)
  const cleaned = await cleanStateDirForUninstall(options.stateDir, { removeData })
  result.removedEntries = cleaned.removed
  result.preservedEntries = cleaned.preserved
  result.warnings.push(...cleaned.warnings)
  return result
}
