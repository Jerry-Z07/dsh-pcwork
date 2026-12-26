// 子会话名额的租约：一份跨宿主的「谁在用那块桌面」的记录。
// Windows 全局只允许一个子会话，名额本身是最终互斥，这里管的是排队与归属：
// 谁先来、谁在等、持有者是真活着还是崩了留下的空壳。
//
// 不做的事：不查名额、不注销会话。四路判定（名额是多少、持有者进程是否还活）
// 要把 CTL 的结果和这里的记录对起来看，放在 session.js 里；本文件只认文件状态。
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, connect } from 'node:net'

const VERSION = 1

let cachedHostId

/** 本进程的身份：主机名 + pid + 进程启动时刻。pid 会被复用，启动时刻让复用可辨 */
export function hostIdOf() {
  // 每次都重算会在两次调用之间差一毫秒，同一个进程就变成两个身份，归属判定随之失灵
  cachedHostId ??= `${hostname()}:${process.pid}:${Date.now() - Math.round(process.uptime() * 1000)}`
  return cachedHostId
}

/**
 * 另一台机器上的持有者无法探活，按「活着」处理：宁可让本机排队，
 * 也不要因为读不到对方的进程表就把其他 Agent 的会话注销掉。
 * @returns {boolean|null} null 表示未知
 */
export function hostAlive(hostId) {
  const parts = String(hostId ?? '').split(':')
  if (parts.length < 3) return null
  if (parts[0] !== hostname()) return null
  const pid = Number(parts[1])
  if (!(pid > 0)) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // ESRCH 才是「进程没了」；EPERM 说明它还活着，只是不归我杀
    return error?.code === 'ESRCH' ? false : true
  }
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/** 探活管道的名字前缀。命名管道只在 Windows 上有 */
const PIPE_PREFIX = '\\\\.\\pipe\\pcwork-lease-'

/**
 * 持有者探活用的管道名。
 * pid 会被别的进程复用，心跳又只在有事件时推进，只有「持有者进程开着的管道」能准确回答它还在不在。
 * @param {string} hostId
 * @returns {string} 非 Windows 返回空串
 */
export function alivePipeOf(hostId) {
  if (process.platform !== 'win32') return ''
  return PIPE_PREFIX + createHash('sha1').update(String(hostId)).digest('hex').slice(0, 16)
}

/**
 * 连一下持有者的管道：连得上说明进程还在，ENOENT 说明管道随进程一起消失了。
 * @param {string} pipe
 * @returns {Promise<boolean|null>} 其余错误当作未知，按活着处理
 */
export function probeAlivePipe(pipe) {
  return new Promise((resolve) => {
    const socket = connect(pipe)
    const settle = (value) => {
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => { settle(null) }, 500)
    timer.unref?.()
    socket.once('connect', () => { settle(true) })
    socket.once('error', (error) => { settle(error?.code === 'ENOENT' ? false : null) })
  })
}

/**
 * 探持有者是否还在。租约里记了管道名就连管道，没有记录的是旧版本写的租约，退回看 pid。
 * @param {string} hostId
 * @param {string} [alivePipe]
 * @returns {Promise<boolean|null>} null 表示未知
 */
export async function hostAliveExact(hostId, alivePipe) {
  if (typeof alivePipe !== 'string' || alivePipe.length === 0) return hostAlive(hostId)
  if (process.platform !== 'win32') return hostAlive(hostId)
  return await probeAlivePipe(alivePipe)
}

/**
 * 心跳过期之后怎么处置。四条判据，从强到弱：
 *   名额已经是 0            → 'empty'：表里只剩空壳，清掉即可
 *   名额正是它的、进程已死  → 'zombie'：先注销那个会话再收租约，顺序反了新会话会撞上旧名额
 *   进程活着 / 跨机 / 会话号对不上 → 'hold'：不夺，把证据交回调用方
 * 单列成纯函数是因为这是整套设计里唯一「会注销其他持有者东西」的判断，必须能被逐条测到。
 * @param {{holder: object, alive: boolean|null, slotId: number}} input
 * @returns {'empty'|'zombie'|'hold'}
 */
