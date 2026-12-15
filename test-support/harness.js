// 测试用最小宿主桩：把插件的工具定义收集起来，不启动真实的 webServer。
// 工具定义来自真正的 apply()，因此 output.schema 与生产环境完全一致。
import { fileURLToPath } from 'node:url'
import { apply, Config } from '../lib/index.js'

export const packageRoot = fileURLToPath(new URL('../', import.meta.url))

/** @returns {{tools: Map<string, any>, dispose: () => Promise<void>}} */
export function collectTools(config, extra = {}) {
  const tools = new Map()
  const effects = []
  const stub = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on() { return () => {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
      return () => {}
    },
    set() {},
    inject() {},
    // 用例注入的服务从这里取：插件用 ctx.get('userQuestions') 这类方式使用宿主能力
    get(name) { return extra[name] },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      get() { return undefined },
    },
  }
  // 用例给的服务（subagents / userQuestions…）盖在桩上：缺哪件就用桩的默认行为
  Object.assign(stub, extra)
  apply(stub, config)
  return {
    tools,
    async dispose() {
      for (const effect of effects.reverse()) await effect()
    },
  }
}

/** 让真实子会话的 open/close 测试与工具契约测试共用一份配置形状 */
export function makeConfig(values) {
  return new Config({
    nativeDir: values.nativeDir,
    stateDir: values.stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: values.passwordBlobPath,
    userName: values.userName,
    sessionAttempts: 1,
    connectTimeoutMs: 90_000,
    sessionWaitMs: 90_000,
    ...values,
  })
}
