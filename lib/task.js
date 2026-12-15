// 任务级委托：把「这一轮要做什么」从单次动作里拎出来，带上预算、紧凑历史与证据要求。
//
// pcwork_ui / pcwork_input 负责一步做完，它们管不了三件事：
//   1) 预算：一轮最多 10 步、整条任务最多 200 步，用完即停，避免在同一界面上持续重试直到上下文耗尽；
//   2) 历史：每步只留一行，read 回最近 N 行，不把整段载荷重新喂回上下文；
//   3) 证据：finish 之前必须有一次落在最后一次改状态之后的 snapshot。文本报告不算数。
import { MUTATING } from './steps.js'

export const TASK_LIMITS = Object.freeze({
  /** 一次 run 最多带几步：任务模型里一轮也是 10 步 */
  perRound: 10,
  /** 一条任务的步数上限 */
  total: 200,
  /** read 默认回多少行历史 */
  historyLines: 40,
  /** 这么久没动过就忘掉，避免注册表残留无主状态 */
  idleMs: 30 * 60 * 1000,
})

export const TASK_STATUS = Object.freeze({
  running: 'running',
  /** 预算用完了：还能 read，不能再 run */
  exhausted: 'exhausted',
  finished: 'finished',
})

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function line(step) {
  const label = step.label ? ` ${step.label}` : ''
  const state = step.ok ? 'ok' : 'FAIL'
  return `#${step.i} ${step.action}${label} ${state} ${step.ms ?? 0}ms ${step.summary ?? ''}`.trim()
}

/** 一步算不算证据：snapshot 成功就是一次；改状态的动作一旦发生，之前的证据就作废。 */
function applyStep(task, step, now) {
  if (step.ok !== true) return
  if (step.action === 'snapshot') {
    task.evidenceAt = now
    return
  }
  if (MUTATING.has(step.action)) {
    task.lastMutatingAt = now
  }
}

/**
 * 内存里的任务表。进程退出即消失：任务不是持久化对象，靠会话本身活着。
 */
export class TaskRegistry {
  #tasks = new Map()
  #now
  #idleMs
  #seq = 0

  constructor({ now = () => Date.now(), idleMs = TASK_LIMITS.idleMs } = {}) {
    this.#now = now
    this.#idleMs = idleMs
  }

  /**
   * @param {{goal: string, desktop?: string, hwnd?: number, ackRisk?: string|string[]}} request
   */
  create(request = {}) {
    const goal = typeof request.goal === 'string' ? request.goal.trim() : ''
    if (goal.length === 0) throw fail('goal_required', 'create 需要一句 goal：这条任务要达成什么')
    this.#sweep()
    const now = this.#now()
    const task = {
      id: `task-${++this.#seq}`,
      goal,
      desktop: request.desktop === 'main' ? 'main' : 'virtual',
      hwnd: Number.isFinite(request.hwnd) ? request.hwnd : undefined,
      ackRisk: request.ackRisk,
      status: TASK_STATUS.running,
      used: 0,
      rounds: 0,
      history: [],
      lastMutatingAt: 0,
      evidenceAt: 0,
      createdAt: now,
      updatedAt: now,
    }
    this.#tasks.set(task.id, task)
    return task
  }

  /** 取一条任务；过期或不存在都抛 task_not_found。 */
  require(id) {
    this.#sweep()
    const task = this.#tasks.get(String(id ?? ''))
    if (task === undefined) throw fail('task_not_found', `没有这条任务：${id ?? '(空)'}；先 create`)
    return task
  }

  /**
   * 记一轮结果。
   * @param {object} task
   * @param {{steps?: object[], hint?: string, budgetExceeded?: boolean}} round
   */
  record(task, { steps = [], hint, budgetExceeded = false } = {}) {
    const now = this.#now()
    task.rounds += 1
    for (const step of steps) {
      applyStep(task, step, now)
      task.history.push(line(step))
    }
    if (typeof hint === 'string' && hint.trim().length > 0) task.history.push(`hint: ${hint.trim()}`)
    if (budgetExceeded) task.history.push(`round: 这一轮超预算，没有执行`)
    task.used += steps.length
    task.updatedAt = now
    if (task.used >= TASK_LIMITS.total && task.status === TASK_STATUS.running) task.status = TASK_STATUS.exhausted
    if (task.history.length > TASK_LIMITS.historyLines * 4) {
      task.history = task.history.slice(-TASK_LIMITS.historyLines * 2)
    }
    return task
  }

  /** 还能跑几步 */
  remaining(task) {
    return Math.max(0, TASK_LIMITS.total - task.used)
  }

  /** 证据够不够：改过状态但之后再没有 snapshot 就算不够。 */
  evidence(task) {
    if (task.evidenceAt === 0) return 'missing'
    return task.evidenceAt >= task.lastMutatingAt ? 'ok' : 'stale'
  }

  /**
   * 收工。没有可用证据时不收，把该做的事说清楚。
   * @returns {{ok: boolean, reason?: string, detail?: string, task: object}}
   */
  finish(task) {
    const evidence = this.evidence(task)
    if (evidence !== 'ok') {
      return {
        ok: false,
        reason: 'verify_required',
        detail: evidence === 'missing'
          ? '还没有截取画面：先用 pcwork_snapshot 截取画面，再 finish'
          : '最后一次修改状态之后没有新的截取画面：先用 pcwork_snapshot 确认结果，再 finish',
        task,
      }
    }
    task.status = TASK_STATUS.finished
    task.updatedAt = this.#now()
    return { ok: true, task }
  }

  drop(task) {
    this.#tasks.delete(task.id)
    return task
  }

  /** 给模型看的视图：不带内部时间戳，只留能判断进度的那几个。 */
  view(task, { limit = TASK_LIMITS.historyLines } = {}) {
    const lines = Math.max(0, Math.min(Math.round(limit), TASK_LIMITS.historyLines))
    return {
      taskId: task.id,
      goal: task.goal,
      desktop: task.desktop,
      status: task.status,
      used: task.used,
      remaining: this.remaining(task),
      rounds: task.rounds,
      evidence: this.evidence(task),
      history: lines === 0 ? [] : task.history.slice(-lines),
      ms: 0,
    }
  }

  #sweep() {
    const cutoff = this.#now() - this.#idleMs
    for (const [id, task] of this.#tasks) {
      if (task.status !== TASK_STATUS.running && task.updatedAt < cutoff) this.#tasks.delete(id)
    }
  }
}