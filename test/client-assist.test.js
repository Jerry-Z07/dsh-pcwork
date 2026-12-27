// 请求协助的客户端呈现：卡片按钮、标签页内嵌画面与右栏打开逻辑。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

const defaultReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
  }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useCallback: (fn) => fn,
  useEffect: () => {},
  useRef: (init) => ({ current: init }),
}

function load({ fetchImpl, document: doc, react: reactOption } = {}) {
  const calls = []
  const react = reactOption ?? defaultReact
  const primitives = {
    Button: (props) => react.createElement('button', { ...props, 'data-variant': props.variant }, props.children),
    IconInfoOutlineRegular: (props) => react.createElement('svg', props),
  }
  const { chunks } = createClientLoader({
    globals: {
      ...(doc !== undefined ? { document: doc } : {}),
      fetch: async (url, init) => {
        calls.push({ url, init })
        if (fetchImpl !== undefined) return fetchImpl(url, init)
        return { ok: true, status: 200, json: async () => ({ ok: true, requests: [] }) }
      },
    },
    react,
    primitives,
  })
  return { assist: chunks.assist, shared: chunks.shared, calls }
}

/** 按 React 规则维护 state/ref/effect 槽位的最小测试运行器，用来测真实 hooks 行为而不是静态初值 */
function loadWithHooks({ fetchImpl } = {}) {
  let active = null
  const hookReact = {
    ...defaultReact,
    useState(init) {
      const instance = active
      const slotIndex = instance.cursor++
      if (instance.slots[slotIndex] === undefined) {
        instance.slots[slotIndex] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      }
      const slot = instance.slots[slotIndex]
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(slot.value, value)) return
        slot.value = value
        instance.scheduleRender()
      }]
    },
    useRef(init) {
      const instance = active
      const slotIndex = instance.cursor++
      if (instance.slots[slotIndex] === undefined) instance.slots[slotIndex] = { kind: 'ref', ref: { current: init } }
      return instance.slots[slotIndex].ref
    },
    useCallback(fn) { active.cursor++; return fn },
    useEffect(fn, deps) {
      const instance = active
      const slotIndex = instance.cursor++
      const prev = instance.slots[slotIndex]
      const changed = prev === undefined || prev.deps.length !== deps.length || prev.deps.some((d, i) => !Object.is(d, deps[i]))
      instance.pendingEffects.push({ slotIndex, prev, fn, deps, changed })
    },
  }
  const loaded = load({ fetchImpl, react: hookReact })

  function mount(Component, props) {
    const instance = {
      slots: [],
      cursor: 0,
      pendingEffects: [],
      effectOrder: [],
      dirty: false,
      rendering: false,
      props,
      tree: null,
      scheduleRender() { instance.dirty = true },
    }
    function renderOnce() {
      instance.cursor = 0
      instance.pendingEffects = []
      const prevActive = active
      active = instance
      try {
        instance.tree = Component(instance.props)
      } finally {
        active = prevActive
      }
      for (const item of instance.pendingEffects) {
        if (!item.changed) continue
        if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
        const cleanup = item.fn()
        instance.slots[item.slotIndex] = { kind: 'effect', deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
      instance.dirty = false
    }
    instance.flush = () => {
      if (instance.rendering) return
      instance.rendering = true
      try {
        let guard = 0
        while (instance.dirty && guard++ < 20) renderOnce()
      } finally {
        instance.rendering = false
      }
    }
    instance.scheduleRender = () => { instance.dirty = true; instance.flush() }
    instance.dirty = true
    instance.flush()
    return {
      getTree: () => instance.tree,
      unmount: () => {
        for (const slot of instance.slots) if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') slot.cleanup()
      },
    }
  }

  return { ...loaded, mount }
}

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 10))

function render(node) {
  if (node === null || node === undefined || node === false) return null
  if (typeof node === 'string' || typeof node === 'number') return { type: '#text', props: {}, children: [], text: String(node) }
  if (typeof node !== 'object') return null
  if (typeof node.type === 'function') return render(node.type({ ...node.props }))
  const raw = node.props?.children
  const children = [].concat(raw ?? []).flat(Infinity).map(render).filter((child) => child !== null)
  return { type: node.type, props: node.props ?? {}, children }
}

function findAll(tree, predicate) {
  const hits = []
  const walk = (node) => {
    if (node === null || node.type === '#text') return
    if (predicate(node)) hits.push(node)
    node.children.forEach(walk)
  }
  walk(tree)
  return hits
}

