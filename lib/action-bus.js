// 动作总线：把「在哪个桌面做什么」收敛成一个请求信封，后端只负责执行。
//
// 这一层不做抓帧、不做注入，只做四件事：校验请求、判观测是否还新鲜、拦高危动作、
// 把后端的回包归一化成同一个信封。后端由调用方注入（virtual 在 lib/session.js，
// 主桌面在 lib/desktop.js），所以同一条工具链可以换后端而不改工具。
import { acknowledged, assessSameIdentity } from './risk.js'
import { escalationFor } from './escalation.js'
import { resolveRelative } from './coordinates.js'

/** 信封里的原因码。除 ok 之外都表示动作没有生效或没有完全生效。 */
export const REASON = Object.freeze({
  ok: 'ok',
  preempted: 'preempted',
  stale: 'stale',
  blocked: 'blocked',
  needs_confirmation: 'needs_confirmation',
  desktop_unsupported: 'desktop_unsupported',
  // 相对坐标要一份画面当参照系，而会话里还没有截取过
  screenshot_required: 'screenshot_required',
  // 调用方给的观测不是那份画面的观测：参照系换了，坐标不再指同一处
  stale_snapshot: 'stale_snapshot',
  // 控制台锁屏或窗口最小化，两条抓屏通道都无法获取实时画面
  desktop_hidden: 'desktop_hidden',
  // 独立桌面的客户端已断开：会话还在，但桌面停止渲染，抓帧无法获取内容
  session_disconnected: 'session_disconnected',
  user_timeout: 'user_timeout',
  // 用户键鼠输入一直很密集，静默期等满仍没安静，动作在第一个桌面副作用前放弃
  user_active: 'user_active',
  // 独立桌面正在被用户接管：桌面这座机器上没有第二个用户，但有用户正隔着接管页操作
  awaiting_user: 'awaiting_user',
})

/**
 * 高风险动作的分类。命中就给 needs_confirmation，等用户点头再动。
 *
 * 只在主桌面上判：独立桌面是插件自己的会话，误操作只影响该桌面；主桌面上的动作打到的是
 * 用户正在用的程序，付费、登录、修改权限这类不可逆操作必须先确认。
 */
const RISK_RULES = [
  {
    category: 'payment',
    words: ['支付', '付款', '转账', '汇款', '下单', '购买', '结算', '提现', '充值', '付款码', '免密',
      'pay', 'payment', 'checkout', 'purchase', 'transfer money', 'withdraw', 'place order'],
  },
  {
    category: 'auth',
    words: ['登录', '登陆', '注册', '密码', '验证码', '短信码', '动态码', '二次验证', '两步验证', '生物识别',
      '人脸', '指纹', 'sign in', 'sign up', 'log in', 'login', 'password', 'passcode', 'captcha', '2fa', 'otp'],
  },
  {
    category: 'account',
    words: ['重置密码', '修改密码', '改密码', '绑定手机', '换绑', '解绑', '授权', '吊销', '注销账号',
      '关闭二步验证', 'api key', 'access token', 'reset password', 'change password', 'revoke', 'unbind'],
  },
  {
    category: 'system',
    words: ['管理员', '以管理员身份', 'uac', '提权', '注册表', 'regedit', '组策略', '防火墙', '卸载',
      '格式化', '分区', 'defender', 'run as administrator', 'elevate', 'gpedit', 'firewall', 'uninstall', 'format'],
  },
]

const TEXT_FIELDS = ['text', 'name', 'label', 'title', 'value', 'query', 'selector', 'reason', 'note', 'command']

/** 把请求里能读出可读文本的字段拼成一段，给关键词匹配用；坐标、时长这类数字不参与。 */
function riskText({ params, observation } = {}) {
  const parts = []
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0) parts.push(value)
    else if (Array.isArray(value)) for (const item of value) push(item)
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) push(item)
  }
  for (const field of TEXT_FIELDS) push(params?.[field])
  push(observation?.title)
  push(observation?.name)
  push(observation?.controls)
  return parts.join(' ').toLowerCase()
}

