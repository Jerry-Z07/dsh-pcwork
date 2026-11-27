// uiProbe 的短期缓存。
//
// 一次枚举 100~800 ms，而模型为了拿 hwnd 常常连探两三次（先全量、再按 pid、再按 hwnd），
// 30 秒内的重复探测是纯浪费。缓存键用 pid+class+title：hwnd 会随重启变化，
// 这三元组才是「同一个窗口」的稳定标识；Low 通道读不出 pid/class 的盲条目退回用 hwnd 当键。
//
// 只缓存「窗口集合与能力摘要」，不缓存 UIA 树与 token，树是点击的依据，宁可贵一点也要取新的。

/** 缓存键：同一窗口在 30 秒内复用 */
export function windowKey(entry) {
  const pid = Number(entry?.pid) || 0
  const className = typeof entry?.class === 'string' ? entry.class : ''
  const title = typeof entry?.title === 'string' ? entry.title : ''
  if (pid > 0 && className.length > 0) return `${pid}|${className}|${title}`
  return `hwnd:${Number(entry?.hwnd) || 0}`
}

export class ProbeCache {
  #ttlMs
  #full
  #windows = new Map()
  #byPid = new Map()

  constructor(ttlMs) {
    this.#ttlMs = Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : 0
  }

  get ttlMs() { return this.#ttlMs }
  get size() { return this.#windows.size }

  /**
   * 命中就回一份与 helper 形状一致的回包（windows/count/elapsedMs），
   * 另带 cached 与 cacheAgeMs；没命中或过期回 undefined，由调用方去问 helper。
   * via 必须一致：Low 探出来的窗口表对 Medium 窗口是盲的，混用会把模型带错。
   */
  hit(params = {}, via) {
    if (this.#ttlMs <= 0) return undefined
    const now = Date.now()
    const fresh = (item) => item !== undefined && item.via === via && now - item.at <= this.#ttlMs

    const hwnd = Number(params.hwnd) || 0
    if (hwnd > 0) {
      for (const item of this.#windows.values()) {
        if (fresh(item) && Number(item.entry.hwnd) === hwnd) return this.#pack([item], now)
      }
      return undefined
    }

    const pid = Number(params.pid) || 0
    if (pid > 0) {
      const keys = this.#byPid.get(pid) ?? []
      if (keys.length === 0) return undefined
      const items = keys.map((key) => this.#windows.get(key))
      // 少一个都不算命中：按 pid 过滤的答案必须覆盖上次看到的全部窗口
      if (!items.every((item) => fresh(item))) return undefined
      return this.#pack(items, now)
    }

    if (fresh(this.#full)) {
      // 与 #pack 保持一致的形状：命中没有花 helper 时间，elapsedMs 必须是 0
      // （否则模型会把上一次探测的耗时读成这一次的，和 cached=true 自相矛盾）
      return { ...this.#full.reply, elapsedMs: 0, count: this.#full.reply.count ?? this.#full.reply.windows?.length ?? 0, cached: true, cacheAgeMs: now - this.#full.at }
    }
    return undefined
  }

  /** 存一份新的探测结果；全量结果顺带重建 pid 索引，免得关掉的窗口一直挂在索引里 */
  store(params = {}, via, reply) {
    if (this.#ttlMs <= 0) return
    const now = Date.now()
    const windows = Array.isArray(reply?.windows) ? reply.windows : []
    const full = !params.hwnd && !params.pid
    if (full) this.#byPid.clear()
    for (const entry of windows) {
      const key = windowKey(entry)
      if (this.#windows.size >= 64 && !this.#windows.has(key)) {
        this.#windows.delete(this.#windows.keys().next().value)
      }
      this.#windows.set(key, { at: now, via, entry })
      const pid = Number(entry?.pid) || 0
      if (pid > 0) {
        const list = this.#byPid.get(pid) ?? []
        if (!list.includes(key)) list.push(key)
        this.#byPid.set(pid, list)
      }
    }
    if (full) this.#full = { at: now, via, reply }
  }

  /** UI 一变，窗口表就可能过时：点击、写值、输入、命令执行、开浏览器之后都要清掉 */
  clear() {
    this.#full = undefined
    this.#windows.clear()
    this.#byPid.clear()
  }

  #pack(items, now) {
    const windows = items.map((item) => item.entry)
    const oldest = items.reduce((min, item) => Math.min(min, item.at), now)
    return { windows, count: windows.length, elapsedMs: 0, cached: true, cacheAgeMs: now - oldest }
  }
}