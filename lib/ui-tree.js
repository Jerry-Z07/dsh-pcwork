/** UI 树的文本渲染：字符预算、可动作模式与分页输出。 */

/** probe 按 query 子串筛窗口（标题/类名/hwnd/pid）：在缓存结果副本上过滤，不改动缓存原文 */
export function filterProbeResult(result, query) {
  if (result === null || typeof result !== 'object') return result
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (q === '' || !Array.isArray(result.windows)) return result
  const windows = result.windows.filter((win) => {
    if (win === null || typeof win !== 'object') return false
    return String(win.title ?? '').toLowerCase().includes(q)
      || String(win.class ?? '').toLowerCase().includes(q)
      || String(win.hwnd ?? '').toLowerCase().includes(q)
      || String(win.pid ?? '').toLowerCase().includes(q)
  })
  return {
    ...result,
    totalWindows: result.count ?? result.windows.length,
    count: windows.length,
    windows,
  }
}

/** tree 一页的字符预算：8000 字符约 2.5K token，比固定 40 行更能预判上下文开销 */
const TREE_CHARS_DEFAULT = 8000
const TREE_CHARS_MIN = 1000
// 上限压在 8000：宿主压缩期的工具结果修剪阈值是 8192 字符，超了会被盲剪掉头尾中间、弄断 token
export const TREE_CHARS_MAX = 8000
const TREE_NAME_CHARS = 80

/** 能把动作直接发给元素上的 UIA 模式；没有这些模式的节点只能坐标点击 */
const ACTIONABLE_PATTERNS = new Set(['Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'ScrollItem'])

function formatTreeLine(node, compact) {
  if (node === null || typeof node !== 'object') return String(node)
  const depth = Math.max(0, Math.round(Number(node.d) || 0))
  const name = typeof node.n === 'string' && node.n.length > 0
    ? ` ${node.n.length > TREE_NAME_CHARS ? `${node.n.slice(0, TREE_NAME_CHARS)}…` : node.n}`
    : ''
  const aid = node.aid ? ` #${node.aid}` : ''
  // * 与 click 已覆盖 Invoke；只额外列出 Value / Toggle / ExpandCollapse 等非默认动作能力
  const extraPatterns = Array.isArray(node.p) ? node.p.filter((p) => p !== 'Invoke') : []
  const patterns = extraPatterns.length > 0 ? ` {${extraPatterns.join(',')}}` : ''
  const rect = compact ? '' : ` [${Array.isArray(node.r) ? node.r.join(',') : ''}]`
  const cut = node.cut === true ? ` +${Number(node.cc) || 0}` : ''
  const inc = node.inc === true ? ' [子项未读全]' : ''
  const delta = node.delta === '+' || node.delta === '~' || node.delta === '-' ? `${node.delta} ` : ''
  const mark = Array.isArray(node.p) && node.p.some((pattern) => ACTIONABLE_PATTERNS.has(pattern)) ? '*' : ' '
  const off = node.off === true ? ' offscreen' : ''
  return `${delta}${'  '.repeat(depth)}${mark} ${node.tok ?? ''} ${node.t ?? ''}${name}${aid}${rect}${patterns}${cut}${off}${inc}`
}

/** 把 tree 回包渲染成可翻页的缩进文本；offset 是节点序号，limit 是一页的字符预算 */
export function renderTreeText(args, value) {
  const nodes = Array.isArray(value.nodes) ? value.nodes : []
  const total = nodes.length
  const offsetArg = Number(args?.offset)
  const offset = Number.isFinite(offsetArg) && offsetArg > 0 ? Math.min(Math.round(offsetArg), total) : 0
  const limitArg = Number(args?.limit)
  const limit = Number.isFinite(limitArg)
    ? Math.min(TREE_CHARS_MAX, Math.max(TREE_CHARS_MIN, Math.round(limitArg)))
    : TREE_CHARS_DEFAULT
  const compact = args?.compact !== false
  const lines = []
  let used = 0
  let cursor = offset
  for (; cursor < total; cursor += 1) {
    const line = formatTreeLine(nodes[cursor], compact)
    const next = used + (lines.length === 0 ? 0 : 1) + line.length
    if (lines.length > 0 && next > limit) break
    lines.push(line)
    used = next
    if (used >= limit) {
      cursor += 1
      break
    }
  }
  if (lines.length === 0) lines.push('(空)')
  const count = value.count ?? total
  const matched = value.matched ?? total
  const shown = cursor > offset ? `显示 ${offset}-${cursor - 1}/${total}` : `显示 0/${total}`
  const head = [
    `pcwork_ui tree ${value.snapshot ?? ''}`.trim(),
    `${count} 节点`,
    value.query ? `匹配 ${matched}` : '',
    `深度 ${value.deepest ?? '?'}`,
    shown,
    value.elapsedMs !== undefined ? `${value.elapsedMs}ms` : '',
    value.delta ? `增量 +${value.delta.plus} ~${value.delta.changed} -${value.delta.removed}` : '',
    value.sinceStatus && value.sinceStatus !== 'delta' ? value.sinceStatus : '',
    value.cut ? `${value.cut} 处可下钻` : '',
    value.filteredOffscreen > 0 ? `隐藏 ${value.filteredOffscreen} 个不可见节点` : '',
    value.truncated ? '截断' : '',
    value.hasUnreadableElements === true ? '有子项未读到（重读或截图确认，勿断言缺失）' : '',
    value.complete === false ? '不完整' : '',
    value.degraded === true ? 'root 已失效，回退整窗' : '',
  ].filter(Boolean).join(' ')
  const remain = total - cursor
  if (remain > 0) lines.push(`… 还有 ${remain} 个节点，offset=${cursor} 继续（本页 ${used} 字符）`)
  return `${head}\n${lines.join('\n')}`
}