/**
 * 判定一次动作是否需要用户确认。
 *
 * 只读命令与 waitUser 直接放行：前者不动任何状态；后者是把桌面交给用户的过程本身，
 * 请求文案里出现「登录」「密码」正是要请用户去做的事，闸在这里会把交接本身拦死。
 * @returns {{category: string, matched: string}|null} 命中则给分类与命中的词
 */
export function assessRisk({ command, params, observation } = {}) {
  if (NO_RISK.has(command)) return null
  const text = riskText({ params, observation })
  if (text.length === 0) return null
  for (const rule of RISK_RULES) {
    for (const word of rule.words) {
      if (text.includes(word)) return { category: rule.category, matched: word }
    }
  }
  return null
}

/**
 * 主桌面只给主 Agent 用：几个子代理同时抢一块桌面会互相踩，而且用户正坐在那块桌面前。
 * 判定只看会话头的 origin（父会话存在不代表是子代理），取不到会话头就放行。宁可宽松也不误伤主 Agent。
 * @returns {object|undefined} 拒稿信封，或 undefined 表示可以走
 */
export function mainDesktopBlocked(desktop, header) {
  if (desktop !== 'main') return undefined
  if (header?.origin !== 'subagent') return undefined
  return {
    ok: false,
    lane: 'main',
    replaySafe: true,
    degraded: false,
    observation: null,
    reason: 'desktop_unsupported',
    detail: '主桌面只给主 Agent 用；子代理在独立桌面里做事',
    delivery: 'not_delivered',
    retry: 'safe',
  }
}

/** 只读命令：重放一遍不会改变任何状态，失败可以直接重试。 */
const READ_ONLY = new Set(['snapshot', 'uiProbe', 'uiTree', 'uiGet', 'uiWait'])

/** 键盘命令按当前焦点投递、不读画面坐标：观测号过期不应拦键盘输入 */
const KEYBOARD_COMMANDS = new Set(['type', 'paste', 'key', 'keydown', 'keyup', 'chord'])

/** 不过高危闸的命令：只读的，加上 waitUser（把桌面交给用户的动作本身，不动键鼠）。 */
const NO_RISK = new Set(['snapshot', 'uiProbe', 'uiTree', 'uiGet', 'uiWait', 'waitUser'])

/**
 * 动作到底有没有发出去。语义动作只证明模式调用返回了，不证明界面真的变了；
 * 要等后端回读状态后才能升到 delivered_verified。
 */
export const DELIVERY = Object.freeze({
  not_delivered: 'not_delivered',
  delivery_uncertain: 'delivery_uncertain',
  delivered_unverified: 'delivered_unverified',
  delivered_verified: 'delivered_verified',
  unknown: 'unknown',
})

const DELIVERY_VALUES = new Set(Object.values(DELIVERY))

/** 后端在发输入之前就能判定的失败：重试不会造成第二次动作 */
const NOT_DELIVERED_CODES = new Set(['ui_tree_invalid', 'ui_helper_not_ready', 'modifiers_required', 'user_active'])

/** helper 把「元素失效、不可见、没有可用模式」放在 mode 里并以 ok:true 回包，投递层要按 mode 判失败。 */
const NOT_DELIVERED_MODES = new Set(['unresolved', 'unavailable', 'failed', 'stale_ref', 'offscreen', 'no_action_pattern', 'wait_bad_predicate'])

/** 重试只看投递结果：没有发出去才安全，发出去了再点一次就是重复动作。 */
const RETRY_BY_DELIVERY = Object.freeze({
  not_delivered: 'safe',
  delivery_uncertain: 'unsafe',
  delivered_unverified: 'unsafe',
  delivered_verified: 'unsafe',
  unknown: 'unknown',
})

function deliveryOf(reply, command) {
  if (reply !== null && typeof reply === 'object' && DELIVERY_VALUES.has(reply.delivery)) return reply.delivery
  if (READ_ONLY.has(command)) return undefined
  // helper 把模式不支持、token 过期这类「没发出去」的结果放在 mode 里，外层仍是 ok:true
  if (reply !== null && typeof reply === 'object' && NOT_DELIVERED_MODES.has(reply.mode)) return DELIVERY.not_delivered
  if (reply !== null && typeof reply === 'object' && reply.ok === false) return DELIVERY.not_delivered
  if (command === 'uiSetValue' && reply?.verified === true) return DELIVERY.delivered_verified
  return DELIVERY.delivered_unverified
}