function textOf(node) {
  if (node === null) return ''
  if (node.type === '#text') return node.text
  return node.children.map(textOf).join('')
}

test('请求协助卡片：标题、说明与 DSH 按钮，点击提交完成或跳过并带 sessionId', async () => {
  const { assist, mount, calls } = loadWithHooks()
  const view = mount(assist.AssistCard, {
    matched: { requestId: 'assist-1', sessionId: 's1', title: '请登录账号', message: '登录后点操作完成', actionLabel: '操作完成' },
  })
  const tree = render(view.getTree())
  assert.match(textOf(tree), /请求协助/)
  assert.match(textOf(tree), /请登录账号/)
  assert.match(textOf(tree), /登录后点操作完成/)
  const buttons = findAll(tree, (node) => node.type === 'button')
  assert.deepEqual(buttons.map(textOf), ['跳过', '操作完成'])
  assert.deepEqual(buttons.map((node) => node.props['data-variant']), ['outline', 'primary'])
  buttons[1].props.onClick()
  buttons[1].props.onClick()
  await flushAsync()
  buttons[0].props.onClick()
  await flushAsync()
  assert.deepEqual(calls.map((call) => call.url), ['/pcwork/api/assist/complete', '/pcwork/api/assist/skip'])
  assert.equal(JSON.parse(calls[0].init.body).id, 'assist-1')
  assert.equal(JSON.parse(calls[0].init.body).sessionId, 's1')
  assert.equal(JSON.parse(calls[1].init.body).id, 'assist-1')
  assert.equal(JSON.parse(calls[1].init.body).sessionId, 's1')
})

test('请求协助卡片：同一帧连点只发一个请求，业务失败 ok:false 显示错误且恢复可点', async () => {
  let reply = { ok: false, detail: '只能由发起这条请求的对话完成或跳过' }
  const { assist, mount, calls } = loadWithHooks({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => reply }),
  })
  const view = mount(assist.AssistCard, {
    matched: { requestId: 'assist-9', sessionId: 's1', title: '开窗确认', actionLabel: '打开接管窗口' },
  })
  const primaryButton = () => findAll(render(view.getTree()), (n) => n.type === 'button').at(-1)
  const firstHandle = primaryButton()
  firstHandle.props.onClick()
  firstHandle.props.onClick()
  assert.equal(calls.length, 1, 'busyRef 在同一 tick 内就应挡住第二次点击')
  await flushAsync()
  const afterError = render(view.getTree())
  assert.match(textOf(afterError), /只能由发起这条请求的对话完成或跳过/)
  assert.equal(findAll(afterError, (n) => n.props?.role === 'alert').length, 1)
  const retryButton = findAll(afterError, (n) => n.type === 'button').at(-1)
  assert.equal(retryButton.props.disabled, false, '请求结束后按钮应恢复可点')

  reply = { ok: true }
  retryButton.props.onClick()
  await flushAsync()
  assert.equal(calls.length, 2, '恢复后再次点击应能重新提交')
})

test('请求协助标签页：按 id+sessionId 拉取接管画面并优先用镜像地址，广播换对象不重拉不闪换 iframe', async () => {
  const urls = []
  const { assist, shared, mount } = loadWithHooks({
    fetchImpl: async (url) => {
      urls.push(url)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          id: 'assist-1',
          viewer: { url: 'http://127.0.0.1:1/pcwork/preview/viewer/?ticket=t', mirror: 'http://127.0.0.1:2/pcwork/preview/enter?k=k&to=x' },
        }),
      }
    },
  })
  shared.setAssistRequests([{
    id: 'assist-1', sessionId: 's1', state: 'pending', mode: 'assist', target: 'browser', desktop: 'virtual',
    title: '请登录账号', message: '登录后点操作完成', actionLabel: '操作完成',
    hasViewer: true,
  }])
  const view = mount(assist.AssistTabBody, {
    useTabInfo: () => ({ tab: { navigation: { params: { requestId: 'assist-1' } } } }),
  })
  assert.equal(textOf(render(view.getTree())).includes('正在准备接管画面'), true, '拉取完成前先显示准备提示')
  await flushAsync()
  const frame1 = findAll(render(view.getTree()), (node) => node.type === 'iframe')[0]
  assert.ok(frame1, '标签页里应有接管画面')
  assert.equal(frame1.props.src, 'http://127.0.0.1:2/pcwork/preview/enter?k=k&to=x')
  assert.equal(frame1.props.title, '请登录账号')
  assert.deepEqual(urls, ['/pcwork/api/assist/assist-1/viewer?session=s1'])

  // 服务端每次广播都新建对象引用；原语不变时不应重拉 viewer，也不应换 iframe src
  shared.setAssistRequests([{
    id: 'assist-1', sessionId: 's1', state: 'pending', mode: 'assist', target: 'browser', desktop: 'virtual',
    title: '请登录账号', hasViewer: true,
  }])
  shared.setAssistRequests([{
    id: 'assist-1', sessionId: 's1', state: 'pending', mode: 'assist', target: 'browser', desktop: 'virtual',
    title: '请登录账号', hasViewer: true,
  }])
  await flushAsync()
  assert.deepEqual(urls, ['/pcwork/api/assist/assist-1/viewer?session=s1'], '广播不得触发重复拉取')
  assert.equal(findAll(render(view.getTree()), (node) => node.type === 'iframe')[0].props.src, frame1.props.src)
  view.unmount()
})

