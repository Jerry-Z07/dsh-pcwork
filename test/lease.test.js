// 名额租约的判定表：谁先来、谁在等、心跳过期了能不能夺。
// 这些用例都跑在真实文件上（临时目录），因为要钉住的正是「两个进程各读一遍文件」
// 这件事本身：用内存桩测不出锁和 tmp+rename 的问题。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, utimes, writeFile, mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DesktopLease, HOST_OWNER, acquireReclaimGate, alivePipeOf, hostAlive, hostAliveExact, isLockBusy, judgeDesktopOwner, judgeStaleClaim, shouldYield } from '../lib/lease.js'
import { makeTempDir } from '../test-support/temp-dir.js'

const DEAD = `${hostname()}:999999:1`
const ELSEWHERE = `another-host:4242:1`

async function workspace(t) {
  return makeTempDir(t, 'pcwork-lease-')
}

function lease(dir, hostId, overrides = {}) {
  return new DesktopLease({ dir, hostId, staleMs: 30000, pollMs: 10, ...overrides })
}

/** 直接改表：模拟「持有者心跳停了」这种只能靠时间推移才出现的情形 */
async function ageHeartbeat(dir, ms) {
  const file = join(dir, 'desktop.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  state.holder.heartbeatAt = new Date(Date.now() - ms).toISOString()
  await writeFile(file, JSON.stringify(state), 'utf8')
}

async function moveHolderTo(dir, hostId, owner = 'ghost') {
  const file = join(dir, 'desktop.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  state.holder.hostId = hostId
  state.holder.owner = owner
  // 换了身份，原来那个进程的探活管道就不属于它了
  delete state.holder.alivePipe
  await writeFile(file, JSON.stringify(state), 'utf8')
}

/** 等一个条件成立：排队是轮询出来的，断言不能踩在固定睡眠上 */
async function until(probe, description, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await probe()) return
    if (Date.now() > deadline) throw new Error(`等到超时：${description}`)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
  }
}

test('拿不到租约时报 busy，并说得出谁占着、排第几', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'agent-a' })
  assert.equal(typeof held.token, 'string')

  const error = await b.take({ owner: 'agent-b' }).then(
    () => undefined,
    (err) => err,
  )
  assert.equal(error?.code, 'desktop_busy')
  assert.equal(error.details.holder.owner, 'agent-a')
  assert.equal(error.details.holder.state, 'claiming')
  assert.equal(error.details.position, 1)
  assert.equal(error.details.stale, false)
  // 报错要带持有者令牌：心跳过期时调用方靠它 reclaim，缺了就只能干等
  assert.equal(error.details.holder.token, held.token)
})

test('持有者心跳过期但进程还活着：只报证据，不夺', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'), { staleMs: 50 })
  const b = lease(dir, hostIdOf('b'), { staleMs: 50 })
  await a.take({ owner: 'agent-a' })
  await ageHeartbeat(dir, 500)

  const error = await b.take({ owner: 'agent-b' }).then(
    () => undefined,
    (err) => err,
  )
  assert.equal(error?.code, 'desktop_busy')
  assert.equal(error.details.stale, true)
  assert.equal(error.details.holder.owner, 'agent-a')
  // 过期直接抛，不在这里等：票要自己退掉，否则这张票会把后来的请求挡在门外
  assert.equal(error.details.position, 1)

  // 表没动：谁能夺要拿名额状态判，租约自己不放手
  const snapshot = await b.snapshot()
  assert.equal(snapshot.holder.owner, 'agent-a')
  assert.equal(snapshot.holderAlive, true)
  assert.equal(snapshot.queue.length, 0)
})

test('持有者进程死了：报错带令牌，能凭它收掉空壳', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'), { staleMs: 50 })
  const b = lease(dir, hostIdOf('b'), { staleMs: 50 })
  const held = await a.take({ owner: 'agent-a' })
  await ageHeartbeat(dir, 500)
  await moveHolderTo(dir, DEAD)

  const error = await b.take({ owner: 'agent-b' }).then(
    () => undefined,
    (err) => err,
  )
  assert.equal(error?.code, 'desktop_busy')
  assert.equal(error.details.stale, true)
  assert.equal(error.details.holder.token, held.token)
  // 报「它会主动让位」对死掉的进程是假话：该说清要靠回收
  assert.doesNotMatch(error.message, /它闲置超过/)
  assert.match(error.message, /进程已经不在了/)
  assert.equal((await b.snapshot()).queue.length, 0)

  assert.equal((await b.reclaim({ token: error.details.holder.token })).released, true)
  assert.equal(typeof (await b.take({ owner: 'agent-b' })).token, 'string')
})

