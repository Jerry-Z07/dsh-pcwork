// 侧栏面板的布局契约：窗口在上、信息在下，一盏灯显示状态，信息最多两行。
// 这里不跑真浏览器：用 test-support/client-loader.js 执行客户端 chunk，
// 再用只实现用到的几个钩子的假 react 渲染一次，直接读返回的元素树。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

/**
 * 渲染一次 PcworkPanel，返回规范化后的元素树。
 * useState 按调用顺序吃 provided 里的初值（顺序：state、pollError、actionError、busy、
 * streamError、streamNonce、streamNote、streamPath、streamFallback、snapshot、installDialog），
 * effect 不执行，因此不会发请求。
 */
function renderPanel({ state = null, busy = null, opens = [], requests = [], blockBlank = false, sessionId, installDialog = null, preview = { url: 'http://127.0.0.1:1/pcwork/preview/' }, windowUrl = 'http://127.0.0.1:1/pcwork/preview/viewer/?ticket=t', mirrorUrl, configureShared } = {}) {
  const queue = [state, null, null, busy, null, 0, null, null, null, null, installDialog]
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
    }),
    useState: () => [queue.shift() ?? null, () => {}],
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
  }
  const loader = createClientLoader({
    globals: {
      fetch: async (url) => {
        requests.push(url)
        if (url.includes('/assist/open')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              reused: false,
              assist: { id: 'assist-1', ...(sessionId === undefined ? {} : { sessionId }), title: '接管独立桌面', hasViewer: true, viewer: { url: windowUrl, ...(mirrorUrl === undefined ? {} : { mirror: mirrorUrl }) } },
            }),
          }
        }
        if (url.endsWith('/viewer')) return { ok: true, status: 200, json: async () => ({ ok: true, open: true }) }
        if (preview.error !== undefined) {
          return { ok: false, status: 503, json: async () => ({ error: { code: 'preview_unavailable', message: preview.error } }) }
        }
        return { ok: true, status: 200, json: async () => ({ url: preview.url }) }
      },
      window: {
        open: (url, target) => {
          if (blockBlank && url === '') return null
          const tab = { url, target, opener: {}, location: {}, closed: false, close() { this.closed = true } }
          opens.push(tab)
          return tab
        },
      },
    },
    react,
    primitives: {},
  })
  configureShared?.(loader.chunks.shared)
  return render(loader.client.__testing.PcworkPanel({ visible: true, sessionId }))
}

/** 把元素树压成 { type, props, children }，函数组件就地展开。 */
function render(node) {
  if (node === null || node === undefined || node === false) return null
  if (typeof node === 'string' || typeof node === 'number') return { type: '#text', props: {}, children: [], text: String(node) }
  if (typeof node !== 'object') return null
  if (typeof node.type === 'function') return render(node.type({ ...node.props }))
  const raw = node.props?.children
  const children = [].concat(raw ?? []).flat(Infinity).map(render).filter((child) => child !== null)
  return { type: node.type, props: node.props ?? {}, children }
}

/** 深度优先收集元素。 */
function findAll(tree, predicate) {
  const hits = []
  const walk = (node) => {
    if (node === null) return
    if (node.type === '#text') return
    if (predicate(node)) hits.push(node)
    node.children.forEach(walk)
  }
  walk(tree)
  return hits
}

/** 先序遍历里的位置，用来比较前后。 */
function orderOf(tree) {
  const index = new Map()
  let cursor = 0
  const walk = (node) => {
    if (node === null) return
    index.set(node, cursor++)
    node.children.forEach(walk)
  }
  walk(tree)
  return index
}

/** 元素里的全部文字。 */
function textOf(node) {
  if (node === null) return ''
  if (node.type === '#text') return node.text
  return node.children.map(textOf).join('')
}

const byClass = (name) => (node) => String(node.props.className ?? '').split(/\s+/).includes(name)
const buttonNamed = (tree, label) =>
  findAll(tree, (node) => node.type === 'button').find((node) => textOf(node) === label)
