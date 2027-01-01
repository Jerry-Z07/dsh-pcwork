// 设置页启动器卡片：原生服务状态、确认弹窗默认保留数据、勾选删除、取消与错误文案映射。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createClientLoader } from '../test-support/client-loader.js'

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  walk(node.props?.children, visit)
}

function findById(tree, id) {
  let found
  walk(tree, (node) => { if (node.props?.id === id) found ??= node })
  return found
}

function findByRole(tree, role) {
  const found = []
  walk(tree, (node) => { if (node.props?.role === role) found.push(node) })
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node !== 'object') return String(node ?? '')
  const children = node.props?.children
  if (children === undefined) return ''
  return (Array.isArray(children) ? children : [children]).map(textOf).join('')
}

function collectDialog(tree) {
  let dialog
  walk(tree, (node) => { if (node.type === 'dialog') dialog ??= node })
  return dialog
}

function loadCard(mockFetch) {
  const states = []
  const effects = new Map()
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children },
    }),
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = initial
      return [states[index], (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
      }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      const prev = effects.get(index)
      const changed = prev === undefined || (deps ?? []).some((dep, i) => dep !== prev.deps?.[i])
      effects.set(index, { deps, fn, pending: changed || prev.pending === true, cleanup: prev?.cleanup })
    },
  }
  const loader = createClientLoader({
    globals: { pcworkBoot: { apiRoute: '/pcwork/api' }, fetch: mockFetch },
    react,
    primitives: {},
  })
  const { LauncherServiceCard, launcherErrorText } = loader.chunks.settings
  const dialogNode = {
    open: false,
    showCount: 0,
    closeCount: 0,
    showModal() { this.open = true; this.showCount += 1 },
    close() { this.open = false; this.closeCount += 1 },
    setAttribute(name) { if (name === 'open') this.open = true },
    removeAttribute(name) { if (name === 'open') this.open = false },
  }
  const render = () => {
    cursor = 0
    const tree = LauncherServiceCard({ t: (key) => key, disabled: false })
    for (const slot of effects.values()) {
      if (!slot.pending) continue
      slot.pending = false
      slot.cleanup?.()
      slot.cleanup = slot.fn() ?? undefined
    }
    const dialog = collectDialog(tree)
    if (dialog?.props.ref) dialog.props.ref(dialogNode)
    return tree
  }
  const unmount = () => {
    for (const slot of effects.values()) slot.cleanup?.()
  }
  return { render, unmount, dialogNode, launcherErrorText }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('启动器卡片：默认保留数据走确认弹窗，进行中按钮显示动作中并禁用且状态播报，结束后可再安装', async (t) => {
  const requests = []
  let resolveUninstall
  const pendingUninstall = new Promise((resolve) => { resolveUninstall = resolve })
  const fetchMock = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    requests.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined })
    if (method === 'GET' && url.endsWith('/setup')) {
      return jsonResponse({ checks: { launcher: { installed: true, usable: true } } })
    }
    if (method === 'POST' && url.endsWith('/uninstall')) {
      await pendingUninstall
      return jsonResponse({ checks: { launcher: { installed: false, usable: false } }, uninstall: { ok: true, warnings: [] } })
    }
    throw new Error(`unexpected request ${method} ${url}`)
  }
  const { render, unmount, dialogNode } = loadCard(fetchMock)
  t.after(unmount)
  render()
  await flush()
  let tree = render()
  assert.equal(textOf(findById(tree, 'pcwork-launcher-status')), 'launcherRunning')
  const uninstallButton = findById(tree, 'pcwork-launcher-uninstall')
  assert.equal(textOf(uninstallButton), 'launcherUninstall')

  uninstallButton.props.onClick()
  tree = render()
  assert.equal(dialogNode.open, true)
  assert.equal(dialogNode.showCount, 1)
  assert.equal(findById(tree, 'pcwork-launcher-remove-data').props.checked, false)
  assert.equal(collectDialog(tree).props.role, undefined, '原生 dialog 不写多余 role')

  findById(tree, 'pcwork-launcher-confirm-uninstall').props.onClick()
  tree = render()
  assert.equal(dialogNode.open, false)
  const runningButton = findById(tree, 'pcwork-launcher-uninstall')
  assert.equal(runningButton.props.disabled, true)
  assert.equal(textOf(runningButton), 'launcherUninstallBusy', '按维护闸门按钮写「卸载中…」并禁用')
  assert.match(textOf(findById(tree, 'pcwork-launcher-status')), /launcherUninstalling/)
  assert.equal(runningButton.props['aria-busy'], undefined)

  resolveUninstall()
  await flush()
  tree = render()
  assert.ok(findById(tree, 'pcwork-launcher-install'))
  assert.equal(textOf(findById(tree, 'pcwork-launcher-install')), 'launcherInstall')
  assert.ok(textOf(tree).includes('launcherRemovedHint'))
  const post = requests.find((item) => item.method === 'POST' && item.url.endsWith('/uninstall'))
  assert.deepEqual(post.body, { removeData: false })
})