test('持有者进程已死的空壳可以收回，下一次接管让旧持有者的版号过期', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'), { staleMs: 50 })
  const b = lease(dir, hostIdOf('b'), { staleMs: 50 })
  const held = await a.take({ owner: 'agent-a' })
  await ageHeartbeat(dir, 500)
  await moveHolderTo(dir, DEAD)

  const snapshot = await b.snapshot()
  assert.equal(snapshot.stale, true)
  assert.equal(snapshot.holderAlive, false)

  const reclaimed = await b.reclaim({ token: held.token })
  assert.equal(reclaimed.released, true)
  // 收回本身不动版号：版号数的是换手次数，下一次 take 才加一
  assert.equal(reclaimed.generation, held.generation)

  const taken = await b.take({ owner: 'agent-b' })
  assert.equal(taken.generation, reclaimed.generation + 1)
  assert.notEqual(taken.token, held.token)
})

test('正常交接也算换手：每次拿到租约版号加一', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))

  const first = await a.take({ owner: 'agent-a' })
  assert.equal(await a.release({ token: first.token }), true)

  const second = await b.take({ owner: 'agent-b' })
  assert.equal(second.generation, first.generation + 1)
  assert.equal(await b.release({ token: second.token }), true)

  const third = await a.take({ owner: 'agent-a' })
  assert.equal(third.generation, second.generation + 1)
})

test('token 对不上就报 lost / reopened，绝不误放其他 Agent 的租约', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'agent-a' })

  assert.equal(await a.release({ token: 'bogus' }), false)
  await assert.rejects(() => a.touch({ token: 'bogus' }), { code: 'desktop_reopened' })
  await ageHeartbeat(dir, 60000)
  await b.reclaim({ token: held.token })
  const byOther = await b.take({ owner: 'agent-b' })
  assert.equal(typeof byOther.token, 'string')

  // 表里已经有其他持有者：这不是「桌面没了」，是「我被挤走了」
  await assert.rejects(() => a.touch({ token: held.token }), { code: 'desktop_reopened' })
  // 自己放租约成功之后，再续租就是找不到租约
  assert.equal(await b.release({ token: byOther.token }), true)
  await assert.rejects(() => b.touch({ token: byOther.token }), { code: 'desktop_lost' })
})

test('租约记得住是哪个对话开的，转手后跟着换', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'host', hostSessionId: 'conv-a' })
  assert.equal((await a.snapshot()).holder.hostSessionId, 'conv-a')

  // 面板开的桌面被 Agent 认领：对话号跟着认领方走
  await a.touch({ token: held.token, owner: 'agent-a', ownerName: 'agent-a/reviewer', hostSessionId: 'conv-b' })
  let snapshot = await a.snapshot()
  assert.equal(snapshot.holder.owner, 'agent-a')
  assert.equal(snapshot.holder.ownerName, 'agent-a/reviewer')
  assert.equal(snapshot.holder.hostSessionId, 'conv-b')

  // 换状态与子会话号不能把这些字段洗掉
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pcwork-7' })
  snapshot = await a.snapshot()
  assert.equal(snapshot.holder.hostSessionId, 'conv-b')
  assert.equal(snapshot.holder.sessionId, 7)

  // 别的宿主撞上来时，报错里带得出是哪个对话占着
  await ageHeartbeat(dir, 60000)
  const error = await b.take({ owner: 'agent-b' }).catch((thrown) => thrown)
  assert.equal(error.code, 'desktop_busy')
  assert.equal(error.details.holder.hostSessionId, 'conv-b')
  assert.equal(error.details.holder.ownerName, 'agent-a/reviewer')
})

test('状态文件半截时按空表处理，不会被一份坏文件卡死', async (t) => {
  const dir = await workspace(t)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'desktop.json'), '{"generation":3,"holder":{"owner":"agent-a"', 'utf8')

  const a = lease(dir, hostIdOf('a'))
  const snapshot = await a.snapshot()
  assert.equal(snapshot.holder, null)
  assert.equal(snapshot.generation, 0)
  const held = await a.take({ owner: 'agent-a' })
  assert.equal(typeof held.token, 'string')
})