const lamps = (tree) => findAll(tree, byClass('pcw-lamp-light'))
const lampState = (tree) => lamps(tree)[0]?.props['data-state']
const lampText = (tree) => textOf(findAll(tree, byClass('pcw-sr'))[0] ?? null)

const CLOSED_STATE = null
const OPEN_STATE = {
  open: true,
  supported: true,
  sessionId: 'dc-42',
  desktop: { width: 1280, height: 800 },
  stream: { alive: true, fps: 30, mbit: 8.2, frames: 12345, codec: 'avc1.640028', width: 1280, height: 800 },
  helper: { pid: 2788, foreground: '记事本' },
  slot: { waiting: 0 },
}

test('关闭态：电视在上、信息区不出现，灯在右下角显示未打开', () => {
  const tree = renderPanel({ state: CLOSED_STATE })
  const tv = findAll(tree, byClass('pcw-tv'))[0]
  assert.ok(tv, '电视要在')
  assert.equal(findAll(tv, byClass('pcw-tv-bar')).length, 1, '下边框在电视里')
  const lamp = findAll(tv, byClass('pcw-lamp'))[0]
  assert.ok(lamp, '指示灯装在下边框上')
  assert.equal(lamps(tree).length, 1, '只有一盏灯')
  assert.deepEqual(lamp.children.map((node) => node.props.className), ['pcw-lamp-light', 'pcw-sr'], '灯旁不放可见文字')
  assert.equal(lampState(tree), 'closed')
  assert.equal(lampText(tree), '未打开')
  assert.equal(findAll(tree, byClass('pcw-tv-stand')).length + findAll(tree, byClass('pcw-tv-foot')).length, 0, '没有底架')
  assert.equal(findAll(tree, byClass('pcw-info')).length, 0, '没打开时不写信息行')
  assert.equal(textOf(findAll(tree, byClass('pcw-tv-off'))[0]), '独立桌面未打开。')
  assert.equal(findAll(tree, byClass('pcw-details')).length, 0)
})

test('打开态：灯转成已打开，信息压成一行，余下细节在折叠里', () => {
  const tree = renderPanel({ state: OPEN_STATE })
  assert.equal(lampState(tree), 'open')
  assert.equal(lampText(tree), '已打开')
  const index = orderOf(tree)
  assert.ok(index.get(findAll(tree, byClass('pcw-tv'))[0]) < index.get(findAll(tree, byClass('pcw-info'))[0]), '信息排在电视之后')
  const lines = findAll(tree, byClass('pcw-info-line'))
  assert.equal(lines.length, 1)
  assert.equal(textOf(lines[0]), '#dc-42 · 30 fps · 1280×800')
  assert.equal(lines[0].props['data-lead'], 'true')
  const details = findAll(tree, byClass('pcw-details'))[0]
  assert.ok(details, '打开后才有详细信息')
  assert.equal(textOf(findAll(details, (node) => node.type === 'summary')[0]), '详细信息')
  const labels = findAll(details, byClass('pcw-k')).map(textOf)
  assert.deepEqual(labels, ['累计帧', '码率', '编码', '桌面服务', '当前窗口'])
  assert.equal(findAll(tree, byClass('pcw-frame')).length, 0, '旧的预览框不再出现')
  assert.equal(findAll(tree, byClass('pcw-hint')).length, 0)
})

test('预览屏按桌面分辨率决定比例，不假定固定比例', () => {
  const wide = findAll(renderPanel({ state: OPEN_STATE }), byClass('pcw-tv-screen'))[0]
  assert.equal(wide.props.style.aspectRatio, '1280 / 800')
  const narrow = findAll(renderPanel({
    state: { ...OPEN_STATE, desktop: { width: 1024, height: 768 } },
  }), byClass('pcw-tv-screen'))[0]
  assert.equal(narrow.props.style.aspectRatio, '1024 / 768')
})

