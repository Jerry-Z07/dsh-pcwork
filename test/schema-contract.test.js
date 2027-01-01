// 工具契约与配置边界：apply() 注册出来的每个工具，其 output.schema 必须能接受真实形状的返回值；
// serviceDelivery 只能取 auto/launch。这里不启动子会话，真实数据由 live-session 测试覆盖。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { defineTool, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { Config, uiToolSpec } from '../lib/index.js'
import { INPUT_ACTIONS } from '../lib/api.js'
import { driverFields } from '../lib/browser.js'
import { browserToolSpec } from '../lib/tools-exec.js'
import { resolveOptions } from '../lib/options.js'
import { STEP_ACTIONS, STEP_ACTION_FIELDS, UI_ACTION_FIELDS } from '../lib/ui-actions.js'
import { attachSnapshotImage } from '../lib/tools-session.js'
import { collectTools, makeConfig, packageRoot } from '../test-support/harness.js'
import { makeTempDir } from '../test-support/temp-dir.js'

process.env.PCWORK_NO_STAGE = '1'

let dispose
const stateDir = await makeTempDir({ after }, 'pcwork-schema-', {
  beforeCleanup: async () => { await dispose?.() },
})
const collected = collectTools(makeConfig({
  nativeDir: join(packageRoot, 'native', 'out'),
  stateDir,
  passwordBlobPath: join(stateDir, 'credential.dpapi'),
  userName: 'schema-test',
  browserMode: 'cdp',
}))
dispose = collected.dispose
const { tools } = collected

const samples = {
  pcwork_session: {
    open: false,
    previewRoute: '/pcwork/preview',
    desktop: { width: 1280, height: 800 },
    slot: { owner: 'host', token: 'ab12', sessionId: 3, waiting: 0, waitingFor: [] },
    ms: 1,
  },
  pcwork_snapshot: { path: 'C:\\tmp\\shot.png', width: 1280, height: 800, sessionId: 1, channel: 'sidecar', ms: 1 },
  pcwork_input: { ok: true, x: 100, y: 200, channel: 'low' },
  pcwork_viewer: { ok: true, open: true, pid: 100, rawPort: 17800, bridge: { connected: true, rejected: 0, port: 50000 } },
  pcwork_wait: {
    ok: true, lane: 'main', replaySafe: false, degraded: false, observation: 'main-1-1-0',
    state: 'resumed', hwnd: 1, path: 'C:\\tmp\\shot.png', width: 800, height: 600,
  },
  pcwork_apps: {
    ok: true,
    count: 1,
    total: 1,
    apps: [{ name: '记事本', appId: 'C:\\Windows\\notepad.exe', kind: 'exe' }],
    truncated: false,
    ms: 1,
  },
  pcwork_exec: {
    exitCode: 0,
    timedOut: false,
    truncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 12,
    stdout: 'ok\n',
    stderr: '',
    stdoutBytes: 3,
    stderrBytes: 0,
    channel: 'cmd',
    kind: 'terminal',
    ms: 12,
  },
  pcwork_browser: {
    pid: 1234,
    port: 9333,
    browser: 'Chrome/141.0',
    exe: 'C:\\Chrome\\chrome.exe',
    userDataDir: 'C:\\tmp\\profile',
    channel: 'cdp',
    cdpUrl: 'http://127.0.0.1:9333',
    driver: 'playwright-cli',
    attachCommand: 'playwright-cli attach --cdp=http://127.0.0.1:9333',
    ms: 10,
  },
  pcwork_ui: { count: 0, windows: [], elapsedMs: 5, via: 'low', ms: 5 },
  pcwork_ui_steps: {
    ok: true,
    executed: 1,
    failedIndex: 0,
    error: '',
    skipped: 0,
    ms: 10,
    steps: [{ i: 0, action: 'exec', ok: true, ms: 5, summary: 'ok' }],
  },
  pcwork_route: {
    app: 'notepad.exe',
    recommended: 'exec',
    evidence: { source: 'static' },
    channels: [{ id: 'exec', score: 90, why: ['自然支持命令行'] }],
    traps: [],
    ms: 1,
  },
  pcwork_task: {
    ok: true,
    taskId: 'task-1',
    goal: '把这份报告另存为 PDF',
    desktop: 'virtual',
    status: 'running',
    used: 2,
    remaining: 198,
    rounds: 1,
    evidence: 'stale',
    history: ['1 轮 · click 完成', '  snapshot 成功 → C:\\tmp\\shot.png'],
    setup: { state: 'ready', available: true, actionable: false, next: [] },
    executed: 1,
    ms: 2,
  },
  pcwork_grant: {
    ok: true,
    token: 'pwg_7Zr2qK',
    grant: {
      id: 'pwg_7Zr2qK',
      target: 's-1',
      label: 'channel-probe',
      desktop: 'main',
      actions: ['snapshot'],
      hwnd: null,
      maxActions: 20,
      used: 0,
      remaining: 20,
      expiresInMs: 180000,
      reason: '',
      ledger: [],
    },
  },
  pcwork_preview: { open: false, url: '', route: '/pcwork/preview', ms: 1 },
  pcwork_handoff: {
    ok: true,
    desktop: 'virtual',
    state: 'awaiting_user',
    reason: 'ok',
    detail: '桌面已经交给用户：把链接发给用户，等用户点完成后调用 resume',
    viewer: {
      url: 'http://127.0.0.1:1145/pcwork/preview/viewer/?ticket=abc123',
      desktop: 'virtual',
      headless: false,
      expiresAt: 1764000000000,
      recommendedTimeoutMs: 300000,
    },
    ms: 4,
  },
}

test('插件注册的工具集合完整', () => {
  assert.deepEqual([...tools.keys()].sort(), Object.keys(samples).sort())
})

test('pcwork_input 的 action 枚举与 /input 白名单一致', () => {
  const tool = tools.get('pcwork_input')
  assert.deepEqual([...tool.parameters.properties.action.enum].sort(), [...INPUT_ACTIONS].sort())
})

test('接桌面的工具都声明 desktop，能发动作的还声明 observation', () => {
  for (const name of ['pcwork_exec', 'pcwork_session', 'pcwork_handoff']) {
    const tool = tools.get(name)
    assert.ok(tool, `缺少工具 ${name}`)
    assert.deepEqual([...tool.parameters.properties.desktop.enum].sort(), ['virtual'], name)
  }
  for (const name of ['pcwork_snapshot', 'pcwork_input', 'pcwork_ui', 'pcwork_wait', 'pcwork_task']) {
    assert.deepEqual([...tools.get(name).parameters.properties.desktop.enum].sort(), ['main', 'virtual'], name)
  }
  for (const name of ['pcwork_input', 'pcwork_ui']) {
    assert.equal(tools.get(name).parameters.properties.observation.type, 'string', name)
  }
})

test('pcwork_ui 的 UIA 动作与分页参数齐全', () => {
  const tool = tools.get('pcwork_ui')
  assert.deepEqual(
    [...tool.parameters.properties.action.enum].sort(),
    ['click', 'collapse', 'dblclick', 'expand', 'focus', 'get', 'probe', 'restore', 'scrollIntoView', 'select', 'set', 'tree', 'wait'],
  )
  for (const name of ['root', 'since', 'predicate', 'timeoutMs', 'offset', 'limit', 'compact']) {
    assert.ok(tool.parameters.properties[name], `pcwork_ui 缺少参数 ${name}`)
  }
  const steps = tools.get('pcwork_ui_steps')
  const treeStep = steps.parameters.properties.steps.items.properties
  for (const name of ['root', 'since']) assert.ok(treeStep[name], `pcwork_ui_steps 的步骤缺少参数 ${name}`)
})

