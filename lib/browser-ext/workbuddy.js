// WorkBuddy 扩展适配器：channel 就是会话，租约按 tabId + generation 归属。
// 握手与租约来自扩展 background.js；host 只转发帧，状态留在这里。
import { randomUUID } from 'node:crypto'
import { BrowserExtError, extensionFailure, nonEmptyString, numericTabId } from './actions.js'

const DEFAULT_LEASE_TTL_MS = 30000
const DEFAULT_RENEW_MS = 15000

/** WorkBuddy provider 协议：provider_hello / channel / command / provider_result。 */
export class WorkBuddyConnection {
  constructor({ send, leaseTtlMs = DEFAULT_LEASE_TTL_MS, renewMs = DEFAULT_RENEW_MS, timeoutMs = 60000 } = {}) {
    this.send = send
    this.leaseTtlMs = leaseTtlMs
    this.renewMs = renewMs
    this.timeoutMs = timeoutMs
    this.providerEpoch = randomUUID()
    this.providerInstanceId = randomUUID()
    this.ready = false
    this.channels = new Map()
    this.pending = new Map()
    this.waiters = []
    this.nextCommandId = 1
  }

  whenReady(timeoutMs = 15000) {
    if (this.ready) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new BrowserExtError('extension_not_ready', 'WorkBuddy 扩展握手超时'))
      }, timeoutMs)
      timer.unref?.()
      const waiter = { resolve: () => { clearTimeout(timer); resolve() }, reject: (error) => { clearTimeout(timer); reject(error) } }
      this.waiters.push(waiter)
    })
  }

  #ackHello(message) {
    if (this.ready) return
    if (!(message.protocol_min <= 1 && message.protocol_max >= 1)) {
      this.fail(new BrowserExtError('protocol_incompatible', `WorkBuddy 扩展协议版本不兼容：${message.protocol_min}..${message.protocol_max}`))
      return
    }
    this.ready = true
    this.send({
      type: 'provider_hello_ack',
      protocol: 1,
      provider_epoch: this.providerEpoch,
      provider_instance_id: this.providerInstanceId,
      lease_ttl_ms: this.leaseTtlMs,
      shared_saas: true,
    })
    for (const waiter of this.waiters.splice(0)) waiter.resolve()
  }

  onMessage(message) {
    if (message?.type === 'provider_hello') {
      this.#ackHello(message)
      return
    }
    if (message?.type === 'provider_result') {
      const pending = this.pending.get(message.command_id)
      if (pending === undefined) return
      this.pending.delete(message.command_id)
      clearTimeout(pending.timer)
      if (message.ok === true) pending.resolve(message.result ?? null)
      else pending.reject(extensionFailure(message.error))
      return
    }
    if (message?.type === 'channel_closed' || message?.type === 'channel_close_ack') {
      return
    }
  }

  /** 打开一个会话 channel，并启动租约续期；channel_epoch 是随机的、不能复用。 */
  ensureChannel(owner) {
    const existing = this.channels.get(owner)
    if (existing !== undefined) return existing
    if (!this.ready) throw new BrowserExtError('extension_not_ready', 'WorkBuddy 扩展还没有完成握手')
    const channel = { epoch: `pcwork-${randomUUID()}`, owner }
    this.channels.set(owner, channel)
    this.send({ type: 'channel_open', channel_epoch: channel.epoch, lease_ttl_ms: this.leaseTtlMs, session_id: owner })
    const timer = setInterval(() => {
      try { this.send({ type: 'channel_renew', channel_epoch: channel.epoch, lease_deadline_ms: this.leaseTtlMs }) } catch { /* 连接断开由 fail 收尾 */ }
    }, this.renewMs)
    timer.unref?.()
    channel.timer = timer
    return channel
  }

  call(owner, method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.ready) return Promise.reject(new BrowserExtError('extension_not_ready', 'WorkBuddy 扩展还没有完成握手'))
    let channel
    try { channel = this.ensureChannel(owner) } catch (error) { return Promise.reject(error) }
    const commandId = this.nextCommandId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId)
        try { this.send({ type: 'cancel', channel_epoch: channel.epoch, command_id: commandId }) } catch { /* 已断开 */ }
        reject(new BrowserExtError('extension_timeout', `WorkBuddy 扩展 ${method} 超过 ${timeoutMs}ms 未返回`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(commandId, { resolve, reject, timer, channelEpoch: channel.epoch })
      try {
        this.send({ type: 'command', command_id: commandId, channel_epoch: channel.epoch, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(commandId)
        reject(error instanceof BrowserExtError ? error : new BrowserExtError('extension_disconnected', error?.message ?? String(error)))
      }
    })
  }

  closeChannel(owner) {
    const channel = this.channels.get(owner)
    if (channel === undefined) return
    clearInterval(channel.timer)
    this.channels.delete(owner)
    for (const [id, pending] of [...this.pending]) {
      if (pending.channelEpoch !== channel.epoch) continue
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(new BrowserExtError('session_closed', '浏览器会话已关闭'))
    }
    try { this.send({ type: 'channel_close', channel_epoch: channel.epoch }) } catch { /* 连接已断开 */ }
  }

  fail(error) {
    this.ready = false
    for (const channel of this.channels.values()) clearInterval(channel.timer)
    this.channels.clear()
    const failure = error instanceof BrowserExtError ? error : new BrowserExtError('extension_disconnected', error?.message ?? String(error))
    for (const waiter of this.waiters.splice(0)) waiter.reject(failure)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(failure)
    }
    this.pending.clear()
  }
}

