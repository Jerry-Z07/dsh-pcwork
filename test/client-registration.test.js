// 客户端注册段的双入口：装了 dsh-better-sidebar 进它的 tab 名册，没装注册成 shell 右栏自带的
// tab 类型。两条路互斥，且与加载顺序无关：better-sidebar 排在后面到场时也要接管。
// 这里不跑真浏览器：用 test-support/client-loader.js 执行主文件与 chunk 注册，
// 再喂一个只实现用到的几个 cordis 行为的假上下文，注册动作本身就是要验的结果。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

/** 用客户端 loader 替身执行入口，返回主模块对象。 */
function loadClient(globals = {}) {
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
  return createClientLoader({
    globals: {
      ...(globals.location === undefined ? {} : { location: globals.location }),
      ...(globals.transport === undefined ? {} : { __DSH_TRANSPORT__: globals.transport }),
    },
    react,
    primitives: fakePrimitives(),
  }).client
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

test('没有 dsh-better-sidebar：注册成 shell 右栏的 tab 类型与内容', async () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx } = fakeContext({ services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots } })

  await client.apply(ctx)

  assert.equal(better.tabs.length, 0)
  assert.equal(shell.types.length, 2)
  const pcworkType = shell.types.find((type) => type.kind === 'pcwork')
  const assistType = shell.types.find((type) => type.kind === 'pcwork-assist')
  assert.deepEqual(
    {
      id: pcworkType.id,
      kind: pcworkType.kind,
      keepMounted: pcworkType.keepMounted,
      priority: pcworkType.priority,
      title: pcworkType.title(),
    },
    { id: 'dsh-pcwork', kind: 'pcwork', keepMounted: true, priority: 'extension', title: 'PCWork' },
  )
  assert.deepEqual(
    { id: assistType.id, title: assistType.title(), keepMounted: assistType.keepMounted },
    { id: 'dsh-pcwork-assist', title: '请求协助', keepMounted: true },
  )
  // guide 数组建在 vm 的 realm 里，先摊回本 realm 再比，免得原型不同被判不等
  assert.deepEqual([...pcworkType.guide].map((entry) => `${entry.id}/${entry.order}/${entry.title()}`), ['pcwork/5/PCWork'])
  assert.ok(shell.injections.includes('conversation.composer'))
  assert.equal(shell.injections.filter((name) => name === 'sidebar.right.pane.tab').length, 2)
  assert.equal(shell.injections.filter((name) => name === 'shell.overlay').length, 2)
  const pcworkBody = shell.bodies.find((body) => body.name === 'sidebar.right.pane.tab' && body.key === 'dsh-pcwork')
  const assistBody = shell.bodies.find((body) => body.name === 'sidebar.right.pane.tab' && body.key === 'dsh-pcwork-assist')
  assert.equal(typeof pcworkBody.component, 'function')
  assert.equal(typeof assistBody.component, 'function')
  const overlay = shell.bodies.find((body) => body.id === 'pcwork-pip')
  assert.equal(overlay.id, 'pcwork-pip')
  assert.equal(overlay.order, 500)
  assert.equal(overlay.label, 'PCWork 预览画面')
  assert.equal(typeof overlay.component, 'function')
  const onboarding = shell.bodies.find((body) => body.id === 'pcwork-onboarding')
  assert.equal(onboarding.name, 'shell.overlay')
  assert.equal(onboarding.order, 400)
  assert.equal(typeof onboarding.component, 'function')
})