test('pcwork_snapshot 支持图内裁剪与长边上限，pcwork_input 支持粘贴', () => {
  const snapshot = tools.get('pcwork_snapshot')
  assert.equal(snapshot.parameters.properties.rect.type, 'array')
  assert.equal(snapshot.parameters.properties.maxDimension.type, 'number')
  assert.ok(snapshot.output.schema.properties.imageScale)
  const input = tools.get('pcwork_input')
  assert.ok(input.parameters.properties.action.enum.includes('paste'))
  assert.equal(input.parameters.properties.restore.type, 'boolean')
  assert.equal(input.parameters.properties.normalized.type, 'boolean')
})

test('pcwork_ui 新增的 expand/collapse/scrollIntoView/restore 渲染正常且失败走失败文案', () => {
  const tool = tools.get('pcwork_ui')
  for (const action of ['expand', 'collapse', 'scrollIntoView', 'restore']) {
    const okText = tool.output.render({ action }, { ok: true, mode: action, token: 's1:1', gesture: action, effect: 'changed', elapsedMs: 5 })
    assert.match(okText[0].text, new RegExp(`pcwork_ui ${action}`))
    assert.match(okText[0].text, /effect=changed/)
    const failText = tool.output.render({ action }, { ok: false, reason: 'user_active', detail: '用户仍在输入' })
    assert.match(failText[0].text, /失败：user_active/)
  }
})

test('pcwork_snapshot render 带出 observation 与 imageScale，有 image 时直返图片块，不拼 undefined', () => {
  const snapshot = tools.get('pcwork_snapshot')
  const value = {
    ok: true,
    path: 'C:\\tmp\\shot.png',
    width: 1400,
    height: 788,
    imageScale: 0.729,
    observationId: '8-3-abc',
  }
  const [line] = snapshot.output.render({}, value)
  assert.match(line.text, /shot\.png \(1400×788\) imageScale=0\.729 observation=8-3-abc$/)
  assert.doesNotMatch(line.text, /observationId=/)
  assert.doesNotMatch(line.text, /undefined/)
  const image = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 120, width: 1400, height: 788 }
  const blocks = snapshot.output.render({}, { ...value, image })
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[1], { type: 'image', attachment: image })
  assert.deepEqual(validateJsonSchemaValue(snapshot.output.schema, { ...value, image }), [])
  const [plain] = snapshot.output.render({}, { ok: true, path: 'plain.png', width: 800, height: 600 })
  assert.equal(plain.text, 'plain.png (800×600)')
  const [failed] = snapshot.output.render({}, { ok: false, reason: 'blocked', detail: '没有拿到帧' })
  assert.equal(failed.text, 'pcwork_snapshot 失败：blocked 没有拿到帧')
})

test('pcwork_ui_steps 的 snapshot 步骤声明裁剪与长边上限', () => {
  const step = tools.get('pcwork_ui_steps').parameters.properties.steps.items.properties
  assert.equal(step.rect.type, 'array')
  assert.equal(step.maxDimension.type, 'number')
})

test('pcwork_ui / pcwork_ui_steps 扁平 schema 字段集合与预检白名单保持一致', () => {
  const uiProps = tools.get('pcwork_ui').parameters.properties
  for (const [action, fields] of Object.entries(UI_ACTION_FIELDS)) {
    for (const field of fields) assert.ok(field in uiProps, `pcwork_ui 缺少 ${action} 的参数 ${field}`)
  }
  const stepProps = tools.get('pcwork_ui_steps').parameters.properties.steps.items.properties
  for (const action of STEP_ACTIONS) {
    for (const field of STEP_ACTION_FIELDS[action]) {
      assert.ok(field in stepProps, `pcwork_ui_steps schema 漏了预检允许的 ${action}.${field}`)
    }
  }
  assert.equal(stepProps.normalized.type, 'boolean')
  assert.equal(stepProps.observation.type, 'string')
})

test('扁平 schema 放行并集内字段时，pcwork_ui 与 pcwork_ui_steps 执行器给出具体字段错误', async () => {
  const ui = tools.get('pcwork_ui')
  const misplaced = { action: 'probe', value: 'abc' }
  assert.deepEqual(validateJsonSchemaValue(ui.parameters, misplaced), [], '扁平 schema 本身不拒绝并集字段，正是预检要补的边界')
  const uiResult = await ui.execute(misplaced, undefined)
  assert.equal(uiResult.ok, false)
  assert.equal(uiResult.reason, 'invalid_args')
  assert.match(uiResult.detail, /value/)
  assert.deepEqual(validateJsonSchemaValue(ui.output.schema, uiResult), [])
  assert.match(ui.output.render(misplaced, uiResult)[0].text, /invalid_args/)

  const steps = tools.get('pcwork_ui_steps')
  const badSteps = { steps: [{ action: 'click', token: 's1:1', value: 'abc' }] }
  assert.deepEqual(validateJsonSchemaValue(steps.parameters, badSteps), [])
  const stepsResult = await steps.execute(badSteps, undefined)
  assert.equal(stepsResult.ok, false)
  assert.equal(stepsResult.reason, 'invalid_args')
  assert.match(stepsResult.error, /value/)
  assert.equal(stepsResult.executed, 0)
  assert.deepEqual(validateJsonSchemaValue(steps.output.schema, stepsResult), [])
})

test('pcwork_ui 预检给出针对性改法，坐标与键值误填提示对应替代工具且去重', async () => {
  const ui = tools.get('pcwork_ui')
  const wrongValue = await ui.execute({ action: 'set', token: 's1:1', text: 'abc' }, undefined)
  assert.equal(wrongValue.reason, 'invalid_args')
  assert.match(wrongValue.detail, /把 text 改为 value/)

  const wrongCoord = await ui.execute({ action: 'click', x: 10, y: 20 }, undefined)
  assert.equal(wrongCoord.reason, 'invalid_args')
  assert.match(wrongCoord.detail, /pcwork_input/)
  assert.equal((wrongCoord.detail.match(/pcwork_input/g) ?? []).length, 1, 'x 与 y 触发的同一条提示只写一次')
  assert.deepEqual(validateJsonSchemaValue(ui.output.schema, wrongCoord), [])

  const task = tools.get('pcwork_task')
  const created = await task.execute({ action: 'create', goal: '校验宽松 schema 步骤预检' }, undefined)
  const run = await task.execute({
    action: 'run',
    taskId: created.taskId,
    steps: [{ action: 'type', value: 'x' }, { action: 'click', desktop: 'main' }],
  }, undefined)
  assert.equal(run.used, 0)
  assert.equal(run.executed, 0)
  assert.match(run.error, /共 2 个步骤参数有误/)
  assert.match(run.error, /把 value 改为 text/)
  assert.match(run.error, /顶层参数 desktop/)
  await task.execute({ action: 'drop', taskId: created.taskId }, undefined)
})

test('pcwork_ui 合法动作不把分发键 action 判成多余字段', async () => {
  const ui = tools.get('pcwork_ui')
  const result = await ui.execute({ action: 'probe', desktop: 'virtual' }, undefined)
  assert.notEqual(result.reason, 'invalid_args')
  assert.doesNotMatch(String(result.detail ?? ''), /不接受字段 action/)
})

