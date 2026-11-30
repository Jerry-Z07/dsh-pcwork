// 会话闸门是纯函数：目标会话等于宿主会话、宿主会话未知、启动器报回的会话与请求不一致，都必须拒绝。
// 放行的情况一并钉住，避免闸门把正常的子会话投递也拦掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { assertChildSession, assertSpawnedSession, SESSION_GUARD_CODES } from '../lib/desktop-guard.js'

test('目标会话就是用户桌面会话：拒绝', () => {
  assert.throws(
    () => assertChildSession({ session: 1, hostSession: 1, action: '提权执行' }),
    (error) => error.code === 'session_is_host_desktop' && /避免动作落到主桌面/.test(error.message),
  )
})

test('宿主会话未知：同样拒绝，不放行', () => {
  assert.throws(
    () => assertChildSession({ session: 19, hostSession: undefined, action: '提权执行' }),
    (error) => error.code === 'host_session_unknown',
  )
})

test('子会话放行并回会话号', () => {
  assert.equal(assertChildSession({ session: 19, hostSession: 1, action: '提权执行' }), 19)
})

test('启动器报回的会话与请求不一致：拒绝', () => {
  assert.throws(
    () => assertSpawnedSession({ requested: 19, actual: 1, action: '投递程序' }),
    (error) => error.code === 'spawn_session_mismatch' && /会话 1（请求 19）/.test(error.message),
  )
})

test('启动器没报会话号：按失败处理', () => {
  assert.throws(
    () => assertSpawnedSession({ requested: 19, actual: undefined, action: '投递程序' }),
    (error) => error.code === 'spawn_session_unknown',
  )
})

test('启动器报回一致：放行', () => {
  assert.equal(assertSpawnedSession({ requested: 19, actual: 19, action: '投递程序' }), 19)
})

test('闸门抛出的每个码都在不可降级的集合里', () => {
  const codes = new Set()
  const probes = [
    [assertChildSession, { session: 1, hostSession: 1, action: '提权执行' }],
    [assertChildSession, { session: 19, hostSession: undefined, action: '提权执行' }],
    [assertSpawnedSession, { requested: 19, actual: 1, action: '投递程序' }],
    [assertSpawnedSession, { requested: 19, actual: undefined, action: '投递程序' }],
  ]
  for (const [fn, params] of probes) {
    try {
      fn(params)
    } catch (error) {
      codes.add(error.code)
    }
  }
  assert.deepEqual([...codes].sort(), [...SESSION_GUARD_CODES].sort())
})
