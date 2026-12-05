// 安装前置只读检查：把「缺什么」从散落的首启报错里提出来，供 setup 与安装动作共用。
// 这里只读磁盘、凭据文件与启动器状态，不做任何修改；修改只在 lib/setup-install.js 里发生。
import { createHash } from 'node:crypto'
import { access, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { launcherStatus } from './launcher.js'
import { STAGED } from './native-stage.js'
import { readSetup } from './setup.js'

/** 安装启动器需要包内的源文件；它不在 staging 列表里，必须单独检查。 */
export const LAUNCHER_SOURCE = 'pcwork-launch.exe'

/** 安装后独立桌面要跑的全套原生程序。 */
export const REQUIRED_BINARIES = [...STAGED, LAUNCHER_SOURCE]

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 从 `--status` 的 pipe 行读能力列表；老版本没有这一行时返回 undefined，不据此判死。 */
function launcherCapsOf(status) {
  try {
    const pipe = JSON.parse(String(status?.pipe ?? ''))
    return Array.isArray(pipe.caps) ? pipe.caps : undefined
  } catch {
    return undefined
  }
}

/** 已安装启动器的路径；`--status` 会在路径后附加 ` (present)` 或 ` (missing)`。 */
function launcherExeOf(status) {
  const raw = typeof status?.exe === 'string' ? status.exe : ''
  return raw.replace(/\s+\((?:present|missing)\)\s*$/, '')
}

async function fileHash(path) {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * 检查 native/out 下是否齐全。
 * @param {Record<string, unknown>} options resolveOptions 的结果
 * @returns {Promise<{ok: boolean, missing: string[], expected: string[], nativeDir: string}>}
 */
export async function checkBinaries(options) {
  const nativeDir = String(options.nativeDir)
  const sourceDir = String(options.sourceNativeDir ?? options.nativeDir)
  const missing = []
  for (const name of STAGED) {
    if (!(await exists(join(nativeDir, name)))) missing.push(name)
  }
  if (!(await exists(join(sourceDir, LAUNCHER_SOURCE)))) missing.push(LAUNCHER_SOURCE)
  return { ok: missing.length === 0, missing, expected: [...REQUIRED_BINARIES], nativeDir, sourceDir }
}

/**
 * 检查凭据通道。passwordMode=none 时天然可用；env 模式只看变量是否有值，不读明文。
 * @param {Record<string, unknown>} options
 * @returns {Promise<{ok: boolean, mode: string, path?: string, envVar?: string, message: string}>}
 */
export async function checkCredential(options) {
  const mode = String(options.passwordMode ?? 'dpapi')
  if (mode === 'none') {
    return { ok: true, mode, message: 'passwordMode=none：不读取密码，只用于本机调试' }
  }
  if (mode === 'env') {
    const envVar = String(options.passwordEnvVar ?? '')
    const value = envVar === '' ? '' : (process.env[envVar] ?? '')
    return {
      ok: value.length > 0,
      mode,
      envVar,
      message: value.length > 0
        ? `从环境变量 ${envVar} 读取密码`
        : `环境变量 ${envVar} 为空：设置后再打开独立桌面`,
    }
  }
  const path = String(options.passwordBlobPath)
  let size = 0
  try {
    size = (await stat(path)).size
  } catch {
    return { ok: false, mode, path, message: `找不到凭据文件 ${path}：在 PCWork 面板点「设置登录密码」生成` }
  }
  if (size === 0) {
    return { ok: false, mode, path, message: `凭据文件 ${path} 是空的：删掉后在 PCWork 面板重新点「设置登录密码」` }
  }
  return { ok: true, mode, path, message: `凭据文件已就绪（${size} 字节）` }
}

/**
 * 检查启动器服务与包内安装源。`sourcePath` 指向可直接提权执行的 exe。
 * 已安装副本与包内副本的哈希不一致时标记 `outdated`，安装动作据此重新部署。
 * @param {Record<string, unknown>} options
 * @returns {Promise<{ok: boolean, installed: boolean, usable: boolean, outdated: boolean, serviceState?: string, exitCode?: number, sourcePath: string, hasSource: boolean, sourceHash?: string, installedHash?: string, status?: object, error?: string}>}
 */
export async function checkLauncher(options, { status: readStatus = launcherStatus } = {}) {
  const sourcePath = join(String(options.sourceNativeDir ?? options.nativeDir), LAUNCHER_SOURCE)
  const hasSource = await exists(sourcePath)
  const status = await readStatus()
  const caps = launcherCapsOf(status)
  const capsMissing = caps !== undefined && !caps.includes('spawn')
  const usable = status?.installed === true && status?.usable === true && !capsMissing
  const installedExe = launcherExeOf(status)
  const sourceHash = hasSource ? await fileHash(sourcePath) : undefined
  const installedHash = status?.installed === true && installedExe.length > 0 ? await fileHash(installedExe) : undefined
  const outdated = sourceHash !== undefined && installedHash !== undefined && sourceHash !== installedHash
  const summary = status === undefined
    ? undefined
    : { usable: status.usable, installed: status.installed, serviceState: status.serviceState, exitCode: status.exitCode, exe: status.exe, pipe: status.pipe }
  return {
    ok: usable && !outdated,
    installed: status?.installed === true,
    usable,
    outdated,
    ...(caps === undefined ? {} : { caps }),
    ...(capsMissing ? { capsMissing: true } : {}),
    ...(sourceHash === undefined ? {} : { sourceHash }),
    ...(installedHash === undefined ? {} : { installedHash }),
    ...(status?.serviceState === undefined ? {} : { serviceState: status.serviceState }),
    ...(status?.exitCode === undefined ? {} : { exitCode: status.exitCode }),
    sourcePath,
    hasSource,
    ...(summary === undefined ? {} : { status: summary }),
    ...(status?.error === undefined ? {} : { error: status.error }),
  }
}

/**
 * 检查子会话开关与名额。直接复用 lib/setup.js 的状态机。
 * @param {object|undefined} ctl lib/child-session.js 的 ChildSessionCtl
 */
export async function checkChildSession(ctl) {
  return await readSetup(ctl)
}
