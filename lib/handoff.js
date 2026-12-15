// 接管协议：网页阻止用户继续操作（登录墙、验证码、风控拦截、隐性阻塞）时，把控制权交还给用户，
// 用户弄完再重新观测接着干。交接期间不 detach CDP，所以回来时是同一个浏览器、同一份登录态。
import { evaluateOnPage } from './cdp.js'

/** 状态机：idle → observing → awaiting_user → resuming → done */
export const HANDOFF_STATES = ['idle', 'observing', 'awaiting_user', 'resuming', 'done']

/** 失败原因码，与动作总线的原因码同一套命名习惯 */
export const HANDOFF_REASONS = {
  notReady: 'handoff_not_ready',
  unsupported: 'handoff_unsupported',
  busy: 'handoff_busy',
  stillBlocked: 'handoff_still_blocked',
  transport: 'handoff_transport',
  timeout: 'user_timeout',
  cancelled: 'handoff_cancelled',
}

/** 页面特征：不改配置的话按这批规则判断，字符串都是页面上真实会出现的字样 */
const URL_HINTS = [
  [/\/login|\/signin|\/sign-in|\/auth|\/passport|\/sso/i, 'login'],
  [/\/verify|\/challenge|\/captcha|\/risk|\/security-check/i, 'captcha'],
]
// 「已登录」「登录成功」「退出登录」这类字样说明墙已经过了，不能当成还在登录页
const LOGGED_IN_TEXT = /已登录|登录成功|退出登录|Sign out|Log out|Signed in/gi
const CAPTCHA_SRC = /recaptcha|hcaptcha|geetest|turnstile|challenges\.cloudflare|\/captcha/i
const CAPTCHA_TEXT = /验证码|滑动验证|拖动滑块|人机验证|安全验证|点击完成验证|请完成下方验证/
const BLOCKED_TEXT = /访问被拒绝|拒绝访问|Access Denied|请求过于频繁|操作过于频繁|检测到异常|存在风险|异常流量/
const LOGIN_TEXT = /登录|登陆|Sign in|Log in/

/** 在页面里收集判断依据。返回的必须是可 JSON 序列化的纯值（CDP returnByValue） */
export const PAGE_PROBE = `(() => {
  const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 4000)
  const frames = Array.from(document.querySelectorAll('iframe,script'))
    .map((el) => el.src || el.getAttribute('data-src') || '')
    .filter((src) => src.length > 0)
  const passwordInputs = document.querySelectorAll('input[type=password]').length
  return {
    url: String(location.href),
    title: String(document.title || ''),
    text,
    passwordInputs,
    frames,
    readyState: String(document.readyState),
    elementCount: document.querySelectorAll('*').length,
  }
})()`

/**
 * 判断页面有没有需要用户接管的信号。纯函数，便于单测；返回 undefined 表示这一页 Agent 自己能继续。
 *
 * 地址只作证据、不作判据：过完墙之后地址常常还是 /login，光凭地址会把「已经能干活」的页面
 * 又推回给用户。要有密码框、登录字样、验证码、拦截字样这类实体信号才算墙。
 */
export function detectObstacle(probe, options = {}) {
  if (probe === undefined || probe === null) return undefined
  const url = String(probe.url ?? '')
  const text = String(probe.text ?? '')
  const title = String(probe.title ?? '')
  const frames = Array.isArray(probe.frames) ? probe.frames : []
  const passwordInputs = Number(probe.passwordInputs ?? 0)
  const stripped = text.replace(LOGGED_IN_TEXT, ' ')
  const evidence = []

  const captchaFrame = frames.find((src) => CAPTCHA_SRC.test(String(src)))
  const captcha = captchaFrame !== undefined || CAPTCHA_TEXT.test(text) || CAPTCHA_TEXT.test(title)
  if (captchaFrame !== undefined) evidence.push(`验证码 iframe: ${String(captchaFrame).slice(0, 120)}`)
  if (CAPTCHA_TEXT.test(text) || CAPTCHA_TEXT.test(title)) evidence.push('页面要求完成人机验证')

  const blocked = BLOCKED_TEXT.test(text)
  if (blocked) evidence.push('页面写着拒绝访问 / 请求过于频繁')

  const login = passwordInputs > 0 || LOGIN_TEXT.test(stripped)
  if (passwordInputs > 0) evidence.push(`页面有 ${passwordInputs} 个密码输入框`)
  if (passwordInputs > 0 && LOGIN_TEXT.test(stripped)) evidence.push('页面上有登录字样与密码框')
  else if (passwordInputs === 0 && LOGIN_TEXT.test(stripped)) evidence.push('页面上有登录字样')
  if (options.stalled === true) evidence.push(`页面连续 ${options.stallCount ?? '?'} 次观测没有变化`)

  if (!captcha && !blocked && !login && options.stalled !== true) return undefined
  // 地址命中只用来补充证据，让操作者知道为什么这么判断
  for (const [pattern, kind] of URL_HINTS) {
    if (pattern.test(url)) evidence.push(`地址像${kind === 'login' ? '登录' : '验证'}页: ${url.slice(0, 120)}`)
  }
  const kind = captcha ? 'captcha' : (blocked ? 'blocked' : (options.stalled === true ? 'stalled' : 'login'))
  return { kind, evidence }
}

