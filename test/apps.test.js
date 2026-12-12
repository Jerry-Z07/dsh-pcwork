// 应用发现：只测解析与匹配，不启动真实进程，也不依赖开始菜单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appKind, parseStartApps, resolveApp } from '../lib/apps.js'

const rows = [
  { Name: '记事本', AppID: 'C:\\Windows\\notepad.exe' },
  { Name: '计算器', AppID: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
  { Name: '服务', AppID: '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\services.msc' },
  { Name: '记事本', AppID: 'C:\\Windows\\notepad.exe' },
]

test('开始菜单清单去掉重复项并按名称排序', () => {
  const apps = parseStartApps(JSON.stringify(rows))
  assert.equal(apps.length, 3)
  assert.deepEqual(apps.map((item) => item.name), ['服务', '计算器', '记事本'])
  assert.deepEqual(apps.map((item) => item.kind), ['shell', 'uwp', 'exe'])
})

test('单个对象、空输出与坏 JSON 都不抛错', () => {
  assert.equal(parseStartApps(JSON.stringify(rows[0])).length, 1)
  assert.deepEqual(parseStartApps(''), [])
  assert.deepEqual(parseStartApps('not json'), [])
})

test('AppID 形状决定启动方式', () => {
  assert.equal(appKind('C:\\Windows\\notepad.exe'), 'exe')
  assert.equal(appKind('\\\\server\\share\\app.exe'), 'exe')
  assert.equal(appKind('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App'), 'uwp')
  assert.equal(appKind('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\services.msc'), 'shell')
})

test('按 AppID、精确名、子串的顺序匹配，多个不同 AppID 不猜', () => {
  const apps = parseStartApps(JSON.stringify(rows))
  assert.equal(resolveApp(apps, 'C:\\Windows\\notepad.exe').app.name, '记事本')
  assert.equal(resolveApp(apps, '计算器').app.kind, 'uwp')
  assert.equal(resolveApp(apps, '记事').app.name, '记事本')
  assert.equal(resolveApp(apps, '不存在').error, 'app_not_found')
  assert.equal(resolveApp(apps, '').error, 'app_required')

  const ambiguous = resolveApp([
    { name: '示例', appId: 'a!App', kind: 'uwp' },
    { name: '示例', appId: 'b!App', kind: 'uwp' },
  ], '示例')
  assert.equal(ambiguous.error, 'app_ambiguous')
  assert.equal(ambiguous.candidates.length, 2)
})
