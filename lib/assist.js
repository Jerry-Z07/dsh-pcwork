// 请求协助的公共常量与文本归一化：工具、会话与同源 API 共用同一套字段和默认值。

/** 请求协助卡片的固定按钮文案 */
export const ASSIST_ACTION_COMPLETE = '操作完成'
export const ASSIST_ACTION_DONE = '完成'
export const ASSIST_ACTION_OPEN_VIEWER = '打开接管窗口'
export const ASSIST_ACTION_SKIP = '跳过'

/** 阻塞等待的默认上限：请求协助比一次网页登录更久，给 5 分钟；观看端开窗确认 2 分钟 */
export const ASSIST_DEFAULT_TIMEOUT_MS = 300_000
export const ASSIST_VIEWER_TIMEOUT_MS = 120_000

/** 标题与说明的长度上限：卡片和提示条只放得下一两行 */
export const ASSIST_TITLE_MAX = 40
export const ASSIST_MESSAGE_MAX = 200

/** 去掉首尾空白并截断到上限；空串回退到 fallback */
export function assistText(value, max, fallback = '') {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return fallback
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

export function assistTitle(value, fallback = '需要你协助') {
  return assistText(value, ASSIST_TITLE_MAX, fallback)
}

export function assistMessage(value, fallback = '') {
  return assistText(value, ASSIST_MESSAGE_MAX, fallback)
}
