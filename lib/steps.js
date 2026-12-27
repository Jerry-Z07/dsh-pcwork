// 线性步执行器：把一串桌面/UI 动作合成一次工具调用。
//
// 它解决的不是「少打字」。同回合批量发多个工具调用也能少打字，而且不用改代码。
// 单个工具给不了的是下面三件事：
//   1) 首错即停：第一步没成，依赖它的后续步骤就不再照发（批量调用做不到，批次一旦发出就会全跑完）；
//   2) 断言与轮询：每一步可以带 expect，读类步骤还能在超时内反复重试直到断言成立；
//   3) 紧凑回包：N 步只回一条摘要，把完整载荷留给真正需要它的那一步（通常是失败的那一步）。
// 所以它的定位是「带断言和早停的线性步」，不是脚本，也不是 DSL。

import { assessExec, execBlockedPayload } from './exec-guard.js'

/** 支持的步骤动作。wait 不碰桌面，只用于等界面稳定。 */
export const STEP_ACTIONS = ['probe', 'tree', 'click', 'dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore', 'set', 'get', 'type', 'key', 'move', 'exec', 'snapshot', 'wait']

/** 允许重试的动作：只有读操作能安全重跑；click/type/key/set 重跑就是重复点击。 */
const RETRYABLE = new Set(['probe', 'tree', 'get', 'exec', 'snapshot', 'wait'])

/** 每个动作从步骤对象上取哪些字段，其余字段（action/expect/tryMs/label/settleMs）由执行器自己消费。 */
const FIELDS = {
  probe: ['hwnd', 'pid', 'query', 'maxWindows', 'depth', 'withPatterns', 'via', 'refresh'],
  tree: ['hwnd', 'query', 'maxNodes', 'depth', 'root', 'since', 'withPatterns', 'includeOffscreen', 'via'],
  click: ['hwnd', 'token', 'x', 'y', 'relative', 'button', 'pixel', 'via', 'lane', 'allowForeground'],
  dblclick: ['hwnd', 'token', 'x', 'y', 'relative', 'button', 'via', 'lane', 'allowForeground'],
  focus: ['hwnd', 'token', 'via', 'lane', 'allowForeground'],
  select: ['hwnd', 'token', 'via', 'lane', 'allowForeground'],
  expand: ['hwnd', 'token', 'via', 'lane'],
  collapse: ['hwnd', 'token', 'via', 'lane'],
  scrollIntoView: ['hwnd', 'token', 'via', 'lane'],
  restore: ['hwnd', 'token', 'via', 'lane'],
  set: ['hwnd', 'token', 'value', 'via'],
  get: ['hwnd', 'token', 'via'],
  type: ['hwnd', 'text', 'via', 'lane'],
  key: ['hwnd', 'vk', 'modifiers', 'via', 'lane'],
  move: ['x', 'y', 'relative', 'normalized', 'via'],
  exec: ['command', 'shell', 'timeoutMs', 'cwd'],
  snapshot: ['hwnd', 'rect', 'maxDimension'],
  wait: ['ms'],
}

/** 步骤动作对应的动作总线命令名。exec 不在里面：它只在独立桌面执行。 */
/** 步骤动作 → 总线命令名。守卫按总线命令名签发与核对令牌，两张表必须同一个名字。 */
export const BUS_COMMAND = {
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
  type: 'type',
  key: 'key',
  move: 'move',
  snapshot: 'snapshot',
}

/** 会改桌面状态的动作：主桌面上要经 allowTakeover 那道闸门（与 lib/desktop.js 的 MUTATING 对齐）。 */
export const MUTATING = new Set(['click', 'dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore', 'set', 'type', 'key'])

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function body(step, action) {
  const out = {}
  for (const key of FIELDS[action]) {
    if (step[key] !== undefined) out[key] = step[key]
  }
  if (action === 'dblclick' || action === 'focus' || action === 'select'
    || action === 'expand' || action === 'collapse' || action === 'scrollIntoView' || action === 'restore') out.gesture = action
  return out
}

