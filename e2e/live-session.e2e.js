// 真机端到端：用真实 SessionManager 建一次子会话，走完所有不会额外拉起应用的工具，
// 每一步都按宿主 0.2.2-rc.5 的规则校验 output.schema，最后确认真名额归零、进程无残留。
//
// 这个测试必须独占子会话，所以 package.json 的 test:live 固定 --test-concurrency=1。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { ChildSessionCtl } from '../lib/child-session.js'
import { collectTools, makeConfig, packageRoot } from '../test-support/harness.js'

const run = promisify(execFile)
const nativeDir = join(packageRoot, 'native', 'out')
const passwordBlobPath = join(process.env.USERPROFILE ?? '', '.dsh', 'pcwork', 'credential.dpapi')
const reasons = []
if (!existsSync(join(nativeDir, 'pcwork-sidecar.exe'))) reasons.push('缺少 native/out/pcwork-sidecar.exe')
if (!existsSync(join(nativeDir, 'pcwork-session-ctl.exe'))) reasons.push('缺少 native/out/pcwork-session-ctl.exe')
if (!existsSync(passwordBlobPath)) reasons.push(`缺少凭据文件 ${passwordBlobPath}`)
const skip = reasons.length > 0 ? reasons.join('；') : false

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function processRunning(image) {
  try {
    const { stdout } = await run('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { windowsHide: true })
    return stdout.split(/\r?\n/).some((line) => line.toLowerCase().startsWith(`"${image.toLowerCase()}"`))
  } catch {
    return false
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(250)
  }
  throw new Error(`等待超时：${label}`)
}

// 真机测试不启动完整 dsh-jobs，只用最小注册表验证 detach、结算与取消这条链路
function createJobsStub() {
  const list = []
  return {
    list,
    start(spec) {
      const id = `e2e-job-${list.length + 1}`
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      list.push({ id, spec, hooks })
      return id
    },
  }
}

test('PCWork 真机端到端（含宿主 output.schema 校验）', { skip }, async (t) => {
  delete process.env.PCWORK_NO_STAGE
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-e2e-'))
  const jobsStub = createJobsStub()
  const config = makeConfig({
    nativeDir,
    stateDir,
    passwordBlobPath,
    userName: process.env.USERNAME ?? 'e2e',
  })
  const { tools, dispose } = collectTools(config, { jobs: jobsStub })
  // apply() 里的 sessions.init() 是 fire-and-forget：等它清完上次残留的 Run/登录任务再动手
  await delay(1500)

  const ctl = new ChildSessionCtl({ sessionCtlPath: join(nativeDir, 'pcwork-session-ctl.exe'), commandTimeoutMs: 30_000 })
  const call = async (name, args) => {
    const tool = tools.get(name)
    assert.ok(tool, `工具 ${name} 没有注册`)
    const value = await tool.execute(args, {})
    const violations = validateJsonSchemaValue(tool.output.schema, value, 'value')
    assert.deepEqual(violations, [], `${name} 返回值不符合 output.schema：\n${JSON.stringify(violations, null, 2)}\n实际：${JSON.stringify(value)}`)
    return value
  }

  let opened = false
  t.after(async () => {
    if (opened) await call('pcwork_session', { action: 'close' }).catch(() => {})
    await dispose().catch(() => {})
    if (process.env.PCWORK_E2E_KEEP === '1') console.log(`[e2e] 保留现场：${stateDir}`)
    else await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  })

  const before = await call('pcwork_session', { action: 'status' })
  assert.equal(before.open, false)

  const openedStatus = await call('pcwork_session', { action: 'open' })
  opened = true
  assert.equal(openedStatus.open, true)
  assert.ok(openedStatus.sessionId > 0, `sessionId 应大于 0：${openedStatus.sessionId}`)
  assert.match(String(openedStatus.sidecar?.il ?? ''), /^Medium/, `侧车令牌级别不是 Medium：${openedStatus.sidecar?.il}`)

  const afterOpen = await call('pcwork_session', { action: 'status' })
  assert.equal(afterOpen.open, true)
  assert.equal(afterOpen.sessionId, openedStatus.sessionId)

  const shot = await call('pcwork_snapshot', {})
  assert.ok(shot.path.endsWith('.png'))
  assert.ok(shot.width > 0 && shot.height > 0)

  const cmd = await call('pcwork_exec', { command: 'echo e2e-ok' })
  assert.equal(cmd.exitCode, 0)
  assert.match(cmd.stdout, /e2e-ok/)

  const ps = await call('pcwork_exec', { command: 'Write-Output ps-ok', shell: 'powershell' })
  assert.equal(ps.exitCode, 0)
  assert.match(ps.stdout, /ps-ok/)

  // 后台任务：detach 立即回 jobId，命令结束后 job 结算，日志文件可读
  const bg = await call('pcwork_exec', { command: 'ping -n 6 127.0.0.1', run_in_background: true })
  assert.equal(bg.kind, 'background')
  assert.ok(bg.jobId)
  const bgJob = jobsStub.list.find((item) => item.id === bg.jobId)
  assert.ok(bgJob, `找不到后台 job ${bg.jobId}`)
  assert.equal((await bgJob.hooks.done).status, 'completed')
  assert.match(await readFile(bg.stdoutLogPath, 'utf8'), /127\.0\.0\.1/)

  // 超时转后台：进程不杀，回 kind=promoted；取消后 job 结算为 killed
  const promoted = await call('pcwork_exec', { command: 'ping -n 10 127.0.0.1', timeoutMs: 1000 })
  assert.equal(promoted.kind, 'promoted')
  assert.ok(promoted.jobId)
  const promotedJob = jobsStub.list.find((item) => item.id === promoted.jobId)
  assert.ok(promotedJob, `找不到转入后台的 job ${promoted.jobId}`)
  promotedJob.hooks.cancel('e2e 结束')
  assert.equal((await promotedJob.hooks.done).status, 'killed')

  // 截断：超过 execMaxBytes 的尾部落到 spill 文件，回包带路径
  const spilled = await call('pcwork_exec', {
    command: 'for /L %i in (1,1,4000) do @echo 0123456789012345678901234567890123456789',
  })
  assert.equal(spilled.stdoutTruncated, true)
  assert.ok(spilled.stdoutSpillPath)
  assert.ok((await readFile(spilled.stdoutSpillPath)).length > 0)

  // 关桌面时仍在跑的后台命令必须被结束
  const long = await call('pcwork_exec', { command: 'ping -n 120 127.0.0.1', run_in_background: true })
  const longJob = jobsStub.list.find((item) => item.id === long.jobId)
  assert.ok(longJob, `找不到长任务 job ${long.jobId}`)

  const probe = await call('pcwork_ui', { action: 'probe' })
  assert.ok(Array.isArray(probe.windows))

  // 移动光标不改 UI 状态，是最轻的一条真实输入链路
  const moved = await call('pcwork_input', { action: 'move', x: 100, y: 100 })
  assert.ok(moved !== null && typeof moved === 'object')

  const steps = await call('pcwork_ui_steps', {
    steps: [
      { action: 'exec', command: 'echo steps-ok' },
      { action: 'snapshot', label: '画面', include: 'full' },
    ],
  })
  assert.equal(steps.ok, true)
  assert.equal(steps.executed, 2)

  const route = await call('pcwork_route', { action: 'suggest', target: 'notepad.exe', probe: false })
  assert.ok(Array.isArray(route.channels))

  const preview = await call('pcwork_preview', {})
  assert.equal(preview.open, true)
  assert.equal(typeof preview.url, 'string')
  assert.ok(preview.url.length > 0)

  const closed = await call('pcwork_session', { action: 'close' })
  opened = false
  assert.equal(closed.open, false)
  assert.equal((await longJob.hooks.done).status, 'killed')

  await waitFor(async () => {
    const status = await ctl.status()
    return status?.childSessionId === 0
  }, 15_000, 'childSessionId 回 0')
  const slot = await ctl.status()
  assert.equal(slot?.childSessionId, 0)

  await waitFor(async () => !(await processRunning('pcwork-sidecar.exe')) && !(await processRunning('pcwork-helper.exe')), 15_000, 'sidecar/helper 退出')
  assert.equal(await processRunning('pcwork-sidecar.exe'), false)
  assert.equal(await processRunning('pcwork-helper.exe'), false)
})
