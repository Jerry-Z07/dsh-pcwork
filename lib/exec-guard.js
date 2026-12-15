/**
 * exec 的高危命令预筛：挡住会结束 DSH 宿主、PCWork 自身进程、系统关键进程的命令，以及关机与注销。
 *
 * 命令由模型自己写，这里不是安全边界：编码后的脚本、自己下载的工具、`Get-Process | Stop-Process`
 * 这类按管道取进程的写法都绕得过去。它拦截的是误杀宿主这一类事故。
 */
import { basename } from 'node:path'

const SELF = Object.freeze({ pid: process.pid, image: basename(process.execPath) })

/** PCWork 自己的进程。它们的 pid 插件无法获取，按镜像名挡。 */
const PCWORK_IMAGES = Object.freeze({
  'pcwork-sidecar.exe': { role: '独立桌面的会话服务', hint: '要重启独立桌面用 pcwork_session close 再打开' },
  'pcwork-session-ctl.exe': { role: '会话控制进程', hint: '它由插件调用，不需要手动结束' },
  'pcwork-helper.exe': { role: '独立桌面的输入与截屏进程', hint: '要重启独立桌面用 pcwork_session close 再打开' },
  'pcwork-stream.exe': { role: '画面流进程', hint: '要重启画面流用 pcwork_session close 再打开' },
  'pcwork-viewer.exe': { role: '原生观看端', hint: '要关掉观看窗口用 pcwork_viewer close' },
  'pcwork-desktop.exe': { role: '主桌面代理', hint: '它由插件调用，不需要手动结束' },
  'pcwork-launch.exe': { role: '提权启动器', hint: '它由插件调用，不需要手动结束' },
})

/** 结束这些进程会让 Windows 注销、重启或蓝屏。 */
const SYSTEM_IMAGES = Object.freeze({
  'winlogon.exe': { role: '登录进程', consequence: 'Windows 会立即注销当前用户' },
  'csrss.exe': { role: '客户端服务器运行时', consequence: 'Windows 会蓝屏重启' },
  'lsass.exe': { role: '安全账号管理进程', consequence: 'Windows 会立即重启' },
  'services.exe': { role: '服务控制管理进程', consequence: '系统服务会一起停掉，机器基本不可用' },
  'smss.exe': { role: '会话管理进程', consequence: 'Windows 会蓝屏重启' },
  'wininit.exe': { role: '启动初始化进程', consequence: 'Windows 会立即重启' },
  'dwm.exe': { role: '桌面窗口管理进程', consequence: '桌面会黑屏，已开的窗口可能丢失' },
})

const KILL_VERBS = new Set(['taskkill', 'tskill', 'pskill', 'stop-process', 'kill'])
const STOP_VERBS = new Set(['restart-computer', 'stop-computer', 'logoff'])
const SHUTDOWN_SWITCH = /^[/-][srlphg]/i
const TARGET_SWITCHES = new Map([
  ['/im', 'image'], ['/image', 'image'], ['/pid', 'pid'],
  ['-name', 'image'], ['-processname', 'image'], ['-id', 'pid'],
])
/** 目标名允许通配符，`/IM node*` 也算命中。 */
const WILDCARD_CHARS = /[*?]/

function imageName(value) {
  const base = String(value).trim().split(/[\\/]/).pop() ?? ''
  return base.replace(/\.exe$/i, '').trim().toLowerCase()
}

function wildcard(pattern, text) {
  if (!WILDCARD_CHARS.test(pattern)) return pattern === text
  const source = [...pattern].map((char) => {
    if (char === '*') return '.*'
    if (char === '?') return '.'
    return char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }).join('')
  return new RegExp(`^${source}$`).test(text)
}

/** 按引号外的 && || | ; 换行切段，引号里的内容不参与切分。 */
function segmentsOf(text) {
  const parts = []
  let current = ''
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      current += char
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    const next = text[index + 1]
    if ((char === '&' && next === '&') || (char === '|' && next === '|')) {
      parts.push(current)
      current = ''
      index += 1
      continue
    }
    if (char === '|' || char === ';' || char === '\n' || char === '\r') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

function tokensOf(segment) {
  const tokens = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match = pattern.exec(segment)
  while (match !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? ''
    if (value.length > 0) tokens.push(value)
    match = pattern.exec(segment)
  }
  return tokens
}

/** 剥开 cmd /c、powershell -Command、call 这一层，获取到真正要跑的命令行。 */
function innerCommand(name, rest) {
  if (name === 'cmd') {
    const at = rest.findIndex((token) => /^\/[ck]$/i.test(token))
    return at >= 0 && at + 1 < rest.length ? rest.slice(at + 1).join(' ') : undefined
  }
  if (name === 'powershell' || name === 'pwsh') {
    const at = rest.findIndex((token) => /^-(command|c)$/i.test(token))
    return at >= 0 && at + 1 < rest.length ? rest.slice(at + 1).join(' ') : undefined
  }
  if (name === 'call') return rest.length > 0 ? rest.join(' ') : undefined
  return undefined
}

/** 每段命令的实际命令名与参数，深度上限防止自己套自己。 */
function leavesOf(text, depth = 0) {
  const leaves = []
  for (const segment of segmentsOf(text)) {
    const tokens = tokensOf(segment)
    let at = 0
    while (at < tokens.length && (tokens[at] === '&' || tokens[at] === '.')) at += 1
    if (at >= tokens.length) continue
    const name = imageName(tokens[at])
    const rest = tokens.slice(at + 1)
    const inner = depth < 3 ? innerCommand(name, rest) : undefined
    if (inner !== undefined) {
      leaves.push(...leavesOf(inner, depth + 1))
      continue
    }
    leaves.push({ name, tokens: rest })
  }
  return leaves
}

/** 结束进程的目标：镜像名或 pid，取第一个命中的。 */
function killTargets(verb, tokens) {
  const targets = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    // taskkill /FI "IMAGENAME eq node.exe"：过滤器里写镜像名或 pid
    if (token.toLowerCase() === '/fi') {
      const filter = String(tokens[index + 1] ?? '').split(/\s+/)
      const at = filter.findIndex((part) => part.toLowerCase() === 'eq')
      const key = (filter[at - 1] ?? '').toLowerCase()
      const value = filter[at + 1]
      if (at > 0 && value !== undefined && (key === 'imagename' || key === 'pid')) {
        targets.push({ kind: key === 'pid' ? 'pid' : 'image', value })
      }
      index += 1
      continue
    }
    const kind = TARGET_SWITCHES.get(token.toLowerCase())
    if (kind !== undefined) {
      const value = tokens[index + 1]
      if (value !== undefined && !value.startsWith('/') && !value.startsWith('-')) targets.push({ kind, value })
      index += 1
      continue
    }
    if (token.startsWith('/') || token.startsWith('-')) continue
    if (verb === 'taskkill' || verb === 'tskill') continue
    targets.push({ kind: /^\d+$/.test(token) ? 'pid' : 'image', value: token })
  }
  return targets
}

