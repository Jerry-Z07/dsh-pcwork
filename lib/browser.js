// 浏览器通道：在子会话里起一个带调试端口的独立 Chromium，页面操作交给宿主侧的 CDP 驱动。
// 目的不是「更快地截取画面」，而是把「看页面 → 决定点哪 → 点」这三步压成一次脚本调用：
// 结构化引用（role/label/text）不依赖像素，所以整段流程可以一次推理跑完。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { quoteArg } from './options.js'

const run = promisify(execFile)

/** 候选安装位置：Chrome 优先，Edge 次之（同为 Chromium，CDP 协议一致） */
const CANDIDATE_BROWSERS = [
  ['ProgramFiles', 'Google', 'Chrome', 'Application', 'chrome.exe'],
  ['ProgramFiles(x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'],
  ['LOCALAPPDATA', 'Google', 'Chrome', 'Application', 'chrome.exe'],
  ['ProgramFiles', 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['ProgramFiles(x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
]

/** 显式配置优先；没配就按安装目录探测，探测不到返回 undefined */
export function detectBrowserExe(explicit) {
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  for (const [env, ...segments] of CANDIDATE_BROWSERS) {
    const base = process.env[env]
    if (base === undefined || base.length === 0) continue
    const candidate = join(base, ...segments)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * launch 参数。几条是硬要求：
 * - --user-data-dir 必须独立：同一用户跨会话共享 %USERPROFILE%，不指定时 Chrome 单例
 *   会把新窗口交回主桌面那一份，子会话的隔离当场破掉；
 * - --remote-debugging-address 显式绑 loopback：调试端口不给局域网开口子。
 */
export function browserLaunchArgs(options, url, launch = {}) {
  const argv = [
    `--remote-debugging-port=${launch.port ?? options.browserDebugPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${launch.profileDir ?? options.browserProfileDir}`,
  ]
  // 桌面尺寸配 0 表示跟随控制台，窗口大小交给浏览器自己定；显式给了窗口尺寸就以它为准
  const size = launch.windowSize ?? [options.desktopWidth, options.desktopHeight]
  if (size[0] > 0 && size[1] > 0) argv.push(`--window-size=${size[0]},${size[1]}`)
  if (launch.headless === true) argv.push('--headless=new')
  if (typeof launch.proxy === 'string' && launch.proxy.length > 0) {
    argv.push(`--proxy-server=${launch.proxy}`)
    // 不给 bypass 时 loopback 也会被代理吃掉，本地页面直接 502
    argv.push(`--proxy-bypass-list=${launch.proxyBypass ?? '127.0.0.1;localhost;<local>'}`)
  }
  argv.push('--no-first-run', '--no-default-browser-check')
  if (typeof url === 'string' && url.length > 0) argv.push(url)
  return argv
}

/**
 * 下载目录写进 profile 的 Preferences：Chromium 没有命令行开关能定下载目录，
 * 只能改这份 JSON。已有文件要合并，别把上一次留下的设置整份抹掉。
 */
export async function writeDownloadPrefs(profileDir, downloadDir) {
  const dir = join(profileDir, 'Default')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'Preferences')
  let prefs = {}
  try {
    prefs = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    prefs = {}
  }
  if (prefs === null || typeof prefs !== 'object') prefs = {}
  prefs.download = { ...(prefs.download ?? {}), default_directory: downloadDir, prompt_for_download: false }
  await writeFile(file, JSON.stringify(prefs), 'utf8')
  return file
}

/** helper 的 launch 只吃一条命令行字符串，这里按 Windows 引号规则拼 */
export function joinCommandLine(argv) {
  return argv.map(quoteArg).join(' ')
}

/** CDP 地址：驱动只认这个，端口按实例给 */
export function cdpUrl(port) {
  return `http://127.0.0.1:${port}`
}

export function cdpVersionUrl(port) {
  return `${cdpUrl(port)}/json/version`
}

/**
 * 浏览器驱动：插件只提供 CDP 端口，页面操作交给宿主侧能用的 CLI。
 * 数组顺序就是 auto 的偏好顺序，attach 是该 CLI 接上已开浏览器的命令形状。
 */
const DRIVERS = [
  {
    id: 'playwright-cli',
    exe: 'playwright-cli',
    attach: (port) => `playwright-cli attach --cdp=${cdpUrl(port)}`,
    attachNote: 'attach 只负责连接，后续命令用 playwright-cli -s=<session> 执行，结束时用 playwright-cli detach 断开；只用 pcwork_snapshot 与 pcwork_input 完成像素操作时不需要 attachCommand',
  },
  {
    id: 'agent-browser',
    exe: 'agent-browser',
    attach: (port) => `agent-browser connect ${port}`,
    attachNote: 'connect 只负责连接，后续命令按 agent-browser 的会话用法执行，结束时断开连接；只用 pcwork_snapshot 与 pcwork_input 完成像素操作时不需要 attachCommand',
  },
]

/** 在 PATH 里找可执行文件 */
async function onPath(exe) {
  try {
    await run('where', [exe], { windowsHide: true })
    return true
  } catch {
    return false
  }
}

/**
 * 挑一个驱动并给出接管命令。auto 按 DRIVERS 顺序探测，指定驱动时只认那一个，none 不探测。
 * @param {number} port
 * @param {'auto'|'playwright-cli'|'agent-browser'|'none'} [preference]
 * @param {(exe: string) => Promise<boolean>} [probe]
 * @returns {Promise<{id: string, attachCommand: string, attachNote: string} | undefined>}
 */
export async function detectDriver(port, preference = 'auto', probe = onPath) {
  if (preference === 'none') return undefined
  const candidates = preference === 'auto' ? DRIVERS : DRIVERS.filter((driver) => driver.id === preference)
  for (const driver of candidates) {
    if (await probe(driver.exe)) return { id: driver.id, attachCommand: driver.attach(port), attachNote: driver.attachNote }
  }
  return undefined
}

/** open 与 status 共用的驱动字段：没有驱动时只给 cdpUrl 和下一步 */
export async function driverFields(port, preference = 'auto', probe = onPath) {
  const driver = await detectDriver(port, preference, probe)
  const base = { channel: 'cdp', cdpUrl: cdpUrl(port) }
  if (driver !== undefined) return { ...base, driver: driver.id, attachCommand: driver.attachCommand, attachNote: driver.attachNote }
  const hint = preference === 'none'
    ? 'browserDriver=none：按 cdpUrl 接任意 CDP 客户端'
    : preference === 'auto'
      ? '没找到 playwright-cli 或 agent-browser：装一个，或按 cdpUrl 接任意 CDP 客户端'
      : `没找到 ${preference}：装一个，或把 browserDriver 改成 auto`
  return { ...base, driverHint: hint }
}

/** 端口就绪探测：loopback 跨 Windows 会话可达，所以宿主能直接问子会话里的浏览器 */
export async function probeCdp(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      const response = await fetch(cdpVersionUrl(port), { signal: AbortSignal.timeout(2000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const version = await response.json()
      if (version?.webSocketDebuggerUrl === undefined) throw new Error('响应里没有 webSocketDebuggerUrl')
      return version
    } catch (error) {
      lastError = error
      if (Date.now() >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  throw new Error(`CDP 端口 ${port} 在 ${timeoutMs}ms 内没有就绪：${lastError?.message ?? 'unknown'}`)
}

/** 端口是否还有东西在听（用来发现上一轮没关干净的浏览器） */
export async function portAlive(port) {
  try {
    await fetch(cdpVersionUrl(port), { signal: AbortSignal.timeout(1000) })
    return true
  } catch {
    return false
  }
}

/** 等端口真的消失，否则下一次 launch 会抢同一个 profile 目录 */
export async function waitPortClosed(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await portAlive(port))) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}