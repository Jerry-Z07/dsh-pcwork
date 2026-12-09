/**
 * 系统提示里的 pcwork 段落。模板按已注册的工具裁剪，空闲时限读 apply 的 applied 配置。
 */
export function registerSystemPrompt(ctx, getApplied) {
  // 规则要写进系统提示：这块桌面是真实登录、全局唯一、活着会挡住远程控制软件，
  // 靠用户记住或模型记住都不可靠，所以把「用完立刻 close」和自动注销时限一起交给模型。
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'tool:pcwork_session',
      order: promptCtx.systemPrompt.getSectionOrder('TOOLS_SDK'),
      text: ({ scope, toolSet }) => {
        if (ctx.tools.get('pcwork_session', scope, toolSet) === undefined) return ''
        const exec = ctx.tools.get('pcwork_exec', scope, toolSet) === undefined
          ? ''
          : '\n能用命令行或脚本完成的事，用 pcwork_exec 在会话里跑一遍取 stdout，不要截取画面配坐标点击。'
        const browser = ctx.tools.get('pcwork_browser', scope, toolSet) === undefined
          ? ''
          : '\n操作网页时用 pcwork_browser 起一个带调试端口的浏览器，按回包里的 attachCommand 用 playwright-cli 或 agent-browser 接管：整段流程一次跑完，不要截取画面点页面。'
        const ui = ctx.tools.get('pcwork_ui', scope, toolSet) === undefined
          ? ''
          : '\n有窗口界面但没有命令行接口的程序，先 pcwork_ui probe 看这棵树能不能用（rich=true）；能用就按 token 定位，别读图换算坐标。树被截断时用带 cut 的节点传 root 下钻；同一窗口连续读带 since:"latest" 只取变化；单元素状态用 get/wait，不重读整棵树。'
        // 同一回合发多个调用就是一个回合并发做 N 步，这是插件能拿到的最便宜的省回合手段；
        // 但批次的失败语义是「照发不误」，所以只对幂等序列推荐它。
        const batch = '\n连着做多步时，把它们放进同一条消息一起发：PCWork 按顺序执行、一起返回结果，不占多个回合。一步失败后面的仍会照发，所以删改、提交这类序列不要这样发。'
        // 线性流程用 ui_steps：它把「下一步依赖上一步结果」的序列压成一次调用，失败即停。
        const steps = ctx.tools.get('pcwork_ui_steps', scope, toolSet) === undefined
          ? ''
          : '\n一串前后依赖的界面操作（点开菜单→读列表→点其中一项→确认）用 pcwork_ui_steps 一次发完：它默认首错即停，读类步骤能带 expect 轮询，回包只给每步一行。要按中间结果分支或循环就别用它，那属于代码的事。'
        // 被接手之后正确的动作是等用户点按钮，不是自己重试
        const waited = ctx.tools.get('pcwork_wait', scope, toolSet) === undefined
          ? ''
          : '\n桌面被用户接手（preempted）之后别自己重试：调 pcwork_wait 等用户点「继续」，回来拿的是新观测，旧 token 与坐标都作废。轮到只有用户才能做的事（登录、验证码、输密码、需要用户确认的弹窗）也用它：带上 reason 说明要用户做什么，把桌面交出去，用户点「继续」你再接着干。别拿它当等待工具：等命令跑完用 pcwork_exec 的后台任务，等界面状态用 pcwork_ui wait。'
        // 独立桌面里用户不在场：要用户操作就把整块桌面交出去，别在无头会话里硬撞登录
        const handoff = ctx.tools.get('pcwork_handoff', scope, toolSet) === undefined
          ? ''
          : '\n独立桌面里用户不在场：登录、验证码、系统对话框这类只有用户能做、pcwork_wait 又等不到的，用 pcwork_handoff 把整块桌面交出去，把回包里的接手链接发给用户，等用户点完成后 resume 收尾。'
        // 通道路由：不确定该用哪条通道时先问一次，别靠记忆猜；建议可以否决
        const route = ctx.tools.get('pcwork_route', scope, toolSet) === undefined
          ? ''
          : '\n拿不准某件事该走命令行、CDP、UIA 还是截取画面时，先 pcwork_route 问一次（它复用 probe 缓存，几乎不花时间），按它给的理由选；ui 回 unresolved/unavailable/pixel 时也问它下一跳。跑通后用 action:"record" 记下配方。'
        // 桌面开不出来时正确的动作是把限制说清楚，不是改用主桌面顶替
        const setup = '\n独立桌面开不出来时先看 session 回包的 setup.state 与 setup.next：缺原生程序按 build 让用户构建，缺凭据、缺启动器或子会话开关按 install / credential 让用户在 PCWork 面板点对应按钮（会拉 UAC 或弹密码框，都要用户在本机），requires_reboot 只有重启能恢复，occupied 要排队或等对方 close。别改用 desktop:"main" 顶替：主桌面是用户正在用的那块，不是备用会话。'
        // 同身份多开会互踢：这类程序在另一个会话里起来，用户那边就掉线
        const identity = '\n在企业微信、微信、钉钉、QQ、飞书这类单实例程序里操作，或启动它们，会把用户那边的登录挤下线：先询问用户，同意后带 ackRisk: ["应用名"] 重试。'
        const task = ctx.tools.get('pcwork_task', scope, toolSet) === undefined
          ? ''
          : '\n一件事要五六步以上时先 pcwork_task create 一句话目标，再一轮轮 run：它管步数预算、只回一行一步的历史，收工前要求一次落在最后一次修改状态之后的截取画面。'
        const grant = ctx.tools.get('pcwork_grant', scope, toolSet) === undefined
          ? ''
          : '\n子代理动不了主桌面：被拒的回包里有 consent，子代理把它发给 lead，lead 用 pcwork_grant mint 询问用户签一张 grantToken，子代理带它重试。令牌绑死那个子会话、动作、窗口与次数，别签得比这段操作更宽。'
        return `pcwork_* 操作两块桌面。\n默认 desktop:"virtual" 是插件自己的独立登录桌面。全局只能存在一个；它活着时，远程控制软件连进来会落到它上面；PCWork 在空闲 ${Math.round(getApplied().idleCloseSeconds)} 秒后自动注销。桌面全机唯一，做完事立刻 pcwork_session close。确实要跨过这段空闲继续用时才 renew 续期（单次最长 ${Math.round(getApplied().idleRenewMaxSeconds)} 秒），续期不是留着桌面的理由，用完一样立刻 close。\ndesktop:"main" 接手用户正在使用的桌面。只开放 snapshot / ui / input；命令行与会话控制仍在独立桌面。动作要带 snapshot 返回的 observation。第一次动键鼠前先询问用户，同意后带 allowTakeover: true。碰到更高完整性级别的窗口（任务管理器、管理员程序）同样先询问，同意后带 allowElevate: true 才拉起提权代理（一次 UAC）。高危动作要用户确认。用户一碰键鼠，桌面就交还（preempted，屏幕右上角的牌子转橙并显示「继续」「收工」）。${exec}${browser}${ui}${steps}${route}${waited}${handoff}${task}${grant}${setup}${identity}${batch}\n只有画布、自绘界面、没有自动化接口的程序才用截取画面配坐标点击。`
      },
    }), 'pcwork: prompt section')
  })
}
