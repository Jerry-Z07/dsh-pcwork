// 真机端到端：无头 Chromium + 真实 CDP 适配器 + RemoteSession，观看端用假 socket。
// 覆盖「帧 → 坐标 → 点击 → 文本 → 完成 → 探测」整条链；HTTP 页面与鉴权由手工会话补。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectBrowserExe } from '../lib/browser.js'
import { evaluateOnPage, versionUrl } from '../lib/cdp.js'
import { probePage } from '../lib/handoff.js'
import { CdpFrameSource, CdpInputSink } from '../lib/remote-cdp.js'
import { RemoteSession } from '../lib/remote.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(200)
  }
  throw new Error(`等待超时：${label}`)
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

function fakeViewer() {
  const viewer = {
    sent: [],
    closed: null,
    bufferedBytes: 0,
    sendText(text) { viewer.sent.push(text) },
    sendBinary(buffer) { viewer.sent.push(Buffer.from(buffer)) },
    close(code, reason) {
      if (viewer.closed !== null) return
      viewer.closed = { code, reason }
      viewer.onclose?.()
    },
    deliver(value) {
      viewer.onmessage?.(JSON.stringify(value), false)
    },
  }
  viewer.messages = () => viewer.sent
    .filter((item) => typeof item === 'string')
    .map((item) => JSON.parse(item))
  viewer.frames = () => viewer.sent.filter((item) => Buffer.isBuffer(item))
  return viewer
}

const exe = detectBrowserExe(undefined)
const skip = exe === undefined ? '没找到 Chrome/Edge，跳过真机接手页测试' : false

test('接手页链路：CDP 帧、点击、输入、完成探测', { skip }, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'pcwork-remote-e2e-'))
  const pagePath = join(profile, 'remote-e2e.html')
  await writeFile(pagePath, `<!doctype html>
<html><head><meta charset="utf-8"><title>remote e2e</title>
<style>body { margin: 0 } #field { position: absolute; left: 40px; top: 40px; width: 240px }
#button { position: absolute; left: 40px; top: 100px; width: 120px; height: 40px }</style></head>
<body><input id="field"><button id="button" onclick="window.__clicked=(window.__clicked||0)+1">ok</button></body></html>`)

  const port = await freePort()
  const chrome = spawn(exe, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=1280,800',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })
  t.after(async () => {
    chrome.kill()
    await delay(500)
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  })

  await waitFor(async () => {
    try {
      await versionUrl(port)
      return true
    } catch {
      return false
    }
  }, 15_000, '调试端口')

  const source = new CdpFrameSource({ port, logger: console })
  const sink = new CdpInputSink({ send: (method, params) => source.send(method, params) })
  const session = new RemoteSession({
    desktop: 'virtual',
    target: { kind: 'browser' },
    source,
    sink,
    probe: () => probePage(port),
    logger: console,
  })
  const viewer = fakeViewer()
  session.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })

  try {
    await waitFor(() => viewer.frames().length > 0, 10_000, '首帧')
  } catch (error) {
    console.error('观看端消息：', JSON.stringify(viewer.messages(), null, 2))
    console.error('观看端关闭：', viewer.closed)
    throw error
  }
  if (viewer.closed !== null) throw new Error(`观看连接提前关闭：${JSON.stringify(viewer.closed)}`)

  await source.send('Page.navigate', { url: pathToFileURL(pagePath).href })
  await waitFor(async () => {
    try {
      return await evaluateOnPage(port, 'Boolean(document.getElementById("button"))') === true
    } catch {
      return false
    }
  }, 10_000, '测试页')

  try {
    await waitFor(() => viewer.messages().some((message) => message.type === 'meta'), 10_000, 'meta')
  } catch (error) {
    console.error('观看端消息：', JSON.stringify(viewer.messages(), null, 2))
    console.error('观看端关闭：', viewer.closed)
    throw error
  }

  const button = await evaluateOnPage(port, `(() => {
    const r = document.getElementById('button').getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height, w: innerWidth, h: innerHeight }
  })()`)
  const field = await evaluateOnPage(port, `(() => {
    const r = document.getElementById('field').getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height, w: innerWidth, h: innerHeight }
  })()`)

  const click = (rect) => {
    const point = {
      u: (rect.x + rect.width / 2) / rect.w,
      v: (rect.y + rect.height / 2) / rect.h,
    }
    viewer.deliver({ type: 'pointer', action: 'down', ...point, button: 'left', buttons: 1, clickCount: 1 })
    viewer.deliver({ type: 'pointer', action: 'up', ...point, button: 'left', buttons: 0, clickCount: 1 })
  }

  click(button)
  await waitFor(async () => (await evaluateOnPage(port, 'window.__clicked ?? 0')) === 1, 5_000, '按钮点击')

  click(field)
  viewer.deliver({ type: 'text', text: 'hello 世界' })
  await waitFor(async () => (await evaluateOnPage(port, 'document.getElementById("field").value')) === 'hello 世界', 5_000, '文本输入')

  viewer.deliver({ type: 'done' })
  const outcome = await session.settled
  assert.equal(outcome.reason, 'done')
  assert.match(String(outcome.probe?.url ?? ''), /remote-e2e\.html/)

  await session.end('disposed')
  source.stop()
})