test('预览比例设置可以覆盖桌面分辨率', () => {
  const fixed = findAll(renderPanel({
    state: { ...OPEN_STATE, previewAspect: '21:9' },
  }), byClass('pcw-tv-screen'))[0]
  assert.equal(fixed.props.style.aspectRatio, '21 / 9')
})

test('关闭态也按桌面尺寸占住位置，不塌成一条', () => {
  const screen = findAll(renderPanel({
    state: { open: false, supported: true, desktop: { width: 1024, height: 768 }, previewAspect: 'auto' },
  }), byClass('pcw-tv-screen'))[0]
  assert.equal(screen.props.style.aspectRatio, '1024 / 768')
})

test('桌面服务断开且等待队列非空时信息才要第二行', () => {
  const tree = renderPanel({
    state: { ...OPEN_STATE, helper: { error: 'helper exited' }, slot: { waiting: 2 } },
  })
  const lines = findAll(tree, byClass('pcw-info-line')).map(textOf)
  assert.deepEqual(lines, ['#dc-42 · 30 fps · 1280×800', '桌面服务未连接 · 等待队列 2 个'])
  assert.equal(lines[1].includes('\n'), false, '两行信息不合并成一段')
})

test('开关进行中时灯转成进行中', () => {
  const tree = renderPanel({ state: OPEN_STATE, busy: 'open' })
  assert.equal(lampState(tree), 'busy')
  assert.equal(lampText(tree), '打开中…')
})

test('非 Windows 只剩电视与一行说明，不摆按钮', () => {
  const tree = renderPanel({ state: { open: false, supported: false, platformName: 'darwin' } })
  assert.equal(textOf(findAll(tree, byClass('pcw-tv-off'))[0]), 'PCWork 只支持 Windows，桌面工具、预览与输入都不可用。')
  assert.equal(findAll(tree, byClass('pcw-info-line')).map(textOf).join(''), '当前系统：darwin')
  assert.equal(lampText(tree), '当前系统不支持')
  assert.equal(lampState(tree), 'closed')
  assert.equal(findAll(tree, (node) => node.type === 'button').length, 0)
  assert.equal(findAll(tree, byClass('pcw-tv-screen'))[0].props.style.minHeight, '160px', '没有桌面尺寸时也要有高度')
})

test('六个操作按钮还在', () => {
  const labels = findAll(renderPanel({ state: OPEN_STATE }), (node) => node.type === 'button').map(textOf)
  assert.deepEqual(labels, ['打开独立桌面', '关闭独立桌面', '截取画面', '打开接管窗口', '打开预览页', '显示画中画'])
})

/** 同一个宿主里，另一个对话开着的桌面：status.open 为真，但归属不是当前面板 */
const OTHER_CONVERSATION = {
  owner: 'host',
  hostId: 'this-host:17080:1',
  hostSessionId: 'conv-b',
  hostSessionTitle: '修登录',
  state: 'open',
  sessionId: 7,
  ageMs: 120000,
  alive: true,
  mine: true,
  waiting: 0,
  waitingFor: [],
}

test('另一个对话开着的桌面：说得出是谁，只有关闭能点', () => {
  const tree = renderPanel({
    state: { ...OPEN_STATE, slot: OTHER_CONVERSATION },
    sessionId: 'conv-a',
  })
  assert.equal(lampState(tree), 'busy')
  assert.equal(lampText(tree), '其他对话占用')
  assert.equal(
    textOf(findAll(tree, byClass('pcw-tv-off'))[0]),
    '另一个对话正在使用独立桌面（修登录）。关闭它会打断那个对话。',
  )
  assert.equal(findAll(tree, byClass('pcw-info-line')).length, 0, '不是自己的桌面，不写会话信息')
  assert.equal(findAll(tree, byClass('pcw-details')).length, 0, '也不是自己的桌面，不展开详细信息')
  assert.equal(buttonNamed(tree, '关闭独立桌面').props.disabled, false, '占着也能强制关闭')
  for (const label of ['打开独立桌面', '截取画面', '打开接管窗口', '打开预览页', '显示画中画']) {
    assert.equal(buttonNamed(tree, label).props.disabled, true, label)
  }
})

