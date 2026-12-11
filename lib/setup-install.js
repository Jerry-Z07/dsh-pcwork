// 安装动作：把「缺编译产物 / 缺凭据 / 缺启动器 / 子会话没开」变成可以点一下就走完的流程。
// 所有提权都发生在这里：先复制包内启动器到 %TEMP%，再拉一次 UAC 执行 --install；
// 安装器本身会写 fEnableChildSessions 并调用 WTSEnableChildSessions。
import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdtemp, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { installLauncher, launcherDataDir, launcherExePath } from './launcher.js'
import { packageRoot } from './options.js'
import {
  LAUNCHER_SOURCE,
  checkBinaries,
  checkChildSession,
  checkCredential,
  checkLauncher
} from './readiness.js'

const execFileAsync = promisify(execFile)

/** 设置页保存密码的超时：DPAPI 加密是瞬时的，卡住只可能是 powershell 起不来 */
const SAVE_CREDENTIAL_TIMEOUT_MS = 30000

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 凭据脚本的位置：随插件包分发，不依赖当前工作目录。 */
export function credentialScriptPath() {
  return join(packageRoot, 'native', 'credential', 'store-credential.ps1')
}

/** 安装器从自己的目录找 helper；复制到临时目录时两件必须一起带过去。 */
export function installerFiles(launcherPath) {
  return {
    launcher: launcherPath,
    helper: join(dirname(launcherPath), 'pcwork-helper.exe'),
  }
}

/** passwordMode=none 时安装动作会跳过重装，但已部署的服务文件仍必须存在。 */
export async function missingInstalledLauncherFiles() {
  const files = [
    { name: 'pcwork-launch.exe', path: launcherExePath() },
    { name: 'pcwork-helper.exe', path: join(launcherDataDir(), 'bin', 'pcwork-helper.exe') },
  ]
  const missing = []
  for (const file of files) {
    if (!(await exists(file.path))) missing.push(file)
  }
  return missing
}

/**
 * 跑一次安装。返回安装后的实测结果，而不是「命令成功」。
 * @param {Record<string, unknown>} options resolveOptions 的结果
 * @param {object|undefined} ctl 子会话控制工具，可省略
 * @param {{frameRateBoost?: boolean}} [installOptions] 帧率上限开关，只有用户勾选时才传
 */
export async function runInstall(options, ctl, installOptions = {}) {
  const before = await checkBinaries(options)
  if (!before.ok) {
    const error = new Error(`缺少原生程序：${before.missing.join('、')}`)
    error.code = 'binaries_missing'
    error.checks = { binaries: before }
    throw error
  }

  const launcherBefore = await checkLauncher(options)
  const credentialBefore = await checkCredential(options)
  const childBefore = await checkChildSession(ctl)
  const launcherRequired = credentialBefore.mode !== 'none'
  const needsChild = childBefore.state === 'requires_child_session'
  // passwordMode=none 不需要服务路线，但子会话开关仍要靠安装器的提权步骤打开。
  const needsInstall = launcherBefore.ok !== true && (launcherRequired || needsChild)

  // 不重装的分支最容易漏掉被清理的 ProgramData 文件：先显式检查，给出可执行的修复命令。
  if (credentialBefore.mode === 'none' && (childBefore.state === 'ready' || childBefore.state === 'occupied')) {
    const missing = await missingInstalledLauncherFiles()
    if (missing.length > 0) {
      const paths = missing.map((file) => `${file.name}：${file.path}`).join('、')
      const repair = launcherBefore.hasSource
        ? `请以管理员身份运行 "${launcherBefore.sourcePath}" --install 重新部署启动器。`
        : `包内缺少 ${LAUNCHER_SOURCE}，先按 README「构建」生成 native/out，再重新安装。`
      const error = new Error(`已安装的启动器文件缺失（${paths}）。${repair}`)
      error.code = 'launcher_files_missing'
      error.paths = missing.map((file) => file.path)
      error.checks = { binaries: before, launcher: launcherBefore, childSession: childBefore }
      throw error
    }
  }

  let installResult
  if (needsInstall || needsChild) {
    // 一律从插件包取安装源：ProgramData 里的旧副本可能还不认识子会话开关。
    if (!launcherBefore.hasSource) {
      const error = new Error(`包内缺少 ${LAUNCHER_SOURCE}：${launcherBefore.sourcePath}`)
      error.code = 'launcher_source_missing'
      error.checks = { binaries: before, launcher: launcherBefore }
      throw error
    }
    const tempDir = await mkdtemp(join(tmpdir(), 'pcwork-install-'))
    try {
      const files = installerFiles(launcherBefore.sourcePath)
      if (!(await exists(files.helper))) {
        const error = new Error(`包内缺少 pcwork-helper.exe：${files.helper}`)
        error.code = 'launcher_source_missing'
        error.checks = { binaries: before, launcher: launcherBefore }
        throw error
      }
      const exePath = join(tempDir, LAUNCHER_SOURCE)
      await copyFile(files.launcher, exePath)
      await copyFile(files.helper, join(tempDir, 'pcwork-helper.exe'))
      installResult = await installLauncher({ exePath, frameRateBoost: installOptions.frameRateBoost === true })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }

  const [binaries, credential, launcher, childSession] = await Promise.all([
    checkBinaries(options),
    checkCredential(options),
    checkLauncher(options),
    checkChildSession(ctl),
  ])
  return {
    changed: needsInstall || needsChild,
    ...(installResult === undefined ? {} : { installResult }),
    checks: { binaries, credential, launcher, childSession },
    installLog: `%ProgramData%\\PCWork\\install-result.json`,
  }
}

/**
 * 拉起凭据收集脚本。脚本用 WinForms 密码框，必须在用户自己的桌面上弹；
 * 这里只负责把进程拉起来并把输出带回来。
 * @param {Record<string, unknown>} options
 */
export async function runCredential(options) {
  const script = credentialScriptPath()
  if (!(await exists(script))) {
    const error = new Error(`缺少凭据脚本：${script}`)
    error.code = 'credential_script_missing'
    throw error
  }
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', script,
  ]
  if (typeof options.passwordBlobPath === 'string' && options.passwordBlobPath.length > 0) {
    args.push('-Path', options.passwordBlobPath)
  }
  if (typeof options.dpapiEntropy === 'string' && options.dpapiEntropy.length > 0) {
    args.push('-Entropy', options.dpapiEntropy)
  }
  try {
    const { stdout, stderr } = await execFileAsync('powershell', args, { timeout: 180000, windowsHide: false })
    return { ok: true, script, stdout: String(stdout).trim(), stderr: String(stderr).trim() }
  } catch (error) {
    const text = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim()
    if (Number(error.code) === 1 && text === 'cancelled') {
      const cancelled = new Error('已取消设置密码')
      cancelled.code = 'credential_cancelled'
      throw cancelled
    }
    if (Number(error.code) === 1 && text === 'empty password') {
      const empty = new Error('密码为空，独立桌面打不开。Windows 默认不允许空白密码账户远程登录，先给这个账户设置密码，再回来点「设置登录密码」。')
      empty.code = 'credential_empty'
      throw empty
    }
    throw error
  }
}

