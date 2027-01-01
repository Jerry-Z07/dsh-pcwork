/**
 * UI 动作与步骤参数的单一契约：pcwork_ui / pcwork_ui_steps 的扁平参数表、steps.js 的取值白名单与按 action 预检共用这里。
 * 不用 oneOf 判别联合：DSH 不支持根 oneOf，嵌套 oneOf 会重复公共字段并让校验错误退化为 matched 0。
 */
import { TREE_CHARS_MAX } from './ui-tree.js'

export const UI_ACTIONS = ['probe', 'tree', 'click', 'dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore', 'set', 'get', 'wait']

/** 只读 UIA 动作：uiToolMode=readonly 时 pcwork_ui 只暴露这四个动作。 */
export const READONLY_UI_ACTIONS = ['probe', 'tree', 'get', 'wait']

/** uiToolMode=readonly 时步骤允许的动作：不含 exec 与改桌面状态的动作。 */
export const READONLY_STEP_ACTIONS = ['probe', 'tree', 'get', 'snapshot', 'wait']

export const STEP_ACTIONS = ['probe', 'tree', 'click', 'dblclick', 'focus', 'select', 'expand', 'collapse', 'scrollIntoView', 'restore', 'set', 'get', 'type', 'key', 'move', 'exec', 'snapshot', 'wait']

