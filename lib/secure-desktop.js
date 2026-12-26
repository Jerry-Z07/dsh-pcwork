// 安全桌面桥：UAC 的同意窗口出现在发起提权的那个会话，控制台会话与虚拟桌面各有一份。
// 这里让启动器在某个会话的同意窗口出现时用该会话的 winlogon 令牌起一个 helper，
// helper 只在那张安全桌面上抓帧、注入输入，帧和结果落盘，插件侧再转给各个预览面。
// helper 的输入走安全桌面自己的消息队列，不打开会话的输入桌面，因此不会把键鼠送进用户主桌面。

import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, stat, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { launcherRequest } from './launcher.js'

const STATUS_TTL_MS = 1200
const FRAME_FRESH_MS = 1500
const RESULT_TIMEOUT_MS = 5000
// 管道超时、正忙、连不上都是瞬时失败：保留上一次状态，按短间隔重试。
// 只有启动器真的不在（没装、被拒）才整段降级，且退避久一些，避免每次查询都撞一次管道。
const TRANSIENT_CODES = new Set(['launcher_timeout', 'launcher_pipe_busy', 'launcher_unreachable'])
const TRANSIENT_RETRY_MS = 2000
const UNAVAILABLE_RETRY_MS = 30000

/**
 * 安全桌面状态源。第一次取状态时才装载启动器；启动器不在时整体降级为不可用，
 * 不阻塞普通预览。要监视的会话由调用方通过 noteSession 报告，控制台会话由启动器自带。
 */
export class SecureDesktop {
  #ctx
  #options
  #dir
  #token
  #sessions = new Set()
  #ownSession
  #arming
  #armedKey
  #available = true
  #error
  #retryAt = 0
  #statusCache = { ok: false, armed: false, active: false, helpers: [] }
  #statusAt = 0
  #statusPending
  #disposed = false
  #disposing
  #lastState = { available: false, armed: false, active: false }
  #lastActiveAt
  #frameCache
  #frameKey
  #request

  constructor(ctx, options) {
    this.#ctx = ctx
    this.#options = options
    this.#dir = join(options.stateDir, 'secure-desktop')
    this.#token = randomBytes(24).toString('hex')
    // 测试可注入假启动器；生产走命名管道客户端
    this.#request = options.launcherRequest ?? launcherRequest
  }

  get dir() {
    return this.#dir
  }

  /**
   * 报告虚拟桌面所在的会话。预览面只代点这个会话的同意窗口：控制台会话的 UAC
   * 属于用户本人，Agent 不该从预览里点掉。
   */
  noteSession(session) {
    const id = Number(session)
    if (!Number.isInteger(id) || id <= 0) return
    this.#ownSession = id
    this.#sessions.add(id)
  }