test('pcwork_task run 命中步骤预检时返回具体字段错误且不扣步数预算', async () => {
  const tool = tools.get('pcwork_task')
  const created = await tool.execute({ action: 'create', goal: '校验预检' }, undefined)
  const result = await tool.execute({
    action: 'run',
    taskId: created.taskId,
    steps: [{ action: 'wait', ms: 1 }, { action: 'click', token: 't', value: '错参' }],
  }, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.used, 0)
  assert.equal(result.executed, 0)
  assert.deepEqual(result.history, [])
  assert.match(result.error, /value/)
  await tool.execute({ action: 'drop', taskId: created.taskId }, undefined)
})

test('uiToolSpec full 与注册结果一致，readonly 静态收窄动作、参数并集与运行时白名单', async (t) => {
  const full = uiToolSpec('full')
  const compile = (name, spec) => defineTool({ name, description: spec.description, parameters: spec.parameters, output: { schema: { type: 'object', additionalProperties: true } }, execute: async () => ({}) })
  const compiledUi = compile('pcwork_ui', full.ui)
  const compiledSteps = compile('pcwork_ui_steps', full.steps)
  assert.equal(compiledUi.description, tools.get('pcwork_ui').description)
  assert.deepEqual(compiledUi.parameters, tools.get('pcwork_ui').parameters)
  assert.equal(compiledSteps.description, tools.get('pcwork_ui_steps').description)
  assert.deepEqual(compiledSteps.parameters, tools.get('pcwork_ui_steps').parameters)
  assert.equal(new Config({}).uiToolMode, 'full')
  assert.equal(new Config({ uiToolMode: 'readonly' }).uiToolMode, 'readonly')

  const readonly = uiToolSpec('readonly')
  assert.deepEqual(readonly.ui.parameters.action.enum, ['probe', 'tree', 'get', 'wait'])
  assert.equal('button' in readonly.ui.parameters, false)
  assert.equal('pixel' in readonly.ui.parameters, false)
  for (const keep of ['token', 'predicate', 'value', 'timeoutMs', 'offset', 'limit', 'root', 'since']) {
    assert.ok(keep in readonly.ui.parameters, `readonly pcwork_ui 仍需要 ${keep}`)
  }
  assert.deepEqual(readonly.steps.parameters.steps.items.properties.action.enum, ['probe', 'tree', 'get', 'snapshot', 'wait'])
  for (const dropped of ['value', 'command', 'text', 'x', 'relative']) {
    assert.equal(dropped in readonly.steps.parameters.steps.items.properties, false, `readonly steps 不该暴露 ${dropped}`)
  }
  assert.equal('allowTakeover' in readonly.steps.parameters, false)
  assert.equal('allowTakeover' in full.steps.parameters, true)
  assert.equal(readonly.ui.description.includes('uiToolMode'), false)
  assert.equal(full.steps.parameters.steps.items.properties.timeoutMs.description.includes('wait'), false)

  // 步骤特有的参数有说明，UIA 同名字段由 steps.action 指向 pcwork_ui，不重复长说明
  const stepProps = full.steps.parameters.steps.items.properties
  for (const key of ['text', 'vk', 'modifiers', 'lane', 'command', 'shell', 'timeoutMs', 'cwd', 'ms', 'rect', 'maxDimension', 'relative', 'normalized', 'observation', 'x', 'y']) {
    assert.equal(typeof stepProps[key].description, 'string', `步骤特有参数 ${key} 要有说明`)
  }
  assert.match(stepProps.action.description, /pcwork_ui/)
  assert.match(stepProps.expect.description, /field/)

  let dispose
  const dir = await makeTempDir(t, 'pcwork-readonly-ui-', {
    beforeCleanup: async () => { await dispose?.() },
  })
  const collected = collectTools(makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir: dir,
    passwordBlobPath: join(dir, 'credential.dpapi'),
    userName: 'readonly-test',
    uiToolMode: 'readonly',
  }))
  dispose = collected.dispose
  try {
    const ui = collected.tools.get('pcwork_ui')
    assert.deepEqual(ui.parameters.properties.action.enum, ['probe', 'tree', 'get', 'wait'])
    await assert.rejects(ui.execute({ action: 'click', token: 't' }, undefined), (error) => error.code === 'INVALID_ARGS')

    const steps = collected.tools.get('pcwork_ui_steps')
    assert.equal('allowTakeover' in steps.parameters.properties, false)
    await assert.rejects(steps.execute({ steps: [{ action: 'click', token: 't' }] }, undefined), (error) => error.code === 'INVALID_ARGS')
    assert.equal((await steps.execute({ steps: [{ action: 'wait', ms: 1 }] }, undefined)).ok, true)

    const task = collected.tools.get('pcwork_task')
    const created = await task.execute({ action: 'create', goal: 'readonly 任务' }, undefined)
    const taskDenied = await task.execute({ action: 'run', taskId: created.taskId, steps: [{ action: 'set', token: 't', value: 'x' }] }, undefined)
    assert.equal(taskDenied.ok, false)
    assert.match(taskDenied.error, /uiToolMode/)
    assert.equal(taskDenied.used, 0)
    await task.execute({ action: 'drop', taskId: created.taskId }, undefined)
  } finally {
    await dispose()
    dispose = undefined
  }
})

test('pcwork_input 写清 key 可配 modifiers，键盘不用传 observation', () => {
  const input = tools.get('pcwork_input')
  const props = input.parameters.properties
  assert.match(props.action.description, /组合键用 key\+modifiers 或 chord/)
  assert.match(props.modifiers.description, /key 带上它也自动按组合键执行/)
  assert.match(props.vk.description, /组合键配 modifiers 传/)
  assert.match(props.observation.description, /键盘输入不用传/)
})

test('pcwork_apps 能列应用与按名称启动，只接独立桌面', () => {
  const tool = tools.get('pcwork_apps')
  assert.deepEqual([...tool.parameters.properties.action.enum].sort(), ['launch', 'list'])
  for (const name of ['query', 'limit', 'refresh', 'app', 'desktop', 'ackRisk']) {
    assert.ok(tool.parameters.properties[name], `pcwork_apps 缺少参数 ${name}`)
  }
  assert.deepEqual([...tool.parameters.properties.desktop.enum].sort(), ['virtual'])
})

test('pcwork_browser 的 CDP 模式只暴露 4 个有效动作，扩展与 none 模式各自静态裁剪', async () => {
  const tool = tools.get('pcwork_browser')
  assert.deepEqual(tool.parameters.properties.action.enum, ['open', 'close', 'status', 'handoff'])
  assert.deepEqual([...tool.parameters.properties.desktop.enum].sort(), ['main', 'virtual'])
  for (const name of ['visible', 'proxy', 'downloadDir', 'windowSize', 'urlContains', 'timeoutMs', 'title', 'message']) {
    assert.ok(tool.parameters.properties[name], `pcwork_browser 缺少参数 ${name}`)
  }
  assert.deepEqual(tool.parameters.properties.windowSize.items, { type: 'number' })
  for (const dead of ['tabId', 'ref', 'text', 'key', 'direction', 'amount', 'selector', 'reason']) {
    assert.equal(dead in tool.parameters.properties, false, `CDP 模式不该挂死参数 ${dead}`)
  }

  // browserToolSpec 直接产出 defineTool 的 description/parameters，纯函数校验无需多起 SessionManager 实例
  const extSpec = browserToolSpec('extension')
  assert.equal(extSpec.parameters.action.enum.length, 13)
  assert.ok(extSpec.parameters.tabId)
  assert.equal('windowSize' in extSpec.parameters, false)
  assert.equal('proxy' in extSpec.parameters, false)
  assert.equal('reason' in extSpec.parameters, false)

  const noneSpec = browserToolSpec('none')
  assert.deepEqual(noneSpec.parameters.action.enum, ['status'])
  assert.match(noneSpec.description, /browserMode=none/)
})

