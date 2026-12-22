// MiniMax Code 扩展适配器：扩展负责页面动作，PCWork 负责会话和标签归属。
// 协议只有 hello / call / result 三种消息；session 参数必须由宿主传，否则扩展会退进匿名组。
import { randomUUID } from 'node:crypto'
import { BrowserExtError, extensionFailure, nonEmptyString, numericTabId } from './actions.js'

/** 一层薄协议客户端：自增 id、超时、断线拒绝和乱序结果。 */
export class MiniMaxConnection {
  constructor({ send, timeoutMs = 60000, now = Date.now } = {}) {
    this.send = send
    this.timeoutMs = timeoutMs
    this.now = now
    this.nextId = 1
    this.pending = new Map()
    this.connected = false
  }

  attach() {
    this.connected = true
    this.send({ type: 'hello' })
  }

  call(tool, args = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.connected) return Promise.reject(new BrowserExtError('extension_disconnected', 'MiniMax Code 扩展还没有连接'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BrowserExtError('extension_timeout', `MiniMax Code 扩展 ${tool} 超过 ${timeoutMs}ms 未返回`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ type: 'call', id, tool, args })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof BrowserExtError ? error : new BrowserExtError('extension_disconnected', error?.message ?? String(error)))
      }
    })
  }

  onMessage(message) {
    if (message?.type !== 'result') return
    const pending = this.pending.get(message.id)
    if (pending === undefined) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok === true) pending.resolve(message.result ?? null)
    else pending.reject(extensionFailure(message.error))
  }

  fail(error) {
    this.connected = false
    const failure = error instanceof BrowserExtError ? error : new BrowserExtError('extension_disconnected', error?.message ?? String(error))
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(failure)
    }
    this.pending.clear()
  }
}

/** 从一个工具返回的 routeMeta 或文本里找出属于本会话的 tabId。 */
function tabIdsOf(result) {
  const ids = []
  const route = result?.routeMeta
  if (Array.isArray(route?.tabIds)) {
    for (const id of route.tabIds) {
      if (Number.isSafeInteger(Number(id))) ids.push(Number(id))
    }
  }
  const text = typeof result?.text === 'string' ? result.text : ''
  for (const match of text.matchAll(/• tabId (\d+):/g)) ids.push(Number(match[1]))
  for (const match of text.matchAll(/Created tabId (\d+)/g)) ids.push(Number(match[1]))
  return [...new Set(ids)]
}