/** pcwork_ui 动作到总线命令名的映射；pcwork_ui 的 wait 是 uiWait。 */
export const UI_COMMAND = {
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

/** 步骤到总线命令名的映射；步骤的 wait 只本地等待，exec 只走 sessions.exec。 */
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

const PARAM_DEFS = {
  hwnd: { schema: { type: 'number' }, uiDesc: '窗口句柄：probe 可省略（省略即枚举全部），tree 必填' },
  pid: { schema: { type: 'number' }, uiDesc: 'probe 时只测这个进程的窗口' },
  query: { schema: { type: 'string' }, uiDesc: '子串过滤：probe 按标题/类名/hwnd/pid 筛窗口；tree 只回名字/类型/AutomationId 匹配的行，序号保持原值' },
  root: { schema: { type: 'string' }, uiDesc: 'tree 从某个节点的 token 往下读，用于对截断处下钻；token 失效时回退整窗并在回包标 degraded' },
  since: { schema: { type: 'string' }, uiDesc: 'tree 增量读：latest 或上次返回的 snapshot，只回新增/变化/删除三类行；query/深度/预算变了会退回全量并在 sinceStatus 说明' },
  maxNodes: { schema: { type: 'number' }, uiDesc: '节点上限，tree 默认 250、硬顶 5000' },
  depth: { schema: { type: 'number' }, uiDesc: '树深上限：probe 默认 10，tree 默认 25' },
  offset: { schema: { type: 'number' }, uiDesc: 'tree 从第几个节点开始返回，默认 0；上一页末尾会给下一页的 offset' },
  limit: { schema: { type: 'number' }, uiDesc: `tree 每页字符预算，默认与上限 ${TREE_CHARS_MAX}，最小 1000；装不下用 offset、root 或 query 继续` },
  compact: { schema: { type: 'boolean' }, uiDesc: 'tree 省略矩形与长名字，默认 true；要像素坐标时传 false' },
  maxWindows: { schema: { type: 'number' }, uiDesc: 'probe 枚举的窗口数上限，默认 15' },
  withPatterns: { schema: { type: 'boolean' }, uiDesc: '是否读每个元素的可用模式（默认 true，代价是每元素一次调用）' },
  includeOffscreen: { schema: { type: 'boolean' }, uiDesc: 'tree 是否包含不可见（offscreen）节点，默认 false 过滤；要检查隐藏控件时传 true' },
  refresh: { schema: { type: 'boolean' }, uiDesc: 'probe 跳过结果复用，强制重新枚举（刚改过界面、或要确认窗口没变时用）' },
  token: { schema: { type: 'string' }, uiDesc: '目标元素 token（tree 返回的 sN:i）；restore 窗口级操作可省略 token 只给 hwnd' },
  value: { schema: { type: 'string' }, uiDesc: 'set 要写入的文本；wait 的 value 谓词用期望子串', stepDesc: 'set 写入的文本' },
  predicate: { schema: { type: 'string', enum: ['exists', 'enabled', 'visible', 'offscreen', 'value', 'name'] }, uiDesc: 'wait 的判定条件，默认 exists' },
  timeoutMs: { schema: { type: 'number' }, uiDesc: 'wait 等多久，默认 2000，上限 10000', stepDesc: 'exec 超时毫秒' },
  button: { schema: { type: 'string', enum: ['left', 'right', 'middle'] }, uiDesc: 'click 退回像素点击时用的按键，默认 left' },
  pixel: { schema: { type: 'boolean' }, uiDesc: 'click 时跳过语义模式，直接在矩形中心真实点击' },
  via: { schema: { type: 'string', enum: ['auto', 'low', 'medium'] }, uiDesc: 'UIA 通道：auto 读到 Medium 窗口时自动升到 Medium helper（读打包应用必须）；low/medium 强制' },
  x: { schema: { type: 'number' }, stepDesc: '横坐标' },
  y: { schema: { type: 'number' }, stepDesc: '纵坐标' },
  relative: { schema: { type: 'boolean' }, stepDesc: 'x/y 按 0 到 999 千分比，参照最近一次画面' },
  normalized: { schema: { type: 'boolean' }, stepDesc: '同 relative: true' },
  observation: { schema: { type: 'string' }, stepDesc: '观测号（snapshot 返回的 observation），批量通常省略' },
  text: { schema: { type: 'string' }, stepDesc: 'type 输入的文本' },
  vk: { schema: { type: 'number' }, stepDesc: 'key 虚拟键码' },
  modifiers: { schema: { type: 'array', items: { type: 'number' } }, stepDesc: '修饰键虚拟键码（Ctrl=17/Shift=16/Alt=18）' },
  lane: { schema: { type: 'string', enum: ['auto', 'automation', 'pen', 'message', 'foreground'] }, stepDesc: '主桌面 type/key 投递通道' },
  command: { schema: { type: 'string' }, stepDesc: 'exec 命令行' },
  shell: { schema: { type: 'string', enum: ['cmd', 'pwsh'] }, stepDesc: 'exec 的 shell，默认 cmd' },
  cwd: { schema: { type: 'string' }, stepDesc: 'exec 工作目录（须已存在）' },
  ms: { schema: { type: 'number' }, stepDesc: 'wait 毫秒数，默认 500' },
  rect: { schema: { type: 'array', items: { type: 'number' } }, stepDesc: 'snapshot 裁剪 [x, y, 宽, 高]' },
  maxDimension: { schema: { type: 'number' }, stepDesc: 'snapshot 长边上限 64 到 4096' },
}

/** pcwork_ui 每个动作接受并实际使用的参数（含 tree 文本渲染消费的 offset/limit/compact）。 */
export const UI_ACTION_FIELDS = {
  probe: ['hwnd', 'pid', 'query', 'maxWindows', 'maxNodes', 'depth', 'withPatterns', 'refresh', 'via'],
  tree: ['hwnd', 'query', 'maxNodes', 'depth', 'root', 'since', 'withPatterns', 'includeOffscreen', 'via', 'offset', 'limit', 'compact'],
  click: ['hwnd', 'token', 'button', 'pixel', 'via'],
  dblclick: ['hwnd', 'token', 'button', 'via'],
  focus: ['hwnd', 'token', 'via'],
  select: ['hwnd', 'token', 'via'],
  expand: ['hwnd', 'token', 'via'],
  collapse: ['hwnd', 'token', 'via'],
  scrollIntoView: ['hwnd', 'token', 'via'],
  restore: ['hwnd', 'token', 'via'],
  set: ['hwnd', 'token', 'value', 'via'],
  get: ['hwnd', 'token', 'via'],
  wait: ['hwnd', 'token', 'predicate', 'value', 'timeoutMs', 'via'],
}

export const PCWORK_UI_COMMON_FIELDS = ['action', 'desktop', 'observation', 'grantToken', 'allowTakeover', 'allowElevate', 'ackRisk']
export const STEP_CONTROL_FIELDS = ['action', 'label', 'expect', 'tryMs', 'include']

const STEP_BODY_FIELDS = {
  probe: ['hwnd', 'pid', 'query', 'maxWindows', 'maxNodes', 'depth', 'withPatterns', 'via', 'refresh'],
  tree: ['hwnd', 'query', 'maxNodes', 'depth', 'root', 'since', 'withPatterns', 'includeOffscreen', 'via'],
  click: ['hwnd', 'token', 'x', 'y', 'relative', 'normalized', 'button', 'pixel', 'via'],
  dblclick: ['hwnd', 'token', 'x', 'y', 'relative', 'normalized', 'button', 'via'],
  focus: ['hwnd', 'token', 'via'],
  select: ['hwnd', 'token', 'via'],
  expand: ['hwnd', 'token', 'via'],
  collapse: ['hwnd', 'token', 'via'],
  scrollIntoView: ['hwnd', 'token', 'via'],
  restore: ['hwnd', 'token', 'via'],
  set: ['hwnd', 'token', 'value', 'via'],
  get: ['hwnd', 'token', 'via'],
  type: ['hwnd', 'text', 'via', 'lane'],
  key: ['hwnd', 'vk', 'modifiers', 'via', 'lane'],
  move: ['x', 'y', 'relative', 'normalized', 'via'],
  exec: ['command', 'shell', 'timeoutMs', 'cwd'],
  snapshot: ['hwnd', 'rect', 'maxDimension'],
  wait: ['ms'],
}

/** 步骤业务字段白名单：observation 走 sessions.act 信封顶层，其余字段进 params。 */
export const STEP_ACTION_FIELDS = Object.fromEntries(
  Object.entries(STEP_BODY_FIELDS).map(([action, fields]) => [
    action,
    BUS_COMMAND[action] !== undefined ? [...fields, 'observation'] : [...fields],
  ]),
)

function makeParamSchema(name, description) {
  const def = PARAM_DEFS[name]
  const schema = { type: def.schema.type }
  if (def.schema.enum !== undefined) schema.enum = [...def.schema.enum]
  if (def.schema.items !== undefined) schema.items = { ...def.schema.items }
  if (description !== undefined) schema.description = description
  return schema
}

/** pcwork_ui 的参数 schema：带动作参数说明。 */
export function uiParamSchema(name) {
  return makeParamSchema(name, PARAM_DEFS[name].uiDesc)
}

/** steps.items 的参数 schema：UIA 同名字段含义指向 pcwork_ui，只挂步骤特有参数的短说明。 */
export function stepParamSchema(name) {
  return makeParamSchema(name, PARAM_DEFS[name].stepDesc)
}

/** 给定动作集合，按 PARAM_DEFS 声明顺序生成 pcwork_ui 参数 property map。 */
export function uiParamProperties(actions, { includeRenderFields = true } = {}) {
  const names = new Set()
  for (const action of actions) {
    for (const field of UI_ACTION_FIELDS[action] ?? []) {
      if (!includeRenderFields && (field === 'offset' || field === 'limit' || field === 'compact')) continue
      names.add(field)
    }
  }
  const properties = {}
  for (const name of Object.keys(PARAM_DEFS)) {
    if (names.has(name)) properties[name] = uiParamSchema(name)
  }
  return properties
}

/** 给定步骤动作集合，按 PARAM_DEFS 声明顺序生成 steps.items 业务参数 property map。 */
export function stepParamProperties(actions = STEP_ACTIONS) {
  const names = new Set()
  for (const action of actions) {
    for (const field of STEP_ACTION_FIELDS[action] ?? []) names.add(field)
  }
  const properties = {}
  for (const name of Object.keys(PARAM_DEFS)) {
    if (names.has(name)) properties[name] = stepParamSchema(name)
  }
  return properties
}

export const STEP_RETRYABLE_ACTIONS = Object.freeze(['probe', 'tree', 'get', 'exec', 'snapshot', 'wait'])
const RETRYABLE_STEP_SET = new Set(STEP_RETRYABLE_ACTIONS)

export const STEP_EXPECT_FIELDS = Object.freeze(['contains', 'notContains', 'field', 'equals', 'gte', 'lte', 'oneOf', 'notEmpty', 'empty'])
const EXPECT_COMPARISON_FIELDS = ['equals', 'gte', 'lte', 'oneOf', 'notEmpty', 'empty']

/** 步骤业务字段（去掉 observation 后）传给 sessions.act / sessions.exec 的 params。 */
export function stepBodyFields(action) {
  return (STEP_ACTION_FIELDS[action] ?? []).filter((field) => field !== 'observation')
}

/** expect 形状预检：比较条件缺 field 或带未知键都属于参数错，不能先执行动作再发现。 */
export function checkExpectShape(expect) {
  if (expect === undefined) return null
  if (expect === null || typeof expect !== 'object' || Array.isArray(expect)) return 'expect 必须是对象'
  const extra = Object.keys(expect).filter((key) => !STEP_EXPECT_FIELDS.includes(key))
  if (extra.length > 0) return `expect 不接受字段 ${extra.join('、')}`
  if (expect.field === undefined && EXPECT_COMPARISON_FIELDS.some((key) => expect[key] !== undefined)) {
    return 'expect 的 equals/gte/lte/oneOf/notEmpty/empty 必须配 field 才有效'
  }
  return null
}

const COMMON_KEY_VK = { Enter: 13, Escape: 27, Esc: 27, Tab: 9, Space: 32, Backspace: 8, Delete: 46, Ctrl: 17, Control: 17, Alt: 18, Shift: 16 }

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const top = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = top
    }
  }
  return prev[b.length]
}

