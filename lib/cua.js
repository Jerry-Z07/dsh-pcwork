/**
 * 官方 CUA 是否可用，以及当前会话 scope 下从哪个入口调用。
 * provider 判定依据是 provider 有没有真的注册上，不是插件页的开关：
 * 开关打开但 helper 没起来时 providerName 仍是 undefined，那种情况该退回本插件的主桌面。
 *
 * 服务名与形状来自 @deepseek-ai/dsh-computer-use 的 ComputerUseRegistry；
 * 用 ctx.get 取，插件不依赖那个包，没装时获取到 undefined。
 *
 * 0.4.1-alpha.1 起官方 CUA 工具改由预设里的 tool-cua 挂载（minimal、chat 等预设不挂），
 * Host 的 computerUse.providerName 仍在，因此还要看当前 scope 能否读到对应工具或 PTC 绑定。
 */
function hasTool(ctx, name, scope) {
  try {
    return ctx?.tools?.get?.(name, scope) !== undefined
  } catch {
    // 根注册表未就绪或已卸载时 tools.get 会抛 ToolRegistryUnavailableError，按当前不可用处理
    return false
  }
}

/** PTC 根注册表的 bindings(scope) 列出该 scope 在 run_code 里拿到的绑定；没有该方法或读取失败返回 undefined */
function ptcBindingNames(ctx, scope) {
  try {
    const root = ctx?.tools?.selectBaseRoot?.(scope) ?? ctx?.tools?.selectRoot?.(scope)
    if (typeof root?.bindings !== 'function') return undefined
    const entries = root.bindings(scope)
    return Array.isArray(entries) ? entries.map((entry) => entry?.name) : undefined
  } catch {
    return undefined
  }
}

export function createCuaProbe({ ctx } = {}) {
  const read = () => {
    const name = ctx?.get?.('computerUse')?.providerName
    return typeof name === 'string' && name.length > 0 ? name : undefined
  }
  /**
   * 该 scope 下调用官方 CUA 的入口：
   * - 'cua_run_code'：独立的 cua_run_code 程序工具
   * - 'cua'：直接注册的 cua 工具
   * - 'run_code'：run_code 程序里的 cua 绑定（tools.cua）
   * - 'any'：没传 scope 时只确认 Host provider 在场，沿用两种常见入口并写的文案
   * - undefined：provider 未注册，或当前会话预设没有挂载 CUA 工具
   */
  const mode = (scope) => {
    if (read() === undefined) return undefined
    if (scope === undefined) return 'any'
    if (hasTool(ctx, 'cua_run_code', scope)) return 'cua_run_code'
    if (hasTool(ctx, 'cua', scope)) return 'cua'
    if (hasTool(ctx, 'run_code', scope) && ptcBindingNames(ctx, scope)?.includes('cua')) return 'run_code'
    return undefined
  }
  return {
    /** 已注册的 provider 名，未注册时 undefined */
    providerName: read,
    available: () => read() !== undefined,
    mode,
  }
}