function groupIdOf(result) {
  const route = result?.routeMeta?.groupId
  if (Number.isSafeInteger(Number(route)) && route !== undefined && route !== null) return Number(route)
  const text = typeof result?.text === 'string' ? result.text : ''
  const match = text.match(/\(groupId (\d+)/)
  return match ? Number(match[1]) : undefined
}

/** MiniMax 扩展的浏览器会话与动作映射。 */
export class MiniMaxAdapter {
  constructor({ send, connection, timeoutMs = 60000, logger } = {}) {
    this.connection = connection ?? new MiniMaxConnection({ send, timeoutMs })
    this.logger = logger
    this.sessions = new Map()
  }

  get connected() { return this.connection.connected }

  attach() { this.connection.attach() }

  onMessage(message) { this.connection.onMessage(message) }

  onDisconnect(reason) {
    this.connection.fail(new BrowserExtError('extension_disconnected', reason || 'MiniMax Code 扩展连接断开'))
  }

  #state(owner) {
    let state = this.sessions.get(owner)
    if (state === undefined) {
      state = { owner, groupId: undefined, tabs: new Map(), currentTabId: undefined, snapshot: undefined }
      this.sessions.set(owner, state)
    }
    return state
  }

  #requireState(owner) {
    const state = this.sessions.get(owner)
    if (state === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    return state
  }

  #updateTabs(state, result) {
    for (const id of tabIdsOf(result)) {
      if (!state.tabs.has(id)) state.tabs.set(id, { id })
    }
    if (state.currentTabId === undefined && state.tabs.size > 0) state.currentTabId = [...state.tabs.keys()][0]
  }

  async #refresh(owner, { create = false } = {}) {
    const state = this.#state(owner)
    const result = await this.connection.call('group_status', { session: owner, autoCreate: create })
    const groupId = groupIdOf(result)
    if (groupId !== undefined) state.groupId = groupId
    this.#updateTabs(state, result)
    return state
  }

  #tabId(state, raw) {
    const id = raw === undefined || raw === null
      ? (state.currentTabId ?? (state.tabs.size === 1 ? [...state.tabs.keys()][0] : undefined))
      : numericTabId(raw)
    if (id === undefined) throw new BrowserExtError('no_tab', '会话还没有标签页：先调用 pcwork_browser open')
    if (!state.tabs.has(id)) throw new BrowserExtError('tab_not_owned', `标签页 ${id} 不属于当前会话`)
    return id
  }

  async open(owner, { url } = {}) {
    const state = await this.#refresh(owner, { create: true })
    let result
    if (state.tabs.size === 0 || (typeof url === 'string' && url.length > 0)) {
      result = await this.connection.call('tab_open', { session: owner, ...(typeof url === 'string' && url ? { url } : {}) })
      this.#updateTabs(state, result)
    }
    const tabs = await this.listTabs(owner)
    return {
      ok: true,
      adapter: 'minimax',
      channel: 'extension',
      session: owner,
      groupId: state.groupId,
      tabs,
      ...(result?.text ? { text: result.text } : {}),
    }
  }

  async listTabs(owner) {
    const state = await this.#refresh(owner, { create: false })
    return [...state.tabs.values()]
  }

  async perform(owner, action, args = {}) {
    const state = this.#requireState(owner)
    const tabId = this.#tabId(state, args.tabId)
    const base = { tabId, session: owner }
    let result
    switch (action) {
      case 'navigate':
        result = await this.connection.call('goto', { ...base, url: nonEmptyString(args.url, 'url'), ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) })
        break
      case 'snapshot': {
        result = await this.connection.call('snapshot', { ...base, ...(args.maxChars ? { maxChars: args.maxChars } : {}) })
        state.snapshot = result
        break
      }
      case 'click':
        result = await this.connection.call('click', { ...base, ref: nonEmptyString(args.ref, 'ref'), ...(args.button ? { button: args.button } : {}), ...(args.double === true ? { double: true } : {}) })
        state.snapshot = undefined
        break
      case 'fill':
        result = await this.connection.call('type', { ...base, ref: nonEmptyString(args.ref, 'ref'), text: nonEmptyString(args.text, 'text'), clear: true })
        state.snapshot = undefined
        break
      case 'press':
        result = await this.connection.call('press_key', { ...base, keys: nonEmptyString(args.key ?? args.keys, 'key') })
        state.snapshot = undefined
        break
      case 'scroll':
        result = await this.connection.call('scroll', { ...base, direction: args.direction ?? 'down', amount: args.amount ?? 5 })
        state.snapshot = undefined
        break
      case 'screenshot':
        result = await this.connection.call('screenshot', base)
        break
      case 'wait':
        result = await this.connection.call('wait_for', { ...base, ...(args.text ? { text: args.text } : {}), ...(args.selector ? { selector: args.selector } : {}), ...(args.gone === true ? { gone: true } : {}), ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) })
        break
      case 'handoff':
        result = await this.connection.call('need_human', { ...base, reason: args.reason ?? '', ...(args.kind ? { kind: args.kind } : {}) })
        break
      default:
        throw new BrowserExtError('unsupported_action', `MiniMax 适配器不支持 ${action}`)
    }
    return { ...result, tabId }
  }

  async close(owner) {
    const state = this.sessions.get(owner)
    if (state === undefined) return { ok: true, closed: false }
    const result = await this.connection.call('group_done', { session: owner })
    this.sessions.delete(owner)
    return { ok: true, closed: true, text: result?.text ?? '' }
  }

  status() {
    return {
      adapter: 'minimax',
      connected: this.connected,
      sessions: [...this.sessions.keys()],
    }
  }
}

export function newMiniMaxSessionId() {
  return `pcwork-${randomUUID()}`
}