test('请求协助标签页：viewer 接口失败时显示错误而不渲染 iframe，无画面请求不拉 viewer', async () => {
  const urls = []
  const { assist, shared, mount } = loadWithHooks({
    fetchImpl: async (url) => {
      urls.push(url)
      return { ok: true, status: 403, json: async () => ({ ok: false, code: 'assist_forbidden' }) }
    },
  })
  shared.setAssistRequests([{ id: 'a-native', sessionId: 's1', state: 'pending', mode: 'native', hasViewer: false }])
  const nativeView = mount(assist.AssistTabBody, { tab: { meta: { requestId: 'a-native' } } })
  await flushAsync()
  assert.deepEqual(urls, [], '原生窗口确认请求没有 viewer 时不去拉画面地址')
  assert.equal(findAll(render(nativeView.getTree()), (n) => n.type === 'iframe').length, 0)
  nativeView.unmount()

  shared.setAssistRequests([{ id: 'assist-b', sessionId: 's1', state: 'pending', mode: 'assist', hasViewer: true }])
  const view = mount(assist.AssistTabBody, { tab: { meta: { requestId: 'assist-b' } } })
  await flushAsync()
  const tree = render(view.getTree())
  assert.equal(findAll(tree, (n) => n.type === 'iframe').length, 0)
  assert.match(textOf(tree), /取不到接管画面地址/)
  assert.deepEqual(urls, ['/pcwork/api/assist/assist-b/viewer?session=s1'])
  view.unmount()
})

test('标签页关闭：better-sidebar 走 closeTab，首帧未到不误关，刷新遗留的过期标签在首帧后收掉', () => {
  const { assist, shared, mount } = loadWithHooks()
  const closed = []
  const request = { id: 'r1', sessionId: 's1', state: 'pending', mode: 'assist', title: '登录', hasViewer: true }

  // 1. 还没收到任何服务端/事件快照（ready=false）时打开标签，即使请求暂不在列表也不误关
  const pendingView = mount(assist.AssistTabBody, {
    tab: { meta: { requestId: 'r1' } },
    closeTab: () => closed.push('too-early'),
  })
  assert.deepEqual(closed, [], '未拿到服务端快照前不得关闭标签')
  pendingView.unmount()

  // 2. 拿到快照后请求消失，调 better-sidebar 的 closeTab
  shared.setAssistRequests([request])
  const view2 = mount(assist.AssistTabBody, {
    tab: { meta: { requestId: 'r1' } },
    closeTab: () => closed.push('closed-live'),
  })
  shared.setAssistRequests([])
  assert.deepEqual(closed, ['closed-live'])
  view2.unmount()

  // 3. 刷新后恢复出一个从未见过请求的过期标签：首帧到达后关闭且只关一次
  const fresh = loadWithHooks()
  const staleView = fresh.mount(fresh.assist.AssistTabBody, {
    tab: { meta: { requestId: 'stale-from-layout' } },
    closeTab: () => closed.push('stale'),
  })
  assert.equal(textOf(render(staleView.getTree())).includes('请求已结束'), true)
  assert.deepEqual(closed, ['closed-live'], '未 ready 前刷新遗留的过期标签也不关')
  shared.setAssistRequests([])
  fresh.shared.setAssistRequests([])
  fresh.shared.setAssistRequests([])
  assert.deepEqual(closed, ['closed-live', 'stale'], '首帧快照到达后关闭且后续广播不重复关')
  staleView.unmount()
})

