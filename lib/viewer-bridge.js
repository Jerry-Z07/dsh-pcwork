// 原生观看端的输入回传：观看端只连本机回环桥，输入由插件按现有 input 通道投递。
// 走这里而不是让观看端自己 SendInput，是为了复用会话闸门、完整性判断与安全桌面逻辑。
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'

const MAX_LINE = 256

/** 把按钮编号映射成 input 通道认识的名字 */
const BUTTONS = ['left', 'middle', 'right']

/**
 * 起一条只收输入的回环桥。
 * @param {{ input: (action: string, params: object) => Promise<object>, logger?: object }} deps
 */
export function createViewerBridge({ input, logger }) {
  let server
  let socket
  let token
  let port
  let lastX = 0
  let lastY = 0
  const state = { connected: false, rejected: 0, lastError: undefined }

  const fail = (error) => {
    state.lastError = error?.message ?? String(error)
    logger?.debug?.(`[pcwork] 观看端输入桥：${state.lastError}`)
  }

  /** 逐条投递；顺序由观看端的发送顺序保证，这里不再排队 */
  async function dispatch(line) {
    const [head, ...rest] = line.split(' ')
    const n = rest.map((value) => Number(value))
    if (head === 'm' && n.length === 2 && Number.isFinite(n[0]) && Number.isFinite(n[1])) {
      lastX = Math.round(n[0])
      lastY = Math.round(n[1])
      return input('move', { x: lastX, y: lastY })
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
      const units = rest.map((value) => Number.parseInt(value, 16))
      if (!units.every((unit) => Number.isInteger(unit) && unit >= 0 && unit <= 0xffff)) return undefined
      return input('type', { text: String.fromCharCode(...units) })
    }
    return undefined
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
      }
    })
    conn.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > MAX_LINE * 64) {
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
