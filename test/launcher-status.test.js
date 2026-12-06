// 启动器不可用时的那句报错：先把 `--status` 的键值解析出来，再按真实状态给下一步。
// 两种文本都是本机实测输出（2026-11-25 服务崩成 STOPPED / 1067 的那次）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { installFailure, launcherExePath, launcherUnavailableMessage, parseStatus } from '../lib/launcher.js'

const STOPPED_STATUS = [
  'version=1.1.0',
  'installed=true',
  'service_state=STATE              : 1  STOPPED ',
  '        WIN32_EXIT_CODE    : 1067  (0x42b)',
  'exe=C:\\ProgramData\\PCWork\\bin\\pcwork-launch.exe (present)',
  'config={"version":"1.1.0","userSid":"S-1-5-21-0","pipe":"pcwork-launch","installedAt":"2026-11-20T16:59:50"}',
  'dumps=off',
  'pipe=error: connect failed: 2 (系统找不到指定的文件。)',
  'status: NOT USABLE',
  '',
].join('\r\n')

const USABLE_STATUS = [
  'version=1.1.0',
  'installed=true',
  'service_state=STATE              : 4  RUNNING ',
  'exe=C:\\ProgramData\\PCWork\\bin\\pcwork-launch.exe (present)',
  'config={"version":"1.1.0","userSid":"S-1-5-21-0","pipe":"pcwork-launch","installedAt":"2026-11-20T16:59:50"}',
  'dumps=on dir=C:\\ProgramData\\PCWork\\dumps',
  'pipe={"ok":true,"version":"1.1.0","pid":4242,"session":1,"caps":["spawn","activate","spawn-token"]}',
  'status: USABLE',
  '',
].join('\r\n')

const ABSENT_STATUS = [
  'version=1.1.0',
  'installed=false',
  'service_state=ABSENT',
  'exe=C:\\ProgramData\\PCWork\\bin\\pcwork-launch.exe (missing)',
  'config=absent',
  'dumps=off',
  'pipe=error: connect failed: 2 (系统找不到指定的文件。)',
  'status: NOT USABLE',
  '',
].join('\r\n')

/** 复刻 launcherRequest 在重试用尽后抛出的那个错误。 */
function noAnswerError() {
  const error = new Error('启动器服务没有应答（没装、已停止，或正忙于别的请求）')
  error.code = 'launcher_not_installed'
  error.cause = '启动器管道暂时连不上：ENOENT'
  return error
}

test('服务停着时能从 --status 文本里读出状态与退出码', () => {
  const status = parseStatus(STOPPED_STATUS)
  assert.equal(status.usable, false)
  assert.equal(status.installed, true)
  assert.equal(status.version, '1.1.0')
  assert.equal(status.serviceState, 'STATE : 1 STOPPED')
  assert.equal(status.exitCode, 1067)
})

test('服务可用时不带退出码，且判定为 usable', () => {
  const status = parseStatus(USABLE_STATUS)
  assert.equal(status.usable, true)
  assert.equal(status.installed, true)
  assert.equal(status.exitCode, undefined)
})

test('--status 带出崩溃转储配置，旧版本没有这一行时为 undefined', () => {
  assert.equal(parseStatus(USABLE_STATUS).dumps, 'on dir=C:\\ProgramData\\PCWork\\dumps')
  assert.equal(parseStatus(STOPPED_STATUS).dumps, 'off')
  assert.equal(parseStatus(ABSENT_STATUS).dumps, 'off')
  assert.equal(parseStatus('version=1.1.0\r\nstatus: USABLE\r\n').dumps, undefined)
})

test('服务已停止时报「已停止」并给 --repair，不再说没安装', () => {
  const message = launcherUnavailableMessage(noAnswerError(), parseStatus(STOPPED_STATUS))
  assert.match(message, /已停止/)
  assert.match(message, /1067/)
  assert.ok(message.includes('--repair'))
  assert.ok(message.includes(launcherExePath()))
  assert.doesNotMatch(message, /未安装/)
})

test('没装过时报「未安装」并给 --install', () => {
  const message = launcherUnavailableMessage(noAnswerError(), parseStatus(ABSENT_STATUS))
  assert.match(message, /未安装/)
  assert.ok(message.includes('--install'))
})

test('服务答话但能力列表缺 spawn 时报版本过旧', () => {
  const message = launcherUnavailableMessage(undefined, parseStatus(USABLE_STATUS))
  assert.match(message, /版本过旧/)
  assert.match(message, /spawn/)
  assert.ok(message.includes('--install'))
})

test('服务在跑而管道暂时不通时先让重试', () => {
  const message = launcherUnavailableMessage(noAnswerError(), parseStatus(USABLE_STATUS))
  assert.match(message, /管道暂时不通/)
  assert.match(message, /重试/)
})

test('读不到状态时退回通用说明，仍给出可执行命令', () => {
  const message = launcherUnavailableMessage(noAnswerError(), undefined)
  assert.match(message, /没有应答/)
  assert.ok(message.includes('--repair'))
})

test('更新卡在停服务时给专用错误码', () => {
  const stuck = installFailure({ ok: false, step: 'stop_service' }, '安装失败：任意文本')
  assert.equal(stuck.code, 'launcher_service_stuck')
  assert.equal(stuck.message, '启动器服务没有停下，更新没有完成')
  assert.equal(stuck.result.step, 'stop_service')

  const other = installFailure({ ok: false, step: 'copy_binary' }, '安装失败：磁盘满')
  assert.equal(other.code, 'launcher_install_failed')
  assert.equal(other.message, '安装失败：磁盘满')
  assert.equal(installFailure(undefined, '没有结果').code, 'launcher_install_failed')
})
