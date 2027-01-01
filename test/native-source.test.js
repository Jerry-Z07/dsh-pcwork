import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pngSize } from '../lib/preview-page.js'
import { makeTempDirSync } from '../test-support/temp-dir.js'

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

test('卸载器把真实检查结果写到外部结果文件，并按首次备份还原子会话设置', () => {
  const main = readFileSync(join(native, 'launch', 'Launch.cs'), 'utf8')
  assert.match(main, /Uninstall\(ArgValue\(args, "--result-file"\)\)/)
  const install = readFileSync(join(native, 'launch', 'Launch.Install.cs'), 'utf8')
  assert.match(install, /Check\(steps, "service stopped", \(\) => WaitServiceState\("STOPPED", 2000\)\)/)
  assert.doesNotMatch(install, /"service deleted", \(\) => \{ \}/)
  assert.match(install, /int remaining = KillServiceProcesses\(\);/)
  assert.match(install, /BackupChildSessionSettings\(\);/)
  assert.match(install, /if \(File\.Exists\(SystemSettingsBackupPath\)\) return;/)
  assert.match(install, /RestoreChildSessions\(out childDetail\)/)
  assert.match(install, /WriteUninstallResult\(resultPath, ok, steps\)/)
  assert.ok(install.indexOf('childSettingsRestored = RestoreChildSessions') < install.indexOf('"data dir removed"'))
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

test('观看端提示条与统一操作：横幅参数、完成/跳过与 Ctrl+Alt 脱控', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.match(source, /wmain\(int argc, wchar_t \*\*argv\)/, '宽字符入口直接拿 UTF-16 参数')
  assert.match(source, /_wfsopen/, '日志路径用宽字符打开，支持中文路径且允许运行中读取')
  assert.match(source, /L"--banner"/, '解析提示条标题参数')
  assert.match(source, /L"--action"/, '解析提示条主操作参数')
  assert.match(source, /SendControlLine\("done"\)/, '提示条主操作发 done')
  assert.match(source, /SendControlLine\("skip"\)/, '提示条关闭发 skip')
  assert.match(source, /ctrlAlt/, '识别 Ctrl+Alt 脱控手势')
  assert.match(source, /swallowedKeys/, '吞掉脱控修饰键的按下与抬起')
  assert.match(source, /void ReleaseControl\(\)/, '脱控把控制权交回 Agent')
})

test('观看端真进程：中文横幅、按钮与中文路径日志按 UTF-16 解析不乱码（不开窗口）', { skip: process.platform !== 'win32' ? '仅 Windows 原生程序' : false }, (t) => {
  const exe = join(native, 'out', 'pcwork-viewer.exe')
  if (!existsSync(exe)) return t.skip('未构建 pcwork-viewer.exe')
  const viewerDir = join(native, 'viewer')
  const sourceMtime = Math.max(statSync(join(viewerDir, 'viewer.cpp')).mtimeMs, statSync(join(viewerDir, 'h264_decoder.cpp')).mtimeMs)
  if (statSync(exe).mtimeMs < sourceMtime) return t.skip('pcwork-viewer.exe 早于源码，先执行 npm run build:native')

  const dir = makeTempDirSync(t, 'pcwork-中文路径-', { baseDir: join(root, '.tmp') })
  const logDir = join(dir, '日志子目录')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, 'viewer-中文.log')
  const banner = '请完成中文协助横幅'
  const action = '完成协助按钮'
  // 不传 --port：开完日志并写完参数记录就在建窗前退出，测试不会往桌面弹窗口
  const run = spawnSync(exe, ['--banner', banner, '--action', action, '--log', logPath], { encoding: 'utf8', timeout: 5000, windowsHide: true })

  assert.equal(run.status, 2, `应在建窗前因缺 --port 退出，实得 code=${run.status} signal=${run.signal}`)
  assert.ok(existsSync(logPath), '中文路径下的日志文件已创建')
  assert.ok(readFileSync(logPath, 'utf8').includes(`banner=${banner} action=${action}`), '横幅标题与主按钮文案应与传入中文一致')
})

