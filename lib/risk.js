// 同身份互踢：有一类程序对「一个用户」只认一个实例，第二个实例启动时会让前一个实例退出登录。
//
// 独立桌面跑的是同一个用户，所以在那块桌面里打开它、或者把它的窗口接管过来，
// 都可能让用户正在用的那一份掉线（企业微信最常见：另一处登录会把这边踢出去）。
// 这件事没法靠「这台机器上有没有装」判断，也读不到对方的在线状态，只能按名字认。
//
// 认不准的场合一律不判：漏一次只是没提醒，误拦一次会把正常流程堵死。

/**
 * @typedef {object} SingleInstanceApp
 * @property {string} id
 * @property {string} label 给模型与用户对齐用的名字，ackRisk 认的就是它
 * @property {string[]} exe 可执行文件名（小写，不含路径）
 * @property {string[]} classes 窗口类名（精确匹配）
 * @property {string[]} titles 标题片段（子串匹配）
 */

/** 名单保持短：只收「同账号多开会互相踢」的即时通讯与协作程序。 */
export const SINGLE_INSTANCE_APPS = [
  { id: 'wecom', label: '企业微信', exe: ['wxwork.exe'], classes: ['WeWorkWindow'], titles: ['企业微信'] },
  { id: 'wechat', label: '微信', exe: ['wechat.exe'], classes: ['WeChatMainWndForPC'], titles: ['微信'] },
  { id: 'dingtalk', label: '钉钉', exe: ['dingtalk.exe'], classes: ['StandardFrame_DingTalk'], titles: ['钉钉'] },
  { id: 'qq', label: 'QQ', exe: ['qq.exe', 'qqnt.exe'], classes: ['TXGuiFoundation'], titles: ['QQ'] },
  { id: 'feishu', label: '飞书', exe: ['feishu.exe', 'lark.exe'], classes: [], titles: ['飞书', 'Feishu', 'Lark'] },
]

function basename(value) {
  if (typeof value !== 'string' || value.length === 0) return ''
  const parts = value.split(/[\\/]/)
  return parts[parts.length - 1].toLowerCase()
}

/**
 * 认一个窗口/进程/启动目标是不是名单里的单实例程序。
 * 只读取能获取名称的字段；坐标、句柄、token 这类不参与。
 * @param {{exe?: string, app?: string, title?: string, class?: string}} fields
 * @returns {(SingleInstanceApp & {matched: string})|undefined}
 */
export function singleInstanceOf(fields = {}) {
  const exe = basename(fields.exe)
  const className = typeof fields.class === 'string' ? fields.class : ''
  const haystack = `${fields.app ?? ''} ${fields.title ?? ''}`.toLowerCase()

  for (const app of SINGLE_INSTANCE_APPS) {
    if (exe.length > 0 && app.exe.includes(exe)) return { ...app, matched: exe }
    if (className.length > 0 && app.classes.includes(className)) return { ...app, matched: className }
    for (const title of app.titles) {
      if (haystack.includes(title.toLowerCase())) return { ...app, matched: title }
    }
  }
  return undefined
}

/**
 * 调用方已经确认过的那几个。`ackRisk: '企业微信'`、`['企业微信', '微信']`、
 * 或 `'*'`（这一轮都认了）三种写法都收。
 * @param {unknown} value
 * @returns {Set<string>}
 */
export function acknowledged(value) {
  const out = new Set()
  const push = (item) => {
    if (typeof item === 'string' && item.trim().length > 0) out.add(item.trim())
  }
  if (Array.isArray(value)) for (const item of value) push(item)
  else push(value)
  return out
}

/**
 * 一次动作会不会踢掉用户那边的登录。命中返回原因，由动作总线折成 needs_confirmation。
 * 两个桌面都判：踢掉的是同一个账号，落在那块桌面上并不影响后果。
 * @param {{params?: object, observation?: {title?: string}|null}} request
 * @returns {{category: 'single_instance', app: string, matched: string, message: string}|null}
 */
export function assessSameIdentity({ params, observation } = {}) {
  const app = singleInstanceOf({
    exe: params?.exe,
    app: params?.app,
    title: params?.title ?? observation?.title,
    class: params?.class,
  })
  if (app === undefined) return null
  return {
    category: 'single_instance',
    app: app.label,
    matched: app.matched,
    message: `这是单实例程序：同一个账号在另一处打开会把这边挤下线。先询问用户，同意后带 ackRisk: ["${app.label}"] 重试`,
  }
}