test('shell 标签页用 useTabInfo 的 actions.close 自动关闭', () => {
  const { assist, shared, mount } = loadWithHooks()
  shared.setAssistRequests([])
  let closeCalls = 0
  const view = mount(assist.AssistTabBody, {
    useTabInfo: () => ({ tab: { navigation: { params: { requestId: 'gone' } }, actions: { close: () => { closeCalls += 1 } } } }),
  })
  view.unmount()
  assert.equal(closeCalls, 1)
})

test('打开请求协助标签页：shell 右栏按屏幕会话，better-sidebar 按请求会话', () => {
  const { assist, shared } = load()
  const opened = []
  shared.state.sidebarRight = {
    mounted: { getSnapshot: () => 's1' },
    openTab: (kind, options) => { opened.push({ kind, options }) },
  }
  assert.equal(assist.openAssistTab({ id: 'assist-1', sessionId: 's1', state: 'pending', hasViewer: true }), true)
  assert.equal(opened[0].kind, 'pcwork-assist')
  assert.equal(opened[0].options.params.requestId, 'assist-1')
  assert.equal(assist.openAssistTab({ id: 'assist-2', sessionId: 's2', state: 'pending', hasViewer: true }), false)
  assert.equal(assist.openAssistTab({ id: 'assist-no-view', sessionId: 's1', state: 'pending', hasViewer: false }), false, '原生开窗确认不带 viewer 时不应开画面标签')
  shared.state.sidebarRight = null
  shared.state.betterSidebar = {
    openTab: (seed, scope) => { opened.push({ seed, scope }) },
  }
  assert.equal(assist.openAssistTab({ id: 'assist-3', sessionId: 's2', state: 'pending', hasViewer: true }), true)
  assert.equal(opened[1].seed.type, 'pcwork-assist')
  assert.equal(opened[1].seed.id, 'pcwork-assist-assist-3', 'better-sidebar 每个请求一个独立标签 id')
  assert.equal(opened[1].seed.title, '请求协助')
  assert.equal(opened[1].scope.sessionId, 's2')
  assert.equal(shared.state.assist.openedIds.has('assist-3'), true, '同步打开记入 openedIds 防 WS 补开重复开')

  // 手动接管与另一条请求并存：id 与标题互不覆盖，同一请求重复打开复用同一个 id
  assist.openAssistTab({ id: 'assist-3', sessionId: 's2', title: '接管独立桌面', hasViewer: true })
  assist.openAssistTab({ id: 'assist-other', sessionId: 's2', title: '登录邮箱', hasViewer: true })
  assert.equal(opened[2].seed.id, opened[1].seed.id)
  assert.equal(opened[2].seed.title, '接管独立桌面')
  assert.equal(opened[3].seed.id, 'pcwork-assist-assist-other')
  assert.equal(opened[3].seed.title, '登录邮箱')
  shared.state.betterSidebar = null
  assert.equal(assist.openAssistTab({ id: 'assist-4', sessionId: 's1', state: 'pending', hasViewer: true }), false)
})

