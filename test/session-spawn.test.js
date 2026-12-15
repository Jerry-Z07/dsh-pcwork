// 投递到子会话失败后要不要再等：登录没完时既可能一个候选进程都没有，也可能回 367，
// 这两种都得等到登录完成；其他失败重试也解决不了。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnTransient } from '../lib/session.js'

test('会话里还没有可借令牌的进程：当成暂时的，等登录完再投', () => {
  assert.equal(spawnTransient(0, undefined), true)
  assert.equal(spawnTransient(0, new Error('目标会话里没有可借令牌的进程')), true)
})

test('CreateProcessAsUser 回 367：登录没完，继续等', () => {
  assert.equal(spawnTransient(2, new Error('pcwork-launch: CreateProcessAsUser=367')), true)
  // 3670 不是 367，不要将其他错误误判为登录未完成
  assert.equal(spawnTransient(2, new Error('pcwork-launch: CreateProcessAsUser=3670')), false)
})

test('别的失败立刻报，重试解决不了', () => {
  assert.equal(spawnTransient(2, new Error('pcwork-launch: CreateProcessAsUser=5 拒绝访问')), false)
  assert.equal(spawnTransient(2, undefined), false)
})