test('启动器卡片：取消勾选或取消弹窗不发请求，勾选删除时透传 removeData=true', async (t) => {
  const uninstallBodies = []
  const fetchMock = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    if (method === 'GET' && url.endsWith('/setup')) {
      return jsonResponse({ checks: { launcher: { installed: true, usable: true } } })
    }
    if (method === 'POST' && url.endsWith('/uninstall')) {
      uninstallBodies.push(JSON.parse(init.body))
      return jsonResponse({ checks: { launcher: { installed: false } }, uninstall: { ok: true, warnings: ['locked'] } })
    }
    throw new Error(`unexpected request ${method} ${url}`)
  }
  const { render, unmount } = loadCard(fetchMock)
  t.after(unmount)
  render()
  await flush()
  let tree = render()
  findById(tree, 'pcwork-launcher-uninstall').props.onClick()
  tree = render()
  findById(tree, 'pcwork-launcher-remove-data').props.onChange({ target: { checked: true } })
  tree = render()
  assert.equal(findById(tree, 'pcwork-launcher-remove-data').props.checked, true)
  findById(tree, 'pcwork-launcher-cancel').props.onClick()
  tree = render()
  assert.equal(uninstallBodies.length, 0)

  findById(tree, 'pcwork-launcher-uninstall').props.onClick()
  tree = render()
  assert.equal(findById(tree, 'pcwork-launcher-remove-data').props.checked, false, '重开弹窗重置为默认保留数据')
  findById(tree, 'pcwork-launcher-remove-data').props.onChange({ target: { checked: true } })
  tree = render()
  findById(tree, 'pcwork-launcher-confirm-uninstall').props.onClick()
  await flush()
  tree = render()
  assert.deepEqual(uninstallBodies, [{ removeData: true }])
  const partialMsg = findByRole(tree, 'status').find((node) => String(node.props.className ?? '').includes('pcw-set-launcher-msg'))
  assert.equal(textOf(partialMsg), 'launcherPartialNote')
})

test('启动器卸载错误映射到人话：取消、超时、占用与未完成', () => {
  const { launcherErrorText } = loadCard(async () => { throw new Error('unused') })
  const t = (key) => key
  const withCode = (code) => Object.assign(new Error('raw'), { code })
  assert.equal(launcherErrorText(withCode('launcher_uninstall_cancelled'), t), 'launcherCancel')
  assert.equal(launcherErrorText(withCode('launcher_uninstall_pending'), t), 'launcherPending')
  assert.equal(launcherErrorText(withCode('launcher_uninstall_incomplete'), t), 'launcherIncomplete')
  assert.equal(launcherErrorText(withCode('desktop_busy'), t), 'launcherBusy')
  assert.equal(launcherErrorText(withCode('launcher_source_missing'), t), 'launcherMissingSource')
})
