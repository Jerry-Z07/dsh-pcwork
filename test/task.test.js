// 任务级委托：预算、紧凑历史、证据三件事。
import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_LIMITS, TASK_STATUS, TaskRegistry } from '../lib/task.js'

function step(i, action, ok = true, summary = 'done') {
  return { i, action, ok, ms: 5, summary }
}

test('create 需要一句 goal，桌面只认 main 与 virtual', () => {
  const tasks = new TaskRegistry()
  assert.throws(() => tasks.create({ goal: '  ' }), /goal/)

  const task = tasks.create({ goal: '另存为 PDF', desktop: 'main' })
  assert.equal(task.desktop, 'main')
  assert.equal(tasks.create({ goal: '整理桌面' }).desktop, 'virtual')
})

test('取不到的任务抛 task_not_found', () => {
  const tasks = new TaskRegistry()
  assert.throws(() => tasks.require('task-404'), (error) => error.code === 'task_not_found')
})

test('每步压成一行，hint 与超预算各有自己的一行', () => {
  const tasks = new TaskRegistry()
  const task = tasks.create({ goal: '点开菜单' })
  tasks.record(task, { steps: [step(0, 'click'), step(1, 'snapshot', false, '窗口不在')], hint: '菜单没出来，重试' })
  assert.equal(task.rounds, 1)
  assert.equal(task.used, 2)
  assert.match(task.history[0], /^#0 click ok 5ms done$/)
  assert.match(task.history[1], /^#1 snapshot FAIL/)
  assert.equal(task.history[2], 'hint: 菜单没出来，重试')

  tasks.record(task, { budgetExceeded: true })
  assert.match(task.history.at(-1), /超预算/)
})

test('步数用满后任务转成 exhausted，写状态的动作不再被接受', () => {
  const tasks = new TaskRegistry()
  const task = tasks.create({ goal: '长流程' })
  const steps = []
  for (let i = 0; i < TASK_LIMITS.total; i += 1) steps.push(step(i, 'wait'))
  tasks.record(task, { steps })
  assert.equal(task.used, TASK_LIMITS.total)
  assert.equal(tasks.remaining(task), 0)
  assert.equal(task.status, TASK_STATUS.exhausted)
})

test('证据：没截图算缺，改过状态之后旧截图作废', () => {
  const now = { value: 1000 }
  const tasks = new TaskRegistry({ now: () => now.value })
  const task = tasks.create({ goal: '改一版' })
  assert.equal(tasks.evidence(task), 'missing')

  now.value = 2000
  tasks.record(task, { steps: [step(0, 'snapshot')] })
  assert.equal(tasks.evidence(task), 'ok')

  now.value = 3000
  tasks.record(task, { steps: [step(1, 'click')] })
  assert.equal(tasks.evidence(task), 'stale')

  now.value = 4000
  tasks.record(task, { steps: [step(2, 'snapshot')] })
  assert.equal(tasks.evidence(task), 'ok')
})

test('证据不够时 finish 被拒，状态还是 running；够了才收工', () => {
  const tasks = new TaskRegistry()
  const task = tasks.create({ goal: '提交表单' })
  const missing = tasks.finish(task)
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'verify_required')
  assert.match(missing.detail, /还没有截取画面/)
  assert.equal(task.status, TASK_STATUS.running)

  tasks.record(task, { steps: [step(0, 'snapshot')] })
  assert.equal(tasks.finish(task).ok, true)
  assert.equal(task.status, TASK_STATUS.finished)
})

test('view 只回最近几行，limit 有上下界', () => {
  const tasks = new TaskRegistry()
  const task = tasks.create({ goal: '翻页' })
  const steps = []
  for (let i = 0; i < 20; i += 1) steps.push(step(i, 'click'))
  tasks.record(task, { steps })

  assert.deepEqual(tasks.view(task, { limit: 0 }).history, [])
  assert.equal(tasks.view(task, { limit: 3 }).history.length, 3)
  assert.equal(tasks.view(task, { limit: 1000 }).history.length, 20)
})

test('drop 之后这条任务就没了', () => {
  const tasks = new TaskRegistry()
  const task = tasks.create({ goal: '试一下' })
  tasks.drop(task)
  assert.throws(() => tasks.require(task.id), (error) => error.code === 'task_not_found')
})

test('收工过的任务放久了会被清掉，跑着的不会', () => {
  const now = { value: 1000 }
  const tasks = new TaskRegistry({ now: () => now.value })
  const running = tasks.create({ goal: '在跑' })
  tasks.create({ goal: '要收工' })
  const done = tasks.require('task-2')
  done.status = TASK_STATUS.finished
  done.updatedAt = now.value

  now.value += TASK_LIMITS.idleMs + 1
  assert.throws(() => tasks.require('task-2'), (error) => error.code === 'task_not_found')
  assert.equal(tasks.require(running.id), running)
})