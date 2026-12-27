/**
 * 宿主签发的入口地址：访问一次就换到本浏览器的登录 cookie。
 * 0.3.0 起连接服务不再暴露 authenticatedUrl，带 launch token 的地址只剩
 * `webserver/entry-url` 事件这一处产出。该事件是同步收集型（emit）：
 * token 插件监听器往 entries push，宿主启动时只公告一次。
 * 因此既缓存公告结果，也在缓存缺失时按 `tokenLoginUrl` 的方式主动 emit 收集一次，
 * 避免插件晚于公告加载时永远拿不到 launch token。
 */

/** 最近一次记录的入口地址；null 表示宿主没发事件或宿主不是 Web 形态 */
let current = null

function findEntry(entries, origin, requireToken) {
  if (!Array.isArray(entries)) return undefined
  return entries.find((item) => {
    if (!sameOrigin(item?.url, origin)) return false
    if (!requireToken) return true
    try {
      return Boolean(new URL(item.url).searchParams.get('token'))
    } catch {
      return false
    }
  })
}

/**
 * 订阅宿主入口地址。监听器只读 entries 不 emit，主动收集不会递归。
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
    const entry = findEntry(entries, origin, false)
    current = entry === undefined ? null : { origin, url: entry.url }
  })
}

/**
 * 按需主动向宿主收集一次入口地址（同步 emit 结束后读取完整 entries，与监听器注册顺序无关）。
 * 收集不到或上下文不支持 emit 时退回最近一次缓存值。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {string} origin 宿主 HTTP origin
 * @returns {string} 带 launch token 的同源入口地址，没有时为空串
 */
export function collectHostEntryUrl(ctx, origin) {
  if (typeof ctx?.emit === 'function' && typeof origin === 'string' && origin.length > 0) {
    let validOrigin
    try {
      validOrigin = new URL(origin).origin
    } catch {
      return hostEntryUrl(origin)
    }
    const webServer = ctx.get?.('webServer') ?? ctx.webServer
    if (webServer !== undefined && webServer !== null) {
      const entries = []
      try {
        ctx.emit(webServer, 'webserver/entry-url', validOrigin, entries)
      } catch { /* 收集抛错时退回已有缓存 */ }
      const entry = findEntry(entries, validOrigin, true) ?? findEntry(entries, validOrigin, false)
      if (entry !== undefined) {
        current = { origin: validOrigin, url: entry.url }
        return entry.url
      }
    }
  }
  return hostEntryUrl(origin)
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
