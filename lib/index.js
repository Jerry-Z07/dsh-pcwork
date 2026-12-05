// PCWork 插件入口：把「独立子会话 + 会话内 helper」封装成 13 个模型可见的工具，
// 并把实时预览挂到 DSH 自己的 HTTP 服务上。所有可调参数都从 Config 来，代码里不留运行期常量。
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mainDesktopBlocked } from './action-bus.js'
import { createApiHandler } from './api.js'
import { externalOpenUrl } from './external-open.js'
import { GRANT_LABELS, GRANT_LIMITS, GrantBook, labelOf } from './grants.js'
import { HOST_OWNER } from './lease.js'
import { createTimed, MetricsRecorder } from './metrics.js'
import { createPreviewMirror } from './mirror.js'
import { resolveOptions } from './options.js'
import { isSupportedPlatform, platformUnsupportedMessage } from './platform.js'
import { SessionManager } from './session.js'
import { CHANNELS, routeRecord, routeSuggest } from './route.js'
import { BUS_COMMAND, runSteps, STEP_ACTIONS } from './steps.js'
import { TaskRegistry, TASK_LIMITS, TASK_STATUS } from './task.js'
import { rejectUpgrade } from './ws.js'

export const inject = ['tools', 'subprocess']

/** 动作落在哪个桌面：virtual=插件自己的独立桌面（默认），main=用户正在用的主桌面 */
const DESKTOP_PARAM = {
  type: 'string',
  enum: ['virtual', 'main'],
  description: 'virtual 独立桌面（默认）；main 接手用户正在用的桌面',
}

/** 只接独立桌面的工具用这条：显式传 main 会被 assertDesktopSupported 拒绝 */
const VIRTUAL_DESKTOP_PARAM = {
  type: 'string',
  enum: ['virtual', 'main'],
  description: '只支持 virtual；main 会回 desktop_unsupported',
}

/**
 * exec 与 session 不接主桌面：命令行与会话控制改的是插件自己的会话，换桌面没有意义。
 * 显式要 main 时抛错，不静默换个桌面执行：这两个工具的回包形状固定（命令行输出 / 会话状态），
 * 塞不进「被拒绝」那套信封，所以拒绝只能走错误通道。
 */
function assertDesktopSupported(args) {
  if (args?.desktop !== 'main') return
  const error = new Error('主桌面只开放 input / ui / snapshot，命令行与会话控制仍在独立桌面执行')
  error.code = 'desktop_unsupported'
  throw error
}

/** pcwork_ui 的 action → 总线命令名（总线上按命令名分派，与工具动作名解耦） */
const UI_ACTION_COMMANDS = {
  probe: 'uiProbe',
  tree: 'uiTree',
  click: 'uiClick',
  dblclick: 'uiClick',
  focus: 'uiClick',
  select: 'uiClick',
  set: 'uiSetValue',
  get: 'uiGet',
  wait: 'uiWait',
}

/** tree 一页的字符预算：8000 字符约 2.5K token，比固定 40 行更能预判上下文开销 */
const TREE_CHARS_DEFAULT = 8000
const TREE_CHARS_MIN = 1000
const TREE_CHARS_MAX = 40000
const TREE_NAME_CHARS = 80