test('装了 dsh-better-sidebar：只进它的名册，不再注册 shell 右栏', async () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx } = fakeContext({
    services: { betterSidebar: better, sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots },
  })

  await client.apply(ctx)

  assert.equal(better.tabs.length, 2)
  const pcworkTab = better.tabs.find((tab) => tab.id === 'pcwork')
  const assistTab = better.tabs.find((tab) => tab.id === 'pcwork-assist')
  assert.deepEqual(
    { id: pcworkTab.id, title: pcworkTab.title, order: pcworkTab.order, single: pcworkTab.single },
    { id: 'pcwork', title: 'PCWork', order: 5, single: true },
  )
  assert.equal(assistTab.title, '请求协助')
  assert.equal(typeof pcworkTab.component, 'function')
  assert.equal(typeof assistTab.component, 'function')
  assert.equal(shell.types.length, 0)
  assert.equal(shell.injections.filter((name) => name === 'shell.overlay').length, 2)
  assert.equal(shell.injections.filter((name) => name === 'sidebar.right.pane.tab').length, 0)
})

test('dsh-better-sidebar 后到场：摘掉 shell 右栏入口，换成它的名册', async () => {
  const client = loadClient()
  const shell = fakeShell()
  const better = fakeBetterSidebar()
  const { ctx, provide } = fakeContext({
    services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots },
  })

  await client.apply(ctx)
  const tabBodies = () => shell.bodies.filter((body) => body.name === 'sidebar.right.pane.tab')
  assert.equal(shell.types.length, 2)
  assert.equal(tabBodies().length, 2)

  provide('betterSidebar', better)

  assert.equal(better.tabs.length, 2)
  assert.equal(shell.types.length, 0, 'tab 类型应被撤销')
  assert.equal(tabBodies().length, 0, 'tab 内容应被撤销')
})

test('原生入口的 tab 内容把 tab 可见性交给面板', async () => {
  const client = loadClient()
  const shell = fakeShell()
  const { ctx } = fakeContext({ services: { sidebarRightTabs: shell.sidebarRightTabs, slots: shell.slots } })

  await client.apply(ctx)
  const body = shell.bodies.find((entry) => entry.name === 'sidebar.right.pane.tab' && entry.key === 'dsh-pcwork').component
  const hidden = body({ useTabInfo: () => ({ tab: { visible: false } }) })
  const shown = body({ useTabInfo: () => ({ tab: { visible: true } }) })

  assert.equal(hidden.props.visible, false)
  assert.equal(shown.props.visible, true)
})