function matchTarget(target) {
  if (target.kind === 'pid') {
    if (Number(target.value) !== SELF.pid) return undefined
    return { category: 'self', image: SELF.image, pid: SELF.pid, role: 'DSH 宿主' }
  }
  // Stop-Process -Name 可以写逗号分隔的一串
  for (const part of String(target.value).split(',')) {
    const name = imageName(part)
    if (name.length === 0) continue
    if (wildcard(name, imageName(SELF.image))) {
      return { category: 'self', image: SELF.image, pid: SELF.pid, role: 'DSH 宿主' }
    }
    for (const [image, entry] of Object.entries(PCWORK_IMAGES)) {
      if (wildcard(name, imageName(image))) return { category: 'self', image, role: entry.role }
    }
    for (const [image, entry] of Object.entries(SYSTEM_IMAGES)) {
      if (wildcard(name, imageName(image))) return { category: 'system', image, role: entry.role }
    }
  }
  return undefined
}

function inspectLeaf({ name, tokens }) {
  if (STOP_VERBS.has(name)) return { category: 'shutdown', verb: name, target: name }
  if (name === 'shutdown') {
    const acting = tokens.find((token) => SHUTDOWN_SWITCH.test(token))
    if (acting !== undefined) return { category: 'shutdown', verb: name, target: acting }
    return undefined
  }
  if (!KILL_VERBS.has(name)) return undefined
  for (const target of killTargets(name, tokens)) {
    const hit = matchTarget(target)
    if (hit !== undefined) return { ...hit, verb: name, target: target.value }
  }
  return undefined
}

function detailOf(hit) {
  if (hit.category === 'shutdown') return '这条命令会关机或注销这台机器。需要关机时让用户自己做。'
  if (hit.category === 'system') {
    return `这条命令会结束系统关键进程 ${hit.image}，${SYSTEM_IMAGES[hit.image].consequence}。`
  }
  if (hit.pid === SELF.pid) {
    return `这条命令会结束 DSH 宿主（${SELF.image} pid ${SELF.pid}），这个会话随即断开。要结束自己起的进程，写它自己的 pid。`
  }
  return `这条命令会结束 PCWork 的${hit.role}（${hit.image}）。${PCWORK_IMAGES[hit.image].hint}。`
}

/** 这条护栏当前护住的进程：DSH 宿主带 pid，其余按镜像名。 */
export function protectedProcesses() {
  return [
    { category: 'self', image: SELF.image, pid: SELF.pid, role: 'DSH 宿主' },
    ...Object.entries(PCWORK_IMAGES).map(([image, entry]) => ({ category: 'self', image, role: entry.role })),
    ...Object.entries(SYSTEM_IMAGES).map(([image, entry]) => ({ category: 'system', image, role: entry.role })),
  ]
}

/**
 * 判定一条命令要不要挡。
 *
 * @returns {{ blocked: false } | { blocked: true, category: string, detail: string, matched: object[] }}
 */
export function assessExec(command) {
  const text = typeof command === 'string' ? command : ''
  const hits = []
  for (const leaf of leavesOf(text)) {
    const hit = inspectLeaf(leaf)
    if (hit !== undefined) hits.push(hit)
  }
  if (hits.length === 0) return { blocked: false }
  return {
    blocked: true,
    category: hits[0].category,
    detail: detailOf(hits[0]),
    matched: hits.map(({ verb, target, category, image, pid, role }) => ({
      verb,
      target,
      category,
      ...(image === undefined ? {} : { image }),
      ...(pid === undefined ? {} : { pid }),
      ...(role === undefined ? {} : { role }),
    })),
  }
}

/** 被挡时的回包：形状与正常结果一致，命令没有跑，退出码写 -1。 */
export function execBlockedPayload(command, assessment) {
  return {
    ok: false,
    reason: 'exec_blocked',
    category: assessment.category,
    detail: assessment.detail,
    command: String(command ?? '').trim().slice(0, 500),
    matched: assessment.matched,
    protected: protectedProcesses(),
    exitCode: -1,
    timedOut: false,
    truncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 0,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    kind: 'blocked',
    ms: 0,
  }
}
