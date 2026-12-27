// 主桌面的临时令牌：子代理没有对话通道，同意只能由主 Agent 在对话里取到。
// 令牌把「用户已经同意」变成一段可校验的凭据，绑死在具体子会话与具体动作上。
//
// 这里只管凭据本身：签发、核对、记账、收回。要不要签发（询问用户）在 lib/index.js 的工具里，
// 判定「主桌面只给主 Agent」仍然是 lib/action-bus.js 的 mainDesktopBlocked。
import { randomBytes } from 'node:crypto'

/** 令牌前缀：日志与错误文案里靠它认出这是凭据。 */
export const GRANT_PREFIX = 'pwg_'

/** 令牌的默认边界。上限是给调用方的护栏，不是安全边界。真正的边界是用户点的那一下。 */
export const GRANT_LIMITS = Object.freeze({
  ttlMs: 180_000,
  maxTtlMs: 1_800_000,
  maxActions: 20,
  maxActionCap: 200,
  ledgerLines: 5,
})

/**
 * 动作的读法。签发时给用户看的卡片、被拒时的说明都从这里取，
 * 同一个动作才有同一个名字。
 */
export const GRANT_LABELS = Object.freeze({
  snapshot: '截取画面',
  uiProbe: '枚举窗口',
  uiTree: '读取界面树',
  uiClick: '点击元素',
  uiSetValue: '填写元素',
  move: '移动指针',
  moveRelative: '相对移动',
  click: '点击',
  drag: '拖动',
  hold: '按住',
  wheel: '滚轮',
  type: '输入文本',
  key: '按键',
  chord: '组合键',
  launch: '启动程序',
})

/** 给用户看的动作名：没登记的动作原样显示，不编一个更好听的说法。 */
export function labelOf(action) {
  return GRANT_LABELS[action] ?? action
}

/**
 * 不烧次数的回包原因。都在动作真正碰到桌面之前发生：
 * 观测过期、租约不在、要用户确认、用户抢回桌面、等用户超时、派发前令牌已经失效。
 */
const NOT_CONSUMED = new Set([
  'stale', 'stale_snapshot', 'screenshot_required', 'blocked', 'needs_confirmation', 'preempted', 'user_timeout', 'user_active',
  'token_revoked', 'token_expired',
])

function bounded(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(Math.trunc(number), min), max)
}

export class GrantBook {
  #grants = new Map()
  // 撤销过的令牌留个墓碑：再来时回 token_revoked，与「没见过这个令牌」分开
  #revoked = new Set()
  #now

  constructor({ now = Date.now } = {}) {
    this.#now = now
  }

  get size() {
    this.#sweep()
    return this.#grants.size
  }

  /**
   * 签发一张令牌。动作集为空直接抛错：一张什么都能干的令牌等于没绑。
   * @returns {object} 令牌本体（含 id 与记账）
   */
  mint({ target, desktop = 'main', actions, hwnd, maxActions, ttlMs, reason = '', label = '' }) {
    const list = [...new Set((Array.isArray(actions) ? actions : []).filter((item) => typeof item === 'string' && item.length > 0))]
    if (list.length === 0) throw new Error('mint 需要至少一个动作')
    if (typeof target !== 'string' || target.length === 0) throw new Error('mint 需要 target')
    const now = this.#now()
    const grant = {
      id: `${GRANT_PREFIX}${randomBytes(16).toString('base64url')}`,
      target,
      label,
      desktop,
      actions: list,
      hwnd: Number.isFinite(hwnd) ? hwnd : null,
      maxActions: bounded(maxActions, GRANT_LIMITS.maxActions, 1, GRANT_LIMITS.maxActionCap),
      used: 0,
      reason,
      createdAt: now,
      expiresAt: now + bounded(ttlMs, GRANT_LIMITS.ttlMs, 1000, GRANT_LIMITS.maxTtlMs),
      ledger: [],
    }
    this.#grants.set(grant.id, grant)
    return grant
  }