  async #ensureArmed() {
    if (this.#disposed) return false
    const key = [...this.#sessions].sort((a, b) => a - b).join(',')
    if (this.#armedKey === key) return true
    if (this.#arming !== undefined) {
      const armed = await this.#arming
      return armed && !this.#disposed
    }
    if (Date.now() < this.#retryAt) return false
    this.#arming = (async () => {
      try {
        await mkdir(this.#dir, { recursive: true })
        await this.#request({ op: 'secure-arm', dir: this.#dir, token: this.#token, sessions: key }, 5000)
        if (this.#disposed) {
          await this.#request({ op: 'secure-stop', token: this.#token }, 2000).catch(() => {})
          return false
        }
        this.#armedKey = key
        this.#available = true
        this.#error = undefined
        this.#retryAt = 0
        return true
      } catch (error) {
        const transient = TRANSIENT_CODES.has(error.code)
        if (!transient) this.#available = false
        this.#error = error.message
        this.#retryAt = Date.now() + (transient ? TRANSIENT_RETRY_MS : UNAVAILABLE_RETRY_MS)
        this.#ctx.logger?.warn?.(`[pcwork] 安全桌面桥装载失败：${error.message}`)
        return false
      } finally {
        this.#arming = undefined
      }
    })()
    const armed = await this.#arming
    return armed && !this.#disposed
  }

  /** 提前装载监视器：UAC 出现时才装载会错过同意窗口的最初几百毫秒 */
  async warm() {
    await this.#ensureArmed()
  }

  /**
   * 启动器侧的活动状态。管道是一连接一请求，查询必须合并：并发调用共用同一次请求，
   * 否则预览帧与状态轮询会互相排队，谁都无法获取结果。
   */
  async #launcherStatus(force = false) {
    if (!force && Date.now() - this.#statusAt < STATUS_TTL_MS) return this.#statusCache
    if (this.#statusPending !== undefined) return await this.#statusPending
    this.#statusPending = (async () => {
      try {
        const reply = await this.#request({ op: 'secure-status', token: this.#token }, 2500)
        this.#statusCache = reply
        this.#error = undefined
      } catch (error) {
        // 查询失败不等于启动器丢了桥：把 armed 翻成 false 会让覆盖层整块消失，
        // 下一次查询再重新装载，一次抖动就变成整段不可用
        if (this.#statusCache?.ok !== true) {
          this.#statusCache = { ok: false, armed: false, active: false, helpers: [], error: error.message }
        }
      }
      this.#statusAt = Date.now()
      return this.#statusCache
    })()
    try {
      return await this.#statusPending
    } finally {
      this.#statusPending = undefined
    }
  }

  async #readStatus(session) {
    try {
      return JSON.parse(await readFile(join(this.#dir, `s${session}`, 'status.json'), 'utf8'))
    } catch {
      return undefined
    }
  }

  /**
   * 当前状态。active 必须同时满足启动器进程存活、该会话 helper 存活与心跳新鲜；
   * 抓帧失败状态例外，避免抓帧卡住时覆盖层消失。只认本虚拟桌面所在的会话。
   * force 跳过启动器结果的短时缓存，输入改投普通通道前用它复核一次。
   */
  async state({ force = false } = {}) {
    if (!(await this.#ensureArmed())) {
      return { available: false, armed: false, active: false, error: this.#error }
    }
    const launcher = await this.#launcherStatus(force)
    // 启动器重启后内存里的 arm 状态没了，这里跟着复位，下一次状态查询会重新装载。
    // 只有启动器明确回了 armed=false 才复位：查询失败时复位会连锁触发重装。
    if (launcher.ok === true && launcher.armed !== true) this.#armedKey = undefined
    const helpers = Array.isArray(launcher.helpers) ? launcher.helpers : []
    let active
    for (const helper of helpers) {
      const session = Number(helper.session)
      if (!Number.isInteger(session) || session <= 0) continue
      // 没报上子会话时也不退回控制台：控制台的 UAC 属于用户本人，预览面不该代看代点。
      if (this.#ownSession !== undefined) {
        if (session !== this.#ownSession) continue
      } else if (!this.#sessions.has(session)) {
        continue
      }
      const file = await this.#readStatus(session)
      if (file === undefined || file.active !== true) continue
      const stale = !Number.isFinite(file.updated) || Date.now() - file.updated >= FRAME_FRESH_MS
      // 抓帧失败时 helper 可能卡在抓帧调用里，failed 状态不走心跳过期，否则覆盖层会整块消失
      if (stale && file.failed !== true) continue
      if (active === undefined || (file.updated || 0) > (active.updated || 0)) active = { ...file, session }
    }
    if (active !== undefined) this.#lastActiveAt = Date.now()
    return {
      available: true,
      armed: launcher.armed === true,
      active: active !== undefined,
      session: active?.session,
      width: active?.width,
      height: active?.height,
      seq: active?.seq,
      updated: active?.updated,
      // 抓帧失败时 active 仍为 true，failed 让界面显示重试而不是当桌面已经消失
      failed: active?.failed === true,
      error: active?.failed === true ? active.error : undefined,
      sessions: helpers.map((helper) => helper.session).filter((id) => Number.isInteger(id)),
    }
  }

  /**
   * 输入热路径用的状态：最多等 ms 毫秒。超时按上一次看到的状态放行，
   * 查询本身继续跑，下一次输入就能读到新结果。启动器抖动时不让每次按键都跟着卡。
   */
  async stateWithin(ms, { force = false } = {}) {
    const pending = this.state({ force })
      .then((state) => { this.#lastState = state; return state })
      .catch(() => this.#lastState)
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(this.#lastState), ms)
      timer.unref?.()
    })
    try {
      return await Promise.race([pending, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 最近一次读到活动状态的时刻。输入在安全桌面刚活动过时不该因为一次空回答就改投普通 helper：
   * 普通 helper 不在安全桌面的输入桌面上，发出去的键鼠必然失败。
   */
  recentlyActive(ms = 5000) {
    return this.#lastActiveAt !== undefined && Date.now() - this.#lastActiveAt < ms
  }

  /** 最新一帧 JPEG；没有活动安全桌面时返回 null */
  async frame() {
    const state = await this.state()
    if (!state.active) return null
    const path = join(this.#dir, `s${state.session}`, 'frame.jpg')
    let info
    try {
      info = await stat(path)
    } catch {
      return null
    }
    // seq 只在抓帧成功时前进，用它做缓存键，与页面按状态取帧的版本号一致
    const stamp = state.seq !== undefined ? `seq:${state.seq}` : `mtime:${info.mtimeMs}`
    const key = `${state.session}:${stamp}`
    if (this.#frameCache !== undefined && this.#frameKey === key) return this.#frameCache
    const bytes = await readFile(path)
    this.#frameCache = bytes
    this.#frameKey = key
    return bytes
  }

  /** 把当前帧复制进快照目录，返回与普通快照相同的形状 */
  async shot() {
    const state = await this.state()
    if (!state.active) return null
    const source = join(this.#dir, `s${state.session}`, 'frame.jpg')
    const path = join(this.#options.snapshotDir, `secure_${Date.now()}.jpg`)
    await mkdir(this.#options.snapshotDir, { recursive: true })
    await copyFile(source, path)
    return { path, width: state.width, height: state.height, session: state.session }
  }

  /**
   * 向安全桌面发一条输入。启动器只负责落盘请求，helper 执行后写回结果，
   * 所以这里要等结果文件，不能把「已投递」当成「已生效」。
   */
  async input(payload, timeoutMs = RESULT_TIMEOUT_MS) {
    const state = await this.state()
    if (!state.active) {
      const error = new Error('当前没有活动的安全桌面（UAC 同意窗口没出现）')
      error.code = 'secure_inactive'
      throw error
    }
    let reply
    try {
      reply = await this.#request({ op: 'secure-input', token: this.#token, session: state.session, ...payload }, 3000)
    } catch (error) {
      if (error.code === 'secure_not_active') {
        const inactive = new Error('当前没有活动的安全桌面（UAC 同意窗口已关闭）')
        inactive.code = 'secure_inactive'
        throw inactive
      }
      throw error
    }
    const sessionDir = join(this.#dir, `s${reply.session ?? state.session}`)
    const resultPath = join(sessionDir, `input-res-${String(reply.id).padStart(8, '0')}.json`)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      let text
      try {
        text = await readFile(resultPath, 'utf8')
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40))
        continue
      }
      await rm(resultPath, { force: true }).catch(() => {})
      let result
      try {
        result = JSON.parse(text)
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 40))
        continue
      }
      // helper 回了 ok:false 说明键鼠没真的发出去（例如光标定位失败），不能当成已生效
      if (result.ok === false) {
        const failed = new Error(`安全桌面没有执行这条输入：${result.detail ?? result.error ?? '未知原因'}`)
        failed.code = result.error ?? 'secure_input_failed'
        throw failed
      }
      return result
    }
    const error = new Error('安全桌面没有在限定时间内返回输入结果')
    error.code = 'secure_input_timeout'
    throw error
  }

  async dispose() {
    if (this.#disposing !== undefined) return await this.#disposing
    this.#disposed = true
    this.#disposing = (async () => {
      if (this.#armedKey === undefined) return
      this.#armedKey = undefined
      await this.#request({ op: 'secure-stop', token: this.#token }, 2000).catch(() => {})
    })()
    return await this.#disposing
  }
}

/**
 * 安全桌面预览页：整页只显示 UAC 画面并把点击、滚轮、按键转成 helper 输入。
 * 预览路由只接 GET/HEAD，输入必须 POST 到面板 API，因此页面要知道 apiRoute。
 * @param {{apiRoute?: string}} [options]
 */
export function securePage({ apiRoute = '/pcwork/api' } = {}) {
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>PCWork · 安全桌面</title>
<style>
  :root { color-scheme: dark }
  html, body { height: 100%; margin: 0; }
  body { display: flex; flex-direction: column; background: #0b0b0b; color: #ddd; font: 13px/1.5 system-ui, sans-serif; }
  #stage { position: relative; flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  #screen { max-width: 100%; max-height: 100%; width: auto; height: auto; background: #000; cursor: default; touch-action: none; outline: none; }
  #hint { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); color: #bbb; font-size: 12px; background: rgba(20,20,20,.8); border: 1px solid #333; border-radius: 999px; padding: 5px 12px; pointer-events: none; }
  #keys { position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; }
</style>
</head>
<body>
<div id="stage">
  <img id="screen" alt="安全桌面画面" tabindex="0">
  <div id="hint" role="status" aria-live="polite">等待安全桌面…</div>
</div>
<textarea id="keys" aria-hidden="true" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
<script>
(function () {
  'use strict'
  var params = new URLSearchParams(location.search)
  var ticket = params.get('ticket') || ''
  var key = params.get('k') || ''
  var img = document.getElementById('screen')
  var hint = document.getElementById('hint')
  var keys = document.getElementById('keys')
  var base = new URL(location.pathname.replace(/\/?$/, '/'), location.origin)
  var query = ticket ? '?ticket=' + encodeURIComponent(ticket) : (key ? '?k=' + encodeURIComponent(key) : '')
  var apiRoute = ${JSON.stringify(apiRoute)}
  var active = false
  var failed = false
  var parentOrigin = ''
  var frameStamp = ''
  var stateTimer = 0
  var textBuffer = ''
  var textTimer = 0
  var lastMoveAt = 0

  function post(state) {
    if (window.parent === window || parentOrigin === '') return
    try {
      window.parent.postMessage({ type: 'pcwork-secure', active: state.active, failed: state.failed === true, session: state.session || 0, width: state.width || 0, height: state.height || 0 }, parentOrigin)
    } catch (e) { /* 父页面不可达时只影响覆盖层，不影响本页 */ }
  }

  // 面板的父页面是 dsh-app://app，和本页不同源；不能把 location.origin 当成父页面 origin。
  // 父页面先发一条 hello，本页记住来源，再按这个 origin 回状态。
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return
    var data = event.data
    if (!data || data.type !== 'pcwork-secure-hello') return
    if (!event.origin || event.origin === 'null') return
    parentOrigin = event.origin
    post({ active: active })
  })

  function show(text) { hint.textContent = text }

  // 后端错误可能是字符串、{code,message} 或任意对象；直接拼进提示会显示 [object Object]
  function describe(value) {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      if (typeof value.message === 'string' && value.message.length > 0) return value.message
      if (typeof value.error === 'string' && value.error.length > 0) return value.error
      try { return JSON.stringify(value) } catch (e) { return String(value) }
    }
    return String(value)
  }

  var ACTIVE_HINT = '安全桌面（UAC）：可直接点击和输入'
  var FAILED_HINT = '安全桌面画面抓取失败，正在重试'
  var WAITING_HINT = '等待安全桌面…'
  var hintTimer = 0
  // 输入失败必须让用户看见：原来 catch 全吞掉，点了没反应像是页面卡住
  function flash(text) {
    show(text)
    clearTimeout(hintTimer)
    hintTimer = setTimeout(function () {
      hintTimer = 0
      show(active ? (failed ? FAILED_HINT : ACTIVE_HINT) : WAITING_HINT)
    }, 2500)
  }

  function send(payload) {
    var url = apiRoute + '/secure/input' + query
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        // 200 也可能是 helper 报的失败：键鼠没发出去时不能当成已生效
        if (!response.ok || (body && body.ok === false)) {
          var reason = (body && (body.detail || body.error)) || ('HTTP ' + response.status)
          throw new Error(describe(reason))
        }
        return body
      })
    })
  }

  function flushText() {
    if (textBuffer.length === 0) return
    var text = textBuffer
    textBuffer = ''
    send({ cmd: 'type', text: text }).catch(function (error) { flash('输入没有生效：' + describe(error)) })
  }

  function queueText(text) {
    textBuffer += text
    clearTimeout(textTimer)
    textTimer = setTimeout(flushText, 40)
  }

  function showState(state) {
    failed = Boolean(state && state.failed)
    // 输入失败的提示要留满 2.5 秒，轮询不能马上把它盖掉
    if (hintTimer !== 0) return
    show(active ? (failed ? FAILED_HINT : ACTIVE_HINT) : WAITING_HINT)
  }

  function pollState() {
    fetch(new URL('state', base).href + query, { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null })
      .then(function (state) {
        var next = Boolean(state && state.active)
        if (next !== active) {
          active = next
          frameStamp = ''
          if (active) {
            img.focus()
          } else {
            failed = false
            img.removeAttribute('src')
          }
        }
        showState(state)
        if (active) {
          // 帧由状态驱动的 seq 触发，避免独立帧定时器跑到状态前面
          var stamp = state && state.seq !== undefined ? 'seq:' + state.session + ':' + state.seq : 'updated:' + ((state && state.updated) || 0)
          if (stamp !== frameStamp) {
            frameStamp = stamp
            loadFrame(stamp)
          }
        }
        post(state || { active: active })
      })
      .catch(function () {})
      .then(function () { stateTimer = setTimeout(pollState, active ? 150 : 700) })
  }

  function loadFrame(stamp) {
    if (!active) return
    var url = new URL('frame.jpg', base).href + (query ? query + '&' : '?') + 't=' + encodeURIComponent(stamp)
    var probe = new Image()
    probe.onload = function () { img.src = probe.src }
    probe.onerror = function () { frameStamp = '' }
    probe.src = url
  }

  // 画面按显示尺寸缩放，坐标换算成安全桌面的原始像素再发给 helper
  function point(event) {
    var rect = img.getBoundingClientRect()
    var width = img.naturalWidth || rect.width
    var height = img.naturalHeight || rect.height
    var x = Math.round((event.clientX - rect.left) * width / rect.width)
    var y = Math.round((event.clientY - rect.top) * height / rect.height)
    return { x: Math.max(0, Math.min(width - 1, x)), y: Math.max(0, Math.min(height - 1, y)) }
  }

  img.addEventListener('pointerdown', function (event) {
    if (!active) return
    event.preventDefault()
    img.focus()
    var at = point(event)
    var button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left'
    send({ cmd: 'click', x: at.x, y: at.y, button: button }).catch(function (error) { flash('点击没有生效：' + describe(error)) })
  })

  // 移动不算操作结果，失败不打断提示；50ms 节流避免高频指针事件写满输入队列
  img.addEventListener('pointermove', function (event) {
    if (!active) return
    var now = Date.now()
    if (now - lastMoveAt < 50) return
    lastMoveAt = now
    var at = point(event)
    send({ cmd: 'move', x: at.x, y: at.y }).catch(function () {})
  })

  img.addEventListener('wheel', function (event) {
    if (!active) return
    event.preventDefault()
    send({ cmd: 'wheel', delta: -event.deltaY, horizontal: Math.abs(event.deltaX) > Math.abs(event.deltaY) }).catch(function (error) { flash('滚轮没有生效：' + describe(error)) })
  }, { passive: false })

  var special = {
    Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
  }

  document.addEventListener('keydown', function (event) {
    if (!active) return
    if (event.ctrlKey || event.altKey || event.metaKey) return
    if (special[event.key] !== undefined) {
      event.preventDefault()
      flushText()
      send({ cmd: 'key', vk: special[event.key] }).catch(function (error) { flash('按键没有生效：' + describe(error)) })
      return
    }
    if (event.key && event.key.length === 1) {
      event.preventDefault()
      queueText(event.key)
    }
  })

  // 输入法候选与粘贴都走隐藏输入框，整段提交给 helper 的 Unicode 输入
  keys.addEventListener('input', function () {
    if (!active) return
    var text = keys.value
    keys.value = ''
    if (text.length > 0) queueText(text)
  })

  img.addEventListener('click', function () { keys.focus({ preventScroll: true }) })
  pollState()
})()
</script>
</body>
</html>`
}