test('临界区里崩掉留下的陈锁会被清掉，后来的照样能取', async (t) => {
  const dir = await workspace(t)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'desktop.lock'), JSON.stringify({ pid: 999999, at: Date.now() - 60000 }), 'utf8')

  const a = lease(dir, hostIdOf('a'), { lockStaleMs: 5000 })
  const held = await a.take({ owner: 'agent-a' })
  assert.equal(typeof held.token, 'string')
  // 锁用完了：没有残留，否则下一次 take 会等 20 轮
  const again = await lease(dir, hostIdOf('a2')).take({ owner: 'agent-a2' }).then(
    () => undefined,
    (err) => err,
  )
  assert.equal(again?.code, 'desktop_busy')
})

test('同一个租约目录的陈锁回收闸只放一个进程进去', async (t) => {
  let held
  const dir = await makeTempDir(t, 'pcwork-lease-', {
    beforeCleanup: async () => {
      if (held?.listening) await new Promise((resolve) => held.close(resolve))
    },
  })
  const gates = await Promise.all([acquireReclaimGate(dir), acquireReclaimGate(dir), acquireReclaimGate(dir)])
  held = gates.find((gate) => gate !== null)
  assert.equal(gates.filter((gate) => gate !== null).length, 1)

  await new Promise((resolve) => { held.close(resolve) })
  const next = await acquireReclaimGate(dir)
  assert.notEqual(next, null)
  await new Promise((resolve) => { next.close(resolve) })
})

test('多个请求同时回收陈旧锁时，只有一个能拿到租约', async (t) => {
  let contenders = []
  const dir = await makeTempDir(t, 'pcwork-lease-', {
    beforeCleanup: async () => { await Promise.all(contenders.map((item) => item.close())) },
  })
  await writeFile(join(dir, 'desktop.lock'), JSON.stringify({ pid: 999999, at: Date.now() - 60000 }), 'utf8')
  contenders = Array.from({ length: 6 }, (_, index) => lease(dir, hostIdOf(`race-${index}`)))

  const results = await Promise.allSettled(contenders.map((item, index) => item.take({ owner: `agent-${index}` })))
  const winners = results
    .map((result, index) => result.status === 'fulfilled' ? { index, value: result.value } : null)
    .filter((winner) => winner !== null)
  assert.equal(winners.length, 1)
  for (const result of results) {
    if (result.status === 'rejected') assert.equal(result.reason?.code, 'desktop_busy')
  }

  const state = JSON.parse(await readFile(join(dir, 'desktop.json'), 'utf8'))
  assert.equal(state.generation, 1)
  assert.equal(state.holder.owner, `agent-${winners[0].index}`)
  assert.equal(state.holder.token, winners[0].value.token)
  assert.equal(state.queue.length, 0)
})

test('排队有上限，满了就直说排不下，不无限膨胀', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'), { queueMax: 1 })
  const c = lease(dir, hostIdOf('c'), { queueMax: 1 })
  await a.take({ owner: 'agent-a' })

  const waiting = b.take({ owner: 'agent-b', waitMs: 1200 }).catch((err) => err)
  await until(async () => (await a.snapshot()).waiting === 1, 'agent-b 排进队列')
  await assert.rejects(() => c.take({ owner: 'agent-c', waitMs: 400 }), { code: 'desktop_queue_full' })

  const gaveUp = await waiting
  assert.equal(gaveUp.code, 'desktop_busy')
  // 放弃之后票要收回，否则下一个等待的请求会被排在已经消失的请求后面
  const snapshot = await a.snapshot()
  assert.equal(snapshot.waiting, 0)
})

test('锁文件内容坏掉又放旧了，按陈旧处理，不会一直卡住', async (t) => {
  const dir = await workspace(t)
  const lockFile = join(dir, 'desktop.lock')
  // 崩在写内容之前留下的锁：内容解析不出时间，只能看 mtime
  await writeFile(lockFile, 'not json', 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockFile, old, old)

  const a = lease(dir, hostIdOf('a'), { lockStaleMs: 5000 })
  const held = await a.take({ owner: 'agent-a' })
  assert.equal(typeof held.token, 'string')
})

