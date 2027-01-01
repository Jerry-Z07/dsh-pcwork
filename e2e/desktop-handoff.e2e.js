// 真机端到端：真子会话 + 真预览流 + 假观看者，走完「交出整块桌面 → 收到画面 → 发指针 →
// 归属门挡动作 → 用户点完成 → resume 换新观测」。接管页本身（HTML/WebCodecs）不在这里，
// 它需要浏览器；这里验的是它背后的那一路帧与那一路输入。
//
// 第二条用例起真的 pcwork-viewer.exe：窗口过程里的递归只有真窗口才碰得到，
// 假观看端 socket 和桥协议的单元测试都看不见。
//
// 这两条用例都要独占子会话，所以单独一个 script，固定 --test-concurrency=1。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../lib/session.js'
import { Config } from '../lib/index.js'
import { resolveOptions } from '../lib/options.js'
import { packageRoot } from '../test-support/harness.js'

const nativeDir = join(packageRoot, 'native', 'out')
const passwordBlobPath = join(process.env.USERPROFILE ?? '', '.dsh', 'pcwork', 'credential.dpapi')
const reasons = []
if (process.env.PCWORK_E2E_DESKTOP !== '1') reasons.push('没有设置 PCWORK_E2E_DESKTOP=1')
if (!existsSync(join(nativeDir, 'pcwork-sidecar.exe'))) reasons.push('缺少 native/out/pcwork-sidecar.exe')
if (!existsSync(join(nativeDir, 'pcwork-helper.exe'))) reasons.push('缺少 native/out/pcwork-helper.exe')
if (!existsSync(passwordBlobPath)) reasons.push(`缺少凭据文件 ${passwordBlobPath}`)
const skip = reasons.length > 0 ? reasons.join('；') : false

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(200)
  }
  throw new Error(`等待超时：${label}`)
}

/** 进程还在：按 PID 查 tasklist，命中一行就算活着 */
function pidAlive(pid) {
  if (!(pid > 0)) return false
  try {
    const stdout = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    return stdout.includes(`"${pid}"`)
  } catch {
    return false
  }
}

/** 宿主侧上下文：只有签发接管链接用到的 origin 和静默日志 */
function createContext() {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    get: (name) => (name === 'webServer' ? { getOrigin: () => 'http://127.0.0.1:1145' } : undefined),
  }
}

/** 假的观看端 socket：RemoteSession 只认这六个成员 */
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
    },
    deliver(value) { viewer.onmessage?.(JSON.stringify(value), false) },
    texts() { return viewer.sent.filter((item) => typeof item === 'string') },
    messages() { return viewer.texts().map((text) => JSON.parse(text)) },
    frames() { return viewer.sent.filter((item) => typeof item !== 'string') },
  }
  return viewer
}

