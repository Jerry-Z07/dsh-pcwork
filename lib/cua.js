/**
 * 官方 CUA 是否可用。判定依据是 provider 有没有真的注册上，不是插件页的开关：
 * 开关打开但 helper 没起来时 providerName 仍是 undefined，那种情况该退回本插件的主桌面。
 *
 * 服务名与形状来自 @deepseek-ai/dsh-computer-use 的 ComputerUseRegistry；
 * 用 ctx.get 取，插件不依赖那个包，没装时获取到 undefined。
 */
export function createCuaProbe({ ctx } = {}) {
  const read = () => {
    const name = ctx?.get?.('computerUse')?.providerName
    return typeof name === 'string' && name.length > 0 ? name : undefined
  }
  return {
    /** 已注册的 provider 名，未注册时 undefined */
    providerName: read,
    available: () => read() !== undefined,
  }
}
