// 启动参数：桌面尺寸配 0 表示跟随控制台（session 会换成侧车回报的实际尺寸），
// 传 0 进来时浏览器窗口大小交给它自己定。

import test from 'node:test'
import assert from 'node:assert/strict'
import { browserLaunchArgs } from '../lib/browser.js'
import { helperArgv, sidecarArgv } from '../lib/options.js'

const options = {
  desktopWidth: 0,
  desktopHeight: 0,
  browserDebugPort: 9333,
  browserProfileDir: 'C:\\tmp\\profile',
}

test('桌面尺寸为 0 时不写 --window-size', () => {
  const argv = browserLaunchArgs(options, 'http://127.0.0.1:1145')
  assert.equal(argv.some((arg) => arg.startsWith('--window-size=')), false)
  assert.equal(argv.at(-1), 'http://127.0.0.1:1145')
})

test('显式桌面尺寸仍写 --window-size', () => {
  const argv = browserLaunchArgs({ ...options, desktopWidth: 1920, desktopHeight: 1080 }, undefined)
  assert.ok(argv.includes('--window-size=1920,1080'))
})

test('侧车参数原样传 0，由侧车解析成当前显示模式', () => {
  const argv = sidecarArgv(
    { ...options, sidecarPath: 'C:\\bin\\pcwork-sidecar.exe', logDir: 'C:\\logs' },
    { httpPort: 0, passwordMode: 'none' },
  )
  assert.equal(argv[argv.indexOf('--desktop-width') + 1], '0')
  assert.equal(argv[argv.indexOf('--desktop-height') + 1], '0')
  assert.equal(argv[argv.indexOf('--desktop-max-width') + 1], '1920')
})
test('主桌面起浏览器：端口与 profile 由调用方给，代理自动绕过 loopback', () => {
  const argv = browserLaunchArgs(options, undefined, {
    port: 9337,
    profileDir: 'C:\\tmp\\profile-main',
    proxy: 'http://127.0.0.1:7890',
    headless: true,
    windowSize: [1280, 800],
  })
  assert.ok(argv.includes('--remote-debugging-port=9337'))
  assert.ok(argv.includes('--user-data-dir=C:\\tmp\\profile-main'))
  assert.ok(argv.includes('--proxy-server=http://127.0.0.1:7890'))
  assert.ok(argv.includes('--proxy-bypass-list=127.0.0.1;localhost;<local>'))
  assert.ok(argv.includes('--headless=new'))
  assert.ok(argv.includes('--window-size=1280,800'))
})

test('不给 proxy 时不写代理开关', () => {
  const argv = browserLaunchArgs(options, undefined, { headless: false })
  assert.equal(argv.some((arg) => arg.startsWith('--proxy-server=')), false)
  assert.equal(argv.includes('--headless=new'), false)
})

test('会话提示牌跟着 sessionHud 走：关掉就传 --badge 0，helper 不建牌', () => {
  const base = {
    helperPath: 'C:\\bin\\pcwork-helper.exe',
    helperEndpointFile: 'C:\\state\\helper-endpoint.json',
    logDir: 'C:\\logs',
    helperIdleSeconds: 1800,
    execTimeoutMs: 120000,
    execMaxBytes: 65536,
  }
  const on = helperArgv({ ...base, sessionHud: true }, 'ab12cd')
  assert.equal(on[on.indexOf('--badge') + 1], '1')
  const off = helperArgv({ ...base, sessionHud: false }, 'ab12cd')
  assert.equal(off[off.indexOf('--badge') + 1], '0')
})
