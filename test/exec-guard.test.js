// exec 高危命令预筛：只挡会结束 DSH 宿主、PCWork 自身进程、系统关键进程的命令与关机注销。
// 这里同时守着两侧：该挡的要挡下，别的命令一条都不能碰。
import test from 'node:test'
import assert from 'node:assert/strict'
import { assessExec, execBlockedPayload, protectedProcesses } from '../lib/exec-guard.js'
import { STAGED } from '../lib/native-stage.js'

function blocked(command) {
  const result = assessExec(command)
  assert.equal(result.blocked, true, `${command} 应该被挡下`)
  return result
}

function allowed(command) {
  const result = assessExec(command)
  assert.equal(result.blocked, false, `${command} 不该被挡下：${result.detail ?? ''}`)
}

test('关机与注销被挡下', () => {
  assert.equal(blocked('shutdown /s /t 0').category, 'shutdown')
  blocked('SHUTDOWN /R')
  blocked('shutdown -h')
  blocked('C:\\Windows\\System32\\shutdown.exe /r /f')
  blocked('Restart-Computer -Force')
  blocked('Stop-Computer')
  blocked('logoff')
})

test('只报告、撤销和中止的关机命令不挡', () => {
  allowed('shutdown /a')
  allowed('shutdown /?')
})

test('结束 DSH 宿主被挡下，回包里带宿主 pid', () => {
  const result = blocked('taskkill /IM node.exe /F')
  assert.equal(result.category, 'self')
  assert.equal(result.matched[0].pid, process.pid)
  blocked('taskkill /f /im "NODE.EXE"')
  blocked('taskkill /IM node*')
  blocked(`taskkill /PID ${process.pid}`)
  blocked('Stop-Process -Name node -Force')
  blocked(`Stop-Process -Id ${process.pid}`)
  blocked('pskill node')
})

test('结束 PCWork 与系统关键进程被挡下', () => {
  for (const image of STAGED) {
    const result = blocked(`taskkill /IM ${image}`)
    assert.equal(result.category, 'self', image)
    assert.equal(result.matched[0].image, image)
  }
  assert.equal(blocked('taskkill /IM pcwork-helper.exe').category, 'self')
  assert.equal(blocked('taskkill /IM lsass.exe').category, 'system')
  assert.equal(blocked('taskkill /IM winlogon.exe').category, 'system')
  assert.equal(blocked('Stop-Process -Name dwm').category, 'system')
})

test('结束别的进程不挡', () => {
  allowed('taskkill /IM notepad.exe')
  allowed('taskkill /PID 4321 /F')
  allowed('Stop-Process -Id 4321')
  allowed('pskill 4321')
  allowed('kill -9 4321')
})

test('过滤器写法与逗号分隔的名字一样判', () => {
  blocked('taskkill /FI "IMAGENAME eq node.exe" /F')
  blocked(`taskkill /fi "pid eq ${process.pid}"`)
  blocked('taskkill /FI "IMAGENAME eq lsass.exe"')
  blocked('Stop-Process -Name notepad,node')
  allowed('taskkill /FI "IMAGENAME eq notepad.exe"')
  allowed('taskkill /FI "PID gt 100" /F')
})

test('cmd 与 PowerShell 的包装层会被剥开', () => {
  blocked('cmd /d /s /c "taskkill /IM node.exe"')
  blocked('cmd /c shutdown /s')
  blocked('pwsh -NoProfile -Command "Stop-Process -Name node"')
  blocked("powershell -Command 'taskkill /IM lsass.exe'")
  blocked('call taskkill /IM node.exe')
  blocked('& "C:\\Windows\\System32\\shutdown.exe" /s')
})

test('提到命令的文本不算命中', () => {
  allowed('echo shutdown /s')
  allowed('echo "taskkill /IM node.exe"')
  allowed('dir C:\\Windows\\System32\\shutdown.exe')
  allowed('Get-Process node | Select-Object Id')
  allowed('Get-Process node | Where-Object { $_.Id -ne 1 }')
  allowed('start notepad.exe')
  allowed('node --version')
  allowed('')
  allowed(undefined)
})

test('被挡时的回包形状与正常结果一致', () => {
  const command = `taskkill /IM node.exe ${'x'.repeat(600)}`
  const payload = execBlockedPayload(command, assessExec(command))
  assert.equal(payload.ok, false)
  assert.equal(payload.reason, 'exec_blocked')
  assert.equal(payload.kind, 'blocked')
  assert.equal(payload.exitCode, -1)
  assert.equal(payload.stdout, '')
  assert.equal(payload.command.length, 500)
  assert.ok(payload.detail.length > 0)
  const host = payload.protected.find((item) => item.pid === process.pid)
  assert.ok(host, '受保护清单里要有 DSH 宿主')
  assert.equal(host.category, 'self')
})

test('受保护清单覆盖全部 PCWork 可执行文件', () => {
  const images = new Set(protectedProcesses().map((item) => item.image))
  for (const image of STAGED) assert.ok(images.has(image), image)
  assert.ok(images.has('pcwork-launch.exe'))
  assert.ok(images.has('lsass.exe'))
})
