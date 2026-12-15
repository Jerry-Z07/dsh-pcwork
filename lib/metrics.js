// 工具调用的埋点：一次调用落一行 JSONL。
//
// 目的不是审计，是回答「一件事要几回合才能做完、失败集中在哪一步、哪条通道值得留」，
// 所以字段全是可聚合的标量：tool / action / ok / ms / error / detail / details / stack / channel / mode / app / cached，
// tree 另记 class / nodes / deepest / truncated / emitted，用来判断 UIA 通道的规模与截断率。
// 写盘失败绝不能影响工具调用本身：调用方获取到的是它自己的回包，埋点是旁路。
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

async function fileSize(path) {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

export class MetricsRecorder {
  #options
  #logger
  #queue = Promise.resolve()
  #bytes = -1
  #broken = false
  #closed = false

  constructor(options, logger) {
    this.#options = options
    this.#logger = logger
  }

  get enabled() {
    return this.#options.metricsEnabled !== false && !this.#broken && !this.#closed
  }

  /**
   * 记录一次工具调用。不 await：埋点不参与工具的关键路径，
   * 多次调用之间的写入顺序由内部队列串起来，不会把两行 JSON 搅在一起。
   */
  record(entry) {
    if (!this.enabled) return
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...strip(entry) })}\n`
    this.#queue = this.#queue
      .then(() => this.#append(line))
      .catch((error) => {
        // 目录不可写、磁盘满：记一次就停，不反复刷日志也不让工具失败
        this.#broken = true
        this.#logger?.warn?.(`[pcwork] metrics 写入失败，已停用：${error.message}`)
      })
  }

  /** 等队列排空：插件卸载时用，避免最后几行丢失 */
  async close() {
    this.#closed = true
    await this.#queue.catch(() => {})
  }

  async #append(line) {
    if (this.#bytes < 0) this.#bytes = await fileSize(this.#options.metricsFile)
    if (this.#bytes > 0 && this.#bytes + line.length > this.#options.metricsMaxBytes) {
      // 只留一代历史：埋点是为了看最近的趋势，不是为了长期存档
      await rename(this.#options.metricsFile, `${this.#options.metricsFile}.1`).catch(() => {})
      this.#bytes = 0
    }
    await mkdir(dirname(this.#options.metricsFile), { recursive: true })
    await appendFile(this.#options.metricsFile, line)
    this.#bytes += Buffer.byteLength(line)
  }
}

/**
 * 深拷贝一份无损 JSON：丢掉值为 undefined 的属性，数组里的 undefined 换成 null。
 *
 * 必须在工具出口做：宿主按 output.schema 校验返回值，undefined 属性会让整次调用直接报
 * INVALID_TOOL_OUTPUT。「没有这条信息」的字段散在各个工具的返回值里，靠每处手写条件展开
 * 迟早漏一个。
 *
 * 非普通对象（类实例、Map 等）原样返回，交给宿主报错，不在这里悄悄改写。
 * @param {unknown} value 待清理的返回值
 * @param {WeakSet<object>} seen 祖先链，用来在循环引用时停手（交回宿主报错）
 * @returns {unknown} 清理后的值
 */
export function dropUndefined(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  // 数组也要先查祖先链：数组自引用（arr.push(arr)）否则会在 seen 检查之前无限递归
  if (seen.has(value)) return value
  if (Array.isArray(value)) {
    seen.add(value)
    const out = value.map((item) => (item === undefined ? null : dropUndefined(item, seen)))
    seen.delete(value)
    return out
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  seen.add(value)
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    out[key] = dropUndefined(item, seen)
  }
  seen.delete(value)
  return out
}

/** 丢掉 undefined/null，让 JSONL 每行的键都真的存在，聚合时不用判空 */
function strip(entry) {
  const out = {}
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined && value !== null && value !== '') out[key] = value
  }
  return out
}

/** 错误文本只留前一段，避免把整份堆栈或大对象写进每一行埋点 */
function clip(value, max = 500) {
  if (typeof value !== 'string') return undefined
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** details 可能是对象；序列化失败时退回字符串，仍然只写一行能看完的量 */
function detailsText(value) {
  if (value === undefined) return undefined
  try {
    return clip(JSON.stringify(value), 2000)
  } catch {
    return clip(String(value), 2000)
  }
}

/** 工具可能正常返回失败信封而不抛错；埋点也必须把它记成失败 */
function failureOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.ok === false) return value
  if (value.error !== null && typeof value.error === 'object' && value.error.code !== undefined) {
    return { ok: false, reason: value.error.code, detail: value.error.message }
  }
  return undefined
}

/**
 * 统一包装一次工具调用：计时、把 ms 写入回包、失败也记一行。
 * 错误在这里统一包成带 code 的失败（模型据此决定下一步），所以工具定义里不必各写一遍 try/catch。
 */
export function createTimed(recorder) {
  return async function timed(tool, action, body) {
    const started = Date.now()
    let value
    try {
      value = await body()
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error(String(error))
      const code = wrapped.code ?? (wrapped.name === 'Error' ? 'pcwork_error' : wrapped.name)
      recorder.record({
        tool,
        action,
        ok: false,
        ms: Date.now() - started,
        error: code,
        detail: clip(wrapped.message),
        details: detailsText(wrapped.details),
        stack: clip(wrapped.stack, 4000),
      })
      // code 要跟着抛出去：调用方按它分支，丢了就只剩一句中文可猜
      const failure = new Error(`${wrapped.code ?? 'pcwork_error'}: ${wrapped.message}`)
      failure.code = wrapped.code ?? 'pcwork_error'
      failure.details = wrapped.details
      failure.cause = wrapped
      throw failure
    }
    const failed = failureOf(value)
    // tree 的规模指标：判断 UIA 通道投入产出用，不记窗口标题与元素名
    const tree = tool === 'pcwork_ui' && action === 'tree' && failed === undefined ? value : undefined
    recorder.record({
      tool,
      action,
      ok: failed === undefined,
      ms: Date.now() - started,
      error: failed === undefined ? undefined : (failed.reason ?? failed.code ?? failed.error?.code ?? 'tool_failed'),
      detail: failed === undefined ? undefined : clip(failed.detail ?? failed.message ?? failed.error?.message),
      details: failed === undefined ? undefined : detailsText(failed.details ?? failed.error?.details),
      stack: failed === undefined ? undefined : clip(failed.stack, 4000),
      app: failed === undefined ? value?.app : undefined,
      channel: failed === undefined ? (value?.channel ?? value?.via) : undefined,
      mode: failed === undefined ? value?.mode : undefined,
      cached: failed === undefined && value?.cached === true ? true : undefined,
      class: tree?.class,
      nodes: tree?.count,
      deepest: tree?.deepest,
      truncated: tree?.truncated === true ? true : undefined,
      emitted: tree?.emitted,
    })
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    // 出口统一剥 undefined：宿主按 output.schema 校验，undefined 属性会让整次调用失败
    return { ...dropUndefined(value), ms: Date.now() - started }
  }
}