/** 点分路径读取，支持数组下标：'windows.0.class'、'desktop.width'。 */
export function pick(value, path) {
  let current = value
  for (const part of String(path).split('.')) {
    if (current === null || current === undefined) return undefined
    current = current[part]
  }
  return current
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把回包压成可读文本，用于 contains 断言的后备比较。 */
function haystack(reply) {
  if (reply === null || reply === undefined) return ''
  if (typeof reply === 'string') return reply
  if (typeof reply.text === 'string') return `${reply.text}\n${JSON.stringify(reply)}`
  try {
    return JSON.stringify(reply)
  } catch {
    return String(reply)
  }
}

/**
 * 检查一步的回包是否满足断言。
 * 全部满足回 null，否则回一句可读文本说明哪条没满足。
 */
export function checkExpect(expect, reply) {
  if (!expect || Object.keys(expect).length === 0) return null
  const text = haystack(reply)
  if (expect.contains !== undefined && !text.includes(String(expect.contains))) {
    return `回包里没有 "${expect.contains}"`
  }
  if (expect.notContains !== undefined && text.includes(String(expect.notContains))) {
    return `回包里不该出现 "${expect.notContains}"`
  }
  if (expect.field !== undefined) {
    const actual = pick(reply, expect.field)
    if (expect.equals !== undefined && actual !== expect.equals) {
      return `${expect.field} 是 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expect.equals)}`
    }
    if (expect.gte !== undefined && !(Number(actual) >= Number(expect.gte))) {
      return `${expect.field} 是 ${JSON.stringify(actual)}，期望 >= ${expect.gte}`
    }
    if (expect.lte !== undefined && !(Number(actual) <= Number(expect.lte))) {
      return `${expect.field} 是 ${JSON.stringify(actual)}，期望 <= ${expect.lte}`
    }
    if (expect.oneOf !== undefined && !expect.oneOf.map(String).includes(String(actual))) {
      return `${expect.field} 是 ${JSON.stringify(actual)}，期望其中之一 ${JSON.stringify(expect.oneOf)}`
    }
    if (expect.notEmpty === true && !(actual !== undefined && actual !== null && actual !== '' && actual.length !== 0)) {
      return `${expect.field} 是空的`
    }
    if (expect.empty === true && actual !== undefined && actual !== null && actual !== '' && actual.length !== 0) {
      return `${expect.field} 不是空的`
    }
  } else if (expect.equals !== undefined || expect.gte !== undefined || expect.oneOf !== undefined) {
    return 'expect 的 equals/gte/lte/oneOf/notEmpty/empty 必须配 field 才有效'
  }
  return null
}

/** 每步回一条摘要，而不是整份回包。 */
export function summarize(action, reply) {
  if (action === 'wait') return `等 ${reply.ms ?? 0}ms`
  if (action === 'probe') {
    const windows = reply.windows ?? []
    const names = windows.slice(0, 3).map((win) => win.class || win.title || `hwnd=${win.hwnd}`)
    const more = windows.length > names.length ? ` 等 ${windows.length} 个` : ''
    return `${reply.count ?? windows.length} 个窗口${reply.cached ? '（复用）' : ''}${names.length > 0 ? `: ${names.join(', ')}${more}` : ''}`
  }
  if (action === 'tree') {
    return `${reply.app || reply.class || ''} ${reply.emitted ?? reply.count ?? 0} 行${reply.truncated ? ' truncated' : ''} ${reply.via ?? ''}`.trim()
  }
  if (action === 'snapshot') {
    const bytes = reply.bytes ?? (reply.path ? undefined : undefined)
    return `截取画面 ${bytes ? `${bytes} 字节 ` : ''}${reply.path ?? ''}`.trim()
  }
  if (action === 'exec') {
    const head = String(reply.stdout ?? '').trim().split('\n').slice(0, 2).join(' / ')
    return `exit=${reply.exitCode ?? 0}${head ? ` ${head.slice(0, 120)}` : ''}`
  }
  const mode = reply.mode ?? reply.channel ?? reply.via ?? 'ok'
  const next = typeof reply?.escalation?.recommended === 'string' ? ` -> ${reply.escalation.recommended}` : ''
  return `${String(mode)}${next}`
}

/** 失败时把回包裁剪到可读大小，避免把整棵树写入错误信息。 */
function trim(reply) {
  if (reply === null || reply === undefined) return reply
  if (typeof reply.text === 'string' && reply.text.length > 2000) {
    return { ...reply, text: `${reply.text.slice(0, 2000)}…` }
  }
  const json = haystack(reply)
  if (json.length > 2000) return { excerpt: `${json.slice(0, 2000)}…` }
  return reply
}

async function runAction(sessions, step, action, deadline, options) {
  if (action === 'wait') {
    const ms = Math.max(0, Math.min(Number(step.ms ?? 500), Math.max(0, deadline - Date.now())))
    await sleep(ms)
    return { ms }
  }
  if (action === 'exec') {
    if (options.desktop !== 'virtual') {
      throw fail('desktop_unsupported', 'exec 只在独立桌面执行：主桌面不开放命令行，改用 snapshot / ui / input')
    }
    const assessment = assessExec(step.command)
    if (assessment.blocked) {
      const error = fail('exec_blocked', assessment.detail)
      error.reply = execBlockedPayload(step.command, assessment)
      throw error
    }
    return await sessions.exec(body(step, 'exec'), options.owner, options.identity)
  }
  const params = body(step, action)
  if (options.allowTakeover === true && MUTATING.has(action)) params.allowTakeover = true
  // 提权是一次 UAC，不分读动作还是写动作：每一步都得带上这个用户同意过的标记。
  if (options.allowElevate === true) params.allowElevate = true
  // 单实例程序的确认是整条流程级的：问过一次，这一串步骤都算确认过
  if (options.ackRisk !== undefined) params.ackRisk = options.ackRisk
  const reply = await sessions.act({
    desktop: options.desktop,
    command: BUS_COMMAND[action],
    params,
    deadlineMs: Math.max(5000, deadline - Date.now()),
    permit: options.permit,
  }, options.owner, options.identity)
  // 总线把失败折成原因信封，不抛异常；这里恢复「一步失败就停」的语义。
  if (reply !== null && reply !== undefined && reply.ok === false) {
    const error = fail(reply.reason ?? 'blocked', reply.detail ?? `${action} 没有成功`)
    error.reply = reply
    throw error
  }
  return reply
}

/**
 * 顺序执行 steps。
 * @param sessions SessionManager
 * @param params { steps, desktop?, allowTakeover?, allowElevate?, stopOnError?, results?, budgetMs?, settleMs? }
 */
export async function runSteps(sessions, params = {}, context = {}) {
  const steps = Array.isArray(params.steps) ? params.steps : []
  if (steps.length === 0) throw fail('steps_empty', 'steps 不能为空')
  const desktop = params.desktop === 'main' ? 'main' : 'virtual'
  const options = {
    desktop,
    allowTakeover: params.allowTakeover === true,
    allowElevate: params.allowElevate === true,
    ackRisk: params.ackRisk,
    owner: context.owner,
    identity: context.identity,
    permit: context.permit,
  }
  const stopOnError = params.stopOnError !== false
  const results = params.results ?? 'summary'
  const budgetMs = Math.max(1000, Number(params.budgetMs ?? 120000))
  const deadline = Date.now() + budgetMs
  const settleMs = Math.max(0, Number(params.settleMs ?? 0))

  const done = []
  const payloads = []
  let failed = null

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] ?? {}
    const action = step.action
    const label = step.label ? ` ${step.label}` : ''
    if (!STEP_ACTIONS.includes(action)) {
      failed = { index, action: String(action), error: `不认识的 action，可用的是 ${STEP_ACTIONS.join('/')}` }
      break
    }
    if (Date.now() >= deadline) {
      failed = { index, action, error: `整体预算 ${budgetMs}ms 用完了，剩下 ${steps.length - index} 步没有执行` }
      break
    }
    const tryMs = Math.max(0, Number(step.tryMs ?? 0))
    if (tryMs > 0 && !RETRYABLE.has(action)) {
      failed = { index, action, error: `${action} 不能重试（会重复操作），去掉 tryMs` }
      break
    }
    const stepDeadline = tryMs > 0 ? Math.min(deadline, Date.now() + tryMs) : deadline
    const started = Date.now()
    let reply
    let problem = null
    let attempts = 0

    for (;;) {
      attempts += 1
      try {
        reply = await runAction(sessions, step, action, deadline, options)
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error)
        if (error !== null && typeof error === 'object' && error.reply !== undefined) reply = error.reply
        break
      }
      problem = checkExpect(step.expect, reply)
      if (problem === null) break
      if (tryMs === 0 || Date.now() + 500 > stepDeadline) break
      await sleep(500)
    }

    const entry = {
      i: index,
      action,
      label: step.label ?? '',
      ok: problem === null,
      ms: Date.now() - started,
      attempts,
      summary: problem === null ? summarize(action, reply ?? {}) : '',
    }
    done.push(entry)
    if (results === 'full' || step.include === 'full') payloads.push({ i: index, reply })

    if (problem !== null) {
      failed = { index, action, error: problem, reason: reply?.reason, reply: trim(reply) }
      if (action === 'wait') failed.error = problem
      if (stopOnError) break
    }
    if (settleMs > 0 && problem === null) await sleep(settleMs)
  }

  const skipped = steps.length - done.length
  const output = {
    ok: failed === null,
    executed: done.length,
    skipped: Math.max(0, skipped),
    stopped: failed !== null && stopOnError,
    steps: done,
    ms: budgetMs - Math.max(0, deadline - Date.now()),
  }
  if (failed !== null) {
    output.failedIndex = failed.index
    output.label = failed.index < steps.length ? (steps[failed.index]?.label ?? '') : ''
    output.error = `${failed.action} 第 ${failed.index} 步失败：${failed.error}`
    if (failed.reply !== undefined) output.reply = failed.reply
  }
  if (results === 'none') output.steps = []
  if (results === 'full') output.payloads = payloads
  return output
}
