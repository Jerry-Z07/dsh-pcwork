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
      ...(globals.pcworkBoot === undefined ? {} : { pcworkBoot: globals.pcworkBoot }),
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
  return {
    models,
    SettingsForm: 'SettingsForm',
    SegmentedControl: 'SegmentedControl',
    SettingsValueField: 'SettingsValueField',
    Switch: 'Switch',
    Tag: 'Tag',
    SettingsFormModel,
  }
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

test('设置页：命名空间被服务时挂到插件设置槽位，不再被服务时摘掉', async () => {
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

  const pages = () => shell.bodies.filter((body) => body.name === 'plugins.bundle.config')
  assert.equal(pages().length, 1)
  assert.equal(pages()[0].key, 'dsh-pcwork')
  assert.equal(pages()[0].locale, 'dsh-pcwork/settings')
  assert.ok(shell.injections.includes('plugins.bundle.config'))
  assert.equal(
    shell.bodies.filter((body) => body.name === 'settings.section' || body.name === 'settings.section.icon').length,
    0,
    '设置窗口左侧不再注册 PCWork',
  )
  assert.deepEqual(configForms.ids, ['pcwork'], '命名空间用的是 profile 条目 id')
  assert.deepEqual(locale.dictionaries.map((entry) => entry.ns), ['dsh-pcwork/settings'])
  // 注入面必须把快照 store 收在 hooks 下，渲染器才会绑成 usePcworkSettings
  const injected = pages()[0].inject()
  assert.equal(typeof injected.hooks.pcworkSettings.getSnapshot, 'function')
  assert.equal('pcworkSettings' in injected, false, 'hooks 不能平铺在注入面上')
  for (const name of ['edit', 'resetField', 'save', 'discard']) assert.equal(typeof injected[name], 'function', name)

  configForms.unserve('pcwork')

  assert.equal(pages().length, 0, '命名空间不再被服务时页面应撤下')

  configForms.serve('pcwork')
  assert.equal(pages().length, 1, '重新被服务后页面恢复')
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

/** 把函数组件递归展开成元素树，便于按 props 查找控件。 */
function expandTree(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandTree)
  if (typeof node.type === 'function') return expandTree(node.type(node.props ?? {}))
  const props = node.props ?? {}
  if (props.children === undefined) return node
  return { ...node, props: { ...props, children: expandTree(props.children) } }
}

function walkTree(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  walkTree(node.props?.children, visit)
}

function collectTree(tree, predicate) {
  const found = []
  walkTree(tree, (node) => { if (predicate(node)) found.push(node) })
  return found
}

function findById(tree, id) {
  return collectTree(tree, (node) => node.props?.id === id)[0]
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  const children = node.props?.children
  if (children === undefined) return ''
  return Array.isArray(children) ? children.map(textOf).join('') : textOf(children)
}

/** 28 个配置键的默认字段快照，测试按需覆盖。 */
function makeFields(overrides = {}) {
  const base = {
    previewMode: 'web', previewAspect: 'auto', pipMode: 'auto', streamTransport: 'auto',
    streamCodec: 'auto', streamFps: '30', streamBitrate: '0', streamWidth: '0', streamHeight: '0',
    ffmpegPath: '', desktopWidth: '0', desktopHeight: '0', windowAutoPark: 'true',
    idleCloseSeconds: '300', idleRenewMaxSeconds: '3600', sessionHud: 'true',
    keepSessionWhenClosed: 'false', takeOverForeignChildSession: 'false', passwordMode: 'dpapi',
    passwordEnvVar: 'PCWORK_DESKTOP_PASSWORD', browserPath: '', browserDriver: 'auto',
    mainDesktopHud: 'true', mainDesktopElevate: 'true', inputQuietMs: '500',
    inputQuietMaxWaitMs: '1000', uiEffectWaitMs: '500', execPromoteOnTimeout: 'true',
  }
  const fields = {}
  for (const [key, text] of Object.entries(base)) {
    fields[key] = { text, overridden: false, invalid: false }
  }
  for (const [key, patch] of Object.entries(overrides)) fields[key] = { ...fields[key], ...patch }
  return fields
}

function pageProps(fields, shell = {}, actions = {}) {
  const calls = { edits: [], resets: [], saves: 0, discards: 0 }
  const props = {
    view: 'page',
    t: (key) => key,
    usePcworkSettings: (select) => select({
      shell: {
        available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false,
        ...shell,
      },
      fields,
    }),
    edit: (name, text) => calls.edits.push([name, text]),
    resetField: (name) => calls.resets.push(name),
    save: () => { calls.saves += 1 },
    discard: () => { calls.discards += 1 },
    ...actions,
  }
  return { calls, props }
}

async function loadSettingsPage(globals = {}) {
  const client = loadClient(globals)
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
  const entry = shell.bodies.find((body) => body.name === 'plugins.bundle.config')
  return entry.component
}

/** 字段键到渲染树里控件 id 的映射：宽高组合共享两个底层输入。 */
function controlIdOf(field) {
  if (field === 'streamWidth') return 'pcwork-settings-streamSize-width'
  if (field === 'streamHeight') return 'pcwork-settings-streamSize-height'
  if (field === 'desktopWidth') return 'pcwork-settings-desktopSize-width'
  if (field === 'desktopHeight') return 'pcwork-settings-desktopSize-height'
  return `pcwork-settings-${field}`
}

test('设置页：28 个配置键各有规格，码率按 Mbps 换算，zh/en 字典键一致', () => {
  const primitives = fakePrimitives()
  const loader = createClientLoader({
    globals: { window: {} },
    react: {
      createElement: () => null,
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useRef: (init) => ({ current: init }),
    },
    primitives,
  })
  const settings = loader.chunks.settings
  assert.equal(settings.SETTINGS_FIELDS.length, 28)
  assert.equal(new Set(settings.SETTINGS_FIELDS).size, 28)
  assert.deepEqual(
    [...Object.keys(settings.SETTINGS_DICTIONARY.zh)].sort(),
    [...Object.keys(settings.SETTINGS_DICTIONARY.en)].sort(),
  )

  settings.createSettingsController({
    getSnapshot: () => ({ revision: 1 }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const specs = primitives.models[0].specs
  assert.equal(specs.length, 28)
  assert.deepEqual(
    [...specs.map((spec) => spec.field)].sort(),
    [...settings.SETTINGS_FIELDS].sort(),
  )

  const parsedClear = settings.bitrateSpec.parse('0')
  assert.equal(parsedClear.kind, 'clear')
  const parsedSet = settings.bitrateSpec.parse('12.5')
  assert.equal(parsedSet.kind, 'set')
  assert.equal(parsedSet.value, 12500000)
  assert.equal(settings.bitrateSpec.parse('abc'), undefined)
  assert.equal(settings.bitrateSpec.parse('-1'), undefined)
  assert.equal(settings.bitrateSpec.parse(''), undefined)
  assert.equal(settings.bitrateSpec.format(12500000), '12.5')
  assert.equal(settings.bitrateSpec.format(0), '0')
  assert.equal(settings.bitrateSpec.format(undefined), '0')
  assert.equal(settings.numberSpec('streamFps', 30, 1).parse('0'), undefined, '帧率不能暂存 0')
})

test('设置页：七个分组铺开 28 个字段，条件显隐与控件交互', async () => {
  const page = await loadSettingsPage()
  const fields = makeFields()
  const { calls, props } = pageProps(fields)
  let tree = expandTree(page(props))

  const titles = collectTree(tree, (node) => node.type === 'h3' && String(node.props?.className ?? '').includes('pcw-set-group-title'))
  assert.deepEqual(titles.map(textOf), [
    'groupView', 'groupPicture', 'groupDesktop', 'groupLauncher', 'groupCredential', 'groupBrowser', 'groupMain',
  ])

  for (const field of Object.keys(fields)) {
    if (field === 'passwordEnvVar' || field === 'browserPath' || field === 'browserDriver') continue
    assert.ok(findById(tree, controlIdOf(field)), `缺少 ${field} 的控件`)
  }
  assert.ok(findById(tree, 'pcwork-settings-browserAccess'))
  assert.ok(findById(tree, 'pcwork-settings-browserExtension'))

  const previewMode = findById(tree, 'pcwork-settings-previewMode')
  assert.equal(previewMode.type, 'SegmentedControl')
  assert.equal(previewMode.props.value, 'web')
  previewMode.props.onChange('client')
  assert.deepEqual(calls.edits, [['previewMode', 'client']])

  calls.edits.length = 0
  findById(tree, 'pcwork-settings-output').props.onChange('1920x1080')
  assert.deepEqual(calls.edits, [['streamWidth', '1920'], ['streamHeight', '1080']])

  calls.edits.length = 0
  findById(tree, 'pcwork-settings-streamSize-width').props.onChange({ target: { value: '2560' } })
  assert.deepEqual(calls.edits, [['streamWidth', '2560'], ['streamHeight', '720']])

  calls.edits.length = 0
  const hudRow = findById(tree, 'pcwork-settings-mainDesktopHud')
  const hudSwitch = collectTree(hudRow, (node) => node.type === 'Switch')[0]
  assert.equal(hudSwitch.props.checked, true)
  assert.equal(hudSwitch.props.describedBy, 'pcwork-settings-mainDesktopHud-hint')
  assert.ok(findById(tree, 'pcwork-settings-mainDesktopHud-hint'))
  hudSwitch.props.onChange(false)
  assert.deepEqual(calls.edits, [['mainDesktopHud', 'false']])

  fields.previewMode.text = 'client'
  tree = expandTree(page(props))
  assert.equal(findById(tree, 'pcwork-settings-pipMode'), undefined)
  assert.equal(findById(tree, 'pcwork-settings-streamTransport'), undefined)
  fields.previewMode.text = 'web'
  tree = expandTree(page(props))
  assert.ok(findById(tree, 'pcwork-settings-pipMode'))
  assert.ok(findById(tree, 'pcwork-settings-streamTransport'))

  // 凭据通道按模式只显示对应控件
  assert.ok(findById(tree, 'pcwork-settings-password-input'))
  assert.equal(findById(tree, 'pcwork-settings-passwordEnvVar'), undefined)
  assert.equal(collectTree(tree, (node) => node.props?.role === 'note').length, 0)

  fields.passwordMode.text = 'env'
  tree = expandTree(page(props))
  assert.ok(findById(tree, 'pcwork-settings-passwordEnvVar'))
  assert.equal(findById(tree, 'pcwork-settings-password-input'), undefined)
  assert.equal(collectTree(tree, (node) => node.props?.role === 'note').length, 0)

  fields.passwordMode.text = 'none'
  tree = expandTree(page(props))
  const notes = collectTree(tree, (node) => node.props?.role === 'note')
  assert.equal(notes.length, 1)
  assert.equal(textOf(notes[0]), 'passwordNoneNote')
  assert.equal(findById(tree, 'pcwork-settings-password-input'), undefined)
  assert.equal(findById(tree, 'pcwork-settings-passwordEnvVar'), undefined)

  // 空闲自动关闭为 0 时续期禁用并换提示
  fields.passwordMode.text = 'dpapi'
  fields.idleCloseSeconds.text = '0'
  tree = expandTree(page(props))
  const idleRenew = findById(tree, 'pcwork-settings-idleRenewMaxSeconds')
  assert.equal(idleRenew.props.disabled, true)
  assert.equal(idleRenew.props.hint, 'idleRenewDisabledHint')

  // 非法字段把 invalid 传给宿主的 SettingsValueField
  fields.idleCloseSeconds.text = '300'
  fields.inputQuietMs.invalid = true
  tree = expandTree(page(props))
  assert.equal(findById(tree, 'pcwork-settings-inputQuietMs').props.invalid, true)
})

test('设置页：浏览器接入方式默认浏览器插件，独立浏览器才显示路径与驱动', async () => {
  const extensionPage = await loadSettingsPage()
  let tree = expandTree(extensionPage(pageProps(makeFields()).props))
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'extension')
  assert.ok(findById(tree, 'pcwork-settings-browserExtension'))
  assert.equal(findById(tree, 'pcwork-settings-browserPath'), undefined)
  assert.equal(findById(tree, 'pcwork-settings-browserDriver'), undefined)

  const cdpPage = await loadSettingsPage({ pcworkBoot: { browserMode: 'cdp', browserExtension: 'auto' } })
  tree = expandTree(cdpPage(pageProps(makeFields()).props))
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'cdp')
  assert.equal(findById(tree, 'pcwork-settings-browserExtension'), undefined)
  assert.ok(findById(tree, 'pcwork-settings-browserPath'))
  assert.ok(findById(tree, 'pcwork-settings-browserDriver'))

  const dshPage = await loadSettingsPage({ pcworkBoot: { browserMode: 'dsh-browser', browserExtension: 'auto' } })
  tree = expandTree(dshPage(pageProps(makeFields()).props))
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'dsh-browser')
  assert.equal(
    collectTree(tree, (node) => node.props?.role === 'note' && textOf(node) === 'browserDshNote').length,
    1,
  )
  assert.equal(findById(tree, 'pcwork-settings-browserPath'), undefined)

  const nonePage = await loadSettingsPage({ pcworkBoot: { browserMode: 'none', browserExtension: 'auto' } })
  tree = expandTree(nonePage(pageProps(makeFields()).props))
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'none')
  assert.equal(
    collectTree(tree, (node) => node.props?.role === 'note' && textOf(node) === 'browserNoneNote').length,
    1,
  )
  assert.equal(findById(tree, 'pcwork-settings-browserExtension'), undefined)
})