test('未配置 browserMode 时默认使用浏览器插件模式', () => {
  const config = new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
  })
  assert.equal(config.browserMode, 'extension')
  assert.equal(config.browserExtension, 'auto')
  assert.equal(resolveOptions(config).browserMode, 'extension')
})

test('驱动字段带 attachNote，说明连接之后怎么继续', async () => {
  const fields = await driverFields(9333, 'auto', async (exe) => exe === 'playwright-cli')
  assert.equal(fields.driver, 'playwright-cli')
  assert.equal(fields.attachCommand, 'playwright-cli attach --cdp=http://127.0.0.1:9333')
  assert.equal(typeof fields.attachNote, 'string')
  assert.match(fields.attachNote, /-s=<session>/)
  assert.match(fields.attachNote, /detach/)
  assert.match(fields.attachNote, /pcwork_snapshot/)
  assert.match(fields.attachNote, /pcwork_input/)
  assert.match(fields.attachNote, /不需要 attachCommand/)
  const noDriver = await driverFields(9333, 'auto', async () => false)
  assert.equal('attachNote' in noDriver, false)
  assert.match(noDriver.driverHint, /playwright-cli 或 agent-browser/)
})

test('pcwork_handoff 的动作齐全，且只接虚拟桌面', async () => {
  const tool = tools.get('pcwork_handoff')
  assert.deepEqual([...tool.parameters.properties.action.enum].sort(), ["cancel", "handoff"])
  assert.deepEqual([...tool.parameters.properties.desktop.enum].sort(), ['virtual'])
  for (const name of ['title', 'message', 'timeoutMs']) {
    assert.ok(tool.parameters.properties[name], `pcwork_handoff 缺少参数 ${name}`)
  }
  await assert.rejects(
    tool.execute({ action: 'handoff', desktop: 'main' }, undefined),
    (error) => error.code === 'INVALID_ARGS',
  )
})

test('pcwork_session 能指定排队时长，回包里带桌面归属与排队名单', () => {
  const tool = tools.get('pcwork_session')
  assert.equal(tool.parameters.properties.waitMs.type, 'number')
  assert.ok(tool.parameters.properties.action.enum.includes('renew'))
  assert.equal(tool.parameters.properties.seconds.type, 'number')
  const lost = {
    open: true,
    sessionId: 3,
    helperId: 'f702cc',
    desktop: { width: 1280, height: 800 },
    slot: {
      owner: 'host',
      ownerName: 'host',
      hostId: 'this-host:17080:1',
      hostSessionId: 'session-7328e8d1-efe8-443e-9b61-a106080ef8b3',
      hostSessionTitle: '修登录',
      state: 'open',
      sessionId: 3,
      ageMs: 120000,
      alive: true,
      mine: true,
      token: 'ab12',
      waiting: 2,
      waitingFor: ['agent-a', 'session-7328e8d1-efe8-443e-9b61-a106080ef8b3'],
    },
    // 租约掉了之后还有一次「归属已丢」的回包：这类状态不能让 schema 拒掉
    slotLost: { code: 'desktop_lost', message: '租约已经不属于本进程', details: { generation: 7 } },
  }
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, lost, 'value'), [])

  // 别的对话占着：状态是「没打开」，但 slot 里带着占用方，且不给令牌
  const occupied = {
    open: false,
    previewRoute: '/pcwork/preview',
    desktop: { width: 1280, height: 800 },
    stream: { alive: false, settings: {} },
    slot: {
      owner: 'reviewer',
      ownerName: 'reviewer/checker',
      hostId: 'another-host:4242:1',
      hostSessionId: 'session-0d1f',
      state: 'open',
      sessionId: 7,
      ageMs: 3000,
      mine: false,
      waiting: 0,
      waitingFor: [],
    },
  }
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, occupied, 'value'), [])

  // renew 的回包在状态上多一层 renewal：生效与没生效（idleCloseSeconds=0）都要过 schema
  const renewed = {
    open: true,
    sessionId: 3,
    idleSeconds: 12,
    autoCloseInMs: 1788000,
    desktop: { width: 1280, height: 800 },
    slot: { state: 'open', sessionId: 3, mine: true, waiting: 0, waitingFor: [] },
    renewal: { renewed: true, seconds: 1800, autoCloseInMs: 1788000 },
  }
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, renewed, 'value'), [])
  const notRenewed = { ...renewed, renewal: { renewed: false, seconds: 0, autoCloseInMs: 0, reason: 'idle_close_disabled' } }
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, notRenewed, 'value'), [])
})

