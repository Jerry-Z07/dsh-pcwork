// 请求协助的页面判断：只看页面事实（登录墙、验证码、拦截页），不靠模型猜。
// 用户处理完点「操作完成」后重新探测一次，确认页面已经可以继续。
import { evaluateOnPage } from './cdp.js'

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

/** 探一次页面：CDP 求值 + 立刻给判断。端口上没有页面就回 undefined，由调用方决定报什么 */
export async function probePage(port, options = {}) {
  const probe = await evaluateOnPage(port, PAGE_PROBE, {
    timeoutMs: options.timeoutMs ?? 5000,
    urlContains: options.urlContains,
  })
  return probe
}