test('设置页：命名空间被服务时挂到设置菜单分区，不再被服务时摘掉', async () => {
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

  await client.apply(ctx)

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

test('设置页：基础与高级两组，字段都按 SettingsFormModel 的规格提交', async () => {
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
  await client.apply(ctx)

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
    previewMode: { text: 'web', overridden: false, invalid: false },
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
  assert.deepEqual(children.filter((child) => child.props.id).map((child) => child.props.id), [
    'pcwork-settings-mode',
    'pcwork-settings-codec',
    'pcwork-settings-fps',
    'pcwork-settings-output',
    'pcwork-settings-preview-aspect',
    'pcwork-settings-pip',
    'pcwork-settings-transport',
    'pcwork-settings-desktop',
    'pcwork-settings-idle-close',
    'pcwork-settings-idle-renew',
  ])
  assert.deepEqual(children.filter((child) => child.type === 'h3').map((child) => child.props.children), [
    'groupPicture',
    'groupView',
    'groupDesktop',
    'groupSessionBasic',
  ])
  const advanced = [...formChildren[2].props.children]
  assert.deepEqual(advanced.filter((child) => child.props.id).map((child) => child.props.id), [
    'pcwork-settings-browser-path',
    'pcwork-settings-browser-driver',
    'pcwork-settings-keep-session',
    'pcwork-settings-take-over',
    'pcwork-settings-password-mode',
    'pcwork-settings-password',
    'pcwork-settings-password-env-var',
  ])

  // 选项组是组件，渲染器才会把它展开；这里直接调一次获取到它的 DOM 描述
  const byId = new Map(children.filter((child) => child.props.id).map((child) => [child.props.id, child]))
  const control = (id) => {
    const element = byId.get(id)
    const field = element.type(element.props)
    return field.props.children[1]
  }

  // 桌面模式：默认网页模式，选了窗口模式就按 client 提交
  assert.equal(control('pcwork-settings-mode').props.value, 'web')
  control('pcwork-settings-mode').props.onChange('client')
  assert.deepEqual(edits, [['previewMode', 'client']])

  edits.length = 0
  assert.equal(control('pcwork-settings-pip').props.value, 'auto')
  control('pcwork-settings-pip').props.onChange('manual')
  assert.deepEqual(edits, [['pipMode', 'manual']])

  edits.length = 0
  assert.equal(control('pcwork-settings-preview-aspect').props.value, 'auto')
  control('pcwork-settings-preview-aspect').props.onChange('16:9')
  assert.deepEqual(edits, [['previewAspect', '16:9']])

  edits.length = 0
  assert.equal(control('pcwork-settings-transport').props.value, 'auto')
  control('pcwork-settings-transport').props.onChange('webcodecs')
  assert.deepEqual(edits, [['streamTransport', 'webcodecs']])

  edits.length = 0
  assert.equal(control('pcwork-settings-desktop').props.value, '0x0')
  control('pcwork-settings-desktop').props.onChange('1920x1080')
  assert.deepEqual(edits, [['desktopWidth', '1920'], ['desktopHeight', '1080']])

  // 输出尺寸也可以直接填宽高；只填一边时补齐另一边，避免被当成原始尺寸
  edits.length = 0
  const outputChoice = byId.get('pcwork-settings-output')
  const outputField = outputChoice.type(outputChoice.props)
  const outputSizes = outputField.props.children[3].type(outputField.props.children[3].props)
  const outputWidth = outputSizes.props.children[0].props.children[1]
  outputWidth.props.onChange({ target: { value: '2560' } })
  assert.deepEqual(edits, [['streamWidth', '2560'], ['streamHeight', '720']])

  // 预设之外的分辨率可以直接填宽高；只填一边时补齐另一边，避免被当成跟随主显示器
  edits.length = 0
  const desktopChoice = byId.get('pcwork-settings-desktop')
  const desktopField = desktopChoice.type(desktopChoice.props)
  const sizes = desktopField.props.children[3].type(desktopField.props.children[3].props)
  const widthInput = sizes.props.children[0].props.children[1]
  widthInput.props.onChange({ target: { value: '1920' } })
  assert.deepEqual(edits, [['desktopWidth', '1920'], ['desktopHeight', '800']])

  edits.length = 0
  const idleClose = byId.get('pcwork-settings-idle-close').type(byId.get('pcwork-settings-idle-close').props).props.children[1]
  assert.equal(idleClose.props.value, '300')
  idleClose.props.onChange({ target: { value: '600' } })
  assert.deepEqual(edits, [['idleCloseSeconds', '600']])

  edits.length = 0
  const idleRenew = byId.get('pcwork-settings-idle-renew').type(byId.get('pcwork-settings-idle-renew').props).props.children[1]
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

  // 设置页的密码框：不影响配置表单，凭据通道不是 DPAPI 时禁用并说明原因
  const passwordField = advanced[9].type(advanced[9].props)
  assert.equal(advanced[9].props.id, 'pcwork-settings-password')
  assert.equal(passwordField.props.children[1].props.children[0].props.type, 'password')
  assert.equal(passwordField.props.children[1].props.children[0].props.disabled, true)
  assert.equal(passwordField.props.children[1].props.children[0].props.autoComplete, 'new-password')

  edits.length = 0
  const passwordEnvVar = advanced[10].type(advanced[10].props).props.children[1]
  assert.equal(passwordEnvVar.props.value, 'PCWORK_TEST_PASSWORD')
  passwordEnvVar.props.onChange({ target: { value: 'OTHER_PASSWORD' } })
  assert.deepEqual(edits, [['passwordEnvVar', 'OTHER_PASSWORD']])

  // 窗口模式下只对浏览器生效的画中画、预览传输与「观看」分组一起隐藏
  fields.previewMode.text = 'client'
  const windowBasic = page(props).props.children[2].props.children[1]
  const windowChildren = [...windowBasic.props.children]
  assert.deepEqual(windowChildren.filter((child) => child !== null && child.props.id).map((child) => child.props.id), [
    'pcwork-settings-mode',
    'pcwork-settings-codec',
    'pcwork-settings-fps',
    'pcwork-settings-output',
    'pcwork-settings-preview-aspect',
    'pcwork-settings-desktop',
    'pcwork-settings-idle-close',
    'pcwork-settings-idle-renew',
  ])
  assert.deepEqual(windowChildren.filter((child) => child !== null && child.type === 'h3').map((child) => child.props.children), [
    'groupPicture',
    'groupDesktop',
    'groupSessionBasic',
  ])
})

test('保存前用最新 revision，冲突后按新 revision 重试一次', async () => {
  const loader = createClientLoader({
    globals: { window: {} },
    react: { createElement: () => null, useState: (init) => [init, () => {}], useEffect: () => {}, useRef: (init) => ({ current: init }) },
    primitives: fakePrimitives(),
  })
  const { revisionSafeScope } = loader.chunks.settings
  const calls = []
  let revision = 3
  const scope = {
    getSnapshot: () => ({ revision }),
    subscribe: () => () => {},
    mutate: async (ops, expected) => {
      calls.push(expected)
      if (calls.length === 1) {
        revision = 4
        return false
      }
      return true
    },
  }
  const accepted = await revisionSafeScope(scope).mutate([{ op: 'set', path: ['x'], value: 1 }], 2)
  assert.equal(accepted, true)
  assert.deepEqual(calls, [3, 4], '先用最新 revision，冲突后按新 revision 重试')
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
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'manual', false, closed)), [], '手动模式下没有用户点过就不出现')
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'manual', true, closed)), [browser], '点过显示也要跳过已经关掉的')
  assert.deepEqual(Array.from(pipVisibleTargets([desktop, browser], 'auto', false, closed)), [browser], '自动模式按关掉的记录过滤')
})