/** 页面指纹：只取会影响判断的字段，用来发现「连着几次都没变化」 */
export function pageFingerprint(probe) {
  if (probe === undefined || probe === null) return ''
  return [
    String(probe.url ?? ''),
    String(probe.title ?? ''),
    Number(probe.passwordInputs ?? 0),
    Array.isArray(probe.frames) ? probe.frames.length : 0,
    String(probe.text ?? '').length,
    Number(probe.elementCount ?? 0),
    String(probe.readyState ?? ''),
  ].join('|')
}

/** 一句可读文本：说明用户在何处操作以及 Agent 在等待什么 */
export function handoffMessage(obstacle) {
  if (obstacle === undefined) return '这一页没有需要用户处理的信号。'
  const head = {
    login: '页面停在登录墙前',
    captcha: '页面要求完成人机验证',
    blocked: '页面拦住了自动化访问',
    stalled: '页面连续几次都没有变化',
  }[obstacle.kind] ?? '页面需要用户处理'
  return `${head}，请在窗口里处理完再继续；我这边不关浏览器、不换会话，你处理完我重新观测整页。`
}

/**
 * 状态机本体。只记状态与计数，真正的探测交给调用方注入（页面/桌面各有一套）。
 */
export function createHandoff(options = {}) {
  const stallLimit = options.stallLimit ?? 3
  const now = options.now ?? (() => Date.now())
  let state = 'idle'
  let lastFingerprint
  let stallCount = 0
  let obstacle
  let since
  let transitions = []

  function move(next) {
    if (!HANDOFF_STATES.includes(next)) throw new Error(`未知的接管状态：${next}`)
    transitions.push({ from: state, to: next, at: new Date(now()).toISOString() })
    if (transitions.length > 20) transitions = transitions.slice(-20)
    state = next
    return state
  }

  return {
    get state() {
      return state
    },
    get obstacle() {
      return obstacle
    },
    get stallCount() {
      return stallCount
    },
    get since() {
      return since
    },
    get transitions() {
      return transitions.slice()
    },
    /** 观测一次：更新卡住计数，返回是否该交给用户 */
    observe(probe) {
      const fingerprint = pageFingerprint(probe)
      if (fingerprint === lastFingerprint) stallCount += 1
      else stallCount = 0
      lastFingerprint = fingerprint
      const stalled = stallCount >= stallLimit
      obstacle = detectObstacle(probe, { stalled, stallCount })
      if (state === 'idle') move('observing')
      return { obstacle, stallCount, stalled }
    },
    /** 决定交接：没有拦截信号时返回 handoff_not_ready，避免在无拦截时请求用户接管 */
    begin() {
      if (obstacle === undefined) {
        return { ok: false, state, reason: HANDOFF_REASONS.notReady, detail: '页面没有需要用户接管的信号（登录墙 / 验证码 / 拦截页 / 长时间无变化）' }
      }
      since = new Date(now()).toISOString()
      move('awaiting_user')
      return { ok: true, state, obstacle, message: handoffMessage(obstacle), since }
    },
    /** 用户处理完了：状态先转到 resuming，调用方重新观测后再 complete */
    resume() {
      if (state !== 'awaiting_user') {
        return { ok: false, state, reason: HANDOFF_REASONS.notReady, detail: `当前状态是 ${state}，没有在等用户` }
      }
      move('resuming')
      return { ok: true, state }
    },
    complete() {
      move('done')
      obstacle = undefined
      since = undefined
      return { ok: true, state }
    },
    cancel(detail) {
      move('done')
      const cancelled = { state, reason: HANDOFF_REASONS.cancelled, detail: detail ?? '交接被取消' }
      obstacle = undefined
      return cancelled
    },
    reset() {
      state = 'idle'
      obstacle = undefined
      since = undefined
      lastFingerprint = undefined
      stallCount = 0
      return state
    },
  }
}

/** 探一次页面：CDP 求值 + 立刻给判断。端口上没有页面就回 undefined，由调用方决定报什么 */
export async function probePage(port, options = {}) {
  const probe = await evaluateOnPage(port, PAGE_PROBE, {
    timeoutMs: options.timeoutMs ?? 5000,
    urlContains: options.urlContains,
  })
  return probe
}