test('设置页：切换浏览器接入方式并应用后调用 /browser-choice，成功后不再可应用', async () => {
  const states = []
  let stateIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
    }),
    useState(initial) {
      const index = stateIndex
      stateIndex += 1
      if (!(index in states)) states[index] = initial
      return [states[index], (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }]
    },
    useEffect: () => {},
  }
  const requests = []
  const loader = createClientLoader({
    globals: {
      pcworkBoot: {
        apiRoute: '/pcwork/api',
        previewRoute: '/pcwork/preview',
        browserMode: 'extension',
        browserExtension: 'auto',
      },
      fetch: async (url, init) => {
        requests.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
    },
    react,
    primitives: fakePrimitives(),
  })
  const { PcworkSettingsPage } = loader.chunks.settings
  const fields = makeFields({ passwordMode: { text: 'none' } })
  const { props } = pageProps(fields)
  const render = () => {
    stateIndex = 0
    return PcworkSettingsPage(props)
  }

  let tree = expandTree(render())
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'extension')
  assert.ok(findById(tree, 'pcwork-settings-browserExtension'))
  assert.equal(findById(tree, 'pcwork-settings-browserPath'), undefined)

  const accessElement = collectTree(
    render(),
    (node) => node.props?.id === 'pcwork-settings-browserAccess' && typeof node.type === 'function',
  )[0]
  accessElement.props.onSelect({ value: 'cdp' })
  tree = expandTree(render())
  assert.equal(findById(tree, 'pcwork-settings-browserAccess').props.value, 'cdp')
  assert.ok(findById(tree, 'pcwork-settings-browserPath'))
  assert.ok(findById(tree, 'pcwork-settings-browserDriver'))
  assert.equal(findById(tree, 'pcwork-settings-browserExtension'), undefined)

  const applyButton = collectTree(tree, (node) => node.type === 'button' && textOf(node) === 'browserChoiceApply')[0]
  assert.equal(applyButton.props.disabled, false)
  applyButton.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(requests, [{
    url: '/pcwork/api/browser-choice',
    method: 'POST',
    body: { browserMode: 'cdp', browserExtension: 'auto' },
  }])

  tree = expandTree(render())
  assert.ok(collectTree(tree, (node) => node.props?.role === 'status' && textOf(node) === 'browserChoiceSaved')[0])
  const savedApply = collectTree(tree, (node) => node.type === 'button' && textOf(node) === 'browserChoiceApply')[0]
  assert.equal(savedApply.props.disabled, true, '保存后不再可应用')
})

