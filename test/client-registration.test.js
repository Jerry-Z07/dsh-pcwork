// 客户端注册段的双入口：装了 dsh-better-sidebar 进它的 tab 名册，没装注册成 shell 右栏自带的
// tab 类型。两条路互斥，且与加载顺序无关：better-sidebar 排在后面到场时也要接管。
// 这里不跑真浏览器：用 vm 执行 lib/client.js 的信封拿到 factory，再喂一个只实现用到的几个
// cordis 行为的假上下文，注册动作本身就是要验的结果。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

/** 读 lib/client.js，返回 loader 信封里带出来的模块对象（已跑过 factory）。 */
function loadClient(globals = {}) {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const box = { loaded: null }
  const context = vm.createContext({
    URL,
    window: { __ModuleLoader__: { load: (mod) => { box.loaded = mod } } },
    ...(globals.location === undefined ? {} : { location: globals.location }),
    ...(globals.transport === undefined ? {} : { __DSH_TRANSPORT__: globals.transport }),
  })
  vm.runInContext(source, context, { filename: 'lib/client.js' })
  assert.equal(typeof box.loaded?.factory, 'function', '信封没有交回 factory')
  // 面板与图标只在渲染时碰 react，注册段只需要 createElement
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
    }),
    useState: (init) => [init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
  }
  return box.loaded.factory((name) => {
    if (name === 'react') return react
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives()
    throw new Error(`unexpected require: ${name}`)
  })
}

/**
 * ui-primitives 的替身：组件只留类型标记（渲染结果由本文件自己读 props），
 * 表单模型按用到的四个方法桩住。它本身的行为在宿主包里，这里验的是接线。
 */
function fakePrimitives() {
  const models = []
  class SettingsFormModel {
    constructor(scope, specs) {
      this.scope = scope
      this.specs = specs
      models.push(this)
    }
    bind(project) {
      return { getSnapshot: project, subscribe: () => () => {} }
    }
    shell() {
      return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }
    }
    field() {
      return { text: '0', overridden: false, invalid: false }
    }
    actions() {
      return { edit: () => {}, resetField: () => {}, save: () => {}, discard: () => {} }
    }
    dispose() {}
  }
  return { models, SettingsForm: 'SettingsForm', SegmentedControl: 'SegmentedControl', SettingsFormModel }
}

/** better-sidebar 的名册替身：只记 registerTab 收到的描述符。 */
function fakeBetterSidebar() {
  const tabs = []
  return {
    tabs,
    registerTab(descriptor) {
      tabs.push(descriptor)
      return () => { tabs.splice(tabs.indexOf(descriptor), 1) }
    },
  }
}

/** shell 右栏两个服务：tab 类型名册与槽位注册，都记下调用与撤销。 */
function fakeShell() {
  const types = []
  const bodies = []
  const injections = []
  return {
    types,
    bodies,
    injections,
    sidebarRightTabs: {
      register(definition) {
        types.push(definition)
        return () => { types.splice(types.indexOf(definition), 1) }
      },
    },
    slots: {
      inject(name, callback) {
        injections.push(name)
        return callback()
      },
      register(entry, component) {
        const record = { ...entry, component }
        bodies.push(record)
        return () => { bodies.splice(bodies.indexOf(record), 1) }
      },
    },
  }
}

/** 配置表单服务：只实现跟随命名空间的那条路径，记住注册过的命名空间。 */
function fakeConfigForms(namespaces) {
  const served = new Set(namespaces)
  const watchers = new Set()
  const ids = []
  return {
    ids,
    get(id) {
      ids.push(id)
      return { namespace: id }
    },
    whileServed(watched, register) {
      let off = null
      const sync = () => {
        const hit = watched.some((ns) => served.has(ns))
        if (hit && off === null) off = register(served)
        else if (!hit && off !== null) {
          off()
          off = null
        }
      }
      watchers.add(sync)
      sync()
      return () => {
        watchers.delete(sync)
        if (off === null) return
        off()
        off = null
      }
    },
    serve(ns) {
      served.add(ns)
      for (const sync of watchers) sync()
    },
    unserve(ns) {
      served.delete(ns)
      for (const sync of watchers) sync()
    },
  }
}