test('pcwork_session render 输出紧凑摘要并保留失败原因', () => {
  const tool = tools.get('pcwork_session')
  const bigSetup = {
    state: 'ready',
    available: true,
    actionable: false,
    requiresReboot: false,
    childSessionId: 0,
    next: ['open'],
    message: '可以开',
    checks: {
      binaries: { ok: true, missing: [], expected: Array.from({ length: 30 }, (_, i) => `pcwork-${i}.exe`), nativeDir: 'C:/long/native/out' },
      credential: { ok: true, mode: 'dpapi', path: 'C:/secret/credential.dpapi', message: '凭据文件已就绪' },
      launcher: { ok: true, installed: true, usable: true, outdated: false, sourcePath: 'C:/long/launcher.exe' },
      childSession: { state: 'ready', available: true, actionable: false, requiresReboot: false, childSessionId: 0, next: ['open'], message: '可以开' },
      frameRate: { present: true, intervalMs: 16 },
    },
  }
  const slot = {
    owner: 'host',
    ownerName: 'host',
    hostId: 'this-host:1145:1',
    state: 'open',
    sessionId: 3,
    ageMs: 120000,
    mine: true,
    ownedByMe: true,
    token: 'ab12',
    waiting: 2,
    waitingFor: ['agent-a', 'session-0d1f'],
    lastClose: { owner: 'host', hostId: 'this-host:1145:1', sessionId: 2, by: 'agent', at: '2026-12-15T00:00:00.000Z' },
  }
  const status = {
    open: true,
    sessionId: 3,
    helperId: 'f702cc',
    previewUrl: 'http://127.0.0.1:1145/pcwork/preview/?k=abc',
    previewAspect: 'auto',
    streamTransport: 'auto',
    desktop: { width: 1280, height: 800 },
    stream: { alive: true, fps: 30, frames: 900, bitrate: 123456, settings: { streamCodec: 'h264', streamFps: 30, streamWidth: 1280, streamHeight: 800 } },
    idleSeconds: 12,
    autoCloseInMs: 1788000,
    closing: true,
    slot,
    hud: { running: true, fails: 0 },
    helper: { version: '1.2.3', pid: 5555, detail: '冗长内容' },
    helperError: '桌面服务还没连上',
    sidecar: { session: 3, pid: 99, width: 1280, height: 800, frames: 900, port: 19000, capture: 'dxgi', desktopWidth: 1280, desktopHeight: 800, captureMs: 3.2, encodeMs: 4.5, il: 'Medium' },
    setup: bigSetup,
  }
  const [line] = tool.output.render({ action: 'status' }, status)
  assert.match(line.text, /^pcwork_session status: /)
  const summary = JSON.parse(line.text.slice('pcwork_session status: '.length))
  assert.equal(summary.open, true)
  assert.equal(summary.sessionId, 3)
  assert.equal(summary.helperId, 'f702cc')
  assert.equal(summary.previewUrl, status.previewUrl)
  assert.deepEqual(summary.desktop, { width: 1280, height: 800 })
  assert.equal(summary.idleSeconds, 12)
  assert.equal(summary.autoCloseInMs, 1788000)
  assert.equal(summary.closing, true)
  assert.deepEqual(summary.slot, slot)
  assert.equal(summary.slot.ownedByMe, true)
  assert.deepEqual(summary.hud, { running: true, fails: 0 })
  assert.equal(summary.helperError, '桌面服务还没连上')
  assert.deepEqual(summary.stream, { alive: true })
  assert.deepEqual(summary.sidecar, { session: 3, pid: 99, width: 1280, height: 800, il: 'Medium' })
  assert.equal('setup' in summary, false)
  assert.equal('helper' in summary, false)
  assert.equal('previewAspect' in summary, false)
  assert.doesNotMatch(line.text, /pcwork-29\.exe|credential\.dpapi|冗长内容|streamCodec/)

  const [streamLine] = tool.output.render({ action: 'status' }, {
    open: true,
    stream: { alive: false, error: '编码器不可用', settings: { streamFps: 30 } },
    slot: { mine: true, ownedByMe: true, waiting: 0, waitingFor: [] },
  })
  const streamSummary = JSON.parse(streamLine.text.slice('pcwork_session status: '.length))
  assert.deepEqual(streamSummary.stream, { alive: false, error: '编码器不可用' })

  const [closedLine] = tool.output.render({ action: 'status' }, {
    open: false,
    slot: { mine: false, waiting: 0, waitingFor: [] },
    setup: {
      state: 'credential_missing',
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId: 0,
      next: ['credential'],
      message: '凭据缺失：在 PCWork 面板点「设置登录密码」生成',
      checks: {
        binaries: { ok: true, missing: [] },
        credential: { ok: false, mode: 'dpapi', message: '找不到凭据文件' },
        launcher: { ok: true, installed: true, usable: true, outdated: false },
        childSession: { state: 'ready', available: true },
      },
    },
  })
  const closedSummary = JSON.parse(closedLine.text.slice('pcwork_session status: '.length))
  assert.equal(closedSummary.open, false)
  assert.equal(closedSummary.setup.state, 'credential_missing')
  assert.deepEqual(closedSummary.setup.next, ['credential'])
  assert.deepEqual(closedSummary.setup.failedChecks, ['credential'])
  assert.doesNotMatch(closedLine.text, /"checks"|binaries/)

  const [degradedLine] = tool.output.render({ action: 'status' }, {
    open: true,
    setup: {
      state: 'launcher_missing',
      available: false,
      next: ['install'],
      message: '启动器服务不可用',
      checks: { launcher: { ok: false, usable: false, installed: false } },
    },
  })
  const degradedSummary = JSON.parse(degradedLine.text.slice('pcwork_session status: '.length))
  assert.deepEqual(degradedSummary.setup.failedChecks, ['launcher'])

  for (const action of ['close', 'renew', 'resize']) {
    const [rendered] = tool.output.render({ action }, { ...status, renewal: { renewed: true, seconds: 60, autoCloseInMs: 60000 } })
    assert.match(rendered.text, new RegExp(`^pcwork_session ${action}: `))
    const parsed = JSON.parse(rendered.text.slice(`pcwork_session ${action}: `.length))
    assert.equal(parsed.open, true)
    assert.equal(parsed.slot.ownedByMe, true)
    assert.equal('setup' in parsed, false)
    assert.doesNotMatch(rendered.text, /undefined/)
  }

  const [failedLine] = tool.output.render({ action: 'open' }, { ok: false, reason: 'session_unavailable', detail: '桌面服务启动超时' })
  assert.equal(failedLine.text, 'pcwork_session open 失败：session_unavailable 桌面服务启动超时')
  const [bareFailed] = tool.output.render({ action: 'close' }, { ok: false, reason: 'desktop_busy' })
  assert.equal(bareFailed.text, 'pcwork_session close 失败：desktop_busy')
})

test('pcwork_session renew 在桌面没开时报 session_closed，不假装续上了', async () => {
  const tool = tools.get('pcwork_session')
  await assert.rejects(
    tool.execute({ action: 'renew', seconds: 60 }, undefined),
    (error) => {
      assert.equal(error.code, 'session_closed')
      return true
    },
  )
})

test('pcwork_exec 能转后台，回包形状按 kind 区分', () => {
  const tool = tools.get('pcwork_exec')
  assert.equal(tool.parameters.properties.run_in_background.type, 'boolean')
  assert.equal(tool.parameters.properties.elevated.type, 'boolean')
      assert.deepEqual([...tool.output.schema.properties.kind.enum].sort(), ['background', 'blocked', 'promoted', 'terminal'])
  const promoted = {
    exitCode: -1,
    timedOut: false,
    truncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 120000,
    stdout: '',
    stderr: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    channel: 'pwsh',
    kind: 'promoted',
    jobId: 'job-7f3a',
    stdoutLogPath: 'C:\\\\tmp\\\\exec\\\\exec-1\\\\out.log',
    stderrLogPath: 'C:\\\\tmp\\\\exec\\\\exec-1\\\\err.log',
  }
      assert.deepEqual(validateJsonSchemaValue(tool.output.schema, promoted, 'value'), [])
    })

    test('pcwork_exec 挡下会结束宿主的命令，回包仍是同一种形状', async () => {
      const tool = tools.get('pcwork_exec')
      const value = await tool.execute({ command: 'taskkill /IM node.exe /F', desktop: 'virtual' }, undefined)
      assert.equal(value.ok, false)
      assert.equal(value.reason, 'exec_blocked')
      assert.equal(value.kind, 'blocked')
      assert.equal(value.exitCode, -1)
      assert.equal(value.matched[0].pid, process.pid)
      assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
      assert.match(tool.output.render({}, value)[0].text, /没有执行/)
    })

test('serviceDelivery 只接受 auto 与 launch', () => {
  assert.doesNotThrow(() => new Config({ serviceDelivery: 'auto' }))
  assert.doesNotThrow(() => new Config({ serviceDelivery: 'launch' }))
  assert.throws(() => new Config({ serviceDelivery: 'token' }), /serviceDelivery/)
})

test('sidecarCloseTimeoutMs 默认 30 秒并摊平到运行期选项', () => {
  assert.equal(new Config({}).sidecarCloseTimeoutMs, 30000)
  const options = resolveOptions(makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
  }))
  assert.equal(options.sidecarCloseTimeoutMs, 30000)
})

test('空闲自动关闭与单次续期上限默认值摊平到运行期选项', () => {
  assert.equal(new Config({}).idleCloseSeconds.get(), 300)
  assert.equal(new Config({}).idleRenewMaxSeconds.get(), 3600)
  const options = resolveOptions(makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
    idleCloseSeconds: 120,
    idleRenewMaxSeconds: 600,
  }))
  assert.equal(options.idleCloseSeconds, 120)
  assert.equal(options.idleRenewMaxSeconds, 600)
})

test('browserDriver 默认 auto，只接三种驱动与 none', () => {
  assert.equal(new Config({}).browserDriver.get(), 'auto')
  for (const value of ['playwright-cli', 'agent-browser', 'none']) {
    assert.doesNotThrow(() => new Config({ browserDriver: value }), value)
  }
  assert.throws(() => new Config({ browserDriver: 'chrome-devtools' }), /browserDriver/)
})