test('观看端顶部提示条与视频子窗口分层，画面不被横幅遮挡且坐标按视频区换算', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.match(source, /CreateWindowExW\(WS_EX_NOREDIRECTIONBITMAP, videoCls\.lpszClassName, L"", WS_CHILD \| WS_VISIBLE/, '视频在独立无重定向面的子窗口里')
  assert.match(source, /SetWindowPos\(videoHwnd, nullptr, 0, top, width, height/, '视频子窗口放在提示条下方')
  assert.match(source, /CreateSwapChainForComposition\(device\.get\(\), &desc/, '视频子窗口用 DirectComposition 交换链')
  assert.match(source, /CreateTargetForHwnd\(videoHwnd, TRUE, dcompTarget\.put\(\)\)/, 'DirectComposition 目标绑定到视频子窗口')
  assert.match(source, /GetClientRect\(videoHwnd != nullptr \? videoHwnd : hwnd, &client\)/, '鼠标坐标按视频子窗口客户区换算')
  assert.match(source, /\(LONG\)\(viewHeight \* scale\) \+ BannerHeightPx\(\)/, 'FitWindow 把提示条高度计入客户区')
})

test('观看端视频子窗口与主窗口不擦背景、不关 DComp 链路，防止静止时黑屏偶闪', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.match(source, /#include <dcomp\.h>/, '包含 dcomp.h')
  assert.match(source, /#pragma comment\(lib, "dcomp\.lib"\)/, '链接 dcomp.lib')
  assert.match(source, /const DWORD mainStyle = WS_OVERLAPPEDWINDOW \| WS_CLIPCHILDREN;/, '主窗口带 WS_CLIPCHILDREN')
  assert.match(source, /WndProc[\s\S]*?case WM_PAINT:\s*\{\s*PAINTSTRUCT paint = \{\};\s*BeginPaint\(hwnd, &paint\);\s*EndPaint\(hwnd, &paint\);\s*return 0;\s*\}\s*case WM_ERASEBKGND:\s*return 1;/, 'WM_PAINT 只验证区域、WM_ERASEBKGND 直接返回 1，不擦背景')
  assert.doesNotMatch(source, /cls\.style = CS_HREDRAW \| CS_VREDRAW;/, '主窗口与视频窗口类都不带 CS_HREDRAW/CS_VREDRAW')
  const presents = source.match(/swapChain->Present\(0, !compositionSwapChain && tearing \? DXGI_PRESENT_ALLOW_TEARING : 0\)/g) || []
  assert.equal(presents.length, 2, '普通画面与安全桌面两路 Present 在 DComp 下都不传 tearing')
  const closeStart = source.indexOf('void CloseSwapChain()')
  const closeEnd = source.indexOf('void CloseGraphics()', closeStart)
  assert.ok(closeStart >= 0 && closeEnd > closeStart)
  assert.match(source.slice(closeStart, closeEnd), /videoVisual->SetContent\(nullptr\)[\s\S]*?dcompTarget->SetRoot\(nullptr\)/, '释放交换链前先断开 DirectComposition 引用')
})

test('观看端 Ctrl+Alt 脱控不被裸修饰键或 AltGr 误触发，吞键记录随物理松开清理', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  assert.match(source, /const bool nonModifierKeyDown = [\s\S]*?!IsModifierKey\(\(UINT\)wparam\)/, '裸修饰键按下不触发 EnsureUserControl')
  assert.match(source, /if \(g_viewer\.altGrChord\)/, 'AltGr 和弦走独立分支不触发脱控')
  assert.match(source, /PeekMessageW\(&next, hwnd, 0, 0, PM_NOREMOVE\)[\s\S]{0,500}?next\.lParam & 0x01000000/, '用扩展右 Alt 消息识别 AltGr 合成键序')
  assert.match(source, /void PruneSwallowedModifiers\(\)[\s\S]{0,400}?swallowedKeys\.erase\(VK_CONTROL\)[\s\S]{0,120}?swallowedKeys\.erase\(VK_MENU\)/, '物理修饰键松开即清吞键记录')
  assert.doesNotMatch(source, /swallowedKeys\.insert\(mod\)/, '不再把 6 个泛型/具体修饰键 VK 一股脑塞进 swallowedKeys')
})

test('观看端支持桥 u 行更新提示条文案并重置按钮可用态', () => {
  const source = readFileSync(join(native, 'viewer', 'viewer.cpp'), 'utf8')
  const start = source.indexOf("line[0] == 'u'")
  const titleSwap = source.indexOf('bannerTitle.swap(nextTitle)', start)
  const actionSwap = source.indexOf('actionLabel.swap(nextAction)', start)
  const resetDone = source.indexOf('bannerDone = false;', start)
  const redraw = source.indexOf('UpdateBanner();', start)
  assert.ok(start >= 0 && titleSwap > start && actionSwap > titleSwap && resetDone > actionSwap && redraw > resetDone && redraw - resetDone < 120,
    '收到 u 行先更新标题与按钮文案，再复位 bannerDone 并重绘')
  const bridge = readFileSync(join(root, 'lib', 'viewer-bridge.js'), 'utf8')
  assert.match(bridge, /setBanner\(title, actionLabel, \{ force = false \} = \{\}\)/)
  assert.match(bridge, /if \(bannerLine !== undefined\) sendControl\(bannerLine\)/, '认证通过后补发提示条文案')
})

test('helper UIA 树对子列表中断标 hasUnreadableElements/inc，动作支持 expand/collapse/scrollIntoView 与不抢前台 restore', () => {
  const source = readFileSync(join(native, 'helper', 'Helper.Ui.cs'), 'utf8')
  assert.match(source, /void MarkIncomplete\(/, '有 MarkIncomplete 标记方法')
  assert.match(source, /stats\.HasUnreadableElements = true/, '部分读取记录 HasUnreadableElements')
  assert.match(source, /catch \(Exception\) \{ child = null; siblingError = true; \}[\s\S]{0,60}\}\s*if \(siblingError\) MarkIncomplete/, '兄弟枚举异常不再静默当作结束')
  assert.match(source, /\\"hasUnreadableElements\\":/, 'JSON 输出 hasUnreadableElements')
  assert.match(source, /ec\.Expand\(\)[\s\S]{0,180}?ec\.Collapse\(\)/, 'TryAct 支持 Expand 与 Collapse')
  assert.match(source, /scrollItem\.ScrollIntoView\(\)/, 'TryAct 支持 ScrollIntoView')
  assert.match(source, /SW_SHOWNOACTIVATE[\s\S]{0,80}?ShowWindow\([^\n]*, 4\)|ShowWindow\(new IntPtr\(handle\), 4\)/, 'restore 用 SW_SHOWNOACTIVATE 恢复窗口不抢前台')
  assert.doesNotMatch(source.slice(source.indexOf('if (gesture == "restore")'), source.indexOf('if (gesture == "focus")')), /SetForegroundWindow/, 'restore 分支不调 SetForegroundWindow')
})

test('主桌面 broker idle 同时回传键盘空闲 keyIdleMs，expand/collapse/scrollIntoView/restore 走 automation 不抢前台', () => {
  const broker = readFileSync(join(native, 'desktop', 'Broker.cs'), 'utf8')
  assert.match(broker, /public long LastKeyUserMs;/)
  assert.match(broker, /Interlocked\.Exchange\(ref LastKeyUserMs, now\)/)
  assert.match(broker, /\.N\("keyIdleMs", lastKey <= 0 \? -1 : Native\.NowMs\(\) - lastKey\)/)
  const serviceUi = readFileSync(join(native, 'desktop', 'Broker.Service.Ui.cs'), 'utf8')
  assert.match(serviceUi, /action == "expand" \|\| action == "collapse"[\s\S]{0,600}?action == "scrollIntoView"[\s\S]{0,300}?action == "restore"/)
  const lanes = readFileSync(join(native, 'desktop', 'Lanes.cs'), 'utf8')
  assert.match(lanes, /bool SetExpanded\(/)
  assert.match(lanes, /bool ScrollIntoView\(/)
})