test('mountAssist：隐藏窗口不自动开画面标签（切回可见补开），better-sidebar 描述隐藏菜单入口并关标签', () => {
  const doc = { hidden: true, listeners: new Map(), addEventListener(type, fn) { this.listeners.set(type, fn) }, removeEventListener(type, fn) { if (this.listeners.get(type) === fn) this.listeners.delete(type) }, querySelector: () => ({}) }
  const opened = []
  const closed = []
  const published = new Map()
  let publishDisposeCount = 0
  let precedenceFn = null
  const betterSidebar = {
    registerTab(descriptor) { this.descriptor = descriptor; return () => {} },
    openTab(seed, scope) { opened.push({ seed, scope }) },
    closeTab(id, scope) { closed.push({ id, scope }) },
  }
  const { chunks } = createClientLoader({
    globals: {
      document: doc,
      WebSocket: undefined,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, requests: [] }) }),
    },
    react: defaultReact,
  })
  chunks.shared.state.betterSidebar = betterSidebar
  const services = {
    uiSession: {
      registerPendingInteraction(fn) {
        precedenceFn = fn
        return (item) => {
          if (published.has(item.key)) throw new Error('duplicate')
          published.set(item.key, item)
          return () => { published.delete(item.key); publishDisposeCount += 1 }
        }
      },
    },
    slots: { inject(name, cb) { cb(); return () => {} }, register() { return () => {} } },
    sidebarRightTabs: { register() { return () => {} } },
    betterSidebar,
  }
  const ctx = {
    inject(deps, cb) {
      const inner = { ...services, get: (name) => services[name], effect: (fn) => fn() }
      cb(inner)
      return () => {}
    },
    effect(fn) { fn(); return () => {} },
  }
  chunks.assist.mountAssist(ctx)

  assert.equal(betterSidebar.descriptor.hidden, true, 'better-sidebar 的 + 菜单与引导页不应出现协助入口')
  assert.equal(betterSidebar.descriptor.single, false, '单标签 single:true 会让 better-sidebar 去重时忽略新 meta 挤掉别的请求')
  const scope = { sessionId: 's1' }
  const tabElement = betterSidebar.descriptor.component({ tab: { id: 'bs-tab-1', meta: { requestId: 'r1' } }, scope })
  tabElement.props.closeTab()
  assert.deepEqual(closed, [{ id: 'bs-tab-1', scope }])

  const pending = [{
    id: 'req-1', sessionId: 's1', state: 'pending', mode: 'assist', title: '请登录', actionLabel: '操作完成',
    hasViewer: true,
  }]
  chunks.shared.setAssistRequests(pending)
  assert.equal(precedenceFn({ kind: 'pcwork-assist' }), 0, 'precedence 必须返回 0，不顶掉普通提问卡(1)与 plan-review(2)')
  assert.equal(opened.length, 0, 'document.hidden 时不自动开标签')
  assert.equal(published.size, 1, '协助请求仍投递到对应对话的 pendingInteraction')

  doc.hidden = false
  doc.listeners.get('visibilitychange')?.()
  assert.equal(opened.length, 1, '切回可见窗口时补开标签')
  assert.equal(opened[0].scope.sessionId, 's1')

  // 同一请求重复广播（key 不变）不会与自己重复发布；actionLabel 变了换 key 不残留旧卡
  chunks.shared.setAssistRequests(pending.map((item) => ({ ...item })))
  assert.equal(published.size, 1)
  chunks.shared.setAssistRequests([{ ...pending[0], actionLabel: '已完成' }])
  assert.equal(published.size, 1, 'actionLabel 变更替换同一条卡，不重复叠加')
  assert.equal(published.values().next().value.actionLabel, '已完成')

  chunks.shared.setAssistRequests([])
  assert.equal(published.size, 0, '请求结束撤下 pendingInteraction')
  assert.ok(publishDisposeCount >= 1)
})

test('mountAssist 卸载清理：关闭 assist.ws 且不再自动重连，移除 visibilitychange，重新挂载可再建 socket', async () => {
  const sockets = []
  class FakeSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.closed = 0
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null
      sockets.push(this)
    }
    close() {
      this.closed += 1
      this.readyState = 3
      const onclose = this.onclose
      onclose?.()
    }
  }
  const listeners = new Map()
  const doc = {
    hidden: false,
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
    querySelector: () => ({}),
  }
  const { chunks } = createClientLoader({
    globals: {
      document: doc,
      WebSocket: FakeSocket,
      setTimeout,
      clearTimeout,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, requests: [] }) }),
    },
    react: defaultReact,
  })
  const disposers = []
  const ctx = {
    inject() { return () => {} },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
  chunks.assist.mountAssist(ctx)
  assert.equal(sockets.length, 1)
  assert.equal(chunks.shared.state.assist.socket, sockets[0])
  assert.equal(listeners.has('visibilitychange'), true)

  for (const dispose of disposers.splice(0)) dispose?.()
  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(sockets[0].closed, 1, '卸载时主动关闭 socket 一次')
  assert.equal(chunks.shared.state.assist.socket, null, '卸载后 socket 句柄清空')
  assert.equal(chunks.shared.state.assist.timer, 0, '卸载时不留重连定时器')
  assert.equal(sockets.length, 1, '卸载后旧 onclose 不触发自动重连')
  assert.equal(listeners.has('visibilitychange'), false, '卸载后 visibilitychange 监听器已移除')

  // HMR 后重新挂载：必须能建出新 socket
  chunks.assist.mountAssist(ctx)
  assert.equal(sockets.length, 2, '重新挂载能建立新的 assist.ws')
  for (const dispose of disposers.splice(0)) dispose?.()
  assert.equal(chunks.shared.state.assist.socket, null)
})