/** 文案服务：记录注册过的字典，t 返回「命名空间:键」以便核对取的是哪份。 */
function fakeLocale() {
  const dictionaries = []
  return {
    dictionaries,
    register(ns, dictionary) {
      dictionaries.push({ ns, dictionary })
      return () => {}
    },
    bind(ns) {
      return (key) => `${ns}:${key}`
    },
  }
}

/**
 * cordis 上下文的替身：只实现本段用到的行为。
 * inject 在依赖齐时立刻回调、返回卸载钩子；服务增删时重跑回调（cordis 的 Fiber 语义）。
 */
function fakeContext({ services = {}, disposers = [] } = {}) {
  const provided = new Map(Object.entries(services))
  const fibers = []

  const ready = (fiber) => fiber.deps.every((dep) => provided.has(dep))

  const load = (fiber) => {
    if (fiber.cleanup !== null || !ready(fiber)) return
    fiber.cleanup = fiber.callback(ctx)
  }

  const unload = (fiber) => {
    if (fiber.cleanup === null) return
    const off = fiber.cleanup
    fiber.cleanup = null
    if (typeof off === 'function') off()
  }

  const ctx = {
    get: (name) => provided.get(name),
    effect(execute) {
      const cleanup = execute()
      let disposed = false
      const off = () => {
        if (disposed) return
        disposed = true
        if (typeof cleanup === 'function') cleanup()
      }
      disposers.push(off)
      return off
    },
    inject(deps, callback) {
      const fiber = { deps, callback, cleanup: null }
      fibers.push(fiber)
      load(fiber)
      return () => unload(fiber)
    },
    provide(name, value) {
      if (value === undefined) provided.delete(name)
      else provided.set(name, value)
      for (const fiber of fibers) {
        if (fiber.cleanup !== null && !ready(fiber)) unload(fiber)
      }
      for (const fiber of fibers) load(fiber)
    },
  }

  // cordis 把服务挂成上下文的属性；注册段读的是 ctx.betterSidebar 这类写法
  for (const name of ['betterSidebar', 'sidebarRightTabs', 'slots', 'configForms', 'locale']) {
    Object.defineProperty(ctx, name, { get: () => provided.get(name), configurable: true })
  }
  return { ctx, provide: ctx.provide }
}

test('没有 dsh-better-sidebar：注册成 shell 右栏的 tab 类型与内容', () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx } = fakeContext({ services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots } })

  client.apply(ctx)

  assert.equal(better.tabs.length, 0)
  assert.equal(shell.types.length, 1)
  assert.deepEqual(
    {
      id: shell.types[0].id,
      kind: shell.types[0].kind,
      keepMounted: shell.types[0].keepMounted,
      priority: shell.types[0].priority,
      title: shell.types[0].title(),
    },
    { id: 'dsh-pcwork', kind: 'pcwork', keepMounted: true, priority: 'extension', title: 'PCWork' },
  )
  // guide 数组建在 vm 的 realm 里，先摊回本 realm 再比，免得原型不同被判不等
  assert.deepEqual([...shell.types[0].guide].map((entry) => `${entry.id}/${entry.order}/${entry.title()}`), ['pcwork/5/PCWork'])
  assert.deepEqual(shell.injections, ['sidebar.right.pane.tab', 'shell.overlay'])
  assert.equal(shell.bodies.length, 2)
  assert.equal(shell.bodies[0].name, 'sidebar.right.pane.tab')
  assert.equal(shell.bodies[0].key, 'dsh-pcwork')
  assert.equal(typeof shell.bodies[0].component, 'function')
  const overlay = shell.bodies.find((body) => body.name === 'shell.overlay')
  assert.equal(overlay.id, 'pcwork-pip')
  assert.equal(overlay.order, 500)
  assert.equal(overlay.label, 'PCWork 预览画面')
  assert.equal(typeof overlay.component, 'function')
})

