// 后台命令的宿主侧适配：任务登记、日志按字节偏移读取、回包与结算的形状。
// 这里不碰桌面，SessionManager 的接线由 session-exec.test.js 覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execEnvelope, execOutcome, jobsOf, resolveExecTimeout, startExecJob } from '../lib/exec-job.js'

function fakeRegistry() {
  const started = []
  return {
    started,
    start(spec) {
      started.push(spec)
      return `job-${started.length}`
    },
  }
}

test('jobsOf 只在宿主提供 start 时返回注册表', () => {
  assert.equal(jobsOf({ get: () => undefined }), undefined)
  assert.equal(jobsOf({ get: () => ({}) }), undefined)
  assert.equal(jobsOf(undefined), undefined)
  const registry = fakeRegistry()
  assert.equal(jobsOf({ get: (name) => (name === 'jobs' ? registry : undefined) }), registry)
})

test('startExecJob 用 pcwork-exec 种类登记，并把两条日志挂成输出源', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-exec-job-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const registry = fakeRegistry()
  const ctx = { get: (name) => (name === 'jobs' ? registry : undefined) }
  const done = Promise.resolve({ status: 'completed', detail: 'exit code 0' })
  const cancelled = []
  const job = startExecJob(ctx, {
    label: 'ping 127.0.0.1',
    owner: 's-1',
    paths: { stdout: join(dir, 'out.log'), stderr: join(dir, 'err.log'), status: join(dir, 'status.json') },
    cancel: (reason) => cancelled.push(reason),
    done,
  })
  assert.deepEqual(job, { id: 'job-1' })
  const spec = registry.started[0]
  assert.equal(spec.kind, 'pcwork-exec')
  assert.equal(spec.label, 'ping 127.0.0.1')
  assert.equal(spec.owner, 's-1')
  assert.deepEqual(spec.output.map((source) => source.channel), ['stdout', 'stderr'])
  const hooks = spec.run({ id: 'job-1' })
  assert.equal(hooks.done, done)
  hooks.cancel('用户取消')
  assert.deepEqual(cancelled, ['用户取消'])
})

test('startExecJob 登记失败返回 undefined 并告警，命令不会凭空变成后台任务', () => {
  const warnings = []
  const ctx = {
    get: () => ({ start: () => { throw new Error('admission closed') } }),
    logger: { warn: (line) => warnings.push(line) },
  }
  const job = startExecJob(ctx, {
    label: 'x', owner: 's-1', paths: { stdout: '', stderr: '', status: '' }, cancel: () => {}, done: Promise.resolve(),
  })
  assert.equal(job, undefined)
  assert.match(warnings[0], /后台命令登记失败.*admission closed/)
})

test('输出源按字节偏移读日志，不重复也不漏', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-exec-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'out.log')
  await writeFile(file, 'first\nsecond\n', 'utf8')
  const registry = fakeRegistry()
  startExecJob({ get: () => registry }, {
    label: 'x', owner: 's-1', paths: { stdout: file, stderr: join(dir, 'missing.log'), status: '' },
    cancel: () => {}, done: Promise.resolve(),
  })
  const source = registry.started[0].output[0]
  const first = source.read(0)
  assert.equal(first.text, 'first\nsecond\n')
  assert.equal(first.nextOffset, Buffer.byteLength('first\nsecond\n'))
  assert.equal(source.read(first.nextOffset).text, '')
  // 文件不存在时不能抛：命令刚 detach 时日志还没建出来
  assert.deepEqual(registry.started[0].output[1].read(0), { text: '', nextOffset: 0, lossy: false })
})

test('输出源不会把半个 UTF-8 序列交给调用方', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-exec-utf8-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'out.log')
  const bytes = Buffer.from('中文\n', 'utf8')
  await writeFile(file, bytes.subarray(0, 4))
  const registry = fakeRegistry()
  startExecJob({ get: () => registry }, {
    label: 'x', owner: 's-1', paths: { stdout: file, stderr: join(dir, 'e.log'), status: '' },
    cancel: () => {}, done: Promise.resolve(),
  })
  const source = registry.started[0].output[0]
  const first = source.read(0)
  // 「中」占 3 字节，前 3 字节是完整的；第 4 字节是「文」的首字节，不能单独解出来
  assert.equal(first.text, '中')
  assert.equal(first.nextOffset, 3)
})

test('resolveExecTimeout 把调用方的值钳在 [1000, 上限]', () => {
  assert.equal(resolveExecTimeout(undefined, 120000), 120000)
  assert.equal(resolveExecTimeout(0, 120000), 120000)
  assert.equal(resolveExecTimeout(-5, 120000), 120000)
  assert.equal(resolveExecTimeout('250', 120000), 1000)
  assert.equal(resolveExecTimeout(500, 60000), 1000)
  assert.equal(resolveExecTimeout(90000, 60000), 60000)
  assert.equal(resolveExecTimeout(1234.6, 120000), 1235)
})

test('execEnvelope 按流给截断标记，缺 spill 路径时不写这个键', () => {
  const plain = execEnvelope({ exitCode: 0, stdout: 'ok', stderr: '', stdoutBytes: 2, durationMs: 5 }, 'cmd')
  assert.equal(plain.truncated, false)
  assert.equal(plain.stdoutTruncated, false)
  assert.equal(plain.kind, undefined)
  assert.equal('stdoutSpillPath' in plain, false)
  assert.equal(plain.channel, 'cmd')

  const clipped = execEnvelope({
    exitCode: 1, timedOut: false, truncated: true, stdoutTruncated: true, stderrTruncated: false,
    stdout: 'head', stderr: '', stdoutBytes: 99, stderrBytes: 0, durationMs: 9,
    stdoutSpillPath: 'C:\\tmp\\a.out.spill',
  }, 'powershell')
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.stdoutTruncated, true)
  assert.equal(clipped.stderrTruncated, false)
  assert.equal(clipped.stdoutSpillPath, 'C:\\tmp\\a.out.spill')
  assert.equal('stderrSpillPath' in clipped, false)
  assert.equal(clipped.channel, 'powershell')
})

test('execOutcome 用退出码与取消状态结算 job', () => {
  assert.deepEqual(execOutcome({ exitCode: 0, durationMs: 10, stdoutBytes: 1, stderrBytes: 0 }), {
    status: 'completed',
    detail: 'exit code 0',
    result: JSON.stringify({ exitCode: 0, durationMs: 10, stdoutBytes: 1, stderrBytes: 0 }),
  })
  assert.equal(execOutcome({ exitCode: 3 }).status, 'failed')
  assert.equal(execOutcome({ exitCode: 3 }).detail, 'exit code 3')
  const killed = execOutcome({ exitCode: 1, killed: true }, { cancelled: true, reason: '桌面已关闭，后台命令被结束' })
  assert.equal(killed.status, 'killed')
  assert.equal(killed.detail, '桌面已关闭，后台命令被结束')
  const clipped = execOutcome({ exitCode: 0, stdoutLogTruncated: true })
  assert.match(clipped.detail, /输出超过日志上限/)
})