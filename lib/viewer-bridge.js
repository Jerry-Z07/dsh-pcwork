// 原生观看端的输入回传与剪贴板同步：观看端只连本机回环桥，
// 输入由插件按现有 input 通道投递，剪贴板由 helper 写进独立桌面。
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'

const MAX_CLIPBOARD_UNITS = 4096
const MAX_BUFFER = MAX_CLIPBOARD_UNITS * 6 + 1024
const CLIPBOARD_POLL_MS = 500

/** 把按钮编号映射成 input 通道认识的名字 */
const BUTTONS = ['left', 'middle', 'right']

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
 *   logger?: object,
 *   clipboardPollMs?: number,
 * }} deps
 */
export function createViewerBridge({ input, clipboard, logger, clipboardPollMs = CLIPBOARD_POLL_MS }) {
  let server
  let socket
  let token
  let port
  let lastX = 0
  let lastY = 0
  let moveInFlight = false
  let pendingMove
  let clipboardTimer
  let clipboardSeq
  let clipboardText = ''
  let clipboardFailed = false
  let clipboardQueue = Promise.resolve()
  const state = { connected: false, rejected: 0, lastError: undefined }

  const fail = (error) => {
    state.lastError = error?.message ?? String(error)
    logger?.debug?.(`[pcwork] 观看端输入桥：${state.lastError}`)
  }

  /** 鼠标移动只保证最新位置送达：一次投递还没返回时，后来的位置只保留最后一个 */
  async function dispatchMove() {
    if (moveInFlight) return undefined
    moveInFlight = true
    try {
      while (pendingMove !== undefined) {
        const point = pendingMove
        pendingMove = undefined
        await input('move', point)
      }
    } finally {
      moveInFlight = false
    }
  }

  /** 逐条投递；顺序由观看端的发送顺序保证，这里不再排队 */
  async function dispatch(line) {
    const [head, ...rest] = line.split(' ')
    const n = rest.map((value) => Number(value))
    if (head === 'm' && n.length === 2 && Number.isFinite(n[0]) && Number.isFinite(n[1])) {
      lastX = Math.round(n[0])
      lastY = Math.round(n[1])
      pendingMove = { x: lastX, y: lastY }
      return dispatchMove()
    }
    if ((head === 'd' || head === 'u') && n.length === 1) {
      const button = BUTTONS[n[0]]
      if (button === undefined) return undefined
      return input(head === 'd' ? 'mousedown' : 'mouseup', { x: lastX, y: lastY, button })
    }
    if (head === 'w' && n.length === 1 && Number.isFinite(n[0])) {
      return input('wheel', { delta: Math.round(n[0]), x: lastX, y: lastY })
    }
    if ((head === 'k' || head === 'K') && n.length >= 1 && Number.isFinite(n[0])) {
      return input(head === 'k' ? 'keydown' : 'keyup', { vk: Math.round(n[0]) })
    }
    if (head === 't' && rest.length > 0) {
      const text = parseUnits(rest)
      if (text === undefined) return undefined
      return input('type', { text })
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
  async function pollClipboard() {
    if (!state.connected || socket === undefined || clipboard?.read === undefined) return
    let reply
    try {
      reply = await clipboard.read()
      clipboardFailed = false
    } catch (error) {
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

  function startClipboard() {
    stopClipboard()
    if (clipboard?.read === undefined) return
    clipboardSeq = undefined
    clipboardTimer = setInterval(() => { void pollClipboard() }, clipboardPollMs)
  }

  function stopClipboard() {
    if (clipboardTimer !== undefined) {
      clearInterval(clipboardTimer)
      clipboardTimer = undefined
    }
    clipboardSeq = undefined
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
          startClipboard()
          continue
        }
        Promise.resolve(dispatch(line)).catch(fail)
      }
    })
  }

  return {
    /** 开桥并返回观看端要用的端口与令牌 */
    async open() {
      if (server !== undefined) return { port, token }
      token = randomBytes(16).toString('hex')
      server = createServer(handle)
      server.on('error', fail)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      port = server.address().port
      return { port, token }
    },
    /** 观看端被关掉或会话结束时调用：断开连接并停掉监听 */
    close() {
      stopClipboard()
      socket?.destroy()
      socket = undefined
      state.connected = false
      if (server !== undefined) {
        server.close()
        server = undefined
      }
      token = undefined
      port = undefined
    },
    state() {
      return { ...state, port }
    },
  }
}