test('别的宿主开着桌面时取不到标题，只说被占用', () => {
  const tree = renderPanel({
    state: { open: false, supported: true, slot: { ...OTHER_CONVERSATION, mine: false, hostSessionTitle: undefined } },
    sessionId: 'conv-a',
  })
  assert.equal(lampText(tree), '其他对话占用')
  assert.equal(textOf(findAll(tree, byClass('pcw-tv-off'))[0]), '另一个对话正在使用独立桌面。关闭它会打断那个对话。')
})

test('自己的桌面照常显示，不算被占用', () => {
  const tree = renderPanel({
    state: { ...OPEN_STATE, slot: { ...OTHER_CONVERSATION, hostSessionId: 'conv-a' } },
    sessionId: 'conv-a',
  })
  assert.equal(lampState(tree), 'open')
  assert.equal(lampText(tree), '已打开')
  assert.equal(textOf(findAll(tree, byClass('pcw-info-line'))[0]), '#dc-42 · 30 fps · 1280×800')
  assert.equal(buttonNamed(tree, '关闭独立桌面').props.disabled, false)
})

test('显示画中画先问一次 /watch，再让浮窗出现', async () => {
  const requests = []
  const button = findAll(renderPanel({ state: OPEN_STATE, requests }), (node) => node.type === 'button')
    .find((node) => textOf(node) === '显示画中画')
  assert.ok(button, '显示画中画按钮要在')
  await button.props.onClick()
  assert.deepEqual(requests, ['/pcwork/api/watch'], '有没有画面由服务端说了算')
})

test('打开预览页另开一页，地址由面板 API 给出', async () => {
  const opens = []
  const requests = []
  const button = findAll(renderPanel({ state: OPEN_STATE, opens, requests }), (node) => node.type === 'button')
    .find((node) => textOf(node) === '打开预览页')
  assert.ok(button, '打开预览页按钮要在')
  await button.props.onClick()
  assert.deepEqual(requests, ['/pcwork/api/preview'], '地址走面板 API，客户端不自己拼')
  assert.equal(opens.length, 1)
  assert.equal(opens[0].target, '_blank')
  assert.equal(opens[0].opener, null, '新标签页拿不到 opener')
  assert.equal(opens[0].location.href, 'http://127.0.0.1:1/pcwork/preview/')
})

test('打开接管窗口向 /assist/open 建手动接管，没有右栏时退回独立窗口', async () => {
  const opens = []
  const requests = []
  const tree = renderPanel({ state: OPEN_STATE, opens, requests })
  const button = buttonNamed(tree, '打开接管窗口')
  assert.ok(button, '打开接管窗口按钮要在')
  await button.props.onClick()
  assert.deepEqual(requests, ['/pcwork/api/assist/open'], '接管画面地址由面板 API 给出')
  assert.equal(opens.length, 1)
  assert.equal(opens[0].target, 'pcwork-handoff', '固定窗口名便于复用')
  assert.equal(opens[0].opener, null, '新窗口拿不到 opener')
  assert.equal(opens[0].location.href, 'http://127.0.0.1:1/pcwork/preview/viewer/?ticket=t')
})

