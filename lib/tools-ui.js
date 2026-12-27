/**
 * 界面与任务类工具：pcwork_handoff、pcwork_ui、pcwork_ui_steps、pcwork_task。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runSteps, STEP_ACTIONS } from './steps.js'
import { TaskRegistry, TASK_LIMITS, TASK_STATUS } from './task.js'
import { DESKTOP_PARAM, VIRTUAL_DESKTOP_PARAM, OBSERVATION_PARAM, GRANT_TOKEN_PARAM, ACK_RISK_PARAM } from './tool-schemas.js'
import { renderTreeText, TREE_CHARS_MAX } from './ui-tree.js'

/**
 * helper 用 mode 表达语义失败（unresolved、stale_ref、wait_bad_predicate），信封 ok 仍是 true，
 * 因为管道本身没出错。渲染不认 mode 就会按成功字段拼出 enabled=undefined 这种假成功。
 */
function uiFailureLine(action, args, value) {
  const token = value.token ?? args.token ?? ''
  const target = action === 'wait' ? `${token} ${value.predicate ?? args.predicate ?? ''}`.trim() : token
  const detail = value.detail ? ` (${value.detail})` : ''
  const hint = value.hint ? ` -> ${value.hint}` : ''
  return {
    type: 'text',
    text: `pcwork_ui ${action} ${target} ${value.mode ?? 'failed'} ${value.elapsedMs ?? 0}ms${detail}${hint}`.replace(/ {2,}/g, ' '),
  }
}

function renderHandoffLine(action, value) {
  if (value === null || typeof value !== 'object') return `pcwork_handoff ${action}`
  if (value.ok === false) {
    const detail = value.detail ? ` ${value.detail}` : ''
    const state = value.state && value.state !== value.status ? ` state=${value.state}` : ''
    return `pcwork_handoff ${action} 失败：${value.reason ?? value.status ?? 'unknown'}${detail}${state}`
  }
  if (value.assist && typeof value.assist === 'object') {
    const id = value.assist.id ? ` id=${value.assist.id}` : ''
    return `pcwork_handoff ${action}: ${value.assist.state ?? 'pending'}${id}${value.reused === true ? '（复用进行中请求）' : ''}`
  }
  const status = value.status ?? value.state ?? 'ok'
  const reason = typeof value.reason === 'string' && value.reason !== 'ok' && value.reason !== status ? ` (${value.reason})` : ''
  const detail = typeof value.detail === 'string' && value.detail.length > 0 ? ` ${value.detail}` : ''
  const obstacle = value.obstacle ? ` obstacle=${JSON.stringify(value.obstacle).slice(0, 240)}` : ''
  return `pcwork_handoff ${action}: ${status}${reason}${detail}${obstacle}`
}

const UI_ACTION_COMMANDS = {
  probe: 'uiProbe',
  tree: 'uiTree',
  click: 'uiClick',
  dblclick: 'uiClick',
  focus: 'uiClick',
  select: 'uiClick',
  expand: 'uiClick',
  collapse: 'uiClick',
  scrollIntoView: 'uiClick',
  restore: 'uiClick',
  set: 'uiSetValue',
  get: 'uiGet',
  wait: 'uiWait',
}

const GESTURE_UI_ACTIONS = new Set(['dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore'])

