// WorkBuddy 原厂 host 存在时，经它自带的 browser-mcp.exe 接入：MCP stdio + 每会话独立进程。
// 不写注册项、不替换原厂 host；只作为另一个 MCP client 使用它已暴露的 32 个工具。
import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { BrowserExtError, extensionFailure, numericTabId } from './actions.js'

/** 找 browser-mcp.exe：优先原厂 host manifest 同目录，其次 WorkBuddy 的 runtime 目录。 */
export async function findWorkBuddyMcp({ hostPath, home = homedir() } = {}) {
  const candidates = []
  if (typeof hostPath === 'string' && hostPath.length > 0) candidates.push(join(dirname(hostPath), 'browser-mcp.exe'))
  candidates.push(join(home, '.workbuddy', 'native-runtimes', 'browser-use', 'browser-use', 'bin', 'browser-mcp.exe'))
  for (const candidate of candidates) {
    try { await access(candidate); return candidate } catch { /* 下一个 */ }
  }
  return undefined
}

/**
 * 找 WorkBuddy 客户端的 BrowserProviderRouter 管道；browser-mcp 只有连上它才看得到扩展。
 * 原生 host 自己的 -p- 管道虽然也能列出浏览器，但实测直接调用时输入动作不会生效，不拿它当入口。
 */
export function findWorkBuddyProviderEndpoint({ pipeNames, hostName } = {}) {
  let names
  try { names = pipeNames ?? readdirSync('\\\\.\\pipe\\') } catch { return undefined }
  const international = typeof hostName === 'string' && hostName.includes('_ai')
  const matches = names.filter((name) => /^wb-browser-.+-(?:d|p)-\d+-[0-9a-f]{8,}$/i.test(name))
  const chosen = matches.find((name) => name.startsWith('wb-browser-ai-') === international && /-d-\d+-[0-9a-f]+$/i.test(name))
  return chosen === undefined ? undefined : `\\\\.\\pipe\\${chosen}`
}

function lineReader(onLine) {
  let buffer = ''
  return (chunk) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) onLine(line)
    }
  }
}

/** 一条 browser-mcp.exe stdio 会话；每个 DSH owner 一个进程，browser/tab id 因此不会串。 */
export class WorkBuddyMcpClient {
  constructor({ exePath, hostName, owner, providerEndpoint, spawnImpl = spawn, timeoutMs = 120000 } = {}) {
    this.exePath = exePath
    this.hostName = hostName
    this.owner = owner
    this.providerEndpoint = providerEndpoint
    this.spawnImpl = spawnImpl
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.child = undefined
    this.ready = false
  }

  async start() {
    this.child = this.spawnImpl(this.exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        BROWSER_NATIVE_HOST_NAME: this.hostName,
        BROWSER_MCP_SESSION_ID: this.owner,
        ...(this.providerEndpoint ? { BROWSER_MCP_PROVIDER_ENDPOINT: this.providerEndpoint } : {}),
      },
    })
    this.child.stdout.on('data', lineReader((line) => {
      let message
      try { message = JSON.parse(line) } catch { return }
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new BrowserExtError('mcp_error', message.error.message ?? JSON.stringify(message.error)))
      else pending.resolve(message.result)
    }))
    this.child.stderr.on('data', () => { /* MCP 进程诊断不进工具回包 */ })
    this.child.on('exit', () => { this.ready = false; this.fail(new BrowserExtError('extension_disconnected', 'WorkBuddy browser-mcp 已退出')) })
    const init = await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'pcwork', version: '0.3.2' } })
    this.ready = true
    this.notify('notifications/initialized')
    return init
  }

  notify(method, params = {}) {
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  request(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowserExtError('extension_timeout', `WorkBuddy MCP ${method} 超过 ${this.timeoutMs}ms 未返回`))
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try { this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new BrowserExtError('extension_disconnected', error.message))
      }
    })
  }

  async callTool(name, args = {}) {
    const response = await this.request('tools/call', { name, arguments: args })
    const structured = response?.structuredContent
    if (structured !== undefined && structured !== null) {
      if (structured.ok === true) {
        const result = structured.result
        const image = response?.content?.find?.((item) => item.type === 'image')
        if (Array.isArray(result) || result === null || typeof result !== 'object') return result
        return { ...result, ...(image ? { image } : {}) }
      }
      throw extensionFailure(structured.error ?? structured, 'mcp_tool_error')
    }
    if (response?.isError === true) throw new BrowserExtError('mcp_tool_error', response?.content?.[0]?.text ?? 'WorkBuddy 工具失败')
    return response?.content?.[0]?.text ?? response
  }

  fail(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
  }

  stop() {
    try { this.child?.kill() } catch { /* 已退出 */ }
    this.fail(new BrowserExtError('extension_disconnected', 'WorkBuddy MCP 会话已关闭'))
  }
}