test('高级设置字段以引用下发，运行期选项按当前值摊平', () => {
  const config = makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
    browserPath: 'C:\\Chrome\\chrome.exe',
    browserDriver: 'none',
    passwordMode: 'env',
    passwordEnvVar: 'PCWORK_TEST_PASSWORD',
    keepSessionWhenClosed: true,
    takeOverForeignChildSession: true,
  })

  assert.equal(typeof config.browserPath.get, 'function')
  const options = resolveOptions(config)
  assert.equal(options.browserPath, 'C:\\Chrome\\chrome.exe')
  assert.equal(options.browserDriver, 'none')
  assert.equal(options.passwordMode, 'env')
  assert.equal(options.passwordEnvVar, 'PCWORK_TEST_PASSWORD')
  assert.equal(options.keepSessionWhenClosed, true)
  assert.equal(options.takeOverForeignChildSession, true)
})

for (const [name, value] of Object.entries(samples)) {
  test(`${name} 的 output.schema 接受真实形状`, () => {
    const tool = tools.get(name)
    assert.ok(tool, `缺少工具 ${name}`)
    const violations = validateJsonSchemaValue(tool.output.schema, value, 'value')
    assert.deepEqual(violations, [], `${name}:\n${JSON.stringify(violations, null, 2)}`)
  })
}

// 拒绝与失败也是真实回包：动作类工具回信封，回包形状必须仍过得了自己的 schema。
// 出现过一次「schema 只写了成功形状」的事故：运行时校验把它当工具错误抛出来，
// 站在调用方看是「工具坏了」，不是「被拒了」。
const envelopes = {
  blocked: {
    ok: false, lane: 'main', replaySafe: false, degraded: false, observation: 'main-1-0-0',
    reason: 'blocked', detail: '没有租约：先抓一次画面拿到 observation',
  },
  stale: {
    ok: false, lane: 'main', replaySafe: false, degraded: false, observation: 'main-1-0-0',
    reason: 'stale', detail: '观测已过期，先重新抓一次画面或枚举窗口',
  },
  needsConfirmation: {
    ok: false, lane: 'main', replaySafe: false, degraded: false, observation: 'main-1-0-0',
    reason: 'needs_confirmation', detail: '要动付款相关的按钮，先问用户',
    risk: { category: 'payment', matched: ['付款'] },
  },
  unsupported: {
    ok: false, lane: 'main', replaySafe: true, degraded: false, observation: null,
    reason: 'desktop_unsupported', detail: '主桌面只给主 Agent 用；子代理在独立桌面里做事',
  },
}

for (const [name, envelope] of Object.entries(envelopes)) {
  for (const tool of ['pcwork_snapshot', 'pcwork_input', 'pcwork_apps', 'pcwork_ui', 'pcwork_wait', 'pcwork_browser', 'pcwork_ui_steps', 'pcwork_task', 'pcwork_handoff']) {
    test(`${tool} 的 output.schema 接受 ${name} 信封`, () => {
      const violations = validateJsonSchemaValue(tools.get(tool).output.schema, envelope, 'value')
      assert.deepEqual(violations, [], `${tool} ${name}:\n${JSON.stringify(violations, null, 2)}`)
    })
  }
}

test('子代理碰不到主桌面：浏览器与多步执行器同样被拒，主 Agent 放行', async () => {
  const subagent = { agent: { session: { header: { origin: 'subagent' } } } }
  const browser = tools.get('pcwork_browser')
  const denied = await browser.execute({ action: 'status', desktop: 'main' }, subagent)
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'desktop_unsupported')
  // 主 Agent（取不到会话头）照旧能用
  const allowed = await browser.execute({ action: 'status', desktop: 'main' }, undefined)
  assert.equal(allowed.ok, true)

  const steps = tools.get('pcwork_ui_steps')
  const stepsDenied = await steps.execute({ desktop: 'main', steps: [{ action: 'wait', ms: 1 }] }, subagent)
  assert.equal(stepsDenied.reason, 'desktop_unsupported')
  const stepsAllowed = await steps.execute({ desktop: 'main', steps: [{ action: 'wait', ms: 1 }] }, undefined)
  assert.equal(stepsAllowed.ok, true)
  assert.equal(stepsAllowed.executed, 1)
})

test('子代理没带令牌碰主桌面：仍是 desktop_unsupported，并附该发给 lead 的 consent', async () => {
  const subagent = { agent: { session: { header: { origin: 'subagent', id: 's-9' } } } }
  const denied = await tools.get('pcwork_snapshot').execute({ desktop: 'main' }, subagent)
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'desktop_unsupported')
  assert.equal(denied.consent.target, 's-9')
  assert.deepEqual(denied.consent.actions, ['snapshot'])
  // undefined 属性会让 DSH 的 lossless JSON 校验整次调用失败；没绑窗口就不能有这个键
  assert.equal('hwnd' in denied.consent, false)
})

test('exec 与 session 换了桌面就抛错，不返回信封', async () => {
  // 这两个工具的回包形状固定（命令行输出 / 会话状态），塞不进信封，只能走错误通道
  for (const name of ['pcwork_exec', 'pcwork_session']) {
    const tool = tools.get(name)
    await assert.rejects(
      tool.execute(name === 'pcwork_exec' ? { command: 'echo hi', desktop: 'main' } : { action: 'status', desktop: 'main' }, undefined),
      (error) => error.code === 'desktop_unsupported' || error.code === 'INVALID_ARGS',
      name,
    )
  }
})

test('会话没开时各工具的 execute 不会因缺参数抛 ReferenceError', async () => {
  // 归属校验把 exec 传进 sessions，用到 exec 的工具若忘了声明这个参数，
  // 只有走到「会话已开」那条分支才会炸；上面那条用例走的是参数校验先抛的路径，看不出来。
  const cases = [
    ['pcwork_exec', { command: 'echo hi', desktop: 'virtual' }],
    ['pcwork_session', { action: 'status', desktop: 'virtual' }],
    ['pcwork_snapshot', { desktop: 'virtual' }],
    ['pcwork_input', { action: 'move', x: 0, y: 0, desktop: 'virtual' }],
    ['pcwork_ui', { action: 'probe', desktop: 'virtual' }],
    ['pcwork_ui_steps', { desktop: 'virtual', steps: [{ action: 'wait', ms: 1 }] }],
    ['pcwork_browser', { action: 'status', desktop: 'virtual' }],
    ['pcwork_grant', { action: 'list' }],
  ]
  for (const [name, args] of cases) {
    try {
      await tools.get(name).execute(args, undefined)
    } catch (error) {
      assert.notEqual(error.name, 'ReferenceError', `${name}: ${error.message}`)
    }
  }
})

