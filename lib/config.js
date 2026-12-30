/** 插件配置面：字段默认值与工具暴露开关都在这里，apply 只读解析结果。 */
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  // 可执行文件位置
  nativeDir: z.string(),
  sidecarName: z.string().default('pcwork-sidecar.exe'),
  helperName: z.string().default('pcwork-helper.exe'),

  // 运行期目录
  stateDir: z.string(),
  logDir: z.string(),
  snapshotDir: z.string(),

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
  // 桌面模式：client 用原生观看端窗口观看与接管，web 在浏览器里看预览页、画中画与接管页。
  // client 模式下开窗要用户自己在面板点，Agent 不能替他决定
  previewMode: z.union([z.const('web'), z.const('client')]).default('client').volatile(),

  // 预览流：子会话里 WGC 捕获，GPU 直连或 ffmpeg 编码，宿主桥接成 WebRTC 或 WebSocket
  streamName: z.string().default('pcwork-stream.exe'),
  // 原生观看端：宿主会话里的标准窗口，画面直连流的原帧端口
  viewerName: z.string().default('pcwork-viewer.exe'),
  // 空字符串表示从 PATH 里找 ffmpeg
  // volatile：设置页保存后下一次起流进入软编回退时按新路径解析
  ffmpegPath: z.string().default('').volatile(),
  // 交互流默认 H.264：兼容性和编码延迟优先于同码率下的压缩率。
  // 编码、帧率、出流宽高与码率都是 volatile：设置页保存后经 loader/volatile-update 作用到正在跑的流
  streamCodec: z.union([z.const('auto'), z.const('h264'), z.const('hevc'), z.const('av1')]).default('h264').volatile(),
  // 预览传输：auto 先试 WebRTC，连不上回退 WebCodecs；webcodecs 直接走 WebSocket 解码。
  // 本机回环没有丢包和抖动，WebCodecs 省掉抖动缓冲，延迟更低；WebRTC 的价值在丢包重传与远端网络。
  streamTransport: z.union([z.const('auto'), z.const('webcodecs')]).default('auto').volatile(),
  streamFps: z.natural().default(30).volatile(),
  // 0 表示按出流尺寸与帧率推算：每像素每帧 0.25 bit，1440p 上不再是 1080p 的码率被摊薄一半
  // volatile：设置页保存后经 loader/volatile-update 重启预览流生效
  streamBitrate: z.natural().default(0).volatile(),
  // 0 表示按采集尺寸出流：不为了帧率牺牲桌面清晰度，编码延迟由硬件编码链路解决
  streamWidth: z.natural().default(0).volatile(),
  streamHeight: z.natural().default(0).volatile(),
  streamArgs: z.string().default('-flush_packets 1'),
  // 启动流之前跑一次 pcwork-stream --probe 的超时；探测失败就退回逐个尝试编码器
  streamProbeMs: z.natural().default(5000),
  streamWaitMs: z.natural().default(4000),

  // 侧边栏面板用的宿主 API 前缀（同源、同认证闸门）
  apiRoute: z.string().default('/pcwork/api'),

  // helper 端点
  runValueName: z.string().default('PCWorkHelper'),
  helperEndpointFile: z.string().default('helper-endpoint.json'),
  helperMediumEndpointFile: z.string().default('helper-endpoint-medium.json'),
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
  // spawn-token（High 令牌）实测无法获取子会话传输，配置层不再接受。
  serviceDelivery: z.union([z.const('auto'), z.const('launch')]).default('auto'),
  // 传输阶段瞬态失败的重试：同一路线最多试几次、相邻两次之间退避多久（毫秒）。
  // 失败会在服务端留一段 churn，间隔过小只会使失败拖延成 60 秒阻塞
  sessionAttempts: z.natural().default(2),
  sessionRetryDelayMs: z.natural().default(15000),
  // 空闲自动注销：会话是真实登录、占唯一名额、会挡住远程控制软件，不能靠调用方记得 close
  // volatile：设置页保存后立即重排当前会话的自动注销倒计时
  idleCloseSeconds: z.natural().default(300).volatile(),
  // 显式续期的单次上限：续期是给长任务跨过空闲窗口用的，不是长期占着名额的理由
  // volatile：设置页保存后立即作用于下一次 renew
  idleRenewMaxSeconds: z.natural().default(3600).volatile(),
  sessionCtlName: z.string().default('pcwork-session-ctl.exe'),
  // volatile：设置页保存后下一次打开独立桌面时按新值决定是否自动停靠窗口
  windowAutoPark: z.boolean().default(true).volatile(),

  // 名额租约：同一时刻只允许一个宿主操作那块桌面。心跳过期之后仍要看名额在谁手上，
  // 活着的持有者一律不夺；slotWaitMs 是 open 默认愿意排多久的队，15 秒足够跨过对方
  // 关停的尾巴，又不至于把一次工具调用卡成等待
  slotLeaseStaleMs: z.natural().default(30000),
  slotHeartbeatMs: z.natural().default(5000),
  slotWaitMs: z.natural().default(15000),
  slotQueueMax: z.natural().default(8),
  // 有用户排队时，持有者闲置多少秒就提前让位；0 关闭让位（此时只能等待其自行 close 或由空闲超时回收）
  slotYieldIdleSeconds: z.natural().default(60),

  // helper 注入通道：以 Run 项为主，登录计划任务作为后备（某些 boot 之后子会话不执行 Run 项）
  useLogonTask: z.boolean().default(true),
  logonTaskPrefix: z.string().default('PCWorkHelper'),

  // 会话内命令执行：把「有脚本接口的程序」从像素通道里摘出来，一次调用取回文本结果
  execTimeoutMs: z.natural().default(120000),
  execMaxBytes: z.natural().default(65536),
  // 前台命令到点仍在跑就转后台；关掉则照旧杀进程树，调用直接返回 timedOut
  // volatile：设置页保存后下一次前台命令执行立即生效
  execPromoteOnTimeout: z.boolean().default(true).volatile(),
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
  /** 浏览器平面：默认 extension 用 Chrome/Edge 里的扩展复用登录态；cdp 用 PCWork 自己的 CDP 浏览器；dsh-browser 交给它；none 不用浏览器 */
  browserMode: z.union([z.const('cdp'), z.const('extension'), z.const('dsh-browser'), z.const('none')]).default('extension'),
  /** 扩展适配器：auto 按已连接的扩展选择，也可以固定 workbuddy 或 minimax */
  browserExtension: z.union([z.const('auto'), z.const('workbuddy'), z.const('minimax')]).default('auto'),
  /** 主桌面操作提示：Agent 动那块桌面时在角落亮一块不夺焦点的小牌，收工或被用户接管时换成一句话 */
  // volatile：设置页保存后下一次启动主桌面控制通道时生效
  mainDesktopHud: z.boolean().default(true).volatile(),
  /** 独立桌面里的状态牌：写清归谁在用、开了多久、什么时候自动注销，用户也能在牌子上两步关掉它；关掉就不推状态 */
  // volatile：设置页保存后下一次打开独立桌面时生效
  sessionHud: z.boolean().default(true).volatile(),
  /** 撞到更高完整性级别的窗口时（任务管理器、管理员程序）走一次 UAC 起提权 broker；关掉就只回 blocked */
  // volatile：设置页保存后下一次主桌面动作立即生效
  mainDesktopElevate: z.boolean().default(true).volatile(),
  /** 输入静默期：用户刚在这块桌面上动过键鼠时，等桌面安静这么久再派发注入；0 关掉 */
  // volatile：设置页保存后下一次输入动作立即生效
  inputQuietMs: z.natural().default(500).volatile(),
  /** 静默期最多等这么久：用户一直在动就不再等，直接派发 */
  // volatile：设置页保存后下一次输入动作立即生效
  inputQuietMaxWaitMs: z.natural().default(1000).volatile(),
  browserDebugPort: z.natural().default(9333),
  browserProfileDir: z.string(),
  cdpProbeTimeoutMs: z.natural().default(30000),

  // UIA 通道：单次探测/取树的上限（helper 内部另有 budgetMs 预算上限）
  uiTimeoutMs: z.natural().default(10000),
  /** 界面动作后等可见变化的最长毫秒数（0 只读一次）：菜单/对话框/页面切换常异步落地 */
  // volatile：设置页保存后下一次界面动作立即生效
  uiEffectWaitMs: z.natural().default(500).volatile(),
  // probe 结果的复用窗口（毫秒，0 关闭）：模型为获取 hwnd 常连续探测两三次，30 秒内不应重复探测
  probeCacheTtlMs: z.natural().default(30000),
  /**
   * UI 工具静态模式：full 全部动作；readonly 只开放只读 UIA 动作与只读步骤（不含 exec），重载插件后生效。
   * 只收窄 UIA 工具与步骤，不影响 pcwork_input / pcwork_exec；需要只读隔离时同时关闭 exposeInputTool、exposeExecTool。
   */
  uiToolMode: z.union([z.const('full'), z.const('readonly')]).default('full'),
  // 埋点：一次工具调用一行 JSONL，是「一次操作几步、失败卡在哪」的唯一数据源
  metricsEnabled: z.boolean().default(true),
  metricsFile: z.string().default('metrics.jsonl'),
  metricsMaxBytes: z.natural().default(4 * 1024 * 1024),

  // 工具开关
  exposeSessionTool: z.boolean().default(true),
  exposeSnapshotTool: z.boolean().default(true),
  exposeInputTool: z.boolean().default(true),
  exposeExecTool: z.boolean().default(true),
  exposeAppsTool: z.boolean().default(true),
  exposeBrowserTool: z.boolean().default(true),
  exposeHandoffTool: z.boolean().default(true),
  exposeUiTool: z.boolean().default(true),
  exposeRouteTool: z.boolean().default(true),
  exposePreviewTool: z.boolean().default(true),
  exposeTaskTool: z.boolean().default(true),
  /** 主桌面令牌：关掉之后子代理没法动主桌面，只剩主 Agent 自己做 */
  exposeGrantTool: z.boolean().default(true),
})