function normalizeTabs(result) {
  const rows = Array.isArray(result) ? result : (Array.isArray(result?.tabs) ? result.tabs : [])
  return rows.map((row) => ({
    id: Number(row.tab_id ?? row.id),
    browserId: row.browser_id,
    url: row.url ?? '',
    title: row.title ?? '',
    selected: row.selected === true,
    claimed: row.claimed === true,
  })).filter((row) => Number.isSafeInteger(row.id))
}

/** WorkBuddy 原厂 MCP 适配器：按 owner 延迟启动独立 browser-mcp.exe。 */
export class WorkBuddyVendorAdapter {
  constructor({ exePath, hostName, logger, createClient, providerEndpoint } = {}) {
    this.exePath = exePath
    this.hostName = hostName
    this.logger = logger
    this.providerEndpoint = providerEndpoint
    this.createClient = createClient ?? ((owner, endpoint) => new WorkBuddyMcpClient({ exePath, hostName, owner, providerEndpoint: endpoint }))
    this.sessions = new Map()
    this.connected = true
  }

  onDisconnect() {
    for (const session of this.sessions.values()) {
      try { session.client.stop() } catch { /* 已退出 */ }
    }
    this.sessions.clear()
    this.connected = false
  }

  async #session(owner) {
    let session = this.sessions.get(owner)
    if (session === undefined) {
      const endpoint = this.providerEndpoint ?? findWorkBuddyProviderEndpoint({ hostName: this.hostName })
      const client = this.createClient(owner, endpoint)
      await client.start()
      session = { client, browserId: undefined, tabs: new Map(), currentTabId: undefined }
      this.sessions.set(owner, session)
    }
    return session
  }

  async #chooseBrowser(session) {
    if (session.browserId !== undefined) return session.browserId
    const browsers = await session.client.callTool('browsers_list', {})
    const rows = Array.isArray(browsers) ? browsers : (Array.isArray(browsers?.browsers) ? browsers.browsers : [])
    const chosen = rows.find((row) => row.type === 'extension') ?? rows[0]
    if (chosen === undefined) throw new BrowserExtError('extension_not_connected', 'WorkBuddy 没有已连接的浏览器扩展')
    session.browserId = Number(chosen.browser_id ?? chosen.id)
    return session.browserId
  }

  #remember(session, rows) {
    for (const row of rows) {
      if (!session.tabs.has(row.id)) session.tabs.set(row.id, row)
    }
    if (session.currentTabId === undefined && session.tabs.size > 0) session.currentTabId = [...session.tabs.keys()][0]
  }

  async #refresh(owner, session) {
    const browserId = await this.#chooseBrowser(session)
    const result = await session.client.callTool('tabs_list', { browser_id: browserId })
    const rows = normalizeTabs(result)
    session.tabs.clear()
    for (const row of rows) session.tabs.set(row.id, row)
    if (!session.tabs.has(session.currentTabId)) session.currentTabId = rows[0]?.id
    return rows
  }

  #tab(session, raw) {
    const id = raw === undefined || raw === null ? (session.currentTabId ?? (session.tabs.size === 1 ? [...session.tabs.keys()][0] : undefined)) : numericTabId(raw)
    if (id === undefined) throw new BrowserExtError('no_tab', '会话还没有标签页：先调用 pcwork_browser open')
    if (!session.tabs.has(id)) throw new BrowserExtError('tab_not_owned', `标签页 ${id} 不属于当前会话`)
    return id
  }

  async #focus(session, browserId, tabId) {
    const row = session.tabs.get(tabId)
    if (row?.selected === true) return
    await session.client.callTool('tab_focus', { browser_id: browserId, tab_id: tabId })
    for (const tab of session.tabs.values()) tab.selected = tab.id === tabId
  }

  async open(owner, { url } = {}) {
    const session = await this.#session(owner)
    const browserId = await this.#chooseBrowser(session)
    let tabs = await this.#refresh(owner, session)
    if (tabs.length === 0 || (typeof url === 'string' && url.length > 0)) {
      const row = await session.client.callTool('tabs_new', { browser_id: browserId, ...(typeof url === 'string' && url ? { url } : {}) })
      const created = normalizeTabs([row])[0]
      if (created) { session.tabs.set(created.id, created); session.currentTabId = created.id }
      tabs = [...session.tabs.values()]
    }
    return { ok: true, adapter: 'workbuddy', channel: 'extension', session: owner, tabs }
  }

  async listTabs(owner) {
    const session = this.sessions.get(owner)
    if (session === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    return this.#refresh(owner, session)
  }

  async perform(owner, action, args = {}) {
    const session = this.sessions.get(owner)
    if (session === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    const tabId = this.#tab(session, args.tabId)
    const browserId = await this.#chooseBrowser(session)
    const base = { browser_id: browserId, tab_id: tabId }
    if (['click', 'fill', 'press', 'scroll'].includes(action)) await this.#focus(session, browserId, tabId)
    let result
    switch (action) {
      case 'navigate':
        result = await session.client.callTool('tab_goto', { ...base, url: args.url })
        break
      case 'snapshot':
        result = await session.client.callTool('dom_cua_get_visible_dom', base)
        result = { text: result?.snapshot ?? result?.text ?? '' }
        break
      case 'click':
        result = await session.client.callTool('dom_cua_click', { ...base, node_id: String(args.ref ?? '') })
        break
      case 'fill':
        await session.client.callTool('dom_cua_click', { ...base, node_id: String(args.ref ?? '') })
        result = await session.client.callTool('dom_cua_type', { ...base, text: args.text ?? '' })
        break
      case 'press':
        result = await session.client.callTool('cua_keypress', { ...base, keys: args.key ?? args.keys })
        break
      case 'scroll':
        result = await session.client.callTool('cua_scroll', {
          ...base,
          x: Number.isFinite(args.x) ? args.x : 400, y: Number.isFinite(args.y) ? args.y : 300,
          scroll_x: 0, scroll_y: (args.direction === 'up' ? -1 : 1) * (Number.isFinite(args.amount) ? args.amount : 3) * 400,
        })
        break
      case 'screenshot': {
        result = await session.client.callTool('tab_screenshot', { ...base, format: 'jpeg', quality: 75 })
        const image = result?.image
        result = { ...(result ?? {}), ...(image ? { data: image.data, mimeType: image.mimeType ?? 'image/jpeg' } : {}) }
        break
      }
      case 'handoff':
        await session.client.callTool('tab_focus', base)
        result = { text: `已切到标签页 ${tabId}，等待用户处理。` }
        break
      case 'wait': {
        const text = args.text
        if (typeof text !== 'string' || text.length === 0) throw new BrowserExtError('unsupported_action', 'WorkBuddy 的 wait 只支持等待文本出现')
        const timeoutMs = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 15000
        const deadline = Date.now() + timeoutMs
        for (;;) {
          const snap = await session.client.callTool('dom_cua_get_visible_dom', base)
          const title = await session.client.callTool('tab_title', base)
          const url = await session.client.callTool('tab_url', base)
          const titleText = typeof title === 'string' ? title : title?.title ?? ''
          const urlText = typeof url === 'string' ? url : url?.url ?? ''
          if (`${snap?.snapshot ?? ''}\n${titleText}\n${urlText}`.includes(text)) { result = { text: `已等到：${text}` }; break }
          if (Date.now() >= deadline) throw new BrowserExtError('wait_timeout', `等待 ${text} 超时`)
          await new Promise((resolve) => { const timer = setTimeout(resolve, 250); timer.unref?.() })
        }
        break
      }
      default:
        throw new BrowserExtError('unsupported_action', `WorkBuddy 适配器不支持 ${action}`)
    }
    return { ...(typeof result === 'object' && result !== null ? result : { text: result ?? '' }), tabId }
  }

  async close(owner) {
    const session = this.sessions.get(owner)
    if (session === undefined) return { ok: true, closed: false }
    try {
      if (session.browserId !== undefined) await session.client.callTool('tabs_finalize', { browser_id: session.browserId, keep: [] })
    } finally {
      session.client.stop()
      this.sessions.delete(owner)
    }
    return { ok: true, closed: true }
  }

  status() {
    return { adapter: 'workbuddy', connected: this.connected, sessions: [...this.sessions.keys()] }
  }
}