test('装了 dsh-better-sidebar：只进它的名册，不再注册 shell 右栏', () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx } = fakeContext({
    services: { betterSidebar: better, sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots },
  })

  client.apply(ctx)

  assert.equal(better.tabs.length, 1)
  assert.deepEqual(
    {
      id: better.tabs[0].id,
      title: better.tabs[0].title,
      order: better.tabs[0].order,
      single: better.tabs[0].single,
    },
    { id: 'pcwork', title: 'PCWork', order: 5, single: true },
  )
  assert.equal(typeof better.tabs[0].component, 'function')
  assert.equal(shell.types.length, 0)
  assert.deepEqual(shell.injections, ['shell.overlay'])
  assert.equal(shell.bodies.length, 1)
  assert.equal(shell.bodies[0].name, 'shell.overlay')
})

test('dsh-better-sidebar 后到场：摘掉 shell 右栏入口，换成它的名册', () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx, provide } = fakeContext({
    services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots },
  })

  client.apply(ctx)
  const tabBodies = () => shell.bodies.filter((body) => body.name === 'sidebar.right.pane.tab')
  assert.equal(shell.types.length, 1)
  assert.equal(tabBodies().length, 1)

  provide('betterSidebar', better)

  assert.equal(better.tabs.length, 1)
  assert.equal(shell.types.length, 0, 'tab 类型应被撤销')
  assert.equal(tabBodies().length, 0, 'tab 内容应被撤销')
})

test('原生入口的 tab 内容把 tab 可见性交给面板', () => {
  const client = loadClient()
  const shell = fakeShell()
  const { ctx } = fakeContext({ services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots } })

  client.apply(ctx)
  const body = shell.bodies[0].component
  const hidden = body({ useTabInfo: () => ({ tab: { visible: false } }) })
  const shown = body({ useTabInfo: () => ({ tab: { visible: true } }) })

  assert.equal(hidden.props.visible, false)
  assert.equal(shown.props.visible, true)
})

test('设置页：命名空间被服务时挂到设置菜单分区，不再被服务时摘掉', () => {
  const client = loadClient()
  const shell = fakeShell()
  const configForms = fakeConfigForms(['pcwork'])
  const locale = fakeLocale()
  const { ctx } = fakeContext({
    services: {
      sidebarRightTabs: shell.sidebarRightTabs,
      slots: shell.slots,
      configForms,
      locale,
    },
  })

  client.apply(ctx)

  const pages = () => shell.bodies.filter((body) => body.name === 'settings.section')
  assert.equal(pages().length, 1)
  assert.equal(pages()[0].id, 'pcwork')
  assert.equal(pages()[0].order, 30)
  assert.equal(pages()[0].label(), 'dsh-pcwork/settings:nav')
  assert.equal(pages()[0].locale, 'dsh-pcwork/settings')
  const icons = () => shell.bodies.filter((body) => body.name === 'settings.section.icon')
  assert.equal(icons().length, 1, '导航项要有自己的图标')
  assert.equal(icons()[0].id, 'pcwork')
  const icon = icons()[0].component({ size: 16, active: true })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 16)
  assert.deepEqual(configForms.ids, ['pcwork'], '命名空间用的是 profile 条目 id')
  assert.deepEqual(locale.dictionaries.map((entry) => entry.ns), ['dsh-pcwork/settings'])
  // 注入面必须把快照 store 收在 hooks 下，渲染器才会绑成 usePcworkSettings
  const injected = pages()[0].inject()
  assert.equal(typeof injected.hooks.pcworkSettings.getSnapshot, 'function')
  assert.equal('pcworkSettings' in injected, false, 'hooks 不能平铺在注入面上')
  for (const name of ['edit', 'resetField', 'save', 'discard']) assert.equal(typeof injected[name], 'function', name)

  configForms.unserve('pcwork')

  assert.equal(pages().length, 0, '命名空间不再被服务时页面应撤下')
  assert.equal(icons().length, 0, '页面撤下时图标也要摘掉')
})