test('手动接管有右栏协助标签时同步开协助标签，不另开镜像页也不弹独立窗口', async () => {
  const opened = []
  const opens = []
  const requests = []
  let sharedRef
  const tree = renderPanel({
    state: OPEN_STATE,
    opens,
    requests,
    sessionId: 's-panel',
    mirrorUrl: 'http://127.0.0.1:1/pcwork/preview/enter?k=m',
    configureShared: (shared) => {
      sharedRef = shared
      shared.state.betterSidebar = {
        openTab: (seed, scope) => { opened.push({ seed, scope }) },
      }
    },
  })
  await buttonNamed(tree, '打开接管窗口').props.onClick()
  assert.equal(requests.some((url) => url.includes('/pcwork/api/assist/open?session=s-panel')), true)
  assert.equal(opened.length, 1, '同步调用右栏 openTab，不等 WS')
  assert.equal(opened[0].seed.id, 'pcwork-assist-assist-1')
  assert.equal(opened[0].seed.title, '接管独立桌面')
  assert.equal(opened[0].seed.meta.requestId, 'assist-1')
  assert.equal(opened[0].scope?.sessionId, 's-panel')
  assert.equal(opens.length, 0, '右栏能打开时不再弹独立窗口或镜像页抢票')
  assert.equal(sharedRef.state.assist.externalOpenedIds.has('assist-1'), false)
  assert.equal(sharedRef.state.assist.openedIds.has('assist-1'), true)
})

test('手动接管右栏打不开时退回镜像浏览器页，并标记 externalOpenedIds 防自动补开抢同一票', async () => {
  const kinds = []
  const opens = []
  let sharedRef
  const mirrorUrl = 'http://127.0.0.1:1/pcwork/preview/enter?k=m'
  const tree = renderPanel({
    state: OPEN_STATE,
    opens,
    mirrorUrl,
    configureShared: (shared) => {
      sharedRef = shared
      // 模拟协助标签打不开（openTab 抛错），但 browser 标签能开
      shared.state.sidebarRight = {
        openTab: (kind, options) => {
          if (kind === 'pcwork-assist') throw new Error('assist tab unsupported')
          kinds.push({ kind, options })
        },
      }
    },
  })
  await buttonNamed(tree, '打开接管窗口').props.onClick()
  assert.equal(kinds.length, 1)
  assert.equal(kinds[0].kind, 'browser')
  assert.equal(kinds[0].options.params.url, mirrorUrl)
  assert.equal(opens.length, 0, '右栏 browser 标签已接住，不再弹窗')
  assert.equal(sharedRef.state.assist.externalOpenedIds.has('assist-1'), true, '记入 externalOpenedIds 防 assist.ws 广播再自动开一个')
  assert.equal(sharedRef.state.assist.openedIds.has('assist-1'), false)
})

test('窗口模式：接管按钮直接起观看端，不再开浏览器窗口', async () => {
  const opens = []
  const requests = []
  const tree = renderPanel({ state: { ...OPEN_STATE, previewMode: 'client' }, opens, requests })
  const button = buttonNamed(tree, '打开接管窗口')
  assert.ok(button, '打开接管窗口按钮要在')
  await button.props.onClick()
  assert.deepEqual(requests, ['/pcwork/api/viewer', '/pcwork/api/state'], '走 /viewer 起观看端并刷新状态')
  assert.equal(opens.length, 0, '不再开浏览器接管页')
})

test('窗口模式下预览页与画中画入口一起隐藏', () => {
  const labels = findAll(renderPanel({
    state: { ...OPEN_STATE, previewMode: 'client' },
  }), (node) => node.type === 'button').map(textOf)
  assert.deepEqual(labels, ['打开独立桌面', '关闭独立桌面', '截取画面', '打开接管窗口'])
})

test('取不到预览页地址时把空白标签页收掉', async () => {
  const opens = []
  const button = findAll(renderPanel({ state: OPEN_STATE, opens, preview: { error: '预览地址不可用：宿主 HTTP 服务还没就绪' } }), (node) => node.type === 'button')
    .find((node) => textOf(node) === '打开预览页')
  await button.props.onClick()
  assert.equal(opens.length, 1)
  assert.equal(opens[0].closed, true)
})

test('空白标签页被挡时直接开预览页', async () => {
  const opens = []
  const button = findAll(renderPanel({ state: OPEN_STATE, opens, blockBlank: true }), (node) => node.type === 'button')
    .find((node) => textOf(node) === '打开预览页')
  await button.props.onClick()
  assert.equal(opens.length, 1)
  assert.equal(opens[0].url, 'http://127.0.0.1:1/pcwork/preview/')
  assert.equal(opens[0].opener, null)
})

