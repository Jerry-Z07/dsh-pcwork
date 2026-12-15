/**
 * 宿主签发的入口地址：访问一次就换到本浏览器的登录 cookie。
 * 0.3.0 起连接服务不再暴露 authenticatedUrl，带 launch token 的地址只剩
 * `webserver/entry-url` 事件这一处产出。事件在插件全部加载完成后才发一次，
 * 所以订阅必须落在加载期，否则获取到的永远是空。
 */

/** 最近一次记录的入口地址；null 表示宿主没发事件或宿主不是 Web 形态 */
let current = null

/**
 * 订阅宿主入口地址。
 * @param {import('@deepseek-ai/cordis').Context} ctx 已能访问 webServer 的插件上下文
 */
export function registerHostEntry(ctx) {
  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    let origin
    try {
      origin = new URL(baseUrl).origin
    } catch {
      return
    }
    const entry = entries.find((item) => sameOrigin(item?.url, origin))
    current = entry === undefined ? null : { origin, url: entry.url }
  })
}

/**
 * @param {string} origin 宿主 origin，例如 http://127.0.0.1:1145
 * @returns {string} 与这个 origin 同源的入口地址（带 launch token），没有记录时为空串
 */
export function hostEntryUrl(origin) {
  if (current === null || current.origin !== origin) return ''
  return current.url
}

function sameOrigin(value, origin) {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    return new URL(value).origin === origin
  } catch {
    return false
  }
}