/**
 * 用设置页传来的密码写 DPAPI 密文。
 * 密码只走子进程 stdin：进程参数表与命令行里都看不到明文，也不弹框。
 * 空密码与写入失败各自给一个可照做的错误码，消息里不带密码。
 * @param {Record<string, unknown>} options
 * @param {string} password 明文密码，只在本次调用内存在
 */
export async function saveCredential(options, password) {
  const script = credentialScriptPath()
  if (!(await exists(script))) {
    const error = new Error(`缺少凭据脚本：${script}`)
    error.code = 'credential_script_missing'
    throw error
  }
  if (typeof password !== 'string' || password.length === 0) {
    const empty = new Error('密码为空：先输入当前 Windows 账户的密码')
    empty.code = 'credential_empty'
    throw empty
  }
  const args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Stdin']
  if (typeof options.passwordBlobPath === 'string' && options.passwordBlobPath.length > 0) {
    args.push('-Path', options.passwordBlobPath)
  }
  if (typeof options.dpapiEntropy === 'string' && options.dpapiEntropy.length > 0) {
    args.push('-Entropy', options.dpapiEntropy)
  }

  return await new Promise((resolve, reject) => {
    const child = spawn('powershell', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      const timeout = new Error('保存密码超时：重试一次')
      timeout.code = 'credential_save_timeout'
      settle(reject, timeout)
    }, SAVE_CREDENTIAL_TIMEOUT_MS)

    // 子进程提前退出时写 stdin 会 EPIPE，忽略即可，真正的结论看退出码
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      const failed = new Error('启动凭据脚本失败：重试一次')
      failed.code = 'credential_script_failed'
      failed.cause = error
      settle(reject, failed)
    })
    child.on('close', (code) => {
      const text = `${stdout}${stderr}`.trim()
      if (code === 0) {
        settle(resolve, { ok: true })
        return
      }
      if (/empty password/.test(text)) {
        const empty = new Error('密码为空：先输入当前 Windows 账户的密码')
        empty.code = 'credential_empty'
        settle(reject, empty)
        return
      }
      const failed = new Error('写入凭据失败：确认插件包完整后重试一次')
      failed.code = 'credential_write_failed'
      settle(reject, failed)
    })
    // 密码只写进 stdin，且不追加换行
    child.stdin.end(password)
  })
}
