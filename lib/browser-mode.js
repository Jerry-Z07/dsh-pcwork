// 浏览器通道的提供方仲裁：一个组合里 browserUse 只有一个提供方，PCWork 只在它负责浏览器时登记。
// 这里只读模式与宿主服务，不启动浏览器，也不依赖扩展适配器。

export const BROWSER_MODES = Object.freeze(['cdp', 'extension', 'dsh-browser', 'none'])
export const BROWSER_EXTENSIONS = Object.freeze(['auto', 'workbuddy', 'minimax'])
export const PCWORK_BROWSER_PROVIDER = 'pcwork'
export const DSH_BROWSER_PROVIDER = 'browser-native'

/** 规范化持久化配置；未知值回退到默认的浏览器插件模式。 */
export function normalizeBrowserMode(value) {
  return BROWSER_MODES.includes(value) ? value : 'extension'
}

/** 规范化扩展提供方选择。 */
export function normalizeBrowserExtension(value) {
  return BROWSER_EXTENSIONS.includes(value) ? value : 'auto'
}

/** PCWork 是当前浏览器平面的提供方时，才登记 browserUse。 */
export function browserModeOwnsBrowser(mode) {
  return mode === 'cdp' || mode === 'extension'
}

/** 外部 dsh-browser 正在占用浏览器槽位。 */
export function isForeignBrowserProvider(providerName) {
  return typeof providerName === 'string' && providerName !== '' && providerName !== PCWORK_BROWSER_PROVIDER
}

/**
 * dsh-browser 的 browser_status 工具是否在场。
 * 组合里没有加载工具注册表时 ctx.tools.get 会抛 ToolRegistryUnavailableError，
 * 按工具不在场处理，不能让整个插件因此激活失败。
 */
export function hasDshBrowserStatusTool(ctx) {
  if (typeof ctx.tools?.get !== 'function') return false
  try {
    return ctx.tools.get('browser_status') !== undefined
  } catch {
    return false
  }
}

/**
 * 观察并登记 browserUse 槽位。
 *
 * 槽位服务是可选的：没有它时 CDP 照常工作，只把状态记为 service-unavailable。
 * 已有外部提供方时不抛错、不抢槽，把冲突留给状态接口和首次引导显示。
 */
export function createBrowserMode(ctx, modeValue = 'extension') {
  const mode = normalizeBrowserMode(modeValue)
  const state = {
    mode,
    status: 'pending',
    provider: undefined,
    conflict: undefined,
  }

  const refresh = () => ({ ...state })

  if (!browserModeOwnsBrowser(mode)) {
    state.status = mode === 'dsh-browser' ? 'delegated' : 'disabled'
    return { mode, status: refresh, dispose() {} }
  }

  const initial = ctx.get?.('browserUse')
  const hasDshBrowserTool = hasDshBrowserStatusTool(ctx)
  if (hasDshBrowserTool) {
    state.status = 'provider-conflict'
    state.provider = DSH_BROWSER_PROVIDER
    state.conflict = 'dsh-browser 已启用并占用 browserUse；要使用 PCWork 的浏览器，请先在插件管理停用 dsh-browser'
    return { mode, status: refresh, dispose() {} }
  }
  if (initial === undefined) {
    state.status = 'service-unavailable'
  } else if (initial.providerName !== undefined && initial.providerName !== PCWORK_BROWSER_PROVIDER) {
    state.status = 'provider-conflict'
    state.provider = initial.providerName
    state.conflict = `browserUse 已被 ${initial.providerName} 占用`
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['browserUse'], (scope) => {
      const service = scope.browserUse
      if (service === undefined) return
      scope.effect(function* () {
        if (service.providerName === PCWORK_BROWSER_PROVIDER) {
          state.status = 'registered'
          state.provider = PCWORK_BROWSER_PROVIDER
          return
        }
        if (isForeignBrowserProvider(service.providerName)) {
          state.status = 'provider-conflict'
          state.provider = service.providerName
          state.conflict = `browserUse 已被 ${service.providerName} 占用`
          return
        }
        try {
          yield service.register(PCWORK_BROWSER_PROVIDER)
          state.status = 'registered'
          state.provider = PCWORK_BROWSER_PROVIDER
          state.conflict = undefined
        } catch (error) {
          state.status = 'provider-conflict'
          state.provider = service.providerName
          state.conflict = error instanceof Error ? error.message : String(error)
        }
      }, 'pcwork: browser provider')
    })
  }

  return { mode, status: refresh, dispose() {} }
}

/**
 * 从 DSH 运行期对象里判断 dsh-browser 是否在场。
 * browserUse 的 providerName 是主信号；browser_status 工具用于服务尚未加载或没装
 * browser-use 包的组合。
 */
export function detectDshBrowser({ providerName, hasBrowserStatusTool = false } = {}) {
  return providerName === DSH_BROWSER_PROVIDER || hasBrowserStatusTool === true
}
