// 配置 → 运行期选项的纯函数映射：这里只做推导，不读磁盘、不写死任何运行期值。
// 所有可调项都来自插件 Config；本文件里的字面量只作为「用户没有填写」时的默认值，且集中在此处便于审计。
import { randomBytes } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件包根目录（由本文件位置推导，不用绝对路径常量） */
export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const fallback = {
  nativeDir: () => join(packageRoot, 'native', 'out'),
  stateDir: () => join(homedir(), '.dsh', 'pcwork'),
}

/** auto 编码器阶梯：NVENC → QSV → 软编。硬件编码不可用时 ffmpeg 会退出，由调用方换下一个 */
const ENCODERS_BY_CODEC = {
  h264: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'],
  hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'],
  av1: ['av1_nvenc', 'av1_qsv', 'av1_amf', 'libsvtav1'],
}

// 出流码率的默认值：每像素每帧 0.25 bit，1080p30 约 15.6Mbps、1440p60 约 55Mbps。
// 上下限挡住极小桌面与 4K 高帧率两端，避免编码器被压满或码率低到没有意义。
const BITS_PER_PIXEL = 0.25
const BITRATE_MIN = 4_000_000
const BITRATE_MAX = 60_000_000

// 自动挡的升级顺序：能上 AV1 就 AV1，其次 HEVC，最后 H.264；同一档位先试三家硬件，
// 软编只保留 H.264 作为后备（软编 AV1/HEVC 在 1080p 实时场景里撑不住）。
const AUTO_ENCODER_LADDER = [
  'av1_nvenc', 'hevc_nvenc', 'av1_qsv', 'hevc_qsv', 'av1_amf', 'hevc_amf',
  'h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264',
]

/** 跟随控制台时的桌面宽度上限：抓帧与 PNG 编码耗时随像素数线性增长，4K 控制台单次快照会接近一秒 */
const DESKTOP_FOLLOW_MAX_WIDTH = 1920

