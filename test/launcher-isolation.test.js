// 单元测试进程不连本机启动器：请求由 test-support/isolate-launcher.js 的假服务应答。
// 连真服务会在装载时抢安全桌面会话，把本机正在进行的 UAC helper 收掉。

import test from 'node:test'
import assert from 'node:assert/strict'
import { launcherPing, launcherRequest } from '../lib/launcher.js'

const skip = process.platform === 'win32' ? false : '启动器只有 Windows 版本'

test('启动器请求由假服务应答，管道名按进程隔离', { skip }, async () => {
  assert.match(process.env.PCWORK_LAUNCHER_PIPE, /^pcwork-launch-test-\d+$/)
  const reply = await launcherPing()
  assert.equal(reply.version, 'unit-test')
})

test('假服务报告安全桌面未活动，覆盖层不会挂上', { skip }, async () => {
  const status = await launcherRequest({ op: 'secure-status', token: 'unit-test' })
  assert.equal(status.active, false)
  assert.deepEqual(status.helpers, [])
})

test('假服务不假装拉起进程', { skip }, async () => {
  await assert.rejects(
    launcherRequest({ op: 'spawn-token', exe: 'pcwork-sidecar.exe' }),
    (error) => error.code === 'launcher_absent',
  )
})
