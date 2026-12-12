// 开始菜单应用清单：在宿主侧读一次 Get-StartApps，按名字或 AppID 找到启动目标。
// 启动仍走会话里的 launch 通道，应用发现本身不打开任何窗口。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const CACHE_TTL_MS = 60000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const MAX_TIMEOUT_MS = 30000

let cache = { at: 0, apps: [] }

/** AppID 的形状决定启动方式：绝对路径直接起，其余交给 shell:AppsFolder。 */
export function appKind(appId) {
  const value = typeof appId === 'string' ? appId : ''
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) return 'exe'
  if (value.includes('!')) return 'uwp'
  return 'shell'
}

/** 把 Get-StartApps 的 JSON 收成去重后的清单，按名称排序。 */
export function parseStartApps(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed.length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const seen = new Set()
  const apps = []
  for (const row of rows) {
    const name = typeof row?.Name === 'string' ? row.Name.trim() : ''
    const appId = typeof row?.AppID === 'string' ? row.AppID.trim() : ''
    if (name.length === 0 || appId.length === 0 || seen.has(appId)) continue
    seen.add(appId)
    apps.push({ name, appId, kind: appKind(appId) })
  }
  return apps.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
}

/**
 * 按 AppID、精确名称、再子串的顺序找应用。
 * 命中多个不同的 AppID 时不做猜测，把候选交还给调用方。
 */
export function resolveApp(apps, wanted) {
  const term = typeof wanted === 'string' ? wanted.trim() : ''
  if (term.length === 0) return { error: 'app_required' }
  const lower = term.toLowerCase()
  let matches = apps.filter((app) => app.appId.toLowerCase() === lower)
  if (matches.length === 0) matches = apps.filter((app) => app.name.toLowerCase() === lower)
  if (matches.length === 0) {
    matches = apps.filter((app) => app.name.toLowerCase().includes(lower) || app.appId.toLowerCase().includes(lower))
  }
  if (matches.length === 0) return { error: 'app_not_found' }
  const unique = [...new Map(matches.map((app) => [app.appId, app])).values()]
  if (unique.length > 1) return { error: 'app_ambiguous', candidates: unique.slice(0, 5) }
  return { app: unique[0] }
}

async function readStartApps(timeoutMs) {
  const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress"
  let stdout
  try {
    ({ stdout } = await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }))
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? '').trim()
    const code = error?.killed === true || error?.code === 'ETIMEDOUT' ? 'apps_timeout' : 'apps_unavailable'
    const failure = new Error(detail.length > 0 ? detail.slice(0, 400) : '读不到开始菜单应用')
    failure.code = code
    throw failure
  }
  const apps = parseStartApps(stdout)
  cache = { at: Date.now(), apps }
  return apps
}

/**
 * 读完整清单；缓存 60 秒，refresh 跳过缓存。
 * @returns {Promise<object[]>}
 */
export async function allStartApps({ refresh = false, timeoutMs } = {}) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.round(timeoutMs), MAX_TIMEOUT_MS)
    : MAX_TIMEOUT_MS
  return refresh || Date.now() - cache.at > CACHE_TTL_MS
    ? await readStartApps(timeout)
    : cache.apps
}

/**
 * 列出开始菜单应用，按查询过滤后再截断。
 * @returns {Promise<{total: number, apps: object[], truncated: boolean}>}
 */
export async function listStartApps({ query, limit, refresh = false, timeoutMs } = {}) {
  const apps = await allStartApps({ refresh, timeoutMs })
  const term = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const matched = term.length === 0
    ? apps
    : apps.filter((app) => app.name.toLowerCase().includes(term) || app.appId.toLowerCase().includes(term))
  const wanted = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.round(Number(limit)) : DEFAULT_LIMIT
  const max = Math.max(1, Math.min(MAX_LIMIT, wanted))
  return { total: matched.length, apps: matched.slice(0, max), truncated: matched.length > max }
}
