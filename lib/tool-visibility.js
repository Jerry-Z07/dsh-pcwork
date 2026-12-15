/**
 * 工具在某个 scope 里对模型是否可见。
 *
 * 原生工具注册表的根列出全部已注册工具；PTC 注册表的根只列 run_code，
 * 其余工具是 run_code 程序里的 SDK 绑定，按名字查不到独立条目。
 */

/**
 * @param {object} ctx 插件上下文
 * @param {string} name 工具名
 * @param {unknown} scope 查询用的 scope
 * @param {boolean} registered PTC 会话里这个工具是否已注册为绑定
 */
export function toolVisible(ctx, name, scope, registered = false) {
  try {
    if (ctx?.tools?.get?.(name, scope) !== undefined) return true
    return registered && ctx?.tools?.get?.('run_code', scope) !== undefined
  } catch {
    return false
  }
}