/** 单个误填字段的针对性改法；只写有把握指向正确参数的规则，无把握的交给后面的可用参数列表。 */
function fieldFixHint(field, value, action, allowed, isStep, present) {
  const compactField = field.replace(/[_\-\s]/g, '').toLowerCase()
  const sameSpelling = allowed.find((name) => name.replace(/[_\-\s]/g, '').toLowerCase() === compactField)
  if (sameSpelling !== undefined) return `参数名应为 ${sameSpelling}，把 ${field} 改为 ${sameSpelling}`
  if (isStep && field === 'desktop') return '桌面选择在顶层参数 desktop 设置一次即可，步骤内不接受 desktop'
  if (action === 'type' && field === 'value' && !present.has('text')) return 'type 输入文本的参数名是 text（value 是 set/wait 的参数），把 value 改为 text'
  if (action === 'set' && field === 'text' && !present.has('value')) return 'set 写入值的参数名是 value（text 是 type 的参数），把 text 改为 value'
  if (action === 'key' && field === 'text' && !present.has('vk')) {
    if (typeof value === 'string' && value.length === 1) return `key 按虚拟键码 vk 按键；输入单个字符请改用 action="type" 并写 text: ${JSON.stringify(value)}`
    return 'key 按虚拟键码 vk 按键；输入一段文字请改用 action="type" 并传 text'
  }
  if (action === 'key' && field === 'key' && !present.has('vk')) {
    const vk = typeof value === 'string' ? COMMON_KEY_VK[value] : undefined
    if (vk !== undefined) return `key 的按键参数名是 vk，填数字虚拟键码（${value} 对应 vk: ${vk}）`
    return 'key 的按键参数名是 vk，填数字虚拟键码（Enter=13、Esc=27、Tab=9、Backspace=8、空格=32）'
  }
  if (isStep && action === 'type' && field === 'clear') return 'type 不支持 clear 参数；替换已有文本请先加一步 key（vk: 65, modifiers: [17] 全选），再执行 type'
  if (action === 'tree' && (field === 'offset' || field === 'limit' || field === 'compact')) {
    return `${field} 只用于 pcwork_ui 的文本渲染分页；步骤 tree 返回结构化结果，用 root、query、maxNodes 收窄`
  }
  if (!isStep && (field === 'x' || field === 'y') && (action === 'click' || action === 'dblclick')) {
    return `pcwork_ui ${action} 按元素 token 点击，不接收 x/y 坐标；按屏幕像素点击用 pcwork_input，或在 pcwork_ui_steps 里用支持 x/y 的 click`
  }
  if (allowed.includes('token') && !present.has('token') && (field === 'ref' || field === 'elementToken' || (field === 'id' && typeof value === 'string'))) {
    return `元素定位参数名是 token（tree 返回的 sN:i），把 ${field} 改为 token`
  }
  if (field.length >= 3) {
    const lowerField = field.toLowerCase()
    let best = null
    let bestDistance = 3
    let tied = false
    for (const name of allowed) {
      const distance = editDistance(lowerField, name.toLowerCase())
      const threshold = Math.max(name.length, lowerField.length) >= 5 ? 2 : 1
      if (distance > threshold) continue
      if (distance < bestDistance) {
        best = name
        bestDistance = distance
        tied = false
      } else if (distance === bestDistance) {
        tied = true
      }
    }
    if (!tied && best !== null) return `参数名疑似笔误，把 ${field} 改为 ${best}`
  }
  return null
}