export function registerUiTools({ ctx, config, platformSupported, sessions, timed, runtime }) {
  const { agentIdentityOf, ownerOf, guardMain, settle, permitOf, needsOf } = runtime
  // agentIdentityOf 在 pcwork_handoff 里用：请求协助要按对话投递卡片

  if (platformSupported && config.exposeHandoffTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_handoff',
      description: "请求用户协助操作整块独立桌面：给出标题和说明，用户点「操作完成」或「跳过」后返回结果。窗口模式下用户同意后打开接管窗口。",
      parameters: {
        action: { type: 'string', enum: ['handoff', 'cancel'], description: 'handoff 发起请求并等用户完成或跳过；cancel 取消正在进行的请求', required: true },
        desktop: VIRTUAL_DESKTOP_PARAM,
        title: { type: 'string', description: '请求协助的标题，例如「请完成登录」' },
        message: { type: 'string', description: '给用户的说明：需要做什么、做完后点操作完成' },
        timeoutMs: { type: 'number', description: '最多等用户多久（毫秒），默认 300000' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: renderHandoffLine(args.action, value) }],
      },
      async execute(args, exec) {
        // 交出整块桌面等于交出一个登录会话：这条路径不接受令牌，子代理永远走不了主桌面
        const guard = guardMain({ desktop: args.desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        return await timed('pcwork_handoff', args.action, async () => {
          const desktop = args.desktop ?? 'virtual'
          if (args.action === 'cancel') return await sessions.cancelAssist({ desktop, target: 'desktop', sessionId: agentIdentityOf(exec).sessionId })
          return await sessions.handoffDesktop({ desktop, title: args.title, message: args.message, timeoutMs: args.timeoutMs }, agentIdentityOf(exec))
        })
      },
    })))
  }

  if (platformSupported && config.exposeUiTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_ui',
      description: '用 UIA 读写窗口：probe 枚举窗口，tree 读界面树，click/expand/collapse/scrollIntoView/restore 等动作按 token 或 hwnd 操作，get/wait 读单元素与等待状态。',
      parameters: {
        action: { type: 'string', enum: ['probe', 'tree', 'click', 'dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore', 'set', 'get', 'wait'], description: 'probe 枚举窗口并给能力摘要（可按 query/pid 过滤）；tree 读取有界树；click 点击；dblclick 双击；focus 聚焦；select 选中；expand/collapse 用 ExpandCollapsePattern 展开或收起（幂等）；scrollIntoView 用 ScrollItemPattern 把控件滚入可视区；restore 后台恢复最小化窗口不抢前台（只传 hwnd 即可）；set 写入值；get 读取单个元素；wait 等待元素状态', required: true },
        hwnd: { type: 'number', description: '窗口句柄：probe 可省略（省略即枚举全部），tree 必填' },
        pid: { type: 'number', description: 'probe 时只测这个进程的窗口' },
        query: { type: 'string', description: '子串过滤：probe 按标题/类名/hwnd/pid 筛窗口；tree 只回名字/类型/AutomationId 匹配的行，序号保持原值' },
        root: { type: 'string', description: 'tree 从某个节点的 token 往下读，用于对截断处下钻；token 失效时回退整窗并在回包标 degraded' },
        since: { type: 'string', description: 'tree 增量读：latest 或上次返回的 snapshot，只回新增/变化/删除三类行；query/深度/预算变了会退回全量并在 sinceStatus 说明' },
        maxNodes: { type: 'number', description: '节点上限，默认 250、硬顶 5000' },
        depth: { type: 'number', description: '树深上限：probe 默认 10，tree 默认 25' },
        offset: { type: 'number', description: 'tree 从第几个节点开始返回，默认 0；上一页末尾会给下一页的 offset' },
        limit: { type: 'number', description: `tree 每页字符预算，默认与上限 ${TREE_CHARS_MAX}，最小 1000；装不下用 offset、root 或 query 继续` },
        compact: { type: 'boolean', description: 'tree 省略矩形与长名字，默认 true；要像素坐标时传 false' },
        maxWindows: { type: 'number', description: 'probe 枚举的窗口数上限，默认 15' },
        withPatterns: { type: 'boolean', description: '是否读每个元素的可用模式（默认 true，代价是每元素一次调用）' },
        includeOffscreen: { type: 'boolean', description: 'tree 是否包含不可见（offscreen）节点，默认 false 过滤；要检查隐藏控件时传 true' },
        refresh: { type: 'boolean', description: 'probe 跳过结果复用，强制重新枚举（刚改过界面、或要确认窗口没变时用）' },
        desktop: DESKTOP_PARAM,
        observation: OBSERVATION_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        token: { type: 'string', description: 'click/dblclick/focus/select/expand/collapse/scrollIntoView/set/get/wait 的目标元素 token（tree 返回的 sN:i）；restore 窗口级操作可省略 token 只给 hwnd' },
        value: { type: 'string', description: 'set 要写入的文本；wait 的 value 谓词用期望子串' },
        predicate: { type: 'string', enum: ['exists', 'enabled', 'visible', 'offscreen', 'value', 'name'], description: 'wait 的判定条件，默认 exists' },
        timeoutMs: { type: 'number', description: 'wait 等多久，默认 2000，上限 10000' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click 退回像素点击时用的按键，默认 left' },
        pixel: { type: 'boolean', description: 'click 时跳过语义模式，直接在矩形中心真实点击' },
        allowTakeover: { type: 'boolean', description: '用户已同意接管时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: 'UIA 通道：auto 读到 Medium 窗口时自动升到 Medium helper（读打包应用必须）；low/medium 强制' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          // 被拒与失败的 envelope 没有 windows/nodes，不先说原因就只剩「0 个窗口」，
          // 看着像探到了一块空桌面
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_ui ${args.action} 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}`.trim() }]
          }
          if (args.action === 'click' || args.action === 'dblclick' || args.action === 'focus' || args.action === 'select' || args.action === 'set' || GESTURE_UI_ACTIONS.has(args.action)) {
            const state = value.mode ?? 'ok'
            const detail = value.detail ? ` (${value.detail})` : ''
            const extra = value.hint ? ` -> ${value.hint}` : ''
            const surfaces = Array.isArray(value.surfaces) && value.surfaces.length > 0
              ? ` 新界面: ${value.surfaces.map((s) => `${s.hwnd} ${s.class} "${s.title}" (${s.kind})`).join(', ')}`
              : ''
            const effect = value.effect ? ` effect=${value.effect}` : ''
            const next = value.escalation !== undefined && typeof value.escalation.recommended === 'string'
              ? ` 下一步: ${value.escalation.recommended}${typeof value.escalation.reason === 'string' && value.escalation.reason.length > 0 ? `（${value.escalation.reason}）` : ''}`
              : ''
            return [{ type: 'text', text: `pcwork_ui ${args.action} ${value.token ?? ''} ${state} ${value.elapsedMs ?? 0}ms${detail}${extra}${effect}${surfaces}${next}` }]
          }
          if (args.action === 'get') {
            if (value.mode !== undefined && value.mode !== 'get') return [uiFailureLine(args.action, args, value)]
            const rect = Array.isArray(value.rect) ? ` [${value.rect.join(',')}]` : ''
            const states = [
              value.checked === undefined ? '' : ` checked=${value.checked}`,
              value.toggleState === undefined ? '' : ` toggleState=${value.toggleState}`,
              value.selected === undefined ? '' : ` selected=${value.selected}`,
              value.expanded === undefined ? '' : ` expanded=${value.expanded}`,
              value.rangeValue === undefined ? '' : ` rangeValue=${value.rangeValue}`,
            ].join('')
            return [{ type: 'text', text: `pcwork_ui get ${value.token ?? ''} ${value.type ?? ''} ${value.name ?? ''}${value.aid ? ` #${value.aid}` : ''} enabled=${value.enabled} offscreen=${value.offscreen}${rect}${value.value === undefined ? '' : ` value=${JSON.stringify(value.value)}`}${states} ${value.elapsedMs ?? 0}ms` }]
          }
          if (args.action === 'wait') {
            if (value.mode !== undefined && value.mode !== 'wait') return [uiFailureLine(args.action, args, value)]
            return [{ type: 'text', text: `pcwork_ui wait ${value.token ?? ''} ${value.predicate ?? ''} satisfied=${value.satisfied} ${value.elapsedMs ?? 0}ms` }]
          }
          if (args.action === 'tree') {
            return [{ type: 'text', text: renderTreeText(args, value) }]
          }
          const rows = (value.windows ?? []).map((win) => {
            const frame = win.frame ?? win.rect
            const extra = frame === undefined ? '' : ` [${frame.join(',')}]`
            const capped = win.nodes === undefined ? '' : ` nodes=${win.nodes ?? 0} rich=${win.rich}${win.walkMs !== undefined ? ` ${win.walkMs}ms` : ''}`
            const flags = win.foreground === true ? ' foreground' : win.minimized === true ? ' minimized' : ''
            return `${win.hwnd} ${win.class || ''} "${win.title || ''}" pid=${win.pid}${extra}${flags}${capped}`
          })
          const countText = value.totalWindows !== undefined ? `${value.count ?? 0}/${value.totalWindows} 个窗口` : `${value.count ?? 0} 个窗口`
          return [{ type: 'text', text: `pcwork_ui probe: ${countText} ${value.elapsedMs ?? 0}ms\n${rows.join('\n')}` }]
        },
      },
      // 读树与探测只读，可以并发；click/set 会改 UI，必须串行
      isConcurrencySafe: (args) => args.action === 'probe' || args.action === 'tree' || args.action === 'get' || args.action === 'wait',
      async execute(args, exec) {
        const command = UI_ACTION_COMMANDS[args.action] ?? args.action
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: command, hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        // grantToken 只在守卫里消费；token 才是元素 token，照旧传给后端
        const { action, desktop, observation, grantToken, ...rest } = args
        const params = GESTURE_UI_ACTIONS.has(action)
          ? { ...rest, gesture: action }
          : rest
        const value = await timed('pcwork_ui', action, () => sessions.act({
          desktop, observation, command, params, permit: permitOf(guard.ticket),
        }, ownerOf(exec), agentIdentityOf(exec)))
        return settle(guard.ticket, value)
      },
    })))

    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_ui_steps',
      description: "按顺序执行一组桌面或 UI 动作，一次调用完成多步。默认遇错停止；每步可带 expect 断言，读类步骤可在 tryMs 内置为成功。适合线性流程，不处理分支或循环。",
      parameters: {
        steps: {
          type: 'array',
          required: true,
          description: '按顺序执行的步骤；每步一个 action，加上该 action 自己的参数',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
        action: { type: 'string', enum: STEP_ACTIONS, required: true, description: 'probe/tree/click/dblclick/focus/select/expand/collapse/scrollIntoView/restore/set/get 同 pcwork_ui；type/key/move 同 pcwork_input（key 可带 modifiers 发组合键）；exec 同 pcwork_exec；snapshot 同 pcwork_snapshot；wait 只等不碰桌面' },
              label: { type: 'string', description: '这步叫什么，回包里用来指认' },
              expect: {
                type: 'object',
                additionalProperties: false,
                description: '断言：不满足就算这步失败。contains 在回包文本里找子串；field 配 equals/gte/lte/oneOf/notEmpty/empty 按点分路径取字段比对（如 field:"count"、"windows.0.class"）',
                properties: {
                  contains: { type: 'string' },
                  notContains: { type: 'string' },
                  field: { type: 'string' },
                  equals: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }], description: '严格相等的期望值' },
                  gte: { type: 'number' },
                  lte: { type: 'number' },
                  oneOf: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } },
                  notEmpty: { type: 'boolean' },
                  empty: { type: 'boolean' },
                },
              },
              tryMs: { type: 'number', description: '只对 probe/tree/get/exec/snapshot/wait 有效：断言不成立时每 500ms 重跑这一步，到这个时限为止' },
              include: { type: 'string', enum: ['full'], description: '回包里带上这步的完整载荷（默认只给摘要）' },
              hwnd: { type: 'number' },
              pid: { type: 'number' },
              query: { type: 'string' },
              maxNodes: { type: 'number' },
              depth: { type: 'number' },
              root: { type: 'string' },
              since: { type: 'string' },
              maxWindows: { type: 'number' },
              withPatterns: { type: 'boolean' },
              includeOffscreen: { type: 'boolean', description: 'tree：是否包含不可见节点，默认 false 过滤' },
              refresh: { type: 'boolean' },
              via: { type: 'string', enum: ['auto', 'low', 'medium'] },
              token: { type: 'string' },
              value: { type: 'string' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              pixel: { type: 'boolean' },
              x: { type: 'number' },
              y: { type: 'number' },
              relative: { type: 'boolean', description: 'click/dblclick/move 的 x/y 读作 0 到 999 的千分比，参照最近一次截取画面的宽高' },
              text: { type: 'string' },
              vk: { type: 'number' },
              modifiers: { type: 'array', items: { type: 'number' }, description: 'key 步骤的修饰键虚拟键码（Ctrl=17/Shift=16/Alt=18），带上即按组合键执行' },
              command: { type: 'string' },
              shell: { type: 'string', enum: ['cmd', 'pwsh'] },
              timeoutMs: { type: 'number' },
              cwd: { type: 'string' },
              ms: { type: 'number', description: 'wait 的等待毫秒数，默认 500' },
              rect: { type: 'array', items: { type: 'number' }, description: 'snapshot：图内像素矩形 [x, y, 宽, 高]；只截这一块' },
              maxDimension: { type: 'number', description: 'snapshot：返回图长边上限，64 到 4096；按比例缩小' },
            },
          },
        },
        stopOnError: { type: 'boolean', description: '默认 true：某步失败就停，后面的步骤不再执行。设 false 会照发后续步骤' },
        results: { type: 'string', enum: ['summary', 'full', 'none'], description: 'summary 只回每步摘要（默认）；full 附带完整载荷；none 只回整体结论' },
        budgetMs: { type: 'number', description: '整体预算，默认 120000；用完了就停并说明还剩几步' },
        settleMs: { type: 'number', description: '每步成功后额外停顿，默认 0；界面有动画时给 200-500' },
        desktop: DESKTOP_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        allowTakeover: { type: 'boolean', description: '主桌面：已经在对话里得到用户同意才填 true，会带在每步 click/set/type/key 上；同一段连续操作（空闲 60 秒内）不用重复带' },
        allowElevate: { type: 'boolean', description: '主桌面：已经在对话里得到用户同意才填 true，会带在每一步上；目标窗口在更高完整性级别时要拉起提权代理（一次 UAC），没有它就先回 needs_confirmation' },
        ackRisk: ACK_RISK_PARAM,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          const head = value.ok
            ? `pcwork_ui_steps ok: ${value.executed} 步 ${value.ms ?? 0}ms`
            : `pcwork_ui_steps FAILED at #${value.failedIndex ?? '?'}: ${value.error ?? ''}`
          const rows = (value.steps ?? []).map((step) => `${step.ok ? 'ok  ' : 'FAIL'} #${step.i} ${step.action}${step.label ? ` ${step.label}` : ''} ${step.ms}ms ${step.summary}`)
          const payloads = (value.payloads ?? []).map((item) => `#${item.i} ${JSON.stringify(item.reply).slice(0, 2000)}`)
          const tail = value.skipped > 0 ? [`(${value.skipped} 步没有执行)`] : []
          return [{ type: 'text', text: [head, ...rows, ...payloads, ...tail].join('\n') }]
        },
      },
      // 会改桌面状态，按独占执行
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: needsOf(args.steps),
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const value = await timed('pcwork_ui_steps', 'run', () => runSteps(sessions, args, {
          owner: ownerOf(exec), identity: agentIdentityOf(exec), permit: permitOf(guard.ticket),
        }))
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeTaskTool) {
    const tasks = new TaskRegistry()
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_task',
      description: "任务级委托：一条任务包含目标与多轮 steps，管步数预算与精简历史。run 只回本轮新增行，历史回看用 read。",
      parameters: {
        action: { type: 'string', enum: ['create', 'run', 'read', 'finish', 'drop'], required: true, description: '要执行的动作' },
        taskId: { type: 'string', description: 'create 之外都要，取 create 回包的 id' },
        goal: { type: 'string', description: 'create：一句话目标' },
        hwnd: { type: 'number', description: 'create：目标窗口；后续轮次的窗口动作沿用' },
        steps: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'run：同 pcwork_ui_steps 的 steps' },
        hint: { type: 'string', description: 'run：这一轮为什么这么做或卡在哪' },
        limit: { type: 'number', description: `read：回最近几行历史，默认 ${TASK_LIMITS.historyLines}` },
        desktop: DESKTOP_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        allowTakeover: { type: 'boolean', description: '用户已同意接管时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        stopOnError: { type: 'boolean', description: 'run：默认 true，某步失败就停' },
        budgetMs: { type: 'number', description: 'run：这一轮预算（毫秒），默认 120000' },
        settleMs: { type: 'number', description: 'run：每步后的额外停顿（毫秒）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_task ${args.action} FAILED: ${value.detail ?? value.error ?? value.reason ?? ''}\n${(value.history ?? []).join('\n')}` }]
          }
          const budget = `${value.used ?? 0}/${(value.used ?? 0) + (value.remaining ?? 0)} 步`
          const head = `pcwork_task ${args.action}: ${value.taskId ?? ''} ${value.status ?? ''} ${budget} 证据=${value.evidence ?? '-'}`
          return [{ type: 'text', text: [head, ...(value.history ?? [])].join('\n') }]
        },
      },
      isConcurrencySafe: (args) => args.action === 'read',
      async execute(args, exec) {
        // run 会动桌面，桌面归属来自任务本身；其余动作不碰桌面，不判守卫
        const task = args.action === 'create' ? undefined : tasks.require(args.taskId)
        const guard = args.action === 'run'
          ? guardMain({ desktop: args.desktop ?? task.desktop, grantToken: args.grantToken, needs: needsOf(args.steps) }, exec)
          : { blocked: undefined, ticket: undefined }
        if (guard.blocked !== undefined) return guard.blocked
        return await timed('pcwork_task', args.action, async () => {
          if (args.action === 'create') {
            const created = tasks.create({ goal: args.goal, desktop: args.desktop, hwnd: args.hwnd, ackRisk: args.ackRisk })
            // 主桌面不开会话：建任务时不用问名额
            const setup = created.desktop === 'main' ? undefined : await sessions.setup()
            return { ok: true, ...tasks.view(created, { limit: 0 }), ...(setup === undefined ? {} : { setup }) }
          }
          if (args.action === 'read') {
            return { ok: true, ...tasks.view(task, { limit: args.limit ?? TASK_LIMITS.historyLines }) }
          }
          if (args.action === 'drop') {
            tasks.drop(task)
            return { ok: true, taskId: task.id, status: 'dropped', used: task.used, remaining: tasks.remaining(task), evidence: tasks.evidence(task), history: [] }
          }
          if (args.action === 'finish') {
            const outcome = tasks.finish(task)
            if (outcome.ok !== true) {
              return { ok: false, reason: outcome.reason, detail: outcome.detail, ...tasks.view(task) }
            }
            return { ok: true, ...tasks.view(task), summary: `${task.rounds} 轮 ${task.used} 步` }
          }
          if (task.status !== TASK_STATUS.running) {
            return {
              ok: false,
              reason: 'task_not_running',
              detail: task.status === TASK_STATUS.finished ? '这条任务已经收工；再做事就新建一条' : '这条任务的步数用完了；收工或新建一条',
              ...tasks.view(task, { limit: 5 }),
            }
          }
          const steps = Array.isArray(args.steps) ? args.steps : []
          if (steps.length === 0) {
            return { ok: false, reason: 'steps_empty', detail: 'run 需要 steps：一轮一两条到十条', ...tasks.view(task, { limit: 5 }) }
          }
          const remaining = tasks.remaining(task)
          if (steps.length > TASK_LIMITS.perRound || steps.length > remaining) {
            const detail = steps.length > TASK_LIMITS.perRound
              ? `一轮最多 ${TASK_LIMITS.perRound} 步：拆成两轮`
              : `预算只剩 ${remaining} 步，这么多步跑不完`
            tasks.record(task, { hint: args.hint, budgetExceeded: true })
            const lines = (typeof args.hint === 'string' && args.hint.trim().length > 0 ? 1 : 0) + 1
            return { ok: false, reason: 'budget_exceeded', detail, ...tasks.view(task, { limit: lines }) }
          }
          const result = await runSteps(sessions, {
            // 任务上记了目标窗口时，步骤里没写 hwnd 的窗口动作沿用它
            steps: task.hwnd === undefined
              ? steps
              : steps.map((step) => (step !== null && typeof step === 'object' ? { hwnd: task.hwnd, ...step } : step)),
            desktop: args.desktop ?? task.desktop,
            allowTakeover: args.allowTakeover,
            allowElevate: args.allowElevate,
            ackRisk: args.ackRisk ?? task.ackRisk,
            stopOnError: args.stopOnError,
            results: 'summary',
            budgetMs: args.budgetMs,
            settleMs: args.settleMs,
          }, { owner: ownerOf(exec), identity: agentIdentityOf(exec), permit: permitOf(guard.ticket) })
          tasks.record(task, { steps: result.steps ?? [], hint: args.hint })
          const hintLines = typeof args.hint === 'string' && args.hint.trim().length > 0 ? 1 : 0
          const roundLines = (result.steps ?? []).length + hintLines
          const view = tasks.view(task, { limit: roundLines })
          const failure = result.ok === false
            ? { failedIndex: result.failedIndex, error: result.error, skipped: result.skipped }
            : {}
          // 只有先在闸门被拦下的那几种原因才退次数：真跑过一步就算动过桌面
          return settle(guard.ticket, { ok: result.ok !== false, reason: result.reply?.reason, ...view, executed: result.executed, ...failure })
        })
      },
    })))
  }
}