test('Desktop 主窗口：相对 WebSocket 用宿主 streamBaseUrl，hash 只跳同源', () => {
  const replaced = []
  const location = {
    protocol: 'dsh-app:',
    host: 'app',
    origin: 'dsh-app://app',
    hash: '',
    replace(href) { replaced.push(href) },
  }
  const client = loadClient({
    location,
    transport: { streamBaseUrl: 'http://127.0.0.1:4321' },
  })
  const { websocketUrl, followExternalOpen } = client.__testing

  assert.equal(websocketUrl('/pcwork/preview/stream.ws?pip=1'), 'ws://127.0.0.1:4321/pcwork/preview/stream.ws?pip=1')
  assert.equal(websocketUrl('wss://example.test/socket'), 'wss://example.test/socket')

  location.hash = '#pcwork-open=' + encodeURIComponent('http://127.0.0.1:4321/pcwork/preview/viewer/?ticket=t')
  followExternalOpen()
  assert.deepEqual(replaced, ['http://127.0.0.1:4321/pcwork/preview/viewer/?ticket=t'])

  location.hash = '#pcwork-open=' + encodeURIComponent('http://evil.test/pcwork/preview/')
  followExternalOpen()
  assert.equal(replaced.length, 1, '跨源 hash 不能触发跳转')
})

test('Web 页面：没有 streamBaseUrl 时退回 location.origin', () => {
  const client = loadClient({
    location: { protocol: 'http:', host: '127.0.0.1:1145', origin: 'http://127.0.0.1:1145', hash: '', replace() {} },
  })
  assert.equal(
    client.__testing.websocketUrl('/pcwork/preview/stream.ws'),
    'ws://127.0.0.1:1145/pcwork/preview/stream.ws',
  )
})