test('抢锁遇到访问拒绝也按忙重试', () => {
  // 锁文件被删除挂起、被杀软临时占用时 Windows 给的是 EPERM/EACCES，和 EEXIST 一样只是这一轮没抢到
  for (const code of ['EEXIST', 'EPERM', 'EACCES', 'EBUSY']) assert.equal(isLockBusy(code), true, code)
  for (const code of ['ENOENT', 'EISDIR', undefined]) assert.equal(isLockBusy(code), false, String(code))
})

test('释放之后按 FIFO 交给队首，不靠谁先抢到锁', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'), { pollMs: 15 })
  const c = lease(dir, hostIdOf('c'), { pollMs: 15 })
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pipe-a' })

  const order = []
  const bWait = b.take({ owner: 'agent-b', waitMs: 3000 }).then((value) => {
    order.push('b')
    return value
  })
  await new Promise((resolve) => { setTimeout(resolve, 40) })
  const cWait = c.take({ owner: 'agent-c', waitMs: 3000 }).then((value) => {
    order.push('c')
    return value
  })
  await until(async () => (await a.snapshot()).waiting === 2, '两个等桌面的都排进队列')
  // 面板要显示「谁在等」，所以快照里得带出队列表本身，而不只是等待数量
  assert.deepEqual((await a.snapshot()).queue.map((entry) => entry.owner), ['agent-b', 'agent-c'])

  assert.equal(await a.release({ token: held.token }), true)
  const bGot = await bWait
  assert.deepEqual(order, ['b'])
  // 队首获取到之后立刻调 promote：名额查完、会话建好之前，桌面已经算有主
  await b.promote({ token: bGot.token, sessionId: 8, helperId: 'pipe-b' })
  const projected = await b.snapshot()
  assert.equal(projected.holder.state, 'open')
  assert.equal(projected.holder.sessionId, 8)
  assert.equal(projected.waiting, 1)

  assert.equal(await b.release({ token: bGot.token }), true)
  await cWait
  assert.deepEqual(order, ['b', 'c'])
})

test('跨机持有者读不到进程表时按活着算，宁可排队也不注销其他会话', () => {
  assert.equal(hostAlive(ELSEWHERE), null)
  assert.equal(hostAlive(DEAD), false)
  assert.equal(hostAlive(hostIdOf('self')), true)
})

test('探活看管道：持有者关掉管道就算不在了，pid 被别的进程复用也骗不过去', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const held = await a.take({ owner: 'agent-a' })
  assert.equal(typeof held.token, 'string')

  // 持有者记录里带上了自己的管道名，探活方不必去猜
  const state = JSON.parse(await readFile(join(dir, 'desktop.json'), 'utf8'))
  assert.equal(state.holder.alivePipe, alivePipeOf(a.hostId))
  assert.equal(await hostAliveExact(a.hostId, state.holder.alivePipe), true)

  await a.close()
  // pid 还活着（就是本进程），只有管道没了
  assert.equal(hostAlive(a.hostId), true)
  assert.equal(await hostAliveExact(a.hostId, state.holder.alivePipe), false)
})

test('探活管道建不起来时不写管道名，活着的持有者不会被判死', async (t) => {
  if (process.platform !== 'win32') return t.skip('命名管道只在 Windows 上')
  let blocker
  const dir = await makeTempDir(t, 'pcwork-lease-', {
    beforeCleanup: async () => {
      if (blocker?.listening) await new Promise((resolve) => blocker.close(resolve))
    },
  })
  const ownerHostId = hostIdOf('pipe-conflict')
  const pipe = alivePipeOf(ownerHostId)
  blocker = createServer((socket) => { socket.destroy() })
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(pipe, resolve)
  })
  const a = lease(dir, ownerHostId)
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pcwork-helper-7' })
  const state = JSON.parse(await readFile(join(dir, 'desktop.json'), 'utf8'))
  assert.equal(state.holder.alivePipe, undefined, '监听失败后不能记录无法连接的管道')

  await new Promise((resolve) => { blocker.close(() => resolve()) })
  const snapshot = await lease(dir, hostIdOf('observer')).snapshot()
  assert.equal(snapshot.holderAlive, true)
  assert.equal(judgeStaleClaim({ holder: snapshot.holder, alive: snapshot.holderAlive, slotId: 7 }), 'hold')
})

