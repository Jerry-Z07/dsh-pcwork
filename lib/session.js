// 一次 PCWork 会话的生命周期：写登录项 → 起侧车建子会话 → 连 helper 端点 → 用 / 收尾。
// 动作有两条后端：独立桌面（helper + 侧车）与主桌面（pcwork-desktop.exe broker），
// 由 lib/action-bus.js 统一信封与原因码。任何一步失败都抛结构化错误，由工具层原样交给模型，不做静默降级。
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createActionBus } from './action-bus.js'
import { regionOfShot } from './coordinates.js'
import { filterProbeResult } from './ui-tree.js'
import { decodeBackpressureSource } from './decode-backpressure.js'
import {
  ASSIST_ACTION_COMPLETE,
  ASSIST_ACTION_DONE,
  ASSIST_ACTION_OPEN_VIEWER,
  ASSIST_DEFAULT_TIMEOUT_MS,
  ASSIST_VIEWER_TIMEOUT_MS,
  assistMessage,
  assistTitle,
} from './assist.js'
import { HANDOFF_REASONS, detectObstacle, probePage } from './handoff.js'
import { externalOpenUrl } from './external-open.js'
import { INPUT_ACTIONS } from './api.js'
import { writableForLowIntegrity } from './integrity.js'
import {
  browserLaunchArgs,
  detectBrowserExe,
  driverFields,
  joinCommandLine,
  portAlive,
  probeCdp,
  waitPortClosed,
  writeDownloadPrefs,
} from './browser.js'
import {
  PORT_SPAN,
  createBrowserRegistry,
  killByProfileCommand,
  pickPort,
  spawnDetached,
} from './browser-session.js'
import { BrowserWatchStream } from './browser-watch.js'
import { createViewerBridge } from './viewer-bridge.js'
import { ChildSessionCtl } from './child-session.js'
import { assertChildSession, assertSpawnedSession, SESSION_GUARD_CODES } from './desktop-guard.js'
import { DesktopLease, HOST_OWNER, hostAlive, hostAliveExact, judgeDesktopOwner, judgeStaleClaim, shouldYield } from './lease.js'
import { mainDesktopBackend } from './desktop.js'
import { execEnvelope, execOutcome, jobsOf, resolveExecTimeout, startExecJob } from './exec-job.js'
import { activateViaLauncher, launchViaLauncher, launcherCaps, launcherStatus, launcherUnavailableMessage, spawnWithToken } from './launcher.js'
import { pruneLogs } from './log-retention.js'
import { captureSessionShot } from './snapshot.js'
import { cropSnapshot } from './image-ops.js'
import { HelperClient } from './helper.js'
import { noteHeld, releaseSteps } from './held-inputs.js'
import { createHud } from './hud.js'
import { ensureStaged, stageNative } from './native-stage.js'
import { encodersForCodec, helperArgv, newHelperId, quoteArg, streamArgv, streamBitrateFor } from './options.js'
import { backendOfEncoder, codecOfEncoder, PreviewStream } from './stream.js'
import { filterEncodersByProbe, probeStream } from './stream-probe.js'
import { cleanupWebRtc, WebRtcHub } from './webrtc.js'
import { SidecarClient } from './sidecar.js'
import { describeReadiness } from './setup.js'
import { checkBinaries, checkCredential, checkLauncher, checkChildSession, checkFrameRate } from './readiness.js'
import { runCredential, runInstall, saveCredential as writeCredential } from './setup-install.js'
import { runUninstall } from './launcher-uninstall.js'
import { ProbeCache } from './uicache.js'
import { WsConnection, rejectUpgrade } from './ws.js'
import { MAX_MESSAGE_BYTES, RECOMMENDED_TIMEOUT_MS, RemoteSession } from './remote.js'
import { CdpInputSink, CdpFrameSource } from './remote-cdp.js'
import { DesktopFrameSource, DesktopInputSink } from './desktop-handoff.js'
import { remoteViewerPage } from './remote-viewer.js'
import { SecureDesktop, securePage } from './secure-desktop.js'
import { appOf, diffTreeNodes, keyTreeNodes, nodeSignature, pngSize, previewPage, VIEWER_CSP } from './preview-page.js'

// 预览页相关符号保持从 session.js 导出，现有调用方无需改导入路径
export { VIEWER_CSP, previewPage, pngSize, appOf, keyTreeNodes, nodeSignature, diffTreeNodes }

const run = promisify(execFile)

/** 正整数毫秒；缺省或非法时用 fallback */
function positiveMs(value, fallback) {
  const ms = Math.trunc(Number(value))
  return Number.isFinite(ms) && ms > 0 ? ms : fallback
}

/**
 * 观看端状态的统一字段：原生观看端走原帧端口，decode 由观看端经输入桥回报；
 * 网页端的对应字段是 transport=webrtc|websocket、decode=webrtc|webcodecs。
 */
export function viewerStatusFields(bridge, alive) {
  if (!alive) return {}
  const fields = { transport: 'raw', decode: bridge?.decode ?? 'unknown' }
  if (bridge?.backend !== undefined) fields.backend = bridge.backend
  if (bridge?.fallbackReason !== undefined) fields.fallbackReason = bridge.fallbackReason
  return fields
}

/** pcwork_ui 的四个动作在总线里的命令名，与 lib/index.js 的 action 枚举一一对应 */
const UI_COMMANDS = new Set(['uiProbe', 'uiTree', 'uiClick', 'uiSetValue', 'uiGet', 'uiWait'])

/** 安全桌面能接的输入命令；移动也要走安全桌面，普通 helper 不在 Winlogon 桌面 */
const SECURE_INPUT_COMMANDS = new Set([
  'type', 'key', 'keydown', 'keyup', 'click', 'mousedown', 'mouseup', 'move', 'wheel', 'drag', 'chord',
])

/**
 * 输入前查安全桌面状态最多等多久。启动器管道抖动时一次查询能卡到 2.5 秒，
 * 让每一次按键都跟着等；超时按「不在安全桌面」放行，查询继续在后台补。
 * 状态缓存 1.2 秒，所以空闲后的第一下输入才付这笔钱；等太久就是点一下卡几帧，
 * 右键菜单看着像没反应。
 */
const SECURE_INPUT_STATE_WAIT_MS = 40

/**
 * 复核安全桌面状态的等待时间。只在刚看到过活动安全桌面、或这次查询本身失败时用：
 * 安全桌面上普通 helper 的 SendInput 一定失败，宁可多等一帧也不能把输入投错桌面。
 */
const SECURE_INPUT_RECHECK_MS = 300

/** 接管页按 100ms 的节拍要光标形状，查询超过这个时间就当没获取到，页面继续用自绘箭头 */
const CURSOR_SHAPE_TIMEOUT_MS = 800

/** 观看端按 200ms 的节拍要独立桌面光标位置，查询超时就跳过这一轮 */
const CARET_TIMEOUT_MS = 600

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

/** helper 把提权前台判成 needs_high：正常回包或抛出的错误都要换 High 中继 */
export function needsHighChannel(reply) {
  return (reply?.ok === false && reply.error === 'needs_high') || reply?.code === 'needs_high'
}

/** 高权限输入中继的目录按会话分：两个会话各有一个中继，不会抢同一批请求文件 */
export function inputRelayDir(stateDir, session) {
  return join(stateDir, 'input-relay', String(session))
}

/** 状态牌的推送节拍：牌面自己按秒走表，宿主只校钟，3 秒足够且不会让管道积压 */
const HUD_PUSH_INTERVAL_MS = 3000

/** 服务的 CreateProcessAsUser 回 367（ERROR_CHILD_PROCESS_BLOCKED）只说明子会话还在登录 */
const spawnBlockedByLogon = (error) => /CreateProcessAsUser=367(?!\d)/.test(error?.message ?? '')

/**
 * 投递失败还值不值得等。会话刚建、登录还没完时一个可借令牌的进程都没有，
 * 这跟 367 是同一件事的两面，都要等到登录完成。
 */
export function spawnTransient(candidateCount, error) {
  return candidateCount === 0 || spawnBlockedByLogon(error)
}

/** 等登录完成的重试间隔；两处合计最多等 SPAWN_READY_WAIT_MS，再投不进去就当真的失败 */
const SPAWN_BLOCKED_RETRY_MS = 500
const SPAWN_READY_WAIT_MS = 10000
const HELPER_READY_WAIT_MS = 6000

/** UIA 对不可见元素给 -2147483648 这类哨兵矩形，旧 helper 没标 off 时按不可见处理 */
function isOffscreenRect(rect) {
  if (!Array.isArray(rect) || rect.length < 4) return false
  const [x, y, width, height] = rect
  return x <= -2147483000 || y <= -2147483000 || width <= -2147483000 || height <= -2147483000
}