test('PCWork 真机端到端：把整块独立桌面交给用户', { skip }, async (t) => {
  delete process.env.PCWORK_NO_STAGE
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-e2e-desktop-'))
  const options = resolveOptions(new Config({
    nativeDir,
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath,
    userName: process.env.USERNAME ?? 'e2e',
    // 本条验的是网页接管画面背后的帧与输入；窗口模式（默认）走原生观看端，由第二条用例覆盖
    previewMode: 'web',
  }))
  // webServer 只在签发接管链接时用到：真宿主这里给的是 DSH 的 origin
  const sessions = new SessionManager(createContext(), options)

  let opened = false
  t.after(async () => {
    if (opened) await sessions.closeSession('host').catch(() => {})
    await sessions.dispose?.().catch(() => {})
    if (process.env.PCWORK_E2E_KEEP === '1') console.log(`[e2e] 保留现场：${stateDir}`)
    else await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  })

  const status = await sessions.openSession({ owner: 'host' })
  opened = true
  assert.equal(status.open, true)
  assert.ok(status.sessionId > 0, `sessionId 应大于 0：${status.sessionId}`)

  // 请求协助是阻塞调用：先在后台发起，再从 assistState 里取请求与接管画面地址
  const pending = sessions.handoffDesktop({ desktop: 'virtual', title: '请操作桌面', message: '完成后点操作完成' })
  let request
  await waitFor(() => {
    request = sessions.assistState().requests.find((item) => item.target === 'desktop')
    return request !== undefined
  }, 15_000, '请求协助登记')
  const view = sessions.assistViewer({ id: request.id, sessionId: request.sessionId })
  assert.equal(view.ok, true, `取不到接管画面：${JSON.stringify(view)}`)
  assert.match(view.viewer.url, /\/viewer\/\?ticket=/)

  // 一条票据对应一个 RemoteSession：直接接上假观看端，跳过 HTTP 与鉴权（那是宿主的事）
  const remote = sessions.viewerSession(new URL(view.viewer.url).searchParams.get('ticket'))
  assert.ok(remote, '票据没换到观看会话')
  const viewer = fakeViewer()
  remote.attachViewer(viewer)
  viewer.deliver({ type: 'ready' })

  // 画面：先 meta，再 config 文本，再关键帧。编码器两秒一个关键帧，等够一个 GOP
  await waitFor(() => viewer.texts().length >= 2 && viewer.frames().length > 0, 15_000, '预览流第一帧')
  const messages = viewer.messages()
  const hello = messages.find((message) => message.type === 'hello')
  assert.ok(hello, '没收到 hello')
  assert.notEqual(hello.codec, 'jpeg', `桌面接管应是视频编码：${hello.codec}`)
  assert.equal(hello.target.kind, 'desktop')
  const meta = messages.find((message) => message.type === 'meta')
  assert.ok(meta, '没收到 meta')
  assert.ok(meta.width >= 200 && meta.height >= 200, `meta 尺寸不合理：${meta.width}×${meta.height}`)
  // meta 用会话的原生尺寸，不是编码流的输出尺寸
  assert.equal(meta.width, status.desktop.width)
  assert.equal(meta.height, status.desktop.height)
  // config 是二进制信封（kind=1 + JSON 文本），与接管页 onBinary 的分发一致
  const configFrame = viewer.frames().find((frame) => frame[0] === 1)
  assert.ok(configFrame, '没收到 config 信封')
  const config = JSON.parse(configFrame.subarray(1).toString('utf8'))
  assert.equal(typeof config.codec, 'string')
  assert.ok(config.codec.length > 0)
  const keyFrame = viewer.frames().find((frame) => frame[0] === 2 || frame[0] === 3)
  assert.ok(keyFrame, '没收到帧信封')

  // 刷新接管页会带同一张票重连：旧连接以 4001 收尾，新连接接管当前这条预览流
  const fresh = fakeViewer()
  remote.attachViewer(fresh)
  fresh.deliver({ type: 'ready' })
  assert.deepEqual(viewer.closed, { code: 4001, reason: '查看页已在新的连接中打开' })
  await waitFor(() => fresh.texts().length >= 2 && fresh.frames().length > 0, 15_000, '重连后的第一帧')

  // 交接期间 Agent 不抢桌面，但观测照常
  const blocked = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 10, y: 10 } })
  assert.equal(blocked.reason, 'awaiting_user')
  const shot = await sessions.act({ desktop: 'virtual', command: 'snapshot' })
  assert.notEqual(shot.reason, 'awaiting_user')

  // 指针与 release 都走真 helper：只移动光标，不点东西
  fresh.deliver({ type: 'pointer', action: 'move', u: 0.5, v: 0.5 })
  fresh.deliver({ type: 'release' })
  await waitFor(() => remote.inputCount.pointer === 1, 5_000, '指针落到输入汇')

  // 用户点「操作完成」：先 release 再 done，与接管页一致
  fresh.deliver({ type: 'release' })
  fresh.deliver({ type: 'done' })
  const resumed = await pending
  assert.equal(resumed.ok, true, `请求协助失败：${JSON.stringify(resumed)}`)
  assert.equal(resumed.status, 'completed')
  assert.equal(resumed.state, 'done')
  assert.match(resumed.observation, /^\d+-\d+-/)

  const after = await sessions.act({ desktop: 'virtual', command: 'click', params: { x: 10, y: 10 } })
  assert.notEqual(after.reason, 'awaiting_user')
  assert.equal(sessions.viewerSession(remote.ticket), undefined)

  const closed = await sessions.closeSession('host')
  opened = false
  assert.equal(closed.open, false)
})

// 真观看端窗口：起 pcwork-viewer.exe，确认它连上输入桥、渲染出第一帧、几秒后仍然活着。
// 窗口过程里任何回送消息的递归都会让进程栈溢出退出（IME 通知、重绘），
// 这种崩溃在假观看端 socket 和桥协议的单元测试里完全看不见。
test('真观看端窗口能开起来并持续出帧', { skip }, async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-e2e-viewer-'))
  const options = resolveOptions(new Config({
    nativeDir,
    stateDir,
    passwordMode: 'dpapi',
    passwordBlobPath,
    userName: process.env.USERNAME ?? 'e2e',
  }))
  const sessions = new SessionManager(createContext(), options)
  let opened = false
  t.after(async () => {
    if (opened) await sessions.closeSession('host').catch(() => {})
    await sessions.dispose?.().catch(() => {})
    if (process.env.PCWORK_E2E_KEEP === '1') console.log(`[e2e] 保留现场：${stateDir}`)
    else await rm(stateDir, { recursive: true, force: true }).catch(() => {})
  })

  await sessions.openSession({ owner: 'host' })
  opened = true
  const viewer = await sessions.openViewer({ userInitiated: true })
  assert.equal(viewer.ok, true, `观看端没起来：${JSON.stringify(viewer)}`)

  const logPath = join(stateDir, 'logs', 'viewer.log')
  const log = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : '')
  await waitFor(() => log().includes('first frame'), 20_000, '观看端第一帧')
  // openViewer 返回的是刚起进程那一刻的状态，桥要等窗口连上来才有
  const status = await sessions.viewerStatus()
  assert.equal(status.open, true, '观看端进程不在')
  assert.equal(status.bridge?.connected, true, '观看端没有连上输入桥')

  // 崩溃出现在窗口获取到焦点、桥回第一条光标行之后，所以出帧后再等几秒看进程还在不在
  await delay(3_000)
  const tail = log().split('\n').filter(Boolean).slice(-3).join(' | ')
  assert.equal(pidAlive(status.pid), true, `观看端在出帧后退出：${tail}`)

  const stopped = await sessions.closeViewer()
  assert.equal(stopped.closed, true, `关窗失败：${JSON.stringify(stopped)}`)
  const closed = await sessions.closeSession('host')
  opened = false
  assert.equal(closed.open, false)
})