function unexpectedFieldsError(args, allowed, commonFields, scopeLabel, isStep) {
  const unexpected = Object.keys(args).filter((key) => !allowed.includes(key) && !commonFields.includes(key))
  if (unexpected.length === 0) return null
  const present = new Set(Object.keys(args))
  const hints = [...new Set(unexpected
    .map((key) => fieldFixHint(key, args[key], args.action, allowed, isStep, present))
    .filter((hint) => hint !== null))]
  const hintText = hints.length > 0 ? `（${hints.join('；')}）` : ''
  return `不接受字段 ${unexpected.join('、')}${hintText}；${scopeLabel} 可用参数：${allowed.join('、')}（公共字段：${commonFields.join('、')}）`
}

/** pcwork_ui 参数预检：拒绝串动作字段，阻止未声明字段经 ...rest 漏进后端 params。 */
export function checkUiActionArgs(args) {
  const allowed = UI_ACTION_FIELDS[args.action]
  if (allowed === undefined) return null
  return unexpectedFieldsError(args, allowed, PCWORK_UI_COMMON_FIELDS, `action="${args.action}"`, false)
}

/** 单个步骤的字段与 action 预检：在任何桌面动作发出之前调用，避免执行一半才发现后面步骤填错。 */
export function checkStepItem(step, allowedActions = STEP_ACTIONS) {
  if (step === null || typeof step !== 'object' || Array.isArray(step)) return '步骤必须是对象'
  if (!allowedActions.includes(step.action)) {
    if (STEP_ACTIONS.includes(step.action)) return `当前 uiToolMode 不允许 action="${step.action}"，可用的是 ${allowedActions.join('/')}`
    return `不认识的 action，可用的是 ${allowedActions.join('/')}`
  }
  const tryMs = Math.max(0, Number(step.tryMs ?? 0))
  if (tryMs > 0 && !RETRYABLE_STEP_SET.has(step.action)) return `${step.action} 不能重试（会重复操作），去掉 tryMs`
  const expectProblem = checkExpectShape(step.expect)
  if (expectProblem !== null) return expectProblem
  return unexpectedFieldsError(step, STEP_ACTION_FIELDS[step.action], STEP_CONTROL_FIELDS, `action="${step.action}"`, true)
}