function envelope(base, extra) {
  const result = {
    ok: base.ok === true,
    lane: base.lane,
    replaySafe: base.replaySafe === true,
    degraded: base.degraded === true,
    observation: base.observation ?? null,
  }
  if (base.ok !== true) result.reason = base.reason ?? REASON.blocked
  if (base.detail !== undefined) result.detail = base.detail
  if (base.delivery !== undefined) {
    result.delivery = base.delivery
    result.retry = RETRY_BY_DELIVERY[base.delivery] ?? 'unknown'
  }
  if (base.risk !== undefined) result.risk = base.risk
  if (extra !== undefined && extra !== null && typeof extra === 'object') Object.assign(result, extra)
  return result
}

/** 后端回包可能自带 degraded（例如语义通道退成像素点击），信封要把它抬到顶层。 */
function degradedOf(reply) {
  if (reply?.degraded === true) return true
  return reply?.mode === 'pixel'
}

const DEFAULT_DEADLINE_MS = 30000
// Node 对超过 32 位有符号上限的 setTimeout 会改成 1ms 立即触发，长预算必须在这里收口。
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 日志里保留堆栈与 details；回给模型的 detail 仍只放一句人话 */
function describeError(error) {
  const text = error?.stack ?? error?.message ?? String(error)
  if (error?.details === undefined) return text
  let details
  try {
    details = JSON.stringify(error.details)
  } catch {
    details = String(error.details)
  }
  return `${text}\ndetails: ${details.length > 2000 ? `${details.slice(0, 2000)}…` : details}`
}

/**
 * 建一条动作总线。后端形状：
 *   { supports?(command), isStale?(observationId), observe?(), shot?(), run(command, params, ctx), label? }
 * 缺 supports 视为接受任意命令，缺 isStale 视为永远新鲜。
 * shot() 回 { observation, region }：最近一次截取画面与它覆盖的区域，供相对坐标换算。
 */