test('独立桌面没打开时预览页按钮不可用', () => {
  const button = findAll(renderPanel({ state: CLOSED_STATE }), (node) => node.type === 'button')
    .find((node) => textOf(node) === '打开预览页')
  assert.equal(button.props.disabled, true)
})

const SETUP_STATE = {
  open: false,
  supported: true,
  setup: {
    state: 'occupied',
    available: false,
    next: ['wait', 'close'],
    message: '名额正被会话 2（alice）占着：别原地重试，带 waitMs 排队或等它 close',
    hint: '名额被会话 2（alice）占着，等它注销后再打开',
  },
}

test('准备卡只说面板那句，不搬工具用语和状态枚举', () => {
  const tree = renderPanel({ state: SETUP_STATE })
  const card = findAll(tree, byClass('pcw-card')).find((node) => textOf(node).includes('准备独立桌面'))
  assert.ok(card, '准备独立桌面卡片要在')
  assert.equal(textOf(findAll(card, byClass('pcw-empty'))[0]), '名额被会话 2（alice）占着，等它注销后再打开')
  const all = textOf(tree)
  assert.equal(all.includes('waitMs'), false, '面板不给用户看工具参数')
  assert.equal(all.includes('occupied'), false, '面板不显示状态枚举')
})

test('没有面板说法时退回 setup.message', () => {
  const tree = renderPanel({ state: { ...SETUP_STATE, setup: { ...SETUP_STATE.setup, hint: undefined } } })
  assert.equal(textOf(findAll(tree, byClass('pcw-empty'))[0]), SETUP_STATE.setup.message)
})

test('凭据缺失按通道给不同提示：DPAPI 给按钮，环境变量只给变量名', () => {
  const dpapi = renderPanel({
    state: {
      ...SETUP_STATE,
      setup: {
        ...SETUP_STATE.setup,
        state: 'credential_missing',
        next: ['credential'],
        hint: '找不到凭据文件 C:\\x：在 PCWork 面板点「设置登录密码」生成',
      },
    },
  })
  assert.ok(buttonNamed(dpapi, '设置登录密码'), 'DPAPI 通道给出设置密码的按钮')
  assert.equal(textOf(findAll(dpapi, byClass('pcw-empty'))[0]).includes('设置登录密码'), true)

  const env = renderPanel({
    state: {
      ...SETUP_STATE,
      setup: {
        ...SETUP_STATE.setup,
        state: 'credential_missing',
        next: [],
        hint: '环境变量 PCWORK_DESKTOP_PASSWORD 为空：设置后再打开独立桌面',
      },
    },
  })
  assert.equal(buttonNamed(env, '设置登录密码'), undefined, '环境变量通道不给按钮，那个动作无效')
  assert.equal(textOf(findAll(env, byClass('pcw-empty'))[0]), '环境变量 PCWORK_DESKTOP_PASSWORD 为空：设置后再打开独立桌面')
})

test('启动器需要更新时按钮写「更新启动器」', () => {
  const tree = renderPanel({
    state: {
      ...SETUP_STATE,
      setup: {
        state: 'launcher_outdated',
        next: ['install'],
        message: '启动器版本与插件包不一致：在 PCWork 面板点「更新启动器」升级（一次 UAC）',
      },
    },
  })
  const labels = findAll(tree, (node) => node.type === 'button').map(textOf)
  assert.ok(labels.includes('更新启动器'))
  assert.equal(labels.includes('安装并开启'), false)
})

test('启动器缺失时仍写「安装并开启」', () => {
  const tree = renderPanel({
    state: {
      ...SETUP_STATE,
      setup: {
        state: 'launcher_missing',
        next: ['install'],
        message: '启动器服务未安装：在 PCWork 面板点「安装并开启」从插件包内安装（一次 UAC）',
      },
    },
  })
  const labels = findAll(tree, (node) => node.type === 'button').map(textOf)
  assert.ok(labels.includes('安装并开启'))
  assert.equal(labels.includes('更新启动器'), false)
})

