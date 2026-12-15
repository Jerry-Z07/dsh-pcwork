// 子会话名额的宿主侧控制：查询当前名额、按会话号注销。
// 背后是 native/out/pcwork-session-ctl.exe（只碰 WTSGetChildSessionId / WTSLogoffSession），
// 它不依赖侧车进程，所以侧车被强杀之后也能把名额收回。
// 工具缺失（没重新构建、或宿主不允许执行）时所有调用返回 undefined，调用方退回老路径，
// 缺少一个 exe 不应阻塞 open / close。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** 会话号 0 表示当前没有子会话（与 WTSGetChildSessionId 的语义一致） */
export class ChildSessionCtl {
  #options

  constructor(options) {
    this.#options = options
  }

  /**
   * 名额状态。`enumerated === false` 表示会话表里查不到这个号（注销不掉的残留），
   * `null` 表示查不了；`session` 是查到时读出的 state/user/domain。
   * @returns {Promise<{enabled: boolean, childSessionId: number, enumerated: boolean|null, session?: {id: number, state: string, user: string, domain: string}}|undefined>}
   *   工具不可用时 undefined
   */
  async status() {
    const reply = await this.#call(['status'], this.#options.commandTimeoutMs)
    return reply?.ok === true ? reply : undefined
  }

  /**
   * 当前宿主的令牌级别。宿主用它挑建会话路线：
   * 只有 Medium 的侧车能建出子会话，而「本地直起」继承宿主的级别、服务投递改的是
   * 另一份令牌，两者的级别并不相同。
   * @returns {Promise<{il: string, elevated: boolean}|undefined>} 工具不可用时 undefined
   */
  async token() {
    const reply = await this.#call(['token'], this.#options.commandTimeoutMs)
    return reply?.ok === true ? reply : undefined
  }

  /**
   * 幽灵残留的现场：整张会话表、名额号的每一项查询结果与 Win32 错误码。
   * 只在判定为残留时调用一句，结果落盘供以后比对。
   * @returns {Promise<object|undefined>} 工具不可用时 undefined
   */
  async diagnose() {
    const reply = await this.#call(['diag'], this.#options.commandTimeoutMs)
    return reply?.ok === true ? reply : undefined
  }

  /**
   * 注销子会话。给了 expect 时仅当名额仍属于该会话号时才执行注销。名额被别的程序
   * （远程控制软件、另一次 PCWork）换掉时 tool 会回 skipped，这里原样带出去。
   * @param {{ expect?: number, any?: boolean, waitMs: number }} request
   */
  async logoff({ expect, any = false, waitMs }) {
    if (any !== true && !(expect > 0)) {
      const error = new Error('注销子会话要么指定会话号（expect），要么显式 any')
      error.code = 'invalid_request'
      throw error
    }
    const args = ['logoff']
    if (any === true) args.push('--any')
    else args.push('--expect', String(expect))
    args.push('--wait-ms', String(waitMs))
    return await this.#call(args, waitMs + this.#options.commandTimeoutMs)
  }

  async #call(args, timeout) {
    try {
      const { stdout } = await run(this.#options.sessionCtlPath, args, {
        windowsHide: true,
        timeout,
        maxBuffer: 64 * 1024,
      })
      const line = stdout.trim().split('\n').pop() ?? ''
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }
}