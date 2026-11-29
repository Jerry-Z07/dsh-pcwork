// 会话侧的 exec 入口：参数校验与「会话没开」的失败要先于任何管道操作。
// 真正的命令执行依赖子会话与原生 helper，由 test:live 覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { SessionManager } from '../lib/session.js'
import { packageRoot } from '../test-support/harness.js'

process.env.PCWORK_NO_STAGE = '1'

function stubCtx() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: () => undefined,
  }
}

async function makeSessions(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-session-exec-'))
  const options = resolveOptions(new Config({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'exec-test',
  }))
  const sessions = new SessionManager(stubCtx(), options)
  t.after(async () => { await sessions.dispose?.().catch(() => {}) })
  return sessions
}

test('空命令在碰 helper 之前就按 exec_invalid 拒绝', async (t) => {
  const sessions = await makeSessions(t)
  for (const command of ['', '   ', '\n\t']) {
    await assert.rejects(
      sessions.exec({ command }, 'agent-a'),
      (error) => error.code === 'exec_invalid' && /exec 需要 command：传入要执行的命令行字符串/.test(error.message),
    )
  }
})

test('会话没开时 exec 报 helper_unavailable，不假装执行过', async (t) => {
  const sessions = await makeSessions(t)
  await assert.rejects(
    sessions.exec({ command: 'echo hi' }, 'agent-a'),
    (error) => error.code === 'helper_unavailable' && /helper 未连接/.test(error.message),
  )
})

test('后台参数不会绕过会话检查：没开桌面时 run_in_background 同样报错', async (t) => {
  const sessions = await makeSessions(t)
  await assert.rejects(
    sessions.exec({ command: 'ping -t 127.0.0.1', run_in_background: true }, 'agent-a'),
    (error) => error.code === 'helper_unavailable',
  )
})

test('elevated 在没有可用会话时报错，不静默降级成普通执行', async (t) => {
  const sessions = await makeSessions(t)
  await assert.rejects(
    sessions.exec({ command: 'whoami', elevated: true }, 'agent-a'),
    (error) => ['elevated_unavailable', 'helper_unavailable'].includes(error.code),
  )
})
