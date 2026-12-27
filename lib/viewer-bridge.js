// 原生观看端的输入回传与流端口同步：观看端只连本机回环桥，
// 输入由插件按现有 input 通道投递，剪贴板由 helper 写进独立桌面。
// 桥发回观看端的行：`c` 剪贴板、`p` 原帧端口、`g` 桌面尺寸、`S`/`F` 安全桌面状态与帧。
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'

const MAX_CLIPBOARD_UNITS = 4096
const MAX_BUFFER = MAX_CLIPBOARD_UNITS * 6 + 1024
const CLIPBOARD_POLL_MS = 500
const SECURE_POLL_MS = 120
// 观看端读得慢时跳过这一帧，下一次轮询只送最新帧，避免在桥里无限堆积
const SECURE_MAX_BACKLOG = 4 * 1024 * 1024
// 提示条文案行 `u` 的编码上限：按 UTF-16 码元写十六进制，Windows wchar_t 直接还原
const MAX_BANNER_UNITS = 200
const MAX_ACTION_UNITS = 60

function hexUnits(text, maxUnits) {
  const value = String(text ?? '').slice(0, maxUnits)
  let out = ''
  for (let i = 0; i < value.length; i++) out += value.charCodeAt(i).toString(16).padStart(4, '0')
  return out
}

function bannerControlLine(title, actionLabel) {
  return `u ${hexUnits(title, MAX_BANNER_UNITS) || '-'} ${hexUnits(actionLabel, MAX_ACTION_UNITS) || '-'}`
}

/** 把按钮编号映射成 input 通道认识的名字；观看端按 0=左、1=右、2=中发 */
const BUTTONS = ['left', 'right', 'middle']

/** 十六进制码元转文本；有非法码元时返回 undefined */
function parseUnits(values) {
  const units = values.map((value) => Number.parseInt(value, 16))
  if (!units.every((unit) => Number.isInteger(unit) && unit >= 0 && unit <= 0xffff)) return undefined
  return String.fromCharCode(...units)
}

/** 文本转观看端认的剪贴板行：c 后面跟 UTF-16 码元的十六进制 */
function clipboardLine(text) {
  let line = 'c'
  for (let i = 0; i < text.length; i++) line += ' ' + text.charCodeAt(i).toString(16).padStart(4, '0')
  return line + '\n'
}

/**
 * 起一条只收输入与剪贴板的回环桥。
 * @param {{
 *   input: (action: string, params: object) => Promise<object>,
 *   clipboard?: { read: () => Promise<{ seq?: number, length?: number, text?: string }>, write: (text: string) => Promise<object> },
 *   caret?: () => Promise<{ x: number, y: number, width?: number, height?: number }|null|undefined>,
 *   secure?: { state: () => Promise<object|undefined>, frame: () => Promise<Buffer|Uint8Array|null> },
 *   controlHolder?: () => ('user'|'Agent'|undefined),
 *   onControl?: (holder: 'user'|'Agent', reason: string) => Promise<object>|object,
 *   onAction?: (action: 'done'|'skip'|'r') => Promise<object>|object|void,
 *   onDisconnect?: () => void,
 *   logger?: object,
 *   clipboardPollMs?: number,
 *   securePollMs?: number,
 * }} deps
 */