test('设置页：基础与高级两组，字段都按 SettingsFormModel 的规格提交', () => {
  const client = loadClient()
  const shell = fakeShell()
  const { ctx } = fakeContext({
    services: {
      sidebarRightTabs: shell.sidebarRightTabs,
      slots: shell.slots,
      configForms: fakeConfigForms(['pcwork']),
      locale: fakeLocale(),
    },
  })
  client.apply(ctx)

  const page = shell.bodies.find((body) => body.name === 'settings.section').component
  const field = () => ({ text: '0', overridden: false, invalid: false })
  const fields = {
    streamCodec: { text: 'auto', overridden: false, invalid: false },
    streamTransport: { text: 'auto', overridden: false, invalid: false },
    streamFps: { text: '30', overridden: false, invalid: false },
    streamWidth: field(),
    streamHeight: field(),
    desktopWidth: field(),
    desktopHeight: field(),
    previewAspect: { text: 'auto', overridden: false, invalid: false },
    pipMode: { text: 'auto', overridden: false, invalid: false },
    idleCloseSeconds: { text: '300', overridden: false, invalid: false },
    idleRenewMaxSeconds: { text: '3600', overridden: false, invalid: false },
    browserPath: { text: 'C:/Chrome/chrome.exe', overridden: true, invalid: false },
    browserDriver: { text: 'none', overridden: true, invalid: false },
    passwordMode: { text: 'env', overridden: true, invalid: false },
    passwordEnvVar: { text: 'PCWORK_TEST_PASSWORD', overridden: true, invalid: false },
    keepSessionWhenClosed: { text: 'true', overridden: true, invalid: false },
    takeOverForeignChildSession: { text: 'true', overridden: true, invalid: false },
  }
  const edits = []
  const props = {
    t: (key) => key,
    usePcworkSettings: (select) => select({
      shell: { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false },
      fields,
    }),
    edit: (name, text) => edits.push([name, text]),
    resetField: () => {},
    save: () => {},
    discard: () => {},
  }

  const rendered = page(props)
  assert.equal(rendered.props.children[0].props.children, 'title')
  assert.equal(rendered.props.children[1].props.children, 'intro')
  const formChildren = [...rendered.props.children[2].props.children]
  const tablist = formChildren[0]
  assert.equal(tablist.props.role, 'tablist')
  assert.deepEqual(Array.from(tablist.props.children, (tab) => tab.props.children), ['tabBasic', 'tabAdvanced'])
  assert.equal(tablist.props.children[0].props['aria-selected'], 'true')
  assert.equal(tablist.props.children[1].props['aria-selected'], 'false')

  const children = [...formChildren[1].props.children]
  assert.deepEqual(children.map((child) => child.props.id), [
    'pcwork-settings-codec',
    'pcwork-settings-transport',
    'pcwork-settings-fps',
    'pcwork-settings-output',
    'pcwork-settings-desktop',
    'pcwork-settings-preview-aspect',
    'pcwork-settings-pip',
    'pcwork-settings-idle-close',
    'pcwork-settings-idle-renew',
  ])
  const advanced = [...formChildren[2].props.children]
  assert.deepEqual(advanced.filter((child) => child.props.id).map((child) => child.props.id), [
    'pcwork-settings-browser-path',
    'pcwork-settings-browser-driver',
    'pcwork-settings-keep-session',
    'pcwork-settings-take-over',
    'pcwork-settings-password-mode',
    'pcwork-settings-password-env-var',
  ])

  // 选项组是组件，渲染器才会把它展开；这里直接调一次拿到它的 DOM 描述
  const control = (element) => {
    const field = element.type(element.props)
    return field.props.children[1]
  }
  // 传输偏好：默认自动，选了 WebCodecs 就按它提交
  assert.equal(control(children[1]).props.value, 'auto')
  control(children[1]).props.onChange('webcodecs')
  assert.deepEqual(edits, [['streamTransport', 'webcodecs']])

  edits.length = 0
  assert.equal(control(children[4]).props.value, '0x0')
  control(children[4]).props.onChange('1920x1080')
  assert.deepEqual(edits, [['desktopWidth', '1920'], ['desktopHeight', '1080']])

  // 输出尺寸也可以直接填宽高；只填一边时补齐另一边，避免被当成原始尺寸
  edits.length = 0
  const outputField = children[3].type(children[3].props)
  const outputSizes = outputField.props.children[3].type(outputField.props.children[3].props)
  const outputWidth = outputSizes.props.children[0].props.children[1]
  outputWidth.props.onChange({ target: { value: '2560' } })
  assert.deepEqual(edits, [['streamWidth', '2560'], ['streamHeight', '720']])

  // 预设之外的分辨率可以直接填宽高；只填一边时补齐另一边，避免被当成跟随主显示器
  edits.length = 0
  const desktopField = children[4].type(children[4].props)
  const sizes = desktopField.props.children[3].type(desktopField.props.children[3].props)
  const widthInput = sizes.props.children[0].props.children[1]
  widthInput.props.onChange({ target: { value: '1920' } })
  assert.deepEqual(edits, [['desktopWidth', '1920'], ['desktopHeight', '800']])

  assert.equal(control(children[5]).props.value, 'auto')
  edits.length = 0
  control(children[5]).props.onChange('16:9')
  assert.deepEqual(edits, [['previewAspect', '16:9']])

  assert.equal(control(children[6]).props.value, 'auto')
  control(children[6]).props.onChange('manual')
  assert.deepEqual(edits, [
    ['previewAspect', '16:9'],
    ['pipMode', 'manual'],
  ])

  edits.length = 0
  const idleClose = children[7].type(children[7].props).props.children[1]
  assert.equal(idleClose.props.value, '300')
  idleClose.props.onChange({ target: { value: '600' } })
  assert.deepEqual(edits, [['idleCloseSeconds', '600']])

  edits.length = 0
  const idleRenew = children[8].type(children[8].props).props.children[1]
  assert.equal(idleRenew.props.value, '3600')
  idleRenew.props.onChange({ target: { value: '1800' } })
  assert.deepEqual(edits, [['idleRenewMaxSeconds', '1800']])

  // 高级页：浏览器路径、驱动、会话策略与凭据来源
  const browserPath = advanced[2].type(advanced[2].props).props.children[1]
  assert.equal(browserPath.props.value, 'C:/Chrome/chrome.exe')
  edits.length = 0
  browserPath.props.onChange({ target: { value: 'D:/Edge/msedge.exe' } })
  assert.deepEqual(edits, [['browserPath', 'D:/Edge/msedge.exe']])

  const browserDriver = advanced[3].type(advanced[3].props).props.children[1]
  assert.equal(browserDriver.props.value, 'none')
  browserDriver.props.onChange('playwright-cli')
  assert.deepEqual(edits, [['browserPath', 'D:/Edge/msedge.exe'], ['browserDriver', 'playwright-cli']])

  const keepSession = advanced[5].type(advanced[5].props).props.children[1]
  assert.equal(keepSession.props.value, 'true')
  keepSession.props.onChange('false')
  assert.deepEqual(edits, [
    ['browserPath', 'D:/Edge/msedge.exe'],
    ['browserDriver', 'playwright-cli'],
    ['keepSessionWhenClosed', 'false'],
  ])

  const takeOver = advanced[6].type(advanced[6].props).props.children[1]
  assert.equal(takeOver.props.value, 'true')
  takeOver.props.onChange('false')

  const passwordMode = advanced[8].type(advanced[8].props).props.children[1]
  assert.equal(passwordMode.props.value, 'env')
  passwordMode.props.onChange('none')

  edits.length = 0
  const passwordEnvVar = advanced[9].type(advanced[9].props).props.children[1]
  assert.equal(passwordEnvVar.props.value, 'PCWORK_TEST_PASSWORD')
  passwordEnvVar.props.onChange({ target: { value: 'OTHER_PASSWORD' } })
  assert.deepEqual(edits, [['passwordEnvVar', 'OTHER_PASSWORD']])
})

