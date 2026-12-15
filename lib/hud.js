// 会话提示牌的心跳：牌面自己按秒走表，这里按节拍校钟。
// 推不上去不停表：长命令占住管道只是这一次没送到，停表会让牌面永远停在「PCWork 已断开」。
const STALL_FAILS = 3

/** kick 的最小间隔：事件密的时候（每个工具调用都算）避免管道被事件写满 */
const KICK_GAP_MS = 500

/**
 * @param {{push: () => Promise<'ok'|'skip'|void>, intervalMs: number, logger?: object}} init
 *   push 抛错算失败；返回 'skip' 表示这一拍没有可推的东西，既不算成功也不算失败。
 * @returns {{kick: () => void, stop: () => void, stats: () => {running: boolean, fails: number, stalled: boolean, lastOkAgoMs?: number}}}
 */
export function createHud({ push, intervalMs, logger }) {
  let timer
  let fails = 0
  let stalled = false
  let lastOkAt = -1
  let lastTickAt = 0
  let busy = false

  const tick = async () => {
    if (busy) return
    busy = true
    lastTickAt = Date.now()
    try {
      // 管道没连上时没有可推的东西：既不算成功（牌面没获取到新状态），也不算失败
      if (await push() !== 'skip') {
        fails = 0
        lastOkAt = Date.now()
        if (stalled) {
          stalled = false
          logger?.info?.('[pcwork] 会话提示牌恢复推送')
        }
      }
    } catch (error) {
      fails += 1
      // 只报第一次：真断了以后每 3 秒一条会写满日志
      if (fails === STALL_FAILS && !stalled) {
        stalled = true
        logger?.warn?.(`[pcwork] 会话提示牌推不上去，继续重试：${error.message}`)
      }
    } finally {
      busy = false
    }
  }

  timer = setInterval(() => { void tick() }, intervalMs)
  timer.unref?.()
  void tick()

  return {
    /** 状态变了想立刻推一次，不等下一拍 */
    kick() {
      if (Date.now() - lastTickAt < Math.min(KICK_GAP_MS, intervalMs)) return
      void tick()
    },
    stop() {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    },
    stats() {
      return {
        running: timer !== undefined,
        fails,
        stalled,
        ...(lastOkAt < 0 ? {} : { lastOkAgoMs: Date.now() - lastOkAt }),
      }
    },
  }
}
