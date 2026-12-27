/**
 * 工具共享运行期：主桌面令牌、常允许范围、租约身份与守卫。
 * 状态由 createToolRuntime 按 apply 创建一次，工具模块只通过返回对象访问。
 */
import { mainDesktopBlocked } from './action-bus.js'
import { GrantBook, labelOf } from './grants.js'
import { HOST_OWNER } from './lease.js'
import { BUS_COMMAND } from './steps.js'
import { GRANT_ALLOW, GRANT_ALWAYS, GRANT_DENY, GRANT_DENY_ALWAYS } from './tool-schemas.js'

/** 只接独立桌面的工具用这条：显式传 main 会被这里拒绝 */
export function assertDesktopSupported(args) {
  if (args?.desktop === 'main') {
    const error = new Error('主桌面只开放 input / ui / snapshot，命令行与会话控制仍在独立桌面执行')
    error.code = 'desktop_unsupported'
    throw error
  }
}

export function createToolRuntime({ ctx, skillGate }) {
  const sessionHeaderOf = (exec) => {
    const direct = exec?.agent?.session?.header
    if (direct !== undefined) return direct
    const id = exec?.agent?.id
    if (id === undefined || typeof ctx.sessions?.get !== 'function') return undefined
    return ctx.sessions.get(id)?.header
  }

  /**
   * 主桌面的临时令牌。签发点在 pcwork_grant：只有用户在卡片上点允许才 mint，
   * 校验与记账都在这一层，进程重启即全部失效。
   */
  const grants = new GrantBook()
  /**
   * 用户在卡片上勾了「记住」之后留下的态度：同一子会话、同一桌面、同一套动作、
   * 同一个窗口，再来要就不问，按上次的允许或拒绝办。只在内存里，进程退出即消失。
   */
  const standing = new Map()
  // 一个窗口只留一条态度：同一范围内后来的表态覆盖先前那条，撤令牌时整条作废
  const standingKey = (target, desktop, hwnd) => [target, desktop, hwnd ?? ''].join('\u0000')
  const standingCovers = (entry, { target, desktop, hwnd, actions }) =>
    entry.target === target
      && entry.desktop === desktop
      && (entry.hwnd === undefined || entry.hwnd === hwnd)
      && actions.every((action) => entry.actions.includes(action))
  /** 同一范围可能既被允许过又被拒绝过；拒绝优先，宁可多问一次也不放过 */
  const standingDecision = (scope) => {
    const entries = [...standing.values()].filter((entry) => standingCovers(entry, scope))
    return entries.find((entry) => entry.denied === true) ?? entries[0]
  }
  const remember = (scope, extra) => {
    standing.set(standingKey(scope.target, scope.desktop, scope.hwnd), { ...scope, ...extra })
  }

  // 子会话收工（含被中断）后它名下的令牌与常允许一起收掉：留着其他用户也用不到，只会把账记糊
  const revokeForSubagent = (id) => {
    grants.revokeFor(id)
    for (const [key, entry] of standing) {
      if (entry.target === id) standing.delete(key)
    }
  }

  /**
   * 一串步骤要动哪些动作。令牌按总线命令名签发，被拒的信封也能照抄给 lead。
   * wait 不碰桌面，不参与授权；exec 留在列表里：它本来就该被拒，不该被令牌放过。
   */
  const needsOf = (steps) => (Array.isArray(steps) ? steps : [])
    .map((step) => ({ action: BUS_COMMAND[step?.action] ?? step?.action, hwnd: step?.hwnd }))
    .filter((item) => typeof item.action === 'string' && item.action !== 'wait')

  /** 被拒时给子代理的原文：它把这段 send_message 给 lead，lead 照着签 */
  const consentOf = (header, request) => {
    const needs = Array.isArray(request.needs) ? request.needs : []
    const hwnd = needs.find((item) => Number.isFinite(item.hwnd))?.hwnd
    // hwnd 可以是 undefined；但 DSH 的 lossless JSON 不接受值为 undefined 的键。
    return {
      target: header?.id,
      desktop: request.desktop ?? 'main',
      actions: [...new Set(needs.map((item) => item.action))],
      ...(hwnd === undefined ? {} : { hwnd }),
    }
  }

  /**
   * 主桌面守卫。子代理要 main 时走两条路：带有效的 grantToken 就放行并预扣次数，
   * 否则回拒稿信封（信封里的 consent 就是它该发给 lead 的那段话）。
   * 主 Agent 自己不受影响：mainDesktopBlocked 只看会话头。
   */
  const guardMain = (request, exec) => {
    const header = sessionHeaderOf(exec)
    const blocked = mainDesktopBlocked(request.desktop, header)
    if (blocked === undefined) return { blocked: undefined, ticket: undefined }
    const needs = Array.isArray(request.needs) ? request.needs : []
    // 令牌不管这两类事：交接要用户看屏幕，会话控制压根不该跑在 main 上
    const hint = '子代理传 allowTakeover、allowForeground、allowElevate 或 lane:"foreground" 都不会授予主桌面权限；请在 desktop:"virtual" 操作，或按 consent 请主对话用 pcwork_grant 签发 grantToken。'
    if (request.grantable === false || needs.length === 0) return { blocked: { ...blocked, hint }, ticket: undefined }
    const verdict = grants.authorize({ token: request.grantToken, header, desktop: request.desktop, needs })
    if (verdict.ok !== true) {
      // 手里压根没有令牌是「还没申请」，与「令牌不对」分开：前者照旧请它去找 lead
      const missing = verdict.code === 'token_rejected'
        && (typeof request.grantToken === 'string' ? request.grantToken : '').length === 0
      return {
        blocked: { ...blocked, reason: missing ? blocked.reason : verdict.code, detail: verdict.detail, hint, consent: consentOf(header, request) },
        ticket: undefined,
      }
    }
    return { blocked: undefined, ticket: verdict.ticket }
  }

  /** 票根收尾：被前置闸门拦下的调用把次数退回去，真跑过的照常算 */
  const settle = (ticket, value) => grants.settle(ticket, value)

  /**
   * 派发前再核对一次许可：等静默期或等用户让出桌面的这段时间里，主 Agent 可能已经把令牌撤了。
   * @returns {(() => object|undefined)|undefined} 主 Agent 自己走主桌面时没有票根，返回 undefined
   */
  const permitOf = (ticket) => {
    if (ticket === undefined) return undefined
    return () => {
      const verdict = grants.recheck(ticket)
      if (verdict.ok === true) return undefined
      return {
        ok: false,
        lane: 'main',
        replaySafe: false,
        degraded: false,
        observation: null,
        reason: verdict.code,
        detail: verdict.detail,
        delivery: 'not_delivered',
        retry: 'safe',
      }
    }
  }

  /**
   * 令牌签给谁：只接受本会话的子孙。核对无法获取会话表就不签：
   * 「大概是我叫起来的那个」不是绑定。
   */
  const resolveTarget = async (subagents, header, exec, raw) => {
    const wanted = typeof raw === 'string' ? raw.trim() : ''
    if (wanted.length === 0) return { ok: false, reason: 'target_required', detail: 'mint 需要 target：子代理回包里的 consent.target' }
    if (typeof subagents?.listDescendants !== 'function') {
      return { ok: false, reason: 'subagents_unavailable', detail: '拿不到子代理列表，核对不了这张令牌该签给谁' }
    }
    const rootId = header?.id ?? exec?.agent?.id
    const rows = await subagents.listDescendants(rootId)
    // 模型获取到的通常是子代理名字；工具描述也允许传名字。id 与 path 一并接受。
    let entry = (Array.isArray(rows) ? rows : []).find((row) => row?.kind === 'child'
      && (row.id === wanted || row.name === wanted || row.path === wanted))
    // 有的会话表只带 id，不带 name；再让 subagents 按名字解析一次。
    if (entry === undefined && typeof subagents?.resolveName === 'function') {
      try {
        const id = await subagents.resolveName(exec?.agent, wanted, exec?.signal)
        entry = (Array.isArray(rows) ? rows : []).find((row) => row?.kind === 'child' && row.id === id)
      } catch {
        // 解析失败按 target_unknown 处理，错误信息统一由下面给出
      }
    }
    if (entry === undefined) {
      return { ok: false, reason: 'target_unknown', detail: `${wanted} 不是本次对话的子代理：令牌只签给子孙` }
    }
    return { ok: true, entry }
  }

  /** 给用户看的那张卡片：一次问清签给谁、动什么、能点几个窗口、用几次、多久失效 */
  const grantCard = ({ label, desktop, actions, hwnd, maxActions, ttlMs, reason }) => ({
    id: 'grant',
    header: '主桌面授权',
    question: `允许子代理 ${label} 使用主桌面吗？`,
    detail: [
      desktop === 'main' ? '桌面：你正在用的这块（main）' : `桌面：${desktop}`,
      `动作：${actions.map((action) => labelOf(action)).join('、')}`,
      hwnd === undefined ? '窗口：不限' : `窗口：${hwnd}`,
      `额度：${maxActions} 次 / ${Math.round(ttlMs / 1000)} 秒`,
      typeof reason === 'string' && reason.length > 0 ? `理由：${reason}` : '',
    ].filter((line) => line.length > 0).join('\n'),
    options: [
      { label: GRANT_ALLOW, description: '次数或时限用完即失效；用户一碰键鼠，桌面仍会交还' },
      { label: GRANT_DENY, description: '子代理收到被拒绝的回包，不会动手' },
      { label: GRANT_ALWAYS, description: '勾「记住」时用：本会话里这个子代理再要同样的范围就不再问；它收工或你撤销令牌时失效' },
      { label: GRANT_DENY_ALWAYS, description: '勾「记住」时用：本会话里同样的范围不再询问，子代理一直拿到被拒绝的回包' },
    ],
    multiSelect: false,
    // 这张卡就是一次授权：DSH 认得这个形状，会把它渲染成批准/拒绝加「记住」，而不是普通选择题
    intent: {
      kind: 'approval',
      approve: GRANT_ALLOW,
      reject: GRANT_DENY,
      remember: { approve: GRANT_ALWAYS, reject: GRANT_DENY_ALWAYS },
    },
  })

  /**
   * 租约里记的操作者名字。同一个宿主里多个会话共用一个 SessionManager，
   * 名字只用于「谁占着桌面」的报错，不参与互斥判断。
   */
  const ownerOf = (exec) => {
    const id = exec?.agent?.id ?? sessionHeaderOf(exec)?.id
    return typeof id === 'string' && id.length > 0 ? id : HOST_OWNER
  }

  /**
   * 画中画只负责显示；名字取子代理服务里的 self 路径（lead、reviewer/checker），
   * 取不到就退回 Agent id。sessionId 是宿主会话 id，不是 Windows 子会话号。
   */
  const agentIdentityOf = (exec) => {
    const owner = ownerOf(exec)
    let ownerName = owner
    let agentKind = 'root'
    try {
      const names = ctx.get('subagents')?.namesOf?.(exec?.agent)
      if (typeof names?.self === 'string' && names.self.length > 0) ownerName = names.self
      if (typeof names?.parent === 'string' && names.parent.length > 0) agentKind = 'subagent'
    } catch { /* 子代理服务不在时只用 id */ }
    return { owner, ownerName, agentKind, sessionId: sessionHeaderOf(exec)?.id ?? owner }
  }

  return {
    grants,
    skillGate,
    standing,
    standingKey,
    standingCovers,
    standingDecision,
    remember,
    revokeForSubagent,
    sessionHeaderOf,
    needsOf,
    consentOf,
    guardMain,
    settle,
    permitOf,
    resolveTarget,
    grantCard,
    ownerOf,
    agentIdentityOf,
  }
}