/** 在 deadline 前反复读取 JSON 文件，文件未写好或未通过 accept 时稍后再读。 */
async function pollJsonFile(file, deadline, accept = () => true, intervalMs = 40) {
  while (Date.now() < deadline) {
    try {
      const value = JSON.parse(await readFile(file, 'utf8'))
      if (accept(value)) return value
    } catch { /* 文件还没写完，下一轮再读 */ }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return undefined
}

/** 补投 helper 的最小间隔：投递成功了但进程没活下来时，别每次都重拉一遍 */
const HELPER_RETRY_GAP_MS = 5000

/** 日志清理的节拍：启动先清一轮，长驻进程再每天清一次 */
const LOG_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 流进程死掉后重新拉起的最小间隔：/watch 每两秒问一次，编码器真的不可用时不能每次都重建 */
const STREAM_HEAL_GAP_MS = 5000

/**
 * 没有观看端多久就收掉编码进程。桌面开着但没有用户在看时它仍在按帧抓屏和编码，
 * 每台机器上白占一个 NVENC 会话和约 100 MB 常驻；收掉后由下一个观看端重新拉起。
 */
const STREAM_IDLE_STOP_MS = 30000

/** 检查观看端数量的节拍 */
const STREAM_IDLE_TICK_MS = 5000

/** Agent 请求用户打开接管窗口的提示保留多久；过期后面板不再标出来 */
const VIEWER_REQUEST_TTL_MS = 10 * 60 * 1000

/** 流进程意外退出后重建的最小间隔：每次重试翻倍，避免反复重建 */
const STREAM_RESTART_RETRY = 5
const STREAM_RESTART_BACKOFF_MS = 500

export class SessionManager {
  #ctx
  #options
  #sidecar
  // 侧车退出通知只对当前这一个客户端生效，closeSession 收尾前先退订
  #sidecarExitUnsubscribe
  #sidecarExitSeen = false
  // 同一时刻只允许一次收尾：退出通知可能与用户关闭同时到达
  #closePending
  #helper
  #helperId
  // 预览流：子会话里的编码进程 + 宿主侧的 WebSocket 桥接
  #stream
  #webRtc
  #streamError
  #streamPending
  // 上一次补流的时刻：断流后由 /watch 补，编码器不可用时靠它限频
  #streamHealAt = 0
  // 没有观看端的起点；0 表示还没开始计时
  #streamIdleAt = 0
  #streamIdleTimer
  // 观看端数量的检查节拍与收流阈值；测试可以缩短
  #streamIdleTickMs
  #streamIdleStopMs
  // 流是按空闲主动收掉的：/watch 轮询不该把它又拉起来
  #streamIdleStopped = false
  // 流进程意外退出后重建的次数：超过上限后停止重试
  #streamRestartCount = 0
  #streamRestartTimer
  #streamRestartBackoffMs
  #createStream
  #launchStream
  #createSidecar
  #run
  #spawnHelper
  // 原生观看端：宿主侧进程、输入回环桥与流的原帧端口
  #viewer
  #viewerBridge
  #viewerSpawnPromise
  #rawPort
  #spawnViewer
  // 窗口模式下 Agent 请求用户打开观看端的时刻；面板据此把入口标出来。
  // 请求走对话卡片时这个时刻不写，面板不再重复提示
  #viewerRequestAt
  // 原生观看端的输入权：用户从窗口操作时 Agent 的非只读动作要让路，交还后恢复
  #windowControl
  #windowControlEpoch = 0
  // 用户最后一次在这块桌面上动键鼠的本机时间：静默期用它判断人是不是刚动过
  #userInputAt = 0
  // 测试换掉真实进程探活；生产走 tasklist
  #isViewerAlive
  // 面板可改的出流参数：改完重启流进程，用新编码器/帧率/分辨率出流
  #streamSettings
  #ctl
  #helperError
  #desktop
  // 配置里要的桌面尺寸（0×0 = 跟随控制台）；#desktop 是侧车回报的实际尺寸，两者不能互相顶替
  #desktopRequest
  #browser
  // 无头浏览器的画中画帧流：每个桌面最多一条，没有用户观看时由 close 收掉
  #browserWatch = new Map()

  #browsers
  #probePage
  #mediumHelper
  #helperIdMedium
  #helperMediumError
  #preferMediumUi = false
  #launcherOk
  #launcherError
  #launcherCheckedAt = 0
  // 宿主会话：启动器按管道对端 pid 反查的用户桌面会话，投递动作不许落在它上面
  #hostSession
  // 安装前置的合成结论：面板与 pcwork_session status 每 2 秒问一次，60 秒内复用；
  // 安装 / 收凭据后主动清掉，下一次一定重新探。
  #readiness
  #readinessAt = 0
  #logonTask
  #idleTimer
  // 独立桌面里的状态牌：每 3 秒把归谁、开了多久、什么时候自动关闭推过去；
  // 用户在牌子上「确认关闭」也走这里，收尾仍交给 closeSession
  #hud
  #hudClosePending = false
  // 这次投递失败是不是因为子会话还没登录完：流侧据此避免依次尝试后续编码器
  #spawnBlocked = false
  // helper 有没有投进过子会话：没投进去时每次接取都再试一次，登录完就能补上
  #helperSpawned = false
  // 补投的节流：管道一时连不上时，别每次工具调用都拉一个 helper 进程出来
  #helperRetryAt = 0
  // 名额预检发现「注销调用成功了、登记表里却还留着会话」时记下它，失败信息里就能说出
  // 「要重启机器」而不是让调用方对着 60 秒超时猜
  #slotStale
  // 跨宿主的桌面租约：名额是全局唯一的，谁拿着租约谁才能去动它
  #lease
  // 本进程持有的那一份：token 是凭据，sessionId 是建出来的会话号（claiming 阶段是 0）
  #slot = { token: undefined, sessionId: 0 }
  #slotTimer
  // 续租被驳回时记下原因：桌面已经不属于我们了，后续动作一律拒绝，免得改到其他 Agent 的画面
  #slotLost
  #owner = HOST_OWNER
  // 拥有者的可读名字（如 lead、reviewer/checker）与主/子代理类别：只用于画中画标注
  #ownerName
  #ownerKind = 'root'
  // 开启这块桌面的那个宿主会话：心跳、闲置计时只认它自己的动静。
  // 缺省 undefined 表示调用方没说清身份，退化成「谁的动静都算」。
  #ownerSession
  // 正在关停：这时候 helper 端点已断、流已停，status 看上去像崩溃残留，
  // 得有个字段说明「这是收尾，不是死了」
  #closing = false
  // 正在给排队的用户让位：让位走的也是 closeSession，避免它再次触发一轮
  #yielding = false
  // 上一次会话是怎么收的。用户从牌子上关掉的那次会留下来，后续工具调用据此报原因，
  // 而不是把「桌面已经没了」说成 helper 掉线
  #closedBy
  // 这一次收尾是谁要的（user / idle / Agent）：写进租约，门外的用户才知道该不该等
  #closingBy
  // 同一进程里正在等这块桌面的 Agent：租约文件里的队列只有别的进程会写，
  // 同宿主的等待者不落盘，靠这份名单让持有者与面板知道背后有用户
  #waiters = []
  // 会话建成的时刻：别的 Agent 问「这桌面被谁占着、占了多久」时用它算年龄
  #openedAt = 0
  #lastActivity = 0
  // 自动注销的绝对截止时刻。存绝对时刻而不是「再等多少毫秒」，续期与普通活动才能只向后延长、互不覆盖
  #idleDueAt
  #lastArmAt = 0
  #inflight = new Map()
  // 后台命令：run.id 到记录的映射（pid、目录、status 轮询、结算句柄）
  #execJobs = new Map()
  #execSeq = 0
  // 并发安全声明（probe/tree 可并行）之后，两条并发的 #ensureHelper 会各开一条管道、
  // 各拉一次 Medium helper，其中一个必然泄漏，所以连接过程要按「进行中」去重
  #helperPending
  #uiHelperPending
  #probeCache
  // 观测：窗口表每次作废就加一版，观测号带上会话号与这一版，动作前用它判「画面还新不新」
  #observationVersion = 0
  #observationAt = 0
  // 最近一次截取画面与它覆盖的区域：相对坐标以它作为参照系
  #shot
  // Agent 还按着的键与鼠标键，按按下的先后排序；松开用 keyup/mouseup，收尾时按相反顺序释放
  #held = []
  #bus

  #mainBackend
  // 最后在主桌面上派发过动作的 Agent：用户活动提醒只发给它，其他 Agent 收到后会询问与本任务无关的问题
  #mainActor
  #logTimer

  // 待处理的请求协助：id → 请求。请求阻塞工具调用，直到用户点操作完成或跳过
  #assists = new Map()
  // (desktop, target) 准备中的占位：从查 busy 到 #createAssist 之间隔着 await，先占位再准备
  #assistPreparing = new Map()
  // 订阅请求协助事件的同源客户端（对话卡片与右侧标签页）
  #assistClients = new Set()
  #assistSeq = 0
  // 浏览器扩展管理器：由入口在构造后挂上，扩展模式的请求协助借它聚焦标签页
  browserExt
  // 安全桌面桥：UAC 同意窗口出现时由启动器起 helper，帧与输入都从那里转
  #secure
  // 高权限输入中继：High helper 常驻子会话，输入文件落盘、结果回读
  #inputRelay
  #inputSeq = 0
  // 安全桌面输入页的本地凭据：预览路由是可猜的，没有它任何本机网页都能点 UAC
  #previewKey = randomBytes(16).toString('hex')
  // ticket → 观看会话：handoff 建票时登记，会话收尾时摘掉
  #viewers = new Map()
  // token → 窗口：token 形如 s3:12，前半是取树时的快照号；埋点要按窗口归因
  #tokenApps = new Map()
  // hwnd → 最近几棵完整树，供 since 做增量 diff；只存节点摘要，不存 AutomationElement
  #treeSnapshots = new Map()

  /**
   * @param {{sidecar?: object, createStream?: (params: object) => object, launchStream?: (sessionId: number, argv: string[], opts: object) => Promise<object|undefined>, streamRestartBackoffMs?: number}} [deps] 构造时接管一个已存在的侧车客户端
   */
  constructor(ctx, options, deps = {}) {
    // 0 表示跟随控制台主显示器，侧车的 status 会回报实际尺寸
    this.#desktop = { width: options.desktopWidth || 1280, height: options.desktopHeight || 800 }
    this.#desktopRequest = { width: options.desktopWidth ?? 0, height: options.desktopHeight ?? 0 }
    this.#ctx = ctx
    // 先把原生程序搬到工作区之外：沙箱给工作区打的 Low 标签会让进程无法获取子会话传输
    this.#options = stageNative(options, (message) => ctx.logger?.info?.(`[pcwork] ${message}`))
    this.#streamSettings = {
      codec: this.#options.streamCodec,
      fps: this.#options.streamFps,
      width: this.#options.streamWidth,
      height: this.#options.streamHeight,
      bitrate: this.#options.streamBitrate,
    }
    this.#ctl = new ChildSessionCtl(this.#options)
    this.#lease = new DesktopLease({
      dir: this.#options.leaseDir,
      staleMs: this.#options.slotLeaseStaleMs,
      queueMax: this.#options.slotQueueMax,
    })
    this.#probeCache = new ProbeCache(options.probeCacheTtlMs)
    this.#observationAt = Date.now()
    // 动作总线：工具层只认信封，不关心动作落到哪个桌面、走哪条通道
    this.#mainBackend = mainDesktopBackend(this.#options, ctx.logger)
    this.#bus = createActionBus({
      backends: { virtual: this.#virtualBackend(), main: this.#mainBackend },
      logger: ctx.logger,
    })
    this.#browsers = deps.browserRegistry
    this.#createStream = deps.createStream ?? ((params) => new PreviewStream(params))
    this.#launchStream = deps.launchStream ?? ((sessionId, argv, opts) => this.#launchInSession(sessionId, argv, opts))
    this.#createSidecar = deps.createSidecar ?? ((ctx, options) => new SidecarClient(ctx, options))
    this.#probePage = deps.probePage ?? probePage
    this.#run = deps.run ?? run
    this.#spawnHelper = deps.spawnHelper ?? ((sessionId, id, readyWaitMs) => this.#spawnHelperInSession(sessionId, id, readyWaitMs))
    this.#spawnViewer = deps.spawnViewer ?? spawnDetached
    this.#isViewerAlive = deps.isViewerAlive ?? ((pid) => this.#pidAlive(pid))
    this.#streamIdleStopMs = deps.streamIdleStopMs ?? STREAM_IDLE_STOP_MS
    this.#streamIdleTickMs = deps.streamIdleTickMs ?? STREAM_IDLE_TICK_MS
    this.#streamRestartBackoffMs = deps.streamRestartBackoffMs ?? STREAM_RESTART_BACKOFF_MS
    if (deps.stream !== undefined) this.#stream = deps.stream
    if (deps.remoteSessionFactory !== undefined) this.#options = { ...this.#options, remoteSessionFactory: deps.remoteSessionFactory }
    if (deps.helper !== undefined) this.#helper = deps.helper
    if (deps.sidecar !== undefined) this.#adoptSidecar(deps.sidecar)
  }

  /**
   * 跑一次动作：校验、观测失效判定、高危闸门都在总线里，这里只负责转发。
   * @param {object} request 动作信封
   * @param {string} [actor] 发起方（Agent id）：桌面是任务级独占的，其他 Agent 的桌面不给动
   */
  async act(request, actor, identity = {}) {
    // 归属先于别的检查：桌面开着、但开它的不是这个调用方，后面做什么都是串台
    this.#assertOwner(actor, '动作', identity)
    if (request?.desktop === 'main') this.#mainActor = actor
    // 这块桌面正被用户在接管页、面板预览或原生观看窗口里操作：Agent 再操作会与用户竞争同一光标。
    // 控制权按 holder 判定，用户脱离后控制权会交还 Agent，不必先关掉票据。
    const control = request?.desktop === 'main' ? undefined : this.#desktopControl()
    const controlEpoch = control?.epoch
    const readOnly = ['snapshot', 'waitUser', 'uiProbe', 'uiTree', 'uiGet', 'uiWait'].includes(request?.command)
    if (!readOnly && control?.holder === 'user') {
      await this.#releaseHeld('user')
      return this.#awaitingUser(control)
    }
    // 租约丢了说明桌面上现在是其他 Agent 的东西：宁可让调用方看到明确的错，也不要动其他 Agent 的画面
    if (request?.desktop !== 'main' && this.#slotLost !== undefined) {
      const error = new Error(`桌面租约已经不在本进程手上（${this.#slotLost.code}）：${this.#slotLost.message}`)
      error.code = this.#slotLost.code
      error.details = this.#slotLost.details
      throw error
    }
    this.#touch()
    const quiet = await this.#awaitQuiet(request)
    if (quiet !== undefined) return quiet
    // 等静默期或等用户让出桌面的这段时间里，主 Agent 可能已经把令牌撤了：派发前再核一次
    if (typeof request?.permit === 'function') {
      const refused = request.permit()
      if (refused !== undefined) return refused
    }
    const result = await this.#bus.dispatch(request)
    // 按下与抬起成功了才改按住表：没送出去的键不该留在表里等释放
    if (request?.desktop !== 'main' && result?.ok === true) {
      this.#held = noteHeld(this.#held, request?.command, request?.params ?? {})
    }
    // 动作跑着的时候用户点了画面：结果可能已经落到桌面上，但不能让 Agent 当作还能继续操作
    const after = request?.desktop === 'main' ? undefined : this.#desktopControl()
    if (!readOnly && after?.holder === 'user' && after.epoch !== controlEpoch) {
      await this.#releaseHeld('preempted')
      return {
        ...result,
        ok: false,
        replaySafe: false,
        reason: 'preempted',
        detail: '用户刚刚接管了这块桌面，这次动作已经被打断；等用户脱离后再重新观测',
      }
    }
    return this.#withHeld(result)
  }

  /**
   * 用户在主桌面上动过键鼠的记录，只交给刚在这块桌面上工作的那个 Agent。
   * 记录取一次就清空：同一次提醒不进两轮输入。
   */
  async mainActivityNotice(actor) {
    if (typeof actor !== 'string' || actor.length === 0) return []
    if (actor !== this.#mainActor) return []
    return this.#mainBackend.activity()
  }

  /** 用户正占着这块桌面时的回执：Agent 再操作会与用户竞争同一光标。 */
  #awaitingUser(control) {
    return {
      ok: false,
      lane: 'virtual',
      replaySafe: false,
      degraded: false,
      observation: this.#observe(),
      reason: 'awaiting_user',
      detail: control.window === true
        ? '用户正在原生观看窗口里操作这块桌面：等用户点「交还桌面」后再操作'
        : '这块桌面正由用户操作：用户正在画面里接管鼠标键盘，Agent 的动作会与用户抢同一个光标。等用户脱离或交还后再操作',
    }
  }

  /** 回包带上还按着的键与鼠标键：有才带，没有这个字段就是没按着。 */
  #withHeld(result) {
    if (this.#held.length === 0) return result
    return { ...result, held: this.#held.map((item) => ({ ...item })) }
  }

  /**
   * 松开 Agent 还按着的键与鼠标键：后按下的先松开。
   * 送不出去只记日志，桌面关闭或 helper 掉线时松开本来也到不了。
   */
  async #releaseHeld(reason) {
    if (this.#held.length === 0) return
    const steps = releaseSteps(this.#held)
    this.#held = []
    for (const step of steps) {
      try {
        await this.input(step.command, step.params)
      } catch (error) {
        this.#ctx.logger?.warn?.(`[pcwork] 松开按住的输入失败（${reason}）：${error.message}`)
      }
    }
  }

  /**
   * 输入静默期：用户刚在这块桌面上动过键鼠时，等桌面安静下来再派发，免得注入插进用户的输入里。
   * 独立桌面看 viewer 记下的最后输入时间，主桌面问 broker 钩子记下的最后真实输入；
   * 主桌面 launch 只等键盘间隙，用户只动鼠标不挡启动窗口。
   * 等的过程里用户接管了就回 awaiting_user；等满上限仍没安静回 user_active（未派发），不硬插进用户输入里。
   */
  async #awaitQuiet(request) {
    const quietMs = Number(this.#options.inputQuietMs) || 0
    if (quietMs <= 0 || !INPUT_ACTIONS.includes(request?.command)) return undefined
    const maxWaitMs = Math.max(0, Number(this.#options.inputQuietMaxWaitMs) || 0)
    const deadline = Date.now() + maxWaitMs
    const keyboardOnly = request?.desktop === 'main' && request?.command === 'launch'
      && typeof this.#mainBackend?.keyIdleMs === 'function'
    for (;;) {
      const idle = keyboardOnly ? await this.#mainBackend.keyIdleMs() : await this.#userIdleMs(request?.desktop)
      if (idle === undefined || idle >= quietMs) return undefined
      const left = deadline - Date.now()
      if (left <= 0) {
        return {
          ok: false,
          lane: request?.desktop === 'main' ? 'main' : 'virtual',
          replaySafe: false,
          degraded: false,
          observation: null,
          delivery: 'not_delivered',
          retry: 'safe',
          reason: 'user_active',
          detail: `用户在这块桌面上的输入一直很密集，等了 ${maxWaitMs}ms 仍未安静满 ${quietMs}ms，本次动作未派发；请稍候或先征得用户同意再试`,
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, quietMs - idle, left)))
      if (request?.desktop !== 'main') {
        const control = this.#desktopControl()
        if (control.holder === 'user') {
          await this.#releaseHeld('user')
          return this.#awaitingUser(control)
        }
      }
    }
  }

  /** 这块桌面上距用户最后一次动键鼠过了多久；没人动过或无法获取时 undefined。 */
  async #userIdleMs(desktop) {
    if (desktop === 'main') {
      const idle = await this.#mainBackend?.idleMs?.()
      return typeof idle === 'number' ? idle : undefined
    }
    let last = this.#userInputAt
    for (const viewer of this.#viewers.values()) {
      if (viewer.desktop !== 'virtual') continue
      if ((viewer.target?.kind ?? 'browser') !== 'desktop') continue
      const at = Number(viewer.control?.lastInputAt) || 0
      if (at > last) last = at
    }
    if (!(last > 0)) return undefined
    return Math.max(0, Date.now() - last)
  }

  /**
   * 当前桌面的控制权。原生窗口里的用户操作优先于票据上的 holder：
   * 用户在窗口里点过「继续操作」后，Agent 的动作要让路，直到窗口点「交还桌面」。
   */
  #desktopControl() {
    const viewer = this.#viewerFor('virtual', 'desktop')
    const window = this.#windowControl
    const windowHeld = window?.holder === 'user'
    return {
      viewer,
      window: windowHeld,
      holder: windowHeld ? 'user' : viewer?.control?.holder,
      epoch: windowHeld ? window.epoch : viewer?.control?.epoch,
    }
  }

  /**
   * 主桌面上的牌子是不是正等着用户点「继续」。pcwork_wait 用它区分真实交接与将工具用于等待。
   */
  async waitingForUser() {
    return this.#mainBackend.waitingForUser()
  }

  /**
   * 等当前持有者 close。等的是进程内状态，不用轮询租约文件。
   * waitMs=0 立刻报 desktop_busy；等到会话关掉就静默返回，让 open 继续往下走。
   */
  async #awaitOwnerClose(requester, waitMs) {
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0)
    while (this.open && this.#owner !== requester) {
      if (Date.now() >= deadline) {
        const yieldMs = this.#options.slotYieldIdleSeconds * 1000
        const parts = [
          `桌面已被 Agent ${this.#owner} 占着`,
          `它已占用 ${Math.round((this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt) / 1000)} 秒`,
        ]
        if (this.#closing) parts.push('它正在关闭，等它收完就能进')
        else if (yieldMs > 0) parts.push(`它闲置超过 ${Math.round(yieldMs / 1000)} 秒会主动让位`)
        const error = new Error(`${parts.join('；')}。同一个子会话不能两边共用，同时用会互相作废对方的观测与输入。别在原地反复重试：先去做不需要桌面的部分，回头再 open；确实要等就带 waitMs 排队`)
        error.code = 'desktop_busy'
        error.details = {
          holder: {
            owner: this.#owner,
            hostId: this.#lease.hostId,
            state: this.#closing ? 'closing' : 'open',
            sessionId: this.#sidecar?.sessionId ?? 0,
            ageMs: this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt,
          },
          position: 0,
          retryAfterMs: 1000,
          etaMs: this.#options.idleCloseSeconds > 0
            ? this.#autoCloseInMs()
            : undefined,
          yieldMs: yieldMs > 0 ? yieldMs : undefined,
        }
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }

  /**
   * 归属校验。桌面从 open 到 close 归一个 owner：同宿主里的另一个 Agent 用它做事，
   * 两边的观测号与输入会互相作废（lib/desktop.js 的 observationId 绑实例状态）。
   * actor 缺省表示宿主内部路径（空闲回收、初始化清理），不算越界。
   * 面板开的桌面没有 Agent 身份，第一个执行操作的 Agent 直接认领，无需排队等待自身。
   */
  #assertOwner(actor, what, identity = {}) {
    if (!this.open) return
    const verdict = judgeDesktopOwner({ owner: this.#owner, actor })
    if (verdict === 'allow') return
    if (verdict === 'adopt') {
      this.#adoptOwner(actor, identity)
      return
    }
    const error = new Error(`这块桌面归 Agent ${this.#owner}，不是你的：${what}会落到其他会话的桌面上，两边的观测与输入互相作废。等它 close 后再来`)
    error.code = 'desktop_not_owner'
    error.details = {
      holder: {
        owner: this.#owner,
        hostId: this.#lease.hostId,
        state: 'open',
        sessionId: this.#sidecar?.sessionId ?? 0,
        ageMs: this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt,
      },
      requester: actor,
      action: what,
    }
    throw error
  }

  /**
   * 把没有 Agent 身份的桌面交给第一个执行操作的 Agent。租约里的 owner 一并改掉，
   * 别处宿主报 busy、上一块桌面的生卒记录才说得对是谁。
   */
  #adoptOwner(actor, identity = {}) {
    const previous = this.#owner
    this.#owner = actor
    this.#ownerName = typeof identity.ownerName === 'string' && identity.ownerName.length > 0 ? identity.ownerName : actor
    this.#ownerKind = identity.agentKind === 'subagent' ? 'subagent' : 'root'
    // 认领之后驱动桌面的是认领方的对话：面板按这个号判断「归不归本对话」，
    // 闲置计时也要跟着认领方的事件走
    if (typeof identity.sessionId === 'string' && identity.sessionId.length > 0) this.#ownerSession = identity.sessionId
    const token = this.#slot.token
    if (token !== undefined) {
      void this.#lease
        .touch({ token, owner: actor, ownerName: this.#ownerName, hostSessionId: this.#ownerSession })
        .catch(() => {})
    }
    this.#ctx.logger?.info?.(`[pcwork] 桌面从 ${previous} 转给 Agent ${actor}`)
  }

  #virtualBackend() {
    return {
      label: 'virtual',
      supports: (command) => INPUT_ACTIONS.includes(command) || UI_COMMANDS.has(command) || command === 'snapshot',
      isStale: (id) => this.#isStaleObservation(id),
      observe: () => this.#observe(),
      shot: () => this.#shot,
      run: (command, params) => this.#runVirtual(command, params),
    }
  }

  #runVirtual(command, params) {
    if (command === 'snapshot') return this.snapshot(params)
    if (command === 'uiProbe') return this.uiProbe(params)
    if (command === 'uiTree') return this.uiTree(params)
    if (command === 'uiClick') return this.uiClick(params)
    if (command === 'uiSetValue') return this.uiSetValue(params)
    if (command === 'uiGet') return this.uiGet(params)
    if (command === 'uiWait') return this.uiWait(params)
    return this.input(command, params)
  }

  /** 观测号：会话号 + 观测纪元版本 + 版本时间。相等就算同一份观测。 */
  #observe() {
    return `${this.#sidecar?.sessionId ?? 0}-${this.#observationVersion}-${this.#observationAt}`
  }

  #isStaleObservation(id) {
    if (typeof id !== 'string' || id.length === 0) return false
    return id !== this.#observe()
  }

  /** 只作废窗口枚举缓存：普通输入会开关窗口，但上一次截图覆盖的区域与坐标映射并未失效 */
  #invalidateWindows() {
    this.#probeCache.clear()
  }

  /** 推进观测纪元：桌面尺寸/生命周期变化、用户接管、换新截图时，旧观测号才算过期 */
  #bumpObservation() {
    this.#observationVersion += 1
    this.#observationAt = Date.now()
  }

  /** 侧车进程退出后就不算开着：面板不能对着一个已经不存在的子会话显示「已打开」 */
  get open() { return this.#sidecar !== undefined && this.#sidecar.closed !== true }

  #adoptSidecar(client) {
    this.#sidecarExitUnsubscribe?.()
    this.#sidecar = client
    this.#sidecarExitSeen = false
    this.#sidecarExitUnsubscribe = client.onExit((info) => { void this.#onSidecarExit(client, info) })
  }

  #dropSidecar() {
    this.#sidecarExitUnsubscribe?.()
    this.#sidecarExitUnsubscribe = undefined
    this.#sidecar = undefined
    // 桌面的会话换了，上一份画面的区域不再属于任何东西
    this.#shot = undefined
    this.#held = []
  }

  /** 意外退出复用 closeSession 的清理：主动 close 由 expected 标记挡住，并发收尾由 #closePending 挡住。 */
  async #onSidecarExit(client, info) {
    if (this.#sidecar !== client || this.#sidecarExitSeen || info?.expected === true) return
    this.#sidecarExitSeen = true
    if (this.#closePending !== undefined) return
    this.#closedBy = 'sidecar'
    this.#ctx.logger?.warn?.(`[pcwork] 侧车意外退出：${info?.error?.message ?? '未知原因'}`)
    try {
      await this.closeSession()
    } catch (error) {
      this.#ctx.logger?.warn?.(`[pcwork] 侧车退出后的清理失败：${error.message}`)
    }
  }

  /**
   * 插件加载时的一次性清场：上次进程被杀/宿主崩溃留下的登录项必须删掉，
   * 否则它会在下一次子会话登录时拉起一个没有用户管的 helper（实测会在 console 会话里被守卫踢出）。
   * 这里不动子会话：重载后可能正好要复用它里面的 helper（见 #adoptLiveHelper）。
   */
  async init() {
    await this.#ensureDirs()
    await this.#pruneLogs()
    if (this.#logTimer === undefined) {
      this.#logTimer = setInterval(() => { void this.#pruneLogs() }, LOG_RETENTION_INTERVAL_MS)
      this.#logTimer.unref?.()
    }
    await this.#removeRunValue()
    // 登录任务的名字带 helper 短号，只有登记文件知道上次用的是哪个
    const saved = await this.#readHelperEndpoint()
    if (saved?.id !== undefined) await this.#removeLogonTask(this.#logonTaskArtifacts(saved.id))
  }

  async #ensureDirs() {
    for (const dir of [this.#options.stateDir, this.#options.logDir, this.#options.snapshotDir]) {
      await mkdir(dir, { recursive: true })
    }
    // helper 在子会话里以 Low 完整性跑，日志与信标目录得先对它开放写权限，否则静默写不进
    const warn = (message) => this.#ctx.logger?.warn?.(`[pcwork] ${message}`)
    await writableForLowIntegrity(this.#options.logDir, warn)
  }

  async #pruneLogs() {
    try {
      const result = await pruneLogs(this.#options.logDir)
      if (result.removed > 0 || result.rotated > 0) {
        this.#ctx.logger?.info?.(`[pcwork] 日志清理：删除 ${result.removed} 个，轮转 ${result.rotated} 个`)
      }
      if (result.failed > 0) this.#ctx.logger?.warn?.(`[pcwork] 有 ${result.failed} 个日志文件清理失败，下次再试`)
    } catch (error) {
      this.#ctx.logger?.warn?.(`[pcwork] 日志清理失败：${error.message}`)
    }
  }

  /** 解析凭据通道：三种模式都保证明文不落命令行 */
  async #credential() {
    const mode = this.#options.passwordMode
    if (mode === 'none') return { passwordMode: 'none', passwordArg: undefined }
    if (mode === 'dpapi') {
      try {
        await stat(this.#options.passwordBlobPath)
      } catch {
        const error = new Error(
          `找不到凭据文件 ${this.#options.passwordBlobPath}：在 PCWork 面板点「设置登录密码」生成，`
          + '或在设置页把 passwordMode 改成 env 并给出 passwordEnvVar',
        )
        error.code = 'credential_unavailable'
        throw error
      }
      return { passwordMode: 'dpapi', passwordArg: this.#options.passwordBlobPath }
    }
    if (mode === 'env') {
      const secret = process.env[this.#options.passwordEnvVar]
      if (secret === undefined || secret.length === 0) {
        const error = new Error(`环境变量 ${this.#options.passwordEnvVar} 为空`)
        error.code = 'credential_unavailable'
        throw error
      }
      // 以 stdin 首行传给侧车：进程参数表里看不到明文
      return { passwordMode: 'stdin', passwordArg: secret }
    }
    const error = new Error(`未知的 passwordMode: ${mode}`)
    error.code = 'invalid_config'
    throw error
  }

  /**
   * 服务投递的候选通道（服务端实现见 native/launch/Launch.cs）。
   *
   * 插件进程是 UAC 过滤后的令牌，自己起不出别的会话里的进程：
   *   launch 借调用方自己的登录会话令牌把侧车拉进当前会话（il=medium），运行期没有提权组件参与。
   *   spawn-token 拿不出子会话传输，已从配置层移除，只在 pcwork-launch.exe 的 CLI 里保留诊断。
   * 密码模式 none 时没有可投递的东西，只能退回本地 spawn。推导见 `.trellis/spec/child-session.md`。
   *
   * 返回空 `routes` 时 `error` 带上探测失败的原因（服务答话但缺 spawn 则为 undefined），
   * 由 open 拼成「发生了什么 + 下一步」。
   */
  async #serviceRoutes(credential) {
    if (credential.passwordMode === 'none') return { routes: [], error: undefined }
    const { caps, error } = await launcherCaps()
    if (caps === undefined) return { routes: [], error }
    if (!caps.includes('spawn')) return { routes: [], error: undefined }
    return {
      routes: [{
        delivery: 'launch',
        pid: process.pid,
        ...(credential.passwordMode === 'dpapi'
          ? { dpapiPath: credential.passwordArg, dpapiEntropy: this.#options.dpapiEntropy }
          : { password: credential.passwordArg }),
      }],
      error: undefined,
    }
  }

  /**
   * 非提权下的 helper 投递：ONLOGON 任务要管理员，Run 项在子会话里又不可靠。服务端本来就能在
   * 任意会话里造进程，所以子会话一出来就让服务把 helper 送进去，跑在该会话的默认桌面上。
   * 服务不在或投递失败都不是致命错误：画面仍走侧车抓帧，只是没有输入通道。
   */
  async #spawnHelperInSession(sessionId, id, readyWaitMs = HELPER_READY_WAIT_MS) {
    if (!(sessionId > 0)) return undefined
    // 子会话可能刚连上、登录还没完：helper 值得等，它有牌子和输入通道两条命
    const reply = await this.#launchInSession(sessionId, helperArgv(this.#options, id), { readyWaitMs })
    if (reply !== undefined) this.#helperSpawned = true
    if (reply === undefined) this.#ctx.logger?.warn?.('[pcwork] helper 投递失败：目标会话里没有可借令牌的进程')
    return reply
  }

  /**
   * 借目标会话里某个用户进程的令牌，让服务在子会话里造一个 Medium 进程。只传 pid，不传 session。
   * 服务不在或没有可借的进程时返回 undefined，由调用方决定是否致命。
   *
   * `readyWaitMs` 是等子会话登录完成的预算：winlogon 还在登录时 CreateProcessAsUser 回
   * ERROR_CHILD_PROCESS_BLOCKED(367)，等一会儿就能投进去，不必当成故障。
   * pid 与 session 的差别见 `.trellis/spec/child-session.md`。
   */
  async #launchInSession(sessionId, argv, { readyWaitMs = 0 } = {}) {
    const { caps, clientSession } = await launcherCaps()
    if (caps === undefined || !caps.includes('spawn')) return undefined
    if (clientSession !== undefined) this.#hostSession = clientSession
    await this.#assertChildSession(sessionId, '启动 helper')
    const args = argv.slice(1).map(quoteArg).join(' ')
    const deadline = Date.now() + readyWaitMs
    let lastError
    for (;;) {
      const candidates = (await this.#sessionProcesses(sessionId)).slice(0, 3)
      for (const candidate of candidates) {
        try {
          const reply = await launchViaLauncher({ pid: candidate.pid, exe: argv[0], args, il: 'medium' })
          assertSpawnedSession({ requested: sessionId, actual: Number(reply?.session), action: '启动 helper' })
          this.#spawnBlocked = false
          this.#ctx.logger?.debug?.(`[pcwork] ${argv[0]} 已投进会话 ${sessionId}（借 ${candidate.name}#${candidate.pid}，pid ${reply?.pid ?? '?'}）`)
          return reply
        } catch (error) {
          lastError = error
        }
      }
      // 登录没完时 tasklist 还是空的，和 367 一样是暂时的；别的失败立刻报，重试解决不了
      const transient = spawnTransient(candidates.length, lastError)
      if (!transient || Date.now() + SPAWN_BLOCKED_RETRY_MS > deadline) {
        this.#spawnBlocked = transient
        break
      }
      await new Promise((resolve) => setTimeout(resolve, SPAWN_BLOCKED_RETRY_MS))
    }
    this.#ctx.logger?.warn?.(`[pcwork] 投递失败：${lastError?.message ?? '目标会话里没有可借令牌的进程'}`)
    return undefined
  }

  /** 目标会话里的候选进程：explorer 优先，其余按 tasklist 的顺序作为后备 */
  async #sessionProcesses(sessionId) {
    let stdout
    try {
      ({ stdout } = await this.#run('tasklist', ['/fi', `SESSION eq ${sessionId}`, '/fo', 'csv', '/nh']))
    } catch {
      return []
    }
    const rows = []
    for (const line of stdout.split(/\r?\n/)) {
      const cells = line.split('","').map((cell) => cell.replace(/^"|"$/g, ''))
      if (cells.length < 2) continue
      const pid = Number(cells[1])
      if (!Number.isInteger(pid) || pid <= 0) continue
      rows.push({ name: cells[0].toLowerCase(), pid })
    }
    const explorer = rows.filter((row) => row.name === 'explorer.exe')
    return [...explorer, ...rows.filter((row) => row.name !== 'explorer.exe')]
  }

  /** 编码器可执行文件：插件配置优先，否则从 PATH 里找；找不到就明确报错，不做静默降级 */
  async #resolveFfmpeg() {
    if (this.#options.ffmpegPath.length > 0) return this.#options.ffmpegPath
    try {
      const { stdout } = await this.#run('where', ['ffmpeg'])
      const first = stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
      if (first !== undefined) return first
    } catch { /* 下面统一报错 */ }
    const error = new Error('找不到 ffmpeg：在插件配置里给出 ffmpegPath，或把 ffmpeg 放进 PATH')
    error.code = 'ffmpeg_missing'
    throw error
  }

  /** 让内核挑一个空闲端口，流进程在子会话里绑它；子会话与宿主共享回环地址 */
  async #freePort() {
    return await new Promise((resolve, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        server.close(() => resolve(address.port))
      })
    })
  }

  /**
   * 出流设置的生效值：码率填 0 时按出流尺寸与帧率推算，没指定宽高就按当前桌面。
   * `#streamSettings` 存的是用户意图，这里是喂给流进程与 status 回包的实际值。
   */
  #effectiveStreamSettings() {
    const settings = this.#streamSettings
    const width = settings.width > 0 ? settings.width : this.#desktop.width
    const height = settings.height > 0 ? settings.height : this.#desktop.height
    return {
      ...settings,
      bitrate: streamBitrateFor({ width, height, fps: settings.fps, bitrate: settings.bitrate }),
    }
  }

  /**
   * 起预览流：在子会话里投一个 pcwork-stream 进程，宿主连它的 TCP 端口做 WebSocket 桥接。
   * 编码器按当前设置的编码族逐个试（`auto` 为 AV1 → HEVC → H.264，各档先硬件后软编）；硬件
   * 不支持时进程会自己退出，首帧等不到就换下一个。全失败只记 #streamError，不连累会话本身。
   */
  async #startStream(sessionId) {
    if (this.#stream !== undefined || this.#streamPending !== undefined) return
    this.#streamPending = this.#openStream(sessionId).finally(() => { this.#streamPending = undefined })
    await this.#streamPending
  }

  async #openStream(sessionId) {
    this.#streamError = undefined
    if (!(sessionId > 0)) {
      this.#streamError = '会话号无效，无法起预览流'
      return
    }
    // 硬件直连不依赖 ffmpeg：先让硬件编码器自己起，只有轮到软件编码时才解析 ffmpeg。
    let ffmpeg = this.#options.ffmpegPath.length > 0 ? this.#options.ffmpegPath : undefined
    let ffmpegError
    const settings = this.#effectiveStreamSettings()
    const options = {
      ...this.#options,
      streamFps: settings.fps,
      streamBitrate: settings.bitrate,
      streamWidth: settings.width,
      streamHeight: settings.height,
    }
    // 探测只用来少起几个注定失败的编码器进程；失败时保持原来的逐个尝试顺序。
    const probe = await probeStream(options.streamPath, options.streamProbeMs)
    if (probe === undefined) this.#ctx.logger?.debug?.('[pcwork] 编码探测失败，按原顺序逐个尝试')
    const candidates = filterEncodersByProbe(encodersForCodec(settings.codec), probe, {
      width: settings.width,
      height: settings.height,
    })
    if (candidates.length === 0) {
      this.#streamError = '没有可用的编码器：探测结果里没有可用的硬件编码器'
      return
    }
    this.#ctx.logger?.debug?.(`[pcwork] 编码候选：${candidates.join(' → ')}`)
    let lastError
    let firstEncoder = true
    for (const encoder of candidates) {
      // 三家硬件后端都由 pcwork-stream 直接吃 D3D11 纹理，不需要知道 ffmpeg 在哪。
      const gpuDirect = backendOfEncoder(encoder) !== 'ffmpeg'
      if (!gpuDirect && ffmpeg === undefined) {
        try {
          ffmpeg = await this.#resolveFfmpeg()
        } catch (error) {
          ffmpegError = error
          break
        }
      }
      const port = await this.#freePort()
      // 原帧端口给原生观看端用：与主端口同一份编码结果，只发访问单元
      const rawPort = await this.#freePort()
      // 硬件路径起不来时 native 用这个路径回退；没配就走 PATH 里的 ffmpeg.exe
      const argv = streamArgv(options, { port, rawPort, ffmpeg: gpuDirect ? (ffmpeg ?? 'ffmpeg.exe') : ffmpeg, encoder })
      // 只有第一个编码器需要等登录：会话没起来的话，后面几个会撞同一堵墙
      const readyWaitMs = firstEncoder ? SPAWN_READY_WAIT_MS : 0
      firstEncoder = false
      let pid
      let stream
      try {
        const reply = await this.#launchStream(sessionId, argv, { readyWaitMs })
        pid = Number(reply?.pid)
        if (!Number.isInteger(pid) || pid <= 0) throw new Error('流进程没有回 pid')
        const codec = codecOfEncoder(encoder)
        this.#webRtc?.close()
        this.#webRtc = new WebRtcHub({
          codec,
          logger: this.#ctx.logger,
          onKeyframeRequest: () => this.#stream?.requestKeyframe(),
        })
        stream = this.#createStream({
          port,
          pid,
          codec,
          backend: backendOfEncoder(encoder),
          transport: this.#webRtc.available ? 'webrtc' : 'websocket',
          settings,
          options,
          logger: this.#ctx.logger,
          onAccessUnit: (flags, accessUnit) => this.#webRtc?.push(flags, accessUnit),
          onExit: (error, info) => this.#onStreamExit(stream, error, info),
        })
        // 编码器不支持时 ffmpeg 立刻退出、流进程随之结束，这里据 pid 提前判失败，不必等满超时
        await stream.open(options.streamWaitMs, () => this.#pidAlive(pid))
        this.#stream = stream
        this.#rawPort = rawPort
        this.#syncViewer()
        this.#streamIdleStopped = false
        this.#streamRestartCount = 0
        this.#armStreamIdle()
        this.#ctx.logger?.info?.(`[pcwork] 预览流已就绪：${encoder}，端口 ${port}`)
        return
      } catch (error) {
        lastError = error
        this.#webRtc?.close()
        this.#webRtc = undefined
        if (stream !== undefined) await stream.close().catch(() => {})
        // 失败的那个编码器进程可能还占着管道，先收掉再换下一个
        if (pid !== undefined) await this.#kill(pid)
        this.#ctx.logger?.warn?.(`[pcwork] 编码器 ${encoder} 没起来：${error.message}`)
        // 会话还在登录：换哪个编码器都一样，先放下流，避免日志写满重复的假故障
        if (this.#spawnBlocked) {
          this.#ctx.logger?.warn?.('[pcwork] 子会话还没登录完，编码器先不试：等它登录好再 open 一次')
          break
        }
      }
    }
    this.#streamError = ffmpegError?.message ?? lastError?.message ?? '没有可用的编码器'
  }

  /** 进程还在不在：用来把「编码器不支持」和「编码器慢」区分开，前者没必要等满超时 */
  async #pidAlive(pid) {
    try {
      const { stdout } = await this.#run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'])
      return stdout.includes(`"${pid}"`)
    } catch {
      return false
    }
  }

  async #kill(pid) {
    if (!(pid > 0)) return
    // 带 /T：编码进程自己还会拉子进程（ffmpeg），只杀父进程会留下孤儿
    await this.#run('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {})
  }

  /** 停流：先断桥接（客户端收到 1001），再收进程，避免它继续往没有用户读的管道里写 */
  async #stopStream() {
    this.#cancelStreamRestart()
    this.#disarmStreamIdle()
    // 主动停流（换编码器、关会话）不算空闲收流，补流逻辑照旧可以把它拉起来
    this.#streamIdleStopped = false
    const stream = this.#stream
    // 先摘引用：流关闭时的 onExit 看到 #stream 已经换了，就知道这是主动停止，不再触发重启
    this.#stream = undefined
    this.#webRtc?.close()
    this.#webRtc = undefined
    this.#streamError = undefined
    if (stream === undefined) return
    await stream.close().catch(() => {})
    await this.#kill(stream.pid)
  }

  async #restartStream(sessionId) {
    await this.#stopStream()
    try {
      await this.#startStream(sessionId)
      if (this.#stream?.alive) {
        this.#streamRestartCount = 0
        return
      }
    } catch (error) {
      this.#streamError = error.message
    }
    this.#ctx.logger?.warn?.(`[pcwork] 预览流重启失败：${this.#streamError ?? '没有可用的编码器'}`)
    this.#scheduleStreamRestart(sessionId)
  }

  /** 流进程意外退出：已有观看端失去流，按指数退避重建，超过上限只记错误 */
  #onStreamExit(stream, error, info) {
    if (this.#stream !== stream) return
    this.#stream = undefined
    this.#webRtc?.close()
    this.#webRtc = undefined
    this.#disarmStreamIdle()
    this.#streamError = error.message
    this.#ctx.logger?.warn?.(`[pcwork] 预览流退出（${info.code}）：${error.message}`)
    const sessionId = this.#sidecar?.sessionId
    if (!(sessionId > 0)) return
    this.#scheduleStreamRestart(sessionId)
  }

  #scheduleStreamRestart(sessionId) {
    if (this.#streamRestartTimer !== undefined || this.#closing) return
    if (this.#streamRestartCount >= STREAM_RESTART_RETRY) {
      this.#streamError = `预览流连续 ${STREAM_RESTART_RETRY} 次重启失败，已停止重试`
      this.#ctx.logger?.warn?.(`[pcwork] ${this.#streamError}`)
      return
    }
    this.#streamRestartCount += 1
    // 首次 500ms，之后每次翻倍：尺寸变化引起的连续退出不会把编码进程刷成风暴
    const delay = this.#streamRestartBackoffMs * 2 ** (this.#streamRestartCount - 1)
    const timer = setTimeout(() => {
      this.#streamRestartTimer = undefined
      void this.#restartStream(sessionId)
    }, delay)
    timer.unref?.()
    this.#streamRestartTimer = timer
  }

  #cancelStreamRestart() {
    if (this.#streamRestartTimer === undefined) return
    clearTimeout(this.#streamRestartTimer)
    this.#streamRestartTimer = undefined
  }

  /** 流起来之后开始盯观看端：一直没有用户在看就收掉编码进程，避免在后台持续空编码 */
  #armStreamIdle() {
    this.#disarmStreamIdle()
    this.#streamIdleAt = 0
    const timer = setInterval(() => { void this.#checkStreamIdle() }, this.#streamIdleTickMs)
    timer.unref?.()
    this.#streamIdleTimer = timer
  }

  #disarmStreamIdle() {
    if (this.#streamIdleTimer !== undefined) {
      clearInterval(this.#streamIdleTimer)
      this.#streamIdleTimer = undefined
    }
    this.#streamIdleAt = 0
  }

  async #checkStreamIdle() {
    const stream = this.#stream
    if (stream === undefined || !stream.alive) {
      this.#disarmStreamIdle()
      return
    }
    // WebRTC 的观看端不经过 StreamBridge，两处都要数：只数 WS 会在 WebRTC 播着的时候把流收掉。
    // 原生观看端直连流的原帧端口，也不经过 StreamBridge，必须单独算一路。
    const nativeViewer = this.#viewer !== undefined
      && (this.#viewerBridge?.state().connected === true || await this.#isViewerAlive(this.#viewer.pid))
    const watchers = stream.subscribers + (this.#webRtc?.viewers ?? 0) + (nativeViewer ? 1 : 0)
    if (watchers > 0) {
      this.#streamIdleAt = 0
      return
    }
    if (this.#streamIdleAt === 0) {
      this.#streamIdleAt = Date.now()
      return
    }
    if (Date.now() - this.#streamIdleAt < this.#streamIdleStopMs) return
    this.#ctx.logger?.debug?.('[pcwork] 没有观看端，收掉预览流进程')
    // 先停再标记：停流会把标记清掉，而这一次的停流原因正是空闲
    await this.#stopStream()
    this.#streamIdleStopped = true
  }

  /** webServer 的 upgrade 入口：认证已在插件层做完，这里只把连接挂到当前流上 */
  attachPreviewStream(request, socket, head) {
    // 画中画浮窗是自动连上的旁观通道，不能把「有用户在看」算成「有用户在用」：
    // 否则浮窗一开，空闲回收就永远等不到。
    let pip = false
    try {
      pip = new URL(request.url ?? '/', 'http://pcwork.invalid').searchParams.get('pip') === '1'
    } catch { /* 坏 URL 交给下面的流处理 */ }
    const stream = this.#stream
    if (stream === undefined || !stream.alive) {
      // 有观看端真的来了：空闲收掉的流要重新拉起，下次重连就能接上
      this.#streamIdleStopped = false
      const sessionId = this.#sidecar?.sessionId
      if (sessionId > 0 && this.#streamPending === undefined) {
        void this.#restartStream(sessionId).catch((error) => {
          this.#streamError = error.message
        })
      }
      rejectUpgrade(socket, 503, this.#streamError ?? '预览流还没有就绪')
      return
    }
    try {
      stream.attach(request, socket, head)
      if (!pip) this.#touch()
    } catch (error) {
      rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '升级请求无效')
    }
  }

  /** WebRTC 信令入口：认证已由插件层过一遍，这里校验预览票据并挂到当前流。 */
  attachWebRtcSignal(request, socket, head) {
    if (!this.#secureTicketOk(request)) {
      rejectUpgrade(socket, 403, 'Unauthorized')
      return
    }
    const hub = this.#webRtc
    if (hub === undefined || !hub.available) {
      rejectUpgrade(socket, 503, 'WebRTC 不可用')
      return
    }
    try {
      const client = WsConnection.accept(request, socket, head, {
        allowClientData: true,
        maxClientFrame: 65536,
      })
      client.startHeartbeat()
      hub.attach(client)
    } catch (error) {
      rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '升级请求无效')
    }
  }

  /** 面板与状态接口用的 WebRTC 概况，不暴露票据。 */
  webRtcState() {
    return this.#webRtc?.state() ?? { available: false, codec: undefined, viewers: 0, maxViewers: 3 }
  }

  /**
   * 画中画可看的目标。轮询只读状态，不推后空闲计时：
   * 桌面流给 H.264 地址，无头浏览器给 CDP JPEG 的 WebSocket 地址。
   * mode 告诉浮窗要不要自动出现，取值由设置页的 pipMode 决定。
   * 流进程异常退出时同时补充一次，浮窗下一次重连就能接上。
   */
  async watchState() {
    // 窗口模式的画面只在原生观看端里出现：画中画不再挂第二个解码器。
    // 流还是要在这里补，观看端自己不会走 /watch。
    if (this.previewMode === 'client') {
      if (this.open && this.#openedAt > 0) void this.#healStream()
      return { ok: true, mode: 'manual', targets: [] }
    }
    const targets = []
    // 桌面还开着就报这个目标：流断了只说明这一次连不上，浮窗该显示重连，
    // 而不是整个消失、再点一次得到「没有可看的画面」
    if (this.open && this.#openedAt > 0) {
      void this.#healStream()
      const sessionId = this.#ownerSession ?? this.#owner
      targets.push({
        id: 'desktop',
        kind: 'desktop',
        desktop: 'virtual',
        label: '独立桌面',
        width: this.#desktop.width,
        height: this.#desktop.height,
        streamUrl: `${this.#options.previewRoute}/stream.ws?pip=1`,
        since: new Date(this.#openedAt).toISOString(),
        agent: { id: this.#owner, name: this.#ownerName ?? this.#owner, kind: this.#ownerKind },
        session: { id: sessionId, title: this.#sessionTitle(sessionId) },
      })
    }
    const registry = this.#browserRegistry()
    for (const desktop of ['virtual', 'main']) {
      let entry
      try {
        entry = await registry.get(desktop)
      } catch {
        continue
      }
      if (entry === undefined || entry.headless !== true) continue
      if (this.#viewerFor(desktop, 'browser') !== undefined) continue
      if (!(await portAlive(entry.port))) continue
      const owner = typeof entry.owner === 'string' && entry.owner.length > 0 ? entry.owner : 'host'
      const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.length > 0 ? entry.sessionId : owner
      targets.push({
        id: `browser:${desktop}`,
        kind: 'browser',
        desktop,
        label: desktop === 'main' ? '主桌面无头浏览器' : '独立桌面无头浏览器',
        streamUrl: `${this.#options.previewRoute}/browser.ws?desktop=${desktop}`,
        since: entry.since,
        agent: {
          id: owner,
          name: typeof entry.agentName === 'string' && entry.agentName.length > 0 ? entry.agentName : owner,
          kind: entry.agentKind === 'subagent' ? 'subagent' : 'root',
        },
        session: { id: sessionId, title: this.#sessionTitle(sessionId) },
      })
    }
    // 网页模式：浮窗是否自动出现由设置决定；手动模式下只等用户点「显示画中画」
    const auto = this.#options.pipMode !== 'manual'
    return { ok: true, mode: auto ? 'auto' : 'manual', targets }
  }

  /**
   * 补流。流进程意外退出已由 onExit 做有限次退避重建；这里只补没有触发 onExit 的残余情况，
   * /watch 每两秒问一次，正好用于补充。编码器真的不可用时每次补流都要走一遍探测，
   * 所以按 STREAM_HEAL_GAP_MS 限频。
   */
  async #healStream() {
    if (this.#closing) return
    // 空闲收掉的流不在这里补：没有用户看的桌面不该被 /watch 的轮询拉回编码
    if (this.#streamIdleStopped) return
    if (this.#stream?.alive === true) return
    if (this.#streamPending !== undefined) return
    // 有限次重建已经在排队或已经用尽：轮询不再绕过上限
    if (this.#streamRestartTimer !== undefined) return
    if (this.#streamRestartCount >= STREAM_RESTART_RETRY) return
    const sessionId = this.#sidecar?.sessionId
    if (!(sessionId > 0)) return
    if (Date.now() < this.#streamHealAt) return
    this.#streamHealAt = Date.now() + STREAM_HEAL_GAP_MS
    // 死掉的流对象留着会让 #startStream 认为「已经有流」而直接返回
    await this.#stopStream()
    await this.#startStream(sessionId).catch((error) => {
      this.#streamError = error.message
      this.#ctx.logger?.warn?.(`[pcwork] 预览流补不起来：${error.message}`)
    })
  }

  /** 会话标题是可选信息：标题服务不在（或还没生成）时只显示短会话号 */
  #sessionTitle(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      if (typeof this.#options.sessionTitleOf === 'function') return this.#options.sessionTitleOf(sessionId)
      const session = typeof this.#ctx.sessions?.get === 'function' ? this.#ctx.sessions.get(sessionId) : undefined
      if (session === undefined) return undefined
      const service = this.#ctx.get?.('sessionTitle') ?? this.#ctx.sessionTitle
      const title = service?.get?.(session)?.title
      return typeof title === 'string' && title.length > 0 ? title : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 无头浏览器的画中画连接入口。只服务 headless 实例：
   * 可见窗口已经有画面，没必要再从 CDP 复制一路。
   */
  async attachBrowserWatch(request, socket, head) {
    let desktop = 'virtual'
    try {
      if (new URL(request.url ?? '/', 'http://pcwork.invalid').searchParams.get('desktop') === 'main') desktop = 'main'
    } catch { /* 默认 virtual */ }
    const status = await this.#browserRegistry().status(desktop)
    if (status.alive !== true || status.headless !== true) {
      rejectUpgrade(socket, 404, '这个桌面没有可接管的浏览器')
      return
    }
    if (this.#viewerFor(desktop, 'browser') !== undefined) {
      rejectUpgrade(socket, 409, '这个桌面正由用户接管，先看接管页')
      return
    }
    let watch = this.#browserWatch.get(desktop)
    if (watch !== undefined && watch.failed !== null) {
      await watch.close().catch(() => {})
      this.#browserWatch.delete(desktop)
      watch = undefined
    }
    if (watch === undefined) {
      watch = new BrowserWatchStream({ desktop, port: status.port, logger: this.#ctx.logger })
      this.#browserWatch.set(desktop, watch)
    }
    watch.attach(request, socket, head)
  }

  /** 停掉某个桌面的画中画帧流：浏览器关闭、重新打开或转用户接管里都要断 */
  async #stopBrowserWatch(desktop) {
    const watch = this.#browserWatch.get(desktop)
    if (watch === undefined) return
    this.#browserWatch.delete(desktop)
    await watch.close().catch(() => {})
  }

  /** 接管页的票据 → 会话；票据只由 handoff 创建，会话结束即失效 */
  viewerSession(ticket) {
    if (typeof ticket !== 'string' || ticket.length === 0) return undefined
    for (const session of this.#viewers.values()) {
      if (session.authenticate(ticket)) return session
    }
    return undefined
  }

  /** 让 HTTP 路由与 handoff 共用一张表；结束结果留给 resume 取一次，下一次 handoff 再收掉 */
  registerViewer(session) {
    this.#viewers.set(session.ticket, session)
  }

  /**
   * 接管页的 upgrade 入口：连上后必须先发一条 {type:'auth',ticket}。
   * 票据不放进查询串，避免升级路由做精确匹配后再解析 URL。
   */
  attachViewer(request, socket, head) {
    let peer
    try {
      peer = WsConnection.accept(request, socket, head, {
        allowClientData: true,
        maxClientFrame: MAX_MESSAGE_BYTES,
      })
    } catch (error) {
      rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '升级请求无效', error?.headers)
      return
    }
    peer.startHeartbeat()
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) peer.close(1008, 'auth timeout')
    }, 5000)
    timer.unref?.()
    peer.onmessage = (payload, isBinary) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (isBinary === true) {
        peer.close(1008, 'auth message must be text')
        return
      }
      let message
      try {
        const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload)
        message = JSON.parse(text)
      } catch (error) {
        peer.close(1008, 'invalid auth message')
        return
      }
      if (message === null || typeof message !== 'object' || message.type !== 'auth') {
        peer.close(1008, 'auth required')
        return
      }
      const session = this.viewerSession(message.ticket)
      if (session === undefined) {
        peer.close(1008, 'viewer unauthorized')
        return
      }
      try {
        session.attachViewer(peer)
      } catch (error) {
        this.#ctx.logger?.warn?.(`[pcwork] 观看者挂载失败：${error.message}`)
        peer.close(error?.status === 410 ? 1008 : 1011, 'viewer rejected')
      }
    }
  }

  /** 接管页本身也认票据：没有票或票据已失效时连 HTML 都不给 */
  #viewerPage(request) {
    const ticket = new URL(request.url, 'http://pcwork.local').searchParams.get('ticket')
    if (this.viewerSession(ticket) === undefined) {
      return new Response('Unauthorized', {
        status: 403,
        headers: { 'cache-control': 'no-store' },
      })
    }
    return new Response(remoteViewerPage({
      secureKey: this.#previewKey,
      transport: this.#options.streamTransport ?? 'auto',
    }), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': VIEWER_CSP,
      },
    })
  }

  /**
   * 改出流参数：编码族、帧率、分辨率、码率。会话开着就重启流进程立刻生效，
   * 关着则只记下设置，下次 open 时采用。
   * @param {{codec?: string, fps?: number, width?: number, height?: number, bitrate?: number}} patch
   */
  async setStream(patch) {
    this.#streamSettings = { ...this.#streamSettings, ...patch }
    if (patch.bitrate !== undefined) {
      this.#options = { ...this.#options, streamBitrate: Math.max(0, Math.round(patch.bitrate) || 0) }
    }
    const sessionId = this.#sidecar?.sessionId
    if (sessionId > 0) await this.#restartStream(sessionId)
    return await this.status()
  }

  /**
   * 热更新运行期选项：设置页保存后把 resolveOptions 解析出的 10 个可变字段落到正在跑的会话。
   * 只处理这 10 个键，布尔、非负整数与字符串先规范化；主桌面的两个开关同步给单例后端。
   * 码率不在本方法里重启流，由 index.js 的 setStream 分支统一处理，避免一次保存触发两次流重启。
   * @param {object} next resolveOptions(config) 解析后的普通对象
   */
  applyLiveOptions(next) {
    const bool = (value, fallback) => (value === undefined ? fallback : value !== false)
    const natural = (value, fallback) => {
      const number = Number(value)
      return Number.isFinite(number) ? Math.max(0, Math.round(number)) : fallback
    }
    const patch = {
      mainDesktopHud: bool(next.mainDesktopHud, this.#options.mainDesktopHud),
      mainDesktopElevate: bool(next.mainDesktopElevate, this.#options.mainDesktopElevate),
      sessionHud: bool(next.sessionHud, this.#options.sessionHud),
      windowAutoPark: bool(next.windowAutoPark, this.#options.windowAutoPark),
      execPromoteOnTimeout: bool(next.execPromoteOnTimeout, this.#options.execPromoteOnTimeout),
      inputQuietMs: natural(next.inputQuietMs, this.#options.inputQuietMs),
      inputQuietMaxWaitMs: natural(next.inputQuietMaxWaitMs, this.#options.inputQuietMaxWaitMs),
      uiEffectWaitMs: natural(next.uiEffectWaitMs, this.#options.uiEffectWaitMs),
      streamBitrate: natural(next.streamBitrate, this.#options.streamBitrate),
      ffmpegPath: typeof next.ffmpegPath === 'string' ? next.ffmpegPath : this.#options.ffmpegPath,
    }
    this.#options = { ...this.#options, ...patch }
    this.#mainBackend?.updateOptions?.({
      mainDesktopHud: patch.mainDesktopHud,
      mainDesktopElevate: patch.mainDesktopElevate,
    })
  }

  /**
   * 改子会话桌面尺寸。这就是 `/display` 与设置页共用的语义：会话开启时立即更换（桌面尺寸变了
   * 窗口矩形与捕获尺寸都跟着变），关着只留作下次 open 的默认。
   * `0×0` 是「跟随控制台主显示器」，真实尺寸由侧车开会话时决定，这里不替它猜。
   * @param {number} width 桌面宽，0 表示跟随控制台
   * @param {number} height 桌面高，0 表示跟随控制台
   */
  async applyDesktopSize(width, height) {
    const next = { width: Math.max(0, Math.round(width) || 0), height: Math.max(0, Math.round(height) || 0) }
    // 侧车在 open 时按这份选项起进程，改掉它下一次 open 才用得上新尺寸
    this.#options = { ...this.#options, desktopWidth: next.width, desktopHeight: next.height }
    this.#desktopRequest = next
    const concrete = next.width > 0 && next.height > 0
    if (!concrete) {
      // 跟随控制台要重开一次会话才成立：捕获与窗口坐标面都钉在开会话时的尺寸上
      return { desktop: this.#desktop, resized: false, pending: true }
    }
    this.#desktop = next
    if (!(this.#sidecar?.sessionId > 0)) return { desktop: this.#desktop, resized: false, pending: true }
    const result = await this.resize(next.width, next.height)
    return { desktop: result.desktop, resized: true, pending: false }
  }

  /**
   * 画中画出现时机：auto 有新画面就出现，manual 只等用户点「显示画中画」。
   * 只影响下一次 /watch 的判断，已经显示出来的浮窗不动。
   * @param {string} mode 'auto' 或 'manual'
   */
  setPipMode(mode) {
    this.#options = { ...this.#options, pipMode: mode === 'manual' ? 'manual' : 'auto' }
  }

  /** 桌面模式：web 在浏览器里看与接管，client 用原生观看端窗口。 */
  get previewMode() {
    return this.#options.previewMode === 'web' ? 'web' : 'client'
  }

  /** 设置页改桌面模式后立刻生效：下一次开窗、接管与画中画判断都按新值。 */
  setPreviewMode(mode) {
    this.#options = { ...this.#options, previewMode: mode === 'web' ? 'web' : 'client' }
    if (this.previewMode === 'web') this.#clearViewerRequest()
  }

  /** 设置页改预览比例后不用重启会话，面板下一次轮询就按新比例渲染。 */
  setPreviewAspect(aspect) {
    this.#options = { ...this.#options, previewAspect: aspect }
  }

  /** 设置页改传输偏好后，新开的预览连接按它选路；已经连上的那条要重连才换。 */
  setStreamTransport(mode) {
    this.#options = { ...this.#options, streamTransport: mode === 'webcodecs' ? 'webcodecs' : 'auto' }
  }

  /**
   * 设置页改空闲自动注销与单次续期上限。会话开着时按新时长重新排截止时间。
   * @param {number} closeSeconds 空闲多少秒后自动注销，0 关闭自动注销
   * @param {number} renewMaxSeconds 单次续期上限
   */
  setIdleLimits(closeSeconds, renewMaxSeconds) {
    const close = Math.max(0, Math.round(Number(closeSeconds)) || 0)
    const renew = Math.max(0, Math.round(Number(renewMaxSeconds)) || 0)
    this.#options = { ...this.#options, idleCloseSeconds: close, idleRenewMaxSeconds: renew }
    if (close <= 0) {
      if (this.#idleTimer !== undefined) {
        clearTimeout(this.#idleTimer)
        this.#idleTimer = undefined
      }
      this.#idleDueAt = undefined
    } else if (this.open) {
      this.#idleDueAt = undefined
      this.#pushIdleDeadline(close * 1000)
      this.#armIdle()
    }
    this.#hud?.kick()
  }

  /**
   * 设置页改浏览器可执行文件与驱动：下一次打开浏览器按新路径探测，驱动选择也随之下发。
   * @param {string} browserPath 浏览器可执行文件；空表示自动探测
   * @param {string} browserDriver auto / playwright-cli / agent-browser / none
   */
  setBrowserConfig(browserPath, browserDriver) {
    this.#options = {
      ...this.#options,
      browserPath: typeof browserPath === 'string' ? browserPath : '',
      browserDriver: ['auto', 'playwright-cli', 'agent-browser', 'none'].includes(browserDriver)
        ? browserDriver
        : 'auto',
    }
    this.#readiness = undefined
  }

  /**
   * 设置页改凭据来源：下一次打开独立桌面按新模式解析，已打开的会话不动。
   * @param {string} passwordMode dpapi / env / none
   * @param {string} passwordEnvVar env 模式读取的环境变量名
   */
  setCredential(passwordMode, passwordEnvVar) {
    this.#options = {
      ...this.#options,
      passwordMode: ['dpapi', 'env', 'none'].includes(passwordMode) ? passwordMode : 'dpapi',
      passwordEnvVar: typeof passwordEnvVar === 'string' && passwordEnvVar.length > 0
        ? passwordEnvVar
        : 'PCWORK_DESKTOP_PASSWORD',
    }
    this.#readiness = undefined
  }

  /**
   * 设置页改名额策略：下一次 open / close 按新策略执行。
   * @param {boolean} keepSessionWhenClosed 关闭会话时是否保留子会话
   * @param {boolean} takeOverForeignChildSession 名额被占时是否强制注销占用方
   */
  setSessionPolicy(keepSessionWhenClosed, takeOverForeignChildSession) {
    this.#options = {
      ...this.#options,
      keepSessionWhenClosed: keepSessionWhenClosed === true,
      takeOverForeignChildSession: takeOverForeignChildSession === true,
    }
    this.#readiness = undefined
  }

  /** 登录项：子会话的 userinit 会按它拉起 helper（零管理员注入路径） */
  async #installRunValue(id) {
    const command = helperArgv(this.#options, id).map(quoteArg).join(' ')
    await this.#run('reg', ['add', RUN_KEY, '/v', this.#options.runValueName, '/t', 'REG_SZ', '/d', command, '/f'])
  }

  /**
   * 删登录项不做内存门控：崩溃/强杀之后内存里的「装过」标志早没了，只剩注册表里的残留，
   * 而残留会在下一次子会话登录时拉起一个连不上宿主的 helper。值不存在时 reg 会失败，忽略。
   */
  async #removeRunValue(force = false) {
    if (!force && this.#options.keepRunWhenClosed) return
    try {
      await this.#run('reg', ['delete', RUN_KEY, '/v', this.#options.runValueName, '/f'])
    } catch { /* 值本来就不在 */ }
  }

  /**
   * helper 绑好回环端口后自己写的登记文件；端口和令牌都在里面，宿主重启后按它重连。
   * 文件不在、或还没写完，都当没有：调用方会重试。
   */
  async #readHelperEndpoint(file = this.#options.helperEndpointFile) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      if (!(parsed?.port > 0) || typeof parsed.token !== 'string' || parsed.token.length === 0) return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  /** 任务与包装脚本都带 helper 短号：同一个账号的不同会话不会撞名 */
  #logonTaskArtifacts(id) {
    return {
      name: `${this.#options.logonTaskPrefix}-${id}`,
      script: join(this.#options.stateDir, `helper-${id}.cmd`),
    }
  }

  /**
   * 登录任务：Run 项是注入 helper 的主通道，但在某些 boot 之后子会话的 userinit 不执行 Run
   * （2026-11-15 22:01 起实测 6 个对照探针全不跑），而 ONLOGON 任务照样触发。
   * 两条通道并存：任务先就位，以 Run 项作为后备，任一方式先启动 helper 均可（helper 为单实例，重复启动会自行退出）。
   * schtasks 的 /TR 只收 261 个字符，而 helper 命令行带日志/信标/帧目录三个绝对路径，
   * 所以任务指向状态目录里的包装脚本，真正的命令行写在脚本里。
   */
  async #installLogonTask(id, host) {
    if (!this.#options.useLogonTask) return
    if (host?.elevated !== true) {
      // 非提权运行：ONLOGON 任务需要管理员，建了也只会获取到 ACCESS_DENIED。
      // helper 的注入改由服务把进程直接投进子会话（#spawnHelperInSession），Run 项仍写。
      this.#ctx.logger?.debug?.('[pcwork] 非提权运行，跳过登录任务')
      return
    }
    const artifacts = this.#logonTaskArtifacts(id)
    const command = helperArgv(this.#options, id).map(quoteArg).join(' ')
    try {
      await writeFile(artifacts.script, `@echo off\r\n${command}\r\n`, 'utf8')
      await this.#run('schtasks', ['/Create', '/TN', artifacts.name, '/SC', 'ONLOGON', '/TR', artifacts.script, '/F'])
      this.#logonTask = artifacts
    } catch (error) {
      // 任务建不上不致命：Run 项还在这条路上
      await rm(artifacts.script, { force: true }).catch(() => {})
      this.#ctx.logger?.warn?.(`[pcwork] 登录任务没建上：${error.message}`)
    }
  }

  /** 删任务与删 Run 项同理不做内存门控：崩溃后内存状态没了，只剩注册表和任务计划里的残留 */
  async #removeLogonTask(artifacts, force = false) {
    if (!force && this.#options.keepRunWhenClosed) return
    const target = artifacts ?? this.#logonTask
    if (target === undefined) return
    try {
      await this.#run('schtasks', ['/Delete', '/TN', target.name, '/F'])
    } catch { /* 任务本来就不在 */ }
    await rm(target.script, { force: true }).catch(() => {})
    if (artifacts === undefined) this.#logonTask = undefined
  }

  /**
   * 插件重载会丢掉内存状态，但子会话里的 helper 还活着。
   * 端口与令牌在登记文件里，能 ping 通就直接复用，避免为接上它而重新登录。
   */
  async #adoptLiveHelper() {
    const saved = await this.#readHelperEndpoint()
    if (saved === undefined) return undefined
    const helper = new HelperClient(this.#options)
    try {
      await helper.open(saved, this.#options.helperAdoptTimeoutMs)
      this.#helper = helper
      return saved
    } catch {
      helper.close()
      return undefined
    }
  }

  /**
   * 等 helper 把登记文件写出来再连：文件是它绑好端口之后才写的，所以要先有文件才有端口。
   * id 对不上说明文件还是上一个 helper 留下的，继续等新的那份。
   */
  async #openHelperClient(id, timeoutMs) {
    const client = new HelperClient(this.#options)
    const deadline = Date.now() + timeoutMs
    let lastError
    for (;;) {
      const endpoint = await this.#readHelperEndpoint()
      if (endpoint !== undefined && (id === undefined || endpoint.id === id)) {
        try {
          await client.open(endpoint, Math.max(250, deadline - Date.now()))
          return client
        } catch (error) {
          lastError = error
        }
      }
      if (Date.now() >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    client.close()
    throw new Error(`helper 没登记端点：${lastError?.message ?? '登记文件一直没出现'}`)
  }

  /**
   * @param {{owner?: string, ownerName?: string, agentKind?: 'root'|'subagent', sessionId?: string, waitMs?: number}} [request] owner 写进租约（别的宿主报 busy 时能说出是谁占着）；
   *   ownerName/agentKind 只用于画中画标注；sessionId 是这个 Agent 自己的宿主会话号，闲置计时只认它的动静；
   *   waitMs 覆盖配置里的排队上限，只在这次调用里生效
   */
  async openSession(request = {}) {
    this.#ensureStaged()
    this.#helperError = undefined
    this.#closedBy = undefined
    this.#streamError = undefined
    this.#slotStale = undefined
    const owner = typeof request.owner === 'string' && request.owner.length > 0 ? request.owner : HOST_OWNER
    // 面板开的桌面没有 Agent 身份：这个 Agent 直接接管，不用排在门外等自己让位
    if (this.open && judgeDesktopOwner({ owner: this.#owner, actor: owner }) === 'adopt') {
      this.#adoptOwner(owner, request)
    }
    // 会话已经开着、但开它的不是这个调用方：借来用等于把其他 Agent 的桌面当自己的，串台。
    // 要么等它关掉，要么明确报忙。不能让第二个 open 悄悄共享第一个的会话。
    // 面板没有 Agent 身份，等也是白等：看到开着就报开着。
    if (this.open && owner !== HOST_OWNER && owner !== this.#owner) {
      // 同进程的等待者也要被持有者看见：租约文件里的队列只有别的进程会写，
      // 少了这一笔，持有者的让位判据会看到「没有用户在等」，两边一起干等。
      this.#waiters.push(owner)
      try {
        await this.#awaitOwnerClose(owner, request.waitMs)
      } finally {
        this.#waiters = this.#waiters.filter((name) => name !== owner)
      }
    }
    if (this.open) return this.status({ actor: owner })
    // 意外退出的收尾还没走完：等它结束再判断，避免新旧两个清理同时动同一块桌面
    if (this.#closePending !== undefined) {
      await this.#closePending.catch(() => {})
      if (this.open) return this.status({ actor: owner })
    }
    // 侧车进程已经退出：丢掉客户端，避免旧会话的字段混进下一次启动
    if (this.#sidecar !== undefined) this.#dropSidecar()
    await this.#ensureDirs()
    this.#owner = owner
    this.#ownerName = typeof request.ownerName === 'string' && request.ownerName.length > 0 ? request.ownerName : owner
    this.#ownerKind = request.agentKind === 'subagent' ? 'subagent' : 'root'
    // 上一次关停如果中途抛错，这个标记会留在 true 上，新会话一开就自带「正在关闭」
    this.#closing = false
    this.#ownerSession = typeof request.sessionId === 'string' && request.sessionId.length > 0 ? request.sessionId : undefined
    // 闲置从「获取到桌面」这一刻起算：万一这个会话开完就再没有任何事件，
    // 时间也要能往前走，让位与自动关闭才有得判
    this.#lastActivity = Date.now()
    // 上一块桌面的续期不能带到新会话上：截止时间从这一次使用重新算
    this.#idleDueAt = undefined
    const credential = await this.#credential()
    // 租约必须在碰名额之前获取到：名额预检与建会话之间隔着一次登录（十秒级），
    // 两个宿主各查一遍都看到空名额，就会一起往系统里塞会话，最后谁也不是所有者。
    await this.#acquireSlot(this.#owner, request.waitMs)
    const adopted = await this.#adoptLiveHelper()
    const helperId = adopted?.id ?? newHelperId()

    const sidecar = this.#createSidecar(this.#ctx, this.#options)
    let active = sidecar
    let attemptedStart = false
    let attemptSessionId = 0
    try {
      // 名额预检：Windows 全局只允许一个子会话，谁占着名额就决定我们能不能连。
      // 连到其他 Agent 的会话上不只是串画面。那是同一个账号的完整登录环境，会在里面跑起其他 Agent 的登录项。
      let resetSession = adopted === undefined
      if (adopted === undefined) {
        resetSession = await this.#claimChildSession()
      }

      // 宿主级别决定注入通道：非提权时 schtasks 建 ONLOGON 任务一律被拒（实测 ACCESS_DENIED），
      // helper 改由服务投进新会话（见 #spawnHelperInSession）。
      const host = await this.#ctl.token()
      this.#ctx.logger?.debug?.(`[pcwork] 宿主令牌级别 ${host?.il ?? '未取到'}`)

      // 顺序有意义：注入通道必须先就位，子会话登录时才能把 helper 拉起来
      await this.#installRunValue(helperId)
      await this.#installLogonTask(helperId, host)
      // 上一次的登记文件留着会让 #adoptLiveHelper 连到已经退出的 helper，投递前先清掉
      await rm(this.#options.helperEndpointFile, { force: true }).catch(() => {})

      // 路线顺序按「实测能建成」排，不按级别猜：
      //   服务 launch：服务用会话令牌造一个 Medium 子进程，沙箱宿主里也稳（2026-11-19 实测建成）；
      //   本地直起   ：继承宿主令牌；沙箱的作业对象会挡住 winsta，宿主是 Medium 也失败，作为后备。
      // 级别本身不能当判据：宿主、服务、包装层任何一处把级别挪走，推理就会失真。
      const serviceRoutes = await this.#serviceRoutes(credential)
      const serviceSteps = serviceRoutes.routes.map((route) => ({ kind: `service:${route.delivery}`, viaService: route }))
      const plan = [...serviceSteps]
      // 有凭据时只走服务投递；本地直起在 DSH 沙箱宿主里必定失败，不再作为后备。
      // passwordMode=none 没有可投递的凭据，只能本地直起。
      if (credential.passwordMode === 'none') {
        plan.push({ kind: 'local' })
      }
      if (plan.length === 0) {
        const status = await launcherStatus()
        const error = new Error(launcherUnavailableMessage(serviceRoutes.error, status))
        error.code = 'launcher_not_installed'
        throw error
      }

      // 传输阶段的失败是瞬态的（服务端会留一段 churn），退避一格再试同一路线；
      // 认证/凭据类错误重试没有意义，直接换路线。
      const attempts = Math.max(1, this.#options.sessionAttempts)
      let lastError
      for (const step of plan) {
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          if (attempt > 1) {
            await new Promise((resolve) => {
              setTimeout(resolve, this.#options.sessionRetryDelayMs * (attempt - 1))
            })
          }
          try {
            attemptedStart = true
            if (step.kind === 'local') {
              await active.start({ ...credential, resetSession })
            } else {
              await active.start({ ...credential, resetSession, viaService: step.viaService })
            }
            lastError = undefined
            break
          } catch (error) {
            lastError = error
            this.#ctx.logger?.warn?.(`[pcwork] 建会话路线 ${step.kind} 第 ${attempt} 次失败：${error.message}`)
            await active.close({ kill: (pid) => this.#killElevated(pid, Number(active.sessionId ?? 0)) })
            // 侧车可能在超时之后才报出会话号：留着给回滚注销，不能随旧客户端一起丢掉
            const sid = Number(active.sessionId) || 0
            if (sid > 0) attemptSessionId = sid
            active = this.#createSidecar(this.#ctx, this.#options)
            if (error?.code !== 'session_unavailable' || attempt === attempts) break
          }
        }
        if (lastError === undefined) break
      }
      if (lastError !== undefined) throw lastError
      this.#adoptSidecar(active)
      // 控件刚连上时第一帧还没画出来，这里等一小段，避免面板看到 0×0
      const frameDeadline = Date.now() + this.#options.firstFrameWaitMs
      while (Date.now() < frameDeadline) {
        const probe = await active.status().catch(() => undefined)
        // 实际桌面尺寸要先落到 #desktop：出流码率按它推算，配置写 0 时不能用 1280×800 替代
        if (probe?.desktopWidth > 0 && probe?.desktopHeight > 0) {
          this.#desktop = { width: probe.desktopWidth, height: probe.desktopHeight }
        }
        if (probe?.width > 0 && probe?.frames > 0) break
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      this.#helperId = helperId
      // 会话号进了租约别的宿主才看得见：崩溃后「名额上挂着的是不是我们的用户」要靠它对上
      this.#slot.sessionId = active.sessionId
      // 子会话里的 UAC 只出现在该会话自己的安全桌面上，安全桌面桥要按会话监视
      this.#secureService().noteSession(active.sessionId)
      this.#openedAt = Date.now()
      await this.#lease.promote({ token: this.#slot.token, sessionId: active.sessionId, helperId })
      if (this.#helper === undefined) {
        let helper
        let failure
        try {
          helper = await this.#openHelperClient(helperId, this.#options.helperOpenWaitMs)
        } catch (error) {
          failure = error
        }
        if (failure !== undefined) {
          // 非提权时 schtasks 建 ONLOGON 任务会被拒（Access is denied），userinit 也不执行
          // Run 项，两条注入通道都不通。服务本来就能在任意会话里造 Medium 进程，于是把
          // helper 直接投进刚建好的子会话，再连一次。
          const spawned = await this.#spawnHelper(active.sessionId, helperId)
          if (spawned !== undefined) {
            try {
              helper = await this.#openHelperClient(helperId, this.#options.helperOpenWaitMs)
              failure = undefined
            } catch (error) {
              failure = error
            }
          }
        }
        if (failure === undefined) {
          this.#helper = helper
        } else {
          // 会话起来了但 helper 没连上：留着就是 open:true + helperError 的半开桌面，直接回滚
          this.#helperError = failure.message
          this.#ctx.logger?.warn?.(`[pcwork] helper 未连接，回滚本次打开：${failure.message}`)
          const error = new Error(`桌面服务没有连上：${failure.message}。本次打开已回滚，重新 open 再试`)
          error.code = 'helper_unavailable'
          throw error
        }
      }
      // 预览流放在 helper 之后起：子会话刚登录时进程还少，先让 shell 与 helper 就位。
      // 失败不参与 open 的结果判定：编码器缺失/不支持时输入与快照仍然可用。
      await this.#startStream(active.sessionId).catch((error) => {
        this.#streamError = error.message
        this.#ctx.logger?.warn?.(`[pcwork] 预览流没起来：${error.message}`)
      })
      // 子会话里的状态牌：helper 连上之后才有意义，adopt 到旧 helper 时它会自己停
      this.#startHud()
      this.#readiness = undefined
      const st = await this.status({ actor: owner })
      return st
    } catch (error) {
      await this.#rollbackOpen(active, { attemptedStart, attemptSessionId })
      if (this.#slotStale !== undefined) {
        error.message += `\n子会话名额仍是 ${this.#slotStale.remaining}：注销调用对残留会话无效，只有重启机器能清`
      }
      throw error
    }
  }

  /**
   * open 中途失败时把已经建立的部分收干净：侧车、helper、流、状态牌、登录项、子会话名额与租约。
   * 收尾后 status 必须回到 open:false，不能留下 open:true + helperError 的半开桌面。
   */
  async #rollbackOpen(active, { attemptedStart = false, attemptSessionId = 0 } = {}) {
    this.#closing = true
    this.#stopHud()
    await this.#stopStream().catch(() => {})
    this.#cancelStreamRestart()
    this.#streamRestartCount = 0
    this.#helper?.close()
    this.#helper = undefined
    this.#helperError = undefined
    this.#helperSpawned = false
    this.#helperRetryAt = 0
    this.#helperPending = undefined
    this.#uiHelperPending = undefined
    this.#mediumHelper = undefined
    this.#helperMediumError = undefined
    this.#helperIdMedium = undefined
    this.#helperId = undefined
    // 先退订再关，避免关闭触发的意外退出清理再跑一遍收尾
    this.#sidecarExitUnsubscribe?.()
    this.#sidecarExitUnsubscribe = undefined
    const targets = new Set()
    if (this.#sidecar !== undefined) targets.add(this.#sidecar)
    if (active !== undefined) targets.add(active)
    for (const client of targets) {
      try {
        await client.close({ kill: (pid) => this.#killElevated(pid, Number(client.sessionId ?? 0)) })
      } catch { /* 已经退出或关不掉都继续收尾 */ }
    }
    this.#dropSidecar()
    await this.#removeRunValue()
    await this.#removeLogonTask()
    // 侧车可能在失败或超时之后才建出会话：获取到会话号就注销它，无法获取且确实启动过侧车时再问一次名额
    let sessionToLogoff = Number(this.#slot.sessionId) || attemptSessionId || Number(active?.sessionId) || 0
    if (!(sessionToLogoff > 0) && attemptedStart) {
      const status = await this.#ctl.status().catch(() => undefined)
      if (status?.childSessionId > 0) sessionToLogoff = status.childSessionId
    }
    // 名额收干净了才还租约：反过来的话下一个用户获取到租约、却撞上还没注销的会话
    await this.#logoffChildSession(sessionToLogoff > 0 ? sessionToLogoff : undefined)
    await this.#releaseSlot()
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
    this.#openedAt = 0
    this.#ownerSession = undefined
    this.#ownerName = undefined
    this.#ownerKind = 'root'
    this.#lastActivity = 0
    this.#idleDueAt = undefined
    this.#spawnBlocked = false
    this.#hudClosePending = false
    this.#streamError = undefined
    this.#shot = undefined
    this.#bumpObservation()
    this.#held = []
    this.#closing = false
    this.#closingBy = undefined
    this.#readiness = undefined
  }

  /**
   * @param {string} [actor] 发起方（Agent id）。注销其他 Agent 开着的桌面就是把对方正在做的事打断，
   *   所以除宿主内部路径（空闲回收、dispose）之外都要对得上 owner。面板开的桌面没有 Agent 身份，谁都能关。
   * @param {{sessionId?: string}} [request] 面板所属对话。给了就只准关本对话开的桌面：
   *   别的对话的面板也看得见这块桌面，放它关就是把对方正在做的事打断。
   */
  async closeSession(actor, request = {}) {
    if (this.#closePending !== undefined) return await this.#closePending
    // 本地没有会话时，带会话号或 force 的 close 才按跨对话处理：
    // 不带信息的调用来自内部收尾（侧车退出、claiming 中取消），照旧走清理
    if (!this.open && (request.force === true || request.sessionId !== undefined)) {
      this.#closePending = request.force === true
        ? this.#forceClose(request, actor)
        : this.#refuseForeignClose(request, actor)
      try { return await this.#closePending } finally { this.#closePending = undefined }
    }
    this.#closePending = this.#closeSessionNow(actor, request)
    try { return await this.#closePending } finally { this.#closePending = undefined }
  }

  /**
   * 没有本地会话时的 close：租约里有活着的持有者就报 desktop_busy 并带上它，
   * 让另一个对话知道该关的是哪一块桌面、下一步怎么做。
   */
  async #refuseForeignClose(request = {}, actor) {
    const snap = await this.#lease.snapshot()
    const holder = snap.holder
    if (holder === null) return { ok: true, open: false, closed: false, reason: 'idle' }
    // 持有进程已经不在了：不算跨对话，直接清租约
    if (snap.holderAlive === false) return await this.#forceClose(request, actor)
    // 桌面本来就是这个对话开的（插件重载后本地状态丢了）：直接收，不算跨对话
    if (request.sessionId !== undefined && holder.hostSessionId === request.sessionId) {
      return await this.#forceClose(request, actor)
    }
    const error = new Error(
      `这块桌面是${holder.ownerName ?? holder.owner}的对话开的，不能从这里关闭：关掉会打断那个对话正在做的事。`
      + '确认要关时带 force，会注销它的子会话并收回桌面',
    )
    error.code = 'desktop_busy'
    error.details = {
      holder: {
        owner: holder.owner,
        ownerName: holder.ownerName,
        hostSessionId: holder.hostSessionId,
        hostSessionTitle: await this.#sessionTitle(holder.hostSessionId),
        hostId: holder.hostId,
        state: holder.state ?? 'open',
        sessionId: holder.sessionId ?? 0,
        ageMs: snap.ageMs,
      },
      requester: request.sessionId,
      action: 'close',
      next: 'pcwork_session close force=true',
    }
    throw error
  }

  /**
   * 从另一个对话强制关掉独立桌面：本地没有会话可收，按租约找到持有者，
   * 注销它的子会话再放租约。持有进程已经不在了就只清租约。
   */
  async #forceClose(request = {}, actor) {
    const snap = await this.#lease.snapshot()
    const holder = snap.holder
    if (holder === null) return { ok: true, open: false, closed: false, reason: 'idle', slot: await this.#slotView(actor) }
    if (snap.holderAlive === false) {
      await this.#lease.reclaim({ token: holder.token })
      return { ok: true, open: false, closed: true, reason: 'stale', slot: await this.#slotView(actor) }
    }
    // 子会话号是名额的凭据；没有它就只能放租约，名额留给下一次 open 前的残留检查
    const expect = Number(holder.sessionId) || 0
    const logoff = expect > 0
      ? await this.#ctl.logoff({ expect, waitMs: this.#options.sessionLogoffWaitMs })
      : undefined
    const released = await this.#lease.release({ token: holder.token, closedBy: 'user' })
    return {
      ok: released === true,
      open: false,
      closed: released === true,
      reason: released === true ? 'closed' : 'lost',
      closedBy: request.sessionId,
      sessionId: expect,
      logoff,
      slot: await this.#slotView(actor),
    }
  }

  async #closeSessionNow(actor, request = {}) {
    // 先判归属再动任何东西：删注入通道、注销会话都是不可逆的
    if (this.open && judgeDesktopOwner({ owner: this.#owner, actor }) === 'deny') {
      const error = new Error(`这块桌面归 Agent ${this.#owner}，不是你的：注销它会把对方正在做的事打断。等它 close，或者让它自己收尾`)
      error.code = 'desktop_not_owner'
      error.details = {
        holder: {
          owner: this.#owner,
          hostId: this.#lease.hostId,
          state: 'open',
          sessionId: this.#sidecar?.sessionId ?? 0,
          ageMs: this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt,
        },
        requester: actor,
        action: 'close',
      }
      throw error
    }
    const requester = request.sessionId
    if (this.open && typeof requester === 'string' && this.#ownerSession !== undefined && this.#ownerSession !== requester) {
      const error = new Error('这块桌面是另一个对话开的，不能从这里关闭：关掉会打断那个对话正在做的事。等那个对话关掉它')
      error.code = 'desktop_busy'
      error.details = {
        holder: {
          owner: this.#owner,
          hostSessionId: this.#ownerSession,
          hostId: this.#lease.hostId,
          state: 'open',
          sessionId: this.#sidecar?.sessionId ?? 0,
          ageMs: this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt,
        },
        requester,
        action: 'close',
      }
      throw error
    }
    this.#helperError = undefined
    await this.#releaseHeld('close')
    this.#endAssists()
    await this.closeViewer()
    await this.#endViewers('transport')
    await this.#stopBrowserWatch('virtual')
    this.#browser = undefined
    this.#mediumHelper = undefined
    this.#helperMediumError = undefined
    if (this.#inputRelay !== undefined) {
      const relay = this.#inputRelay
      this.#inputRelay = undefined
      // 先写 stop 让它自己退：TerminateProcess 可能落在它写结果文件的中间
      await writeFile(join(relay.dir, 'stop'), 'stop', 'utf8').catch(() => {})
      await this.#killElevated(relay.pid, Number(this.#sidecar?.sessionId ?? 0)).catch(() => {})
      await this.#clearRelayDir(relay.dir)
      await rm(join(relay.dir, 'ready.json'), { force: true }).catch(() => {})
    }
    this.#invalidateWindows()
    this.#bumpObservation()
    this.#closing = true
    this.#stopHud()
    // 这一次收尾是谁要的：写进租约，等在外面的用户才知道是用户点了关闭，还是例行让位
    const closedBy = this.#closingBy ?? 'agent'
    // 关停要二十秒上下，这期间 helper 端点先断、流先停，其他调用方查 status 会看到一副「像是崩了」的样子。
    // 先把租约标成 closing：等在门外的用户知道这不是残留，而是有用户正在收拾。
    await this.#lease.promote({ token: this.#slot.token, state: 'closing', reason: closedBy }).catch(() => {})
    // 主桌面 broker 不跟着子会话走：关会话时先把租约撤掉，屏幕上的提示牌才会收。
    // 没连上就不发：为一条 release 现起一个 broker，宿主一退它就成了孤儿
    if (this.#mainBackend.connected) await this.#mainBackend.run('release', {}).catch(() => {})
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
    // 后台命令要走在管道断开之前：断开以后就只剩 taskkill 一条路，退出码没收
    await this.#stopExecJobs('桌面已关闭，后台命令被结束')
    this.#helper?.close()
    this.#helper = undefined
    // 先删两条注入通道：子会话多活一会儿也不会再拉起 helper
    await this.#removeRunValue()
    await this.#removeLogonTask()
    // 流进程跑在子会话里，注销会话前先收掉，免得它比会话活得久
    await this.#stopStream()
    this.#cancelStreamRestart()
    this.#streamRestartCount = 0
    const sessionId = this.#sidecar?.sessionId
    let sidecarCloseError
    if (this.#sidecar !== undefined) {
      const sidecar = this.#sidecar
      // 先退订：close 触发的进程退出是预期结果，不能再走一遍意外退出清理
      this.#sidecarExitUnsubscribe?.()
      this.#sidecarExitUnsubscribe = undefined
      try {
        await sidecar.close({ kill: (pid) => this.#killElevated(pid, Number(sessionId ?? 0)) })
      } catch (error) {
        sidecarCloseError = error
      } finally {
        // 无论进程是否确认退出，都不能让旧客户端继续挂在会话上
        this.#dropSidecar()
      }
    }
    // 侧车自己在关停时已经注销过一次，这里再兜一次：进程被强杀、端口提前关掉时它来不及做
    await this.#logoffChildSession(sessionId)
    this.#helperId = undefined
    this.#helperSpawned = false
    // 这三个标记描述的是刚关掉的那个会话，留着会让下一次 open 的编码器提前放弃、补投也起不来
    this.#spawnBlocked = false
    this.#helperRetryAt = 0
    this.#openedAt = 0
    this.#ownerSession = undefined
    this.#ownerName = undefined
    this.#ownerKind = 'root'
    this.#lastActivity = 0
    this.#idleDueAt = undefined
    // 轮到下一个用户了：名额注销干净之后再交租约
    await this.#releaseSlot(closedBy)
    this.#readiness = undefined
    this.#closing = false
    this.#closingBy = undefined
    if (sidecarCloseError !== undefined) throw sidecarCloseError
    return { open: false }
  }

  /** 把「最近一次使用」推到当前时刻，并把自动注销推到至少 idleCloseSeconds 之后 */
  #touch() {
    this.#lastActivity = Date.now()
    if (this.#options.idleCloseSeconds <= 0) return
    this.#pushIdleDeadline(this.#options.idleCloseSeconds * 1000)
    // 宿主事件很密（一次回合里几十上百条），重置计时器不必每次都做；
    // 跳过的这几次不影响判定，截止时间是绝对时刻，早到的定时器会自己重排
    if (Date.now() - this.#lastArmAt < 5000) return
    this.#armIdle()
  }

  /** 截止时间只往后推：续期不会被之后的普通活动缩短，普通活动也不会覆盖续期 */
  #pushIdleDeadline(ms) {
    const due = Date.now() + ms
    if (this.#idleDueAt === undefined || due > this.#idleDueAt) this.#idleDueAt = due
  }

  #armIdle() {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
    if (!this.open || this.#options.idleCloseSeconds <= 0 || this.#idleDueAt === undefined) return
    this.#lastArmAt = Date.now()
    const timer = setTimeout(() => { void this.#onIdle() }, Math.max(1000, this.#idleDueAt - Date.now()))
    timer.unref?.()
    this.#idleTimer = timer
  }

  /** 到点但还要等后台任务或在途工具时的复查：只排下一次检查，不动截止时间 */
  #recheckIdle(ms) {
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
    if (!this.open || this.#options.idleCloseSeconds <= 0) return
    const timer = setTimeout(() => { void this.#onIdle() }, Math.max(1000, ms))
    timer.unref?.()
    this.#idleTimer = timer
  }

  /** 距自动注销还有多久；续期只改这里，不改「最近一次使用」 */
  #autoCloseInMs() {
    if (this.#options.idleCloseSeconds <= 0) return 0
    if (this.#idleDueAt !== undefined) return Math.max(0, this.#idleDueAt - Date.now())
    // 还没排过截止时间（刚接管别的对话开的桌面）：按最近一次使用算，与没有续期时一致
    return Math.max(0, this.#options.idleCloseSeconds * 1000 - this.#idleMs())
  }

  /**
   * 宿主活动：回合开始/结束、任何工具调用与结果都算。
   * 这套信号解决「Agent 正在多步任务中途思考、跑验证，桌面却因为用户没有碰而过期」的问题：
   * 只要宿主还在干活，倒计时就被推后；工具在途时到点也不收，见 #onIdle。
   *
   * 只认开启这块桌面的那个会话。同一个宿主里别的 Agent 也在调工具。尤其是排队时
   * 反复查 status。它们的动静如果也算「在用」，持有者的闲置计时永远不到期，
   * 持有者不关闭时，排队者持续等待且无法获得桌面。
   */
  noteHostEvent(sessionId, event) {
    const type = event?.type
    if (type === undefined) return
    if (this.#ownerSession !== undefined && sessionId !== undefined && sessionId !== this.#ownerSession) return
    if (type === 'tool/call') {
      const callId = event.data?.callId ?? event.callId
      if (callId !== undefined) this.#inflight.set(String(callId), Date.now())
    } else if (type === 'tool/result') {
      const callId = event.data?.message?.toolCallId ?? event.message?.toolCallId
      if (callId !== undefined) this.#inflight.delete(String(callId))
    }
    this.#touch()
    // 在途工具变了，牌面静默时的说法也跟着变：正在执行不该显示成「已断开」
    this.#hud?.kick()
  }

  /** 在途工具数：长命令、长验证没有中间事件，靠 tool/call → tool/result 的配对守住 */
  #inflightCount() {
    // 配对可能丢失（工具被中断、事件没写进会话），过老的记录不能把会话钉死
    const staleAfter = Math.max(600000, this.#options.idleCloseSeconds * 4000)
    const now = Date.now()
    for (const [callId, startedAt] of this.#inflight) {
      if (now - startedAt > staleAfter) this.#inflight.delete(callId)
    }
    return this.#inflight.size
  }

  async #onIdle() {
    this.#idleTimer = undefined
    if (!this.open) return
    // 期间又活动过或续过期：截止时间已经推到后面，重新排一次
    if (this.#idleDueAt !== undefined && Date.now() < this.#idleDueAt) {
      this.#armIdle()
      return
    }
    // 后台命令还活着就不注销：杀掉它就等于毁掉别的对话正在跑的任务
    if (this.#execJobs.size > 0) {
      this.#lastActivity = Date.now()
      this.#recheckIdle(60000)
      return
    }
    if (this.#inflightCount() > 0) {
      // 工具还在跑（可能是另一条 bash / 测试），60 秒后再看一次
      this.#recheckIdle(60000)
      return
    }
    await this.#autoClose()
  }

  /**
   * 空闲到点就自动注销。会话是一份真实登录：它占着 Windows 全局唯一的子会话名额，
   * 而且只要活着，远程控制软件连进来就会落到这块桌面上。这不能靠调用方「记得 close」，
   * 所以有后备机制：宿主那边完全没有活动、桌面超过 idleCloseSeconds 未被用户操作，则自动关闭并告警。
   */
  async #autoClose() {
    if (!this.open) return
    this.#ctx.logger?.warn?.(`[pcwork] 会话空闲超过 ${this.#options.idleCloseSeconds}s，自动注销子会话`)
    this.#closingBy = 'idle'
    try {
      await this.closeSession()
    } catch (error) {
      this.#closingBy = undefined
      this.#ctx.logger?.warn?.(`[pcwork] 自动关闭失败：${error.message}`)
    }
  }

  /**
   * 名额预检。租约已经保证同一时刻只有我们在建会话，所以这里只看名额本身是什么状态：
   * 0 就直接建，被占就如实报出去，让调用方决定等、还是换主桌面。
   * @returns {Promise<boolean>} true 表示让侧车在连接前自行注销陈旧会话（工具不可用时的退路）
   */
  async #claimChildSession() {
    const status = await this.#ctl.status()
    if (status === undefined) {
      this.#ctx.logger?.warn?.(`[pcwork] 会话控制工具不可用（${this.#options.sessionCtlPath}），退回侧车自清`)
      return true
    }
    if (!(status.childSessionId > 0)) return false
    if (this.#options.takeOverForeignChildSession) {
      await this.#ctl.logoff({ any: true, waitMs: this.#options.sessionLogoffWaitMs })
      await this.#noteUnreleasedSlot(status.childSessionId)
      return false
    }
    if (status.enumerated === false) await this.#recordGhost(status)
    throw this.#occupiedError(status)
  }

  /**
   * 幽灵残留的现场落盘。这个状态只有重启机器能清，一句「查不见」看不出成因；
   * 把整张会话表与每一项查询的错误码攒起来，以后才有依据找免重启的清理办法。
   * 写不进去就算了。诊断失败不能盖住真正要报的错误。
   */
  async #recordGhost(status) {
    try {
      const diagnose = await this.#ctl.diagnose()
      const record = {
        at: new Date().toISOString(),
        hostId: this.#lease.hostId,
        childSessionId: status.childSessionId,
        status,
        diagnose,
        lease: await this.#lease.snapshot().catch(() => undefined),
      }
      const file = join(this.#options.logDir, 'ghost-sessions.jsonl')
      await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
      this.#ctx.logger?.warn?.(`[pcwork] 子会话名额卡在查不到的会话 ${status.childSessionId} 上，现场记在 ${file}`)
    } catch (error) {
      this.#ctx.logger?.debug?.(`[pcwork] 记不下幽灵残留现场：${error?.message}`)
    }
  }

  /**
   * 名额被占时的错误。两种情况处理方式完全不同，必须分开说：
   * 会话表里查得见是有程序开着会话（等它或者接管），查不见的是注销不掉的残留（只有重启能清）。
   * enumerated 为 null 表示查不了（权限或枚举失败），这时不下判断，按普通占用报。
   */
  #occupiedError(status) {
    const ghost = status.enumerated === false
    const info = status.session ?? {}
    const who = [info.domain, info.user].filter(Boolean).join('\\')
    const message = ghost
      ? `子会话名额卡在会话 ${status.childSessionId} 上：会话表里查不到它，注销调用也清不掉，只有重启机器能恢复`
      : `已有程序占着子会话名额（会话 ${status.childSessionId}`
        + `${who.length > 0 ? `，${who}` : ''}${info.state !== undefined ? `，${info.state}` : ''}）；`
        + '连上去会把它的桌面当成我们的用。等它注销后重试，或改用 desktop:"main" 操作当前主桌面'
    const error = new Error(message)
    error.code = ghost ? 'child_session_ghost' : 'child_session_occupied'
    error.details = {
      session: {
        id: status.childSessionId,
        state: info.state,
        user: info.user,
        domain: info.domain,
      },
      retryAfterMs: this.#options.slotLeaseStaleMs,
    }
    return error
  }

  /**
   * 取租约。其他持有者正用着就按 FIFO 等到期限（默认不等，直接报 desktop_busy）；
   * 心跳过期的要先看名额在谁手上，才决定能不能收回。见 #reclaimStale。
   */
  async #acquireSlot(owner, waitMsOverride) {
    const configured = this.#options.slotWaitMs
    const waitMs = Number.isFinite(waitMsOverride) && waitMsOverride > 0 ? Math.round(waitMsOverride) : configured
    for (let round = 0; ; round += 1) {
      try {
        const held = await this.#lease.take({
          owner,
          ownerName: this.#ownerName,
          hostSessionId: this.#ownerSession,
          waitMs,
        })
        this.#slot = { token: held.token, sessionId: 0 }
        this.#slotLost = undefined
        this.#startHeartbeat()
        return
      } catch (error) {
        // 只对「心跳过期」重试一次：收回之后立刻再抢，抢不到就是真被其他持有者抢走了
        if (error?.code !== 'desktop_busy' || error.details?.stale !== true || round > 0) throw error
        if (!(await this.#reclaimStale(error))) throw error
      }
    }
  }

  /**
   * 心跳过期不等于可以夺：持有者可能只是卡住，或者在跑一条三分钟的命令。
   * 判据是名额在谁手上。只有「名额是空的」或「名额上正是它自己那个已经死掉的会话」才收，
   * 其余一律不夺，把证据交给调用方。
   * @returns {Promise<boolean>} true 表示已收回，可以重试取租约
   */
  async #reclaimStale(error) {
    const holder = error.details?.holder
    if (holder?.token === undefined) return false
    const alive = await hostAliveExact(holder.hostId, holder.alivePipe)
    const status = await this.#ctl.status()
    const slotId = status?.childSessionId ?? 0
    const verdict = judgeStaleClaim({ holder, alive, slotId })
    if (verdict === 'empty') {
      // 名额是空的：表里只留了个空壳，谁都可以清
      await this.#lease.reclaim({ token: holder.token })
      this.#ctx.logger?.warn?.(`[pcwork] 清掉 ${holder.owner} 留下的空租约：名额是空的`)
      return true
    }
    if (verdict === 'zombie') {
      await this.#ctl.logoff({ expect: slotId, waitMs: this.#options.sessionLogoffWaitMs })
      await this.#lease.reclaim({ token: holder.token })
      this.#ctx.logger?.warn?.(`[pcwork] 收回 ${holder.owner} 崩溃后留下的会话 ${slotId}`)
      return true
    }
    this.#ctx.logger?.warn?.(
      `[pcwork] 名额 ${slotId} 被 ${holder.owner}（${holder.hostId}）占着：`
      + `${alive === false ? '它的进程已经不在，但会话号对不上' : '它的进程还活着'}，不夺`,
    )
    return false
  }

  #startHeartbeat() {
    this.#stopHeartbeat()
    const period = Math.max(1000, this.#options.slotHeartbeatMs)
    const timer = setInterval(() => { void this.#beat() }, period)
    // 定时器不该把宿主钉住
    timer.unref?.()
    this.#slotTimer = timer
  }

  #stopHeartbeat() {
    if (this.#slotTimer !== undefined) clearInterval(this.#slotTimer)
    this.#slotTimer = undefined
  }

  /** 续租。被驳回说明桌子已经不属于我们了：停手并记下原因，后续动作一律拒绝 */
  async #beat() {
    const token = this.#slot.token
    if (token === undefined) return
    // 同时把「我这边还有多久自动释放」写入租约：等待中的用户据此决定是否继续等待
    const etaMs = this.#options.idleCloseSeconds > 0
      ? this.#autoCloseInMs()
      : undefined
    try {
      await this.#lease.touch({
        token,
        owner: this.#owner,
        etaMs,
        yieldMs: this.#options.slotYieldIdleSeconds > 0 ? this.#options.slotYieldIdleSeconds * 1000 : undefined,
      })
    } catch (error) {
      if (error?.code !== 'desktop_lost' && error?.code !== 'desktop_reopened') {
        // 写盘撞上并发读写：下一拍再试，别据此判定丢租约
        this.#ctx.logger?.debug?.(`[pcwork] 续租没写成（${error?.code ?? error?.message}），下一拍重试`)
        return
      }
      this.#stopHeartbeat()
      this.#slotLost = { code: error.code, message: error.message, details: error.details }
      this.#ctx.logger?.warn?.(`[pcwork] 桌面租约丢了：${error.message}`)
      return
    }
    await this.#yieldIfWanted()
  }

  /**
   * 有用户排队、而这块桌面已经闲置够久，就提前放掉。
   * 任务级独占的代价是「持有者不 close 时，其他调用方会持续等待」，而自动关闭的后备机制是十五分钟。
   * 排队的用户等不起这个数。手上有工具在跑时不让位：命令跑着的时候没有新事件，闲置时间照涨。
   */
  async #yieldIfWanted() {
    if (!this.open || this.#closing || this.#yielding) return
    const thresholdMs = this.#options.slotYieldIdleSeconds * 1000
    if (!(thresholdMs > 0)) return
    if (this.#idleMs() < thresholdMs) return
    let waiting = 0
    try {
      waiting = (await this.#lease.snapshot()).waiting
    } catch (error) {
      this.#ctx.logger?.debug?.(`[pcwork] 看不到等待用户数：${error?.message}`)
      return
    }
    waiting += this.#waiters.length
    if (!shouldYield({
      idleMs: this.#idleMs(),
      waiting,
      open: this.open,
      thresholdMs,
      inflight: this.#inflightCount(),
    })) return
    this.#yielding = true
    try {
      this.#ctx.logger?.warn?.(
        `[pcwork] 有 ${waiting} 个 Agent 在等这块桌面，本会话已闲置 ${Math.round(this.#idleMs() / 1000)}s，提前释放`,
      )
      await this.#autoClose()
    } finally {
      this.#yielding = false
    }
  }

  #idleMs() {
    return this.#lastActivity === 0 ? 0 : Date.now() - this.#lastActivity
  }

  async #releaseSlot(closedBy = 'agent') {
    this.#stopHeartbeat()
    const token = this.#slot.token
    this.#slot = { token: undefined, sessionId: 0 }
    if (token === undefined) return
    await this.#lease.release({ token, closedBy }).catch((error) => {
      this.#ctx.logger?.warn?.(`[pcwork] 租约没放掉：${error.message}`)
    })
  }

  /**
   * 注销之后名额未必真回到 0。子会话的登记表会留下注销不掉的残留：logoff 报
   * `loggedOff:false win32Error:2`，qwinsta 与 WTSEnumerateSessions 都看不到它，
   * Restart-Service TermService 也清不掉，只有重启能清（实测累计到三个残留）。
   * 这种状态下继续连会卡住，所以先记下来，失败时把它写进错误里。
   */
  async #noteUnreleasedSlot(previousId) {
    const status = await this.#ctl.status()
    if (status === undefined || !(status.childSessionId > 0)) return
    this.#slotStale = { previousId, remaining: status.childSessionId }
    this.#ctx.logger?.warn?.(
      `[pcwork] 子会话名额没释放：注销 ${previousId} 之后仍是 ${status.childSessionId}，`
      + '注销调用对残留会话无效，只有重启机器能清（TermService 重启也清不掉）',
    )
  }

  /** 注销「这次会话」占用的名额：只认自己记下的会话号，绝不误伤其他 Agent 的会话 */
  async #logoffChildSession(sessionId) {
    if (this.#options.keepSessionWhenClosed) return
    let expect = sessionId
    if (!(expect > 0)) expect = this.#slot.sessionId
    // 侧车没走到回报会话号那一步：租约里记的号也只能是「我们自己的」才认
    if (!(expect > 0)) {
      const holder = await this.#lease.snapshot().then((snap) => snap.holder, () => undefined)
      if (holder?.token !== undefined && holder.token === this.#slot.token) expect = holder.sessionId
    }
    if (!(expect > 0)) return
    const reply = await this.#ctl.logoff({ expect, waitMs: this.#options.sessionLogoffWaitMs })
    if (reply === undefined) {
      this.#ctx.logger?.warn?.('[pcwork] 会话控制工具不可用，子会话名额可能仍被占用')
      return
    }
    if (reply.skipped === true) {
      // 名额已经是 0：侧车退出时自己注销过了，这是正常收尾，不该报 warn
      const remaining = reply.childSessionId
      if (remaining === 0) {
        this.#ctx.logger?.debug?.(`[pcwork] 子会话 ${expect} 已经不在，无需注销`)
        return
      }
      this.#ctx.logger?.warn?.(`[pcwork] 子会话名额已不是 ${expect}（现在是 ${remaining}），跳过注销`)
      return
    }
    if (reply.loggedOff === false) {
      this.#ctx.logger?.warn?.(
        `[pcwork] 子会话 ${expect} 注销未生效（logoffCall=${reply.logoffCall} `
        + `win32=${reply.win32Error} 残留=${reply.remaining}）：这种残留只有重启机器能清`,
      )
    }
  }

  /** 暂存目录被别的会话清掉时补搬一次，返回是否换了目录。 */
  #ensureStaged() {
    const next = ensureStaged(this.#options, (message) => this.#ctx.logger?.info?.(`[pcwork] ${message}`))
    if (next === this.#options) return false
    this.#options = next
    return true
  }

  /**
   * 开桌面前能问的那句：先看安装是否齐全，再看名额、开关、幽灵残留。
   * 结果按 60 秒缓存，面板轮询不会每次去起进程问启动器。
   * @param {{fresh?: boolean}} [options] 安装后强制刷新
   */
  async setup(options = {}) {
    const restaged = this.#ensureStaged()
    const now = Date.now()
    if (!restaged && options.fresh !== true && this.#readiness !== undefined && now - this.#readinessAt < 60000) {
      return this.#readiness
    }
    const checks = {
      binaries: await checkBinaries(this.#options),
      credential: await checkCredential(this.#options),
      launcher: await checkLauncher(this.#options),
      childSession: await checkChildSession(this.#ctl),
      frameRate: await checkFrameRate(),
    }
    // 名额在自己开的会话上时算已打开，别报成被占
    this.#readiness = describeReadiness(checks, { currentSessionId: this.#sidecar?.sessionId })
    this.#readinessAt = now
    return this.#readiness
  }

  /**
   * 安装启动器并开启子会话开关；返回安装后的实测结论。
   * @param {{frameRateBoost?: boolean}} [options] 是否同时把远程会话帧率上限提到 60fps
   */
  async install(options = {}) {
    const result = await runInstall(this.#options, this.#ctl, { frameRateBoost: options.frameRateBoost === true })
    this.#readiness = undefined
    const setup = await this.setup({ fresh: true })
    return { ...setup, ...result }
  }

  /**
   * 设置页卸载启动器服务：可逆地停掉当前运行资源，不销毁 SessionManager 本身。
   * 卸载时不看 keep 开关；随后点「安装」或再开桌面时对象仍能继续使用。
   */
  async uninstallLauncher(options = {}, deps = {}) {
    const removeData = options.removeData === true
    const warnings = []
    const snap = await this.#lease.snapshot().catch(() => undefined)
    const holder = snap?.holder ?? null
    const holderAlive = holder !== null && snap?.holderAlive !== false
    const ownLease = holder !== null && this.#slot.token !== undefined && holder.token === this.#slot.token
    if (holderAlive && !ownLease) {
      const error = new Error('独立桌面正被其他会话占用，请先关闭那个桌面再卸载启动器服务')
      error.code = 'desktop_busy'
      error.details = {
        holder: {
          owner: holder.owner,
          ownerName: holder.ownerName,
          hostSessionId: holder.hostSessionId,
          sessionId: holder.sessionId ?? 0,
        },
      }
      throw error
    }

    const keepSessionWhenClosed = this.#options.keepSessionWhenClosed
    this.#options = { ...this.#options, keepSessionWhenClosed: false }
    try {
      if (this.open) {
        await this.closeSession().catch((error) => { warnings.push(`关闭独立桌面收尾失败：${error.message}`) })
      } else if (holder !== null) {
        await this.closeSession(undefined, { force: true }).catch((error) => { warnings.push(`清理残留租约失败：${error.message}`) })
      }
    } finally {
      this.#options = { ...this.#options, keepSessionWhenClosed }
    }

    if (this.#secure !== undefined) {
      const secure = this.#secure
      this.#secure = undefined
      await secure.dispose().catch((error) => { warnings.push(`关闭安全桌面连接失败：${error.message}`) })
    }
    await this.#mainBackend.shutdownElevated().catch((error) => { warnings.push(`关闭提权代理失败：${error.message}`) })

    const uninstall = await (deps.runUninstall ?? runUninstall)({ ...this.#options, removeData }, deps.uninstallDeps ?? {})
    await this.#removeRunValue(true)
    await this.#removeLogonTask(this.#helperId ? this.#logonTaskArtifacts(this.#helperId) : undefined, true)
    uninstall.warnings = [...warnings, ...(uninstall.warnings ?? [])]
    this.#readiness = undefined
    const refreshSetup = deps.refreshSetup ?? (() => this.setup({ fresh: true }))
    const setup = await refreshSetup()
    return { ...setup, uninstall }
  }

  /** 拉起凭据收集脚本；返回脚本输出与刷新后的 setup。 */
  async credential() {
    const result = await runCredential(this.#options)
    this.#readiness = undefined
    const setup = await this.setup({ fresh: true })
    return { ...setup, ...result }
  }

  /** 凭据通道：设置页的密码输入只在 DPAPI 通道下出现 */
  get credentialMode() {
    return this.#options.passwordMode
  }

  /**
   * 保存设置页输入的密码：写成 DPAPI 密文，随后重新预检。
   * 明文只穿过这一次调用，不进 profile、不回包、不落日志。
   * @param {string} password 明文密码
   */
  async saveCredential(password) {
    const result = await writeCredential(this.#options, password)
    this.#readiness = undefined
    const setup = await this.setup({ fresh: true })
    return { ...setup, ...result }
  }

  /** 预览页地址：宿主 origin 加预览路由，宿主 HTTP 还没起来时只有路径 */
  previewPageUrl() {
    return `${this.#origin() ?? ''}${this.#options.previewRoute}/?k=${this.#previewKey}`
  }

  /** 面板拼安全桌面地址时要带上的本地凭据 */
  get previewKey() {
    return this.#previewKey
  }

  /**
   * 租约快照转成面板和工具都读得懂的归属描述。
   * `mine` 说明这块桌面是不是本进程持有的。同宿主的另一个对话拿桌面时走的是同一份租约，
   * 只能靠 `hostSessionId` 分辨是哪个对话；跨宿主则连 `mine` 都是 false。
   * `ownedByMe` 按调用方 actor 与 #assertOwner 同一口径判定，未传 actor 时退回 mine。
   */
  async #slotView(actor) {
    const snapshot = await this.#lease.snapshot()
    const holder = snapshot.holder
    const mine = holder !== null && holder.hostId === this.#lease.hostId
    const ownership = holder === null ? undefined : judgeDesktopOwner({ owner: holder.owner, actor })
    const ownedByMe = holder === null
      ? false
      : actor === undefined
        ? mine
        : ownership === 'allow' || ownership === 'adopt'
    const waitingFor = [...snapshot.queue.map((entry) => entry.owner), ...this.#waiters]
    const hostSessionId = holder?.hostSessionId
    // 标题只有持有者所在宿主取得出，跨宿主时面板只知道会话号
    const hostSessionTitle = hostSessionId === undefined ? undefined : this.#sessionTitle(hostSessionId)
    return {
      ...(holder === null ? {} : {
        owner: holder.owner,
        ...(holder.ownerName === undefined ? {} : { ownerName: holder.ownerName }),
        hostId: holder.hostId,
        ...(hostSessionId === undefined ? {} : { hostSessionId }),
        ...(hostSessionTitle === undefined ? {} : { hostSessionTitle }),
        state: holder.state,
        sessionId: holder.sessionId,
        ageMs: snapshot.ageMs,
        // 跨机器时判断不出持有者还在不在，这时不给结论
        ...(snapshot.holderAlive === null ? {} : { alive: snapshot.holderAlive }),
      }),
      mine,
      ownedByMe,
      waiting: waitingFor.length,
      waitingFor,
      // 令牌只给持有者自己：别的对话获取到也没用，泄漏出去反而能冒充续租
      ...(mine ? { token: holder.token } : {}),
      ...(snapshot.lastClose === null ? {} : { lastClose: snapshot.lastClose }),
    }
  }

  /**
   * @param {{touch?: boolean, actor?: string}} [options] 面板轮询传 `touch: false`；
   *   `actor` 给了但不是持有者时也不记这一次为「使用」。别的 Agent 查状态不能把
   *   持有者的闲置倒计时续上，否则让位永远等不到
   */
  async status(options = {}) {
    // 归属对没有本地会话的宿主同样有用：另一个对话的桌面开着时，
    // 这块面板要显示的是「被谁占着」，而不是一句「未打开」
    const slot = await this.#slotView(options.actor)
    if (!this.open) {
      return {
        open: false,
        previewRoute: this.#options.previewRoute,
        previewAspect: this.#options.previewAspect ?? 'auto',
        streamTransport: this.#options.streamTransport ?? 'auto',
        desktop: this.#desktop,
        stream: { alive: false, settings: this.#effectiveStreamSettings() },
        slot,
        ...(this.#closedBy === undefined ? {} : { closedBy: this.#closedBy }),
        ...(this.#slotLost === undefined ? {} : { slotLost: this.#slotLost }),
      }
    }
    // 先量出「这次调用之前」闲置了多久、离自动注销还剩多久，再把自己算作一次使用；
    // 续期后的剩余时间要按调用前的截止时刻报，不然每次 status 都显示成一个完整窗口
    const idleMs = this.#lastActivity === 0 ? 0 : Date.now() - this.#lastActivity
    const autoCloseInMs = this.#autoCloseInMs()
    const byOwner = options.actor === undefined || options.actor === this.#owner
    if (options.touch !== false && byOwner) this.#touch()
    await this.#ensureHelper()
    let sidecarStatus
    try { sidecarStatus = await this.#sidecar.status() } catch (error) {
      sidecarStatus = { error: error.message }
    }
    // 侧车的 status 回包没有令牌级别：identity 事件才知道。把它并进 status 回包，
    // 面板和 e2e 才能直接看出「这条侧车是不是 Medium」。非 Medium 注定建不出传输。
    if (this.#sidecar.il !== undefined) sidecarStatus = { ...sidecarStatus, il: this.#sidecar.il }
    // 子会话按控制台主显示器的当前模式开；配置写 0 时由侧车决定，以它回报的尺寸为准
    if (sidecarStatus.desktopWidth > 0 && sidecarStatus.desktopHeight > 0) {
      this.#desktop = { width: sidecarStatus.desktopWidth, height: sidecarStatus.desktopHeight }
      this.#syncViewer()
    }
    const result = {
      open: true,
      sessionId: this.#sidecar.sessionId,
      helperId: this.#helperId,
      previewUrl: this.previewPageUrl(),
      sidecar: sidecarStatus,
      previewAspect: this.#options.previewAspect ?? 'auto',
      streamTransport: this.#options.streamTransport ?? 'auto',
      desktop: this.#desktop,
      stream: {
        ...(this.#stream?.stats() ?? { alive: false, ...(this.#streamError === undefined ? {} : { error: this.#streamError }) }),
        settings: this.#effectiveStreamSettings(),
      },
      idleSeconds: Math.floor(idleMs / 1000),
      autoCloseInMs,
      // 面板据此看出这块桌面归谁、谁在等，以及归属什么时候掉过
      slot,
      // 牌面推不上去时，这里能看出心跳还在跑、卡了多久
      hud: this.#hud?.stats() ?? { running: false },
      // 收尾期间 helper 端点已断、流已停，不说明的话看起来和崩溃残留一模一样
      ...(this.#closing ? { closing: true } : {}),
      ...(this.#slotLost === undefined ? {} : { slotLost: this.#slotLost }),
    }
    // 窗口模式下 Agent 只能请求用户开窗；面板靠这个字段把入口标出来
    if (this.#viewerRequestAt !== undefined) {
      if (Date.now() - this.#viewerRequestAt < VIEWER_REQUEST_TTL_MS) result.viewerRequest = { at: this.#viewerRequestAt }
      else this.#clearViewerRequest()
    }
    if (this.#helper?.connected) {
      try { result.helper = await this.#helper.request('info') } catch (error) { result.helperError = error.message }
    } else if (this.#helperError !== undefined) {
      result.helperError = this.#helperError
    }
    return result
  }

  /**
   * 惰性接取：子会话登录到 shell 起来可能比 open 的等待窗口更晚，
   * 所以每次调用前都再试一次，接上就清掉之前的错误。
   */
  async #ensureHelper() {
    if (this.#helper?.connected) return this.#helper
    if (this.#helperId === undefined) return undefined
    this.#helperPending ??= this.#recoverHelper().finally(() => { this.#helperPending = undefined })
    return await this.#helperPending
  }

  /** 接不上就再投一次：open 那次投递可能撞上登录没完，之后每次工具调用都值得补投 */
  async #recoverHelper() {
    const helper = await this.#connectHelper()
    if (helper !== undefined || this.#helperSpawned || !this.open || this.#closing) return helper
    if (Date.now() < this.#helperRetryAt) return undefined
    this.#helperRetryAt = Date.now() + HELPER_RETRY_GAP_MS
    const spawned = await this.#spawnHelper(this.#slot?.sessionId, this.#helperId, 0)
    if (spawned === undefined) return undefined
    return await this.#connectHelper()
  }

  async #connectHelper(adoptTimeoutMs = this.#options.helperAdoptTimeoutMs) {
    // 宿主测试里没有真实 helper，用工厂换掉客户端；生产路径走缺省实现
    const create = this.#options.helperClient ?? ((options) => new HelperClient(options))
    const helper = create(this.#options)
    try {
      const endpoint = await this.#readHelperEndpoint()
      if (endpoint === undefined) throw new Error('helper 还没登记端点')
      await helper.open(endpoint, adoptTimeoutMs)
      this.#helper = helper
      this.#helperError = undefined
      this.#startHud()
      return helper
    } catch (error) {
      helper.close()
      this.#helperError = error.message
      return undefined
    }
  }

  /**
   * 状态牌的心跳：牌面自己按秒走表，这里只负责每 3 秒校一次钟。
   * 推不上去继续重试：停表之后没有任何路径能把它叫回来，牌面会一直停在「已断开」。
   */
  #startHud() {
    if (!this.#options.sessionHud) return
    if (this.#hud !== undefined || !this.open) return
    this.#hud = createHud({
      push: () => this.#pushHud(),
      intervalMs: HUD_PUSH_INTERVAL_MS,
      logger: this.#ctx.logger,
    })
  }

  #stopHud() {
    this.#hud?.stop()
    this.#hud = undefined
  }

  async #pushHud() {
    const helper = this.#helper
    if (!this.open || this.#closing || helper?.connected !== true) return 'skip'
    // 会话刚开时「上次活动」还停在开会话之前，空闲会比已开时长还长；夹一下，牌面上两行才对得上
    const ageMs = this.#openedAt === 0 ? 0 : Date.now() - this.#openedAt
    const sinceActive = this.#lastActivity === 0 ? 0 : Date.now() - this.#lastActivity
    const idleMs = Math.min(sinceActive, ageMs)
    const autoClose = this.#options.idleCloseSeconds > 0
    let waiting = this.#waiters.length
    try { waiting += (await this.#lease.snapshot()).queue.length } catch { /* 租约文件坏了不该挡住牌子 */ }
    const reply = await helper.request('hud', {
      owner: this.#owner,
      ageMs,
      idleMs,
      autoClose,
      closeInMs: autoClose ? this.#autoCloseInMs() : 0,
      waiting,
      closing: false,
      busy: this.#inflightCount() > 0,
      control: this.#desktopControl().holder === 'user' ? 'user' : 'agent',
    }, 2000)
    if (reply.closeRequested === true) await this.#closeFromBadge(helper)
    return 'ok'
  }

  /**
   * 控制权切换时立刻通知独立桌面的指针覆盖层：用户接管冻结淡出，交还后恢复跟随。
   * 覆盖层只做展示，请求失败不影响输入与交接。
   */
  #syncPointerControl() {
    const helper = this.#helper
    if (helper?.connected !== true) return
    const control = this.#desktopControl().holder === 'user' ? 'user' : 'agent'
    helper.request('pointer', { control }, 1000).catch((error) => {
      this.#ctx.logger?.debug?.(`[pcwork] 指针覆盖层控制同步失败：${error.message}`)
    })
  }

  /**
   * 用户在独立桌面里点了「确认关闭」：先回一句话把牌子切成关闭态，
   * 再走与面板 close 同一条收尾路径。让 helper 自己注销会留下没有用户收的登录项与名额。
   */
  async #closeFromBadge(helper) {
    if (this.#hudClosePending || this.#closing) return
    this.#hudClosePending = true
    this.#ctx.logger?.warn?.(`[pcwork] 用户在独立桌面里关闭会话（owner=${this.#owner}）`)
    try {
      await helper.request('hud', {
        owner: this.#owner, ageMs: 0, idleMs: 0, autoClose: false, closeInMs: 0, waiting: 0, closing: true,
      }, 500)
    } catch { /* 状态牌未回话不影响关闭：随后关闭管道，6 秒后备超时 */ }
    this.#stopHud()
    this.#closingBy = 'user'
    try {
      await this.closeSession()
      // 关完了才认这笔账：中途失败时会话还在，避免后续调用误以为会话已不存在
      this.#closedBy = 'user'
    } catch (error) {
      this.#hudClosePending = false
      this.#closingBy = undefined
      this.#ctx.logger?.warn?.(`[pcwork] 牌子发起的关闭失败：${error.message}`)
    }
  }

  /** 断言 helper 可用：所有输入与截取画面都靠它 */
  async #requireHelper() {
    const helper = await this.#ensureHelper()
    if (helper !== undefined) return helper
    const error = new Error(this.#closedMessage(`会话内 helper 未连接：${this.#helperError ?? 'unknown'}`))
    error.code = this.#closedBy === 'user' ? 'session_closed' : 'helper_unavailable'
    throw error
  }

  /** 取 helper 自报的会话号并确认目标是子会话：投递动作前共用这一道检查。 */
  async #helperSession(action) {
    const helper = await this.#requireHelper()
    const info = await helper.request('info')
    const session = Number(info.session)
    if (!Number.isFinite(session) || session < 0) {
      const error = new Error(`helper 没报出会话号：${JSON.stringify(info)}`)
      error.code = 'launcher_session_unknown'
      throw error
    }
    await this.#assertChildSession(session, action)
    return { helper, info, session }
  }

  /**
   * 接管页画真实光标用：helper 报当前光标位图、热点和可见性。
   * 没连上 helper 或查询失败就回 null，页面退回自绘箭头，不把接管页拖住。
   */
  async #cursorShape() {
    if (this.#helper?.connected !== true) return null
    let reply
    try {
      reply = await this.#helper.request('cursor', {}, CURSOR_SHAPE_TIMEOUT_MS)
    } catch {
      return null
    }
    // 桌面把光标藏起来时回 null：接管页保留上一个形状，指针位置仍然看得见
    if (reply.visible !== true) return null
    if (typeof reply.image !== 'string' || reply.image.length === 0) return null
    return {
      hash: String(reply.hash ?? ''),
      hotspotX: Number(reply.hotspotX) || 0,
      hotspotY: Number(reply.hotspotY) || 0,
      width: Number(reply.width) || 0,
      height: Number(reply.height) || 0,
      image: reply.image,
    }
  }

  /**
   * 原生观看端摆本机输入法的组合窗与候选窗用：helper 报独立桌面焦点窗口的光标矩形（桌面像素）。
   * 没连上 helper 或查询失败就回 null，观看端保留上一次的位置。
   */
  async #caret() {
    if (this.#helper?.connected !== true) return null
    let reply
    try {
      reply = await this.#helper.request('caret', {}, CARET_TIMEOUT_MS)
    } catch {
      return null
    }
    if (reply.hasCaret !== true) return null
    const x = Number(reply.x)
    const y = Number(reply.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return {
      x,
      y,
      width: Number(reply.width) || 0,
      height: Number(reply.height) || 0,
    }
  }

  /**
   * 会话已经不在了，跟调用方说清是不是用户关的：这决定它该重新 open，还是该怀疑 helper 掉线。
   * 记住这次是用户在牌子上做的两步确认。「桌面没了」和「helper 掉线」是两件事。
   */
  #closedMessage(fallback) {
    if (this.#closedBy !== 'user') return fallback
    return '这块独立桌面已经被用户关闭（在状态牌上确认过）：程序都随会话注销了，要继续操作先 pcwork_session open'
  }
  /**
   * Medium 完整性 helper。Low 的 helper 只能枚举到窗口存在，看不到 Medium 窗口的
   * UIA 细节（EnumWindows 有，但 pid / class 全空：UIPI 在过滤）。要读打包应用，
   * 必须让启动器服务把同一份 helper 以 Medium 种进同一个会话，并连它自己的管道。
   */
  async #ensureUiHelper() {
    if (this.#mediumHelper?.connected) return this.#mediumHelper
    if (this.#helperId === undefined) return undefined
    // 同一个会话只该有一个 Medium helper：并发调用共用同一次启动过程
    this.#uiHelperPending ??= this.#spawnUiHelper().finally(() => { this.#uiHelperPending = undefined })
    return await this.#uiHelperPending
  }

  async #spawnUiHelper() {
    if (!(await this.#launcherAvailable())) {
      const error = new Error(launcherUnavailableMessage(this.#launcherError, await launcherStatus()))
      error.code = 'launcher_not_installed'
      throw error
    }
    const mediumId = newHelperId()
    const argv = helperArgv(this.#options, mediumId, this.#options.helperMediumEndpointFile)
    // Medium helper 和会话 helper 在同一块桌面上：再来一块牌就完全叠住了
    argv.push('--badge', '0')
    // 旧登记文件留着会被当成这一次的 Medium helper
    await rm(this.#options.helperMediumEndpointFile, { force: true }).catch(() => {})
    await this.#spawnViaLauncher(argv[0], argv.slice(1).map(quoteArg).join(' '), 'medium')
    const client = new HelperClient(this.#options)
    const deadline = Date.now() + 10000
    let lastError
    while (Date.now() < deadline) {
      try {
        const endpoint = await this.#readHelperEndpoint(this.#options.helperMediumEndpointFile)
        if (endpoint === undefined || endpoint.id !== mediumId) throw new Error('Medium helper 还没登记端点')
        await client.open(endpoint, this.#options.helperAdoptTimeoutMs)
        this.#mediumHelper = client
        this.#helperMediumError = undefined
        this.#helperIdMedium = mediumId
        return client
      } catch (error) {
        lastError = error
        client.close()
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    this.#helperMediumError = lastError?.message
    const error = new Error(`Medium helper 没接上：${lastError?.message ?? 'timeout'}`)
    error.code = 'ui_helper_not_ready'
    throw error
  }

  /** 选哪条 UIA 通道：照 params.via；auto 时用本次会话已经验证过的那条。 */
  async #uiHelperFor(params = {}) {
    if (params.via === 'medium') return { helper: await this.#ensureUiHelper(), via: 'medium' }
    if (params.via === 'low') return { helper: await this.#requireHelper(), via: 'low' }
    if (this.#preferMediumUi) return { helper: await this.#ensureUiHelper(), via: 'medium' }
    return { helper: await this.#requireHelper(), via: 'low' }
  }


  /**
   * 显式续期：把自动注销推到至少 seconds 秒之后。只有确实要跨过空闲窗口继续用时才调用，
   * 用完仍然立刻 close。只推不缩：之后的普通活动同样只往后推，不会覆盖本次续期。
   * 续期不改让位规则：有别的 Agent 在排队、本会话闲置超过 slotYieldIdleSeconds 时仍然让位。
   * @param {number} [seconds] 续期秒数，缺省等于 idleCloseSeconds
   * @param {string} [actor] 发起方；别的对话的桌面不能续，续了就是替它占着名额
   * @returns {{renewed: boolean, seconds: number, autoCloseInMs: number, reason?: string}}
   */
  renew(seconds, actor) {
    if (!this.open) {
      const error = new Error(this.#closedMessage('会话未打开：没有可续期的桌面，先 open'))
      error.code = 'session_closed'
      throw error
    }
    if (this.#closing) {
      const error = new Error('桌面正在关闭：续期没有意义，等它关完再 open')
      error.code = 'desktop_closing'
      throw error
    }
    this.#assertOwner(actor, '续期')
    if (this.#options.idleCloseSeconds <= 0) {
      return { renewed: false, seconds: 0, autoCloseInMs: 0, reason: 'idle_close_disabled' }
    }
    const limit = this.#options.idleRenewMaxSeconds
    const requested = seconds === undefined ? this.#options.idleCloseSeconds : Math.round(Number(seconds))
    if (!Number.isFinite(requested) || requested <= 0) {
      const error = new Error('续期需要正数秒数：例如 seconds: 1800')
      error.code = 'invalid_seconds'
      throw error
    }
    if (requested > limit) {
      const error = new Error(`单次续期最长 ${limit} 秒：更长的等待请分次续期，用完立刻 close`)
      error.code = 'idle_renew_too_long'
      error.details = { requested, limit }
      throw error
    }
    this.#pushIdleDeadline(requested * 1000)
    this.#armIdle()
    this.#hud?.kick()
    return { renewed: true, seconds: requested, autoCloseInMs: this.#autoCloseInMs() }
  }

  /**
   * 调整独立桌面的分辨率。桌面分辨率是会话属性，改完预览、快照、helper 的坐标面都跟着变，
   * 所以这里同时更新本地记录，后续 status 与输入校验用新尺寸。
   */
  async resize(width, height, scale = 100, actor, identity = {}) {
    this.#assertOwner(actor, '改分辨率', identity)
    this.#touch()
    const sidecar = this.#sidecar
    if (sidecar === undefined) {
      const error = new Error(this.#closedMessage('会话未打开：先 open'))
      error.code = 'session_closed'
      throw error
    }
    const result = await sidecar.resize(width, height, scale)
    // 桌面尺寸变了：所有窗口的矩形与截图几何都跟着变，旧观测号一并作废
    this.#invalidateWindows()
    this.#bumpObservation()
    // 这次请求也算「下次开浏览器窗口按它取尺寸」的依据，见 browserLaunchArgs 的调用点
    this.#desktopRequest = { width: Math.max(0, Math.round(width) || 0), height: Math.max(0, Math.round(height) || 0) }
    if (result?.width > 0 && result?.height > 0) {
      this.#desktop = { width: result.width, height: result.height }
      this.#syncViewer()
    }
    // WGC 捕获在启动时就锁定了尺寸，桌面变了必须换一个流进程重新捕获
    await this.#restartStream(sidecar.sessionId)
    return { ...result, channel: 'sidecar', desktop: this.#desktop, helper: this.#helper?.connected ? await this.#helper.request('info') : undefined }
  }

  /**
   * 抓当前画面：安全桌面优先取桥里的帧，其余由 captureSessionShot 在两条通道间挑。
   */
  async snapshot(params = {}) {
    this.#touch()
    // UAC 同意窗口在安全桌面上，普通抓屏只能获取到一块空画面：优先取桥里的帧
    try {
      const shot = await this.#secureService().shot()
      if (shot !== null) {
        const cropped = params.rect !== undefined || params.maxDimension !== undefined
          ? { ...shot, cropSkipped: 'secure' }
          : shot
        this.#recordShot(cropped)
        return { ...cropped, sessionId: this.#sidecar?.sessionId, channel: 'secure', observationId: this.#observe() }
      }
    } catch (error) {
      this.#ctx.logger?.warn?.(`[pcwork] 安全桌面抓帧失败：${error.message}`)
    }
    const sidecar = this.#sidecar
    if (sidecar === undefined) {
      const error = new Error('独立桌面没有打开：先打开桌面再截取画面')
      error.code = 'session_closed'
      throw error
    }
    const helper = this.#helper
    const hwnd = Number(params.hwnd)
    const shot = await captureSessionShot({
      helper: helper?.connected === true
        ? { request: (cmd, extra, timeoutMs) => helper.request(cmd, extra, timeoutMs) }
        : undefined,
      sidecar,
      dir: this.#options.snapshotDir,
      log: (message) => this.#ctx.logger?.warn?.(`[pcwork] ${message}`),
      hwnd: Number.isFinite(hwnd) && hwnd > 0 ? Math.round(hwnd) : undefined,
    })
    const cropped = await this.#cropShot(shot, params)
    this.#recordShot(cropped)
    return { ...cropped, sessionId: sidecar.sessionId, observationId: this.#observe() }
  }

  /** 记下这份画面覆盖的区域，相对坐标按它换算；观测号与它一起记，换过就判 stale_snapshot。 */
  #recordShot(cropped) {
    // 每张新截图独占一个观测号：两次截图之间即使没做输入，裁剪区域也可能变了
    this.#bumpObservation()
    this.#shot = { observation: this.#observe(), region: regionOfShot(cropped) }
  }

  /** 只截一块或缩到长边上限；没给这两个参数时不碰图片。 */
  async #cropShot(shot, params) {
    const result = await cropSnapshot(shot.path, {
      rect: params.rect,
      maxDimension: params.maxDimension,
      timeoutMs: this.#options.commandTimeoutMs,
    })
    if (result === undefined) return shot
    const origin = Array.isArray(shot.origin) ? shot.origin : undefined
    const adjustedOrigin = origin === undefined
      ? undefined
      : result.crop === undefined
        ? origin
        : [origin[0] + result.crop[0], origin[1] + result.crop[1]]
    return {
      ...shot,
      width: result.width,
      height: result.height,
      imageScale: result.imageScale,
      ...(adjustedOrigin === undefined ? {} : { origin: adjustedOrigin }),
      ...(result.crop === undefined ? {} : { crop: result.crop }),
    }
  }

  /**
   * 在子会话里执行一条命令行，把结果当文本带回来。
   * 这是把「有接口的程序」从像素通道里摘出来的通用杠杆：UIA、PowerShell、CLI 都走这里，
   * 一次调用取回结果，不用「截取画面 → 换算坐标 → 点击」三个回合。
   */
  async exec(params, actor, identity = {}) {
    this.#assertOwner(actor, '命令', identity)
    this.#touch()
    // 命令可能启动窗口或抢焦点：用户正在画面里操作时先不让 Agent 操作
    const controlViewer = this.#viewerFor('virtual', 'desktop')
    if (controlViewer?.inputOnly === true && controlViewer.control?.holder === 'user') {
      return this.#execEmptyResult(params, {
        exitCode: 1,
        kind: 'terminal',
        note: '这块桌面正由用户操作：命令可能启动窗口或抢焦点，已先不执行；等用户脱离或交还后再运行',
      })
    }
    const command = String(params.command ?? '')
    if (command.trim().length === 0) {
      const error = new Error('exec 需要 command：传入要执行的命令行字符串')
      error.code = 'exec_invalid'
      throw error
    }
    if (params.elevated === true) return await this.#execElevated(params, command, actor)
    const line = this.#execCommandLine(params, command)
    const helper = await this.#requireHelper()
    if (params.run_in_background === true) return await this.#execBackground(helper, params, line, actor)
    return await this.#execForeground(helper, params, line, actor)
  }

  /**
   * 提权执行：启动器用目标会话的完整令牌拉起一个一次性 helper，
   * 命令本身由这个 High 进程执行，不再经过会话里的 Medium helper。
   */
  async #execElevated(params, command, actor) {
    if (!(await this.#launcherAvailable())) {
      const error = new Error('提权执行需要启动器服务：先安装 pcwork-launch（一次性提权）')
      error.code = 'elevated_unavailable'
      throw error
    }
    const { info, session } = await this.#helperSession('提权执行')

    const timeoutMs = resolveExecTimeout(params.timeoutMs, this.#options.execTimeoutMs)
    const background = params.run_in_background === true
    const run = this.#newExecRun()
    await mkdir(this.#options.execDir, { recursive: true })
    await this.#pruneExecDir()
    await this.#prepareExecRun(run)

    const line = this.#execCommandLine(params, command)
    const requestPath = join(run.dir, 'request.json')
    const resultPath = join(run.dir, 'result.json')
    const request = {
      ...line,
      timeoutMs,
      outPath: run.paths.stdout,
      errPath: run.paths.stderr,
      statusPath: run.paths.status,
      promote: background ? 'true' : 'false',
    }
    if (typeof params.cwd === 'string' && params.cwd.length > 0) request.cwd = params.cwd
    await writeFile(requestPath, JSON.stringify(request), 'utf8')

    const helperArgs = [
      '--exec-once', requestPath,
      '--result', resultPath,
      '--exec-timeout-ms', String(this.#options.execTimeoutMs),
      '--exec-max-bytes', String(this.#options.execMaxBytes),
      '--exec-log-max-bytes', String(this.#options.execLogMaxBytes),
    ].map(quoteArg).join(' ')
    const spawned = await spawnWithToken({
      pid: Number(info.pid),
      session,
      exe: this.#options.helperPath,
      args: helperArgs,
    })
    await this.#requireElevated(spawned, session)
    this.#invalidateWindows()

    if (background) {
      const record = this.#trackExecJob(run, spawned.pid, { elevated: true, session })
      const job = this.#registerExecJob(record, params, actor)
      if (job === undefined) {
        await this.#killElevated(spawned.pid, session)
        await rm(run.dir, { recursive: true, force: true }).catch(() => {})
        const error = new Error('宿主没有接收后台任务，提权命令已结束')
        error.code = 'background_unavailable'
        throw error
      }
      return this.#execEmptyResult(params, {
        kind: 'background',
        jobId: job.id,
        elevated: true,
        il: spawned.il,
        stdoutLogPath: run.paths.stdout,
        stderrLogPath: run.paths.stderr,
        note: [`已在后台运行（pid ${spawned.pid}，job ${job.id}，${spawned.il}）：job_output 查看输出，job_kill 结束`, this.#execViewerNote().note]
          .filter(Boolean).join('；'),
      })
    }

    const reply = await pollJsonFile(resultPath, Date.now() + timeoutMs + this.#options.execKillWaitMs, undefined, 100)
    if (reply === undefined) {
      await this.#killElevated(spawned.pid, session)
      const error = new Error(`提权命令在 ${timeoutMs}ms 内没有交出结果，已结束`)
      error.code = 'exec_timeout'
      throw error
    }
    if (reply.ok === false) {
      const error = new Error(String(reply.error ?? '提权命令启动失败'))
      error.code = String(reply.error ?? 'exec_failed')
      error.detail = reply.detail
      throw error
    }
    return {
      kind: 'terminal',
      ...this.#execEnvelope(reply, params),
      elevated: true,
      il: spawned.il,
      ...this.#execViewerNote(),
    }
  }

  async #requireElevated(spawned, session) {
    const il = String(spawned?.il ?? '')
    try {
      assertSpawnedSession({ requested: session, actual: Number(spawned?.session), action: '提权执行' })
    } catch (error) {
      if (spawned?.pid) await this.#killElevated(spawned.pid, session)
      throw error
    }
    if (il.startsWith('High') || il.startsWith('System')) return spawned
    if (spawned?.pid) await this.#killElevated(spawned.pid, session)
    const error = new Error(`启动器没有返回管理员令牌：${il || '未知'}`)
    error.code = 'elevated_unavailable'
    throw error
  }

  async #killElevated(pid, session) {
    try {
      await spawnWithToken({
        session,
        exe: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        args: `/F /T /PID ${pid}`,
      })
    } catch { /* 结束失败时由宿主 job 的取消状态作为后备 */ }
  }

  /**
   * 前台执行。开着 execPromoteOnTimeout 且宿主有 jobs 时，native 到点不杀树：
   * 它把进程与已写好的日志交出来，这里再把这条命令登记成宿主 job。
   */
  async #execForeground(helper, params, line, actor) {
    const timeoutMs = resolveExecTimeout(params.timeoutMs, this.#options.execTimeoutMs)
    const promote = this.#options.execPromoteOnTimeout && jobsOf(this.#ctx) !== undefined
    const run = this.#newExecRun()
    await mkdir(this.#options.execDir, { recursive: true })
    await this.#pruneExecDir()
    const extra = { ...line, timeoutMs }
    if (typeof params.cwd === 'string' && params.cwd.length > 0) extra.cwd = params.cwd
    // 被裁掉的尾部总要有去处；native 只在真的截断时才创建这两个文件
    extra.spillOutPath = join(this.#options.execDir, `${run.id}.out.spill`)
    extra.spillErrPath = join(this.#options.execDir, `${run.id}.err.spill`)
    if (promote) {
      await this.#prepareExecRun(run)
      extra.outPath = run.paths.stdout
      extra.errPath = run.paths.stderr
      extra.statusPath = run.paths.status
      extra.promote = 'true'
    }
    let reply
    try {
      reply = await helper.request('exec', extra, timeoutMs + this.#options.execKillWaitMs)
    } catch (error) {
      if (promote) await rm(run.dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    // 命令行能开窗、能关窗：窗口表随之作废（这条最容易被忽略，模型常在 exec 后接着 probe）
    this.#invalidateWindows()
    const value = this.#execEnvelope(reply, params)
    if (reply.promoted !== true) {
      if (promote) await rm(run.dir, { recursive: true, force: true }).catch(() => {})
      return { kind: 'terminal', ...value, ...this.#execViewerNote() }
    }
    const record = this.#trackExecJob(run, reply.pid)
    const job = this.#registerExecJob(record, params, actor)
    if (job === undefined) {
      await this.#cancelExecJob(record, '宿主没有接收后台任务')
      record.settle({ status: 'killed', detail: '宿主没有接收后台任务' })
      return { kind: 'terminal', ...value, ...this.#execViewerNote() }
    }
    return {
      kind: 'promoted',
      ...value,
      jobId: job.id,
      stdoutLogPath: run.paths.stdout,
      stderrLogPath: run.paths.stderr,
      note: [
        `命令到点仍在运行，已转入后台（job ${job.id}）：job_output 从命令开头读，前段与这里的 stdout 重复；job_kill 结束`,
        this.#execViewerNote().note,
      ].filter(Boolean).join('；'),
    }
  }

  /**
   * 后台执行：先 detach 拿 pid，再登记成宿主 job。没有 jobs 服务就回前台，
   * 避免调用方误以为命令在后台运行而进程实际未启动。
   */
  async #execBackground(helper, params, line, actor) {
    if (jobsOf(this.#ctx) === undefined) {
      const value = await this.#execForeground(helper, params, line, actor)
      const prefix = value.note === undefined ? '' : `${value.note}；`
      return {
        ...value,
        note: `${prefix}宿主没有 jobs 服务（未加载 dsh-jobs 与 dsh-tool-jobs），后台执行不可用，这条命令按前台执行`,
      }
    }
    const run = this.#newExecRun()
    await this.#prepareExecRun(run)
    await this.#pruneExecDir()
    const extra = {
      ...line,
      outPath: run.paths.stdout,
      errPath: run.paths.stderr,
      statusPath: run.paths.status,
    }
    if (typeof params.cwd === 'string' && params.cwd.length > 0) extra.cwd = params.cwd
    let reply
    try {
      reply = await helper.request('exec-detach', extra, this.#options.commandTimeoutMs)
    } catch (error) {
      await rm(run.dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    this.#invalidateWindows()
    const record = this.#trackExecJob(run, reply.pid)
    const job = this.#registerExecJob(record, params, actor)
    if (job === undefined) {
      await this.#cancelExecJob(record, '宿主没有接收后台任务')
      record.settle({ status: 'killed', detail: '宿主没有接收后台任务' })
      return this.#execEmptyResult(params, { kind: 'terminal', note: '后台任务登记失败，命令已结束' })
    }
    return this.#execEmptyResult(params, {
      kind: 'background',
      jobId: job.id,
      stdoutLogPath: run.paths.stdout,
      stderrLogPath: run.paths.stderr,
      note: [
        `已在后台运行（pid ${reply.pid}，job ${job.id}）：job_output 查看输出，job_kill 结束`,
        this.#execViewerNote().note,
      ].filter(Boolean).join('；'),
    })
  }

  // pwsh 用 `-Command -` 从 stdin 读脚本：本机实测 -EncodedCommand 会挂住不返回
  // （15s 超时，且与 stdin 是否接终端无关），改用 stdin 既避开它也不怕引号与换行
  #execCommandLine(params, command) {
    if (params.shell === 'pwsh' || params.shell === 'powershell') {
      const exe = params.shell === 'pwsh' ? 'pwsh' : 'powershell'
      return {
        cmdline: `${exe} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -`,
        stdin: `${command}\n`,
      }
    }
    return { cmdline: command }
  }

  // powershell 只是产品内部清理用的 5.1，工具层只暴露 cmd 与 pwsh
  #shellChannel(shell) {
    if (shell === 'pwsh') return 'pwsh'
    if (shell === 'powershell') return 'powershell'
    return 'cmd'
  }

  // 一次执行的内部编号：目录与 spill 都按它命名，和宿主的 job id 是两回事
  #newExecRun() {
    this.#execSeq += 1
    const id = `exec-${Date.now().toString(36)}-${this.#execSeq}`
    return { id, dir: join(this.#options.execDir, id), paths: undefined, pid: undefined }
  }

  async #prepareExecRun(run) {
    run.paths = {
      stdout: join(run.dir, 'out.log'),
      stderr: join(run.dir, 'err.log'),
      status: join(run.dir, 'status.json'),
    }
    await mkdir(run.dir, { recursive: true })
  }

  #execEnvelope(reply, params) {
    return execEnvelope(reply, params.shell)
  }

  #execViewerNote() {
    const viewer = this.#viewerFor('virtual', 'desktop')
    return viewer === undefined || viewer.control?.holder !== 'user'
      ? {}
      : { note: '这块桌面正由用户接管：命令的窗口操作可能与用户冲突，等用户脱控或完成后再操作' }
  }

  /** 阻塞或只有登记结果时用的空白执行回包，其余字段由调用方补。 */
  #execEmptyResult(params, fields) {
    return {
      exitCode: -1,
      timedOut: false,
      truncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 0,
      stdout: '',
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      channel: this.#shellChannel(params.shell),
      ...fields,
    }
  }

  /** 把跑起来的命令登记成宿主 job；宿主没接时返回 undefined，由调用方收尾。 */
  #registerExecJob(record, params, actor) {
    const job = startExecJob(this.#ctx, {
      label: String(params.command ?? ''),
      owner: actor,
      paths: record.run.paths,
      cancel: (reason) => { void this.#cancelExecJob(record, reason) },
      done: record.done,
    })
    if (job !== undefined) record.jobId = job.id
    return job
  }

  // 登记一条在跑的命令：轮询 status.json，结算一次就把它从表里摘掉
  #trackExecJob(run, pid, extra = {}) {
    const record = {
      run,
      jobId: undefined,
      pid: Number(pid),
      ...extra,
      cancelRequested: false,
      cancelReason: undefined,
      cancelAt: 0,
      settled: false,
      settle: undefined,
      timer: undefined,
      logTruncated: false,
    }
    record.done = new Promise((resolve) => {
      record.settle = (outcome) => {
        if (record.settled) return
        record.settled = true
        if (record.timer !== undefined) clearInterval(record.timer)
        this.#execJobs.delete(run.id)
        resolve(outcome)
      }
    })
    this.#execJobs.set(run.id, record)
    const timer = setInterval(() => { void this.#pollExecJob(record) }, this.#options.execJobPollMs)
    timer.unref?.()
    record.timer = timer
    void this.#pollExecJob(record)
    return record
  }

  async #pollExecJob(record) {
    if (record.settled) return
    let status
    try { status = JSON.parse(await readFile(record.run.paths.status, 'utf8')) } catch { status = undefined }
    if (status !== undefined) {
      record.logTruncated = status.stdoutLogTruncated === true || status.stderrLogTruncated === true
      record.settle(execOutcome(status, {
        cancelled: record.cancelRequested,
        reason: record.cancelReason,
      }))
      return
    }
    if (this.#helper?.connected !== true && record.elevated !== true) {
      record.settle(record.cancelRequested
        ? { status: 'killed', detail: record.cancelReason ?? '已结束' }
        : { status: 'failed', detail: 'helper 已断开，命令的退出状态无法确认' })
      return
    }
    // 杀过之后 status 还不落盘：native 可能已经没机会写，按 killed 结算，避免 job 永久挂起
    if (record.cancelRequested && Date.now() - record.cancelAt > this.#options.execKillWaitMs) {
      record.settle({ status: 'killed', detail: record.cancelReason ?? '已结束' })
    }
  }

  async #cancelExecJob(record, reason) {
    if (record.settled) return
    record.cancelRequested = true
    record.cancelAt = Date.now()
    record.cancelReason = reason ?? '已结束'
    await this.#killExecRecord(record, record.cancelReason, true)
  }

  /** 按通道发终止请求：提权任务走启动器，普通任务走会话内 helper。 */
  async #killExecRecord(record, reason, settleOnError = false) {
    if (record.elevated === true) {
      await this.#killElevated(record.pid, record.session)
      return
    }
    if (this.#helper?.connected !== true) return
    try {
      await this.#helper.request(
        'exec-kill',
        { pid: record.pid, statusPath: record.run.paths.status, reason },
        this.#options.execKillWaitMs,
      )
    } catch {
      if (settleOnError) record.settle({ status: 'killed', detail: reason })
    }
  }

  // 关桌面、注销之前先把后台命令收干净：管道一断就只剩 taskkill 一条路
  async #stopExecJobs(detail) {
    const records = [...this.#execJobs.values()]
    await Promise.all(records.map(async (record) => {
      record.cancelRequested = true
      record.cancelAt = record.cancelAt === 0 ? Date.now() : record.cancelAt
      record.cancelReason = detail
      await this.#killExecRecord(record, detail)
      record.settle({ status: 'killed', detail })
    }))
  }

  // 前台 spill 尾部按 execSpillKeep 条数淘汰；后台日志目录保留一天，够 job_output 回读
  async #pruneExecDir() {
    const keep = Math.max(1, this.#options.execSpillKeep)
    const ttlMs = 24 * 60 * 60 * 1000
    // 活跃任务的目录哪怕很久没输出也不能删：job_output 还要从里面读
    const active = new Set([...this.#execJobs.values()].map((record) => record.run.id))
    let names
    try { names = await readdir(this.#options.execDir) } catch { return }
    const spills = names.filter((name) => name.endsWith('.spill')).sort().reverse()
    for (const name of spills.slice(keep)) {
      await rm(join(this.#options.execDir, name), { force: true }).catch(() => {})
    }
    for (const name of names.filter((item) => !item.endsWith('.spill'))) {
      if (active.has(name)) continue
      const full = join(this.#options.execDir, name)
      try {
        const info = await stat(full)
        if (Date.now() - info.mtimeMs > ttlMs) await rm(full, { recursive: true, force: true })
      } catch { }
    }
  }

  /**
   * 能力探测：不传 hwnd 就枚举子会话桌面上的顶层窗口，回每棵树的节点数、类型分布、
   * 可用模式、AutomationId 数量与耗时。判定「这个窗口走 UIA 还是像素」靠它，不靠进程名猜。
   */
  async uiProbe(params = {}) {
    return filterProbeResult(await this.#uiProbeRaw(params), params.query)
  }

  async #uiProbeRaw(params = {}) {
    this.#touch()
    // 先按「这次会用哪条通道」算一次预期 via，再查缓存：命中就不该为它拉起 Medium helper
    const intended = params.via === 'medium'
      ? 'medium'
      : params.via === 'low'
        ? 'low'
        : (this.#preferMediumUi ? 'medium' : 'low')
    if (params.refresh !== true) {
      const hit = this.#probeCache.hit(params, intended)
      if (hit !== undefined) return { ...hit, via: intended, app: appOf(hit.windows) }
    }
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = {}
    const hwnd = Number(params.hwnd)
    if (Number.isFinite(hwnd) && hwnd > 0) extra.hwnd = Math.round(hwnd)
    const pid = Number(params.pid)
    if (Number.isFinite(pid) && pid > 0) extra.pid = Math.round(pid)
    const maxWindows = Number(params.maxWindows)
    if (Number.isFinite(maxWindows) && maxWindows > 0) extra.maxWindows = Math.round(maxWindows)
    const maxNodes = Number(params.maxNodes)
    if (Number.isFinite(maxNodes) && maxNodes > 0) extra.maxNodes = Math.round(maxNodes)
    const depth = Number(params.depth)
    if (Number.isFinite(depth) && depth >= 0) extra.depth = Math.round(depth)
    const budgetMs = Number(params.budgetMs)
    if (Number.isFinite(budgetMs) && budgetMs > 0) extra.budgetMs = Math.round(budgetMs)
    if (params.withPatterns === false) extra.withPatterns = 'false'
    const result = await helper.request('ui_probe', extra, this.#options.uiTimeoutMs)
    const windows = Array.isArray(result.windows) ? result.windows : []
    // helper 的 JSON 是把数字拼成字符串的，pid/class 要按字符串判定
    const blind = windows.filter((item) => !Number(item.pid) || !item.class).length
    // auto：Low 看见「存在但读不出是谁」的窗口时，自动升到 Medium 再读一遍
    if (via === 'low' && blind > 0 && params.via !== 'low') {
      try {
        const medium = await this.#ensureUiHelper()
        const retry = await medium.request('ui_probe', extra, this.#options.uiTimeoutMs)
        this.#preferMediumUi = true
        this.#probeCache.store(params, 'medium', retry)
        return { ...retry, via: 'medium', upgradedFromLow: blind, app: appOf(retry.windows) }
      } catch (error) {
        // 升级 Medium 没成功，也要把这次 Low 的结果存进缓存：否则后面每次 probe 都要重新问 helper，
        // 「30 秒内不重复探测」等于没生效（实测：连续三次 probe 全部落空，cached 永远是 undefined）。
        this.#probeCache.store(params, via, result)
        return { ...result, via, blindWindows: blind, upgradeError: error.message }
      }
    }
    if (via === 'low' && blind === 0) this.#preferMediumUi = false
    this.#probeCache.store(params, via, result)
    return { ...result, via, app: appOf(windows), ...(blind > 0 ? { blindWindows: blind } : {}) }
  }

  /**
   * 取一棵有界的可访问性树：每行带 token（<快照号>:<序号>）。
   * helper 只保留最近 4 份快照，token 在这 4 份内继续可用；坐标由 helper 解析，避免由模型换算像素。
   */
  async uiTree(params = {}) {
    return await this.#readTree(params, true)
  }

  /** remember=false 只读动作后的树，不推进 since 基线 */
  async #readTree(params = {}, remember = true) {
    this.#touch()
    const hwnd = Number(params.hwnd)
    if (!Number.isFinite(hwnd) || hwnd <= 0) {
      const error = new Error('uiTree 需要 hwnd（先用 uiProbe 拿到窗口句柄）')
      error.code = 'ui_tree_invalid'
      throw error
    }
    // token 只在产出它的那棵 helper 里有效：用 Low 取的树去 Medium 窗口上点，
    // 必然回 unresolved，所以取树和点击必须走同一条通道（via/auto 与点击一致）
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = { hwnd: Math.round(hwnd) }
    const maxNodes = Number(params.maxNodes)
    if (Number.isFinite(maxNodes) && maxNodes > 0) extra.maxNodes = Math.round(maxNodes)
    const depth = Number(params.depth)
    if (Number.isFinite(depth) && depth >= 0) extra.depth = Math.round(depth)
    const budgetMs = Number(params.budgetMs)
    if (Number.isFinite(budgetMs) && budgetMs > 0) extra.budgetMs = Math.round(budgetMs)
    // helper 按 AutomationId 子串匹配，带 # 前缀时去掉再传
    const rawQuery = typeof params.query === 'string' ? params.query : ''
    const query = rawQuery.startsWith('#') ? rawQuery.slice(1) : rawQuery
    if (query.length > 0) extra.query = query
    if (typeof params.root === 'string' && params.root.length > 0) extra.root = params.root
    if (params.withPatterns === false) extra.withPatterns = 'false'
    const includeOffscreen = params.includeOffscreen === true
    if (includeOffscreen) extra.includeOffscreen = 'true'
    const rawReply = await helper.request('ui_tree', extra, this.#options.uiTimeoutMs)
    const reply = includeOffscreen ? rawReply : this.#visibleTreeReply(rawReply)
    this.#rememberTokenApp(reply)
    return this.#withTreeDelta({ ...reply, via, app: reply.class }, {
      hwnd: Math.round(hwnd),
      root: typeof params.root === 'string' ? params.root : '',
      query,
      depth: Number.isFinite(depth) ? Math.round(depth) : 25,
      maxNodes: Number.isFinite(maxNodes) && maxNodes > 0 ? Math.round(maxNodes) : 250,
      since: typeof params.since === 'string' ? params.since : '',
      includeOffscreen,
    }, { remember })
  }

  /** 兼容没按 includeOffscreen 过滤的 helper：后备处理：过滤掉 off 或哨兵矩形的节点，token 序号不变 */
  #visibleTreeReply(reply) {
    if (!Array.isArray(reply?.nodes)) return reply
    const visible = reply.nodes.filter((node) => node?.off !== true && !isOffscreenRect(node?.r))
    if (visible.length === reply.nodes.length) return reply
    const hidden = reply.nodes.length - visible.length
    return {
      ...reply,
      nodes: visible,
      matched: visible.length,
      emitted: visible.length,
      filteredOffscreen: (Number(reply.filteredOffscreen) || 0) + hidden,
    }
  }

  /** since 只对同一窗口、同一 query/深度/节点预算的连续读取生效；对不上就退回全量并在 sinceStatus 说明 */
  #withTreeDelta(reply, request, { remember = true } = {}) {
    const nodes = Array.isArray(reply.nodes) ? reply.nodes : []
    const includeOffscreen = request.includeOffscreen === true
    const signature = `${request.root ?? ''}\u0000${request.query}\u0000${request.depth}\u0000${request.maxNodes}\u0000${includeOffscreen ? '1' : '0'}`
    const history = this.#treeSnapshots.get(request.hwnd) ?? []
    const store = () => {
      // 没读完子列表的部分树不能当增量基线，否则下一轮会把没读到的兄弟误报成删除
      if (!remember || reply.hasUnreadableElements === true) return
      history.push({
        id: reply.snapshot,
        signature,
        nodes,
        root: request.root,
        query: request.query,
        depth: request.depth,
        maxNodes: request.maxNodes,
        includeOffscreen,
      })
      while (history.length > 4) history.shift()
      this.#treeSnapshots.set(request.hwnd, history)
    }

    if (!request.since) {
      store()
      return reply
    }
    let base
    if (request.since === 'latest') base = history[history.length - 1]
    else base = history.find((entry) => entry.id === request.since)
    if (!base) {
      store()
      return { ...reply, sinceStatus: 'full:no_base' }
    }
    if (base.query !== request.query) {
      store()
      return { ...reply, sinceStatus: 'full:query' }
    }
    if (base.signature !== signature) {
      store()
      return { ...reply, sinceStatus: 'full:scope_changed' }
    }
    if (reply.hasUnreadableElements === true || base.hasUnreadableElements === true) {
      return { ...reply, sinceStatus: 'full:unreadable' }
    }

    const { plus, changed, removed } = diffTreeNodes(base.nodes, nodes)
    store()
    const marked = [
      ...plus.map((node) => ({ ...node, delta: '+' })),
      ...changed.map((node) => ({ ...node, delta: '~' })),
      ...removed.map((node) => ({ ...node, delta: '-', tok: '', d: node.d, t: node.t, n: node.n })),
    ]
    return {
      ...reply,
      nodes: marked,
      matched: marked.length,
      delta: { plus: plus.length, changed: changed.length, removed: removed.length },
      sinceStatus: 'delta',
      sinceBase: base.id,
    }
  }

  /** 记下这个快照对应哪个窗口：埋点按 app 归因，而 click 的回包不带 class */
  #rememberTokenApp(reply) {
    if (typeof reply?.snapshot !== 'string') return
    this.#tokenApps.set(reply.snapshot, { hwnd: reply.hwnd, pid: reply.pid, class: reply.class })
    while (this.#tokenApps.size > 8) this.#tokenApps.delete(this.#tokenApps.keys().next().value)
  }

  #appForToken(token) {
    if (typeof token !== 'string') return undefined
    const entry = this.#tokenApps.get(token.split(':')[0])
    return typeof entry?.class === 'string' && entry.class.length > 0 ? entry.class : undefined
  }

  /**
   * 动作前后树 diff：只回答「有没有可见变化」，不改 delivery；取不到基线或新树时回 unknown。
   * 动作后的读取不记入 since 历史，调用方下一次 since:'latest' 才能相对动作前的树比较。
   */
  async #effectForAction(reply, token) {
    const failedModes = new Set(['failed', 'unresolved', 'unavailable', 'stale_ref', 'offscreen'])
    if (failedModes.has(reply?.mode)) return 'unknown'
    if (Array.isArray(reply?.surfaces) && reply.surfaces.length > 0) return 'changed'
    if (typeof token !== 'string') return 'unknown'
    const entry = this.#tokenApps.get(token.split(':')[0])
    const history = entry && this.#treeSnapshots.get(entry.hwnd)
    const base = Array.isArray(history) ? history[history.length - 1] : undefined
    if (!base) return 'unknown'
    const waitMs = Math.max(0, Number(this.#options.uiEffectWaitMs) || 0)
    const deadline = Date.now() + waitMs
    let readOk = false
    for (;;) {
      try {
        const after = await this.#readTree({
          hwnd: entry.hwnd,
          root: base.root,
          query: base.query,
          depth: base.depth,
          maxNodes: base.maxNodes,
          includeOffscreen: base.includeOffscreen === true,
        }, false)
        // 动作把窗口关了（例如确认选择关闭对话框）：树读不出来本身就是可见变化
        if (after?.error !== undefined) return 'changed'
        readOk = true
        const diff = diffTreeNodes(base.nodes, Array.isArray(after.nodes) ? after.nodes : [])
        if (diff.plus.length > 0 || diff.changed.length > 0 || diff.removed.length > 0) return 'changed'
      } catch { /* 下一次再试 */ }
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(120, remaining)))
    }
    return readOk ? 'no_change' : 'unknown'
  }

  /**
   * 按 token 投递一次点击：语义模式优先（Invoke → Toggle → SelectionItem.Select），
   * 都不支持才退回矩形中心真实点击。token 过期时回 mode=stale_ref，让调用方重新取树。
   */
  async uiClick(params = {}) {
    this.#touch()
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = {}
    if (typeof params.token === 'string' && params.token.length > 0) extra.token = params.token
    const hwnd = Number(params.hwnd)
    if (Number.isFinite(hwnd) && hwnd > 0) extra.hwnd = Math.round(hwnd)
    const x = Number(params.x)
    const y = Number(params.y)
    if (Number.isFinite(x) && Number.isFinite(y)) {
      extra.x = Math.round(x)
      extra.y = Math.round(y)
    }
    if (typeof params.button === 'string' && params.button.length > 0) extra.button = params.button
    if (typeof params.gesture === 'string' && params.gesture.length > 0) extra.gesture = params.gesture
    if (params.pixel === true) extra.pixel = 'true'
    const reply = await helper.request('ui_click', extra, this.#options.uiTimeoutMs)
    const effect = await this.#effectForAction(reply, params.token)
    // 点完窗口集合就可能变了（弹出对话框、菜单展开）：缓存的窗口表立刻作废
    this.#invalidateWindows()
    return { ...reply, effect, channel: via, app: this.#appForToken(params.token) }
  }

  /**
   * 按 token 写值（ValuePattern）。不接受写值的元素回 mode=unavailable，
   * 由调用方改走 uiClick 聚焦 + pcwork_input type。
   */
  async uiSetValue(params = {}) {
    this.#touch()
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = {}
    if (typeof params.token === 'string' && params.token.length > 0) extra.token = params.token
    extra.value = typeof params.value === 'string' ? params.value : String(params.value ?? '')
    const reply = await helper.request('ui_value', extra, this.#options.uiTimeoutMs)
    this.#invalidateWindows()
    return { ...reply, channel: via, app: this.#appForToken(params.token) }
  }

  async uiGet(params = {}) {
    this.#touch()
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = {}
    if (typeof params.token === 'string' && params.token.length > 0) extra.token = params.token
    const reply = await helper.request('ui_get', extra, this.#options.uiTimeoutMs)
    return { ...reply, channel: via, app: this.#appForToken(params.token) }
  }

  async uiWait(params = {}) {
    this.#touch()
    const { helper, via } = await this.#uiHelperFor(params)
    const extra = {}
    if (typeof params.token === 'string' && params.token.length > 0) extra.token = params.token
    if (typeof params.predicate === 'string' && params.predicate.length > 0) extra.predicate = params.predicate
    if (typeof params.value === 'string') extra.value = params.value
    const timeoutMs = Number(params.timeoutMs)
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) extra.timeoutMs = Math.round(timeoutMs)
    const reply = await helper.request('ui_wait', extra, this.#options.uiTimeoutMs)
    return { ...reply, channel: via, app: this.#appForToken(params.token) }
  }

  /**
   * 请求协助（浏览器）：Agent 给标题与说明，用户操作完点「操作完成」或「跳过」，调用直接返回结果。
   * 无头或独立桌面用观看会话把画面与输入交给用户；主桌面可见窗口只把窗口提到前台；
   * 窗口模式下独立桌面上的浏览器走原生观看端。
   */
  async handoff(params = {}, actor, identity = {}) {
    this.#touch()
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    const target = 'browser'
    const title = assistTitle(params.title, '请完成浏览器操作')
    const message = assistMessage(params.message, '')
    const sessionId = identity.sessionId ?? actor
    const timeoutMs = positiveMs(params.timeoutMs, ASSIST_DEFAULT_TIMEOUT_MS)
    const release = this.#claimAssistSlot(desktop, target)
    if (release === undefined) {
      const busy = this.#assistFor(desktop, target)
      return {
        ok: false,
        desktop,
        reason: HANDOFF_REASONS.busy,
        detail: '这个桌面已经有一次请求协助在进行：等用户点操作完成或跳过',
        ...(busy === undefined ? {} : { assist: { id: busy.id, state: busy.state, title: busy.title } }),
      }
    }
    let viewer
    let created = false
    try {
      if (this.#options.browserMode === 'extension' && this.browserExt !== undefined) {
        try {
          await this.browserExt.perform(actor, 'handoff', { reason: message.length > 0 ? message : title, kind: params.kind })
        } catch (error) {
          return { ok: false, desktop, reason: 'browser_ext_error', detail: `浏览器扩展没有接受请求协助：${error?.message ?? error}` }
        }
        // 扩展模式没有 CDP 端口：初始障碍用扩展 DOM 快照尽量取证，完成后同样用快照复检是否仍有障碍
        const initialProbe = await this.#extensionPageProbe(actor).catch(() => undefined)
        const page = initialProbe === undefined
          ? undefined
          : { url: String(initialProbe.url ?? ''), title: String(initialProbe.title ?? '') }
        const obstacle = detectObstacle(initialProbe)
        const request = this.#createAssist({
          sessionId, desktop, target, mode: 'assist', title, message,
          actionLabel: ASSIST_ACTION_COMPLETE, timeoutMs,
          recheck: async () => await this.#extensionPageProbe(actor),
          ...(obstacle === undefined ? {} : { obstacle }),
        })
        created = true
        const outcome = await request.promise
        return this.#assistResult(outcome, { desktop, target, page })
      }
      const status = await this.#browserRegistry().status(desktop)
      if (status.alive !== true) {
        return { ok: false, desktop, reason: HANDOFF_REASONS.unsupported, detail: `桌面上没有活着的浏览器（${desktop === 'main' ? '主桌面' : '独立桌面'}）：先 pcwork_browser open` }
      }
      const nativeViewer = this.previewMode === 'client' && desktop === 'virtual'
      const visibleMain = desktop === 'main' && status.headless !== true
      const useViewer = !nativeViewer && !visibleMain
      const origin = useViewer ? this.#origin() : undefined
      if (useViewer && origin === undefined) {
        return {
          ok: false,
          desktop,
          port: status.port,
          reason: HANDOFF_REASONS.transport,
          detail: '请求协助画面需要 DSH 的 Web 服务：当前对话拿不到它的地址，这次请求无法让用户在浏览器里操作',
        }
      }
      // 同一页面的 screencast 只能有一条：用户接管前先停掉画中画，避免两边抢帧
      await this.#stopBrowserWatch(desktop)
      let probe
      try {
        probe = await this.#probePage(status.port, { urlContains: params.urlContains, timeoutMs: 5000 })
      } catch (error) {
        return { ok: false, desktop, port: status.port, reason: HANDOFF_REASONS.transport, detail: `读不到页面：${error.message}` }
      }
      const page = { url: String(probe.url ?? ''), title: String(probe.title ?? '') }
      const obstacle = detectObstacle(probe)
      if (useViewer) {
        try {
          const source = new CdpFrameSource({
            port: status.port,
            urlContains: params.urlContains,
            logger: this.#ctx.logger,
          })
          const sink = new CdpInputSink({
            send: (method, payload) => source.send(method, payload),
            logger: this.#ctx.logger,
          })
          const createRemote = this.#options.remoteSessionFactory ?? ((init) => new RemoteSession(init))
          viewer = createRemote({
            desktop,
            target: { desktop, kind: 'browser', port: status.port, urlContains: params.urlContains ?? null, mode: 'assist' },
            source,
            sink,
            probe: () => this.#probePage(status.port, { urlContains: params.urlContains, timeoutMs: 5000 }),
            presentation: { title, actionLabel: ASSIST_ACTION_COMPLETE, mode: 'assist' },
            logger: this.#ctx.logger,
          })
          this.registerViewer(viewer)
        } catch (error) {
          return { ok: false, desktop, port: status.port, reason: HANDOFF_REASONS.transport, detail: `接管画面创建失败：${error.message}`, page }
        }
      }
      const request = this.#createAssist({
        sessionId, desktop, target, mode: nativeViewer ? 'native' : 'assist', title, message,
        actionLabel: nativeViewer ? ASSIST_ACTION_OPEN_VIEWER : ASSIST_ACTION_COMPLETE,
        timeoutMs, viewer, native: nativeViewer, port: status.port, urlContains: params.urlContains,
        ...(obstacle === undefined ? {} : { obstacle }),
      })
      created = true
      if (viewer !== undefined) {
        viewer.settled.then((settled) => {
          if (settled.reason === 'done') {
            return this.#finishAssist(request, {
              status: 'completed',
              ...(settled.probe === undefined ? {} : { probe: settled.probe }),
              ...(settled.probeError === undefined ? {} : { probeError: settled.probeError }),
            })
          }
          if (settled.reason === 'cancelled' && request.cancelledByAgent === true) return this.#finishAssist(request, { status: 'cancelled' })
          if (settled.reason === 'skipped' || settled.reason === 'cancelled') return this.#finishAssist(request, { status: 'skipped' })
          if (settled.reason === 'timeout') return this.#finishAssist(request, { status: 'timeout' })
          return this.#finishAssist(request, { status: 'transport' })
        })
      }
      // 让出控制权：主桌面把租约撤掉，动作就不再顶着「用户在用」继续
      if (desktop === 'main' && this.#mainBackend.connected) await this.#mainBackend.run('release', {}).catch(() => {})
      this.#invalidateWindows()
      this.#bumpObservation()
      const focus = viewer === undefined && !nativeViewer
        ? await this.#focusBrowserWindow(desktop, status).catch((error) => ({ ok: false, detail: error.message }))
        : null
      const outcome = await request.promise
      return this.#assistResult(outcome, {
        desktop,
        target,
        port: status.port,
        page,
        focus,
      })
    } finally {
      if (!created && viewer !== undefined) {
        this.#viewers.delete(viewer.ticket)
        void Promise.resolve(viewer.end('cancelled')).catch(() => {})
      }
      release()
    }
  }

  /**
   * 请求协助（整块独立桌面）：窗口模式由用户同意后打开原生观看端，网页模式打开右侧接管画面。
   * 调用阻塞到用户点「操作完成」或「跳过」，与浏览器请求共用同一套结果语义。
   */
  async handoffDesktop(params = {}, identity = {}) {
    this.#touch()
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    if (desktop !== 'virtual') {
      return { ok: false, desktop, reason: HANDOFF_REASONS.unsupported, detail: '主桌面用 pcwork_wait：用户在自己的屏幕上操作，不需要请求协助' }
    }
    const target = 'desktop'
    const title = assistTitle(params.title, '请操作独立桌面')
    const message = assistMessage(params.message, '')
    const sessionId = identity.sessionId
    const timeoutMs = positiveMs(params.timeoutMs, ASSIST_DEFAULT_TIMEOUT_MS)
    const release = this.#claimAssistSlot(desktop, target)
    if (release === undefined) {
      const busy = this.#assistFor(desktop, target)
      return {
        ok: false,
        desktop,
        state: busy?.state ?? 'pending',
        reason: HANDOFF_REASONS.busy,
        detail: '这块桌面已经有一次请求协助在进行：等用户点操作完成或跳过',
        ...(busy === undefined ? {} : { assist: { id: busy.id, state: busy.state, title: busy.title } }),
      }
    }
    const native = this.previewMode === 'client'
    let viewer
    let created = false
    try {
      if (!native) {
        // 应用上手时先看一眼：桌面黑屏多半是会话没登录 / 没起来，这时给用户一个黑页面比直接报错更费用户
        const stream = await this.#ensureStream()
        if (stream === undefined) {
          return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: `预览流没有起来：${this.#streamError ?? '未知原因'}；先 pcwork_session open 再看 status` }
        }
        const origin = this.#origin()
        if (origin === undefined) {
          return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: '请求协助画面需要 DSH 的 Web 服务：当前对话拿不到它的地址，这次请求无法让用户在浏览器里操作' }
        }
        try {
          const source = new DesktopFrameSource({ stream, getSize: () => this.#desktop, logger: this.#ctx.logger })
          const sink = new DesktopInputSink({ session: this, logger: this.#ctx.logger })
          const createRemote = this.#options.remoteSessionFactory ?? ((init) => new RemoteSession(init))
          viewer = createRemote({
            desktop,
            target: { desktop, kind: 'desktop', mode: 'assist' },
            source,
            sink,
            probe: undefined,
            presentation: { title, actionLabel: ASSIST_ACTION_COMPLETE, mode: 'assist' },
            logger: this.#ctx.logger,
            cursorShape: () => this.#cursorShape(),
          })
        } catch (error) {
          return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: `接管画面创建失败：${error.message}` }
        }
        this.registerViewer(viewer)
      }
      const request = this.#createAssist({
        sessionId, desktop, target, mode: native ? 'native' : 'assist', title, message,
        actionLabel: native ? ASSIST_ACTION_OPEN_VIEWER : ASSIST_ACTION_COMPLETE,
        timeoutMs, viewer, native,
      })
      created = true
      if (viewer !== undefined) {
        viewer.settled.then((settled) => {
          if (settled.reason === 'done') return this.#finishAssist(request, { status: 'completed' })
          if (settled.reason === 'cancelled' && request.cancelledByAgent === true) return this.#finishAssist(request, { status: 'cancelled' })
          if (settled.reason === 'skipped' || settled.reason === 'cancelled') return this.#finishAssist(request, { status: 'skipped' })
          if (settled.reason === 'timeout') return this.#finishAssist(request, { status: 'timeout' })
          return this.#finishAssist(request, { status: 'transport' })
        })
      }
      await this.#releaseHeld('user')
      this.#invalidateWindows()
      this.#bumpObservation()
      this.#syncPointerControl()
      const outcome = await request.promise
      return this.#assistResult(outcome, { desktop, target })
    } finally {
      if (!created && viewer !== undefined) {
        this.#viewers.delete(viewer.ticket)
        void Promise.resolve(viewer.end('cancelled')).catch(() => {})
      }
      release()
    }
  }

  /** 手动接管（面板 / 画中画的「接管桌面」）：不开卡片，直接建一条手动接管会话并打开接管画面 */
  async openManualAssist({ sessionId, timeoutMs } = {}) {
    this.#touch()
    const desktop = 'virtual'
    const target = 'desktop'
    const existing = this.#assistFor(desktop, target)
    if (existing !== undefined) {
      if (existing.sessionId !== undefined && existing.sessionId !== sessionId) {
        return { ok: false, desktop, reason: HANDOFF_REASONS.busy, detail: '这块桌面已有其它对话的协助在进行：等它结束再手动接管' }
      }
      return { ok: true, reused: true, assist: this.#assistView(existing) }
    }
    const release = this.#claimAssistSlot(desktop, target)
    if (release === undefined) {
      return { ok: false, desktop, reason: HANDOFF_REASONS.busy, detail: '这块桌面正在准备请求协助：请稍候再试' }
    }
    let viewer
    let created = false
    try {
      const stream = await this.#ensureStream()
      if (stream === undefined) {
        return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: `预览流没有起来：${this.#streamError ?? '未知原因'}` }
      }
      const origin = this.#origin()
      if (origin === undefined) {
        return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: '请求协助画面需要 DSH 的 Web 服务：当前对话拿不到它的地址' }
      }
      try {
        const source = new DesktopFrameSource({ stream, getSize: () => this.#desktop, logger: this.#ctx.logger })
        const sink = new DesktopInputSink({ session: this, logger: this.#ctx.logger })
        const createRemote = this.#options.remoteSessionFactory ?? ((init) => new RemoteSession(init))
        viewer = createRemote({
          desktop,
          target: { desktop, kind: 'desktop', mode: 'manual' },
          source,
          sink,
          probe: undefined,
          presentation: { title: '接管独立桌面', actionLabel: ASSIST_ACTION_DONE, mode: 'manual' },
          logger: this.#ctx.logger,
          cursorShape: () => this.#cursorShape(),
          // 手动接管是用户主动行为：票据与请求都不设硬超时，与原生手动开窗一致，直到完成/跳过/关会话
          ticketTtlMs: 0,
        })
      } catch (error) {
        return { ok: false, desktop, reason: HANDOFF_REASONS.transport, detail: `接管画面创建失败：${error.message}` }
      }
      this.registerViewer(viewer)
      const request = this.#createAssist({
        sessionId, desktop, target, mode: 'manual', title: '接管独立桌面', message: '',
        actionLabel: ASSIST_ACTION_DONE,
        timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0,
        viewer,
      })
      created = true
      viewer.settled.then((settled) => {
        if (settled.reason === 'done') return this.#finishAssist(request, { status: 'completed' })
        if (settled.reason === 'skipped' || settled.reason === 'cancelled') return this.#finishAssist(request, { status: 'skipped' })
        if (settled.reason === 'timeout') return this.#finishAssist(request, { status: 'timeout' })
        return this.#finishAssist(request, { status: 'transport' })
      })
      await this.#releaseHeld('user')
      this.#invalidateWindows()
      this.#bumpObservation()
      this.#syncPointerControl()
      return { ok: true, reused: false, assist: this.#assistView(request) }
    } finally {
      if (!created && viewer !== undefined) {
        this.#viewers.delete(viewer.ticket)
        void Promise.resolve(viewer.end('cancelled')).catch(() => {})
      }
      release()
    }
  }

  /**
   * 流重启会换原帧端口，桌面尺寸也可能一起变。观看端进程不重启，
   * 由输入桥把新端口与尺寸发过去，窗口里的连接自己断开重连。
   */
  #syncViewer() {
    const viewer = this.#viewer
    if (viewer === undefined) return false
    this.#viewerBridge?.setDesktopSize(this.#desktop.width, this.#desktop.height)
    if (!(this.#rawPort > 0) || viewer.rawPort === this.#rawPort) return false
    viewer.rawPort = this.#rawPort
    this.#viewerBridge?.setStreamPort(this.#rawPort)
    return true
  }

  /** 请求提示有结果了：面板提示撤下。 */
  #clearViewerRequest() {
    this.#viewerRequestAt = undefined
  }

  /**
   * 打开原生观看端。窗口模式下 agent 的 open 先出请求协助卡片，用户同意后直接开窗；
   * 用户自己点的入口（面板 / 画中画 / 卡片同意）直接开窗。
   */
  async openViewer({ userInitiated = false, agent, reason, sessionId, timeoutMs } = {}) {
    this.#touch()
    if (userInitiated) {
      this.#clearViewerRequest()
      return await this.#spawnViewerProcess({ title: '接管独立桌面', actionLabel: ASSIST_ACTION_DONE, mode: 'manual' })
    }
    if (!this.open) {
      return { ok: false, reason: 'session_closed', detail: '独立桌面没有打开：先打开独立桌面再开观看端' }
    }
    if (this.previewMode === 'client') {
      // 已经开着就照实回复开着的状态，不再让用户重复点一次；流若断了同时补充启动
      if (this.#viewer !== undefined && await this.#isViewerAlive(this.#viewer.pid)) {
        await this.#ensureStream()
        this.#syncViewer()
        this.#clearViewerRequest()
        return { ok: true, reused: true, ...await this.viewerStatus() }
      }
      const header = agent?.session?.header
      if (agent === undefined || header?.origin === 'subagent') {
        // 没有对话界面可投递卡片：退回面板提示
        this.#viewerRequestAt = Date.now()
        return {
          ok: false,
          reason: 'user_required',
          requested: true,
          detail: '桌面模式设成了窗口模式：已在面板请求用户点「打开接管窗口」，窗口起来后再继续',
        }
      }
      const release = this.#claimAssistSlot('virtual', 'desktop')
      if (release === undefined) {
        const busy = this.#assistFor('virtual', 'desktop')
        return {
          ok: false,
          reason: HANDOFF_REASONS.busy,
          detail: '这块桌面已经有一次请求协助在进行：等用户处理完再请求打开观看端',
          ...(busy === undefined ? {} : { assist: { id: busy.id, state: busy.state, title: busy.title } }),
        }
      }
      try {
        const request = this.#createAssist({
          sessionId: sessionId ?? header?.id ?? agent?.id,
          desktop: 'virtual',
          target: 'desktop',
          mode: 'viewer',
          title: ASSIST_ACTION_OPEN_VIEWER,
          message: assistMessage(reason),
          actionLabel: ASSIST_ACTION_OPEN_VIEWER,
          timeoutMs: positiveMs(timeoutMs, ASSIST_VIEWER_TIMEOUT_MS),
        })
        const outcome = await request.promise
        if (outcome.status === 'completed') {
          const opened = await this.#spawnViewerProcess({ title: '接管独立桌面', actionLabel: ASSIST_ACTION_DONE, mode: 'manual' })
          return opened.ok === true ? { ...opened, status: 'opened' } : opened
        }
        if (outcome.status === 'skipped') {
          return { ok: false, status: 'skipped', reason: 'user_skipped', detail: '用户跳过了打开接管窗口' }
        }
        return {
          ok: false,
          status: outcome.status,
          reason: outcome.status === 'timeout' ? 'user_timeout' : 'user_required',
          detail: outcome.status === 'timeout' ? '等用户确认打开接管窗口超时' : '打开接管窗口没有完成',
        }
      } finally {
        release()
      }
    }
    return await this.#spawnViewerProcess({ title: '接管独立桌面', actionLabel: ASSIST_ACTION_DONE, mode: 'manual' })
  }

  /** 起原生观看端进程：宿主侧起 pcwork-viewer.exe，画面直连流的原帧端口，输入走本机回环桥 */
  #spawnViewerProcess(options = {}) {
    if (this.#viewerSpawnPromise !== undefined) return this.#viewerSpawnPromise
    const pending = this.#spawnViewerProcessNow(options).finally(() => {
      if (this.#viewerSpawnPromise === pending) this.#viewerSpawnPromise = undefined
    })
    this.#viewerSpawnPromise = pending
    return pending
  }

  async #spawnViewerProcessNow({ title, actionLabel, mode } = {}) {
    if (!this.open) {
      return { ok: false, reason: 'session_closed', detail: '独立桌面没有打开：先打开独立桌面再开观看端' }
    }
    const stream = await this.#ensureStream()
    if (stream === undefined || !(this.#rawPort > 0)) {
      return {
        ok: false,
        reason: 'stream_unavailable',
        detail: `原帧通道没有起来：${this.#streamError ?? '未知原因'}；先 pcwork_session open 再看 status`,
      }
    }
    if (this.#viewer !== undefined && await this.#isViewerAlive(this.#viewer.pid)) {
      // 流可能刚重启过：把新的原帧端口补发给还开着的窗口
      this.#syncViewer()
      this.#viewerBridge?.setBanner(title, actionLabel, { force: true })
      this.#clearViewerRequest()
      return { ok: true, reused: true, ...await this.viewerStatus() }
    }
    if (this.#viewerBridge === undefined) {
      this.#viewerBridge = createViewerBridge({
        input: (action, params) => {
          this.#userInputAt = Date.now()
          return this.input(action, params)
        },
        clipboard: {
          read: () => this.clipboard(),
          write: (text) => this.setClipboard(text),
        },
        caret: () => this.#caret(),
        // 安全桌面盖住流画面时由桥推给观看端显示，输入仍走 this.input 的同一路由
        secure: {
          state: () => this.#secureService().state(),
          frame: () => this.#secureService().frame(),
        },
        controlHolder: () => this.#desktopControl().holder,
        onControl: (holder) => this.#onViewerControl(holder),
        onAction: (action) => this.#onViewerAction(action),
        onDisconnect: () => this.#onViewerDisconnect(),
        logger: this.#ctx.logger,
      })
    }
    this.#viewerBridge.setBanner(title, actionLabel)
    const { port, token } = await this.#viewerBridge.open()
    // 观看端按这两个数把窗口坐标换算回桌面像素，所以取桌面尺寸，不是流的输出尺寸
    const argv = [
      '--port', String(this.#rawPort),
      '--codec', 'h264',
      '--width', String(this.#desktop.width),
      '--height', String(this.#desktop.height),
      '--bridge', String(port),
      '--token', token,
      '--log', join(this.#options.logDir, 'viewer.log'),
    ]
    if (typeof title === 'string' && title.length > 0) argv.push('--banner', title)
    if (typeof actionLabel === 'string' && actionLabel.length > 0) argv.push('--action', actionLabel)
    const pid = this.#spawnViewer(this.#options.viewerPath, argv)
    this.#viewer = { pid, bridgePort: port, rawPort: this.#rawPort }
    // 窗口刚起来时控制权在 Agent 手里；用户点击画面后切换
    this.#windowControl = { holder: 'agent', epoch: ++this.#windowControlEpoch, pid }
    this.#viewerBridge.setStreamPort(this.#rawPort)
    this.#viewerBridge.setDesktopSize(this.#desktop.width, this.#desktop.height)
    this.#clearViewerRequest()
    return { ok: true, ...await this.viewerStatus() }
  }

  /** 关掉原生观看端：进程带走，输入桥一起停；有绑定它的请求协助时按跳过结算 */
  async closeViewer() {
    this.#touch()
    if (this.#viewerSpawnPromise !== undefined) await this.#viewerSpawnPromise.catch(() => {})
    const nativeRequest = this.#nativeAssist(true)
    if (nativeRequest !== undefined) this.#finishAssist(nativeRequest, { status: 'skipped' }, { keepWindow: true })
    return await this.#closeNativeWindow()
  }

  /** 只拆原生窗口与输入桥，不结算任何请求；窗口正在展示哪个请求由调用方决定 */
  async #closeNativeWindow() {
    const viewer = this.#viewer
    this.#viewer = undefined
    this.#clearViewerRequest()
    this.#windowControl = undefined
    this.#viewerBridge?.close()
    this.#syncPointerControl()
    if (viewer === undefined) return { ok: true, closed: false }
    await this.#run('taskkill.exe', ['/PID', String(viewer.pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
    return { ok: true, closed: true }
  }

  /** 观看端状态：进程还活着才算打开 */
  async viewerStatus() {
    const viewer = this.#viewer
    const alive = viewer !== undefined && await this.#isViewerAlive(viewer.pid)
    const status = { ok: true, open: alive }
    if (alive) status.pid = viewer.pid
    if (this.#rawPort > 0) status.rawPort = this.#rawPort
    const bridge = this.#viewerBridge?.state()
    if (bridge !== undefined) status.bridge = { connected: bridge.connected === true, rejected: bridge.rejected, port: bridge.port ?? null }
    // 窗口开着时控制权以窗口记录为准；窗口没开则看网页接管票据
    status.control = this.#desktopControl().holder ?? 'agent'
    Object.assign(status, viewerStatusFields(bridge, alive))
    return status
  }

  /**
   * 窗口把控制权交给用户，或用户点「交还桌面」还回 Agent。
   * 拒绝时回当前持有者，观看端据此把按钮切回正确状态。
   */
  #onViewerControl(holder) {
    // 用户点了窗口里的按钮，也算刚动过
    this.#userInputAt = Date.now()
    if (holder === 'user') {
      if (!this.open || this.#viewer === undefined) return { ok: false, holder: 'agent' }
      this.#windowControl = { holder: 'user', epoch: ++this.#windowControlEpoch, pid: this.#viewer.pid }
      this.#syncPointerControl()
      void this.#releaseHeld('user')
      return { ok: true }
    }
    if (this.#windowControl?.holder !== 'user') return { ok: false, holder: this.#windowControl?.holder ?? 'agent' }
    this.#windowControl = { holder: 'agent', epoch: ++this.#windowControlEpoch, pid: this.#windowControl.pid }
    this.#syncPointerControl()
    return { ok: true }
  }

  /** 观看端提示条上的操作：done 完成 / skip 关闭 / r 刷新画面 */
  #onViewerAction(action) {
    if (action === 'r') {
      this.#stream?.requestKeyframe?.()
      return
    }
    const request = this.#nativeAssist(true)
    if (request !== undefined) {
      void this.#completeAssist(request, action === 'done' ? 'completed' : 'skipped')
      return
    }
    if (action === 'done' || action === 'skip') void this.closeViewer()
  }

  /** 正在等原生观看端完成的请求协助 */
  #nativeAssist(openedOnly = false) {
    for (const request of this.#assists.values()) {
      if (request.state === 'pending' && request.native === true && request.nativeOpen === true) return request
    }
    if (openedOnly) return undefined
    for (const request of this.#assists.values()) {
      if (request.state === 'pending' && request.native === true) return request
    }
    return undefined
  }

  /** 窗口关掉等于交还；请求协助进行中关窗按跳过结算 */
  #onViewerDisconnect() {
    const request = this.#nativeAssist(true)
    if (request !== undefined) this.#finishAssist(request, { status: 'skipped' })
    if (this.#windowControl?.holder === 'user') {
      this.#windowControl = { holder: 'agent', epoch: ++this.#windowControlEpoch, pid: this.#windowControl.pid }
      this.#syncPointerControl()
    }
  }

  /** 读取独立桌面剪贴板的纯文本；超出上限时只回长度。轮询不计入空闲活动。 */
  async clipboard() {
    const helper = await this.#requireHelper()
    const reply = await helper.request('clipboard')
    return {
      seq: Number(reply.seq) || 0,
      length: Number(reply.length) || 0,
      text: typeof reply.text === 'string' ? reply.text : '',
    }
  }

  /** 把文本写进独立桌面剪贴板；空字符串清空。轮询不计入空闲活动。 */
  async setClipboard(text) {
    const helper = await this.#requireHelper()
    const reply = await helper.request('clipboard-set', { text: String(text ?? '') })
    return { seq: Number(reply.seq) || 0 }
  }

  /** 取消请求协助：Agent 主动收手，按会话归属取消全部匹配的 pending 请求并同步结算为 cancelled */
  async cancelAssist(params = {}) {
    this.#touch()
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    const target = params.target === 'desktop' ? 'desktop' : params.target === 'browser' ? 'browser' : undefined
    const sessionId = typeof params.sessionId === 'string' && params.sessionId.length > 0 ? params.sessionId : undefined
    const requests = [...this.#assists.values()].filter((item) => item.state === 'pending'
      && item.desktop === desktop
      && (target === undefined || item.target === target)
      && (sessionId === undefined || item.sessionId === sessionId))
    if (requests.length === 0) return { ok: true, desktop, state: 'idle', detail: '没有正在进行的请求协助' }
    for (const request of requests) {
      request.cancelledByAgent = true
      this.#finishAssist(request, { status: 'cancelled' })
    }
    return { ok: true, desktop, state: 'done', cancelled: requests.length, detail: '请求协助已经取消' }
  }

  /** 同源客户端（卡片 / 标签页）读取当前请求协助元数据（不含 viewer 活票据） */
  assistState() {
    return { ok: true, requests: [...this.#assists.values()].map((request) => this.#assistView(request)) }
  }

  /** 按需读取某条请求的接管画面地址：校验会话归属，防止跨会话拿 ticket 发键鼠 */
  assistViewer({ id, sessionId } = {}) {
    if (typeof id !== 'string' || id.length === 0) {
      return { ok: false, reason: 'assist_not_found', detail: '缺少请求协助 id' }
    }
    const request = this.#assists.get(id)
    if (request === undefined || request.state !== 'pending' || request.viewer === undefined) {
      return { ok: false, reason: 'assist_not_found', detail: '没有正在进行的接管画面' }
    }
    if (request.sessionId !== undefined && request.sessionId !== sessionId) {
      return { ok: false, reason: 'assist_forbidden', detail: '只能由发起这条请求的对话获取接管画面' }
    }
    return { ok: true, id: request.id, viewer: this.#viewerInfo(request.viewer, request.desktop === 'main') }
  }

  /** 同源事件通道：连上先推一次全量，之后每次变化推一次 */
  attachAssistEvents(request, socket, head) {
    let peer
    try {
      peer = WsConnection.accept(request, socket, head)
    } catch (error) {
      rejectUpgrade(socket, error?.status ?? 400, error?.message ?? '升级请求无效', error?.headers)
      return
    }
    this.#assistClients.add(peer)
    peer.onclose = () => { this.#assistClients.delete(peer) }
    peer.startHeartbeat()
    if (peer.sendText(JSON.stringify({ type: 'assist', ...this.assistState() })) === false) {
      this.#assistClients.delete(peer)
      peer.close(1011, 'assist push failed')
    }
  }

  #broadcastAssist() {
    if (this.#assistClients.size === 0) return
    const text = JSON.stringify({ type: 'assist', ...this.assistState() })
    for (const peer of this.#assistClients) {
      if (peer.sendText(text) === false) {
        this.#assistClients.delete(peer)
        peer.close(1011, 'assist push failed')
      }
    }
  }

  /** 同源客户端提交「操作完成」或「跳过」 */
  async completeAssist({ id, action, sessionId } = {}) {
    if (typeof id !== 'string' || id.length === 0) {
      return { ok: false, reason: 'assist_not_found', detail: '缺少请求协助 id' }
    }
    const request = this.#assists.get(id)
    if (request === undefined || request.state !== 'pending') {
      return { ok: false, reason: 'assist_not_found', detail: '没有正在进行的请求协助' }
    }
    if (request.sessionId !== undefined && request.sessionId !== sessionId) {
      return { ok: false, reason: 'assist_forbidden', detail: '只能由发起这条请求的对话完成或跳过' }
    }
    return await this.#completeAssist(request, action === 'skip' ? 'skipped' : 'completed')
  }

  #createAssist({ sessionId, desktop, target, mode, title, message, actionLabel, timeoutMs, viewer, native = false, port, urlContains, obstacle, recheck }) {
    const id = `assist-${++this.#assistSeq}`
    let resolve
    const promise = new Promise((done) => { resolve = done })
    const request = {
      id,
      sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined,
      desktop, target, mode, title, message, actionLabel,
      state: 'pending',
      createdAt: Date.now(),
      viewer, native, nativeOpen: false, nativeOpenPromise: undefined, port, urlContains, obstacle, recheck,
      cancelledByAgent: false,
      promise, resolve, timer: undefined,
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      request.timer = setTimeout(() => {
        if (request.state !== 'pending') return
        if (request.viewer !== undefined) void request.viewer.end('timeout').catch(() => {})
        else this.#finishAssist(request, { status: 'timeout' })
      }, Math.max(1000, timeoutMs))
      request.timer.unref?.()
    }
    this.#assists.set(id, request)
    this.#broadcastAssist()
    return request
  }

  #finishAssist(request, outcome, options = {}) {
    if (request === undefined || request.state !== 'pending') return false
    const finalOutcome = outcome.status === 'skipped' && outcome.obstacle === undefined && request.obstacle !== undefined
      ? { ...outcome, obstacle: request.obstacle }
      : outcome
    clearTimeout(request.timer)
    request.state = finalOutcome.status
    request.outcome = finalOutcome
    this.#assists.delete(request.id)
    if (request.viewer !== undefined) {
      this.#viewers.delete(request.viewer.ticket)
      if (request.viewer.state !== 'ended') {
        const reason = finalOutcome.status === 'completed' ? 'done' : finalOutcome.status === 'skipped' ? 'skipped' : finalOutcome.status === 'timeout' ? 'timeout' : 'cancelled'
        void request.viewer.end(reason).catch(() => {})
      }
    }
    // 只有正在原生窗口里展示的那条请求收尾才关窗：后台另一条收尾不能关掉别人在用的窗口，
    // 也不能走会反过来结算其它请求的 closeViewer 造成连锁跳过。
    const closeNative = options.keepWindow !== true && request.native === true && request.nativeOpen === true && this.#viewer !== undefined
    request.resolve(finalOutcome)
    if (closeNative) void this.#closeNativeWindow()
    this.#syncPointerControl()
    this.#broadcastAssist()
    return true
  }

  async #completeAssist(request, status) {
    if (request === undefined || request.state !== 'pending') {
      return { ok: false, reason: 'assist_not_found', detail: '没有正在进行的请求协助' }
    }
    // 窗口模式：观看端还没开时，卡片主按钮表示同意打开观看端
    if (request.native === true && request.nativeOpen !== true && status === 'completed') {
      if (request.nativeOpenPromise === undefined) {
        const pending = this.#openNativeForAssist(request).finally(() => {
          if (request.nativeOpenPromise === pending) request.nativeOpenPromise = undefined
        })
        request.nativeOpenPromise = pending
      }
      return await request.nativeOpenPromise
    }
    if (request.mode === 'viewer') {
      this.#finishAssist(request, { status })
      return { ok: true }
    }
    if (request.viewer !== undefined) {
      await request.viewer.end(status === 'completed' ? 'done' : 'skipped').catch(() => {})
      return { ok: true }
    }
    let probe
    let probeError
    if (status === 'completed' && request.target === 'browser') {
      if (typeof request.recheck === 'function') {
        try {
          probe = await request.recheck()
        } catch (error) {
          probeError = error?.message ?? String(error)
        }
      } else if (Number.isInteger(request.port) && request.port > 0) {
        try {
          probe = await this.#probePage(request.port, { urlContains: request.urlContains, timeoutMs: 5000 })
        } catch (error) {
          probeError = error.message
        }
      }
    }
    this.#finishAssist(request, {
      status,
      ...(probe === undefined ? {} : { probe }),
      ...(probeError === undefined ? {} : { probeError }),
      ...(request.obstacle === undefined ? {} : { obstacle: request.obstacle }),
    })
    return { ok: true }
  }

  async #openNativeForAssist(request) {
    const opened = await this.#spawnViewerProcess({ title: request.title, actionLabel: ASSIST_ACTION_COMPLETE, mode: 'assist' })
    if (opened.ok !== true) return { ok: false, reason: opened.reason ?? 'viewer_failed', detail: opened.detail ?? '打开接管窗口失败' }
    // 开窗期间请求可能已被跳过/取消：把刚开出来的原生窗口收掉，不能留着孤儿窗口
    if (request.state !== 'pending') {
      await this.#closeNativeWindow()
      return { ok: false, reason: 'assist_not_found', detail: '请求协助已结束' }
    }
    // 原生窗口只有一扇：切到新请求后，其它请求的「已开窗」标记同步收回，避免原生按钮结算到后台那条
    for (const other of this.#assists.values()) {
      if (other === request || other.nativeOpen !== true) continue
      other.nativeOpen = false
      if (other.state === 'pending') other.actionLabel = ASSIST_ACTION_OPEN_VIEWER
    }
    request.nativeOpen = true
    request.actionLabel = ASSIST_ACTION_COMPLETE
    this.#broadcastAssist()
    return { ok: true, opened: true }
  }

  #assistFor(desktop, target) {
    for (const request of this.#assists.values()) {
      if (request.state !== 'pending') continue
      if (request.desktop !== desktop) continue
      if (request.target !== target) continue
      return request
    }
    return undefined
  }

  /** 原子占位 (desktop, target)：#assistFor 只能查已建请求，准备阶段的 await 期间靠占位互斥 */
  #claimAssistSlot(desktop, target) {
    const key = `${desktop}:${target}`
    if (this.#assistFor(desktop, target) !== undefined || this.#assistPreparing.has(key)) return undefined
    const token = Symbol(key)
    this.#assistPreparing.set(key, token)
    return () => {
      if (this.#assistPreparing.get(key) === token) this.#assistPreparing.delete(key)
    }
  }

  #assistView(request) {
    return {
      id: request.id,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      desktop: request.desktop,
      target: request.target,
      mode: request.mode,
      title: request.title,
      message: request.message,
      actionLabel: request.actionLabel,
      state: request.state,
      createdAt: request.createdAt,
      hasViewer: request.viewer !== undefined,
    }
  }

  /** 扩展模式下用可见 DOM 快照构造与 CDP probe 同形的对象，供 detectObstacle 复检 */
  async #extensionPageProbe(actor) {
    const result = await this.browserExt.perform(actor, 'snapshot', { maxChars: 4000 })
    const raw = typeof result === 'string'
      ? result
      : typeof result?.text === 'string'
        ? result.text
        : typeof result?.snapshot === 'string' ? result.snapshot : JSON.stringify(result ?? '')
    return {
      url: String(result?.url ?? ''),
      title: String(result?.title ?? ''),
      text: raw.slice(0, 4000),
      passwordInputs: 0,
      frames: [],
    }
  }

  #assistResult(outcome, { desktop, target, port, page, focus }) {
    const status = outcome.status
    if (status === 'completed') {
      if (target === 'browser') {
        if (outcome.probeError !== undefined) {
          return {
            ok: false, desktop, state: 'done', status,
            ...(port === undefined ? {} : { port }),
            reason: HANDOFF_REASONS.transport,
            detail: `完成后读不到页面：${outcome.probeError}`,
            ...(page === undefined ? {} : { page }),
          }
        }
        if (outcome.probe !== undefined) {
          const nextPage = { url: String(outcome.probe.url ?? ''), title: String(outcome.probe.title ?? '') }
          const obstacle = detectObstacle(outcome.probe)
          if (obstacle !== undefined) {
            return {
              ok: false, desktop, state: 'done', status,
              ...(port === undefined ? {} : { port }),
              reason: HANDOFF_REASONS.stillBlocked,
              obstacle, page: nextPage,
              detail: '用户点了操作完成，但页面仍然停在需要处理的状态；可以把新证据发给用户，或再次请求协助',
            }
          }
          this.#invalidateWindows()
          this.#bumpObservation()
          return {
            ok: true, desktop, state: 'done', status, reason: 'ok',
            ...(port === undefined ? {} : { port }),
            page: nextPage,
            observation: this.#observe(),
            detail: '用户已经完成协助，旧的 token 与坐标全部作废，重新观测后再动手',
          }
        }
      }
      this.#invalidateWindows()
      this.#bumpObservation()
      return {
        ok: true, desktop, state: 'done', status, reason: 'ok',
        ...(port === undefined ? {} : { port }),
        ...(page === undefined ? {} : { page }),
        ...(focus === null || focus === undefined ? {} : { focus }),
        observation: this.#observe(),
        detail: '用户已经完成协助，旧的 token 与坐标全部作废，重新观测后再动手',
      }
    }
    if (status === 'skipped') {
      return {
        ok: true, desktop, state: 'done', status, reason: 'ok',
        ...(port === undefined ? {} : { port }),
        ...(page === undefined ? {} : { page }),
        ...(outcome.obstacle === undefined ? {} : { obstacle: outcome.obstacle }),
        detail: '用户跳过了本次协助；不要重复请求，按现状继续或向用户确认下一步',
      }
    }
    const reason = status === 'timeout' ? HANDOFF_REASONS.timeout : status === 'cancelled' ? HANDOFF_REASONS.cancelled : HANDOFF_REASONS.transport
    return {
      ok: false, desktop, state: 'done', status,
      ...(port === undefined ? {} : { port }),
      reason,
      detail: status === 'timeout' ? '等用户处理超时，本次协助已结束' : status === 'cancelled' ? '本次协助已取消' : '协助连接断开，本次协助已结束',
      ...(page === undefined ? {} : { page }),
    }
  }

  /** 预览流不是惰性的：会话起来时就起过；这里只处理「没起来 / 早退了」的情形 */
  async #ensureStream() {
    if (this.#stream !== undefined && this.#stream.alive === true) return this.#stream
    if (this.#stream !== undefined) this.#stream = undefined
    const sessionId = this.#sidecar?.sessionId
    if (!(sessionId > 0)) return undefined
    if (this.#streamPending !== undefined) {
      await this.#streamPending.catch(() => {})
      return this.#stream
    }
    this.#streamError = undefined
    await this.#startStream(sessionId).catch((error) => {
      this.#streamError = error.message
    })
    return this.#stream
  }

  #viewerInfo(viewer, headless = false) {
    const origin = this.#origin()
    return {
      url: externalOpenUrl(this.#ctx, viewer.viewerUrl(origin ?? '', this.#options.previewRoute), origin),
      wsUrl: `${origin ?? ''}${this.#options.previewRoute}/viewer.ws`,
      desktop: viewer.desktop,
      headless: headless === true,
      inputOnly: viewer.inputOnly === true,
      control: viewer.control,
      expiresAt: viewer.expiresAt,
      recommendedTimeoutMs: RECOMMENDED_TIMEOUT_MS,
    }
  }

  #origin() {
    const origin = this.#ctx.get?.('webServer')?.getOrigin?.()
    return typeof origin === 'string' && origin.length > 0 ? origin : undefined
  }

  /** 交接时把用户叫到窗口前：主桌面把窗口提上来，独立桌面给预览入口 */
  async #focusBrowserWindow(desktop, status) {
    if (desktop !== 'main') {
      return { ok: true, desktop, detail: '独立桌面不在用户看得见的屏幕上，用预览页看画面' }
    }
    const probe = await this.#mainBackend.run('uiProbe', { pid: status.pid })
    const windows = probe.windows ?? []
    const target = windows.find((win) => win.pid === status.pid) ?? windows[0]
    if (target === undefined) return { ok: false, desktop, detail: '没找到浏览器窗口' }
    const reply = await this.#mainBackend.run('focus', { hwnd: target.hwnd })
    // 用户正在打字时 Windows 前台锁不允许抢焦点：这时窗口只抬 Z 序并让任务栏闪，交给用户点一下。
    return {
      ok: reply.ok === true,
      hwnd: target.hwnd,
      title: target.title,
      foreground: reply.foreground === true,
      raised: reply.raised === true,
      flashed: reply.flashed === true,
      detail: reply.foreground === true ? '窗口已在前台' : '系统不允许抢焦点（用户正在其他窗口操作），已把窗口抬到最上层并让任务栏闪烁',
    }
  }

  /** 每个桌面的每类接管最多一条观看会话；按桌面与类别（可再按 mode）查找 */
  #viewerFor(desktop, kind = 'browser', mode) {
    for (const session of this.#viewers.values()) {
      if (session.desktop !== desktop) continue
      if ((session.target?.kind ?? 'browser') !== kind) continue
      if (mode !== undefined && session.target?.mode !== mode) continue
      return session
    }
    return undefined
  }

  /** 会话关闭或插件卸载：先同步按 cancelled 结算（viewer 随之关闭），避免 settled 抢先写成 handoff_transport */
  #endAssists() {
    const requests = [...this.#assists.values()]
    for (const request of requests) {
      request.cancelledByAgent = true
      this.#finishAssist(request, { status: 'cancelled' })
    }
  }

  /** 查某个桌面的浏览器还在不在。登记表落在 stateDir 上，插件热重载后照样查得到 */
  async browserStatus(params = {}) {
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    const status = await this.#browserRegistry().status(desktop)
    if (status.alive !== true) return { ok: true, ...status, channel: 'cdp' }
    return { ok: true, ...status, ...(await driverFields(status.port, this.#options.browserDriver)) }
  }

  /**
   * 起一个带 CDP 端口的独立浏览器，等到宿主侧真的能连上才返回。
   * 返回的 attachCommand 交给宿主侧挑中的驱动（playwright-cli 或 agent-browser）；端口只绑 loopback，
   * 但 loopback 跨 Windows 会话可达，这正是「宿主接管浏览器」能成立的原因。
   * 独立桌面走 helper 在子会话里起；主桌面在宿主进程自己这边起，不经 helper。
   */
  async openBrowser(params = {}, actor, identity = {}) {
    this.#assertOwner(actor, '浏览器', identity)
    this.#touch()
    const owner = typeof actor === 'string' && actor.length > 0 ? actor : this.#owner
    const agentName = typeof identity.ownerName === 'string' && identity.ownerName.length > 0 ? identity.ownerName : owner
    const agentKind = identity.agentKind === 'subagent' ? 'subagent' : 'root'
    const ownerSession = typeof identity.sessionId === 'string' && identity.sessionId.length > 0 ? identity.sessionId : owner
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    let helper
    if (desktop === 'virtual') {
      if (this.#sidecar === undefined) {
        const error = new Error(this.#closedMessage('会话未打开：先 open'))
        error.code = 'session_closed'
        throw error
      }
      helper = await this.#requireHelper()
    }
    const exe = detectBrowserExe(this.#options.browserPath)
    if (exe === undefined) {
      const error = new Error('没找到 Chrome/Edge：用 browserPath 配置指定可执行文件')
      error.code = 'browser_missing'
      throw error
    }
    const registry = this.#browserRegistry()
    // 同一个桌面只留一个实例：已经活着就直接把接管命令交回去，避免抢同一个 profile
    const running = await registry.status(desktop)
    if (running.alive) {
      return {
        ok: true,
        pid: running.pid,
        port: running.port,
        browser: running.browser ?? '',
        exe,
        userDataDir: running.profileDir ?? this.#profileFor(desktop),
        ...(await driverFields(running.port, this.#options.browserDriver)),
        desktop,
        headless: running.headless === true,
        reused: true,
        since: running.since,
        ...(running.owner === undefined ? {} : { owner: running.owner }),
        ...(running.agentName === undefined ? {} : { agentName: running.agentName }),
        ...(running.sessionId === undefined ? {} : { sessionId: running.sessionId }),
      }
    }
    // 旧实例已经不在（或即将重开）：它的画中画帧流先断，避免新实例继承失效连接
    await this.#stopBrowserWatch(desktop)
    const port = await pickPort(this.#options.browserDebugPort)
    if (port === undefined) {
      const error = new Error(`端口 ${this.#options.browserDebugPort} 起连续 ${PORT_SPAN} 个都被占用：先关掉占用的浏览器`)
      error.code = 'browser_port_busy'
      throw error
    }
    const profileDir = this.#profileFor(desktop)
    const argv = browserLaunchArgs(
      { ...this.#options, desktopWidth: this.#desktopRequest.width, desktopHeight: this.#desktopRequest.height },
      params.url,
      {
        port,
        profileDir,
        proxy: params.proxy,
        headless: params.visible === false,
        windowSize: Array.isArray(params.windowSize) ? params.windowSize : undefined,
      },
    )
    if (typeof params.downloadDir === 'string' && params.downloadDir.length > 0) {
      await writeDownloadPrefs(profileDir, params.downloadDir)
    }
    let pid
    if (desktop === 'main') {
      // 主桌面就是宿主所在的会话，直接起进程；Low 标签问题也不存在（宿主本身是 Medium）
      pid = spawnDetached(exe, argv)
    } else {
      // 子会话里 Chrome 也是 Low 完整性：profile 目录不开放给 Low 写，ProcessSingleton 锁文件就会失败
      // （`Lock file can not be created: 拒绝访问 (0x5)` → exit 21 秒退），CDP 端口永远起不来。
      await writableForLowIntegrity(profileDir, (message) => this.#ctx.logger?.warn?.(`[pcwork] ${message}`))
      const reply = await helper.request('launch', { exe, args: joinCommandLine(argv) })
      pid = reply.pid
    }
    // 记下 pid：万一端口没起来（或被外部抢走），close 时还能按 pid 精确收尾
    const headless = params.visible === false
    this.#browser = { pid, port, desktop, headless, owner, agentName, agentKind, sessionId: ownerSession }
    this.#invalidateWindows()
    let version
    try {
      version = await probeCdp(port, this.#options.cdpProbeTimeoutMs)
    } catch (error) {
      const failure = new Error(`浏览器已启动（pid ${pid}）但调试端口没就绪：${error.message}`)
      failure.code = 'browser_not_ready'
      throw failure
    }
    await registry.record(desktop, {
      port, pid, profileDir, exe, browser: version.Browser ?? '', headless,
      owner, agentName, agentKind, sessionId: ownerSession,
    })
    return {
      ok: true,
      pid,
      port,
      browser: version.Browser ?? '',
      exe,
      userDataDir: profileDir,
      ...(await driverFields(port, this.#options.browserDriver)),
      desktop,
      headless,
    }
  }

  /** 关掉某个桌面的浏览器：pid 精确杀，没有 pid 就按独占的 profile 目录反查 */
  async closeBrowser(params = {}, actor, identity = {}) {
    this.#assertOwner(actor, '浏览器', identity)
    this.#touch()
    this.#invalidateWindows()
    const desktop = params.desktop === 'main' ? 'main' : 'virtual'
    const viewer = this.#viewerFor(desktop, 'browser')
    if (viewer !== undefined) {
      await viewer.end('transport').catch(() => {})
      this.#viewers.delete(viewer.ticket)
    }
    await this.#stopBrowserWatch(desktop)
    const registry = this.#browserRegistry()
    const known = this.#browser !== undefined && this.#browser.desktop === desktop ? this.#browser : await registry.get(desktop)
    const port = known?.port ?? this.#options.browserDebugPort
    if (!(await portAlive(port))) {
      if (known === undefined) return { ok: true, closed: false, desktop, port, reason: 'not_listening', channel: 'cdp' }
      await registry.forget(desktop)
      this.#browser = undefined
      return { ok: true, closed: false, desktop, port, reason: 'not_listening', channel: 'cdp' }
    }
    const pid = known?.pid
    let method = 'none'
    if (pid !== undefined) {
      if (known?.headless === true) {
        // 无头实例没有窗口，WM_CLOSE 那条路走不通：直接连子进程一起强杀，省掉 5 秒干等
        await this.#taskkill(desktop, `/PID ${pid} /T /F`).catch(() => {})
        method = 'force'
      } else {
        await this.#taskkill(desktop, `/PID ${pid}`).catch(() => {})
        method = 'wm-close'
        if (!(await waitPortClosed(port, 5000))) {
          await this.#taskkill(desktop, `/PID ${pid} /T /F`).catch(() => {})
          method = 'force'
        }
      }
    } else {
      // 插件重载过，pid 丢了：按 profile 目录反查。profile 目录是这条通道独占的，
      // 不会命中用户自己在主桌面开的 Chrome（那些用的是 %USERPROFILE%\...\User Data）。
      const dir = known?.profileDir ?? this.#profileFor(desktop)
      await this.#taskkill(desktop, undefined, killByProfileCommand(dir)).catch(() => {})
      method = 'profile-match'
    }
    if (!(await waitPortClosed(port, 5000))) {
      if (pid === undefined) {
        // 端口还在听，但不是我们这次起的进程（profile 反查也没有命中）：不冒充关成功
        return { ok: true, closed: false, desktop, port, reason: 'unknown_owner', channel: 'cdp' }
      }
      const error = new Error(`端口 ${port} 仍然在听：浏览器没退干净`)
      error.code = 'browser_close_timeout'
      throw error
    }
    await registry.forget(desktop)
    this.#browser = undefined
    return { ok: true, closed: true, desktop, port, pid, method, channel: 'cdp' }
  }

  /** 主桌面的进程由宿主自己收：容器里的 helper 管不到宿主会话里的浏览器 */
  async #taskkill(desktop, args, script) {
    if (desktop === 'main') {
      if (script !== undefined) return await this.#run('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true })
      return await this.#run('taskkill.exe', args.split(' '), { windowsHide: true })
    }
    // 内部清理固定走系统自带的 5.1，与工具层的 pwsh 无关
    if (script !== undefined) return await this.exec({ command: script, shell: 'powershell', timeoutMs: 10000 })
    return await this.exec({ command: `taskkill ${args}`, timeoutMs: 5000 })
  }

  /** 两个桌面各用一份 profile：共享同一份会撞 Chromium 的单例锁，第二个实例直接起不来 */
  #profileFor(desktop) {
    const base = this.#options.browserProfileDir
    return desktop === 'main' ? `${base}-main` : base
  }

  #browserRegistry() {
    if (this.#browsers === undefined) {
      this.#browsers = createBrowserRegistry({ stateDir: this.#options.stateDir, logger: this.#ctx.logger })
    }
    return this.#browsers
  }

  // 启动器（SYSTEM 服务）是否可用：60 秒缓存，避免每次投递都多一次管道往返
  async #launcherAvailable() {
    if (this.#launcherOk !== undefined && Date.now() - this.#launcherCheckedAt < 60000) {
      return this.#launcherOk
    }
    const { caps, clientSession, error } = await launcherCaps()
    this.#launcherOk = caps !== undefined
    this.#launcherError = error
    this.#launcherCheckedAt = Date.now()
    if (clientSession !== undefined) this.#hostSession = clientSession
    return this.#launcherOk
  }

  // 投递动作的会话闸门：目标会话必须是子会话。宿主会话取不到就拒绝，
  // 因为无从判断这次动作会不会落到用户正在用的桌面上。
  async #assertChildSession(session, action) {
    if (this.#hostSession === undefined) {
      const { caps, clientSession, error } = await launcherCaps()
      if (caps === undefined) {
        const failure = new Error(launcherUnavailableMessage(error, await launcherStatus()))
        failure.code = 'launcher_unavailable'
        throw failure
      }
      if (clientSession !== undefined) this.#hostSession = clientSession
    }
    return assertChildSession({ session, hostSession: this.#hostSession, action })
  }

  // 用启动器在「本会话」里投递一个进程：会话号取自 helper 自报的 session，
  // 这样插件侧不需要记录 Windows 会话号。
  async #spawnViaLauncher(exe, args, il) {
    const { info, session } = await this.#helperSession('投递程序')
    // pid 既是 token 来源也是会话线索：helper 的 token 是会话里最稳的一个
    const reply = await launchViaLauncher({ pid: Number(info.pid), session, exe, args, il })
    assertSpawnedSession({ requested: session, actual: Number(reply?.session), action: '投递程序' })
    return reply
  }

  /** 安全桌面桥按需创建：没有 UAC 时它只做一次轻量状态检查，不干扰普通预览 */
  #secureService() {
    if (this.#secure === undefined) {
      this.#secure = new SecureDesktop(this.#ctx, this.#options)
      void this.#secure.warm()
    }
    return this.#secure
  }

  /**
   * UAC 同意窗口出现时，键鼠必须送进安全桌面，普通 helper 的输入到不了那里。
   * 状态查询可能带着上一次的 active 结果，helper 回报已关闭时回落普通通道。
   */
  async #secureInput(command, params) {
    if (!SECURE_INPUT_COMMANDS.has(command)) return undefined
    const secure = this.#secureService()
    let state
    try {
      state = await secure.stateWithin(SECURE_INPUT_STATE_WAIT_MS)
      if (state.active !== true && (state.available !== true || secure.recentlyActive())) {
        state = await secure.stateWithin(SECURE_INPUT_RECHECK_MS, { force: true })
      }
    } catch {
      return undefined
    }
    if (state.active !== true) return undefined
    const payload = { cmd: command }
    if (command === 'type') payload.text = String(params.text ?? '')
    if (command === 'paste') {
      payload.text = String(params.text ?? '')
      payload.restore = params.restore === true
    }
    if (command === 'key' || command === 'keydown' || command === 'keyup') payload.vk = Math.round(params.vk)
    if (command === 'click' || command === 'mousedown' || command === 'mouseup' || command === 'move') {
      payload.x = Math.round(Number(params.x))
      payload.y = Math.round(Number(params.y))
      if (command !== 'move') payload.button = String(params.button ?? 'left')
    }
    if (command === 'wheel') {
      payload.delta = Math.round(Number(params.delta) || 0)
      payload.horizontal = params.horizontal === true
    }
    if (command === 'drag') {
      for (const field of ['x1', 'y1', 'x2', 'y2']) payload[field] = Math.round(Number(params[field]))
      if (params.steps !== undefined) payload.steps = Math.round(Number(params.steps))
      if (params.holdMs !== undefined) payload.holdMs = Math.round(Number(params.holdMs))
    }
    if (command === 'chord') {
      payload.vk = Math.round(Number(params.vk))
      payload.modifiers = Array.isArray(params.modifiers) ? params.modifiers.map((item) => Math.round(Number(item))) : []
    }
    let reply
    try {
      reply = await secure.input(payload)
    } catch (error) {
      // 状态查询拿的是上一次 active，真正投递时 UAC 已经关闭：交回普通通道
      if (error.code === 'secure_inactive') return undefined
      throw error
    }
    this.#invalidateWindows()
    return { ...reply, channel: 'secure', elevated: true }
  }

  /**
   * 高权限窗口的输入：Low/Medium 的 SendInput 会被 UIPI 丢掉，这里常驻一个 High helper，
   * 输入经文件投递、结果回读。helper 只在子会话自己的 Default 桌面里发键鼠，
   * 不打开控制台会话的输入桌面。
   */
  async #inputElevated(command, params) {
    if (!(await this.#launcherAvailable())) {
      const error = new Error('高权限输入需要启动器服务：先安装 pcwork-launch')
      error.code = 'elevated_unavailable'
      throw error
    }
    const relay = await this.#ensureInputRelay()
    const info = await this.#relayCall(relay, { cmd: 'info' })
    // 高权限 helper 若不在子会话里，注入会落到控制台主桌面：宁可拒绝也不发
    if (Number(info.session) !== relay.session) {
      const error = new Error('高权限输入中继不在当前子会话：已拒绝发送，避免输入落到主桌面')
      error.code = 'elevated_input_wrong_session'
      throw error
    }
    if (command !== 'move' && Number(info.foregroundSession) !== relay.session) {
      const error = new Error('当前子会话没有前台窗口：先激活目标窗口再输入')
      error.code = 'elevated_input_no_foreground'
      throw error
    }
    const request = { cmd: command }
    for (const field of ['text', 'x', 'y', 'button', 'delta', 'vk', 'x1', 'y1', 'x2', 'y2', 'steps', 'holdMs']) {
      if (params[field] !== undefined) request[field] = params[field]
    }
    if (params.horizontal !== undefined) request.horizontal = params.horizontal === true
    if (Array.isArray(params.modifiers)) request.modifiers = params.modifiers
    const reply = await this.#relayCall(relay, request)
    this.#invalidateWindows()
    if (reply?.ok === false && reply.error === 'elevated_input_wrong_session') {
      const error = new Error('高权限输入中继的桌面不属于当前子会话：已拒绝发送，避免输入落到别的会话')
      error.code = 'elevated_input_wrong_session'
      throw error
    }
    // 接管来的中继没有 spawned.il：不能把 undefined 带进回包
    return { ...reply, channel: 'high', elevated: true, ...(relay.il === undefined ? {} : { il: relay.il }) }
  }

  /**
   * 接管上一次运行留下的中继。ready.json 里的 pid 可能已被复用，用一次 info 请求确认对端真的在：
   * 只有它按 token 回了本会话的 info，才算活着的中继。
   */
  async #adoptInputRelay(dir, session) {
    let ready
    try {
      ready = JSON.parse(await readFile(join(dir, 'ready.json'), 'utf8'))
    } catch {
      return undefined
    }
    if (ready?.ok !== true || Number(ready.session) !== session || typeof ready.token !== 'string') return undefined
    const relay = { pid: Number(ready.pid), dir, token: ready.token, session }
    const probe = await this.#relayCall(relay, { cmd: 'info' }, 800).catch(() => undefined)
    return Number(probe?.session) === session ? relay : undefined
  }

  /** 清掉上一轮留下的请求与结果：残留的 res-<id> 会被当成新请求的应答 */
  async #clearRelayDir(dir) {
    for (const name of await readdir(dir).catch(() => [])) {
      if (name.startsWith('cmd-') || name.startsWith('res-') || name === 'stop')
        await rm(join(dir, name), { force: true }).catch(() => {})
    }
  }

  async #ensureInputRelay() {
    const alive = this.#inputRelay !== undefined && (() => {
      try {
        process.kill(this.#inputRelay.pid, 0)
        return true
      } catch {
        return false
      }
    })()
    if (alive) return this.#inputRelay
    const { info, session } = await this.#helperSession('高权限输入中继')
    // 目录按会话分：两个会话各有一个中继，不会抢同一批请求文件
    const dir = inputRelayDir(this.#options.stateDir, session)
    await mkdir(dir, { recursive: true })
    await this.#clearRelayDir(dir)
    // 上一个插件进程留下的中继可能还在跑：接过来。再起一个会和它抢 cmd-*.json，
    // 抢输的那个回 bad_token，输入就白丢了
    const adopted = await this.#adoptInputRelay(dir, session)
    if (adopted !== undefined) {
      this.#inputRelay = adopted
      return adopted
    }
    for (const stale of ['ready.json', 'stop']) await rm(join(dir, stale), { force: true }).catch(() => {})
    const token = randomBytes(16).toString('hex')
    const args = ['--input-relay', dir, '--input-token', token].map(quoteArg).join(' ')
    const spawned = await spawnWithToken({
      pid: Number(info.pid),
      session,
      exe: this.#options.helperPath,
      args,
    })
    await this.#requireElevated(spawned, session)
    const ready = await pollJsonFile(join(dir, 'ready.json'), Date.now() + 5000, (value) => value?.token === token)
    if (ready !== undefined) {
      const relay = { pid: Number(spawned.pid), dir, token, il: spawned.il, session }
      this.#inputRelay = relay
      return relay
    }
    await this.#killElevated(Number(spawned.pid), session).catch(() => {})
    const error = new Error('高权限输入中继没有启动')
    error.code = 'elevated_input_unavailable'
    throw error
  }

  /** 中继用文件对传命令与结果；结果文件出现才算执行完成 */
  async #relayCall(relay, request, timeoutMs = 5000) {
    const id = String(++this.#inputSeq).padStart(8, '0')
    const requestPath = join(relay.dir, `cmd-${id}.json`)
    const resultPath = join(relay.dir, `res-${id}.json`)
    // 中继把 id 原样回显，带前导零的字符串会拼出非法 JSON
    // 中继每 8ms 扫一次 cmd-*.json：直接写目标文件会被它读到半截，先写临时文件再改名
    await writeFile(`${requestPath}.tmp`, JSON.stringify({ ...request, token: relay.token, id: Number(id) }), 'utf8')
    await rename(`${requestPath}.tmp`, requestPath)
    const reply = await pollJsonFile(resultPath, Date.now() + timeoutMs)
    if (reply !== undefined) {
      await rm(resultPath, { force: true }).catch(() => {})
      await rm(requestPath, { force: true }).catch(() => {})
      return reply
    }
    await rm(requestPath, { force: true }).catch(() => {})
    const error = new Error('高权限输入没有在限定时间内返回结果')
    error.code = 'elevated_input_timeout'
    throw error
  }

  async input(command, params) {
    // key 带上非空 modifiers 时归一成 chord：普通 helper、UAC 安全桌面与高权限中继都认 chord，
    // 不必让最自然的组合键写法失败一次再重发
    if (command === 'key' && Array.isArray(params?.modifiers) && params.modifiers.length > 0) {
      command = 'chord'
      params = { ...params, modifiers: params.modifiers.map((vk) => Math.round(Number(vk))).filter((vk) => vk > 0) }
    }
    this.#touch()
    const secureReply = await this.#secureInput(command, params)
    if (secureReply !== undefined) return secureReply
    // 只有明确要求高权限输入才换 High 通道：普通输入在 Medium 下覆盖面更广
    if (params?.elevated === true && command !== 'launch') return await this.#inputElevated(command, params)
    let reply
    try {
      reply = await this.#inputViaHelper(command, params)
    } catch (error) {
      // HelperClient 把 ok:false 的应答转成异常，needs_high 就藏在这里
      if (needsHighChannel(error)) return await this.#inputElevated(command, params)
      throw error
    }
    // 前台或目标窗口是提权窗口时 Medium 的注入会被 UIPI 丢掉，helper 回 needs_high：换 High 中继重投
    if (needsHighChannel(reply)) return await this.#inputElevated(command, params)
    return reply
  }

  async #inputViaHelper(command, params) {
    // 投递给 Medium 窗口时 Low 的 SendInput 会被 UIPI 丢掉，得换 Medium helper
    const ui = command === 'launch' ? undefined : await this.#uiHelperFor(params)
    const helper = ui?.helper ?? (await this.#requireHelper())
    // 除了移动光标，任何输入都会改 UI：缓存里的窗口表按定义就已经旧了
    if (command !== 'move') this.#invalidateWindows()
    if (command === 'type') return this.#withChannel(await helper.request('type', { text: String(params.text ?? '') }), ui?.via)
    if (command === 'paste') {
      return this.#withChannel(await helper.request('paste', {
        text: String(params.text ?? ''),
        restore: params.restore === true,
      }, this.#options.uiTimeoutMs), ui?.via)
    }
    if (command === 'key') return this.#withChannel(await helper.request('key', { vk: Math.round(params.vk) }), ui?.via)
    if (command === 'keydown' || command === 'keyup') {
      return this.#withChannel(await helper.request(command, { vk: Math.round(params.vk) }), ui?.via)
    }
    if (command === 'mousedown' || command === 'mouseup') {
      return this.#withChannel(await helper.request(command, {
        button: String(params.button ?? 'left'),
        x: Math.round(Number(params.x)),
        y: Math.round(Number(params.y)),
      }), ui?.via)
    }
    if (command === 'launch' && params.aumid) {
      // 打包应用（MSIX）只能由会话内的 Medium 进程触发激活
      if (!(await this.#launcherAvailable())) {
        const error = new Error('打包应用需要启动器服务：先安装 pcwork-launch（一次性提权）')
        error.code = 'packaged_unsupported'
        throw error
      }
      const helper = await this.#requireHelper()
      const info = await helper.request('info')
      const spawned = await activateViaLauncher({ pid: Number(info.pid), session: Number(info.session), aumid: String(params.aumid) })
      return { ok: true, ...spawned, via: 'launcher-activate' }
    }
    if (command === 'launch') {
      const exe = String(params.exe)
      const args = String(params.args ?? '')
      const il = params.il === 'low' ? 'low' : 'medium'
      // 装了启动器服务就优先走它：Medium 进程才有 shell/打包应用能力（explorer 也能活）；
      // 没装就退回 helper 的 CreateProcess（Low，打包应用会秒退，调用方看到 via:'helper'）。
      if (await this.#launcherAvailable()) {
        try {
          const spawned = await this.#spawnViaLauncher(exe, args, il)
          return { ok: true, ...spawned, via: 'launcher', direct: true, focused: false }
        } catch (error) {
          // 会话闸门拒掉的动作不能退回 helper：helper 就在那个会话里，退回去等于绕开闸门
          if (SESSION_GUARD_CODES.has(error.code)) throw error
          const fallback = await helper.request('launch', { exe, args })
          return { ...fallback, via: 'helper', degraded: error.code ?? 'launcher_failed', degradedDetail: error.message }
        }
      }
      return { ...(await helper.request('launch', { exe, args })), via: 'helper' }
    }
    if (command === 'move') {
      return this.#withChannel(await helper.request('move', { x: Math.round(params.x), y: Math.round(params.y) }), ui?.via)
    }
    if (command === 'moveRelative') {
      return this.#withChannel(await helper.request('moveRelative', {
        dx: Math.round(Number(params.dx) || 0),
        dy: Math.round(Number(params.dy) || 0),
        steps: Math.round(Number(params.steps) || 10),
      }), ui?.via)
    }
    if (command === 'wheel') {
      return this.#withChannel(await helper.request('wheel', {
        delta: Math.round(Number(params.delta) || 0),
        horizontal: params.horizontal === true,
        // helper 的滚轮落在当前光标位置：接管页给坐标时先把它挪过去
        ...(Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))
          ? { x: Math.round(Number(params.x)), y: Math.round(Number(params.y)) }
          : {}),
      }), ui?.via)
    }
    if (command === 'drag') {
      return this.#withChannel(await helper.request('drag', {
        x1: Math.round(Number(params.x1) || 0),
        y1: Math.round(Number(params.y1) || 0),
        x2: Math.round(Number(params.x2) || 0),
        y2: Math.round(Number(params.y2) || 0),
        steps: Math.round(Number(params.steps) || 12),
        holdMs: Math.round(Number(params.holdMs) || 0),
      }), ui?.via)
    }
    if (command === 'chord') {
      const modifiers = Array.isArray(params.modifiers) ? params.modifiers.map((vk) => Math.round(Number(vk))).filter((vk) => vk > 0) : []
      if (modifiers.length === 0) {
        const error = new Error('chord 需要 modifiers 数组（虚拟键码）')
        error.code = 'modifiers_required'
        throw error
      }
      return this.#withChannel(await helper.request('chord', { modifiers, vk: Math.round(Number(params.vk) || 0) }), ui?.via)
    }
    if (command === 'hold') {
      return this.#withChannel(await helper.request('hold', {
        x: Math.round(Number(params.x) || 0),
        y: Math.round(Number(params.y) || 0),
        ms: Math.round(Number(params.ms) || 500),
      }), ui?.via)
    }
    return this.#withChannel(await helper.request('click', {
      x: Math.round(params.x ?? 0),
      y: Math.round(params.y ?? 0),
      button: String(params.button ?? 'left'),
    }), ui?.via)
  }

  /** 回包里标上服务这次调用的通道：埋点按它分通道统计，调用方也能看出有没有降级 */
  #withChannel(reply, channel) {
    return channel === undefined ? reply : { ...reply, channel }
  }

  /** 把侧车的预览页与无损帧挂到 DSH 的 HTTP 服务上，浏览器不需要额外端口 */
  async proxyPreview(request) {
    const url = new URL(request.url, 'http://pcwork.local')
    const suffix = url.pathname.startsWith(this.#options.previewRoute)
      ? url.pathname.slice(this.#options.previewRoute.length)
      : url.pathname
    if (suffix === '/viewer/' || suffix === '/viewer') return this.#viewerPage(request)
    if (suffix === '/secure' || suffix === '/secure/') return this.#securePage(request)
    if (suffix === '/secure/state') return await this.#secureState(request)
    if (suffix === '/secure/frame.jpg') return await this.#secureFrame(request)
    this.#touch()
    // 目录本身返回预览页：页内一律用相对地址，因此挂在任何前缀下都能用
    if (suffix === '' || suffix === '/') {
      return new Response(previewPage({
        ...this.#options,
        desktopWidth: this.#desktop.width,
        desktopHeight: this.#desktop.height,
        secureKey: this.#previewKey,
      }), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    if (this.#sidecar === undefined) return new Response('会话未打开', { status: 404 })
    const token = this.#sidecar.previewToken
    if (typeof token !== 'string' || token.length === 0) {
      return new Response('预览令牌没有拿到，无法打开预览：重新打开独立桌面后再试', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    const target = new URL(`http://127.0.0.1:${this.#sidecar.port}${suffix}`)
    target.search = url.search
    target.searchParams.set('token', token)
    const upstream = await fetch(target)
    const headers = new Headers()
    for (const name of ['content-type', 'cache-control']) {
      const value = upstream.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  }

  /** 安全桌面页只允许同源嵌入；带票据时按接管票据校验 */
  #securePage(request) {
    if (!this.#secureTicketOk(request)) {
      return new Response('Unauthorized', { status: 403, headers: { 'cache-control': 'no-store' } })
    }
    return new Response(securePage({ apiRoute: this.#options.apiRoute }), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        // 面板的父页面是 dsh-app://app，和 HTTP 预览路由不同源；放开这个 scheme 才能嵌 iframe。
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'self' dsh-app:",
      },
    })
  }

  /**
   * 安全桌面这几个端点会直接点 UAC 的「是」，必须挡住别的网页：
   * 校验本进程生成的预览凭据，或接管页的票据。缺凭据时一律拒绝。
   */
  #secureTicketOk(request) {
    const params = new URL(request.url, 'http://pcwork.local').searchParams
    const key = params.get('k')
    if (key !== null && key === this.#previewKey) return true
    const ticket = params.get('ticket')
    return ticket !== null && this.viewerSession(ticket) !== undefined
  }

  async #secureState(request) {
    if (!this.#secureTicketOk(request)) return new Response('Unauthorized', { status: 403 })
    const state = await this.#secureService().state().catch((error) => ({ available: false, active: false, error: error.message }))
    return Response.json(state, { headers: { 'cache-control': 'no-store' } })
  }

  async #secureFrame(request) {
    if (!this.#secureTicketOk(request)) return new Response('Unauthorized', { status: 403 })
    const bytes = await this.#secureService().frame().catch(() => null)
    if (bytes === null) return new Response('', { status: 404 })
    return new Response(bytes, {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' },
    })
  }

  /**
   * 安全桌面的 HTTP 输入入口。预览路由只能 GET/HEAD，输入走面板 API 的 POST。
   * @param {Record<string, unknown>} payload 与 helper secure-input 命令同形
   */
  async secureInput(payload) {
    return await this.#secureService().input(payload)
  }

  async #endViewers(reason) {
    const viewers = [...this.#viewers.values()]
    this.#viewers.clear()
    await Promise.all(viewers.map((viewer) => viewer.end(reason).catch(() => {})))
    this.#syncPointerControl()
  }

  async dispose() {
    for (const peer of this.#assistClients) {
      try { peer.close(1001, 'session manager disposed') } catch { /* 已断开的连接忽略 */ }
    }
    this.#assistClients.clear()
    if (this.#logTimer !== undefined) {
      clearInterval(this.#logTimer)
      this.#logTimer = undefined
    }
    await this.#stopBrowserWatch('virtual')
    await this.#stopBrowserWatch('main')
    await this.#secure?.dispose()
    this.#endAssists()
    await this.#endViewers('disposed')
    await this.closeViewer()
    try { await this.closeSession() } catch (error) {
      this.#ctx.logger?.warn?.(`[pcwork] 收尾失败：${error.message}`)
    }
    // 主桌面 broker 不挂在子会话上，会话关掉它照旧活着；插件卸载时得单独收掉，否则管道会留住进程
    this.#mainBackend.close()
    // WebRTC 的日志回调同理：流已经停掉，原生库的后台线程要在这里收掉
    cleanupWebRtc()
  }
}