function tabEntry(tab) {
  const id = Number(tab.id)
  if (!Number.isSafeInteger(id) || id < 0 || typeof tab.generation !== 'string') return undefined
  return { id, generation: tab.generation, url: tab.url ?? '', title: tab.title ?? '', selected: tab.selected === true }
}

/** WorkBuddy 扩展的会话与动作映射。 */
export class WorkBuddyAdapter {
  constructor({ send, logger, leaseTtlMs, renewMs, timeoutMs } = {}) {
    this.connection = new WorkBuddyConnection({ send, leaseTtlMs, renewMs, timeoutMs })
    this.logger = logger
    this.sessions = new Map()
  }

  get connected() { return this.connection.ready }

  whenReady() { return this.connection.whenReady() }

  onMessage(message) { this.connection.onMessage(message) }

  onDisconnect(reason) { this.connection.fail(new BrowserExtError('extension_disconnected', reason || 'WorkBuddy 扩展连接断开')) }

  #state(owner) {
    let state = this.sessions.get(owner)
    if (state === undefined) {
      state = { owner, tabs: new Map(), currentTabId: undefined, snapshot: undefined }
      this.sessions.set(owner, state)
    }
    return state
  }

  #requireState(owner) {
    const state = this.sessions.get(owner)
    if (state === undefined) throw new BrowserExtError('session_not_open', '浏览器会话还没有打开：先调用 pcwork_browser open')
    return state
  }

  #remember(state, tab) {
    const entry = tabEntry(tab)
    if (entry === undefined) return undefined
    state.tabs.set(entry.id, entry)
    if (state.currentTabId === undefined) state.currentTabId = entry.id
    return entry
  }

  #tab(state, raw) {
    const id = raw === undefined || raw === null
      ? (state.currentTabId ?? (state.tabs.size === 1 ? [...state.tabs.keys()][0] : undefined))
      : numericTabId(raw)
    if (id === undefined) throw new BrowserExtError('no_tab', '会话还没有标签页：先调用 pcwork_browser open')
    const entry = state.tabs.get(id)
    if (entry === undefined) throw new BrowserExtError('tab_not_owned', `标签页 ${id} 不属于当前会话`)
    return entry
  }

  async #focus(state, owner, entry) {
    if (entry.selected === true) return
    await this.connection.call(owner, 'tab.focus', { tabId: entry.id, generation: entry.generation })
    for (const tab of state.tabs.values()) tab.selected = tab.id === entry.id
  }

  async #refreshTabs(owner, state) {
    const list = await this.connection.call(owner, 'tabs.list', {})
    if (Array.isArray(list)) {
      state.tabs.clear()
      for (const tab of list) this.#remember(state, tab)
      if (!state.tabs.has(state.currentTabId)) state.currentTabId = state.tabs.size > 0 ? [...state.tabs.keys()][0] : undefined
    }
    return [...state.tabs.values()]
  }

  async open(owner, { url } = {}) {
    await this.connection.whenReady()
    const state = this.#state(owner)
    this.connection.ensureChannel(owner)
    let created
    if (state.tabs.size === 0 || (typeof url === 'string' && url.length > 0)) {
      created = await this.connection.call(owner, 'tabs.new', { ...(typeof url === 'string' && url ? { url } : {}) })
      const entry = this.#remember(state, created)
      if (entry) state.currentTabId = entry.id
    }
    await this.#refreshTabs(owner, state)
    return {
      ok: true,
      adapter: 'workbuddy',
      channel: 'extension',
      session: owner,
      tabs: [...state.tabs.values()],
    }
  }

  async listTabs(owner) {
    const state = this.#requireState(owner)
    return this.#refreshTabs(owner, state)
  }

  async perform(owner, action, args = {}) {
    const state = this.#requireState(owner)
    const tab = this.#tab(state, args.tabId)
    const base = { tabId: tab.id, generation: tab.generation }
    if (['click', 'fill', 'press', 'scroll'].includes(action)) await this.#focus(state, owner, tab)
    let result
    switch (action) {
      case 'navigate':
        result = await this.connection.call(owner, 'tab.goto', { ...base, url: nonEmptyString(args.url, 'url') })
        this.#remember(state, result)
        break
      case 'snapshot': {
        const text = await this.connection.call(owner, 'dom_cua.get_visible_dom', base)
        state.snapshot = typeof text === 'string' ? text : JSON.stringify(text ?? '')
        result = { text: state.snapshot }
        break
      }
      case 'click': {
        const nodeId = String(args.ref ?? '')
        if (!nodeId) throw new BrowserExtError('invalid_params', 'ref 必须是非空字符串')
        result = await this.connection.call(owner, 'dom_cua.click', { ...base, node_id: nodeId })
        state.snapshot = undefined
        break
      }
      case 'fill': {
        const nodeId = String(args.ref ?? '')
        if (!nodeId) throw new BrowserExtError('invalid_params', 'ref 必须是非空字符串')
        await this.connection.call(owner, 'dom_cua.click', { ...base, node_id: nodeId })
        result = await this.connection.call(owner, 'dom_cua.type', { ...base, text: nonEmptyString(args.text, 'text') })
        state.snapshot = undefined
        break
      }
      case 'press':
        result = await this.connection.call(owner, 'cua.keypress', { ...base, keys: nonEmptyString(args.key ?? args.keys, 'key') })
        state.snapshot = undefined
        break
      case 'scroll': {
        const amount = Number.isFinite(args.amount) ? args.amount : 3
        const sign = args.direction === 'up' ? -1 : 1
        result = await this.connection.call(owner, 'cua.scroll', {
          ...base,
          x: Number.isFinite(args.x) ? args.x : 400,
          y: Number.isFinite(args.y) ? args.y : 300,
          scrollY: sign * amount * 400,
          scrollX: 0,
        })
        state.snapshot = undefined
        break
      }
      case 'screenshot':
        result = await this.connection.call(owner, 'tab.screenshot', { ...base, format: 'jpeg', quality: 75 })
        break
      case 'handoff':
        await this.connection.call(owner, 'tab.focus', base)
        result = { text: `已切到标签页 ${tab.id}，等待用户处理。` }
        break
      case 'wait':
        if (typeof args.text !== 'string' || args.text.length === 0) {
          throw new BrowserExtError('unsupported_action', 'WorkBuddy 的 wait 只支持等待文本出现')
        }
        {
          const timeoutMs = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 15000
          const deadline = Date.now() + timeoutMs
          for (;;) {
            const text = await this.connection.call(owner, 'dom_cua.get_visible_dom', base)
            if (typeof text === 'string' && text.includes(args.text)) { result = { text: `已等到：${args.text}` }; break }
            if (Date.now() >= deadline) throw new BrowserExtError('wait_timeout', `等待 ${args.text} 超时`)
            await new Promise((resolve) => { const timer = setTimeout(resolve, 250); timer.unref?.() })
          }
        }
        break
      default:
        throw new BrowserExtError('unsupported_action', `WorkBuddy 适配器不支持 ${action}`)
    }
    return { ...(typeof result === 'object' && result !== null ? result : { text: result ?? '' }), tabId: tab.id }
  }

  async close(owner) {
    const state = this.sessions.get(owner)
    if (state === undefined) return { ok: true, closed: false }
    try {
      await this.connection.call(owner, 'tabs.finalize', { keep: [] })
    } finally {
      this.connection.closeChannel(owner)
      this.sessions.delete(owner)
    }
    return { ok: true, closed: true }
  }

  status() {
    return { adapter: 'workbuddy', connected: this.connected, sessions: [...this.sessions.keys()] }
  }
}
