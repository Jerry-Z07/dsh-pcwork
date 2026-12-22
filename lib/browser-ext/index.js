// 浏览器扩展通道的入口：一条回环桥，多个 adapter（WorkBuddy/MiniMax），会话只认一个 host。
// 每次宿主连接创建一个适配器；host 断开时该 host 的会话失效，不自动回退 CDP。
import { rm } from 'node:fs/promises'
import { BrowserExtError } from './actions.js'
import { BrowserHostBridge, bridgeFilePath, newBridgeToken, writeRendezvous } from './bridge.js'
import { MiniMaxAdapter } from './minimax.js'
import { MiniMaxVendorConnection } from './minimax-vendor.js'
import { WorkBuddyAdapter } from './workbuddy.js'
import { WorkBuddyVendorAdapter, findWorkBuddyMcp } from './workbuddy-vendor.js'
import { createRegistry, detectVendorHost } from './host-install.js'
import { rejectUpgrade } from '../ws.js'

export const BROWSER_EXT_ROUTE_SUFFIX = '/browser-ext.ws'

export function browserExtRoute(options) {
  return `${options.previewRoute}${BROWSER_EXT_ROUTE_SUFFIX}`
}

export function createBrowserExtManager({ options, logger, onStatus } = {}) {
  const bridge = new BrowserHostBridge({
    token: newBridgeToken(),
    logger,
    onHost: (host) => { void onHost(host) },
    onDisconnect: (host) => { onDisconnect(host) },
  })
  /** hostId → { host, adapter } */
  const entries = new Map()
  /** DSH owner（agent id）→ hostId */
  const sessionHosts = new Map()
  const listeners = new Set()
  let mounted = false

  function notify() {
    onStatus?.()
    for (const listener of listeners) { try { listener() } catch { /* 监听者异常不影响桥 */ } }
  }

  function adapterForHost(host) {
    if (host.adapter === 'minimax') {
      const adapter = new MiniMaxAdapter({ send: host.send, logger })
      host.onFrame = (message) => adapter.onMessage(message)
      adapter.attach()
      return adapter
    }
    if (host.adapter === 'workbuddy') {
      const adapter = new WorkBuddyAdapter({ send: host.send, logger })
      host.onFrame = (message) => adapter.onMessage(message)
      return adapter
    }
    return undefined
  }

  function onHost(host) {
    const previous = entries.get(host.hostId)
    if (previous) { try { previous.adapter?.onDisconnect('replaced') } catch { /* 旧连接 */ } }
    const adapter = adapterForHost(host)
    if (adapter === undefined) {
      host.close(1008, 'unsupported adapter')
      return
    }
    entries.set(host.hostId, { host, adapter })
    logger?.info?.(`[pcwork] browser extension connected: ${host.hostId}`)
    notify()
  }

  function onDisconnect(host) {
    const entry = entries.get(host.hostId)
    if (!entry || entry.host !== host) return
    entries.delete(host.hostId)
    try { entry.adapter.onDisconnect('extension disconnected') } catch { /* 已断开 */ }
    for (const [owner, hostId] of [...sessionHosts]) {
      if (hostId === host.hostId) sessionHosts.delete(owner)
    }
    logger?.info?.(`[pcwork] browser extension disconnected: ${host.hostId}`)
    notify()
  }

  /**
   * 原厂 MiniMax relay 已存在时，用它的命名管道作为另一个 client 接入。
   * 不写、不替换原厂 host 注册；找不到 relay 就等 PCWork 自己的 host。
   */
  async function discoverVendor() {
    const connected = []
    if (options.browserExtension !== 'workbuddy') {
      for (const browser of ['edge', 'chrome']) {
        const hostId = `minimax:${browser}:vendor`
        if (entries.has(hostId)) continue
        try {
          const connection = await MiniMaxVendorConnection.connect({
            browser,
            logger,
            onDisconnect: () => {
              const entry = entries.get(hostId)
              if (entry) { entries.delete(hostId); for (const [owner, id] of [...sessionHosts]) if (id === hostId) sessionHosts.delete(owner); notify() }
            },
          })
          const adapter = new MiniMaxAdapter({ connection, logger })
          const host = { hostId, adapter: 'minimax', browser, vendor: true, send() {}, close() {} }
          entries.set(hostId, { host, adapter })
          connected.push(hostId)
          logger?.info?.(`[pcwork] MiniMax relay attached: ${hostId}`)
        } catch {
          // 原厂 relay 不在运行：没有可接入的本地端点。
        }
      }
    }
    if (options.browserExtension !== 'minimax') {
      let registry
      try { registry = createRegistry() } catch { registry = undefined }
      for (const browser of ['edge', 'chrome']) {
        const hostId = `workbuddy:${browser}:vendor`
        if (entries.has(hostId) || registry === undefined) continue
        try {
          const vendor = await detectVendorHost({ registry, adapter: 'workbuddy', browser })
          if (!vendor.vendor) continue
          const exePath = await findWorkBuddyMcp({ hostPath: vendor.path })
          if (exePath === undefined) continue
          const adapter = new WorkBuddyVendorAdapter({ exePath, hostName: vendor.hostName, logger })
          const host = { hostId, adapter: 'workbuddy', browser, vendor: true, send() {}, close() {} }
          entries.set(hostId, { host, adapter })
          connected.push(hostId)
          logger?.info?.(`[pcwork] WorkBuddy browser-mcp attached: ${hostId}`)
        } catch {
          // 原厂 MCP 入口不可用时不抢它的注册。
        }
      }
    }
    if (connected.length > 0) notify()
    return connected
  }

  function pickHost() {
    const preference = options.browserExtension ?? 'auto'
    for (const [hostId, entry] of entries) {
      if (preference !== 'auto' && entry.host.adapter !== preference) continue
      if (entry.adapter.connected) return { hostId, ...entry }
    }
    return undefined
  }

  function requireEntry(owner) {
    const hostId = sessionHosts.get(owner)
    if (hostId === undefined) return undefined
    const entry = entries.get(hostId)
    if (entry === undefined || !entry.adapter.connected) return undefined
    return entry
  }

  async function open(owner, args = {}) {
    const entry = pickHost()
    if (entry === undefined) throw new BrowserExtError('extension_not_connected', '没有已连接的浏览器扩展；先安装扩展并在浏览器里打开')
    const result = await entry.adapter.open(owner, args)
    sessionHosts.set(owner, entry.hostId)
    notify()
    return result
  }

  async function listTabs(owner) {
    const entry = requireEntry(owner)
    if (entry === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    return entry.adapter.listTabs(owner)
  }

  async function perform(owner, action, args = {}) {
    const entry = requireEntry(owner)
    if (entry === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    return entry.adapter.perform(owner, action, args)
  }

  async function close(owner) {
    const entry = requireEntry(owner)
    sessionHosts.delete(owner)
    notify()
    if (entry === undefined) return { ok: true, closed: false }
    return entry.adapter.close(owner)
  }

  /** 在 webServer 可用时挂 upgrade 路由并写会合文件。 */
  function mount(scope) {
    if (mounted) return
    mounted = true
    const route = browserExtRoute(options)
    scope.effect(() => scope.webServer.registerUpgrade({
      path: route,
      auth: 'anonymous',
      handler: (request, socket, head) => {
        try {
          bridge.handleUpgrade(request, socket, head)
        } catch (error) {
          rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '浏览器桥握手失败')
        }
      },
    }), 'pcwork: browser extension bridge')
    const port = scope.webServer.port
    if (!Number.isInteger(port) || port <= 0) {
      logger?.warn?.('[pcwork] webServer 还没有端口，无法发布浏览器扩展会合文件')
      return
    }
    const url = `ws://127.0.0.1:${port}${route}`
    const file = bridgeFilePath(options.stateDir)
    writeRendezvous(file, { url, token: bridge.token, pid: process.pid }).catch((error) => {
      logger?.warn?.(`[pcwork] 写浏览器扩展会合文件失败：${error.message}`)
    })
    scope.effect(() => () => { void rm(file, { force: true }).catch(() => {}) }, 'pcwork: browser extension rendezvous')
    logger?.info?.(`[pcwork] browser extension bridge: ${url}`)
  }

  function status() {
    return {
      connected: [...entries.values()].map(({ host, adapter }) => ({
        adapter: host.adapter,
        browser: host.browser,
        connected: adapter.connected,
      })),
      selected: pickHost()?.hostId ?? null,
      sessions: [...sessionHosts.keys()],
      mount: mounted,
    }
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function dispose() {
    for (const { adapter } of entries.values()) {
      try { adapter.onDisconnect('plugin disposed') } catch { /* 已断开 */ }
    }
    entries.clear()
    sessionHosts.clear()
    bridge.close()
    notify()
  }

  return {
    bridge,
    entries,
    open,
    listTabs,
    perform,
    close,
    discoverVendor,
    mount,
    status,
    subscribe,
    dispose,
  }
}