  /**
   * 检查这张令牌能否覆盖本次调用，能覆盖时立即记录（先扣减次数，settle 时退回）。
   * @returns {{ok: true, ticket: object}|{ok: false, code: string, detail: string}}
   */
  authorize({ token, header, desktop, needs }) {
    const need = (Array.isArray(needs) ? needs : []).filter((item) => typeof item?.action === 'string' && item.action.length > 0)
    const grant = typeof token === 'string' && token.length > 0 ? this.#grants.get(token) : undefined
    if (grant === undefined) {
      // 先查再扫：过期令牌要能回 token_expired，别被管家扫成「没有这个令牌」
      this.#sweep()
      if (typeof token === 'string' && this.#revoked.has(token)) {
        return { ok: false, code: 'token_revoked', detail: '这张令牌已经被主 Agent 撤销了：停手，等主 Agent 重新签发' }
      }
      return { ok: false, code: 'token_rejected', detail: '没有可用的 grantToken：主桌面只给主 Agent 用，子代理要它得先让主 Agent 签发一张' }
    }
    if (header?.id !== grant.target) {
      return { ok: false, code: 'token_rejected', detail: '这张令牌签给的是另一个子代理，带过来也没用' }
    }
    if (desktop !== grant.desktop) {
      return { ok: false, code: 'token_rejected', detail: `这张令牌只覆盖 ${grant.desktop === 'main' ? '主桌面' : '独立桌面'}` }
    }
    if (this.#now() >= grant.expiresAt) {
      this.#grants.delete(grant.id)
      return { ok: false, code: 'token_expired', detail: '令牌过期了：让主 Agent 重新签一张' }
    }
    for (const item of need) {
      if (!grant.actions.includes(item.action)) {
        return { ok: false, code: 'token_rejected', detail: `这张令牌不含「${labelOf(item.action)}」：要它得重新签` }
      }
      if (grant.hwnd !== null && Number.isFinite(item.hwnd) && item.hwnd !== grant.hwnd) {
        return { ok: false, code: 'token_rejected', detail: `这张令牌只覆盖窗口 ${grant.hwnd}，这次是 ${item.hwnd}` }
      }
    }
    if (grant.used + need.length > grant.maxActions) {
      return { ok: false, code: 'token_exhausted', detail: `令牌的次数用完了（已用 ${grant.used}/${grant.maxActions}）：让主 Agent 重新签一张` }
    }
    grant.used += need.length
    const entries = need.map((item) => {
      const entry = { at: this.#now(), action: item.action, hwnd: Number.isFinite(item.hwnd) ? item.hwnd : null, state: 'run' }
      grant.ledger.push(entry)
      return entry
    })
    return { ok: true, ticket: { grant, entries } }
  }

  /**
   * 票根收尾。动作在碰到桌面之前就被拦下的，把预扣的次数退回去；
   * 真跑过但失败的照常算。失败本身也是「这块桌面被动过」的证据。
   */
  settle(ticket, value) {
    if (ticket === undefined) return value
    if (value?.ok !== false) return value
    const reason = value.reason ?? 'failed'
    if (!NOT_CONSUMED.has(reason)) {
      for (const entry of ticket.entries) entry.state = reason
      return value
    }
    // 多步调用里跑过的步骤照常算：只有后面没执行的这几条退回去。
    // executed 含 wait 这类不占令牌的步骤，所以它是上界。宁可多扣，不会少扣。
    const executed = Number.isInteger(value.executed) ? Math.max(0, Math.min(value.executed, ticket.entries.length)) : 0
    const ran = ticket.entries.slice(0, executed)
    const refunded = ticket.entries.slice(executed)
    ticket.grant.used = Math.max(0, ticket.grant.used - refunded.length)
    refunded.forEach((entry) => { entry.state = `refunded:${reason}` })
    ran.forEach((entry) => { entry.state = reason })
    return value
  }

  /**
   * 派发前再核对一次票根：等静默期或等用户让出桌面的这段时间里，令牌可能已经被撤销或过期。
   * @returns {{ok: true}|{ok: false, code: string, detail: string}}
   */
  recheck(ticket) {
    if (ticket === undefined) return { ok: true }
    if (this.#now() >= ticket.grant.expiresAt) {
      this.#grants.delete(ticket.grant.id)
      return { ok: false, code: 'token_expired', detail: '令牌过期了：这次动作没有发出；让主 Agent 重新签一张' }
    }
    if (this.#grants.get(ticket.grant.id) !== ticket.grant) {
      return { ok: false, code: 'token_revoked', detail: '令牌已经被撤销：这次动作没有发出；等主 Agent 重新签发' }
    }
    return { ok: true }
  }

  list() {
    this.#sweep()
    return [...this.#grants.values()]
      .sort((left, right) => right.createdAt - left.createdAt)
      .map((grant) => this.view(grant))
  }

  view(grant) {
    return {
      id: grant.id,
      target: grant.target,
      label: grant.label,
      desktop: grant.desktop,
      actions: [...grant.actions],
      hwnd: grant.hwnd,
      maxActions: grant.maxActions,
      used: grant.used,
      remaining: Math.max(0, grant.maxActions - grant.used),
      expiresInMs: Math.max(0, grant.expiresAt - this.#now()),
      reason: grant.reason,
      ledger: grant.ledger.slice(-GRANT_LIMITS.ledgerLines).map((entry) => ({
        at: entry.at,
        action: entry.action,
        hwnd: entry.hwnd,
        state: entry.state,
      })),
    }
  }

  revoke(token) {
    const removed = this.#grants.delete(token)
    if (removed) this.#rememberRevoked(token)
    return removed
  }

  /** 子会话收工（或被 interrupt）时把它名下的令牌一起收掉。 */
  revokeFor(target) {
    let removed = 0
    for (const [token, grant] of this.#grants) {
      if (grant.target === target) {
        this.#grants.delete(token)
        this.#rememberRevoked(token)
        removed += 1
      }
    }
    return removed
  }

  #rememberRevoked(token) {
    this.#revoked.add(token)
    // 墓碑只留最近这些：它只为把「被撤销」与「没见过」分开，不承担别的账
    while (this.#revoked.size > 500) this.#revoked.delete(this.#revoked.values().next().value)
  }

  #sweep() {
    const now = this.#now()
    for (const [token, grant] of this.#grants) {
      if (now >= grant.expiresAt) this.#grants.delete(token)
    }
  }
}
