/**
 * UI 动作之后的结构化下一步：动作投递了不等于界面变了，调用方需要知道
 * 该重新读树、改像素、允许前台还是先读回状态。
 */

const ACTIONS = new Set(['uiClick', 'uiSetValue'])

/** 元素已经失效或对不上：先重新读取界面树，不要继续使用旧 token 重试。 */
const TREE_MODES = new Set(['stale_ref', 'offscreen'])

/** 元素在，但没有可用的语义模式：换一条投递路径。 */
const PIXEL_MODES = new Set(['unresolved', 'unavailable', 'failed', 'no_action_pattern'])

/**
 * 给一次 UI 动作算下一步。返回 undefined 表示不需要改路径。
 * @param {string} command 动作总线命令名
 * @param {object|undefined} reply 后端回包
 * @returns {{recommended: string, reason: string}|undefined}
 */
export function escalationFor(command, reply) {
  if (!ACTIONS.has(command) || reply === null || typeof reply !== 'object') return undefined
  const mode = typeof reply.mode === 'string' ? reply.mode : ''
  const effect = typeof reply.effect === 'string' ? reply.effect : ''
  if (command === 'uiClick'
    && (reply.gesture === 'expand' || reply.gesture === 'collapse' || reply.gesture === 'scrollIntoView' || reply.gesture === 'restore')) {
    if (mode === 'stale_ref') return { recommended: 'tree', reason: '元素 token 已失效，重新读树' }
    if (mode === 'unavailable' || mode === 'failed' || mode === 'offscreen' || mode === 'pixel') {
      return { recommended: 'readback', reason: '语义展开/收起/滚动未直接生效，先用 get 或 tree 读回状态确认' }
    }
    if (effect === 'no_change') {
      return { recommended: 'readback', reason: '未观察到目标状态变化，先用 get 读回状态确认，避免重复操作翻转状态' }
    }
    return undefined
  }
  if (TREE_MODES.has(mode)) {
    return {
      recommended: 'tree',
      reason: mode === 'stale_ref' ? '元素 token 已失效，重新读树' : '元素不可见，先重新读树或滚动到它',
    }
  }
  if (command === 'uiSetValue' && PIXEL_MODES.has(mode)) {
    return { recommended: 'input', reason: '元素不接受写值，先聚焦再输入' }
  }
  if (PIXEL_MODES.has(mode)) {
    return { recommended: 'pixel', reason: '元素不支持语义动作，改用像素点击' }
  }
  if (mode === 'pixel' && effect === 'no_change') {
    return { recommended: 'foreground', reason: '像素点击后界面没有变化，允许前台后重试' }
  }
  if (command === 'uiClick' && (mode === 'click' || mode === '') && effect === 'no_change') {
    return { recommended: 'pixel', reason: '语义动作已投递但界面没有可见变化，改用像素点击' }
  }
  if (reply.degraded === true && typeof reply.lane === 'string' && reply.lane !== 'automation') {
    return { recommended: 'readback', reason: '走了降级投递，先用 get 或 snapshot 读回状态' }
  }
  if (command === 'uiSetValue' && reply.verified === true) return undefined
  if (effect === 'no_change') {
    return { recommended: 'readback', reason: '界面没有可见变化，先读回状态' }
  }
  return undefined
}
