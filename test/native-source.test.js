import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pngSize } from '../lib/preview-page.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const native = join(root, 'native')
const skipped = new Set(['winrt', 'third_party', 'tools', 'out'])

function sourceFiles(dir) {
  const files = []
  for (const name of readdirSync(dir)) {
    if (skipped.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path))
    else if (name.endsWith('.cs')) files.push(path)
  }
  return files
}

test('手写 C# 的 COM 接口都保留 ComImport 与 Guid 特性', () => {
  for (const file of sourceFiles(native)) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      if (!/^\s*(?:private|internal|public)?\s*interface\s+I[A-Za-z0-9_]+\s*$/.test(line)) return
      const attributes = lines.slice(Math.max(0, index - 6), index).join('\n')
      assert.match(attributes, /\[ComImport/, `${relative(root, file)}:${index + 1} 缺少 ComImport`)
      assert.match(attributes, /Guid\("/, `${relative(root, file)}:${index + 1} 缺少 Guid`)
    })
  }
})

test('侧车密码写入失败时返回凭据错误而不是继续连接', () => {
  const source = readFileSync(join(native, 'sidecar', 'Sidecar.Session.cs'), 'utf8')
  const match = source.match(/ClearTextPassword failed[\s\S]{0,500}?return 11;/)
  assert.ok(match, '密码写入失败的 catch 应提前返回')
  assert.match(match[0], /EmitError\("credential_unavailable"/)
})

test('安全桌面循环每轮重新绑定当前输入桌面', () => {
  const source = readFileSync(join(native, 'helper', 'Helper.SecureDesktop.cs'), 'utf8')
  assert.match(source, /while \(!File\.Exists\(Path\.Combine\(sessionDir, "stop"\)\)\)[\s\S]{0,400}?AttachSecureDesktopInput\(sessionDir\)/)
  assert.match(source, /\\"desktop\\":/)
})

test('粘贴命令有分发、实现与提权判断', () => {
  const main = readFileSync(join(native, 'helper', 'Helper.cs'), 'utf8')
  assert.match(main, /cmd == "paste"/)
  const clipboard = readFileSync(join(native, 'helper', 'Helper.Clipboard.cs'), 'utf8')
  assert.match(clipboard, /TryPaste/)
  const secure = readFileSync(join(native, 'helper', 'Helper.SecureDesktop.cs'), 'utf8')
  assert.match(secure, /cmd == "paste"/)
})

test('安装参数的帧率开关一路传到安装器，卸载时还原', () => {
  const main = readFileSync(join(native, 'launch', 'Launch.cs'), 'utf8')
  assert.match(main, /"--install"\) >= 0\) return Install\(Array\.IndexOf\(args, "--frame-rate-boost"\) >= 0\)/)
  const install = readFileSync(join(native, 'launch', 'Launch.Install.cs'), 'utf8')
  assert.match(install, /log\.SoftStep\("configure_frame_rate", \(\) => ConfigureFrameRate\(frameRateBoost, backup\)\)/)
  assert.match(install, /if \(key\.GetValue\(FrameRateValue\) != null\) return;/)
  assert.match(install, /bool frameRateRestored = RestoreFrameRate\(\);/)
})

test('指针主题资源的画布尺寸与热点契约一致', () => {
  const expected = {
    'agent-idle.png': [256, 256],
    'agent-idle-glow.png': [256, 256],
    'agent-drag.png': [256, 256],
    'agent-busy.png': [256, 256],
    'marker-idle.png': [384, 384],
    'marker-idle-glow.png': [384, 384],
    'marker-drag.png': [384, 384],
    'marker-busy.png': [384, 384],
  }
  for (const [name, size] of Object.entries(expected)) {
    const png = readFileSync(join(root, 'assets', 'agent-pointer', name))
    assert.deepEqual(pngSize(png), { width: size[0], height: size[1] }, name)
  }
})

test('观看端窗口过程不处理 WM_IME_NOTIFY', () => {
  // ImmSetCompositionWindow 与 ImmSetCandidateWindow 会同步回送 WM_IME_NOTIFY，
  // 在这个通知里再调 ApplyImePosition 就是无限递归，栈溢出直接打死进程。
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.doesNotMatch(source, /case WM_IME_NOTIFY/, '这个通知由组合窗与候选窗的 Set 调用回送，不能在里面重新定位')
})

test('观看端接收安全桌面状态与帧，退出后重连原帧通道', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.match(source, /line\[0\] == 'S'/, '解析桥的安全桌面状态行')
  assert.match(source, /line\[0\] == 'F'/, '解析桥的安全桌面帧行')
  const closed = source.match(/secure desktop closed[\s\S]{0,400}?CloseConnection\(\);/)
  assert.ok(closed, '安全桌面消失后断开原帧连接以补发关键帧组')
})

test('观看端未接管时不把鼠标移动发给桌面', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  const move = source.match(/case WM_MOUSEMOVE:[\s\S]{0,400}?return 0;/)
  assert.ok(move, '窗口过程应处理 WM_MOUSEMOVE')
  assert.match(move[0], /control != (?:Viewer::)?ControlState::User/, '控制权不在用户手里时直接返回，不记录待投递位置')
  const step = source.match(/if \(pendingMoveX >= 0\)[\s\S]{0,240}?pendingMoveX = -1;/)
  assert.ok(step, '主循环应投递待发的鼠标位置')
  assert.match(step[0], /control == (?:Viewer::)?ControlState::User/, '投递前应再确认控制权在用户手里')
})