export function createActionBus({ backends = {}, logger, defaultDeadlineMs = DEFAULT_DEADLINE_MS } = {}) {
  return {
    /**
     * @param {{desktop?: string, command: string, params?: object, observation?: string, deadlineMs?: number}} request
     */
    async dispatch(request = {}) {
      const desktop = typeof request.desktop === 'string' && request.desktop.length > 0 ? request.desktop : 'virtual'
      const command = typeof request.command === 'string' ? request.command.trim() : ''
      let params = request.params ?? {}
      const backend = backends[desktop]
      const lane = backend?.label ?? desktop
      const observe = () => (typeof backend?.observe === 'function' ? backend.observe() : null)

      if (backend === undefined) {
        return envelope({
          ok: false, lane, reason: REASON.desktop_unsupported, detail: `没有 ${desktop} 后端`, observation: null,
          delivery: DELIVERY.not_delivered,
        })
      }
      if (command.length === 0) {
        return envelope({
          ok: false, lane, reason: REASON.blocked, detail: 'command 为空', observation: observe(),
          delivery: DELIVERY.not_delivered,
        })
      }
      if (typeof backend.supports === 'function' && backend.supports(command) !== true) {
        return envelope({
          ok: false, lane, reason: REASON.desktop_unsupported, detail: `${desktop} 后端不支持 ${command}`, observation: observe(),
          delivery: DELIVERY.not_delivered,
        })
      }
      // 相对坐标按最近一次截取画面的区域换算。参照系不匹配时不移动键鼠：
      // 没有画面时没有可参照的宽高，画面换过之后同一组千分比指向的是别处。
      const shot = typeof backend.shot === 'function' ? backend.shot() : undefined
      const relative = resolveRelative(params, shot?.region)
      if (relative.ok !== true) {
        return envelope({
          ok: false, lane, replaySafe: READ_ONLY.has(command), reason: relative.reason, detail: relative.detail,
          observation: observe(), delivery: DELIVERY.not_delivered,
        })
      }
      // 相对坐标认两份观测：截那张图时的，或者当前的（画面还是最后一张，没被换掉）。
      // 两个都不是，说明调用方手上是一份更早的观测。
      if (relative.applied === true && request.observation !== undefined
        && request.observation !== shot?.observation && request.observation !== observe()) {
        return envelope({
          ok: false, lane, replaySafe: READ_ONLY.has(command), reason: REASON.stale_snapshot,
          detail: '相对坐标参照的是最近一次截取画面，这份观测已经换过；重新截取画面再动',
          observation: observe(), delivery: DELIVERY.not_delivered,
        })
      }
      params = relative.params
      // 观测已经过期（仅对依赖画面/窗口观测的命令判）：不执行动作，在回包里直接给出可用的当前观测号供重试
      if (!KEYBOARD_COMMANDS.has(command) && request.observation !== undefined
        && typeof backend.isStale === 'function' && backend.isStale(request.observation)) {
        const current = observe()
        return envelope({
          ok: false, lane, replaySafe: READ_ONLY.has(command), reason: REASON.stale,
          detail: `观测已过期；带本次回包的 observation 重试即可（${current ?? ''}），若界面已变请先看新 tree 或 snapshot`, observation: current,
          delivery: DELIVERY.not_delivered,
        })
      }
      if (desktop === 'main') {
        const risk = assessRisk({ command, params, observation: request.observation })
        if (risk !== null) {
          return envelope({
            ok: false, lane, replaySafe: false, reason: REASON.needs_confirmation, risk, observation: observe(),
            delivery: DELIVERY.not_delivered,
          })
        }
      }
      // 单实例程序会让用户正在使用的实例退出登录：影响的是同一个账号，与动作落在哪个桌面无关，
      // 所以这道闸两个桌面都过。认过的那几个（ackRisk）照放行。
      const identity = assessSameIdentity({ params })
      if (identity !== null) {
        const acked = acknowledged(params.ackRisk)
        if (acked.has(identity.app) !== true && acked.has('*') !== true) {
          return envelope({
            ok: false, lane, replaySafe: false, reason: REASON.needs_confirmation, risk: identity, observation: observe(),
            delivery: DELIVERY.not_delivered,
          })
        }
      }

      const requestedDeadlineMs = Number.isFinite(request.deadlineMs) && request.deadlineMs > 0
        ? request.deadlineMs
        : defaultDeadlineMs
      const deadlineMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.round(requestedDeadlineMs)))
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(Symbol.for('pcwork.deadline')), deadlineMs)
      })
      // ackRisk 只在这一层消费：后端不认识它，带下去会变成「未知参数」
      const { ackRisk: _ackRisk, ...runParams } = params
      try {
        const raced = await Promise.race([
          Promise.resolve().then(() => backend.run(command, runParams, { desktop, deadlineMs })),
          timeout,
        ])
        if (raced === Symbol.for('pcwork.deadline')) {
          return envelope({
            ok: false, lane, replaySafe: false, reason: REASON.blocked, detail: `超过 ${deadlineMs}ms 没有回包`, observation: observe(),
            delivery: DELIVERY.unknown,
          })
        }
        const reply = raced ?? {}
        // 后端没带回观测号时只读一次当前值，避免一次回包触发多次状态查询
        const observation = typeof reply.observation === 'string' ? reply.observation : observe()
        const { observation: ignored, ...rest } = reply
        const escalation = rest.escalation ?? escalationFor(command, reply)
        return envelope({
          ok: true, lane, replaySafe: READ_ONLY.has(command), degraded: degradedOf(reply), observation,
          delivery: deliveryOf(reply, command),
        }, escalation === undefined ? rest : { ...rest, escalation })
      } catch (error) {
        logger?.warn?.(`[pcwork] ${desktop} 动作 ${command} 失败：${describeError(error)}`)
        // 后端可以把原因码挂在 error.code 上（preempted / stale / user_timeout），认得的原样透出
        const code = error?.code
        const reason = typeof code === 'string' && Object.values(REASON).includes(code) ? code : REASON.blocked
        return envelope({
          ok: false, lane, replaySafe: false, reason,
          detail: error?.message ?? String(error), observation: observe(),
          delivery: NOT_DELIVERED_CODES.has(code) ? DELIVERY.not_delivered : DELIVERY.unknown,
          ...(error?.risk === undefined ? {} : { risk: error.risk }),
        })
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