export function createViewerBridge({
  input,
  clipboard,
  caret,
  secure,
  controlHolder,
  onControl,
  onAction,
  onDisconnect,
  logger,
  clipboardPollMs = CLIPBOARD_POLL_MS,
  securePollMs = SECURE_POLL_MS,
}) {
  let server
  let openPromise
  let socket
  let token
  let port
  let bannerLine
  let lastX = 0
  let lastY = 0
  // helper 一条接一条执行；并发投递会让点击越过还在路上的移动，按行串起来才和观看端的顺序一致。
  let inputTail = Promise.resolve()
  // 一条移动批没开始发送前可以合并最新位置；点击等命令会截断，后面的移动另起一批。
  let lastMoveBatch
  // 流重启后原帧端口会变，桌面也可能改尺寸；桥在连上时补发，观看端不用重开窗口。
  let streamPort
  let desktopSize
  let clipboardTimer
  let clipboardGeneration = 0
  let clipboardPollInFlight
  let clipboardSeq
  let clipboardText = ''
  let clipboardFailed = false
  let clipboardQueue = Promise.resolve()
  let secureTimer
  let secureGeneration = 0
  let securePollInFlight
  let secureActive = false
  let secureSeq
  const state = { connected: false, rejected: 0, lastError: undefined }
  // 观看端回报的实际解码路径；网页端的对应字段是 transport=webrtc|websocket、decode=webrtc|webcodecs。
  const viewerState = { decode: undefined, backend: undefined, fallbackReason: undefined }

  const fail = (error) => {
    state.lastError = error?.message ?? String(error)
    logger?.debug?.(`[pcwork] 观看端输入桥：${state.lastError}`)
  }

  function enqueue(task) {
    inputTail = inputTail.then(task).catch(fail)
    return inputTail
  }

  /** 移动批在开跑前接收最新位置；已经开跑的那批不再改，后来的移动排到链尾 */
  function queueMove(x, y) {
    if (lastMoveBatch !== undefined && lastMoveBatch.started === false) {
      lastMoveBatch.x = x
      lastMoveBatch.y = y
      return inputTail
    }
    const batch = { x, y, started: false }
    lastMoveBatch = batch
    return enqueue(async () => {
      batch.started = true
      await input('move', { x: batch.x, y: batch.y })
    })
  }

  function queueOther(task) {
    lastMoveBatch = undefined
    return enqueue(task)
  }

  /** 观看端只认已连接的套接字；连接前设置的端口与尺寸在认证通过后补发 */
  function sendControl(line) {
    if (!state.connected || socket === undefined) return
    socket.write(line + '\n')
  }

  /** 流进程重启后把新的原帧端口告诉观看端，由它断开旧连接重连 */
  function setStreamPort(value) {
    const next = Math.round(Number(value))
    if (!Number.isInteger(next) || next <= 0 || next > 65535 || next === streamPort) return
    streamPort = next
    sendControl(`p ${next}`)
  }

  /** 桌面尺寸是输入坐标的换算基准；流重启后可能跟着改 */
  function setDesktopSize(width, height) {
    const w = Math.round(Number(width))
    const h = Math.round(Number(height))
    if (!(w > 0) || !(h > 0) || (desktopSize?.width === w && desktopSize?.height === h)) return
    desktopSize = { width: w, height: h }
    sendControl(`g ${w} ${h}`)
  }

  /** 逐条投递；移动可合并，其余命令与它前后的移动严格按行序执行 */
  function dispatch(line) {
    const [head, ...rest] = line.split(' ')
    const n = rest.map((value) => Number(value))
    if (head === 'm' && n.length === 2 && Number.isFinite(n[0]) && Number.isFinite(n[1])) {
      lastX = Math.round(n[0])
      lastY = Math.round(n[1])
      return queueMove(lastX, lastY)
    }
    if ((head === 'd' || head === 'u') && n.length === 1) {
      const button = BUTTONS[n[0]]
      if (button === undefined) return undefined
      const point = { x: lastX, y: lastY, button }
      return queueOther(() => input(head === 'd' ? 'mousedown' : 'mouseup', point))
    }
    if (head === 'w' && n.length === 1 && Number.isFinite(n[0])) {
      const point = { x: lastX, y: lastY }
      return queueOther(() => input('wheel', { delta: Math.round(n[0]), ...point }))
    }
    if ((head === 'k' || head === 'K') && n.length >= 1 && Number.isFinite(n[0])) {
      const command = head === 'k' ? 'keydown' : 'keyup'
      const vk = Math.round(n[0])
      return queueOther(() => input(command, { vk }))
    }
    if (head === 't' && rest.length > 0) {
      const text = parseUnits(rest)
      if (text === undefined) return undefined
      return queueOther(() => input('type', { text }))
    }
    // 观看端问独立桌面光标：回桌面屏幕像素的矩形，无法获取时返回 C none。
    // 查询只读，不排进输入链，取慢了也不挡按键。
    if (head === 'y' && caret !== undefined) {
      return Promise.resolve()
        .then(() => caret())
        .then((rect) => {
          const x = Math.round(Number(rect?.x))
          const y = Math.round(Number(rect?.y))
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            sendControl('C none')
            return
          }
          const width = Math.max(0, Math.round(Number(rect?.width) || 0))
          const height = Math.max(0, Math.round(Number(rect?.height) || 0))
          sendControl(`C ${x} ${y} ${width} ${height}`)
        })
        .catch(() => { sendControl('C none') })
    }
    if (head === 's') {
      const match = /^s path=(\S+)(?: backend=(\S+))?(?: reason=(.*))?$/.exec(line)
      if (match === null) return undefined
      if (match[1] !== 'hardware' && match[1] !== 'software' && match[1] !== 'none') return undefined
      viewerState.decode = match[1]
      viewerState.backend = match[2] ?? undefined
      viewerState.fallbackReason = match[3] === undefined || match[3] === '' ? undefined : match[3]
      return undefined
    }
    // 观看端提示条上的操作：完成 / 跳过 / 刷新画面
    if (head === 'done' || head === 'skip' || head === 'r') {
      return queueOther(() => onAction?.(head))
    }
    // 观看端把控制权交还 Agent，或用户从窗口里重新接管；状态落在会话上，桥只负责转达结果
    if (head === 'release' || head === 'begin') {
      const holder = head === 'release' ? 'agent' : 'user'
      return queueOther(async () => {
        const reply = await onControl?.(holder, 'viewer')
        if (reply?.ok === false) {
          // 推回真实持有者，窗口按它复位按钮；不能只清 pending，否则窗口会停在乐观状态
          sendControl(`control ${reply.holder ?? (holder === 'agent' ? 'user' : 'agent')}`)
          return
        }
        sendControl(head === 'release' ? 'released' : 'begun')
      })
    }
    if (head === 'c' && clipboard?.write !== undefined) {
      const text = parseUnits(rest)
      if (text === undefined || text.length > MAX_CLIPBOARD_UNITS) return undefined
      // 观看端发来的改动按到达顺序写；写入成功后把序号记为基线，避免轮询再发回去。
      clipboardQueue = clipboardQueue
        .then(() => clipboard.write(text))
        .then((reply) => {
          const seq = Number(reply?.seq) || 0
          if (seq > 0) clipboardSeq = seq
          clipboardText = text
        })
        .catch(fail)
      return undefined
    }
    return undefined
  }

  /** 轮询独立桌面剪贴板，变化时推给观看端；第一次读只记基线 */
  async function pollClipboard(generation) {
    if (!state.connected || socket === undefined || clipboard?.read === undefined) return
    let reply
    try {
      reply = await clipboard.read()
      if (generation !== clipboardGeneration) return
      clipboardFailed = false
    } catch (error) {
      if (generation !== clipboardGeneration) return
      if (!clipboardFailed) fail(error)
      clipboardFailed = true
      return
    }
    if (reply === undefined) return
    const seq = Number(reply.seq) || 0
    if (clipboardSeq === undefined) {
      clipboardSeq = seq
      clipboardText = typeof reply.text === 'string' ? reply.text : ''
      return
    }
    if (seq === clipboardSeq) return
    clipboardSeq = seq
    // 图片等非文本内容不动对端文本
    if (reply.hasText === false) return
    if (Number(reply.length) > MAX_CLIPBOARD_UNITS) {
      logger?.debug?.('[pcwork] 观看端剪贴板超过 4096 字符，跳过同步')
      return
    }
    const text = typeof reply.text === 'string' ? reply.text : ''
    if (text === clipboardText) return
    clipboardText = text
    if (socket !== undefined) socket.write(clipboardLine(text))
  }

  function scheduleClipboard(generation) {
    clipboardTimer = setTimeout(async () => {
      clipboardTimer = undefined
      const previous = clipboardPollInFlight ?? Promise.resolve()
      const poll = previous.then(() => pollClipboard(generation))
      clipboardPollInFlight = poll
      try {
        await poll
      } catch (error) {
        if (generation === clipboardGeneration) fail(error)
      } finally {
        if (clipboardPollInFlight === poll) clipboardPollInFlight = undefined
      }
      if (generation === clipboardGeneration) scheduleClipboard(generation)
    }, clipboardPollMs)
  }

  function startClipboard() {
    stopClipboard()
    if (clipboard?.read === undefined) return
    clipboardSeq = undefined
    scheduleClipboard(clipboardGeneration)
  }

  function stopClipboard() {
    clipboardGeneration += 1
    if (clipboardTimer !== undefined) {
      clearTimeout(clipboardTimer)
      clipboardTimer = undefined
    }
    clipboardSeq = undefined
  }

  /** 安全桌面：状态变化推 S 行，帧按 seq 推 base64 JPEG 的 F 行 */
  async function pollSecure(generation) {
    if (!state.connected || socket === undefined || secure?.state === undefined) return
    let info
    try {
      info = await secure.state()
    } catch {
      info = undefined
    }
    if (generation !== secureGeneration) return
    const active = info?.active === true
    if (active !== secureActive) {
      secureActive = active
      secureSeq = undefined
      if (active) {
        sendControl(`S 1 ${Math.round(Number(info.width) || 0)} ${Math.round(Number(info.height) || 0)}`)
      } else {
        sendControl('S 0')
      }
    }
    if (!active || secure?.frame === undefined || info?.failed === true) return
    const seq = info?.seq
    if (seq !== undefined && seq === secureSeq) return
    let bytes
    try {
      bytes = await secure.frame()
    } catch {
      bytes = null
    }
    if (generation !== secureGeneration || !state.connected || socket === undefined) return
    if (bytes === null || bytes === undefined || bytes.length === 0) return
    if (seq !== undefined) secureSeq = seq
    if (socket.writableLength > SECURE_MAX_BACKLOG) return
    socket.write(`F ${Buffer.from(bytes).toString('base64')}\n`)
  }

  function scheduleSecure(generation) {
    secureTimer = setTimeout(async () => {
      secureTimer = undefined
      const previous = securePollInFlight ?? Promise.resolve()
      const poll = previous.then(() => pollSecure(generation))
      securePollInFlight = poll
      try {
        await poll
      } catch {
        // 轮询失败按没有安全桌面处理，下一次继续
      } finally {
        if (securePollInFlight === poll) securePollInFlight = undefined
      }
      if (generation === secureGeneration) scheduleSecure(generation)
    }, securePollMs)
  }

  function startSecure() {
    stopSecure()
    if (secure?.state === undefined) return
    scheduleSecure(secureGeneration)
  }

  function stopSecure() {
    secureGeneration += 1
    if (secureTimer !== undefined) {
      clearTimeout(secureTimer)
      secureTimer = undefined
    }
    secureActive = false
    secureSeq = undefined
  }

  function handle(conn) {
    if (state.connected) {
      conn.destroy()
      return
    }
    socket = conn
    conn.setEncoding('utf8')
    let buffer = ''
    let authed = false
    conn.on('error', () => {})
    conn.on('close', () => {
      if (socket === conn) {
        socket = undefined
        state.connected = false
        stopClipboard()
        stopSecure()
        onDisconnect?.()
      }
    })
    conn.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > MAX_BUFFER) {
        conn.destroy()
        return
      }
      for (;;) {
        const at = buffer.indexOf('\n')
        if (at < 0) break
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (line.length === 0) continue
        if (!authed) {
          if (line !== token) {
            state.rejected += 1
            conn.destroy()
            return
          }
          authed = true
          state.connected = true
          viewerState.decode = undefined
          viewerState.backend = undefined
          viewerState.fallbackReason = undefined
          if (streamPort !== undefined) sendControl(`p ${streamPort}`)
          if (desktopSize !== undefined) sendControl(`g ${desktopSize.width} ${desktopSize.height}`)
          const holder = controlHolder?.()
          if (holder !== undefined) sendControl(`control ${holder}`)
          if (bannerLine !== undefined) sendControl(bannerLine)
          startClipboard()
          startSecure()
          continue
        }
        Promise.resolve(dispatch(line)).catch(fail)
      }
    })
  }

  return {
    /** 开桥并返回观看端要用的端口与令牌；并发调用共用同一次启动 Promise */
    open() {
      if (server !== undefined && port !== undefined) return Promise.resolve({ port, token })
      if (openPromise !== undefined) return openPromise
      const nextServer = createServer(handle)
      nextServer.on('error', fail)
      server = nextServer
      token = randomBytes(16).toString('hex')
      const pending = new Promise((resolve, reject) => {
        nextServer.once('error', reject)
        nextServer.listen(0, '127.0.0.1', () => {
          nextServer.removeListener('error', reject)
          resolve()
        })
      }).then(() => {
        if (server !== nextServer) throw new Error('观看端输入桥在启动期间已关闭')
        port = nextServer.address().port
        return { port, token }
      }, (error) => {
        if (server === nextServer) {
          server = undefined
          token = undefined
          port = undefined
        }
        try { nextServer.close() } catch { /* 未监听成功时 close 可能报未启动 */ }
        nextServer.closeAllConnections?.()
        throw error
      }).finally(() => {
        if (openPromise === pending) openPromise = undefined
      })
      openPromise = pending
      return pending
    },
    /** 观看端被关掉或会话结束时调用：断开连接并停掉监听 */
    close() {
      stopClipboard()
      stopSecure()
      socket?.destroy()
      socket = undefined
      state.connected = false
      openPromise = undefined
      if (server !== undefined) {
        try { server.close() } catch { /* 并发启动中途关闭时忽略未监听错误 */ }
        server.closeAllConnections?.()
        server = undefined
      }
      token = undefined
      port = undefined
      streamPort = undefined
      desktopSize = undefined
      bannerLine = undefined
      // 不把上一条观看连接没投完的输入带进下一次：新窗口从空白队列开始
      inputTail = Promise.resolve()
      lastMoveBatch = undefined
      lastX = 0
      lastY = 0
      viewerState.decode = undefined
      viewerState.backend = undefined
      viewerState.fallbackReason = undefined
    },
    /** 流重启后更新原帧端口；观看端下次连上也会收到 */
    setStreamPort,
    /** 桌面尺寸变了更新输入换算基准 */
    setDesktopSize,
    /** 更新观看端顶部提示条的标题与主操作文案；已连接立即推，未连接记住待认证后补发 */
    setBanner(title, actionLabel, { force = false } = {}) {
      const line = bannerControlLine(title, actionLabel)
      if (!force && line === bannerLine) return
      bannerLine = line
      sendControl(line)
    },
    state() {
      const status = { ...state, port }
      if (viewerState.decode !== undefined) status.decode = viewerState.decode
      if (viewerState.backend !== undefined) status.backend = viewerState.backend
      if (viewerState.fallbackReason !== undefined) status.fallbackReason = viewerState.fallbackReason
      return status
    },
  }
}