test('pcwork_task 走过一条任务的始终，不需要先开会话', async () => {
  const tool = tools.get('pcwork_task')

  const created = await tool.execute({ action: 'create', goal: '把窗口切到账单页' }, undefined)
  assert.equal(created.ok, true)
  assert.match(created.taskId, /^task-/)
  assert.equal(created.status, 'running')
  assert.equal(created.remaining, 200)
  assert.equal(typeof created.setup?.state, 'string')

  const fresh = await tool.execute({ action: 'read', taskId: created.taskId }, undefined)
  assert.deepEqual(fresh.history, [])

  const empty = await tool.execute({ action: 'run', taskId: created.taskId, steps: [] }, undefined)
  assert.equal(empty.reason, 'steps_empty')

  // 一轮最多 10 步：超了就在本地拦下，不去碰桌面
  const tooMany = await tool.execute({
    action: 'run',
    taskId: created.taskId,
    steps: Array.from({ length: 11 }, () => ({ action: 'wait', ms: 1 })),
  }, undefined)
  assert.equal(tooMany.reason, 'budget_exceeded')
  assert.equal(tooMany.used, 0)
  // 超预算这一轮没执行，但要留下痕迹：否则模型会以为它跑过
  assert.equal(tooMany.history.length, 1)
  assert.match(tooMany.history[0], /超预算/)

  // run 只回本轮新增行，历史累积只通过 read 取，避免每轮把整段历史重发一遍
  const round1 = await tool.execute({
    action: 'run',
    taskId: created.taskId,
    hint: '第一轮提示',
    steps: [{ action: 'wait', ms: 1 }, { action: 'wait', ms: 1 }],
  }, undefined)
  assert.equal(round1.history.length, 3, '2 步 + 1 行 hint')
  const round2 = await tool.execute({
    action: 'run',
    taskId: created.taskId,
    steps: [{ action: 'wait', ms: 1 }],
  }, undefined)
  assert.equal(round2.history.length, 1, '第二轮只回这一轮新增的 1 行')
  assert.doesNotMatch(round2.history[0], /第一轮提示/)
  const readBack = await tool.execute({ action: 'read', taskId: created.taskId, limit: 10 }, undefined)
  assert.ok(readBack.history.some((line) => /第一轮提示/.test(line)), 'read 仍能取到之前轮次的历史')

  const unfinished = await tool.execute({ action: 'finish', taskId: created.taskId }, undefined)
  assert.equal(unfinished.ok, false)
  assert.equal(unfinished.reason, 'verify_required')

  const dropped = await tool.execute({ action: 'drop', taskId: created.taskId }, undefined)
  assert.equal(dropped.status, 'dropped')

  await assert.rejects(tool.execute({ action: 'read', taskId: created.taskId }, undefined), (error) => error.code === 'task_not_found')
})

test('pcwork_input 成功回包渲染为一行紧凑文本，失败保留原因与投递状态', () => {
  const input = tools.get('pcwork_input')
  const [ok] = input.output.render({ action: 'click' }, {
    ok: true,
    via: 'low',
    mode: 'pixel',
    effect: 'changed',
    x: 12,
    y: 34,
    observation: '3-2-99',
    token: 's1:5',
  })
  assert.equal(ok.text, 'pcwork_input click ok via=low mode=pixel effect=changed pos=12,34 observation=3-2-99')
  const [fail] = input.output.render({ action: 'click' }, { ok: false, reason: 'stale', detail: '观测已过期', delivery: 'not_delivered' })
  assert.match(fail.text, /pcwork_input click 失败：stale/)
  assert.doesNotMatch(fail.text, /delivery=not_delivered/)
})

test('attachSnapshotImage 仅在路由支持图片时保存附件并附带 image，否则静默回退路径', async (t) => {
  const dir = await makeTempDir(t, 'pcwork-snap-img-')
  const file = join(dir, 'shot.png')
  await writeFile(file, Buffer.from('fake-png-bytes'))
  const saved = []
  const modelCalls = []
  let modalities = ['text', 'image']
  const attachments = {
    imageLimits: { mediaTypes: ['image/png', 'image/jpeg'] },
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: input.data.length, width: 64, height: 32 }
    },
  }
  const llm = {
    async resolveModelInfo(provider, model) {
      modelCalls.push(`${provider}/${model}`)
      return { inputModalities: modalities }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'attachments') return attachments
      if (name === 'llm') return llm
      return undefined
    },
    logger: { debug() {} },
  }
  const exec = { agent: { session: { requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-flash' } }) } } }
  const routeCache = new Map()
  const value = { ok: true, path: file, width: 64, height: 32, observationId: '1-2-3' }

  const withImage = await attachSnapshotImage(ctx, exec, value, routeCache)
  assert.equal(withImage.image.attachmentId, 'att-1')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].name, basename(file))
  assert.equal(saved[0].mediaType, 'image/png')
  assert.deepEqual(validateJsonSchemaValue(tools.get('pcwork_snapshot').output.schema, withImage), [])

  // 同一路由第二次调用缓存模型能力（不再重复 resolveModelInfo），但每张新截图仍会存进附件库
  await attachSnapshotImage(ctx, exec, value, routeCache)
  assert.deepEqual(modelCalls, ['deepseek/deepseek-flash'])
  assert.equal(saved.length, 2)

  // 模型不支持图片时直接返回原 value，不保存附件
  modalities = ['text']
  const textRoute = await attachSnapshotImage(ctx, exec, value, new Map())
  assert.equal(textRoute.image, undefined)
  assert.equal(saved.length, 2)

  // 文件读取失败时回退路径文本，不把截图结果本身变成失败
  const missing = { ok: true, path: join(dir, 'missing.png') }
  const fallback = await attachSnapshotImage(ctx, exec, missing, new Map())
  assert.deepEqual(fallback, missing)
})

test('设置页改的二十八个字段是 volatile 的，其余字段不随设置页变化', () => {
  const volatile = Object.entries(Config.dict)
    .filter(([, schema]) => schema?.meta?.volatile === true)
    .map(([key]) => key)
    .sort()
  assert.deepEqual(volatile, [
    'browserDriver',
    'browserPath',
    'desktopHeight',
    'desktopWidth',
    'execPromoteOnTimeout',
    'ffmpegPath',
    'idleCloseSeconds',
    'idleRenewMaxSeconds',
    'inputQuietMaxWaitMs',
    'inputQuietMs',
    'keepSessionWhenClosed',
    'mainDesktopElevate',
    'mainDesktopHud',
    'passwordEnvVar',
    'passwordMode',
    'pipMode',
    'previewAspect',
    'previewMode',
    'sessionHud',
    'streamBitrate',
    'streamCodec',
    'streamFps',
    'streamHeight',
    'streamTransport',
    'streamWidth',
    'takeOverForeignChildSession',
    'uiEffectWaitMs',
    'windowAutoPark',
  ])
})

test('配置里的 volatile 字段以引用下发，运行期选项按当前值摊平', () => {
  const config = makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
    streamFps: 45,
    desktopWidth: 1600,
    desktopHeight: 900,
    pipMode: 'manual',
    previewAspect: '16:10',
    streamTransport: 'webcodecs',
  })

  // 校验后的 Config 把 volatile 字段包成引用：消费者要 .get()，不能直接当数字用
  assert.equal(typeof config.streamFps.get, 'function')
  assert.equal(config.streamFps.get(), 45)
  assert.equal(config.previewMode.get(), 'client')

  const options = resolveOptions(config)
  assert.equal(options.streamFps, 45)
  assert.equal(options.desktopWidth, 1600)
  assert.equal(options.desktopHeight, 900)
  assert.equal(options.pipMode, 'manual')
  assert.equal(options.previewAspect, '16:10')
  assert.equal(options.streamTransport, 'webcodecs')
})

