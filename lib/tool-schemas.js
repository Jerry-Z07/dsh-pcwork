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
  enum: ['virtual'],
  description: '只支持独立桌面',
}

/** 观测号：pcwork_snapshot 文本里的 observation 值。键盘输入不看观测号；像素坐标动作带上可在参照系变化时收到 stale */
export const OBSERVATION_PARAM = {
  type: 'string',
  description: 'pcwork_snapshot 返回的观测号（文本里的 observation 值）；键盘输入不用传，鼠标坐标动作可带',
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
        seconds: { type: 'number' },
        autoCloseInMs: { type: 'number' },
        reason: { type: 'string' },
      },
    },
    // 正在关停：helper 端点已断、流已停，不要将此视为崩溃残留
    closing: { type: 'boolean' },
    ms: { type: 'number' },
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
    // 桌面归属：谁拿着租约、是哪个对话，以及这块桌面是不是本进程的。
    // mine=本进程拿着租约，ownedByMe=当前调用方持有；state 可能是 claiming/open/closing；
    // waiting/waitingFor 是排队者，lastClose 只是上一次释放的历史记录，不参与归属判断。
    slot: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // 没有占用者时只有 mine、waiting 与 waitingFor
        owner: { type: 'string' },
        ownerName: { type: 'string' },
        hostId: { type: 'string' },
        hostSessionId: { type: 'string' },
        hostSessionTitle: { type: 'string' },
        state: { type: 'string' },
        sessionId: { type: 'number' },
        ageMs: { type: 'number' },
        alive: { type: 'boolean' },
        mine: { type: 'boolean' },
        ownedByMe: { type: 'boolean' },
        token: { type: 'string' },
        waiting: { type: 'number' },
        waitingFor: { type: 'array', items: { type: 'string' } },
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
    // 提示牌心跳：stalled 或 fails 连续增长说明推送卡住（区分「推不上去」与「正在重试」）
    hud: {
      type: 'object',
      additionalProperties: false,
      properties: {
        running: { type: 'boolean', required: true },
        fails: { type: 'number' },
        stalled: { type: 'boolean' },
        lastOkAgoMs: { type: 'number' },
      },
    },
    // slotLost 出现（desktop_lost / desktop_reopened）后所有独立桌面动作都会被拒
    slotLost: { type: 'object', additionalProperties: true },
    // setup 排查提示（放注释里，不进 PTC JSDoc）：
    // hint 是面板文案；binaries_missing 要先构建原生程序；credential_missing / launcher_missing /
    // launcher_outdated / requires_child_session 要在面板点对应设置或更新；requires_reboot 需重启；occupied 要排队。
    setup: {
      type: 'object',
      additionalProperties: true,
      description: '独立桌面能不能开：看 state / available / next / message',
    },
  },
}

/** 已经询问过用户的单实例程序。与动作总线那道 needs_confirmation 闸门配成一对。 */
export const ACK_RISK_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description: '单实例程序名，或 "*"',
}
