// 桌面端端到端：把本仓库以 link: 装进隔离的 desktop profile，启动安装好的
// DeepSeek Harness，在界面里打开 PCWork 面板并打开独立桌面。
//
// 这条用例依赖本机安装的桌面端与 native/out，不进 CI。状态留在 .tmp/app-e2e，
// 重跑时复用 profile，只把仓库重新 link 一次。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { evaluateOnPage, listTargets } from '../lib/cdp.js'
import { packageRoot } from '../test-support/harness.js'

const localAppData = process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Local')
const defaultAppExe = join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
const appExe = process.env.PCWORK_APP_EXE ?? defaultAppExe
const cliJs = join(dirname(appExe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')

// 桌面端已在运行时两套实例会争用同一份启动器与唯一的子会话名额，直接跳过。
function desktopRunning() {
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    return /DeepSeek Harness\.exe/i.test(output)
  } catch {
    return false
  }
}

const reasons = []
if (process.env.PCWORK_APP_E2E !== '1') reasons.push('没有设置 PCWORK_APP_E2E=1')
if (!existsSync(appExe)) reasons.push(`找不到桌面端 ${appExe}`)
if (!existsSync(join(packageRoot, 'native', 'out', 'pcwork-sidecar.exe'))) {
  reasons.push('缺少 native/out/pcwork-sidecar.exe，先跑 npm run build:native')
}
if (desktopRunning()) reasons.push('桌面端正在运行，退出后再跑')
const skip = reasons.length > 0 ? reasons.join('；') : false

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 独立桌面打开后页面持续解码视频帧，单次求值要给到足够时间。
const CDP_TIMEOUT = 30_000

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(300)
  }
  throw new Error(`等待超时：${typeof label === 'function' ? await label() : label}`)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function killTree(child) {
  if (child === undefined || child.exitCode !== null) return
  try {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {}
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(10_000)])
}