test('设置页：只读、保存中、失败与放弃/保存/恢复默认行为', async () => {
  const page = await loadSettingsPage()
  const fields = makeFields()
  const { calls, props } = pageProps(fields)
  const findButton = (root, text) => collectTree(root, (node) => node.type === 'button' && textOf(node) === text)[0]
  let tree = expandTree(page(props))

  assert.equal(findButton(tree, 'save').props.disabled, true)
  assert.equal(findButton(tree, 'discard').props.disabled, true)

  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: true, dirty: true, invalid: false, saving: false, failed: false },
    fields,
  })
  tree = expandTree(page(props))
  assert.equal(findButton(tree, 'save').props.disabled, false)
  assert.equal(findButton(tree, 'discard').props.disabled, false)
  assert.ok(collectTree(tree, (node) => node.type === 'p' && textOf(node) === 'unsaved')[0])
  findButton(tree, 'discard').props.onClick()
  assert.equal(calls.discards, 1)

  const form = collectTree(tree, (node) => node.type === 'form')[0]
  let prevented = false
  form.props.onSubmit({ preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(calls.saves, 1)

  // 有非法字段时不能保存
  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: true, dirty: true, invalid: true, saving: false, failed: false },
    fields,
  })
  tree = expandTree(page(props))
  assert.equal(findButton(tree, 'save').props.disabled, true)
  const invalidForm = collectTree(tree, (node) => node.type === 'form')[0]
  invalidForm.props.onSubmit({ preventDefault: () => {} })
  assert.equal(calls.saves, 1, '非法时提交不会触发保存')

  // 保存中禁用输入与按钮
  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: true, dirty: true, invalid: false, saving: true, failed: false },
    fields,
  })
  tree = expandTree(page(props))
  assert.equal(findButton(tree, 'saving').props.disabled, true)
  assert.equal(findById(tree, 'pcwork-settings-previewMode').props.disabled, true)
  assert.equal(collectTree(findById(tree, 'pcwork-settings-mainDesktopHud'), (node) => node.type === 'Switch')[0].props.disabled, true)
  assert.equal(findById(tree, 'pcwork-settings-inputQuietMs').props.disabled, true)

  // 保存失败：提示 role=alert，放弃可用
  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: true },
    fields,
  })
  tree = expandTree(page(props))
  const alert = collectTree(tree, (node) => node.props?.role === 'alert')[0]
  assert.equal(textOf(alert), 'saveFailed')
  assert.equal(findButton(tree, 'discard').props.disabled, false)

  // 只读：提示条 + 控件全部禁用
  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: false, dirty: false, invalid: false, saving: false, failed: false },
    fields,
  })
  tree = expandTree(page(props))
  const readonly = collectTree(tree, (node) => node.props?.className === 'pcw-set-readonly')[0]
  assert.equal(readonly.props.role, 'status')
  assert.equal(textOf(readonly), 'readOnly')
  assert.equal(findById(tree, 'pcwork-settings-previewMode').props.disabled, true)
  assert.equal(findById(tree, 'pcwork-settings-inputQuietMs').props.disabled, true)

  // 已覆盖的开关行有徽标与恢复默认
  props.usePcworkSettings = (select) => select({
    shell: { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false },
    fields,
  })
  fields.mainDesktopHud.overridden = true
  tree = expandTree(page(props))
  const row = findById(tree, 'pcwork-settings-mainDesktopHud')
  const tag = collectTree(row, (node) => node.type === 'Tag')[0]
  assert.equal(textOf(tag), 'overridden')
  const reset = collectTree(row, (node) => node.type === 'button' && String(node.props?.className ?? '').includes('pcw-reset'))[0]
  reset.props.onClick()
  assert.deepEqual(calls.resets, ['mainDesktopHud'])
})

test('设置页：不可用、非页面视图与卸载清理', async () => {
  const page = await loadSettingsPage()
  const fields = makeFields()
  const { props } = pageProps(fields, { available: false })
  const unavailable = page(props)
  assert.equal(unavailable.type, 'p')
  assert.equal(unavailable.props.role, 'status')
  assert.equal(textOf(unavailable), 'unavailable')
  assert.equal(collectTree(unavailable, (node) => node.props?.id !== undefined).length, 0)

  const { props: otherProps } = pageProps(fields)
  otherProps.view = 'overview'
  assert.equal(page(otherProps), null)

  const effects = []
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
    }),
    useState: (init) => [init, () => {}],
    useEffect: (effect) => { effects.push(effect) },
    useRef: (init) => ({ current: init }),
  }
  const loader = createClientLoader({ globals: { window: {} }, react, primitives: fakePrimitives() })
  const { PcworkSettingsPage } = loader.chunks.settings
  const { calls: unmountCalls, props: unmountProps } = pageProps(makeFields())
  PcworkSettingsPage(unmountProps)
  assert.equal(effects.length, 1)
  const cleanup = effects[0]()
  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.equal(unmountCalls.discards, 1)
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