test('安装确认框列出服务与可勾选的帧率上限，默认勾上', () => {
  const tree = renderPanel({
    state: SETUP_STATE,
    installDialog: { update: false, frameRate: { present: false }, boost: true },
  })
  const dialog = findAll(tree, byClass('pcw-modal-card'))[0]
  assert.ok(dialog, '确认框要在')
  assert.equal(dialog.props.role, 'dialog')
  assert.match(textOf(dialog), /安装启动器服务/)
  assert.ok(textOf(dialog).includes('安装并开启'), '确认按钮写动作')
  assert.match(textOf(dialog), /把远程会话帧率上限提高到 60 fps/)
  const box = findAll(dialog, (node) => node.type === 'input')[0]
  assert.equal(box.props.checked, true)
  assert.equal(box.props.disabled, false)
})

test('注册表里已有帧率设置时锁住勾选框，并写明不再修改', () => {
  const tree = renderPanel({
    state: SETUP_STATE,
    installDialog: { update: true, frameRate: { present: true, intervalMs: 15 }, boost: true },
  })
  const dialog = findAll(tree, byClass('pcw-modal-card'))[0]
  assert.match(textOf(dialog), /更新启动器服务/)
  const box = findAll(dialog, (node) => node.type === 'input')[0]
  assert.equal(box.props.checked, true)
  assert.equal(box.props.disabled, true)
  assert.match(textOf(dialog), /已有该设置（15 ms），不再修改/)
})