test('PCWork 桌面端端到端：插件装进桌面端并打开独立桌面', { skip, timeout: 300_000 }, async (t) => {
  const stateRoot = join(packageRoot, '.tmp', 'app-e2e')
  const home = join(stateRoot, 'home')
  const userData = join(stateRoot, 'userdata')
  const logPath = join(stateRoot, 'app.log')
  const profile = join(home, 'profiles', 'desktop', 'package.json')
  await mkdir(stateRoot, { recursive: true })

  const logs = []
  let child
  let port = 0

  const launch = async () => {
    port = await freePort()
    child = spawn(appExe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
      env: { ...process.env, DSH_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout.on('data', (chunk) => { if (logs.length < 2000) logs.push(String(chunk)) })
    child.stderr.on('data', (chunk) => { if (logs.length < 2000) logs.push(String(chunk)) })
  }

  // 独立桌面打开后渲染进程持续解码视频帧，单次求值偶发超时；每次求值都重试。
  const ask = async (expression) => {
    let last
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await evaluateOnPage(port, expression, { timeoutMs: CDP_TIMEOUT })
      } catch (error) {
        last = error
        await delay(1_000)
      }
    }
    throw last
  }

  const pageText = async () => String(await ask('document.body ? document.body.innerText : ""')).replace(/\s+/g, ' ')

  const hasButton = async (text) => Boolean(await ask(
    `[...document.querySelectorAll('button')].some((button) => (button.textContent || '').includes(${JSON.stringify(text)}))`,
  ))

  const click = async (predicate) => await ask(`(() => {
    const target = [...document.querySelectorAll('button')].find((button) => ${predicate})
    if (target === undefined) return false
    target.click()
    return true
  })()`)

  const clickWhenPresent = async (predicate, attempts = 6) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await click(predicate).catch(() => false)) return true
      await delay(1_000)
    }
    return false
  }

  // 关闭独立桌面走 window.confirm，Electron 的模态对话框会冻住渲染进程，
  // 后续求值一律超时。这里用 Page 域自动确认，点完再拆掉。
  const acceptDialogs = async () => {
    const page = (await listTargets(port)).find((item) => String(item.url).startsWith('dsh-app://'))
    if (page === undefined) return { close: () => {} }
    const socket = new WebSocket(page.webSocketDebuggerUrl)
    const send = (id, method, params) => {
      try {
        socket.send(JSON.stringify({ id, method, params }))
      } catch {}
    }
    socket.addEventListener('open', () => send(1, 'Page.enable'))
    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.method !== 'Page.javascriptDialogOpening') return
      send(2, 'Page.handleJavaScriptDialog', { accept: true })
    })
    await new Promise((resolve) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', resolve, { once: true })
      setTimeout(resolve, 2_000)
    })
    return {
      close: () => {
        try {
          socket.close()
        } catch {}
      },
    }
  }

  t.after(async () => {
    await killTree(child)
    await writeFile(logPath, logs.join(''), 'utf8').catch(() => {})
  })

  // 装插件的 CLI 要求 profile 已存在，首次启动只为创建它。
  if (!existsSync(profile)) {
    t.diagnostic('首次运行，启动桌面端创建 desktop profile')
    await rm(userData, { recursive: true, force: true })
    await launch()
    try {
      await waitFor(() => existsSync(profile), 90_000, '桌面端创建 desktop profile')
    } finally {
      await killTree(child)
      child = undefined
    }
  }

  t.diagnostic('把仓库 link 进 desktop profile')
  const install = spawnSync(
    appExe,
    ['--expose-internals', cliJs, 'plugin', '--profile', 'desktop', 'add', `link:${packageRoot}`],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home },
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  const installOutput = `${install.stdout ?? ''}${install.stderr ?? ''}`.trim()
  assert.equal(install.status, 0, `dsh plugin add 失败：${installOutput.slice(-500)}`)
  assert.match(installOutput, /dsh-pcwork/i, '安装输出里没有 dsh-pcwork')

  t.diagnostic('启动桌面端并等待界面')
  await rm(userData, { recursive: true, force: true })
  await launch()
  await waitFor(async () => {
    try {
      return (await pageText()).includes('新会话') || await hasButton('稍后配置')
    } catch {
      return false
    }
  }, 120_000, '桌面端界面加载')

  if (await hasButton('稍后配置')) {
    await click(`(button.textContent || '').includes('稍后配置')`)
  }
  await waitFor(async () => (await pageText()).includes('新会话'), 60_000, '进入工作区')

  t.diagnostic('打开右侧边栏与 PCWork 面板')
  const pcworkEntry = `(button.textContent || '').includes('PCWork') && (button.textContent || '').includes('独立桌面')`
  const hasEntry = async () => Boolean(await ask(
    `[...document.querySelectorAll('button')].some((button) => ${pcworkEntry})`,
  ))
  await waitFor(async () => {
    if (await hasEntry()) return true
    await click(`(button.getAttribute('aria-label') || '').includes('右侧边栏') && !(button.getAttribute('aria-label') || '').includes('收起')`)
    if (await hasEntry()) return true
    // 0.3.x 桌面端的空右栏先显示「新标签页」按钮，点开才列出 PCWork 等入口
    await click(`(button.getAttribute('aria-label') || '').trim() === '新标签页'`)
    return await hasEntry()
  }, 30_000, async () => `侧边栏出现 PCWork 入口（当前界面：${(await pageText()).slice(0, 600)}）`)
  assert.ok(
    await click(pcworkEntry),
    '侧边栏没有 PCWork 入口',
  )
  await waitFor(async () => (await pageText()).includes('独立桌面未打开'), 20_000, 'PCWork 面板加载')

  t.diagnostic('打开独立桌面')
  assert.ok(
    await clickWhenPresent(`(button.textContent || '').trim() === '打开独立桌面'`),
    'PCWork 面板没有「打开独立桌面」按钮',
  )
  await waitFor(async () => (await pageText().catch(() => '')).includes('已打开'), 180_000, '独立桌面打开')
  const opened = await pageText()
  assert.match(opened, /#\d+/, '没有出现会话编号')
  assert.match(opened, /\d+×\d+/, '没有出现桌面分辨率')

  const closeButton = `(button.textContent || '').trim() === '关闭独立桌面'`
  const dialogs = await acceptDialogs()
  let closed
  try {
    closed = await clickWhenPresent(closeButton)
  } finally {
    dialogs.close()
  }
  if (!closed) {
    const shown = await pageText().catch((error) => `求值失败：${error.message}`)
    const labels = await ask(`[...document.querySelectorAll('button')].map((button) => (button.textContent || '').trim()).join(' / ')`)
      .catch((error) => `求值失败：${error.message}`)
    assert.fail(`PCWork 面板没有「关闭独立桌面」按钮。界面：${shown.slice(0, 400)}。按钮：${labels}`)
  }
  await waitFor(async () => (await pageText().catch(() => '')).includes('独立桌面未打开'), 120_000, '独立桌面关闭')
})