export function judgeStaleClaim({ holder, alive, slotId }) {
  if (!(slotId > 0)) return 'empty'
  if (alive === false && holder?.sessionId === slotId) return 'zombie'
  return 'hold'
}

/** 没有 Agent 身份的持有者：面板点开的桌面、宿主内部路径 */
export const HOST_OWNER = 'host'

/**
 * 桌面归属判定。已经有 Agent 的桌面不转手，两边的观测号与输入会互相作废；
 * 面板开的桌面没有 Agent 身份，由第一个执行操作的 Agent 认领。
 * @param {{owner: string, actor?: string}} input
 * @returns {'allow'|'adopt'|'deny'}
 */
export function judgeDesktopOwner({ owner, actor }) {
  if (actor === undefined || actor === owner) return 'allow'
  if (owner === HOST_OWNER) return 'adopt'
  return 'deny'
}

/**
 * 持有者该不该给排队的调用方让位。
 * 三条同时成立才让：确实有调用方在等、我已经闲置够久、手上没有在跑的工具。
 * 第三条不能省。命令跑着的时候宿主没有新事件，闲置时间照样在涨，收掉就把对方干到一半的活掐断了。
 * @param {{idleMs: number, waiting: number, open: boolean, thresholdMs: number, inflight?: number}} input
 */
export function shouldYield({ idleMs, waiting, open, thresholdMs, inflight = 0 }) {
  if (open !== true) return false
  if (!(waiting > 0)) return false
  if (!(thresholdMs > 0)) return false
  if (inflight > 0) return false
  return idleMs >= thresholdMs
}

/**
 * 抢锁这一轮没抢到的错误码。锁文件被删除挂起、被杀软临时占用时 Windows 给的是 EPERM/EACCES，
 * 和文件已存在的 EEXIST 一样只是要重试。
 */