test('持有者进程留下的空壳：管道没了就判成死进程，会话号对得上就能收回', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'), { staleMs: 50 })
  const b = lease(dir, hostIdOf('b'), { staleMs: 50 })
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'p' })
  await ageHeartbeat(dir, 500)
  await a.close()

  const holder = (await b.snapshot()).holder
  const alive = await hostAliveExact(holder.hostId, holder.alivePipe)
  assert.equal(alive, false)
  assert.equal(judgeStaleClaim({ holder, alive, slotId: 7 }), 'zombie')

  assert.equal((await b.reclaim({ token: holder.token })).released, true)
  assert.equal(typeof (await b.take({ owner: 'agent-b' })).token, 'string')
})

test('旧版本写的租约没有管道记录，退回看 pid', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  await a.take({ owner: 'agent-a' })
  const file = join(dir, 'desktop.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  delete state.holder.alivePipe
  await writeFile(file, JSON.stringify(state), 'utf8')

  assert.equal(state.holder.alivePipe, undefined)
  assert.equal(await hostAliveExact(state.holder.hostId, state.holder.alivePipe), true)
})

test('持有者的 pid 被别的进程复用时，管道判定它已经不在', async (t) => {
  if (process.platform !== 'win32') return t.skip('命名管道只在 Windows 上')
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'), { staleMs: 50 })
  await a.take({ owner: 'agent-a' })
  await a.promote({ token: (await a.snapshot()).holder.token, sessionId: 7, helperId: 'p' })
  await ageHeartbeat(dir, 500)
  await a.close()

  // 换成一个真实存在但不属于本用户的 pid：kill 回 EPERM，只看 pid 会判成「活着」
  const file = join(dir, 'desktop.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  state.holder.hostId = `${hostname()}:4:0`
  await writeFile(file, JSON.stringify(state), 'utf8')

  assert.equal(hostAlive(state.holder.hostId), true)
  assert.equal(await hostAliveExact(state.holder.hostId, state.holder.alivePipe), false)
  assert.equal(judgeStaleClaim({ holder: state.holder, alive: false, slotId: 7 }), 'zombie')
})

test('心跳过期的四路判定：只有空名额与死进程的自家会话才收', () => {
  const holder = { owner: 'a', sessionId: 7 }
  // 名额空了：表里只是空壳，谁都能清
  assert.equal(judgeStaleClaim({ holder, alive: true, slotId: 0 }), 'empty')
  // 名额正是它的、进程已死：先注销会话再收租约
  assert.equal(judgeStaleClaim({ holder, alive: false, slotId: 7 }), 'zombie')
  // 进程还活着：可能是卡住或在跑长命令，不夺
  assert.equal(judgeStaleClaim({ holder, alive: true, slotId: 7 }), 'hold')
  // 跨机读不到进程表：按活着算
  assert.equal(judgeStaleClaim({ holder, alive: null, slotId: 7 }), 'hold')
  // 进程死了但名额上是其他会话的会话号：那是外部程序，不能用它的号去注销
  assert.equal(judgeStaleClaim({ holder, alive: false, slotId: 9 }), 'hold')
  // 还没走到 promote：租约上的 sessionId 是 0，对不上任何真实会话
  assert.equal(judgeStaleClaim({ holder: { owner: 'a', sessionId: 0 }, alive: false, slotId: 9 }), 'hold')
})

test('桌面归属：同一个 Agent 放行，面板开的桌面等第一个动手的 Agent 认领，别的 Agent 挡住', () => {
  assert.equal(judgeDesktopOwner({ owner: 'agent-a', actor: 'agent-a' }), 'allow')
  // 宿主内部路径（空闲回收、dispose）不算越界
  assert.equal(judgeDesktopOwner({ owner: 'agent-a', actor: undefined }), 'allow')
  // 面板开的桌面没有 Agent 身份：第一个执行操作者获得归属
  assert.equal(judgeDesktopOwner({ owner: HOST_OWNER, actor: 'agent-a' }), 'adopt')
  assert.equal(judgeDesktopOwner({ owner: HOST_OWNER, actor: HOST_OWNER }), 'allow')
  // 已经有 Agent 的桌面不转手
  assert.equal(judgeDesktopOwner({ owner: 'agent-a', actor: 'agent-b' }), 'deny')
  assert.equal(judgeDesktopOwner({ owner: 'agent-a', actor: HOST_OWNER }), 'deny')
})

test('续租能把持有者改成认领它的 Agent：别的宿主报 busy 时说得对是谁', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: HOST_OWNER })
  await a.promote({ token: held.token, sessionId: 6, helperId: 'p' })
  await a.touch({ token: held.token, owner: 'agent-a' })

  const error = await b.take({ owner: 'agent-b' }).then(() => undefined, (err) => err)
  assert.equal(error.code, 'desktop_busy')
  assert.equal(error.details.holder.owner, 'agent-a')
})

