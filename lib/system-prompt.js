/**
 * 系统提示里的 pcwork 段落。只写加载技能之前就要生效的规则：桌面的唯一性与代价、
 * pcwork_wait 的交接用法、主桌面归属、先试命令行。通道用法在 pcwork-desktop 技能正文里。
 *
 * 主桌面归属按官方 CUA 是否可用分流：CUA 注册上 provider 时用户自己的桌面归它，
 * 本插件的主桌面通道降为回退；CUA 不在时维持原来的写法。
 */

import { toolVisible } from './tool-visibility.js'

/**
 * 官方 CUA 可用时的写法：先走 CUA，做不了才退回本插件，退回时规则照旧。
 * 同意与在用窗口按官方 computer-use 的口径：用户点名窗口就是同意，在用窗口当只读。
 */
const CUA_FALLBACK = 'CUA 因为应用未授权、目标窗口提权、连接失败做不了时，才退回 desktop:"main"，并在回包说明原因；用户点名要用 pcwork 的主桌面时照做。退回时照旧：只开放 snapshot / ui / input，动作要带 snapshot 返回的 observation。用户点名了窗口、或说了就在这个窗口里做，就是同意，直接带 allowTakeover: true 开始，先说一句从哪个窗口开始、在里面动键鼠会把桌面拿回去；没有点名时第一次动键鼠前先询问，同意后同样带 allowTakeover: true。用户正在用的窗口当只读，需要它而用户没交给你时先问。碰到更高完整性级别的窗口同样先询问，同意后带 allowElevate: true。用户一碰键鼠，桌面就交还（preempted），停下问是否继续。'

const CUA_ENTRY = {
  cua_run_code: '用户自己的桌面走官方 CUA：调用 cua_run_code 工具。',
  cua: '用户自己的桌面走官方 CUA：调用 cua 工具。',
  run_code: '用户自己的桌面走官方 CUA：在 run_code 里用 cua（tools.cua）。',
}

function cuaMainText(mode) {
  const entry = CUA_ENTRY[mode]
  return `\n${entry === undefined ? '用户自己的桌面走官方 CUA：普通会话用 cua_run_code，PTC 会话在 run_code 里用 cua。' : entry}${CUA_FALLBACK}`
}

/** 没有官方 CUA 时的写法：主桌面是本插件自己的一档 */
const PCWORK_MAIN = '\ndesktop:"main" 是用户正在使用的主桌面。只开放 snapshot / ui / input；命令行与会话控制仍在独立桌面。动作要带 snapshot 返回的 observation。用户点名了窗口、或说了就在这个窗口里做，就是同意，直接带 allowTakeover: true 开始，先说一句从哪个窗口开始、在里面动键鼠会把桌面拿回去；没有点名时第一次动键鼠前先询问，同意后同样带 allowTakeover: true。用户正在用的窗口当只读，需要它而用户没交给你时先问。碰到更高完整性级别的窗口（任务管理器、管理员程序）同样先询问，同意后带 allowElevate: true 才拉起提权代理（一次 UAC）。高危动作要用户确认。用户一碰键鼠，桌面就交还（preempted，屏幕右上角的牌子转橙并显示「继续」「收工」），停下问是否继续。'

export function registerSystemPrompt(ctx, getApplied, cua, { exposes = () => true } = {}) {
  // 这块桌面是真实登录、全局唯一、活着会挡住远程控制软件，靠用户记住或模型记住都不可靠，
  // 所以「用完立刻 close」和自动注销时限一起交给模型。
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'tool:pcwork_session',
      order: promptCtx.systemPrompt.getSectionOrder('TOOLS_SDK'),
      text: ({ scope }) => {
        const visible = (name, flag) => toolVisible(ctx, name, scope, exposes(flag))
        if (!visible('pcwork_session', 'exposeSessionTool')) return ''
        const exec = !visible('pcwork_exec', 'exposeExecTool')
          ? ''
          : '\n能用命令行或脚本完成的事，用 pcwork_exec 在会话里跑一遍取 stdout，不要截取画面配坐标点击。'
        const wait = !visible('pcwork_wait', 'exposeInputTool')
          ? ''
          : '\n需要用户接着操作时用 pcwork_wait 把桌面交还，等用户点「继续」；它只做交接，别当等待工具用。'
        // PTC 会话里技能工具和别的工具一样是 run_code 的绑定，不走本插件的开关
        const skill = !toolVisible(ctx, 'skill', scope, true)
          ? ''
          : '\n决定开桌面之前先加载 pcwork-desktop 技能：什么时候值得开、开之前要确认什么、开之后各通道怎么走都在里面。'
        // 每次请求求值：CUA 的 provider 与当前会话 scope 的工具/绑定都可能在会话中途变化
        const cuaMode = typeof cua?.mode === 'function'
          ? cua.mode(scope)
          : (cua?.available?.() === true ? 'any' : undefined)
        const cuaOn = cuaMode !== undefined
        const intro = cuaOn
          ? 'pcwork_* 操作插件自己的独立桌面；用户正在用的那块桌面走官方 CUA。'
          : 'pcwork_* 操作两块桌面。'
        return `${intro}\n默认 desktop:"virtual" 是插件自己的独立登录桌面。全局只能存在一个；它活着时，远程控制软件连进来会落到它上面；PCWork 在空闲 ${Math.round(getApplied().idleCloseSeconds)} 秒后自动注销。桌面全机唯一，做完事立刻 pcwork_session close。确实要跨过这段空闲继续用时才 renew 续期（单次最长 ${Math.round(getApplied().idleRenewMaxSeconds)} 秒），续期不是留着桌面的理由，用完一样立刻 close。${cuaOn ? cuaMainText(cuaMode) : PCWORK_MAIN}${exec}${wait}${skill}`
      },
    }), 'pcwork: prompt section')
  })
}