test('画中画比例从画布尺寸来，不假定 16:9', () => {
  const { frameRatio } = loadClient().__testing
  assert.equal(frameRatio({ width: 1024, height: 768, getBoundingClientRect: () => ({ width: 0, height: 0 }) }), 1024 / 768)
  assert.equal(frameRatio({ width: 0, height: 0, getBoundingClientRect: () => ({ width: 1920, height: 1080 }) }), 1920 / 1080)
  assert.equal(frameRatio({ width: 0, height: 0, getBoundingClientRect: () => ({ width: 0, height: 0 }) }), 1)
})

test('预览比例：auto 用桌面分辨率，固定比例覆盖桌面', () => {
  const { desktopAspectRatio } = loadClient().__testing
  assert.equal(desktopAspectRatio({ width: 1600, height: 1000 }, 'auto'), '1600 / 1000')
  assert.equal(desktopAspectRatio({ width: 1600, height: 1000 }, '21:9'), '21 / 9')
  assert.equal(desktopAspectRatio(undefined, '16:10'), '16 / 10')
  assert.equal(desktopAspectRatio(undefined, 'auto'), undefined)
})

test('画中画目标：手动模式只在用户点过显示之后出现', () => {
  const { pipVisibleTargets } = loadClient().__testing
  const desktop = { id: 'desktop', since: '2026-01-01T00:00:00.000Z' }
  const browser = { id: 'browser:main', since: '2026-01-01T00:00:01.000Z' }
  const closed = new Set(['desktop@2026-01-01T00:00:00.000Z'])

  // vm 里返回的数组原型不同，先摊平成本域的数组再比
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'manual', false, closed)), [], '手动模式下没人点过就不出现')
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'manual', true, closed)), [browser], '点过显示也要跳过已经关掉的')
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'auto', false, closed)), [browser], '自动模式按关掉的记录过滤')
})