test('新提升为 volatile 的十个字段同样按引用下发并摊平成标量', () => {
  const config = makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'schema-test',
    streamBitrate: 12500000,
    inputQuietMs: 800,
    inputQuietMaxWaitMs: 1500,
    uiEffectWaitMs: 700,
    mainDesktopHud: false,
    mainDesktopElevate: false,
    sessionHud: false,
    windowAutoPark: false,
    execPromoteOnTimeout: false,
    ffmpegPath: 'D:/tools/ffmpeg.exe',
  })

  for (const key of [
    'streamBitrate', 'inputQuietMs', 'inputQuietMaxWaitMs', 'uiEffectWaitMs',
    'mainDesktopHud', 'mainDesktopElevate', 'sessionHud', 'windowAutoPark',
    'execPromoteOnTimeout', 'ffmpegPath',
  ]) {
    assert.equal(typeof config[key].get, 'function', `${key} 应该是引用`)
  }

  const options = resolveOptions(config)
  assert.equal(options.streamBitrate, 12500000)
  assert.equal(options.inputQuietMs, 800)
  assert.equal(options.inputQuietMaxWaitMs, 1500)
  assert.equal(options.uiEffectWaitMs, 700)
  assert.equal(options.mainDesktopHud, false)
  assert.equal(options.mainDesktopElevate, false)
  assert.equal(options.sessionHud, false)
  assert.equal(options.windowAutoPark, false)
  assert.equal(options.execPromoteOnTimeout, false)
  assert.equal(options.ffmpegPath, 'D:/tools/ffmpeg.exe')
})

test('pcwork_grant 只给主 Agent 用，问不到用户就不发令牌', async () => {
  const tool = tools.get('pcwork_grant')
  const subagent = { agent: { session: { header: { origin: 'subagent' } } } }

  // 子代理来签发：连询问用户这一步都不该走到
  const denied = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, subagent)
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'lead_only')

  // 测试桩里没有 userQuestions：问不到用户就不发令牌，不能退化成「自动同意」
  const noConsent = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, undefined)
  assert.equal(noConsent.ok, false)
  assert.equal(noConsent.reason, 'consent_unavailable')

  const noAction = await tool.execute({ action: 'mint', target: 's-1' }, undefined)
  assert.equal(noAction.reason, 'actions_required')

  // exec 在卡片上根本不该出现：签出来的令牌换不到可用动作
  const ungrantable = await tool.execute({ action: 'mint', target: 's-1', actions: ['exec'] }, undefined)
  assert.equal(ungrantable.reason, 'action_not_grantable')

  const listed = await tool.execute({ action: 'list' }, undefined)
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.grants, [])
  assert.equal(listed.count, 0)
  assert.equal(typeof listed.ms, 'number')

  const missing = await tool.execute({ action: 'revoke', token: 'pwg_nope' }, undefined)
  assert.equal(missing.reason, 'token_not_found')

  // 列表回包也要过自己的 schema
  const listSchema = tool.output.schema
  assert.deepEqual(validateJsonSchemaValue(listSchema, { ok: true, grants: listed.grants, count: 0 }, 'value'), [])
})

// 被拒的 envelope 里没有 windows/nodes：render 只读 count 就会把回包写成「0 个窗口」，
// 看起来像探到了一块空桌面，实际原因是子代理未获取 grantToken
test('pcwork_ui 被拒时先说出原因，不装成探到了空桌面', () => {
  const ui = tools.get('pcwork_ui')
  const blocked = {
    ok: false,
    lane: 'main',
    reason: 'desktop_unsupported',
    detail: '主桌面只给主 Agent 用；子代理在独立桌面里做事',
  }

  for (const action of ['probe', 'tree', 'click', 'set']) {
    const [line] = ui.output.render({ action }, blocked)
    assert.match(line.text, new RegExp(`^pcwork_ui ${action} 失败：desktop_unsupported`), `action=${action}`)
    assert.match(line.text, /主桌面只给主 Agent 用/)
  }

  const [normal] = ui.output.render({ action: 'probe' }, { ok: true, count: 2, elapsedMs: 12, windows: [] })
  assert.match(normal.text, /2 个窗口/)

  const [clicked] = ui.output.render({ action: 'click' }, {
    ok: true,
    mode: 'click',
    effect: 'no_change',
    escalation: { recommended: 'pixel', reason: '语义动作已投递但界面没有可见变化，改用像素点击' },
    elapsedMs: 5,
  })
  assert.match(clicked.text, /下一步: pixel/)
})

// 语义失败（token 对不上、谓词写错）放在 mode/detail/hint 里，信封 ok 仍是 true。
// 渲染按成功字段拼，会得到 enabled=undefined，原因和下一步一起丢掉。
test('pcwork_ui get/wait 的语义失败不装成读到了元素', () => {
  const ui = tools.get('pcwork_ui')
  // native 的失败回包只带 mode/detail/hint/elapsedMs，token 与 predicate 要从请求里取
  const unresolved = { ok: true, mode: 'unresolved', detail: 'snapshot_expired', hint: '重新 ui_tree 取新 token', elapsedMs: 8 }

  const [getLine] = ui.output.render({ action: 'get', token: 's77:0' }, unresolved)
  assert.equal(getLine.text, 'pcwork_ui get s77:0 unresolved 8ms (snapshot_expired) -> 重新 ui_tree 取新 token')
  assert.doesNotMatch(getLine.text, /undefined/)

  const [waitLine] = ui.output.render({ action: 'wait', token: 's77:0', predicate: 'bogus' }, { ...unresolved, mode: 'wait_bad_predicate', detail: 'bogus' })
  assert.match(waitLine.text, /^pcwork_ui wait s77:0 bogus wait_bad_predicate 8ms \(bogus\)/)
  assert.doesNotMatch(waitLine.text, /satisfied=undefined/)

  const [read] = ui.output.render({ action: 'get', token: 's1:2' }, {
    ok: true, mode: 'get', token: 's1:2', type: 'Edit', name: '文本框', enabled: true, offscreen: false, rect: [1, 2, 30, 20], value: 'abc', elapsedMs: 4,
  })
  assert.match(read.text, /^pcwork_ui get s1:2 Edit 文本框 enabled=true offscreen=false \[1,2,30,20\] value="abc" 4ms$/)

  const [states] = ui.output.render({ action: 'get', token: 's1:3' }, {
    ok: true, mode: 'get', token: 's1:3', type: 'CheckBox', name: '启用', enabled: true, offscreen: false, rect: [0, 0, 20, 20],
    checked: true, selected: false, expanded: false, rangeValue: 50, elapsedMs: 3,
  })
  assert.equal(states.text, 'pcwork_ui get s1:3 CheckBox 启用 enabled=true offscreen=false [0,0,20,20] checked=true selected=false expanded=false rangeValue=50 3ms')
  const [mixed] = ui.output.render({ action: 'get', token: 's1:4' }, {
    ok: true, mode: 'get', token: 's1:4', type: 'CheckBox', name: '部分', enabled: true, offscreen: false, rect: [0, 0, 20, 20],
    toggleState: 'indeterminate', elapsedMs: 2,
  })
  assert.match(mixed.text, / toggleState=indeterminate 2ms$/)

  const [satisfied] = ui.output.render({ action: 'wait', token: 's1:2', predicate: 'value' }, { ok: true, mode: 'wait', token: 's1:2', predicate: 'value', satisfied: true, elapsedMs: 12 })
  assert.match(satisfied.text, /satisfied=true 12ms$/)
})

test('pcwork_input 与多步执行器都声明了 relative 坐标', () => {
  const input = tools.get('pcwork_input')
  assert.equal(input.parameters.properties.relative.type, 'boolean')
  assert.match(input.description, /relative/)
  const steps = tools.get('pcwork_ui_steps').parameters.properties.steps.items.properties
  assert.equal(steps.relative.type, 'boolean')
})
