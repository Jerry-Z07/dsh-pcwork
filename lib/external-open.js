// DeepSeek Harness 桌面端的页面在 dsh-app://app 下，外部浏览器打开预览页或接手页时没有宿主的
// 登录 cookie。这里不新增 PCWork 的认证口，只把目标包装成「宿主根入口 + launch token + hash」，
// 由客户端在根页面读到 hash 后再跳到目标页；Web 形态保持原来的绝对 URL。

const OPEN_HASH = '#pcwork-open='

/** Desktop 的 Host 进程运行在 Electron 的 Node 模式里，用这个版本字段区分 Web 宿主 */
export function isDesktopHost(versions = process.versions) {
  return typeof versions?.electron === 'string' && versions.electron.length > 0
}

/**
 * 把同源的预览/接手地址包装成能换到宿主 cookie 的入口地址。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {string} url 预览页或接手页地址，通常是宿主 origin 下的绝对 URL
 * @param {string} [originOverride] 已知的宿主 origin，优先于 webServer.getOrigin()
 * @returns {string} Desktop 下返回带 launch token 与 hash 的入口地址，其余情况原样返回
 */
export function externalOpenUrl(ctx, url, originOverride) {
  if (typeof url !== 'string' || url.length === 0) return url
  if (!isDesktopHost()) return url
  const connection = ctx?.get?.('connection')
  const webServer = ctx?.get?.('webServer')
  const origin = typeof originOverride === 'string' && originOverride.length > 0
    ? originOverride
    : webServer?.getOrigin?.()
  if (typeof origin !== 'string' || origin.length === 0) return url
  if (typeof connection?.authenticatedUrl !== 'function') return url

  let base
  let target
  try {
    base = new URL(origin)
    target = new URL(url, base)
  } catch {
    return url
  }
  if (target.origin !== base.origin) return url

  const entry = connection.authenticatedUrl(`${base.origin}/`)
  return `${entry}${OPEN_HASH}${encodeURIComponent(target.href)}`
}
