/**
 * 授权、通道路由与预览工具：pcwork_grant、pcwork_route、pcwork_preview。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { externalOpenUrl } from './external-open.js'
import { GRANT_LABELS, GRANT_LIMITS } from './grants.js'
import { CHANNELS, routeRecord, routeSuggest } from './route.js'
import { GRANT_ALLOW, GRANT_ALWAYS, GRANT_DENY_ALWAYS } from './tool-schemas.js'

export function registerGrantTools({ ctx, config, platformSupported, sessions, timed, runtime, options }) {
  const {
    sessionHeaderOf,
    grants,
    standing,
    standingKey,
    standingDecision,
    remember,
    resolveTarget,
    grantCard,
  } = runtime

  if (platformSupported && config.exposeGrantTool) {
    /** revoke / forget 的 target 与 mint 一样接受名字：按会话表换成 id 再匹配 */
    const targetIdOf = async (header, exec, raw) => {
      const wanted = typeof raw === 'string' ? raw.trim() : ''
      if (wanted.length === 0) return ''
      const subagents = ctx.get('subagents')
      if (typeof subagents?.listDescendants === 'function') {
        try {
          const rows = await subagents.listDescendants(header?.id ?? exec?.agent?.id)
          const hit = (Array.isArray(rows) ? rows : []).find((row) => row?.id === wanted || row?.name === wanted || row?.path === wanted)
          if (typeof hit?.id === 'string' && hit.id.length > 0) return hit.id
        } catch { /* 列表拿不到时按原样匹配 */ }
      }
      return wanted
    }

    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_grant',
      description: "签发主桌面授权令牌：mint 询问用户并签发，list 查看，revoke 撤销，forget 收回「记住」的允许或拒绝。",
      parameters: {
        action: { type: 'string', enum: ['mint', 'list', 'revoke', 'forget'], description: 'mint 签发（会询问用户）/ list 列出当前有效的授权 / revoke 撤销授权（给 token 撤一张，给 target 撤这个子代理名下的全部）/ forget 收回「记住」的允许或拒绝', required: true },
        target: { type: 'string', description: 'mint：子代理名或子会话 id，必须是本次对话的子孙；revoke / forget：子代理名或子会话 id，省略时 forget 收回全部「记住」的表态' },
        actions: {
          type: 'array',
          items: { type: 'string' },
          description: `允许的动作：${Object.keys(GRANT_LABELS).join(' / ')}`,
        },
        hwnd: { type: 'number', description: '只在这块窗口上有效，省略不校验' },
        maxActions: { type: 'number', description: `最多用几次，默认 ${GRANT_LIMITS.maxActions}，上限 ${GRANT_LIMITS.maxActionCap}` },
        ttlMs: { type: 'number', description: `多久后失效（毫秒），默认 ${GRANT_LIMITS.ttlMs}，上限 ${GRANT_LIMITS.maxTtlMs}` },
        reason: { type: 'string', description: '给用户看的一句理由' },
        token: { type: 'string', description: 'revoke 的令牌' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_grant ${args.action}：${value.reason}${value.detail === undefined ? '' : ` — ${value.detail}`}` }]
          }
          if (args.action === 'mint') {
            const grant = value.grant
            const head = `pcwork_grant: 已签发 ${value.token} → ${grant.label}（${grant.actions.join(' / ')}，${grant.maxActions} 次，${Math.round(grant.expiresInMs / 1000)} 秒）`
            const tail = value.remembered === true
              ? `本次会话内这个范围不再询问用户；把这个 token 原样 send_message 给 ${grant.label}`
              : `把这个 token 原样 send_message 给 ${grant.label}`
            return [{ type: 'text', text: `${head}\n${tail}` }]
          }
          if (args.action === 'revoke') {
            if (typeof args.token !== 'string' || args.token.length === 0) {
              return [{ type: 'text', text: `pcwork_grant: 已撤销 ${value.target} 名下的 ${value.removed} 份授权，收回 ${value.forgotten} 条「记住」的表态，手上还剩 ${value.count} 份` }]
            }
            return [{ type: 'text', text: `pcwork_grant: 已撤销 ${args.token}，手上还剩 ${value.count} 份` }]
          }
          if (args.action === 'forget') {
            return [{ type: 'text', text: value.forgotten === 0
              ? 'pcwork_grant: 没有「记住」的表态可以收回'
              : `pcwork_grant: 已收回 ${value.forgotten} 条「记住」的表态` }]
          }
          const lines = (value.grants ?? []).map((grant) => `${grant.id} → ${grant.label} ${grant.actions.join('/')} ${grant.remaining}/${grant.maxActions} 次，${Math.round(grant.expiresInMs / 1000)} 秒后失效`)
          const remembered = (value.remembered ?? []).map((entry) => `${entry.denied === true ? '常拒绝' : '常允许'} → ${entry.target} ${entry.actions.join('/')}`)
          const text = [...lines, ...remembered].join('\n')
          return [{ type: 'text', text: text.length === 0 ? 'pcwork_grant: 手上没有令牌' : `pcwork_grant: ${lines.length} 份\n${text}` }]
        },
      },
      isConcurrencySafe: (args) => args.action === 'list',
      async execute(args, exec) {
        const header = sessionHeaderOf(exec)
        if (header?.origin === 'subagent') {
          return {
            ok: false,
            reason: 'lead_only',
            detail: '令牌只能由主 Agent 签发；子代理要动主桌面，把被拒回包里的 consent 原文 send_message 给主 agent',
          }
        }
        return await timed('pcwork_grant', args.action, async () => {
          if (args.action === 'list') {
            return { ok: true, grants: grants.list(), count: grants.size, remembered: [...standing.values()] }
          }
          if (args.action === 'forget') {
            const target = await targetIdOf(header, exec, args.target)
            let forgotten = 0
            for (const [key, entry] of standing) {
              if (target.length === 0 || entry.target === target) {
                standing.delete(key)
                forgotten += 1
              }
            }
            return { ok: true, forgotten, ...(target.length === 0 ? {} : { target }) }
          }
          if (args.action === 'revoke') {
            const token = args.token ?? ''
            if (token.length === 0) {
              const target = await targetIdOf(header, exec, args.target)
              if (target.length === 0) {
                return { ok: false, reason: 'token_required', detail: 'revoke 需要 token（撤一张令牌）或 target（撤这个子代理名下的全部令牌）' }
              }
              const removed = grants.revokeFor(target)
              let forgotten = 0
              for (const [key, entry] of standing) {
                if (entry.target === target) {
                  standing.delete(key)
                  forgotten += 1
                }
              }
              if (removed === 0 && forgotten === 0) {
                return { ok: false, reason: 'token_not_found', detail: `没有 ${target} 名下的令牌或「记住」的表态` }
              }
              return { ok: true, revoked: true, target, removed, forgotten, count: grants.size }
            }
            const view = grants.list().find((item) => item.id === token)
            if (!grants.revoke(token)) {
              return { ok: false, reason: 'token_not_found', detail: `没有这个令牌：${token === '' ? '(空)' : token}` }
            }
            // 撤令牌时把同一范围的「记住」一起撤掉：否则下一张没有用户确认就签出来了
            if (view !== undefined) standing.delete(standingKey(view.target, view.desktop, view.hwnd, view.actions))
            return { ok: true, revoked: true, count: grants.size }
          }
          const actions = (args.actions ?? []).filter((item) => typeof item === 'string' && item.length > 0)
          if (actions.length === 0) {
            return { ok: false, reason: 'actions_required', detail: `至少给一条动作：${Object.keys(GRANT_LABELS).join(' / ')}` }
          }
          // 签不出来的动作就别签：令牌换不到可用的动作，只会在执行那一步撞硬拒
          const ungrantable = actions.filter((item) => !(item in GRANT_LABELS))
          if (ungrantable.length > 0) {
            return {
              ok: false,
              reason: 'action_not_grantable',
              detail: `这些动作令牌管不到：${ungrantable.join(' / ')}。能签的：${Object.keys(GRANT_LABELS).join(' / ')}`,
            }
          }
          const userQuestions = ctx.get('userQuestions')
          if (typeof userQuestions?.ask !== 'function') {
            return { ok: false, reason: 'consent_unavailable', detail: '这个环境里无法询问用户（userQuestions 不可用）：主 Agent 自己上主桌面' }
          }
          const subagents = ctx.get('subagents')
          const found = typeof subagents?.listDescendants === 'function'
            ? await resolveTarget(subagents, header, exec, args.target)
            : { ok: false, reason: 'subagents_unavailable', detail: '读不到子代理列表：这个环境不支持委派，主 Agent 自己做' }
          if (found.ok !== true) return found
          const label = found.entry.name ?? found.entry.label ?? found.entry.id
          const wantedActions = Number.isFinite(args.maxActions) ? Math.trunc(args.maxActions) : GRANT_LIMITS.maxActions
          const maxActions = Math.min(Math.max(wantedActions, 1), GRANT_LIMITS.maxActionCap)
          const wantedTtl = Number.isFinite(args.ttlMs) ? Math.trunc(args.ttlMs) : GRANT_LIMITS.ttlMs
          const ttlMs = Math.min(Math.max(wantedTtl, 1_000), GRANT_LIMITS.maxTtlMs)
          const scope = { target: found.entry.id, desktop: 'main', hwnd: args.hwnd, actions }
          const decided = standingDecision(scope)
          if (decided?.denied === true) {
            return { ok: false, reason: 'consent_denied', detail: '用户在本会话里拒绝过这个范围：别再问，换主 Agent 自己做，或改成一个更窄的范围' }
          }
          if (decided !== undefined) {
            // 用户说过这个范围可以：额度按当时那张卡封顶，不能借「记住」放大
            const grant = grants.mint({
              target: found.entry.id,
              label,
              actions,
              hwnd: args.hwnd,
              maxActions: Math.min(maxActions, decided.maxActions),
              ttlMs: Math.min(ttlMs, decided.ttlMs),
              reason: args.reason ?? '',
            })
            return { ok: true, token: grant.id, grant: grants.view(grant), remembered: true }
          }
          const card = grantCard({ label, desktop: 'main', actions, hwnd: args.hwnd, maxActions, ttlMs, reason: args.reason ?? '' })
          let answer
          try {
            answer = await userQuestions.ask({ questions: [card], agent: exec.agent, signal: exec.signal })
          } catch (error) {
            return { ok: false, reason: 'consent_unavailable', detail: `询问不到用户：${error?.message ?? String(error)}` }
          }
          const selected = answer?.answers?.find((item) => item.id === 'grant')?.selected ?? []
          const always = selected.includes(GRANT_ALWAYS)
          if (selected.includes(GRANT_DENY_ALWAYS)) {
            // 记住拒绝：同一个范围以后不再打扰用户，直接回拒绝
            remember(scope, { denied: true, maxActions: 0, ttlMs: 0 })
            return { ok: false, reason: 'consent_denied', detail: '用户本会话里都拒绝这个范围：别再问，换主 Agent 自己做' }
          }
          if (!always && !selected.includes(GRANT_ALLOW)) {
            return { ok: false, reason: 'consent_denied', detail: '用户没有允许这次授权：别重试，换主 Agent 自己做，或请用户给一条更窄的授权' }
          }
          const grant = grants.mint({
            target: found.entry.id, label, actions, hwnd: args.hwnd, maxActions, ttlMs, reason: args.reason ?? '',
          })
          if (always) {
            remember(scope, { denied: false, maxActions, ttlMs })
          }
          return { ok: true, token: grant.id, grant: grants.view(grant), remembered: always }
        })
      },
    })))
  }

  if (platformSupported && config.exposeRouteTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_route',
      description: "询问应用该走哪条操作通道，返回建议、首个调用与已知陷阱；record 记下跑通的方案（要带 target 与 channel）。",
      parameters: {
        action: { type: 'string', enum: ['suggest', 'record'], description: '默认 suggest；record 是把刚跑通的配方写进 stateDir/recipes/<app>.json' },
        target: { type: 'string', description: '应用名、exe 名或路径、aumid、URL，或窗口标题/类名片段；record 必填，同时作为配方键' },
        hwnd: { type: 'number', description: '已知窗口句柄，比 target 准' },
        pid: { type: 'number', description: '已知进程号' },
        probe: { type: 'boolean', description: '默认 true：会话开着就顺带读一次窗口能力' },
        refresh: { type: 'boolean', description: 'probe 跳过缓存重新枚举' },
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: 'probe 走哪个 helper，同 pcwork_ui' },
        recipe: { type: 'boolean', description: '默认 true：优先推荐该应用记下的配方' },
        stats: { type: 'boolean', description: '默认 true：读历史成功率' },
        channel: { type: 'string', enum: Object.keys(CHANNELS), description: 'record 必填：这次跑通的通道' },
        how: {
          type: 'object',
          additionalProperties: true,
          description: 'record：跑通的调用形状，下次原样给出',
        },
        traps: {
          type: 'array',
          items: { type: 'string' },
          description: 'record：这次踩过的坑',
        },
        app: { type: 'string', description: 'record：配方里显示的应用名，缺省用 target' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.recorded === true) {
            return [{ type: 'text', text: `pcwork_route 配方已记录：${value.recipe.app} → ${value.recipe.channel}\n${value.file}` }]
          }
          const head = [`pcwork_route: ${value.app ?? '(未知应用)'} → 推荐 ${value.recommended ?? '(无可用通道)'}`, `依据 ${value.evidence?.source}${value.evidence?.cached === true ? '（probe 命中缓存）' : ''}`]
          const rows = (value.channels ?? []).map((item) => `${item.id === value.recommended ? '*' : ' '} ${item.id}(${item.score}) ${item.blocked === undefined ? item.why?.[0] ?? '' : `不可用：${item.blocked}`}`)
          const traps = (value.traps ?? []).map((text) => `陷阱：${text}`)
          const note = value.probeNote === undefined ? [] : [`注：${value.probeNote}`]
          return [{ type: 'text', text: [head.join('\n'), ...rows, ...traps, ...note].join('\n') }]
        },
      },
      // 只读：读 probe 缓存、读配方、读 metrics，不改桌面状态
      isConcurrencySafe: () => true,
      async execute(args) {
        return await timed('pcwork_route', args.action ?? 'suggest', () => (args.action === 'record'
          ? routeRecord(options, args)
          : routeSuggest(options, sessions, args)))
      },
    })))
  }

  if (platformSupported && config.exposePreviewTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_preview',
      description: "返回独立桌面的实时预览地址，用户可在浏览器中旁观 Agent 操作。",
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            open: { type: 'boolean', required: true },
            url: { type: 'string' },
            route: { type: 'string' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => [{ type: 'text', text: value.open ? String(value.url) : '会话未打开' }],
      },
      // 只读：读的是会话状态，不碰桌面
      isConcurrencySafe: () => true,
      async execute() {
        const status = await sessions.status()
        const origin = ctx.get('webServer')?.getOrigin?.() ?? ''
        return { open: status.open, url: externalOpenUrl(ctx, status.previewUrl ?? '', origin), route: options.previewRoute }
      },
    })))
  }
}