/** 能把动作直接发给元素上的 UIA 模式；没有这些模式的节点只能坐标点击 */
const ACTIONABLE_PATTERNS = new Set(['Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'ScrollItem'])

function formatTreeLine(node, compact) {
  if (node === null || typeof node !== 'object') return String(node)
  const depth = Math.max(0, Math.round(Number(node.d) || 0))
  const name = typeof node.n === 'string' && node.n.length > 0
    ? ` ${node.n.length > TREE_NAME_CHARS ? `${node.n.slice(0, TREE_NAME_CHARS)}…` : node.n}`
    : ''
  const aid = node.aid ? ` #${node.aid}` : ''
  const patterns = Array.isArray(node.p) && node.p.length > 0 ? ` {${node.p.join(',')}}` : ''
  const rect = compact ? '' : ` [${Array.isArray(node.r) ? node.r.join(',') : ''}]`
  const cut = node.cut === true ? ` +${Number(node.cc) || 0}` : ''
  const delta = node.delta === '+' || node.delta === '~' || node.delta === '-' ? `${node.delta} ` : ''
  const mark = Array.isArray(node.p) && node.p.some((pattern) => ACTIONABLE_PATTERNS.has(pattern)) ? '*' : ' '
  return `${delta}${'  '.repeat(depth)}${mark} ${node.tok ?? ''} ${node.t ?? ''}${name}${aid}${rect}${patterns}${cut}`
}

/** 把 tree 回包渲染成可翻页的缩进文本；offset 是节点序号，limit 是一页的字符预算 */
export function renderTreeText(args, value) {
  const nodes = Array.isArray(value.nodes) ? value.nodes : []
  const total = nodes.length
  const offsetArg = Number(args?.offset)
  const offset = Number.isFinite(offsetArg) && offsetArg > 0 ? Math.min(Math.round(offsetArg), total) : 0
  const limitArg = Number(args?.limit)
  const limit = Number.isFinite(limitArg)
    ? Math.min(TREE_CHARS_MAX, Math.max(TREE_CHARS_MIN, Math.round(limitArg)))
    : TREE_CHARS_DEFAULT
  const compact = args?.compact !== false
  const lines = []
  let used = 0
  let cursor = offset
  for (; cursor < total; cursor += 1) {
    const line = formatTreeLine(nodes[cursor], compact)
    const next = used + (lines.length === 0 ? 0 : 1) + line.length
    if (lines.length > 0 && next > limit) break
    lines.push(line)
    used = next
    if (used >= limit) {
      cursor += 1
      break
    }
  }
  if (lines.length === 0) lines.push('(空)')
  const count = value.count ?? total
  const matched = value.matched ?? total
  const shown = cursor > offset ? `显示 ${offset}-${cursor - 1}/${total}` : `显示 0/${total}`
  const head = [
    `pcwork_ui tree ${value.snapshot ?? ''}`.trim(),
    `${count} 节点`,
    value.query ? `匹配 ${matched}` : '',
    `深度 ${value.deepest ?? '?'}`,
    shown,
    value.elapsedMs !== undefined ? `${value.elapsedMs}ms` : '',
    value.delta ? `增量 +${value.delta.plus} ~${value.delta.changed} -${value.delta.removed}` : '',
    value.sinceStatus && value.sinceStatus !== 'delta' ? value.sinceStatus : '',
    value.cut ? `${value.cut} 处可下钻` : '',
    value.truncated ? '截断' : '',
    value.complete === false ? '不完整' : '',
    value.degraded === true ? 'root 已失效，回退整窗' : '',
  ].filter(Boolean).join(' ')
  const remain = total - cursor
  if (remain > 0) lines.push(`… 还有 ${remain} 个节点，offset=${cursor} 继续（本页 ${used} 字符）`)
  return `${head}\n${lines.join('\n')}`
}

/** 观测号：pcwork_snapshot 返回的 observationId。带上它就表示「我基于这份观测在动」，过期直接回 stale */
const OBSERVATION_PARAM = {
  type: 'string',
  description: 'snapshot 返回的观测号',
}

/** 子代理动主桌面的凭据：pcwork_grant 签发，主 agent 转发 */
const GRANT_TOKEN_PARAM = {
  type: 'string',
  description: '子代理动主桌面的令牌',
}

/** 授权卡片上的三条：允许一次、本会话内始终允许这个范围、拒绝。文案就是答案值，判断跟着一起改 */
const GRANT_ALLOW = '允许一次'
const GRANT_ALWAYS = '本会话内始终允许'
const GRANT_DENY = '拒绝'

export const Config = z.object({
  // 可执行文件位置
  nativeDir: z.string(),
  sidecarName: z.string().default('pcwork-sidecar.exe'),
  helperName: z.string().default('pcwork-helper.exe'),

  // 运行期目录
  stateDir: z.string(),
  logDir: z.string(),
  snapshotDir: z.string(),
  helperFramesDir: z.string(),

  // 凭据通道
  // volatile：高级设置页保存后，下一次打开独立桌面按新的凭据来源解析
  passwordMode: z.union([z.const('dpapi'), z.const('env'), z.const('none')]).default('dpapi').volatile(),
  passwordBlobPath: z.string(),
  // volatile：只改环境变量名时下一次打开独立桌面生效
  passwordEnvVar: z.string().default('PCWORK_DESKTOP_PASSWORD').volatile(),
  dpapiEntropy: z.string().default('PCWork.v1'),

  // 子会话
  enableChildSessions: z.boolean().default(true),
  server: z.string().default('localhost'),
  userName: z.string(),
  domain: z.string(),
  childClsid: z.string().default('{1DF7C823-B2D4-4B54-975A-F2AC5D7CF8B8}'),
  // 0 = 跟随控制台主显示器的当前模式，让子会话尺寸与用户实际桌面一致。
  // volatile：插件设置页可以直接改它，改动经 loader/volatile-update 落到运行中的会话
  desktopWidth: z.natural().default(0).volatile(),
  desktopHeight: z.natural().default(0).volatile(),
  windowParkX: z.number().default(-2400),
  windowParkY: z.number().default(-2400),
  connectTimeoutMs: z.natural().default(60000),
  // 服务投递的侧车收到 close 后还要注销会话并恢复显示模式，进程退出可能晚十几秒
  sidecarCloseTimeoutMs: z.natural().default(30000),
  sessionWaitMs: z.natural().default(90000),

  // 预览
  previewCapture: z.string().default('printwindow'),
  previewRoute: z.string().default('/pcwork/preview'),
  // 画中画出现时机：auto 有新画面就自动出现，manual 只在侧栏点「显示画中画」之后出现。
  // volatile：设置页保存后下一次 /watch 就按新值过滤
  pipMode: z.union([z.const('auto'), z.const('manual')]).default('auto').volatile(),
  // 预览比例：auto 按桌面实际分辨率，其它值固定显示框比例，画面等比缩放。
  previewAspect: z.union([
    z.const('auto'), z.const('16:9'), z.const('16:10'), z.const('4:3'), z.const('21:9'),
  ]).default('auto').volatile(),

  // 预览流：子会话里 WGC 捕获，GPU 直连或 ffmpeg 编码，宿主桥接成 WebRTC 或 WebSocket
  streamName: z.string().default('pcwork-stream.exe'),
  // 空字符串表示从 PATH 里找 ffmpeg
  ffmpegPath: z.string().default(''),
  // 交互流默认 H.264：兼容性和编码延迟优先于同码率下的压缩率。
  // 编码、帧率、出流宽高是 volatile：设置页保存后经 loader/volatile-update 作用到正在跑的流；
  // 码率不在设置页里，改它要重启宿主
  streamCodec: z.union([z.const('auto'), z.const('h264'), z.const('hevc'), z.const('av1')]).default('h264').volatile(),
  // 预览传输：auto 先试 WebRTC，连不上回退 WebCodecs；webcodecs 直接走 WebSocket 解码。
  // 本机回环没有丢包和抖动，WebCodecs 省掉抖动缓冲，延迟更低；WebRTC 的价值在丢包重传与远端网络。
  streamTransport: z.union([z.const('auto'), z.const('webcodecs')]).default('auto').volatile(),
  streamFps: z.natural().default(30).volatile(),
  streamBitrate: z.natural().default(16_000_000),
  // 0 表示按采集尺寸出流：不为了帧率牺牲桌面清晰度，编码延迟由硬件编码链路解决
  streamWidth: z.natural().default(0).volatile(),
  streamHeight: z.natural().default(0).volatile(),
  streamArgs: z.string().default('-flush_packets 1'),
  // 启动流之前跑一次 pcwork-stream --probe 的超时；探测失败就退回逐个尝试编码器
  streamProbeMs: z.natural().default(5000),
  streamWaitMs: z.natural().default(4000),

  // 侧边栏面板用的宿主 API 前缀（同源、同认证闸门）
  apiRoute: z.string().default('/pcwork/api'),

  // helper 管道
  runValueName: z.string().default('PCWorkHelper'),
  helperPipePrefix: z.string().default('pcwork-helper'),
  helperPipeFile: z.string().default('helper-pipe.txt'),
  helperConnectTimeoutMs: z.natural().default(90000),
  helperAdoptTimeoutMs: z.natural().default(3000),
  helperOpenWaitMs: z.natural().default(20000),
  firstFrameWaitMs: z.natural().default(4000),
  helperIdleSeconds: z.natural().default(1800),
  keepRunWhenClosed: z.boolean().default(false),
  commandTimeoutMs: z.natural().default(30000),

  // 子会话名额（Windows 全局只有一个，用后必须注销，否则别的程序建不出自己的会话）
  // volatile：高级设置页保存后，下一次 close 按新策略决定是否注销
  keepSessionWhenClosed: z.boolean().default(false).volatile(),
  // volatile：高级设置页保存后，下一次 open 按新策略处理被占用的名额
  takeOverForeignChildSession: z.boolean().default(false).volatile(),
  sessionLogoffWaitMs: z.natural().default(15000),
  // 服务投递通道：有凭据时只走服务 launch；'auto' 是兼容旧配置的别名，行为与 'launch' 相同。
  // spawn-token（High 令牌）实测拿不到子会话传输，配置层不再接受。
  serviceDelivery: z.union([z.const('auto'), z.const('launch')]).default('auto'),
  // 传输阶段瞬态失败的重试：同一路线最多试几次、相邻两次之间退避多久（毫秒）。
  // 失败会在服务端留一段 churn，间隔太小只会把失败拖成 60 秒卡死
  sessionAttempts: z.natural().default(2),
  sessionRetryDelayMs: z.natural().default(15000),
  // 空闲自动注销：会话是真实登录、占唯一名额、会挡住远程控制软件，不能靠调用方记得 close
  // volatile：设置页保存后立即重排当前会话的自动注销倒计时
  idleCloseSeconds: z.natural().default(300).volatile(),
  // 显式续期的单次上限：续期是给长任务跨过空闲窗口用的，不是长期占着名额的理由
  // volatile：设置页保存后立即作用于下一次 renew
  idleRenewMaxSeconds: z.natural().default(3600).volatile(),
  sessionCtlName: z.string().default('pcwork-session-ctl.exe'),
  // 旧版记录文件：租约接管之后只在启动时读一次做迁移，随后删除
  childSessionFile: z.string().default('child-session.json'),
  windowAutoPark: z.boolean().default(true),

  // 名额租约：同一时刻只允许一个宿主操作那块桌面。心跳过期之后仍要看名额在谁手上，
  // 活着的持有者一律不夺；slotWaitMs 是 open 默认愿意排多久的队，15 秒足够跨过对方
  // 关停的尾巴，又不至于把一次工具调用卡成等待
  slotLeaseStaleMs: z.natural().default(30000),
  slotHeartbeatMs: z.natural().default(5000),
  slotWaitMs: z.natural().default(15000),
  slotQueueMax: z.natural().default(8),
  // 有用户排队时，持有者闲置多少秒就提前让位；0 关闭让位（那就只能等它自己 close 或空闲兜底）
  slotYieldIdleSeconds: z.natural().default(60),

  // helper 注入通道：Run 项为主，登录计划任务兜底（某些 boot 之后子会话不执行 Run 项）
  useLogonTask: z.boolean().default(true),
  logonTaskPrefix: z.string().default('PCWorkHelper'),

  // 会话内命令执行：把「有脚本接口的程序」从像素通道里摘出来，一次调用拿回文本结果
  execTimeoutMs: z.natural().default(120000),
  execMaxBytes: z.natural().default(65536),
  // 前台命令到点仍在跑就转后台；关掉则照旧杀进程树，调用直接返回 timedOut
  execPromoteOnTimeout: z.boolean().default(true),
  /** 后台日志每个流最多写多少字节；超过的部分不再落盘，只标记日志被截断 */
  execLogMaxBytes: z.natural().default(32 * 1024 * 1024),
  /** 前台被截断时写下的尾部 spill 文件保留几条 */
  execSpillKeep: z.natural().default(8),
  /** status.json 的轮询间隔：决定 job 结束到 job_output 能看见的延迟 */
  execJobPollMs: z.natural().default(500),
  /** 结束命令时等 native 杀树与回包的上限，也用作请求超时的余量 */
  execKillWaitMs: z.natural().default(10000),

  // 浏览器通道：会话内独立 profile 的 Chromium，页面操作交给宿主侧的 CDP 驱动
  // volatile：高级设置页保存后，下一次打开浏览器按新路径探测
  browserPath: z.string().volatile(),
  /** 页面操作驱动：auto 按 playwright-cli → agent-browser 的顺序在 PATH 里找；none 只给 cdpUrl */
  // volatile：高级设置页保存后，下一次浏览器探测与回包按新驱动选择
  browserDriver: z.union([z.const('auto'), z.const('playwright-cli'), z.const('agent-browser'), z.const('none')]).default('auto').volatile(),
  /** 主桌面操作提示：agent 动那块桌面时在角落亮一块不夺焦点的小牌，收工或被用户接手时换成一句话 */
  mainDesktopHud: z.boolean().default(true),
  /** 独立桌面里的状态牌：写清归谁在用、开了多久、什么时候自动注销，用户也能在牌子上两步关掉它；关掉就不推状态 */
  sessionHud: z.boolean().default(true),
  /** 撞到更高完整性级别的窗口时（任务管理器、管理员程序）走一次 UAC 起提权 broker；关掉就只回 blocked */
  mainDesktopElevate: z.boolean().default(true),
  browserDebugPort: z.natural().default(9333),
  browserProfileDir: z.string(),
  cdpProbeTimeoutMs: z.natural().default(30000),

  // UIA 通道：单次探测/取树的上限（helper 内部另有 budgetMs 预算兜底）
  uiTimeoutMs: z.natural().default(10000),
  // probe 结果的复用窗口（毫秒，0 关闭）：模型为拿 hwnd 常连探两三次，30 秒内不该重复付钱
  probeCacheTtlMs: z.natural().default(30000),
  // 埋点：一次工具调用一行 JSONL，是「一次操作几步、失败卡在哪」的唯一数据源
  metricsEnabled: z.boolean().default(true),
  metricsFile: z.string().default('metrics.jsonl'),
  metricsMaxBytes: z.natural().default(4 * 1024 * 1024),

  // 工具开关
  exposeSessionTool: z.boolean().default(true),
  exposeSnapshotTool: z.boolean().default(true),
  exposeInputTool: z.boolean().default(true),
  exposeExecTool: z.boolean().default(true),
  exposeBrowserTool: z.boolean().default(true),
  exposeHandoffTool: z.boolean().default(true),
  exposeUiTool: z.boolean().default(true),
  exposeRouteTool: z.boolean().default(true),
  exposePreviewTool: z.boolean().default(true),
  exposeTaskTool: z.boolean().default(true),
  /** 主桌面令牌：关掉之后子代理没法动主桌面，只剩主 agent 自己做 */
  exposeGrantTool: z.boolean().default(true),
})

const statusSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    open: { type: 'boolean', required: true },
    sessionId: { type: 'number' },
    pipeName: { type: 'string' },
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
    // 正在关停：helper 管道已断、流已停，别把这个当成崩溃残留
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
        // 没人在用时只有 mine、waiting 与 waitingFor
        owner: { type: 'string', description: '持有这块桌面的 agent；面板开的桌面是 host' },
        ownerName: { type: 'string', description: '持有者的显示名，子代理才有' },
        hostId: { type: 'string', description: '持有者所在的宿主进程' },
        hostSessionId: { type: 'string', description: '开这块桌面的对话；同一个宿主里多个对话共用一份租约，靠它分辨是哪个对话' },
        hostSessionTitle: { type: 'string', description: '那个对话的标题，只有同宿主才取得到' },
        state: { type: 'string', description: 'claiming 表示正在建会话，其余是 open 或 closing' },
        sessionId: { type: 'number', description: 'Windows 子会话号' },
        ageMs: { type: 'number', description: '持有者占用这块桌面的时长' },
        alive: { type: 'boolean', description: '持有者的进程还在不在；跨机器判断不出时省略' },
        mine: { type: 'boolean', description: '这块桌面是不是本进程拿着的；跨宿主时是 false' },
        token: { type: 'string', description: '租约令牌，只有持有者拿得到' },
        waiting: { type: 'number', description: '正在等待这块桌面的 agent 数（含当前 PCWork 与其他进程）' },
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
        stalled: { type: 'boolean', description: '连续失败已经超过阈值，牌面可能显示「正在执行」或「已断开」' },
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
const ACK_RISK_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description: '单实例程序名，或 "*"',
}

export function apply(ctx, config) {
  const options = resolveOptions(config)
  // 后端只有 Windows 实现：其余平台不注册工具，模型不该看到调不通的能力；
  // 面板与 API 照常挂载，用户从面板里能看到原因。
  const platformSupported = isSupportedPlatform()
  if (!platformSupported) ctx.logger?.warn?.(`[pcwork] ${platformUnsupportedMessage()}`)
  const sessions = new SessionManager(ctx, options)
  // 每次工具调用都过这一层：计时、把 ms 塞进回包、失败也落一行埋点。
  // 埋点是旁路，不 await、不抛错；工具该拿到的错误照旧。
  const metrics = new MetricsRecorder(options, ctx.logger)
  const timed = createTimed(metrics)
  // 清掉上次崩溃/强杀留下的登录项：不留到下一次子会话登录时去拉起野 helper
  if (platformSupported) {
    void sessions.init().catch((error) => ctx.logger?.warn?.(`[pcwork] 启动清理失败：${error.message}`))
  }

  // 设置页写的是持久化配置。volatile 字段改动不重载插件，只发一次 loader/volatile-update，
  // 这里把新值同步给正在跑的会话；会话关着的那部分自然留作下次 open 的默认。
  let applied = {
    streamCodec: options.streamCodec,
    streamTransport: options.streamTransport,
    streamFps: options.streamFps,
    streamWidth: options.streamWidth,
    streamHeight: options.streamHeight,
    desktopWidth: options.desktopWidth,
    desktopHeight: options.desktopHeight,
    pipMode: options.pipMode,
    previewAspect: options.previewAspect,
    idleCloseSeconds: options.idleCloseSeconds,
    idleRenewMaxSeconds: options.idleRenewMaxSeconds,
    browserPath: options.browserPath,
    browserDriver: options.browserDriver,
    passwordMode: options.passwordMode,
    passwordEnvVar: options.passwordEnvVar,
    keepSessionWhenClosed: options.keepSessionWhenClosed,
    takeOverForeignChildSession: options.takeOverForeignChildSession,
  }
  ctx.effect(() => ctx.on('loader/volatile-update', () => {
    const next = resolveOptions(config)
    if (next.streamCodec !== applied.streamCodec || next.streamFps !== applied.streamFps
      || next.streamWidth !== applied.streamWidth || next.streamHeight !== applied.streamHeight) {
      applied = { ...applied, streamCodec: next.streamCodec, streamFps: next.streamFps, streamWidth: next.streamWidth, streamHeight: next.streamHeight }
      void sessions.setStream({ codec: next.streamCodec, fps: next.streamFps, width: next.streamWidth, height: next.streamHeight })
        .catch((error) => ctx.logger?.warn?.(`[pcwork] 应用出流设置失败：${error.message}`))
    }
    if (next.desktopWidth !== applied.desktopWidth || next.desktopHeight !== applied.desktopHeight) {
      applied = { ...applied, desktopWidth: next.desktopWidth, desktopHeight: next.desktopHeight }
      void sessions.applyDesktopSize(next.desktopWidth, next.desktopHeight)
        .catch((error) => ctx.logger?.warn?.(`[pcwork] 应用桌面尺寸失败：${error.message}`))
    }
    if (next.streamTransport !== applied.streamTransport) {
      applied = { ...applied, streamTransport: next.streamTransport }
      sessions.setStreamTransport(next.streamTransport)
    }
    if (next.pipMode !== applied.pipMode) {
      applied = { ...applied, pipMode: next.pipMode }
      sessions.setPipMode(next.pipMode)
    }
    if (next.previewAspect !== applied.previewAspect) {
      applied = { ...applied, previewAspect: next.previewAspect }
      sessions.setPreviewAspect(next.previewAspect)
    }
    if (next.idleCloseSeconds !== applied.idleCloseSeconds || next.idleRenewMaxSeconds !== applied.idleRenewMaxSeconds) {
      applied = {
        ...applied,
        idleCloseSeconds: next.idleCloseSeconds,
        idleRenewMaxSeconds: next.idleRenewMaxSeconds,
      }
      sessions.setIdleLimits(next.idleCloseSeconds, next.idleRenewMaxSeconds)
    }
    if (next.browserPath !== applied.browserPath || next.browserDriver !== applied.browserDriver) {
      applied = { ...applied, browserPath: next.browserPath, browserDriver: next.browserDriver }
      sessions.setBrowserConfig(next.browserPath, next.browserDriver)
    }
    if (next.passwordMode !== applied.passwordMode || next.passwordEnvVar !== applied.passwordEnvVar) {
      applied = { ...applied, passwordMode: next.passwordMode, passwordEnvVar: next.passwordEnvVar }
      sessions.setCredential(next.passwordMode, next.passwordEnvVar)
    }
    if (next.keepSessionWhenClosed !== applied.keepSessionWhenClosed
      || next.takeOverForeignChildSession !== applied.takeOverForeignChildSession) {
      applied = {
        ...applied,
        keepSessionWhenClosed: next.keepSessionWhenClosed,
        takeOverForeignChildSession: next.takeOverForeignChildSession,
      }
      sessions.setSessionPolicy(next.keepSessionWhenClosed, next.takeOverForeignChildSession)
    }
  }), 'pcwork: volatile settings')

  /**
   * 拿这次调用的会话头。优先用 exec.agent.session 上现成的，取不到再问宿主的会话表。
   * 两条都拿不到就返回 undefined（主桌面守卫据此放行）。
   */
  const sessionHeaderOf = (exec) => {
    const direct = exec?.agent?.session?.header
    if (direct !== undefined) return direct
    const id = exec?.agent?.id
    if (id === undefined || typeof ctx.sessions?.get !== 'function') return undefined
    return ctx.sessions.get(id)?.header
  }

  /**
   * 主桌面的临时令牌。签发点在 pcwork_grant：只有用户在卡片上点允许才 mint，
   * 校验与记账都在这一层，进程重启即全部失效。
   */
  const grants = new GrantBook()
  /**
   * 用户在卡片上选了「本会话内始终允许」之后记下的范围：同一子会话、同一桌面、
   * 同一套动作、同一个窗口，再来要就不再问。只在内存里，进程退出即消失。
   */
  const standing = new Map()
  const standingKey = (target, desktop, hwnd) => `${target}\u0000${desktop}\u0000${hwnd ?? ''}`
  const standingCovers = (entry, { target, desktop, hwnd, actions }) =>
    entry.target === target
      && entry.desktop === desktop
      && (entry.hwnd === undefined || entry.hwnd === hwnd)
      && actions.every((action) => entry.actions.includes(action))
  // 子会话收工（含被中断）后它名下的令牌与常允许一起收掉：留着其他用户也用不到，只会把账记糊
  ctx.effect(() => ctx.on('subagent/end', (info) => {
    grants.revokeFor(info?.id)
    for (const [key, entry] of standing) {
      if (entry.target === info?.id) standing.delete(key)
    }
  }), 'pcwork: grants')

  /**
   * 一串步骤要动哪些动作。令牌按总线命令名签发，被拒的信封也能照抄给 lead。
   * wait 不碰桌面，不参与授权；exec 留在列表里：它本来就该被拒，不该被令牌放过。
   */
  const needsOf = (steps) => (Array.isArray(steps) ? steps : [])
    .map((step) => ({ action: BUS_COMMAND[step?.action] ?? step?.action, hwnd: step?.hwnd }))
    .filter((item) => typeof item.action === 'string' && item.action !== 'wait')

  /** 被拒时给子代理的原文：它把这段 send_message 给 lead，lead 照着签 */
  const consentOf = (header, request) => {
    const needs = Array.isArray(request.needs) ? request.needs : []
    const hwnd = needs.find((item) => Number.isFinite(item.hwnd))?.hwnd
    // hwnd 可以是 undefined；但 DSH 的 lossless JSON 不接受值为 undefined 的键。
    return {
      target: header?.id,
      desktop: request.desktop ?? 'main',
      actions: [...new Set(needs.map((item) => item.action))],
      ...(hwnd === undefined ? {} : { hwnd }),
    }
  }

  /**
   * 主桌面守卫。子代理要 main 时走两条路：带有效的 grantToken 就放行并预扣次数，
   * 否则回拒稿信封（信封里的 consent 就是它该发给 lead 的那段话）。
   * 主 agent 自己不受影响：mainDesktopBlocked 只看会话头。
   */
  const guardMain = (request, exec) => {
    const header = sessionHeaderOf(exec)
    const blocked = mainDesktopBlocked(request.desktop, header)
    if (blocked === undefined) return { blocked: undefined, ticket: undefined }
    const needs = Array.isArray(request.needs) ? request.needs : []
    // 令牌不管这两类事：交接要用户看屏幕，会话控制压根不该跑在 main 上
    if (request.grantable === false || needs.length === 0) return { blocked, ticket: undefined }
    const verdict = grants.authorize({ token: request.grantToken, header, desktop: request.desktop, needs })
    if (verdict.ok !== true) {
      // 手里压根没有令牌是「还没申请」，与「令牌不对」分开：前者照旧请它去找 lead
      const missing = verdict.code === 'token_rejected'
        && (typeof request.grantToken === 'string' ? request.grantToken : '').length === 0
      return {
        blocked: { ...blocked, reason: missing ? blocked.reason : verdict.code, detail: verdict.detail, consent: consentOf(header, request) },
        ticket: undefined,
      }
    }
    return { blocked: undefined, ticket: verdict.ticket }
  }

  /** 票根收尾：被前置闸门拦下的调用把次数退回去，真跑过的照常算 */
  const settle = (ticket, value) => grants.settle(ticket, value)

  /**
   * 令牌签给谁：只接受本会话的子孙。核对拿不到会话表就不签：
   * 「大概是我叫起来的那个」不是绑定。
   */
  const resolveTarget = async (subagents, header, exec, raw) => {
    const wanted = typeof raw === 'string' ? raw.trim() : ''
    if (wanted.length === 0) return { ok: false, reason: 'target_required', detail: 'mint 需要 target：子代理回包里的 consent.target' }
    if (typeof subagents?.listDescendants !== 'function') {
      return { ok: false, reason: 'subagents_unavailable', detail: '拿不到子会话表，核对不了这张令牌该签给谁' }
    }
    const rootId = header?.id ?? exec?.agent?.id
    const rows = await subagents.listDescendants(rootId)
    // 模型拿到的通常是子代理名字；工具描述也允许传名字。id 与 path 一并接受。
    let entry = (Array.isArray(rows) ? rows : []).find((row) => row?.kind === 'child'
      && (row.id === wanted || row.name === wanted || row.path === wanted))
    // 有的会话表只带 id，不带 name；再让 subagents 按名字解析一次。
    if (entry === undefined && typeof subagents?.resolveName === 'function') {
      try {
        const id = await subagents.resolveName(exec?.agent, wanted, exec?.signal)
        entry = (Array.isArray(rows) ? rows : []).find((row) => row?.kind === 'child' && row.id === id)
      } catch {
        // 解析失败按 target_unknown 处理，错误信息统一由下面给出
      }
    }
    if (entry === undefined) {
      return { ok: false, reason: 'target_unknown', detail: `${wanted} 不是本会话的子代理：令牌只签给子孙` }
    }
    return { ok: true, entry }
  }

  /** 给用户看的那张卡片：一次问清签给谁、动什么、能点几个窗口、用几次、多久失效 */
  const grantCard = ({ label, desktop, actions, hwnd, maxActions, ttlMs, reason }) => ({
    id: 'grant',
    header: '主桌面授权',
    question: `允许子代理 ${label} 使用主桌面吗？`,
    detail: [
      desktop === 'main' ? '桌面：你正在用的这块（main）' : `桌面：${desktop}`,
      `动作：${actions.map((action) => labelOf(action)).join('、')}`,
      hwnd === undefined ? '窗口：不限' : `窗口：${hwnd}`,
      `额度：${maxActions} 次 / ${Math.round(ttlMs / 1000)} 秒`,
      typeof reason === 'string' && reason.length > 0 ? `理由：${reason}` : '',
    ].filter((line) => line.length > 0).join('\n'),
    options: [
      { label: GRANT_ALLOW, description: '次数或时限用完即失效；用户一碰键鼠，桌面仍会交还' },
      { label: GRANT_ALWAYS, description: '本次会话里这个子代理再要同样的范围就不再问；它收工或你撤销令牌时失效' },
      { label: GRANT_DENY, description: '子代理收到被拒绝的回包，不会动手' },
    ],
    multiSelect: false,
    // 这张卡就是一次授权：DSH 认得这个形状，会把它渲染成批准/拒绝，而不是普通选择题
    intent: { kind: 'approval', approve: GRANT_ALLOW, reject: GRANT_DENY, always: GRANT_ALWAYS },
  })

  /**
   * 租约里记的操作者名字。同一个宿主里多个会话共用一个 SessionManager，
   * 名字只用于「谁占着桌面」的报错，不参与互斥判断。
   */
  const ownerOf = (exec) => {
    const id = exec?.agent?.id ?? sessionHeaderOf(exec)?.id
    return typeof id === 'string' && id.length > 0 ? id : HOST_OWNER
  }

  /**
   * 画中画只负责显示；名字取子代理服务里的 self 路径（lead、reviewer/checker），
   * 取不到就退回 agent id。sessionId 是宿主会话 id，不是 Windows 子会话号。
   */
  const agentIdentityOf = (exec) => {
    const owner = ownerOf(exec)
    let ownerName = owner
    let agentKind = 'root'
    try {
      const names = ctx.get('subagents')?.namesOf?.(exec?.agent)
      if (typeof names?.self === 'string' && names.self.length > 0) ownerName = names.self
      if (typeof names?.parent === 'string' && names.parent.length > 0) agentKind = 'subagent'
    } catch { /* 子代理服务不在时只用 id */ }
    return { owner, ownerName, agentKind, sessionId: sessionHeaderOf(exec)?.id ?? owner }
  }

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
          : '\n桌面被用户接手（preempted）之后别自己重试：调 pcwork_wait 等用户点「继续」，回来拿的是新观测，旧 token 与坐标都作废。轮到只有用户才能做的事（登录、验证码、输密码、需要用户确认的弹窗）也用它：带上 reason 说明要用户做什么，把桌面交出去，用户点「继续」你再接着干。'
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
        return `pcwork_* 操作两块桌面。\n默认 desktop:"virtual" 是插件自己的独立登录桌面。全局只能存在一个；它活着时，远程控制软件连进来会落到它上面；PCWork 在空闲 ${Math.round(applied.idleCloseSeconds)} 秒后自动注销。桌面全机唯一，做完事立刻 pcwork_session close。确实要跨过这段空闲继续用时才 renew 续期（单次最长 ${Math.round(applied.idleRenewMaxSeconds)} 秒），续期不是留着桌面的理由，用完一样立刻 close。\ndesktop:"main" 接手用户正在使用的桌面。只开放 snapshot / ui / input；命令行与会话控制仍在独立桌面。动作要带 snapshot 返回的 observation。第一次动键鼠前先询问用户，同意后带 allowTakeover: true。碰到更高完整性级别的窗口（任务管理器、管理员程序）同样先询问，同意后带 allowElevate: true 才拉起提权代理（一次 UAC）。高危动作要用户确认。用户一碰键鼠，桌面就交还（preempted，屏幕右上角的牌子转橙并显示「继续」「收工」）。${exec}${browser}${ui}${steps}${route}${waited}${handoff}${task}${grant}${setup}${identity}${batch}\n只有画布、自绘界面、没有自动化接口的程序才用截取画面配坐标点击。`
      },
    }), 'pcwork: prompt section')
  })

  // agent 那边的动静也算「在用」：回合与任何工具调用都重置倒计时，工具在途时到期也不收。
  // 会话号要一起传下去：别处的 agent 排队查 status 不该把持有者的倒计时续上。
  ctx.effect(() => ctx.on('session/event', (session, event) => sessions.noteHostEvent(session?.id ?? session?.header?.id, event)), 'pcwork: host activity')

  if (platformSupported && config.exposeSessionTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_session',
      description: "独立桌面会话：open 打开，close 关闭并结束会话，status 查状态，resize 改尺寸，renew 续期空闲倒计时。桌面全机唯一，用完立刻 close；续期只为跨过空闲窗口，不是留着桌面的理由。",
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status', 'resize', 'renew'], description: '要执行的动作', required: true },
        desktop: VIRTUAL_DESKTOP_PARAM,
        waitMs: { type: 'number', description: 'open 时最多等多久（毫秒），默认 0' },
        width: { type: 'number', description: '新桌面宽度（像素，最小 200）' },
        height: { type: 'number', description: '新桌面高度（像素，最小 200）' },
        seconds: { type: 'number', description: 'renew 续期多少秒，缺省等于 idleCloseSeconds，上限见 idleRenewMaxSeconds' },
      },
      output: {
        schema: statusSchema,
        render: (args, value) => [{ type: 'text', text: `pcwork_session ${args.action}: ${JSON.stringify(value)}` }],
      },
      isConcurrencySafe: (args) => args.action === 'status',
      async execute(args, exec) {
        assertDesktopSupported(args)
        return await timed('pcwork_session', args.action, async () => {
          if (args.action === 'open') {
            const waitMs = Math.round(Number(args.waitMs ?? 0))
            const identity = agentIdentityOf(exec)
            return await sessions.openSession({
              owner: identity.owner,
              ownerName: identity.ownerName,
              agentKind: identity.agentKind,
              sessionId: identity.sessionId,
              waitMs: Number.isFinite(waitMs) ? waitMs : 0,
            })
          }
          if (args.action === 'close') return await sessions.closeSession(ownerOf(exec))
          if (args.action === 'resize') {
            const width = Math.round(Number(args.width))
            const height = Math.round(Number(args.height))
            if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200) {
              throw new Error('resize 需要 width 与 height，且都不小于 200')
            }
            await sessions.resize(width, height, 100, ownerOf(exec), agentIdentityOf(exec))
            return { ...await sessions.status({ actor: ownerOf(exec) }), setup: await sessions.setup() }
          }
          if (args.action === 'renew') {
            const renewal = sessions.renew(args.seconds, ownerOf(exec))
            return { ...await sessions.status({ actor: ownerOf(exec) }), renewal, setup: await sessions.setup() }
          }
          return { ...await sessions.status({ actor: ownerOf(exec) }), setup: await sessions.setup() }
        })
      },
    })))
  }

  if (platformSupported && config.exposeSnapshotTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_snapshot',
      description: "截取当前画面，返回路径、尺寸和 observationId。UAC 安全桌面出现时截取安全桌面。",
      parameters: {
        desktop: DESKTOP_PARAM,
        hwnd: { type: 'number', description: '主桌面：要抓的窗口，省略抓当前窗口' },
        grantToken: GRANT_TOKEN_PARAM,
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
      },
      output: {
        // 抓帧失败时回的是原因信封（没有 path/width/height），所以这里不能写成严格形状
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', description: '抓到了给 true；被拦或没后端时给 false，原因见 reason / detail' },
            path: { type: 'string' },
            width: { type: 'number' },
            height: { type: 'number' },
            sessionId: { type: 'number' },
            observation: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '信封里的观测号，与 observationId 同值；被拒且没有观测时为 null' },
            captureStatus: { type: 'string', description: '主桌面：抓帧后端的最后状态，失败时带原始错误（例如 no_frame (…)）' },
            detail: { type: 'string', description: '被拒或失败时的一句说明' },
            risk: { type: 'object', additionalProperties: true, description: '高危判定命中时回命中类别与词' },
            channel: { type: 'string', description: '抓帧通道：sidecar=侧车（DXGI/PrintWindow 直采），helper=会话内截取，secure=UAC 安全桌面，wgc=主桌面窗口抓取，printwindow=主桌面 GDI 退路' },
            hwnd: { type: 'number', description: '主桌面抓到的是哪个窗口' },
            origin: { type: 'array', items: { type: 'number' }, description: '主桌面：图像左上角在屏幕上的物理坐标，坐标动作要用屏幕像素' },
            clientOrigin: { type: 'array', items: { type: 'number' }, description: '主桌面：客户区左上角的屏幕坐标' },
            clientSize: { type: 'array', items: { type: 'number' }, description: '主桌面：客户区尺寸' },
            dpiScale: { type: 'number', description: '主桌面：该窗口所在显示器的缩放比例' },
            observationId: { type: 'string', description: '观测版本号，交给 input/ui 的 observation 参数' },
            lane: { type: 'string', description: '动作后端：virtual=独立桌面' },
            replaySafe: { type: 'boolean', description: '失败能否直接重试（只读动作为 true）' },
            degraded: { type: 'boolean', description: '是否退到了次级通道' },
            reason: { type: 'string', description: 'ok 以外的原因码：stale / blocked / needs_confirmation / desktop_unsupported' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => [{
          type: 'text',
          text: value.ok === false || value.path === undefined
            ? `pcwork_snapshot 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}`.trim()
            : `${value.path} (${value.width}×${value.height})`,
        }],
      },
      // 只读：抓帧不改桌面状态，几路并发没有冲突（落盘文件名带时间戳）
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: 'snapshot', hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const value = await timed('pcwork_snapshot', 'shot', () => sessions.act({
          desktop: args.desktop, command: 'snapshot', params: { hwnd: args.hwnd, allowElevate: args.allowElevate },
        }, ownerOf(exec), agentIdentityOf(exec)))
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeInputTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_input',
      description: "执行真实键鼠输入，坐标取当前截取画面的像素。",
      parameters: {
        action: {
          type: 'string',
          enum: ['move', 'click', 'type', 'key', 'launch', 'moveRelative', 'wheel', 'drag', 'chord', 'hold'],
          description: '输入类型',
          required: true,
        },
        desktop: DESKTOP_PARAM,
        observation: OBSERVATION_PARAM,
        hwnd: { type: 'number', description: '主桌面：动作的目标窗口' },
        grantToken: GRANT_TOKEN_PARAM,
        lane: { type: 'string', enum: ['auto', 'automation', 'pen', 'message', 'foreground'], description: '主桌面：强制投递档位，默认 auto' },
        allowForeground: { type: 'boolean', description: '主桌面：允许抢前台' },
        allowTakeover: { type: 'boolean', description: '用户已同意接手时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: '投递通道，auto 自动升到 Medium' },
        elevated: { type: 'boolean', description: '独立桌面：走 High 通道（需启动器）' },
        x: { type: 'number', description: 'click/move/hold 的横坐标' },
        y: { type: 'number', description: 'click/move/hold 的纵坐标' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click 使用的按键，默认 left' },
        dx: { type: 'number', description: 'moveRelative 的横向位移' },
        dy: { type: 'number', description: 'moveRelative 的纵向位移' },
        steps: { type: 'number', description: 'moveRelative/drag 的分步数，默认 10/12' },
        x1: { type: 'number', description: 'drag 起点横坐标' },
        y1: { type: 'number', description: 'drag 起点纵坐标' },
        x2: { type: 'number', description: 'drag 终点横坐标' },
        y2: { type: 'number', description: 'drag 终点纵坐标' },
        holdMs: { type: 'number', description: 'drag 按下后的停顿（毫秒），默认 0' },
        ms: { type: 'number', description: 'hold 的按住时长（毫秒），默认 500' },
        delta: { type: 'number', description: '滚动量，一格 120' },
        horizontal: { type: 'boolean', description: '水平滚动，默认 false' },
        modifiers: {
          type: 'array',
          items: { type: 'number' },
          description: '修饰键虚拟键码，Ctrl=17、Shift=16、Alt=18',
        },
        text: { type: 'string', description: 'type 要输入的文本' },
        vk: { type: 'number', description: 'key/chord 的虚拟键码' },
        exe: { type: 'string', description: 'launch 的可执行文件' },
        args: { type: 'string', description: 'launch 的参数' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: `pcwork_input ${args.action}: ${JSON.stringify(value)}` }],
      },
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: args.action, hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        // grantToken 只在守卫里消费，不进总线
        const { action, desktop, observation, grantToken, ...rest } = args
        const value = await timed('pcwork_input', action, () => sessions.act({
          desktop, observation, command: action, params: rest,
        }, ownerOf(exec), agentIdentityOf(exec)))
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeInputTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_wait',
      description: "把主桌面交还给用户，等用户点「继续」或「收工」。",
      parameters: {
        desktop: { type: 'string', enum: ['main', 'virtual'], description: '默认 main；独立桌面用 pcwork_handoff' },
        reason: { type: 'string', description: '要用户做什么，牌上只显示前 24 字' },
        hwnd: { type: 'number', description: '接着操作的窗口，取 snapshot 或 preempted 回包的 hwnd' },
        timeoutMs: { type: 'number', description: '最多等多久（毫秒），默认 120000' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: `pcwork_wait: ${value.state ?? value.reason}` }],
      },
      async execute(args, exec) {
        const desktop = args.desktop ?? 'main'
        // 交接要用户看屏幕：这条路径不接受令牌，子代理永远走不了
        const guard = guardMain({ desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const timeoutMs = Math.max(1000, Math.trunc(args.timeoutMs ?? 120000))
        return await timed('pcwork_wait', 'wait', () => sessions.act({
          desktop,
          command: 'waitUser',
          params: { hwnd: args.hwnd, reason: args.reason, timeoutMs },
          deadlineMs: timeoutMs + 15000,
        }, ownerOf(exec), agentIdentityOf(exec)))
      },
    })))
  }

  if (platformSupported && config.exposeExecTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_exec',
      description: '在独立桌面会话里执行命令，返回 stdout、stderr 和 exitCode。',
      parameters: {
        command: { type: 'string', description: '要执行的命令行，语法按 shell', required: true },
        shell: { type: 'string', enum: ['cmd', 'powershell'], description: '解释 command 的 shell，默认 cmd' },
        cwd: { type: 'string', description: '工作目录，默认继承 helper' },
        timeoutMs: { type: 'number', description: `超时毫秒数，上限 ${Math.round(options.execTimeoutMs)}；后台执行不受它限制` },
        run_in_background: { type: 'boolean', description: '立刻返回 jobId，输出用 job_output 读' },
        elevated: { type: 'boolean', description: '以管理员完整令牌执行，需要 pcwork-launch' },
        desktop: VIRTUAL_DESKTOP_PARAM,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            exitCode: { type: 'number', required: true },
            timedOut: { type: 'boolean', required: true },
            truncated: { type: 'boolean', required: true },
            stdoutTruncated: { type: 'boolean', description: 'stdout 是否被截断；截掉的尾部在 stdoutSpillPath' },
            stderrTruncated: { type: 'boolean', description: 'stderr 是否被截断；截掉的尾部在 stderrSpillPath' },
            durationMs: { type: 'number' },
            stdout: { type: 'string', required: true },
            stderr: { type: 'string', required: true },
            stdoutBytes: { type: 'number' },
            stderrBytes: { type: 'number' },
            stdoutSpillPath: { type: 'string', description: 'stdout 超出上限时，被截掉那段的宿主路径' },
            stderrSpillPath: { type: 'string', description: 'stderr 超出上限时，被截掉那段的宿主路径' },
            channel: { type: 'string', description: '执行通道：cmd=会话内 cmd.exe，powershell=会话内 PowerShell' },
            kind: { type: 'string', enum: ['terminal', 'background', 'promoted'], description: 'terminal=已结束，结果就是回包；background=刚 detach 出去；promoted=到点转后台' },
            jobId: { type: 'string', description: '宿主后台任务 id，用 job_output / job_kill 操作它' },
            stdoutLogPath: { type: 'string', description: '后台命令的 stdout 日志文件，job_output 就是从它读' },
            stderrLogPath: { type: 'string' },
            note: { type: 'string', description: '附加提示：桌面正在由用户接手时，说明命令可能与用户抢窗口' },
            elevated: { type: 'boolean', description: '是否用管理员完整令牌执行' },
            il: { type: 'string', description: '提权后进程的实际完整性级别，例如 High(0x3000)' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => {
          const background = value.kind === 'background' || value.kind === 'promoted'
          const flags = [value.timedOut ? 'timedOut' : '', value.truncated ? 'truncated' : ''].filter(Boolean).join(' ')
          const head = background
            ? `pcwork_exec ${value.kind} job=${value.jobId ?? ''}`
            : `pcwork_exec exit=${value.exitCode} ${value.durationMs ?? 0}ms${flags.length > 0 ? ` ${flags}` : ''}`
          const spill = [
            value.stdoutSpillPath ? `stdout 尾部：${value.stdoutSpillPath}` : '',
            value.stderrSpillPath ? `stderr 尾部：${value.stderrSpillPath}` : '',
          ].filter(Boolean).join('\n')
          const tail = value.stderr.length > 0 ? `\n[stderr]\n${value.stderr}` : ''
          const note = typeof value.note === 'string' && value.note.length > 0 ? `[提示] ${value.note}\n` : ''
          const extra = spill.length > 0 ? `\n[截断尾部]\n${spill}` : ''
          return [{ type: 'text', text: `${head}\n${note}${value.stdout}${tail}${extra}` }]
        },
      },
      async execute(args, exec) {
        assertDesktopSupported(args)
        return await timed('pcwork_exec', args.shell ?? 'cmd', () => sessions.exec(args, ownerOf(exec), agentIdentityOf(exec)))
      },
    })))
  }

  if (platformSupported && config.exposeBrowserTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_browser',
      description: '启动带 CDP 调试端口的 Chromium，返回 attachCommand 交给宿主侧驱动接管。',
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status', 'handoff', 'resume'], description: 'open 起浏览器；close 关掉；status 查实例；handoff 交给用户；resume 等用户处理完', required: true },
        url: { type: 'string', description: 'open 的初始地址' },
        urlContains: { type: 'string', description: 'handoff/resume 只认地址含这个子串的页面' },
        timeoutMs: { type: 'number', description: 'resume 等多久（毫秒），默认 120000' },
        desktop: DESKTOP_PARAM,
        visible: { type: 'boolean', description: 'open 时开窗口，默认 true' },
        proxy: { type: 'string', description: 'open 时用的代理，形如 http://127.0.0.1:7890' },
        downloadDir: { type: 'string', description: 'open 时的下载目录' },
        windowSize: { type: 'array', description: 'open 时的窗口尺寸 [宽,高]' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          const url = typeof value?.viewer?.url === 'string' ? value.viewer.url : ''
          const head = `pcwork_browser ${args.action}: ${JSON.stringify(value)}`
          return [{ type: 'text', text: url.length > 0 ? `接手链接：${url}\n${head}` : head }]
        },
      },
      async execute(args, exec) {
        // 浏览器这条通道没有 allowTakeover，也没有令牌可拿：主桌面浏览器只归主 agent
        const guard = guardMain({ desktop: args.desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        return await timed('pcwork_browser', args.action, async () => {
          if (args.action === 'close') return await sessions.closeBrowser({ desktop: args.desktop }, ownerOf(exec), agentIdentityOf(exec))
          if (args.action === 'status') return await sessions.browserStatus({ desktop: args.desktop })
          if (args.action === 'handoff') {
            return await sessions.handoff({ desktop: args.desktop, urlContains: args.urlContains })
          }
          if (args.action === 'resume') {
            return await sessions.resumeHandoff({
              desktop: args.desktop,
              urlContains: args.urlContains,
              timeoutMs: args.timeoutMs,
            })
          }
          return await sessions.openBrowser({
            url: args.url,
            desktop: args.desktop,
            visible: args.visible,
            proxy: args.proxy,
            downloadDir: args.downloadDir,
            windowSize: args.windowSize,
          }, ownerOf(exec), agentIdentityOf(exec))
        })
      },
    })))
  }

  if (platformSupported && config.exposeHandoffTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_handoff',
      description: "把整个独立桌面交给用户操作，返回接手链接。",
      parameters: {
        action: { type: 'string', enum: ['handoff', 'resume', 'cancel'], description: 'handoff 发起并回链接；resume 等用户完成；cancel 作废链接', required: true },
        desktop: { type: 'string', enum: ['main', 'virtual'], description: '默认 virtual；main 回 handoff_unsupported' },
        timeoutMs: { type: 'number', description: 'resume 等多久（毫秒），默认 300000' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          const url = typeof value?.viewer?.url === 'string' ? value.viewer.url : ''
          const head = `pcwork_handoff ${args.action}: ${JSON.stringify(value)}`
          return [{ type: 'text', text: url.length > 0 ? `接手链接：${url}\n${head}` : head }]
        },
      },
      async execute(args, exec) {
        // 交出整块桌面等于交出一个登录会话：这条路径不接受令牌，子代理永远走不了主桌面
        const guard = guardMain({ desktop: args.desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        return await timed('pcwork_handoff', args.action, async () => {
          const desktop = args.desktop ?? 'virtual'
          if (args.action === 'cancel') return await sessions.cancelHandoffDesktop({ desktop })
          if (args.action === 'resume') return await sessions.resumeHandoff({ desktop, timeoutMs: args.timeoutMs })
          return await sessions.handoffDesktop({ desktop })
        })
      },
    })))
  }

  if (platformSupported && config.exposeUiTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_ui',
      description: '用 UIA 读写窗口：probe 枚举窗口，tree 读界面树，click 等动作按 token 操作，get/wait 读单元素与等待状态。',
      parameters: {
        action: { type: 'string', enum: ['probe', 'tree', 'click', 'dblclick', 'focus', 'select', 'set', 'get', 'wait'], description: 'probe 枚举窗口并给能力摘要；tree 取有界树；click 点击；dblclick 双击；focus 聚焦；select 选中；set 写值；get 读单个元素；wait 等元素状态', required: true },
        hwnd: { type: 'number', description: '窗口句柄：probe 可省略（省略即枚举全部），tree 必填' },
        pid: { type: 'number', description: 'probe 时只测这个进程的窗口' },
        query: { type: 'string', description: 'tree 的子串投影：只回名字/类型/AutomationId 匹配的行，序号保持原值' },
        root: { type: 'string', description: 'tree 从某个节点的 token 往下读，用于对截断处下钻；token 失效时回退整窗并在回包标 degraded' },
        since: { type: 'string', description: 'tree 增量读：latest 或上次返回的 snapshot，只回新增/变化/删除三类行；query/深度/预算变了会退回全量并在 sinceStatus 说明' },
        maxNodes: { type: 'number', description: '节点上限，默认 250、硬顶 5000' },
        depth: { type: 'number', description: '树深上限：probe 默认 10，tree 默认 25' },
        offset: { type: 'number', description: 'tree 从第几个节点开始返回，默认 0；上一页末尾会给下一页的 offset' },
        limit: { type: 'number', description: 'tree 每页字符预算，默认 8000，范围 1000-40000' },
        compact: { type: 'boolean', description: 'tree 省略矩形与长名字，默认 true；要像素坐标时传 false' },
        maxWindows: { type: 'number', description: 'probe 枚举的窗口数上限，默认 15' },
        withPatterns: { type: 'boolean', description: '是否读每个元素的可用模式（默认 true，代价是每元素一次调用）' },
        refresh: { type: 'boolean', description: 'probe 跳过结果复用，强制重新枚举（刚改过界面、或要确认窗口没变时用）' },
        desktop: DESKTOP_PARAM,
        observation: OBSERVATION_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        token: { type: 'string', description: 'click/dblclick/focus/select/set/get/wait 的目标元素 token（tree 返回的 sN:i）' },
        value: { type: 'string', description: 'set 要写入的文本；wait 的 value 谓词用期望子串' },
        predicate: { type: 'string', enum: ['exists', 'enabled', 'visible', 'offscreen', 'value', 'name'], description: 'wait 的判定条件，默认 exists' },
        timeoutMs: { type: 'number', description: 'wait 等多久，默认 2000，上限 10000' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click 退回像素点击时用的按键，默认 left' },
        pixel: { type: 'boolean', description: 'click 时跳过语义模式，直接在矩形中心真实点击' },
        allowTakeover: { type: 'boolean', description: '用户已同意接手时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: 'UIA 通道：auto 读到 Medium 窗口时自动升到 Medium helper（读打包应用必须）；low/medium 强制' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          // 被拒与失败的 envelope 没有 windows/nodes，不先说原因就只剩「0 个窗口」，
          // 看着像探到了一块空桌面
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_ui ${args.action} 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}`.trim() }]
          }
          if (args.action === 'click' || args.action === 'dblclick' || args.action === 'focus' || args.action === 'select' || args.action === 'set') {
            const state = value.mode ?? 'ok'
            const detail = value.detail ? ` (${value.detail})` : ''
            const extra = value.hint ? ` -> ${value.hint}` : ''
            const surfaces = Array.isArray(value.surfaces) && value.surfaces.length > 0
              ? ` 新界面: ${value.surfaces.map((s) => `${s.hwnd} ${s.class} "${s.title}" (${s.kind})`).join(', ')}`
              : ''
            const effect = value.effect ? ` effect=${value.effect}` : ''
            return [{ type: 'text', text: `pcwork_ui ${args.action} ${value.token ?? ''} ${state} ${value.elapsedMs ?? 0}ms${detail}${extra}${effect}${surfaces}` }]
          }
          if (args.action === 'get') {
            const rect = Array.isArray(value.rect) ? ` [${value.rect.join(',')}]` : ''
            return [{ type: 'text', text: `pcwork_ui get ${value.token ?? ''} ${value.type ?? ''} ${value.name ?? ''}${value.aid ? ` #${value.aid}` : ''} enabled=${value.enabled} offscreen=${value.offscreen}${rect}${value.value === undefined ? '' : ` value=${JSON.stringify(value.value)}`} ${value.elapsedMs ?? 0}ms` }]
          }
          if (args.action === 'wait') {
            return [{ type: 'text', text: `pcwork_ui wait ${value.token ?? ''} ${value.predicate ?? ''} satisfied=${value.satisfied} ${value.elapsedMs ?? 0}ms` }]
          }
          if (args.action === 'tree') {
            return [{ type: 'text', text: renderTreeText(args, value) }]
          }
          const rows = (value.windows ?? []).map((win) => {
            const frame = win.frame ?? win.rect
            const extra = frame === undefined ? '' : ` [${frame.join(',')}]`
            const capped = win.nodes === undefined ? '' : ` nodes=${win.nodes ?? 0} rich=${win.rich} ${win.walkMs ?? 0}ms ${JSON.stringify(win.types ?? {})}`
            const flags = win.foreground === true ? ' foreground' : win.minimized === true ? ' minimized' : ''
            return `${win.hwnd} ${win.class || ''} "${win.title || ''}" pid=${win.pid}${extra}${flags}${capped}`
          })
          return [{ type: 'text', text: `pcwork_ui probe: ${value.count ?? 0} 个窗口 ${value.elapsedMs ?? 0}ms\n${rows.join('\n')}` }]
        },
      },
      // 读树与探测只读，可以并发；click/set 会改 UI，必须串行
      isConcurrencySafe: (args) => args.action === 'probe' || args.action === 'tree' || args.action === 'get' || args.action === 'wait',
      async execute(args, exec) {
        const command = UI_ACTION_COMMANDS[args.action] ?? args.action
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: command, hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        // grantToken 只在守卫里消费；token 才是元素 token，照旧传给后端
        const { action, desktop, observation, grantToken, ...rest } = args
        const params = action === 'dblclick' || action === 'focus' || action === 'select'
          ? { ...rest, gesture: action }
          : rest
        const value = await timed('pcwork_ui', action, () => sessions.act({
          desktop, observation, command, params,
        }, ownerOf(exec), agentIdentityOf(exec)))
        return settle(guard.ticket, value)
      },
    })))

    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_ui_steps',
      description: "按顺序执行一组桌面或 UI 动作，一次调用完成多步。默认遇错停止；每步可带 expect 断言，读类步骤可在 tryMs 内置为成功。适合线性流程，不处理分支或循环。",
      parameters: {
        steps: {
          type: 'array',
          required: true,
          description: '按顺序执行的步骤；每步一个 action，加上该 action 自己的参数',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: { type: 'string', enum: STEP_ACTIONS, required: true, description: 'probe/tree/click/dblclick/focus/select/set/get 同 pcwork_ui；type/key/move 同 pcwork_input；exec 同 pcwork_exec；snapshot 同 pcwork_snapshot；wait 只等不碰桌面' },
              label: { type: 'string', description: '这步叫什么，回包里用来指认' },
              expect: {
                type: 'object',
                additionalProperties: false,
                description: '断言：不满足就算这步失败。contains 在回包文本里找子串；field 配 equals/gte/lte/oneOf/notEmpty/empty 按点分路径取字段比对（如 field:"count"、"windows.0.class"）',
                properties: {
                  contains: { type: 'string' },
                  notContains: { type: 'string' },
                  field: { type: 'string' },
                  equals: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }], description: '严格相等的期望值' },
                  gte: { type: 'number' },
                  lte: { type: 'number' },
                  oneOf: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } },
                  notEmpty: { type: 'boolean' },
                  empty: { type: 'boolean' },
                },
              },
              tryMs: { type: 'number', description: '只对 probe/tree/get/exec/snapshot/wait 有效：断言不成立时每 500ms 重跑这一步，到这个时限为止' },
              include: { type: 'string', enum: ['full'], description: '回包里带上这步的完整载荷（默认只给摘要）' },
              hwnd: { type: 'number' },
              pid: { type: 'number' },
              query: { type: 'string' },
              maxNodes: { type: 'number' },
              depth: { type: 'number' },
              root: { type: 'string' },
              since: { type: 'string' },
              maxWindows: { type: 'number' },
              withPatterns: { type: 'boolean' },
              refresh: { type: 'boolean' },
              via: { type: 'string', enum: ['auto', 'low', 'medium'] },
              token: { type: 'string' },
              value: { type: 'string' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              pixel: { type: 'boolean' },
              x: { type: 'number' },
              y: { type: 'number' },
              text: { type: 'string' },
              vk: { type: 'number' },
              command: { type: 'string' },
              shell: { type: 'string', enum: ['cmd', 'powershell'] },
              timeoutMs: { type: 'number' },
              cwd: { type: 'string' },
              ms: { type: 'number', description: 'wait 的等待毫秒数，默认 500' },
            },
          },
        },
        stopOnError: { type: 'boolean', description: '默认 true：某步失败就停，后面的步骤不再执行。设 false 会照发后续步骤' },
        results: { type: 'string', enum: ['summary', 'full', 'none'], description: 'summary 只回每步摘要（默认）；full 附带完整载荷；none 只回整体结论' },
        budgetMs: { type: 'number', description: '整体预算，默认 120000；用完了就停并说明还剩几步' },
        settleMs: { type: 'number', description: '每步成功后额外停顿，默认 0；界面有动画时给 200-500' },
        desktop: DESKTOP_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        allowTakeover: { type: 'boolean', description: '主桌面：已经在对话里得到用户同意才填 true，会带在每步 click/set/type/key 上；同一段连续操作（空闲 60 秒内）不用重复带' },
        allowElevate: { type: 'boolean', description: '主桌面：已经在对话里得到用户同意才填 true，会带在每一步上；目标窗口在更高完整性级别时要拉起提权代理（一次 UAC），没有它就先回 needs_confirmation' },
        ackRisk: ACK_RISK_PARAM,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          const head = value.ok
            ? `pcwork_ui_steps ok: ${value.executed} 步 ${value.ms ?? 0}ms`
            : `pcwork_ui_steps FAILED at #${value.failedIndex ?? '?'}: ${value.error ?? ''}`
          const rows = (value.steps ?? []).map((step) => `${step.ok ? 'ok  ' : 'FAIL'} #${step.i} ${step.action}${step.label ? ` ${step.label}` : ''} ${step.ms}ms ${step.summary}`)
          const payloads = (value.payloads ?? []).map((item) => `#${item.i} ${JSON.stringify(item.reply).slice(0, 2000)}`)
          const tail = value.skipped > 0 ? [`(${value.skipped} 步没有执行)`] : []
          return [{ type: 'text', text: [head, ...rows, ...payloads, ...tail].join('\n') }]
        },
      },
      // 会改桌面状态，按独占执行
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: needsOf(args.steps),
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const value = await timed('pcwork_ui_steps', 'run', () => runSteps(sessions, args, { owner: ownerOf(exec), identity: agentIdentityOf(exec) }))
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeTaskTool) {
    const tasks = new TaskRegistry()
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_task',
      description: "任务级委托：一条任务包含目标与多轮 steps，管步数预算与精简历史。",
      parameters: {
        action: { type: 'string', enum: ['create', 'run', 'read', 'finish', 'drop'], required: true, description: '要执行的动作' },
        taskId: { type: 'string', description: 'create 之外都要，取 create 回包的 id' },
        goal: { type: 'string', description: 'create：一句话目标' },
        hwnd: { type: 'number', description: 'create：目标窗口；后续轮次的窗口动作沿用' },
        steps: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'run：同 pcwork_ui_steps 的 steps' },
        hint: { type: 'string', description: 'run：这一轮为什么这么做或卡在哪' },
        limit: { type: 'number', description: `read：回最近几行历史，默认 ${TASK_LIMITS.historyLines}` },
        desktop: DESKTOP_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        allowTakeover: { type: 'boolean', description: '用户已同意接手时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        stopOnError: { type: 'boolean', description: 'run：默认 true，某步失败就停' },
        budgetMs: { type: 'number', description: 'run：这一轮预算（毫秒），默认 120000' },
        settleMs: { type: 'number', description: 'run：每步后的额外停顿（毫秒）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_task ${args.action} FAILED: ${value.detail ?? value.error ?? value.reason ?? ''}\n${(value.history ?? []).join('\n')}` }]
          }
          const budget = `${value.used ?? 0}/${(value.used ?? 0) + (value.remaining ?? 0)} 步`
          const head = `pcwork_task ${args.action}: ${value.taskId ?? ''} ${value.status ?? ''} ${budget} 证据=${value.evidence ?? '-'}`
          return [{ type: 'text', text: [head, ...(value.history ?? [])].join('\n') }]
        },
      },
      isConcurrencySafe: (args) => args.action === 'read',
      async execute(args, exec) {
        // run 会动桌面，桌面归属来自任务本身；其余动作不碰桌面，不判守卫
        const task = args.action === 'create' ? undefined : tasks.require(args.taskId)
        const guard = args.action === 'run'
          ? guardMain({ desktop: args.desktop ?? task.desktop, grantToken: args.grantToken, needs: needsOf(args.steps) }, exec)
          : { blocked: undefined, ticket: undefined }
        if (guard.blocked !== undefined) return guard.blocked
        return await timed('pcwork_task', args.action, async () => {
          if (args.action === 'create') {
            const created = tasks.create({ goal: args.goal, desktop: args.desktop, hwnd: args.hwnd, ackRisk: args.ackRisk })
            // 主桌面不开会话：建任务时不用问名额
            const setup = created.desktop === 'main' ? undefined : await sessions.setup()
            return { ok: true, ...tasks.view(created, { limit: 0 }), ...(setup === undefined ? {} : { setup }) }
          }
          if (args.action === 'read') {
            return { ok: true, ...tasks.view(task, { limit: args.limit ?? TASK_LIMITS.historyLines }) }
          }
          if (args.action === 'drop') {
            tasks.drop(task)
            return { ok: true, taskId: task.id, status: 'dropped', used: task.used, remaining: tasks.remaining(task), evidence: tasks.evidence(task), history: [] }
          }
          if (args.action === 'finish') {
            const outcome = tasks.finish(task)
            if (outcome.ok !== true) {
              return { ok: false, reason: outcome.reason, detail: outcome.detail, ...tasks.view(task) }
            }
            return { ok: true, ...tasks.view(task), summary: `${task.rounds} 轮 ${task.used} 步` }
          }
          if (task.status !== TASK_STATUS.running) {
            return {
              ok: false,
              reason: 'task_not_running',
              detail: task.status === TASK_STATUS.finished ? '这条任务已经收工；再做事就新建一条' : '这条任务的步数用完了；收工或新建一条',
              ...tasks.view(task, { limit: 5 }),
            }
          }
          const steps = Array.isArray(args.steps) ? args.steps : []
          if (steps.length === 0) {
            return { ok: false, reason: 'steps_empty', detail: 'run 需要 steps：一轮一两条到十条', ...tasks.view(task, { limit: 5 }) }
          }
          const remaining = tasks.remaining(task)
          if (steps.length > TASK_LIMITS.perRound || steps.length > remaining) {
            const detail = steps.length > TASK_LIMITS.perRound
              ? `一轮最多 ${TASK_LIMITS.perRound} 步：拆成两轮`
              : `预算只剩 ${remaining} 步，这么多步跑不完`
            tasks.record(task, { hint: args.hint, budgetExceeded: true })
            return { ok: false, reason: 'budget_exceeded', detail, ...tasks.view(task) }
          }
          const result = await runSteps(sessions, {
            // 任务上记了目标窗口时，步骤里没写 hwnd 的窗口动作沿用它
            steps: task.hwnd === undefined
              ? steps
              : steps.map((step) => (step !== null && typeof step === 'object' ? { hwnd: task.hwnd, ...step } : step)),
            desktop: args.desktop ?? task.desktop,
            allowTakeover: args.allowTakeover,
            allowElevate: args.allowElevate,
            ackRisk: args.ackRisk ?? task.ackRisk,
            stopOnError: args.stopOnError,
            results: 'summary',
            budgetMs: args.budgetMs,
            settleMs: args.settleMs,
          }, { owner: ownerOf(exec), identity: agentIdentityOf(exec) })
          tasks.record(task, { steps: result.steps ?? [], hint: args.hint })
          const view = tasks.view(task)
          const failure = result.ok === false
            ? { failedIndex: result.failedIndex, error: result.error, skipped: result.skipped }
            : {}
          // 只有先在闸门被拦下的那几种原因才退次数：真跑过一步就算动过桌面
          return settle(guard.ticket, { ok: result.ok !== false, reason: result.reply?.reason, ...view, executed: result.executed, ...failure })
        })
      },
    })))
  }

  if (platformSupported && config.exposeGrantTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_grant',
      description: "签发主桌面授权令牌：mint 询问用户并签发，list 查看，revoke 撤销。",
      parameters: {
        action: { type: 'string', enum: ['mint', 'list', 'revoke'], description: 'mint 签发（会询问用户）/ list 列表 / revoke 撤掉', required: true },
        target: { type: 'string', description: 'mint：子代理名或子会话 id，必须是本会话的子孙；revoke 用 token' },
        actions: {
          type: 'array',
          items: { type: 'string' },
          description: `允许的动作：${Object.keys(GRANT_LABELS).join(' / ')}`,
        },
        hwnd: { type: 'number', description: '只在这块窗口上有效，省略不校验' },
        maxActions: { type: 'number', description: `最多用几次，默认 ${GRANT_LIMITS.maxActions}，上限 ${GRANT_LIMITS.maxActionCap}` },
        ttlMs: { type: 'number', description: `多久后失效（毫秒），默认 ${GRANT_LIMITS.ttlMs}，上限 ${GRANT_LIMITS.maxTtlMs}` },
        reason: { type: 'string', description: '给用户看的一句理由' },
        token: { type: 'string', description: 'revoke 的令牌' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.ok === false) {
            return [{ type: 'text', text: `pcwork_grant ${args.action}：${value.reason}${value.detail === undefined ? '' : ` — ${value.detail}`}` }]
          }
          if (args.action === 'mint') {
            const grant = value.grant
            const head = `pcwork_grant: 已签发 ${value.token} → ${grant.label}（${grant.actions.join(' / ')}，${grant.maxActions} 次，${Math.round(grant.expiresInMs / 1000)} 秒）`
            const tail = value.remembered === true
              ? `本次会话内这个范围不再询问用户；把这个 token 原样 send_message 给 ${grant.label}`
              : `把这个 token 原样 send_message 给 ${grant.label}`
            return [{ type: 'text', text: `${head}\n${tail}` }]
          }
          if (args.action === 'revoke') {
            return [{ type: 'text', text: `pcwork_grant: 已撤销 ${args.token}，手上还剩 ${value.count} 份` }]
          }
          const lines = (value.grants ?? []).map((grant) => `${grant.id} → ${grant.label} ${grant.actions.join('/')} ${grant.remaining}/${grant.maxActions} 次，${Math.round(grant.expiresInMs / 1000)} 秒后失效`)
          const remembered = (value.remembered ?? []).map((entry) => `常允许 → ${entry.target} ${entry.actions.join('/')}`)
          const text = [...lines, ...remembered].join('\n')
          return [{ type: 'text', text: text.length === 0 ? 'pcwork_grant: 手上没有令牌' : `pcwork_grant: ${lines.length} 份\n${text}` }]
        },
      },
      isConcurrencySafe: (args) => args.action === 'list',
      async execute(args, exec) {
        const header = sessionHeaderOf(exec)
        if (header?.origin === 'subagent') {
          return {
            ok: false,
            reason: 'lead_only',
            detail: '令牌只能由主 agent 签发；子代理要动主桌面，把被拒回包里的 consent 原文 send_message 给 lead',
          }
        }
        return await timed('pcwork_grant', args.action, async () => {
          if (args.action === 'list') {
            return { ok: true, grants: grants.list(), count: grants.size, remembered: [...standing.values()] }
          }
          if (args.action === 'revoke') {
            const token = args.token ?? ''
            const view = grants.list().find((item) => item.id === token)
            if (!grants.revoke(token)) {
              return { ok: false, reason: 'token_not_found', detail: `没有这个令牌：${token === '' ? '(空)' : token}` }
            }
            // 撤令牌时把同一范围的「总是允许」一起撤掉：否则下一张没有用户确认就签出来了
            if (view !== undefined) standing.delete(standingKey(view.target, view.desktop, view.hwnd))
            return { ok: true, revoked: true, count: grants.size }
          }
          const actions = (args.actions ?? []).filter((item) => typeof item === 'string' && item.length > 0)
          if (actions.length === 0) {
            return { ok: false, reason: 'actions_required', detail: `至少给一条动作：${Object.keys(GRANT_LABELS).join(' / ')}` }
          }
          // 签不出来的动作就别签：令牌换不到可用的动作，只会在执行那一步撞硬拒
          const ungrantable = actions.filter((item) => !(item in GRANT_LABELS))
          if (ungrantable.length > 0) {
            return {
              ok: false,
              reason: 'action_not_grantable',
              detail: `这些动作令牌管不到：${ungrantable.join(' / ')}。能签的：${Object.keys(GRANT_LABELS).join(' / ')}`,
            }
          }
          const userQuestions = ctx.get('userQuestions')
          if (typeof userQuestions?.ask !== 'function') {
            return { ok: false, reason: 'consent_unavailable', detail: '这个环境里无法询问用户（userQuestions 不可用）：主 agent 自己上主桌面' }
          }
          const subagents = ctx.get('subagents')
          const found = typeof subagents?.listDescendants === 'function'
            ? await resolveTarget(subagents, header, exec, args.target)
            : { ok: false, reason: 'subagents_unavailable', detail: '读不到子代理列表：这个环境不支持委派，主 agent 自己做' }
          if (found.ok !== true) return found
          const label = found.entry.name ?? found.entry.label ?? found.entry.id
          const wantedActions = Number.isFinite(args.maxActions) ? Math.trunc(args.maxActions) : GRANT_LIMITS.maxActions
          const maxActions = Math.min(Math.max(wantedActions, 1), GRANT_LIMITS.maxActionCap)
          const wantedTtl = Number.isFinite(args.ttlMs) ? Math.trunc(args.ttlMs) : GRANT_LIMITS.ttlMs
          const ttlMs = Math.min(Math.max(wantedTtl, 1_000), GRANT_LIMITS.maxTtlMs)
          const scope = [...standing.values()].find((entry) => standingCovers(entry, {
            target: found.entry.id, desktop: 'main', hwnd: args.hwnd, actions,
          }))
          if (scope !== undefined) {
            // 用户说过这个范围可以：额度按当时那张卡封顶，不能借「总是允许」放大
            const grant = grants.mint({
              target: found.entry.id,
              label,
              actions,
              hwnd: args.hwnd,
              maxActions: Math.min(maxActions, scope.maxActions),
              ttlMs: Math.min(ttlMs, scope.ttlMs),
              reason: args.reason ?? '',
            })
            return { ok: true, token: grant.id, grant: grants.view(grant), remembered: true }
          }
          const card = grantCard({ label, desktop: 'main', actions, hwnd: args.hwnd, maxActions, ttlMs, reason: args.reason ?? '' })
          let answer
          try {
            answer = await userQuestions.ask({ questions: [card], agent: exec.agent, signal: exec.signal })
          } catch (error) {
            return { ok: false, reason: 'consent_unavailable', detail: `询问不到用户：${error?.message ?? String(error)}` }
          }
          const selected = answer?.answers?.find((item) => item.id === 'grant')?.selected ?? []
          const always = selected.includes(GRANT_ALWAYS)
          if (!always && !selected.includes(GRANT_ALLOW)) {
            return { ok: false, reason: 'consent_denied', detail: '用户没有允许这次授权：别重试，换主 agent 自己做，或请用户给一条更窄的授权' }
          }
          const grant = grants.mint({
            target: found.entry.id, label, actions, hwnd: args.hwnd, maxActions, ttlMs, reason: args.reason ?? '',
          })
          if (always) {
            standing.set(standingKey(found.entry.id, 'main', args.hwnd), {
              target: found.entry.id, desktop: 'main', hwnd: args.hwnd, actions, maxActions, ttlMs,
            })
          }
          return { ok: true, token: grant.id, grant: grants.view(grant), remembered: always }
        })
      },
    })))
  }

  if (platformSupported && config.exposeRouteTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_route',
      description: "询问应用该走哪条操作通道，返回建议、首个调用与已知陷阱；record 记下跑通的方案。",
      parameters: {
        action: { type: 'string', enum: ['suggest', 'record'], description: '默认 suggest；record 是把刚跑通的配方写进 stateDir/recipes/<app>.json' },
        target: { type: 'string', description: '应用名、exe 名或路径、aumid、URL，或窗口标题/类名片段' },
        hwnd: { type: 'number', description: '已知窗口句柄，比 target 准' },
        pid: { type: 'number', description: '已知进程号' },
        probe: { type: 'boolean', description: '默认 true：会话开着就顺带读一次窗口能力' },
        refresh: { type: 'boolean', description: 'probe 跳过缓存重新枚举' },
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: 'probe 走哪个 helper，同 pcwork_ui' },
        recipe: { type: 'boolean', description: '默认 true：优先推荐该应用记下的配方' },
        stats: { type: 'boolean', description: '默认 true：读历史成功率' },
        channel: { type: 'string', enum: Object.keys(CHANNELS), description: 'record 必填：这次跑通的通道' },
        how: {
          type: 'object',
          additionalProperties: true,
          description: 'record：跑通的调用形状，下次原样给出',
        },
        traps: {
          type: 'array',
          items: { type: 'string' },
          description: 'record：这次踩过的坑',
        },
        app: { type: 'string', description: 'record：应用的真实名字' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          if (value.recorded === true) {
            return [{ type: 'text', text: `pcwork_route 配方已记录：${value.recipe.app} → ${value.recipe.channel}\n${value.file}` }]
          }
          const head = [`pcwork_route: ${value.app ?? '(未知应用)'} → 推荐 ${value.recommended ?? '(无可用通道)'}`, `依据 ${value.evidence?.source}${value.evidence?.cached === true ? '（probe 命中缓存）' : ''}`]
          const rows = (value.channels ?? []).map((item) => `${item.id === value.recommended ? '*' : ' '} ${item.id}(${item.score}) ${item.blocked === undefined ? item.why?.[0] ?? '' : `不可用：${item.blocked}`}`)
          const traps = (value.traps ?? []).map((text) => `陷阱：${text}`)
          const note = value.probeNote === undefined ? [] : [`注：${value.probeNote}`]
          return [{ type: 'text', text: [head.join('\n'), ...rows, ...traps, ...note].join('\n') }]
        },
      },
      // 只读：读 probe 缓存、读配方、读 metrics，不改桌面状态
      isConcurrencySafe: () => true,
      async execute(args) {
        return await timed('pcwork_route', args.action ?? 'suggest', () => (args.action === 'record'
          ? routeRecord(options, args)
          : routeSuggest(options, sessions, args)))
      },
    })))
  }

  if (platformSupported && config.exposePreviewTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_preview',
      description: "返回独立桌面的实时预览地址，用户可在浏览器中旁观 agent 操作。",
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            open: { type: 'boolean', required: true },
            url: { type: 'string' },
            route: { type: 'string' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => [{ type: 'text', text: value.open ? String(value.url) : '会话未打开' }],
      },
      // 只读：读的是会话状态，不碰桌面
      isConcurrencySafe: () => true,
      async execute() {
        const status = await sessions.status()
        const origin = ctx.get('webServer')?.getOrigin?.() ?? ''
        return { open: status.open, url: externalOpenUrl(ctx, status.previewUrl ?? '', origin), route: options.previewRoute }
      },
    })))
  }

  // 预览与面板 API 都挂到宿主 HTTP 服务。webServer 与 connection 都是可选服务：
  // 用 ctx.inject 等它们就绪再注册，否则插件先于它们加载时这条路由会静默丢失。
  // connection.requestRejection 是宿主的信任与登录闸门，跳过它等于把 agent 的桌面
  // 暴露给本机任意进程，所以每条请求都先过一遍。
  let previewMirrorUrl = ''
  ctx.inject(['webServer', 'connection'], (routeCtx) => {
    // 桌面端内置浏览器只放行非宿主端口，预览页与接手页靠这个回环镜像才能打开
    routeCtx.effect(() => {
      const origin = routeCtx.webServer.getOrigin?.() ?? ''
      const mirror = createPreviewMirror({
        origin,
        route: options.previewRoute,
        previewKey: () => sessions.previewKey,
        connection: routeCtx.connection,
        onListen: (value) => { previewMirrorUrl = value },
        logger: ctx.logger,
      })
      return () => {
        previewMirrorUrl = ''
        mirror.close()
      }
    }, 'pcwork: preview mirror')

    // 预览页与无损帧（shot.png）是纯读取，用 resource 交给宿主统一处理 GET/HEAD
    routeCtx.effect(() => routeCtx.webServer.register({
      kind: 'prefix',
      path: options.previewRoute,
      resource: (request) => {
        const rejection = routeCtx.connection.requestRejection({ headers: request.headers })
        if (rejection !== undefined) {
          return Promise.resolve(new Response('Unauthorized', { status: rejection }))
        }
        return sessions.proxyPreview(request)
      },
    }), 'pcwork: preview route')

    // 预览页本身是 GET，流走同一前缀下的 WebSocket：'resource' 只接 GET/HEAD，
    // 升级请求必须单独注册到 webServer 的 upgrade 表（精确匹配，无匹配的会被直接断开）。
    // 认证闸门与 HTTP 路由一致：requestRejection 过 Host/Origin 围栏和登录凭证，
    // 不 claim socket（那是 API 对等体的语义，预览只需要读）。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/stream.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachPreviewStream(request, socket, head)
      },
    }), 'pcwork: preview stream')

    // WebRTC 信令：和预览流共用 Host/登录闸门，票据在 endpoint 内校验。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/webrtc.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachWebRtcSignal(request, socket, head)
      },
    }), 'pcwork: webrtc signal')

    // 接手页的输入通道：票据在连上后的第一条 auth 消息里，升级路由只做认证闸门。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/viewer.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachViewer(request, socket, head)
      },
    }), 'pcwork: viewer stream')

    // 画中画：无头浏览器的 CDP JPEG 扇出。和接手页一样，先过宿主的信任/登录闸门。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/browser.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        void sessions.attachBrowserWatch(request, socket, head).catch((error) => {
          rejectUpgrade(socket, error?.status ?? 500, error?.message ?? '画中画流启动失败')
        })
      },
    }), 'pcwork: browser watch')

    // 面板 API 含 open/close/snapshot 三个 POST，resource 只接 GET/HEAD，
    // 因此这里用 handler 自己持有整条响应生命周期（认证闸门在 handler 内）
    routeCtx.effect(() => routeCtx.webServer.register({
      kind: 'prefix',
      path: options.apiRoute,
      handler: createApiHandler({
        sessions,
        options,
        connection: routeCtx.connection,
        logger: ctx.logger,
        // 内置浏览器打不开宿主端口，面板据此换到镜像地址打开预览页与接手页
        mirrorUrl: () => previewMirrorUrl,
        // 预览页地址只在服务端算得对：桌面端要先用 launch token 换宿主 cookie
        previewOpenUrl: () => {
          const url = sessions.previewPageUrl()
          // 宿主 HTTP 还没起来时只有路径，新标签页打不开，当作地址不可用
          return url.startsWith('/') ? '' : externalOpenUrl(ctx, url)
        },
      }),
    }), 'pcwork: api routes')

    // 客户端 bundle 不写死任何路径：路由前缀跟着 index 注入下发给页面。
    // 面板在 apply 之后才读这个全局，经典脚本（global 行）先于模块脚本执行，读得到。
    routeCtx.effect(() => routeCtx.on('webserver/index-inject', (table) => {
      table.push({
        kind: 'global',
        name: 'pcworkBoot',
        value: {
          apiRoute: options.apiRoute,
          previewRoute: options.previewRoute,
          previewKey: sessions.previewKey,
          streamUrl: `${options.previewRoute}/stream.ws`,
          snapshotUrl: `${options.apiRoute}/snapshot/latest`,
        },
      })
    }), 'pcwork: boot config')
  })

  // 卸载插件（或 reload）时把侧车、helper、登录项一并收掉
  ctx.effect(() => () => {
    // 先把队列里的埋点排空再拆会话：最后几行正好是「关掉了没有」
    void metrics.close()
    return sessions.dispose()
  })
}