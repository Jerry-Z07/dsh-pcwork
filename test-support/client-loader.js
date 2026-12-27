// 客户端测试的 loader 替身：按 DSH 的 chunk 协议同步执行主文件与 client.*.js 注册。
// 主文件的 apply 是 async，测试里 await client.apply(ctx) 即可；chunk 按依赖顺序预先 materialize。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CHUNK_ORDER = ['shared', 'stream', 'pip', 'panel', 'assist', 'settings', 'onboarding']

function readClientFile(name) {
  return readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
}

/**
 * 执行客户端入口，返回主模块与已加载的 chunk 导出。
 * @param {{ globals?: object, react?: object, primitives?: object }} [options]
 * @returns {{ client: object, context: object, loadChunk: (name: string) => object, chunks: Record<string, object> }}
 */
export function createClientLoader(options = {}) {
  const globals = { ...(options.globals ?? {}) }
  const react = options.react ?? {}
  const primitives = options.primitives ?? {}
  const windowObject = globals.window ?? {}
  const factories = new Map()
  const modules = new Map()
  windowObject.__ModuleLoader__ = {
    load(registration) {
      factories.set(registration.chunk ?? 'client.js', registration.factory)
    },
  }
  globals.window = windowObject

  const context = vm.createContext({ console, URL, ...globals })

  function materialize(fileName) {
    const cached = modules.get(fileName)
    if (cached !== undefined) return cached
    const factory = factories.get(fileName)
    if (factory === undefined) throw new Error(`client-loader: ${fileName} 没有注册 factory`)
    const exported = factory(makeRequire(fileName))
    modules.set(fileName, exported)
    return exported
  }

  function makeRequire(ownerId) {
    const require = (spec) => {
      if (spec === 'react') return react
      if (spec === '@deepseek-ai/dsh-client-ui-primitives' || spec === '@deepseek-ai/dsh-client-ui-primitives/client') return primitives
      if (spec.startsWith('dsh-pcwork/')) {
        const fileName = spec.slice('dsh-pcwork/'.length)
        if (fileName.startsWith('client.')) return materialize(fileName)
      }
      throw new Error(`client-loader: ${ownerId} require(${spec}) 没有替身`)
    }
    require.async = async (spec) => {
      if (spec.startsWith('./client.')) return materialize(spec.slice(2))
      return require(spec)
    }
    return require
  }

  vm.runInContext(readClientFile('client.js'), context, { filename: 'lib/client.js' })
  const client = materialize('client.js')

  for (const name of CHUNK_ORDER) {
    vm.runInContext(readClientFile(`client.${name}.js`), context, { filename: `lib/client.${name}.js` })
  }
  const chunks = {}
  for (const name of CHUNK_ORDER) chunks[name] = materialize(`client.${name}.js`)

  return { client, context, chunks, loadChunk: (name) => materialize(`client.${name}.js`) }
}
