// 最小 CDP 客户端：只做「问一下页面现在什么样」，给接管协议判断要不要用户上手。
// 不引第三方依赖。只依赖 Node 内置的全局 WebSocket 与 fetch。
const JSON_VERSION = '/json/version'

/** 列出 page 级目标。找不到就回空数组，让调用方自己决定说什么 */
export async function listTargets(port, timeoutMs = 5000) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`/json/list HTTP ${response.status}`)
  const targets = await response.json()
  return Array.isArray(targets) ? targets.filter((item) => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string') : []
}

/** 按 url 子串挑一个 page；不给就以第一个 page 为准 */
export async function pickPage(port, urlContains) {
  const pages = await listTargets(port)
  if (typeof urlContains === 'string' && urlContains.length > 0) {
    return pages.find((page) => String(page.url).includes(urlContains))
  }
  return pages[0]
}

/**
 * 在页面里求值。用完就把连接关掉：接管协议是低频调用（一次交接问几次），
 * 留着长连接反而要在插件重载时收拾残局。
 */
export async function evaluateOnPage(port, expression, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000
  const page = options.page ?? (await pickPage(port, options.urlContains))
  if (page === undefined) {
    const error = new Error(`调试端口 ${port} 上没有可用的页面目标`)
    error.code = 'cdp_no_page'
    throw error
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  const id = 1
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      const error = new Error(`CDP 求值超过 ${timeoutMs}ms`)
      error.code = 'cdp_timeout'
      reject(error)
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      try {
        socket.close()
      } catch {}
    }
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      }))
    })
    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== id) return
      cleanup()
      if (message.error !== undefined) {
        reject(new Error(`CDP 报错：${message.error.message ?? JSON.stringify(message.error)}`))
        return
      }
      const result = message.result
      if (result?.exceptionDetails !== undefined) {
        const details = result.exceptionDetails
        reject(new Error(`页面求值抛错：${details.exception?.description ?? details.text ?? 'unknown'}`))
        return
      }
      resolve(result?.result?.value)
    })
    socket.addEventListener('error', () => {
      cleanup()
      reject(new Error(`CDP 连接失败：${page.webSocketDebuggerUrl}`))
    })
  })
}

export function versionUrl(port) {
  return `http://127.0.0.1:${port}${JSON_VERSION}`
}