/** 路由前缀：webserver 要求绝对 pathname 且不带尾斜杠，这里统一规范化 */
function normalizeRoute(route) {
  const trimmed = String(route ?? '').replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * 读一个配置字段的当前值。`volatile()` 字段在 Cordis 里是稳定引用，值经 `.get()` 取；
 * 普通字段（以及测试里直接构造的纯对象）仍是值本身。
 * @param {Record<string, unknown>} config 插件 Config
 * @param {string} key 字段名
 * @returns 该字段的当前值
 */
export function readConfigField(config, key) {
  const value = config[key]
  return typeof value?.get === 'function' ? value.get() : value
}

/** 编码族 → 依次尝试的 ffmpeg 编码器；`auto` 走完整升级阶梯 */
export function encodersForCodec(codec) {
  return codec === 'auto' ? AUTO_ENCODER_LADDER : (ENCODERS_BY_CODEC[codec] ?? AUTO_ENCODER_LADDER)
}

/**
 * 把插件 Config 摊平成运行期选项。
 * @param {Record<string, unknown>} config 插件 Config 校验后的值
 * @returns 运行期选项（路径全部为绝对路径）
 */
export function resolveOptions(config) {
  const stateDir = config.stateDir ? resolve(config.stateDir) : fallback.stateDir()
  const nativeDir = config.nativeDir ? resolve(config.nativeDir) : fallback.nativeDir()
  const logDir = config.logDir ? resolve(config.logDir) : join(stateDir, 'logs')
  const snapshotDir = config.snapshotDir ? resolve(config.snapshotDir) : join(stateDir, 'snapshots')

  return {
    nativeDir,
    sidecarPath: join(nativeDir, config.sidecarName),
    helperPath: join(nativeDir, config.helperName),
    logDir,
    snapshotDir,
    stateDir,
    runValueName: config.runValueName,
    childClsid: config.childClsid,
    mainDesktopHud: readConfigField(config, 'mainDesktopHud') !== false,
    sessionHud: readConfigField(config, 'sessionHud') !== false,
    mainDesktopElevate: readConfigField(config, 'mainDesktopElevate') !== false,
    desktopWidth: Math.round(readConfigField(config, 'desktopWidth')),
    desktopHeight: Math.round(readConfigField(config, 'desktopHeight')),
    windowParkX: Math.round(config.windowParkX),
    windowParkY: Math.round(config.windowParkY),
    server: config.server,
    // 这个用户名会作为 RDP 登录名建子会话，对不上账户就是 2055；USERNAME 在服务环境里可能没有。
    userName: config.userName || process.env.USERNAME || userInfo().username,
    domain: config.domain,
    passwordMode: readConfigField(config, 'passwordMode'),
    passwordBlobPath: config.passwordBlobPath ? resolve(config.passwordBlobPath) : join(stateDir, 'credential.dpapi'),
    passwordEnvVar: readConfigField(config, 'passwordEnvVar'),
    dpapiEntropy: config.dpapiEntropy,
    enableChildSessions: config.enableChildSessions,
    connectTimeoutMs: Math.round(config.connectTimeoutMs),
    sidecarCloseTimeoutMs: Math.round(config.sidecarCloseTimeoutMs),
    sessionWaitMs: Math.round(config.sessionWaitMs),
    previewCapture: config.previewCapture,
    previewRoute: normalizeRoute(config.previewRoute),
    // 预览比例只影响显示框；auto 按桌面实际分辨率，固定值只改变外框，不改变桌面或流尺寸
    previewAspect: ['auto', '16:9', '16:10', '4:3', '21:9'].includes(readConfigField(config, 'previewAspect'))
      ? readConfigField(config, 'previewAspect')
      : 'auto',
    pipMode: readConfigField(config, 'pipMode') === 'manual' ? 'manual' : 'auto',
    previewMode: readConfigField(config, 'previewMode') === 'web' ? 'web' : 'client',
    apiRoute: normalizeRoute(config.apiRoute),
    // 预览流：子会话里的 pcwork-stream 用硬件编码（H.264/HEVC/AV1），宿主桥接成 WebSocket 推给浏览器
    streamPath: join(nativeDir, config.streamName),
    // 原生观看端跑在宿主会话里，读的是暂存目录里的副本
    viewerPath: join(nativeDir, config.viewerName),
    ffmpegPath: readConfigField(config, 'ffmpegPath'),
    // 'auto' 把 AV1/HEVC/H.264 的硬件编码器排成一条梯子逐个试；指定编码族时只试该族
    streamCodec: readConfigField(config, 'streamCodec'),
    streamTransport: readConfigField(config, 'streamTransport') === 'webcodecs' ? 'webcodecs' : 'auto',
    streamFps: Math.round(readConfigField(config, 'streamFps')),
    streamBitrate: Math.round(readConfigField(config, 'streamBitrate')),
    streamWidth: Math.round(readConfigField(config, 'streamWidth')),
    streamHeight: Math.round(readConfigField(config, 'streamHeight')),
    streamArgs: config.streamArgs,
    streamProbeMs: Math.round(config.streamProbeMs),
    streamWaitMs: Math.round(config.streamWaitMs),
    helperEndpointFile: join(stateDir, config.helperEndpointFile),
    helperMediumEndpointFile: join(stateDir, config.helperMediumEndpointFile),
    helperConnectTimeoutMs: Math.round(config.helperConnectTimeoutMs),
    helperAdoptTimeoutMs: Math.round(config.helperAdoptTimeoutMs),
    helperOpenWaitMs: Math.round(config.helperOpenWaitMs),
    firstFrameWaitMs: Math.round(config.firstFrameWaitMs),
    helperIdleSeconds: Math.round(config.helperIdleSeconds),
    idleCloseSeconds: Math.round(readConfigField(config, 'idleCloseSeconds')),
    idleRenewMaxSeconds: Math.round(readConfigField(config, 'idleRenewMaxSeconds')),
    keepRunWhenClosed: config.keepRunWhenClosed,
    useLogonTask: config.useLogonTask,
    logonTaskPrefix: config.logonTaskPrefix,
    commandTimeoutMs: Math.round(config.commandTimeoutMs),
    sessionCtlPath: join(nativeDir, config.sessionCtlName),
    keepSessionWhenClosed: readConfigField(config, 'keepSessionWhenClosed'),
    takeOverForeignChildSession: readConfigField(config, 'takeOverForeignChildSession'),
    windowAutoPark: readConfigField(config, 'windowAutoPark') !== false,
    sessionLogoffWaitMs: Math.round(config.sessionLogoffWaitMs),
    // 名额租约：目录、心跳、过期判定与排队上限（跨宿主时靠这些判断对方还活着没有）
    leaseDir: join(stateDir, 'lease'),
    slotLeaseStaleMs: Math.round(config.slotLeaseStaleMs),
    slotHeartbeatMs: Math.round(config.slotHeartbeatMs),
    slotWaitMs: Math.round(config.slotWaitMs),
    slotQueueMax: Math.round(config.slotQueueMax),
    slotYieldIdleSeconds: Math.round(config.slotYieldIdleSeconds),
    // 服务投递通道（'auto' | 'launch'）与传输阶段瞬态失败的重试节奏
    serviceDelivery: config.serviceDelivery,
    sessionAttempts: Math.round(config.sessionAttempts),
    sessionRetryDelayMs: Math.round(config.sessionRetryDelayMs),
    // 会话内命令执行：超时与「回给宿主的文本」上限，helper 侧使用相同参数作为后备
    execTimeoutMs: Math.round(config.execTimeoutMs),
    execMaxBytes: Math.round(config.execMaxBytes),
    // 后台命令：日志目录、到点转后台、日志上限、spill 保留条数与状态轮询节奏
    execDir: join(stateDir, 'exec'),
    execPromoteOnTimeout: readConfigField(config, 'execPromoteOnTimeout') !== false,
    execLogMaxBytes: Math.round(config.execLogMaxBytes),
    execSpillKeep: Math.round(config.execSpillKeep),
    execJobPollMs: Math.round(config.execJobPollMs),
    execKillWaitMs: Math.round(config.execKillWaitMs),
    // 浏览器通道：调试端口、独立 profile（必须与主桌面隔离）、就绪等待、页面操作驱动
    browserPath: readConfigField(config, 'browserPath'),
    browserDriver: readConfigField(config, 'browserDriver'),
    browserMode: config.browserMode === undefined ? 'extension' : config.browserMode,
    browserExtension: config.browserExtension === undefined ? 'auto' : config.browserExtension,
    browserDebugPort: Math.round(config.browserDebugPort),
    browserProfileDir: resolve(config.browserProfileDir || join(stateDir, 'chrome-profile')),
    cdpProbeTimeoutMs: Math.round(config.cdpProbeTimeoutMs),
    // UIA 通道：单次探测/取树的超时，helper 侧还有 budgetMs 预算
    uiTimeoutMs: Math.round(config.uiTimeoutMs),
    uiEffectWaitMs: Math.round(readConfigField(config, 'uiEffectWaitMs')),
    // probe 结果的复用窗口（毫秒，0 关闭）：模型常为获取 hwnd 连续探测两三次，30 秒内不应重复探测
    probeCacheTtlMs: Math.round(config.probeCacheTtlMs),
    // 输入静默期（毫秒）：用户刚动过键鼠时等桌面安静下来再派发注入，0 关掉
    inputQuietMs: Number.isFinite(readConfigField(config, 'inputQuietMs')) ? Math.round(readConfigField(config, 'inputQuietMs')) : 500,
    inputQuietMaxWaitMs: Number.isFinite(readConfigField(config, 'inputQuietMaxWaitMs')) ? Math.round(readConfigField(config, 'inputQuietMaxWaitMs')) : 1000,
    // 埋点：一次工具调用一行 JSONL，超过上限滚一代，供「几回合做完一件事」的统计
    metricsEnabled: config.metricsEnabled !== false,
    metricsFile: isAbsolute(config.metricsFile) ? config.metricsFile : join(stateDir, config.metricsFile),
    metricsMaxBytes: Math.round(config.metricsMaxBytes),
  }
}

/** 每次开会话都用一个新的短号：日志、登录项、包装脚本按它命名，避免和上一个会话的残留撞名 */
export function newHelperId() {
  return randomBytes(3).toString('hex')
}

/** 侧车命令行：全部参数由选项生成，侧车自己不内置运行期常量 */
export function sidecarArgv(options, extras) {
  const argv = [
    options.sidecarPath,
    '--desktop-width', String(options.desktopWidth),
    '--desktop-height', String(options.desktopHeight),
    '--desktop-max-width', String(DESKTOP_FOLLOW_MAX_WIDTH),
    '--capture', options.previewCapture,
    '--http-port', String(extras.httpPort),
    '--window-x', String(options.windowParkX),
    '--window-y', String(options.windowParkY),
    '--server', options.server,
    '--user', options.userName,
    '--child-clsid', options.childClsid,
    '--connect-timeout-ms', String(options.connectTimeoutMs),
    '--session-wait-ms', String(options.sessionWaitMs),
    '--enable-child-sessions', String(options.enableChildSessions),
    '--keep-session', String(options.keepSessionWhenClosed),
    '--window-auto-park', String(options.windowAutoPark),
    '--logoff-wait-ms', String(options.sessionLogoffWaitMs),
    '--password-mode', extras.passwordMode,
    '--log', join(options.logDir, 'sidecar.log'),
  ]
  if (options.domain) argv.push('--domain', options.domain)
  if (extras.resetSession) argv.push('--reset-session')
  if (extras.passwordArg) argv.push('--password-arg', extras.passwordArg)
  if (extras.passwordMode === 'dpapi') argv.push('--dpapi-entropy', options.dpapiEntropy)
  // 服务投递模式：没有控制台，事件与命令走宿主建好的命名管道
  if (extras.ipcPort) argv.push('--ipc-port', String(extras.ipcPort))
  if (extras.ipcToken) argv.push('--ipc-token', extras.ipcToken)
  return argv
}

/**
 * 出流码率：`bitrate` 大于 0 时原样使用，否则按像素数算，每像素每帧 0.25 bit。
 * 固定码率在 1080p 上足够，在 1440p 上被摊薄近一半，文字边缘就糊了；按像素算等于把
 * 「每像素多少 bit」这个真正决定清晰度的量固定住。上下限防止 4K 高帧率把编码器压满。
 * @param {{width: number, height: number, fps: number, bitrate: number}} target 出流尺寸、帧率与用户配置的码率
 * @returns {number} 码率（bps）
 */
export function streamBitrateFor({ width, height, fps, bitrate }) {
  if (bitrate > 0) return Math.round(bitrate)
  const pixels = Math.max(1, width) * Math.max(1, height)
  const scaled = Math.round(pixels * Math.max(1, fps) * BITS_PER_PIXEL)
  return Math.min(BITRATE_MAX, Math.max(BITRATE_MIN, scaled))
}

/** 预览流命令行：ffmpeg 由调用方解析成绝对路径，端口由宿主临时监听取得，分辨率取自当前设置 */
export function streamArgv(options, { port, rawPort, ffmpeg, encoder }) {
  const argv = [
    options.streamPath,
    '--ffmpeg', ffmpeg,
    '--encoder', encoder,
    '--bitrate', String(options.streamBitrate),
    '--fps', String(options.streamFps),
    '--port', String(port),
    '--log', join(options.logDir, 'stream.log'),
  ]
  // 原帧端口只给原生观看端；没分配时不起这条通道
  if (rawPort !== undefined) argv.push('--raw-port', String(rawPort))
  if (options.streamWidth > 0 && options.streamHeight > 0) {
    argv.push('--scale', `${options.streamWidth}x${options.streamHeight}`)
  }
  if (options.streamArgs) argv.push('--ffargs', options.streamArgs)
  return argv
}

/** helper 命令行：写进 HKCU Run 项，子会话登录时由 userinit 拉起；端口和令牌由 helper 自己定 */
export function helperArgv(options, id, endpointFile = options.helperEndpointFile) {
  return [
    options.helperPath,
    '--endpoint', endpointFile,
    '--id', id,
    '--log', join(options.logDir, `helper-${id}.log`),
    '--beacon', join(options.logDir, 'helper-beacon.log'),
    '--idle', String(options.helperIdleSeconds),
    '--exec-timeout-ms', String(options.execTimeoutMs),
    '--exec-max-bytes', String(options.execMaxBytes),
    '--exec-log-max-bytes', String(options.execLogMaxBytes),
    '--badge', options.sessionHud ? '1' : '0',
  ]
}

/** Windows 命令行引号规则：含空格/引号时整体加引号 */
export function quoteArg(value) {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}