test('画中画显示错误时用 alert 区域播报', () => {
  const preset = new Map([
    [1, {
      id: 'desktop',
      since: '2026-01-01T00:00:00.000Z',
      label: '独立桌面',
      kind: 'desktop',
      agent: { name: 'agent' },
      session: { title: '修登录' },
    }],
    [3, '画中画没能弹出，重试一次。'],
  ])
  let stateIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = stateIndex
      stateIndex += 1
      return [preset.has(index) ? preset.get(index) : initial, () => {}]
    },
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
  }
  const { chunks } = createClientLoader({ globals: { window: {} }, react, primitives: {} })
  const tree = chunks.pip.PcworkPipOverlay()
  const errors = []
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (node === null || typeof node !== 'object') return
    if (String(node.props?.className ?? '').split(/\s+/).includes('pcw-pip-empty')) errors.push(node)
    for (const child of Array.isArray(node.children) ? node.children : [node.children]) walk(child)
  }
  walk(tree)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].props.role, 'alert', '动态错误要交给读屏器立即播报')
  assert.equal(errors[0].children[0], '画中画没能弹出，重试一次。')
})

test('画中画轮询恢复时清掉轮询错误，保留流错误', async () => {
  const target = {
    id: 'desktop',
    since: '2026-01-01T00:00:00.000Z',
    label: '独立桌面',
    kind: 'desktop',
    agent: { name: 'agent' },
    session: { title: '修登录' },
    width: 1280,
    height: 720,
  }
  const watchReplies = [
    { ok: false, status: 500, payload: null },
    { ok: true, status: 200, payload: { mode: 'auto', targets: [target] } },
    { ok: false, status: 500, payload: null },
    { ok: true, status: 200, payload: { mode: 'auto', targets: [target] } },
  ]
  let replyIndex = 0
  const hooks = createPipHooks()
  const timers = new Map()
  let timerId = 0
  const { chunks } = createClientLoader({
    globals: {
      fetch: async (url) => {
        if (url === '/pcwork/api/assist/open') {
          return { ok: true, status: 200, json: async () => ({ ok: true, reused: false, assist: { id: 'assist-1', viewer: { url: '/handoff' } } }) }
        }
        assert.equal(url, '/pcwork/api/watch')
        const reply = watchReplies[replyIndex]
        replyIndex += 1
        return { ok: reply.ok, status: reply.status, json: async () => reply.payload }
      },
      setTimeout: (callback) => {
        timerId += 1
        timers.set(timerId, callback)
        return timerId
      },
      clearTimeout: (id) => { timers.delete(id) },
      window: {
        open: () => null,
      },
    },
    react: hooks.react,
    primitives: {},
  })
  const component = chunks.pip.PcworkPipOverlay
  const initial = hooks.render(component)
  const cleanups = [initial.effects[0](), initial.effects[1]()]

  try {
    await waitFor(() => hooks.states[4] === '本地服务出错了，重试一次。')
    chunks.pip.requestPipShow()
    await waitFor(() => hooks.states[1] === target && hooks.states[4] === null)

    const recovered = hooks.render(component).tree
    assert.deepEqual(pipErrorTexts(recovered), [], '轮询恢复后轮询错误消失')
    const takeOver = findAllNodes(recovered, (node) => node?.type === 'button' && textOfNode(node) === '接管桌面')[0]
    assert.ok(takeOver, '有当前目标时显示接管按钮')

    takeOver.props.onClick()
    await waitFor(() => hooks.states[3] === '浏览器拦下了新窗口：允许弹出窗口后重试')
    assert.deepEqual(pipErrorTexts(hooks.render(component).tree), ['浏览器拦下了新窗口：允许弹出窗口后重试'])

    chunks.pip.requestPipShow()
    await waitFor(() => hooks.states[4] === '本地服务出错了，重试一次。')
    assert.deepEqual(pipErrorTexts(hooks.render(component).tree), ['浏览器拦下了新窗口：允许弹出窗口后重试'], '流错误优先显示')

    chunks.pip.requestPipShow()
    await waitFor(() => hooks.states[4] === null)
    assert.equal(hooks.states[3], '浏览器拦下了新窗口：允许弹出窗口后重试', '轮询恢复不能清掉流错误')
    assert.deepEqual(pipErrorTexts(hooks.render(component).tree), ['浏览器拦下了新窗口：允许弹出窗口后重试'])
  } finally {
    for (const cleanup of cleanups) cleanup?.()
  }
})