function hostIdOf(tag) {
  // 同一台机器上的不同宿主：pid 用真实 pid，启动时刻用 tag 的哈希错开，互相视为「活」
  const offset = [...tag].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)
  return `${hostname()}:${process.pid}:${Date.now() - offset * 1000}`
}

test('续租时带上自动释放倒计时，排队的请求据此判断值不值得等', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 6, helperId: 'p' })
  await a.touch({ token: held.token, etaMs: 720000 })

  const busy = async () => b.take({ owner: 'agent-b' }).then(
    () => undefined,
    (err) => err,
  )
  const error = await busy()
  assert.equal(error?.code, 'desktop_busy')
  assert.equal(error.details.etaMs, 720000)
  assert.match(error.message, /最长还要 720 秒/)
  // 没打算等的请求不该被告知「等了 0 秒」
  assert.doesNotMatch(error.message, /等了/)

  // 持有者说了自己的让位阈值之后，报的是这个数，比十五分钟的后备超时更有用
  await a.touch({ token: held.token, etaMs: 720000, yieldMs: 60000 })
  const after = await busy()
  assert.match(after.message, /闲置超过 60 秒会主动让位/)
  assert.doesNotMatch(after.message, /最长还要/)
  // 说不清楚就会催出「原地重试」这一种浪费时间的做法
  assert.match(after.message, /别在原地反复重试/)
})

test('让位判据：有请求在等、闲置够久、手上没活在跑，三条同时成立才放手', () => {
  const base = { idleMs: 90000, waiting: 1, open: true, thresholdMs: 60000, inflight: 0 }
  assert.equal(shouldYield(base), true)
  // 没有请求排队：闲置再久也不必让
  assert.equal(shouldYield({ ...base, waiting: 0 }), false)
  // 还在动：宿主刚有事件
  assert.equal(shouldYield({ ...base, idleMs: 1000 }), false)
  // 工具在途：命令跑着的时候没有新事件，闲置时间照涨，但收掉会掐断它
  assert.equal(shouldYield({ ...base, inflight: 1 }), false)
  // 会话没开
  assert.equal(shouldYield({ ...base, open: false }), false)
  // 配置成 0 就是关掉让位
  assert.equal(shouldYield({ ...base, thresholdMs: 0 }), false)
})

test('放租约时留下生卒记录：接下来的持有者知道程序是被用户关掉的', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 7, helperId: 'pcwork-helper-7' })
  await a.release({ token: held.token, closedBy: 'user' })

  const snapshot = await b.snapshot()
  assert.equal(snapshot.holder, null)
  assert.equal(snapshot.lastClose.by, 'user')
  assert.equal(snapshot.lastClose.owner, 'agent-a')
  assert.equal(snapshot.lastClose.sessionId, 7)
})

test('收尾理由写进租约：用户关的时候，门外的请求看得出不是例行让位', async (t) => {
  const dir = await workspace(t)
  const a = lease(dir, hostIdOf('a'))
  const b = lease(dir, hostIdOf('b'))
  const held = await a.take({ owner: 'agent-a' })
  await a.promote({ token: held.token, sessionId: 3, helperId: 'p', state: 'closing', reason: 'user' })

  const error = await b.take({ owner: 'agent-b' }).then(
    () => undefined,
    (err) => err,
  )
  assert.equal(error?.code, 'desktop_busy')
  assert.match(error.message, /用户在独立桌面里点了关闭/)
  // 例行让位的收尾不该冒充「用户点的」
  assert.doesNotMatch(error.message, /它正在关闭，等它收完就能进/)
})