export function isLockBusy(code) {
  return code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

/**
 * 按租约目录独占陈锁回收闸：同一目录只放一个进程重判并删除陈锁。
 * 命名管道（非 Windows 用抽象套接字）随监听句柄自动释放，进程崩在回收里也不会留下锁。
 * @param {string} dir
 * @returns {Promise<import('node:net').Server|null>} 抢不到返回 null
 */
export async function acquireReclaimGate(dir) {
  const dirKey = resolve(dir)
  const key = process.platform === 'win32' ? dirKey.toLowerCase() : dirKey
  const gateId = createHash('sha256').update(key).digest('hex').slice(0, 32)
  const gatePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\pcwork-lease-reclaim-${gateId}`
    : `\0pcwork-lease-reclaim-${gateId}`
  const server = createServer((socket) => { socket.destroy() })
  server.on('error', () => {})
  const error = await new Promise((resolve) => {
    server.once('listening', () => { resolve(null) })
    server.once('error', resolve)
    server.listen(gatePath)
  })
  if (error === null) return server
  if (error?.code === 'EADDRINUSE') return null
  throw error
}

function emptyState() {
  return { version: VERSION, generation: 0, holder: null, queue: [], nextTicket: 1, lastClose: null }
}

/** 半截 JSON 按空表处理：写盘走 tmp+rename，能读到半截只可能是文件被外部截断 */
function parseState(text) {
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return emptyState()
    return {
      version: VERSION,
      generation: Number(parsed.generation) || 0,
      holder: parsed.holder ?? null,
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      nextTicket: Number(parsed.nextTicket) || 1,
      // 上一块桌面的生卒记录：读的时候不丢，下一个接管的持有者才知道它是怎么没的
      lastClose: parsed.lastClose ?? null,
    }
  } catch {
    return emptyState()
  }
}

export class DesktopLease {
  #dir
  #file
  #lockFile
  #tmpFile
  #hostId
  #alivePipe
  #aliveServer = null
  #aliveReady = null
  #staleMs
  #queueMax
  #pollMs
  #lockStaleMs

  /**
   * @param {{ dir: string, hostId?: string, staleMs?: number, queueMax?: number,
   *   pollMs?: number, lockStaleMs?: number }} options
   */
  constructor(options) {
    this.#dir = options.dir
    this.#file = join(options.dir, 'desktop.json')
    this.#lockFile = join(options.dir, 'desktop.lock')
    this.#tmpFile = join(options.dir, `desktop.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    this.#hostId = options.hostId ?? hostIdOf()
    this.#alivePipe = alivePipeOf(this.#hostId)
    this.#staleMs = options.staleMs ?? 30000
    this.#queueMax = options.queueMax ?? 8
    this.#pollMs = options.pollMs ?? 250
    this.#lockStaleMs = options.lockStaleMs ?? 5000
  }

  get hostId() {
    return this.#hostId
  }

  get file() {
    return this.#file
  }

  /**
   * 起一个只接受连接的管道，证明本进程还活着。进程退出时由系统关掉，
   * 探活方连不上就知道持有者没了，不必再猜 pid 有没有被复用。
   * @returns {Promise<void>} 管道就绪（或建不起来）后才返回
   */
  #ensureAliveServer() {
    if (this.#aliveReady !== null) return this.#aliveReady
    this.#aliveReady = (async () => {
      if (this.#alivePipe === '' || this.#aliveServer !== null) return
      const server = createServer((socket) => { socket.destroy() })
      // 管道建不起来不影响租约本身：探活会退回看 pid
      server.on('error', () => {})
      const listening = await new Promise((resolve) => {
        const onListening = () => {
          server.removeListener('error', onError)
          resolve(true)
        }
        const onError = () => {
          server.removeListener('listening', onListening)
          resolve(false)
        }
        server.once('listening', onListening)
        server.once('error', onError)
        server.listen(this.#alivePipe)
      })
      if (!listening) return
      server.unref()
      this.#aliveServer = server
    })()
    return this.#aliveReady
  }

  /** 停掉探活管道。正常进程靠退出时系统回收，这里给测试用 */
  async close() {
    const server = this.#aliveServer
    this.#aliveServer = null
    this.#aliveReady = null
    if (server === null) return
    await new Promise((resolve) => { server.close(() => { resolve() }) })
  }

  /**
   * 取租约。waitMs 为 0 时无法获取立刻报 busy；大于 0 时按 FIFO 排队等，
   * 等到期限还没轮到自己就撤销排队再报。
   * `ownerName` 与 `hostSessionId` 只用来告诉等在门外的 Agent 这块桌面归谁：
   * 一个宿主里每个对话都有自己的会话号，光有 Agent 名分不出是哪个对话开着。
   * @param {{ owner: string, ownerName?: string, hostSessionId?: string, waitMs?: number }} request
   * @returns {Promise<{ token: string, generation: number, waitedMs: number }>}
   */
  async take({ owner, ownerName, hostSessionId, waitMs = 0 }) {
    // 管道要先于持有者记录存在：别的 Agent 看到记录就来探活，晚一步会误判成「进程没了」
    await this.#ensureAliveServer()
    const startedAt = Date.now()
    const deadline = startedAt + Math.max(0, waitMs)
    for (;;) {
      const outcome = await this.#attempt(owner, waitMs > 0, { ownerName, hostSessionId })
      if (outcome.granted === true) {
        return { token: outcome.token, generation: outcome.generation, waitedMs: Date.now() - startedAt }
      }
      // 持有者的心跳过期了：夺不夺由调用方拿名额状态判断，这里只把证据带出去。
      // 立刻抛意味着不在这里等，票得自己退。不然这张票会把其他持有者挡在门外直到本进程死掉
      if (outcome.stale === true) {
        if (waitMs > 0) await this.#leaveQueue(owner)
        throw this.#busyError(outcome)
      }
      if (Date.now() + this.#pollMs > deadline) {
        if (waitMs > 0) await this.#leaveQueue(owner)
        // 没打算等的调用方不必被告知「等了 0 秒」：那一句只会让回包变长
        throw this.#busyError(outcome, waitMs > 0 ? Date.now() - startedAt : 0)
      }
      await sleep(this.#pollMs)
    }
  }

  /**
   * 名额查完、真正开建会话之前把状态推到 open，等在门外的持有者才知道这块桌面有主。
   * 收尾时一并写 `reason`：等在门外的调用方光看 closing 分不出是用户点了关闭，还是持有者例行让位。
   */
  async promote({ token, sessionId, helperId, state = 'open', reason }) {
    await this.#withLock(async () => {
      const state0 = await this.#read()
      const holder = state0.holder
      if (holder?.token !== token) throw this.#lostError(state0, token)
      state0.holder = {
        ...holder,
        state,
        // 回到 open 就清除上一条理由，避免下一次收尾仍携带旧状态
        closeReason: state === 'closing' ? reason : undefined,
        sessionId: sessionId > 0 ? sessionId : (holder.sessionId ?? 0),
        helperId: helperId ?? holder.helperId,
        heartbeatAt: new Date().toISOString(),
      }
      await this.#write(state0)
    })
  }

  /**
   * 续租。持有期间按 heartbeatMs 调一次；掉出租约说明其他持有者已经收回去了，
   * 这时候继续往桌面发指令就是在操作其他持有者的会话。
   * `etaMs` 是「我这边自动释放还有多久」，`yieldMs` 是「我闲置多久就让位给排队的调用方」：
   * 等在门外的调用方靠这两个数判断值不值得等。
   * `owner`、`ownerName`、`hostSessionId` 只在桌面转手时给：面板开的桌面被 Agent 认领后，
   * 别的宿主报 busy 才说得对是谁，以及是哪个对话。
   */
  async touch({ token, etaMs, yieldMs, owner, ownerName, hostSessionId }) {
    await this.#withLock(async () => {
      const state = await this.#read()
      if (state.holder?.token !== token) throw this.#lostError(state, token)
      state.holder.heartbeatAt = new Date().toISOString()
      if (typeof owner === 'string' && owner.length > 0) state.holder.owner = owner
      if (typeof ownerName === 'string' && ownerName.length > 0) state.holder.ownerName = ownerName
      if (typeof hostSessionId === 'string' && hostSessionId.length > 0) state.holder.hostSessionId = hostSessionId
      if (Number.isFinite(etaMs)) state.holder.etaMs = Math.max(0, Math.round(etaMs))
      if (Number.isFinite(yieldMs)) state.holder.yieldMs = Math.max(0, Math.round(yieldMs))
      await this.#write(state)
    })
  }

  /** 放租约。只放自己那份；token 对不上说明早就不是我的了 */
  async release({ token, closedBy }) {
    return await this.#withLock(async () => {
      const state = await this.#read()
      const holder = state.holder
      if (holder?.token !== token) return false
      state.holder = null
      // 名额一空，后来的调用方就看不出上一块桌面发生了什么：留一条生卒记录，
      // 接管的 Agent 至少知道程序是被用户关掉的，而不是自己崩了（closedBy: user）
      state.lastClose = {
        owner: holder.owner,
        hostId: holder.hostId,
        sessionId: holder.sessionId ?? 0,
        by: closedBy ?? 'agent',
        at: new Date().toISOString(),
      }
      await this.#write(state)
      return true
    })
  }

  /**
   * 强制收回：调用方已经用名额状态确认过持有者死了，或者它只剩一个空壳。
   * 只清空持有者，不动 generation。版号数的是「换了几次手」，下一次 take 才加一。
   */
  async reclaim({ token }) {
    return await this.#withLock(async () => {
      const state = await this.#read()
      if (state.holder === null) return { generation: state.generation, released: false }
      if (token !== undefined && state.holder.token !== token) {
        return { generation: state.generation, released: false }
      }
      const holder = state.holder
      state.holder = null
      // 被收回也是「上一块桌面怎么没的」：不写这条，接管的调用方只看到旧记录
      state.lastClose = {
        owner: holder.owner,
        hostId: holder.hostId,
        sessionId: holder.sessionId ?? 0,
        by: 'reclaim',
        at: new Date().toISOString(),
      }
      await this.#write(state)
      return { generation: state.generation, released: true }
    })
  }

  /** 读一份快照：调用方用它决定报什么、等多久，不参与判定 */
  async snapshot() {
    const state = await this.#read()
    const holder = state.holder
    return {
      generation: state.generation,
      holder: holder ?? null,
      waiting: state.queue.length,
      // 队列表原样带出去：面板要显示「谁在等」，持有者也可能想看看背后是谁
      queue: state.queue.map((entry) => ({ owner: entry.owner, hostId: entry.hostId, enqueuedAt: entry.enqueuedAt })),
      stale: holder !== null && this.#ageMs(holder.heartbeatAt) > this.#staleMs,
      holderAlive: holder === null ? null : await hostAliveExact(holder.hostId, holder.alivePipe),
      ageMs: holder === null ? 0 : this.#ageMs(holder.acquiredAt),
      // 上一块桌面是谁、怎么关的：新开的调用方据此知道里面的程序为什么不见了
      lastClose: state.lastClose ?? null,
    }
  }

  /**
   * 临界区里做的事：读表、算我该不该获取到、落盘。
   * 只有这一处动状态文件，所有判定都在锁内完成，避免两个进程各读一遍再各写一遍。
   */
  async #attempt(owner, mayWait, meta = {}) {
    return await this.#withLock(async () => {
      const state = await this.#read()
      state.queue = state.queue.filter((entry) => !this.#waiterGone(entry))
      const holder = state.holder

      if (holder !== null) {
        const mine = holder.hostId === this.#hostId && holder.owner === owner
        if (mine) {
          // 自己崩在前一次 take 之后又重试：续上原来那份，不另起一份
          return { granted: true, token: holder.token, generation: state.generation }
        }
        const stale = this.#ageMs(holder.heartbeatAt) > this.#staleMs
        const ticket = mayWait ? this.#enqueue(state, owner) : undefined
        await this.#write(state)
        return {
          granted: false,
          stale,
          holder: { ...holder },
          position: state.queue.findIndex((entry) => entry.ticket === ticket?.ticket) + 1 || state.queue.length + 1,
          retryAfterMs: this.#retryAfterMs(state),
        }
      }

      // 没持有者：队首优先，避免几个等着的宿主靠抢到锁的运气决定顺序
      const head = state.queue[0]
      const iAmHead = head !== undefined && head.hostId === this.#hostId && head.owner === owner
      if (head !== undefined && !iAmHead) {
        return { granted: false, stale: false, holder: null, position: 1, retryAfterMs: this.#retryAfterMs(state) }
      }
      if (head !== undefined) state.queue.shift()

      const token = randomBytes(9).toString('hex')
      // 换一次手就加一版：观测方只看 generation 就能知道这块桌面已经被其他持有者重新开过了
      state.generation += 1
      state.holder = {
        owner,
        ownerName: meta.ownerName,
        hostSessionId: meta.hostSessionId,
        hostId: this.#hostId,
        // 监听没建成时不能写管道名：另一方连不上 ENOENT 会把活进程判成死进程
        alivePipe: this.#aliveServer === null ? undefined : this.#alivePipe,
        token,
        state: 'claiming',
        sessionId: 0,
        helperId: undefined,
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      }
      await this.#write(state)
      return { granted: true, token, generation: state.generation }
    })
  }

  #enqueue(state, owner) {
    const existing = state.queue.find((entry) => entry.hostId === this.#hostId && entry.owner === owner)
    if (existing !== undefined) return existing
    if (state.queue.length >= this.#queueMax) {
      const error = new Error(`等待这块桌面的请求已经排满（${state.queue.length} 个），不再接受新的排队`)
      error.code = 'desktop_queue_full'
      throw error
    }
    const ticket = { ticket: state.nextTicket, owner, hostId: this.#hostId, enqueuedAt: new Date().toISOString() }
    state.nextTicket += 1
    state.queue.push(ticket)
    return ticket
  }

  async #leaveQueue(owner) {
    await this.#withLock(async () => {
      const state = await this.#read()
      const before = state.queue.length
      state.queue = state.queue.filter((entry) => !(entry.hostId === this.#hostId && entry.owner === owner))
      if (state.queue.length !== before) await this.#write(state)
    })
  }

  /** 排队的调用方死了或走丢了，票要收回：同机看 pid，跨机只能等它老到不像活用户 */
  #waiterGone(entry) {
    if (entry?.hostId === this.#hostId) return hostAlive(entry.hostId) !== true
    return this.#ageMs(entry?.enqueuedAt) > Math.max(this.#staleMs * 4, 120000)
  }

  #ageMs(iso) {
    const at = Date.parse(iso ?? '')
    return Number.isFinite(at) ? Date.now() - at : this.#staleMs + 1
  }

  /**
   * 建议调用方过多久再看一次。
   * 持有者还活着时，它什么时候收尾无从得知，只能给一个探活间隔；
   * 已经不再续租了才有意义按剩余陈旧窗口算。那才是能夺的时刻。
   */
  #retryAfterMs(state) {
    const holder = state.holder
    if (holder === null) return 0
    if (hostAlive(holder.hostId) !== false) return 5000
    const left = Math.max(0, this.#staleMs - this.#ageMs(holder.heartbeatAt))
    return Math.max(1000, Math.min(left + 1000, 60000))
  }

  #busyError(outcome, waitedMs) {
    const holder = outcome.holder
    // 报「占了多久」比报进程标识有用：读报错的调用方要知道等不等得起
    const holds = holder === null ? '桌面正被另一个 Agent 占用' : holder.state === 'closing'
      ? (holder.closeReason === 'user'
        ? '桌面正被另一个 Agent 占用（用户在独立桌面里点了关闭，它正在收尾，等它收完就能进入）'
        : '桌面正被另一个 Agent 占用（它正在关闭，等它收完就能进）')
      : holder.state === 'open'
        ? `桌面正被另一个 Agent 占用（会话 #${holder.sessionId}，已占用 ${Math.round(this.#ageMs(holder.acquiredAt) / 1000)} 秒）`
        : `桌面正被另一个 Agent 占用（正在建会话，已占用 ${Math.round(this.#ageMs(holder.acquiredAt) / 1000)} 秒）`
    // 持有者已经不在时，说「它会让位」是假话：要靠调用方回收
    const alive = holder === null ? null : hostAlive(holder.hostId)
    // 持有者可主动让位，这比仅查看距离后备超时还有多久更有用：后者是十五分钟的量级
    const yielding = alive !== false && holder !== null && holder.state !== 'closing' && Number(holder.yieldMs) > 0
    const yields = yielding ? `；它闲置超过 ${Math.round(holder.yieldMs / 1000)} 秒会主动让位` : ''
    const eta = !yielding && alive !== false && holder !== null && holder.state !== 'closing' && Number.isFinite(holder.etaMs)
      ? `；一直没有用户使用的话，最长还要 ${Math.round(holder.etaMs / 1000)} 秒自动释放`
      : ''
    const gone = alive === false ? '；持有者的进程已经不在了，下一次尝试会先收掉它留下的桌面' : ''
    // 等过的调用方和没等过的调用方要说清两件事：我确实排过队、队还没轮到我就到期了
    const waited = waitedMs > 0
      ? `；等了 ${Math.round(waitedMs / 1000)} 秒没轮到（当时排第 ${Math.max(1, outcome.position ?? 1)} 位），已经从队列里退出`
      : ''
    const error = new Error(
      `${holds}${yields}${eta}${gone}${waited}；同一时刻只允许一个 Agent 操作子会话。`
      + '别在原地反复重试：先去做不需要桌面的部分，回头再 open；确实要等就带 waitMs 排队。'
      + '也可以改用主桌面（desktop:"main"）',
    )
    error.code = 'desktop_busy'
    error.details = {
      stale: outcome.stale === true,
      position: outcome.position,
      retryAfterMs: outcome.retryAfterMs,
      etaMs: holder !== null && Number.isFinite(holder.etaMs) ? holder.etaMs : undefined,
      holder: holder === null ? undefined : {
        owner: holder.owner,
        ownerName: holder.ownerName,
        hostId: holder.hostId,
        hostSessionId: holder.hostSessionId,
        state: holder.state,
        sessionId: holder.sessionId,
        ageMs: this.#ageMs(holder.acquiredAt),
        // 回收过期租约要凭它去 reclaim：报错不带令牌，调用方就只剩干等
        token: holder.token,
      },
    }
    return error
  }

  #lostError(state, token) {
    // 表里已经没有持有者：桌面对谁都不在了（被关掉、被系统注销），不是我被用户抢走
    if (state.holder === null) {
      const error = new Error('租约已经不在了：桌面被关掉或被系统注销，继续操作没有落点')
      error.code = 'desktop_lost'
      error.details = { generation: state.generation, token }
      return error
    }
    const error = new Error(
      `租约换了持有者（现在是 ${state.holder.owner}），当前会话不再归属本进程；`
      + '继续发指令会落到其他会话的桌面上',
    )
    error.code = 'desktop_reopened'
    error.details = { generation: state.generation, token, holder: { owner: state.holder.owner, hostId: state.holder.hostId } }
    return error
  }

  async #read() {
    try {
      return parseState(await readFile(this.#file, 'utf8'))
    } catch {
      return emptyState()
    }
  }

  /**
   * 写盘走 tmp + rename：读的一方要么看到旧表，要么看到新表，不会看到半截。
   * Windows 上目标文件正被另一个进程读时 rename 会回 EPERM/EBUSY（杀软扫描同理），
   * 退让成直接覆盖就会让读方看到半截。那等于「表里没有持有者」，两个宿主会同时认为桌面是空的。
   * 所以这里只重试，重试完仍失败就报错让调用方退回去，不改写这份记录的原子性。
   */
  async #write(state) {
    await mkdir(this.#dir, { recursive: true })
    const text = JSON.stringify(state)
    await writeFile(this.#tmpFile, text, 'utf8')
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(this.#tmpFile, this.#file)
        return
      } catch (error) {
        const busy = error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES'
        if (!busy || attempt >= 9) {
          await rm(this.#tmpFile, { force: true }).catch(() => {})
          const failure = new Error(`租约状态写不进去（${error?.code ?? error?.message}）：有进程正在读这份文件`)
          failure.code = 'desktop_busy'
          failure.details = { retryAfterMs: 1000 }
          throw failure
        }
        await sleep(20 * (attempt + 1))
      }
    }
  }

  /**
   * 弱锁：fs.open(..., 'wx') 在 Windows 上是 CREATE_NEW，抢不到就 EEXIST。
   * 持有者崩在临界区里会留下锁文件，所以超过 lockStaleMs 就当陈旧删掉。
   * 锁只是让读改写不互相踩，最终互斥仍由 Windows 的名额提供，丢一次不致命。
   */
  async #withLock(fn) {
    await mkdir(this.#dir, { recursive: true })
    const retries = 20
    let lastCode
    for (let attempt = 0; attempt < retries; attempt += 1) {
      let handle
      try {
        handle = await open(this.#lockFile, 'wx')
      } catch (error) {
        if (!isLockBusy(error?.code)) throw error
        lastCode = error.code
        if (error.code === 'EEXIST' && await this.#lockStale() && await this.#reapStaleLock()) continue
        await sleep(50)
        continue
      }
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }))
      } catch { /* 锁文件内容只用于判陈旧，写不进去不影响互斥 */ }
      try {
        return await fn()
      } finally {
        await handle.close().catch(() => {})
        await rm(this.#lockFile, { force: true }).catch(() => {})
      }
    }
    const error = new Error(`租约锁一直被占着：另一个进程卡在临界区里（最近一次 ${lastCode ?? 'EEXIST'}）`)
    error.code = 'desktop_busy'
    error.details = { position: undefined, retryAfterMs: 1000 }
    throw error
  }

  async #reapStaleLock() {
    const gate = await acquireReclaimGate(this.#dir)
    if (gate === null) return false
    try {
      // 拿到闸后必须重判：等闸期间陈锁可能已经被别人换成了新锁
      if (!(await this.#lockStale())) return false
      await rm(this.#lockFile, { force: true }).catch(() => {})
      return true
    } finally {
      await new Promise((resolve) => { gate.close(resolve) })
    }
  }

  async #lockStale() {
    try {
      const text = await readFile(this.#lockFile, 'utf8')
      const at = Number(JSON.parse(text)?.at)
      if (Number.isFinite(at) && at > 0) return Date.now() - at > this.#lockStaleMs
    } catch { /* 内容还没写进来，或已被删掉 */ }
    // 内容不可读时按 mtime 判：刚建出来的锁不能算陈旧
    try {
      const info = await stat(this.#lockFile)
      return Date.now() - info.mtimeMs > this.#lockStaleMs
    } catch (error) {
      // 只有确认文件没了才算陈旧；读不到不等于可以删，删掉活锁会让两个进程同时进临界区
      return error?.code === 'ENOENT'
    }
  }
}
