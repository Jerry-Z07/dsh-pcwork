/** 工具契约共用的 schema 与参数常量。 */

/** 动作落在哪个桌面：virtual=插件自己的独立桌面（默认），main=用户正在用的主桌面 */
export const DESKTOP_PARAM = {
  type: 'string',
  enum: ['virtual', 'main'],
  description: 'virtual 独立桌面（默认）；main 用户正在用的主桌面',
}

/** 只接独立桌面的工具用这条：显式传 main 会被 assertDesktopSupported 拒绝 */
export const VIRTUAL_DESKTOP_PARAM = {
  type: 'string',
  enum: ['virtual', 'main'],
  description: '只支持 virtual；main 会回 desktop_unsupported',
}

/** 观测号：pcwork_snapshot 返回的 observationId。带上它就表示「我基于这份观测在动」，过期直接回 stale */
export const OBSERVATION_PARAM = {
  type: 'string',
  description: 'snapshot 返回的观测号',
}

/** 子代理动主桌面的凭据：pcwork_grant 签发，主 Agent 转发 */
export const GRANT_TOKEN_PARAM = {
  type: 'string',
  description: '子代理操作主桌面用的令牌',
}

/**
 * 授权卡片上的一组答案：允许一次、拒绝，以及勾了「记住」之后的本会话内始终允许 / 始终拒绝。
 * 文案就是答案值，判断跟着一起改；DSH 要求这四条互不相同。
 */
export const GRANT_ALLOW = '允许一次'
export const GRANT_ALWAYS = '本会话内始终允许'
export const GRANT_DENY = '拒绝'
export const GRANT_DENY_ALWAYS = '本会话内始终拒绝'

export const statusSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    open: { type: 'boolean', required: true },
    sessionId: { type: 'number' },
    helperId: { type: 'string' },
    previewUrl: { type: 'string' },
    previewRoute: { type: 'string' },
    idleSeconds: { type: 'number' },
    autoCloseInMs: { type: 'number' },
    // renew 的回包：续期有没有生效、实际续了多久
    renewal: {
      type: 'object',
      additionalProperties: false,
      properties: {
        renewed: { type: 'boolean', required: true },
        seconds: { type: 'number', description: '实际生效的续期秒数' },
        autoCloseInMs: { type: 'number', description: '续期后距自动注销的时间' },
        reason: { type: 'string', description: '没生效时的原因，例如 idle_close_disabled' },
      },
    },
    // 正在关停：helper 端点已断、流已停，不要将此视为崩溃残留
    closing: { type: 'boolean' },
    ms: { type: 'number', description: '本次调用在 PCWork 侧的总耗时' },
    sidecar: { type: 'object', additionalProperties: true },
    helper: { type: 'object', additionalProperties: true },
    stream: { type: 'object', additionalProperties: true },
    desktop: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'number', required: true },
        height: { type: 'number', required: true },
      },
    },
    // 桌面归属：谁拿着租约、是哪个对话，以及这块桌面是不是本进程的
    slot: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // 没有占用者时只有 mine、waiting 与 waitingFor
        owner: { type: 'string', description: '持有这块桌面的 Agent；面板开的桌面是 host' },
        ownerName: { type: 'string', description: '持有者的显示名，子代理才有' },
        hostId: { type: 'string', description: '持有者所在的宿主进程' },
        hostSessionId: { type: 'string', description: '打开这块桌面的对话；同一个宿主里多个对话共用一份租约，靠它分辨是哪个对话' },
        hostSessionTitle: { type: 'string', description: '那个对话的标题，只有同宿主才取得到' },
        state: { type: 'string', description: 'claiming 表示正在建会话，其余是 open 或 closing' },
        sessionId: { type: 'number', description: 'Windows 子会话号' },
        ageMs: { type: 'number', description: '持有者占用这块桌面的时长' },
        alive: { type: 'boolean', description: '持有者的进程还在不在；跨机器判断不出时省略' },
        mine: { type: 'boolean', description: '这块桌面是不是本进程拿着的；跨宿主时是 false' },
        ownedByMe: { type: 'boolean', description: '当前调用方是否持有这块桌面；与 mine 不同' },
        token: { type: 'string', description: '租约令牌，只有持有者拿得到' },
        waiting: { type: 'number', description: '正在等待这块桌面的 Agent 数（含当前 PCWork 与其他进程）' },
        waitingFor: { type: 'array', items: { type: 'string' }, description: '等待者名单，按入队先后' },
        // 上一块桌面的生卒记录（lease 释放时写入）；只读展示，不参与归属判断
        lastClose: {
          type: 'object',
          additionalProperties: true,
          properties: {
            owner: { type: 'string' },
            hostId: { type: 'string' },
            sessionId: { type: 'number' },
            by: { type: 'string' },
            at: { type: 'string' },
          },
        },
      },
    },
    // 提示牌心跳：牌面说「已断开」时看这里，区分「真的推不上去」与「正在重试」
    hud: {
      type: 'object',
      additionalProperties: false,
      properties: {
        running: { type: 'boolean', required: true },
        fails: { type: 'number', description: '连续失败次数，推成功一次就清零' },
        stalled: { type: 'boolean', description: '连续失败已经超过阈值，牌面可能显示「正在执行」或「PCWork 已断开」' },
        lastOkAgoMs: { type: 'number', description: '距上一次推送成功的毫秒数；从没成功过时省略' },
      },
    },
    slotLost: {
      type: 'object',
      additionalProperties: true,
      description: '续租被驳回的原因（desktop_lost / desktop_reopened）：出现之后所有独立桌面动作都会被拒绝',
    },
    setup: {
      type: 'object',
      additionalProperties: true,
      description: '独立桌面能不能开：state / available / next / message。hint 是面板上的说法，可省略。binaries_missing 要用户先构建原生程序，credential_missing / launcher_missing / launcher_outdated / requires_child_session 要用户在 PCWork 面板点「设置登录密码」「安装并开启」或「更新启动器」；requires_reboot 只有重启能恢复，occupied 要排队或等对方关闭',
    },
  },
}

/** 已经询问过用户的单实例程序。与动作总线那道 needs_confirmation 闸门配成一对。 */
export const ACK_RISK_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description: '单实例程序名，或 "*"',
}