function createPipHooks() {
  const states = []
  const refs = []
  let stateIndex = 0
  let refIndex = 0
  let effects = []

  return {
    states,
    react: {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.length === 1 ? children[0] : children }
      },
      useState(initial) {
        const index = stateIndex
        stateIndex += 1
        if (!(index in states)) states[index] = initial
        return [states[index], (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next
        }]
      },
      useEffect(effect) {
        effects.push(effect)
      },
      useRef(initial) {
        const index = refIndex
        refIndex += 1
        if (!(index in refs)) refs[index] = { current: initial }
        return refs[index]
      },
    },
    render(component) {
      stateIndex = 0
      refIndex = 0
      effects = []
      const tree = component()
      return { tree, effects }
    },
  }
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail('等待画中画状态更新超时')
}

function findAllNodes(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  const children = Array.isArray(node.children) ? node.children : [node.children]
  for (const child of children) findAllNodes(child, predicate, found)
  return found
}

function textOfNode(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  const children = Array.isArray(node.children) ? node.children : [node.children]
  return children.map(textOfNode).join('')
}

function pipErrorTexts(tree) {
  return findAllNodes(tree, (node) => String(node.props?.className ?? '').split(/\s+/).includes('pcw-pip-empty'))
    .map(textOfNode)
}