test('安装确认框支持 Escape、焦点循环与关闭后焦点恢复', () => {
  const document = {
    activeElement: null,
    listeners: new Map(),
    querySelector() { return null },
    createElement() { return { dataset: {} } },
    head: { appendChild() {} },
    addEventListener(type, listener) { this.listeners.set(type, listener) },
    removeEventListener(type, listener) {
      if (this.listeners.get(type) === listener) this.listeners.delete(type)
    },
  }
  const installState = { ...SETUP_STATE, setup: { ...SETUP_STATE.setup, state: 'launcher_missing', next: ['install'] } }
  const hooks = createDialogHooks(document, installState)
  const client = createClientLoader({ globals: { document }, react: hooks.react, primitives: {} }).client
  const component = client.__testing.PcworkPanel
  const render = () => hooks.render(() => component({ visible: true, sessionId: 'conv-a' }))
  let tree = render()
  let installEffect = tree.effects[1]
  let cleanup = installEffect.effect()
  const trigger = findRaw(tree.tree, (node) => node.type === 'button' && textOfRaw(node) === '安装并开启')[0]
  assert.ok(trigger, '启动器缺失时显示确认入口')
  const triggerRef = trigger.props.ref
  trigger.props.onClick({ currentTarget: triggerRef.current })

  tree = render()
  installEffect = tree.effects[1]
  cleanup?.()
  cleanup = installEffect.effect()
  const dialog = findRaw(tree.tree, byClass('pcw-modal-card'))[0]
  const controls = dialog.querySelectorAll('button:not(:disabled), input:not(:disabled)')
  assert.equal(document.activeElement, controls[controls.length - 1], '打开时焦点落在主要操作')

  document.activeElement = controls[controls.length - 1]
  let prevented = false
  document.listeners.get('keydown')({ key: 'Tab', shiftKey: false, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(document.activeElement, controls[0], 'Tab 从末项回到首项')

  prevented = false
  document.activeElement = controls[0]
  document.listeners.get('keydown')({ key: 'Tab', shiftKey: true, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(document.activeElement, controls[controls.length - 1], 'Shift+Tab 从首项回到末项')

  document.listeners.get('keydown')({ key: 'Escape', preventDefault() {} })
  tree = render()
  cleanup?.()
  assert.equal(findRaw(tree.tree, byClass('pcw-modal-card')).length, 0, 'Escape 关闭确认框')
  assert.equal(document.activeElement, triggerRef.current, '关闭后焦点回到打开按钮')
  assert.equal(document.listeners.has('keydown'), false, '关闭后移除键盘监听')
})

function findRaw(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  for (const child of Array.isArray(node.children) ? node.children : [node.children]) findRaw(child, predicate, found)
  return found
}

function textOfRaw(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (Array.isArray(node.children) ? node.children : [node.children]).map(textOfRaw).join('')
}

function createDialogHooks(document, initialState) {
  const values = []
  values[0] = initialState
  const refs = []
  let hookIndex = 0
  let effects = []

  const createElement = (type, props, ...children) => {
    const node = { type, props: props ?? {}, children: children.flat().filter((child) => child !== null && child !== undefined && typeof child !== 'boolean'), parent: null, focus() {} }
    if (node.props.ref !== undefined) node.props.ref.current = node
    node.focus = () => { activeDocument.activeElement = node }
    node.contains = (candidate) => findRaw(node, (child) => child === candidate).length > 0
    node.closest = (selector) => {
      let parent = node
      while (parent !== null) {
        if (selector === '[role="dialog"]' && parent.props.role === 'dialog') return parent
        parent = parent.parent
      }
      return null
    }
    node.querySelectorAll = () => findRaw(node, (child) =>
      child.type === 'button' || child.type === 'input').filter((child) => child.props.disabled !== true)
    for (const child of node.children) {
      if (child !== null && typeof child === 'object') child.parent = node
    }
    return node
  }
  const activeDocument = document

  return {
    react: {
      createElement,
      useState(initial) {
        const index = hookIndex++
        if (!(index in values)) values[index] = initial
        return [values[index], (next) => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
      },
      useRef(initial) {
        const index = hookIndex++
        if (!(index in refs)) refs[index] = { current: initial }
        return refs[index]
      },
      useCallback(callback) { hookIndex += 1; return callback },
      useMemo(callback) { hookIndex += 1; return callback() },
      useEffect(effect, deps) { effects.push({ effect, deps }) },
    },
    render(component) {
      hookIndex = 0
      effects = []
      return { tree: component(), effects }
    },
  }
}

test('面板隐藏时暂停状态轮询，重新可见后立刻刷新并恢复节拍', async () => {
  const requests = []
  const timers = new Map()
  let nextTimerId = 0
  const effects = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useCallback: (callback) => callback,
    useEffect: (effect, deps) => effects.push({ effect, deps }),
  }
  const client = createClientLoader({
    globals: {
      fetch: async (url) => {
        requests.push(url)
        return { ok: true, status: 200, json: async () => ({ open: false, supported: true }) }
      },
      setTimeout: (callback, delay) => {
        nextTimerId += 1
        timers.set(nextTimerId, { callback, delay })
        return nextTimerId
      },
      clearTimeout: (id) => timers.delete(id),
    },
    react,
    primitives: {},
  }).client
  const render = (visible) => {
    effects.length = 0
    client.__testing.PcworkPanel({ visible, sessionId: 'conv-a' })
    return effects[0]
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve))

  const hidden = render(false)
  assert.deepEqual(Array.from(hidden.deps), [false])
  assert.equal(hidden.effect(), undefined)
  await flush()
  assert.equal(requests.length, 0, '隐藏的面板不请求状态')
  assert.equal(timers.size, 0, '隐藏的面板不挂轮询定时器')

  const shown = render(true)
  assert.deepEqual(Array.from(shown.deps), [true], '可见性变化要让 React 重新执行轮询 effect')
  const stop = shown.effect()
  await flush()
  assert.deepEqual(requests, ['/pcwork/api/state'], '重新可见时立刻刷新一次')
  assert.deepEqual([...timers.values()].map((timer) => timer.delay), [2000])

  const first = timers.entries().next().value
  timers.delete(first[0])
  first[1].callback()
  await flush()
  assert.equal(requests.length, 2, '之后按 2 秒节拍继续刷新')

  stop()
  assert.equal(timers.size, 0, '隐藏或卸载时清掉下一次轮询')
})
