# 配置与高级选项

插件设置页改常用的桌面模式、画面、尺寸、会话时长与响应参数；浏览器、凭据、主桌面与独立桌面的其余开关也在这里分组呈现。「配置项」是完整参考；「HTTP API」「生命周期」「埋点」「画质与带宽」用于集成、排障和性能调优。

## 目录

- [设置](#设置)
- [配置项](#配置项)
- [HTTP API](#http-api)
- [生命周期](#生命周期)
- [埋点](#埋点)
- [画质与带宽](#画质与带宽)

## 设置

在「插件」页打开 PCWork 组合包详情，进入「设置」标签即可修改。表单按观看、画面、独立桌面、凭据、浏览器、主桌面与响应分组，中间有一张启动器服务卡片；表单改动先暂存，点「保存」写入 profile，逐项可以恢复默认。

浏览器分组的「接入方式」在浏览器插件与独立浏览器之间二选一，默认是浏览器插件（`extension`）；设置页的选项只列这两种，`dsh-browser` 与 `none` 由首次引导或配置写入。选浏览器插件时只显示扩展适配器（`browserExtension`），选独立浏览器（`cdp`）时才显示浏览器路径与页面操作驱动（`browserPath` / `browserDriver`）。接入方式与扩展适配器属于启动期配置，在卡片里点「应用并重载」会保存到 profile 并重载 PCWork 插件条目，工具声明与首次引导行为随之更新；`pcwork_browser` 的工具声明形状按启动时的 `browserMode` 固定。

各项的生效时机：

- 保存后立刻写入 profile，不用重启宿主。
- 空闲自动关闭与单次续期上限保存后立即作用于当前会话；空闲自动关闭为 `0` 时不会自动关闭。
- 画面编码、帧率、画面尺寸、出流码率改动会重启预览编码；独立桌面没开时先记下，下次起流采用。
- 预览比例只改变预览外框，保存后立即生效，不重启编码。
- 预览传输决定怎么接画面：自动先试 WebRTC，连不上改用 WebCodecs；本机连接时 WebCodecs 少一层抖动缓冲，延迟更低。重新打开预览生效。
- 桌面模式决定观看与接管走哪条路：窗口模式用原生观看端，预览页、画中画与预览传输不出现；网页模式在浏览器里看预览页、画中画与右侧「请求协助」标签页。保存后下一次开窗生效。
- 桌面尺寸选具体尺寸且会话开着时当场重设桌面；「跟随主显示器」要重开一次会话才成立。
- 主桌面提权开关下一次主桌面动作立即生效；输入静默期、静默期上限、界面变化等待与超时转后台在下一次对应动作立即生效。
- 主桌面操作提示、独立桌面状态牌、自动停靠窗口与 ffmpeg 路径在下次启动对应通道或预览流时生效。

> [!NOTE]
> 设置页只在配置里有唯一的 `pcwork` 条目（包名 `dsh-pcwork`）时出现。

## 配置项

全部有默认值，按需覆盖。下面按用途分组。

<details>
<summary>完整配置项</summary>

### 目录与凭据

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `nativeDir` | `native/out`（包内） | 原生 exe 所在目录 |
| `sidecarName` / `helperName` | `pcwork-sidecar.exe` / `pcwork-helper.exe` | 可执行文件名 |
| `stateDir` | `~/.dsh/pcwork` | 运行期状态根目录 |
| `logDir` / `snapshotDir` | `stateDir` 下 | 日志、截取画面目录 |
| `passwordMode` | `dpapi` | `dpapi` / `env` / `none`；`none` 不读取凭据，仅用于本机调试，PCWork 无法建立独立桌面；设置页可改 |
| `passwordBlobPath` | `stateDir/credential.dpapi` | DPAPI 密文位置 |
| `passwordEnvVar` | `PCWORK_DESKTOP_PASSWORD` | `env` 模式读的环境变量名；设置页可改 |
| `dpapiEntropy` | `PCWork.v1` | DPAPI 熵，必须与写入时一致 |

### 子会话与租约

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enableChildSessions` | `true` | 建会话前调用一次 `WTSEnableChildSessions` |
| `server` / `userName` / `domain` | `localhost` / 当前账户名 / 空 | 子会话的 RDP 登录名；密码由凭据提供，两者必须属于同一账户 |
| `childClsid` | `{1DF7C823-…}` | mstscax 控件类；本机不可用时换 v10 |
| `desktopWidth` / `desktopHeight` | `0` / `0` | 子会话桌面尺寸；`0` 表示主显示器的当前模式，读不到模式才退回 1280×800。跟随模式下宽度上限 1920，超过则等比缩小，因为抓帧与 PNG 编码耗时随像素数线性增长；需要更大的桌面请显式填写宽高。设置页可选择预设或直接填写宽高，两项都大于 0 才生效；会话开着时改成具体尺寸会当场重设桌面 |
| `windowParkX` / `windowParkY` | `-2400` / `-2400` | 停靠坐标回退值；`windowAutoPark` 打开时不使用 |
| `windowAutoPark` | `true` | 按当前独立桌面边界把控件窗口挪到屏幕左侧外，只留 1px 与桌面相交，保证 DWM 合成与 PrintWindow 抓帧。设置页可改，下次打开独立桌面时生效 |
| `keepSessionWhenClosed` | `false` | `close` 后保留子会话，仅用于排障；会话服务退出后不重连，被保留的会话停在断开状态并一直占用唯一名额，见[生命周期](#生命周期)。设置页可改 |
| `takeOverForeignChildSession` | `false` | 名额被别的程序或用户占用时，打开独立桌面会注销占用名额的 Windows 会话。设置页可改 |
| `sessionLogoffWaitMs` | `15000` | 注销子会话后等名额真正空出来的最长时间 |
| `serviceDelivery` | `auto` | 建会话投递通道：有凭据时只走服务 `launch`；`auto` 是兼容旧配置的别名，行为与 `launch` 相同 |
| `sessionAttempts` | `2` | 同一路线最多试几次；只对 `session_unavailable` 重试，不重试 `child_session_occupied` |
| `sessionRetryDelayMs` | `15000` | 第 n 次重试前等 `n × 该值` 毫秒 |
| `idleCloseSeconds` | `300` | 多久没有操作后自动注销子会话；`0` 表示不自动关闭。设置页可改 |
| `idleRenewMaxSeconds` | `3600` | 每次续期最多延长多少秒；`0` 表示不能续期，更长的等待要分次续期。设置页可改 |
| `sessionCtlName` | `pcwork-session-ctl.exe` | 名额查询 / 注销工具，独立于会话服务进程 |
| `slotLeaseStaleMs` | `30000` | 租约心跳过期多久算「持有者失联」 |
| `slotHeartbeatMs` | `5000` | 续租心跳间隔 |
| `slotWaitMs` | `15000` | `open` 默认愿意排多久的队；`0` 表示立刻报 `desktop_busy` |
| `slotYieldIdleSeconds` | `60` | 有用户在排队、而持有这块桌面的会话已闲置这么久，就提前释放让位；`0` 关闭让位 |
| `slotQueueMax` | `8` | 排队上限，超过直接报 `desktop_queue_full` |
| `connectTimeoutMs` / `sessionWaitMs` | `60000` / `90000` | 会话服务就绪与子会话出现的最长等待 |
| `sidecarCloseTimeoutMs` | `30000` | 关闭独立桌面时等会话服务进程退出的最长时间 |

### 画面与流

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `previewCapture` | `printwindow` | 抓帧后端：`printwindow`（可用）或 `bitblt`（本机实测全黑，仅作实验开关） |
| `previewRoute` | `/pcwork/preview` | 挂在宿主 HTTP 上的预览路径前缀；WebSocket 固定在其下的 `stream.ws` |
| `pipMode` | `auto` | 画中画出现时机：`auto` 有新画面就出现，`manual` 只在侧栏面板点「显示画中画」之后出现 |
| `previewMode` | `client` | 桌面模式，默认窗口模式：`client` 用原生观看端窗口观看与接管，`web` 在浏览器里看预览页、画中画与右侧「请求协助」标签页。设置页可改，下一次开窗生效 |
| `previewAspect` | `auto` | 预览比例：`auto` 按桌面实际分辨率；`16:9`、`16:10`、`4:3`、`21:9` 固定预览外框比例，画面等比缩放 |
| `apiRoute` | `/pcwork/api` | 侧栏面板的状态 / 开关 / 截取画面接口路径前缀 |
| `streamName` | `pcwork-stream.exe` | 子会话里的编码进程 |
| `viewerName` | `pcwork-viewer.exe` | 宿主会话里的原生观看端进程 |
| `ffmpegPath` | 空 | ffmpeg 可执行文件；留空则从 `PATH` 里找。只有软件编码需要它：NVENC、oneVPL 与 AMF 直连都不解析 ffmpeg，硬件路径起不来时才由 `pcwork-stream` 用它回退；硬件都不可用又没有 ffmpeg 时报 `ffmpeg_missing`。设置页可改，下次启动或重开预览流时生效 |
| `streamCodec` | `h264` | 画面编码：默认 H.264 优先保证低延迟和浏览器兼容性；`auto` 按 `av1_nvenc → hevc_nvenc → av1_qsv → hevc_qsv → av1_amf → hevc_amf → h264_nvenc → h264_qsv → h264_amf` 逐个试，最后退 `libx264`；启动前会用 `--probe` 去掉 NVENC 不支持的 codec 和没有对应适配器的 QSV/AMF 候选；也可固定 `hevc` / `av1` |
| `streamTransport` | `auto` | 预览传输：`auto` 先试 WebRTC，连不上或没有通道时用 WebCodecs；`webcodecs` 直接连 `viewer.ws` 解码，不试 WebRTC。设置页可改，新连接按新值选路 |
| `streamWidth` / `streamHeight` | `0` / `0` | 画面尺寸，默认按采集尺寸出流，不缩放桌面；都大于 0 时编码前缩放。设置页可选择预设或直接填写宽高。GPU 直连路径由 VideoProcessor 缩放，其它路径在 ffmpeg 里插 `-vf scale` |
| `streamFps` / `streamBitrate` | `30` / `0` | 编码帧率与 CBR 码率（bps）。帧率可在设置页改；码率填 `0` 按出流尺寸与帧率推算，每像素每帧 0.25 bit，1080p30 约 15.6 Mbps、1440p60 约 55 Mbps，限制在 4 Mbps 到 60 Mbps 之间。填具体值就固定用该值。设置页可改（单位 Mbps，0 为自动）；独立桌面开着时保存会重启预览流立即生效，一次性调整走 `POST /stream` |
| `streamArgs` | `-flush_packets 1` | 追加给 ffmpeg 的参数，NVENC GPU 路径不使用 |
| `streamProbeMs` | `5000` | 启动流之前跑一次 `pcwork-stream --probe` 的超时；探测失败就按原顺序逐个尝试编码器 |
| `streamWaitMs` | `4000` | 每个编码器等首帧的最长时间，超时就换下一个、进程一并收掉 |

### 桌面服务与登录项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `runValueName` | `PCWorkHelper` | `HKCU\…\Run` 下的值名 |
| `helperEndpointFile` | `helper-endpoint.json` | helper 登记文件名，位于 `stateDir` 下，记录回环端口与访问令牌 |
| `helperMediumEndpointFile` | `helper-endpoint-medium.json` | Medium helper 的登记文件名，位于 `stateDir` 下 |
| `helperOpenWaitMs` | `20000` | `open` 里等桌面服务连上的窗口；超时后回滚本次打开并报 `helper_unavailable`，重新 `open` 再试 |
| `firstFrameWaitMs` | `4000` | 控件连上后等首帧的最长时间，避免面板先看到 0×0 |
| `helperAdoptTimeoutMs` | `3000` | 每次工具调用尝试接上已在跑的桌面服务的最长等待 |
| `helperConnectTimeoutMs` | `90000` | 兼容旧配置保留，当前由 `helperOpenWaitMs` 与 `firstFrameWaitMs` 分工 |
| `helperIdleSeconds` | `1800` | 桌面服务空闲多久自行退出 |
| `keepRunWhenClosed` | `false` | 关闭独立桌面时是否保留登录项（调试用） |
| `useLogonTask` | `true` | 除 Run 项外再建一个登录计划任务注入桌面服务；`/TR` 指向状态目录里的包装脚本，绕开 schtasks 的 261 字符上限 |
| `logonTaskPrefix` | `PCWorkHelper` | 登录任务名前缀，任务名 = 前缀 + helper 短号（`PCWorkHelper-f702cc`） |
| `commandTimeoutMs` | `30000` | 单条 helper 命令超时 |
| `execTimeoutMs` | `120000` | `pcwork_exec` 单条命令上限；到点按 `execPromoteOnTimeout` 处理：转入后台，或结束进程树并返回 `timedOut: true` |
| `execMaxBytes` | `65536` | stdout / stderr 各自保留的字节上限；超出部分继续读走以免管道堵塞，但不再进回包，返回 `truncated: true` |
| `execPromoteOnTimeout` | `true` | 前台命令到 `execTimeoutMs` 仍在运行时转入后台任务；关掉则按进程树结束并回 `timedOut: true`。设置页可改，下一次前台命令立即生效 |
| `execLogMaxBytes` | `33554432` | 后台与转入后台的命令，单路日志最多写多少字节；超出部分不落盘，`job_output` 会标日志截断 |
| `execSpillKeep` | `8` | 前台截断写下的 spill 文件保留条数，按时间淘汰 |
| `execJobPollMs` | `500` | 后台任务 `status.json` 的轮询间隔 |
| `execKillWaitMs` | `10000` | 结束命令时等 native 杀进程树与回包的上限，也用作请求超时余量 |

### 浏览器与主桌面

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `browserPath` | 空 | 浏览器可执行文件；空则按 Chrome（Program Files / Program Files (x86) / LocalAppData）再 Edge 的顺序探测。设置页在独立浏览器模式下可改 |
| `browserDriver` | `auto` | 网页操作的驱动：`auto` 按 playwright-cli、agent-browser 的顺序在 PATH 里找，也可固定其中一个，`none` 只给 `cdpUrl`；找不到时回包带 `driverHint`。设置页在独立浏览器模式下可改 |
| `browserMode` | `extension` | 浏览器平面，默认浏览器插件：`extension` 用 Chrome/Edge 的 WorkBuddy 或 MiniMax Code 扩展；`cdp` 用 PCWork 独立桌面里的 CDP 浏览器；`dsh-browser` 交给已安装的 dsh-browser；`none` 关闭浏览器操作。设置页浏览器分组的「接入方式」在 `extension` 与 `cdp` 之间切换，`dsh-browser` 与 `none` 由首次引导或配置写入；应用后重载该插件条目生效；`pcwork_browser` 的工具声明按启动时的值固定 |
| `browserExtension` | `auto` | 扩展模式用哪一家：`auto` 按已连接的适配器选择，也可以固定 `workbuddy` 或 `minimax`。设置页在浏览器插件模式下可改，与接入方式一起应用并重载插件生效 |
| `browserDebugPort` | `9333` | 调试端口的起始值，从这个口往后连续 10 个里挑第一个空闲的；只绑 `--remote-debugging-address=127.0.0.1` |
| `browserProfileDir` | `stateDir/chrome-profile` | 独立桌面的浏览器 profile；主桌面用同名的 `-main` 后缀那一份 |
| `cdpProbeTimeoutMs` | `30000` | open 里等 `/json/version` 就绪的上限 |
| `mainDesktopHud` | `true` | 主桌面立租约时在屏幕右上角显示操作提示；`false` 关掉（`pcwork-desktop.exe` 起时带 `--hud 0`）。设置页可改，下次启动主桌面控制通道时生效 |
| `sessionHud` | `true` | 独立桌面里的常驻状态牌：归属、已开时长、空闲与自动注销倒计时、等待用户数，用户能在状态牌上用两步关闭独立桌面。设置页可改，下次打开独立桌面时生效 |
| `mainDesktopElevate` | `true` | 遇到高完整性窗口（任务管理器、管理员程序）时用 UAC 起一个提权代理；`false` 关掉，这类窗口直接回 `blocked`。设置页可改，下一次主桌面动作立即生效 |
| `uiTimeoutMs` | `10000` | `pcwork_ui` 单条命令超时（一棵大树可能要走几百毫秒） |
| `uiEffectWaitMs` | `500` | 界面动作后等可见变化的最长毫秒数，期间轮询同窗口的树；`0` 只读一次。设置页可改，下一次界面动作立即生效 |
| `probeCacheTtlMs` | `30000` | `pcwork_ui probe` 结果的复用窗口；`0` 关掉缓存 |
| `uiToolMode` | `full` | 界面工具静态模式：`full` 开放全部 UIA 动作与步骤；`readonly` 时 `pcwork_ui` 只列 `probe/tree/get/wait`，`pcwork_ui_steps` 只列只读步骤（`probe/tree/get/snapshot/wait`，不含 `exec`），`pcwork_task` 的 `run` 也只能执行这些步骤。它只收窄 UIA 工具与步骤，不影响 `pcwork_input` 和 `pcwork_exec`；要限制桌面不能被键鼠或命令行改动，需同时把 `exposeInputTool` 和 `exposeExecTool` 设为 `false`。按插件启动时的值固定，改动在重载插件后生效 |
| `inputQuietMs` | `500` | 用户刚在桌面上动过键鼠时，非只读输入等桌面安静这么久再派发；`0` 关掉。设置页可改，下一次输入动作立即生效 |
| `inputQuietMaxWaitMs` | `1000` | 静默期最多等这么久；等满仍有人动键鼠则回 `user_active` 拒绝本次输入（不派发）。设置页可改，下一次输入动作立即生效 |

### 埋点与工具开关

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `metricsEnabled` | `true` | 是否记录调用埋点 |
| `metricsFile` | `metrics.jsonl` | 埋点文件；相对路径落在 `stateDir` 下 |
| `metricsMaxBytes` | `4194304` | 埋点文件上限，超过滚成 `<文件名>.1`（只留一代） |
| `exposeSessionTool` / `exposeSnapshotTool` / `exposeInputTool` / `exposeExecTool` / `exposeAppsTool` / `exposeBrowserTool` / `exposeHandoffTool` / `exposeUiTool` / `exposeRouteTool` / `exposePreviewTool` / `exposeTaskTool` / `exposeGrantTool` | `true` | 逐个关闭工具；关掉 `exposeGrantTool` 之后子代理没有合法路径动主桌面 |

</details>

## HTTP API

前缀由 `apiRoute` 决定（默认 `/pcwork/api`），方法不匹配回 405，未认证回 401 / 403。

| 端点 | 作用 |
| --- | --- |
| `GET /pcwork/api` | 端点清单 |
| `GET /pcwork/api/state` | 会话状态：`open`、`sessionId`、`helperId`、`previewUrl`、`sidecar`、`stream`、`helper`，以及 `previewKey`、`previewMode` 等路由与平台字段 |
| `GET /pcwork/api/setup` | 重新预检凭据、会话服务、原生程序与子会话名额，返回 `setup` 状态 |
| `POST /pcwork/api/install` | 安装启动器服务，返回 `setup` 状态 |
| `POST /pcwork/api/uninstall` | 卸载启动器服务与系统挂载；请求体 `{ removeData }`（默认 `false` 保留密码与个人数据，`true` 同时删除凭据等白名单数据），返回 `setup` 与 `uninstall` 步骤及警告。仅支持 `POST` 与 Windows，UAC 取消回 409 `launcher_uninstall_cancelled`、等待确认超时回 409 `launcher_uninstall_pending`、未完全通过验证回 500 `launcher_uninstall_incomplete` |
| `POST /pcwork/api/credential` | 弹密码框采集当前 Windows 账户凭据，返回 `setup` 状态 |
| `POST /pcwork/api/credential/save` | 保存设置页输入的密码：请求体 `{ password }`，写成 DPAPI 密文，返回 `setup` 状态。仅 `passwordMode=dpapi` 可用，回包不含密码 |
| `GET /pcwork/api/browser-choice` | 读取当前浏览器接入方式 `{ browserMode, browserExtension, browserExt, dshBrowserAvailable }` |
| `POST /pcwork/api/browser-choice` | 切换浏览器接入方式 `{ browserMode, browserExtension }`，写入 profile 并重载 PCWork 插件条目生效 |
| `GET /pcwork/api/onboarding` | 首次引导状态：`done`、当前步骤、浏览器方式与 `dshBrowserAvailable`；`setup` 一并回传 |
| `POST /pcwork/api/onboarding/complete` | 保存首次引导选择 `{ browserMode, browserExtension }`，写完成标记并持久化浏览器方式 |
| `GET /pcwork/api/watch` | 画中画可看的目标与出现时机（`mode`），只读状态，不推迟空闲计时 |
| `GET /pcwork/api/preview` | 预览页的可打开地址 `{ url, mirror }`；取不到地址回 503 `preview_unavailable` |
| `POST /pcwork/api/open` | 打开独立桌面，返回与 `state` 同构的状态 |
| `POST /pcwork/api/close` | 关闭独立桌面，返回 `{"open":false}` |
| `POST /pcwork/api/stream` | 改出流参数 `{ codec, fps, width, height, bitrate }`，任一项可省；改完重启流进程，不持久化 |
| `POST /pcwork/api/display` | 重设独立桌面尺寸 `{ width, height, scale }`，返回状态 |
| `POST /pcwork/api/input` | 发送键鼠动作，请求体与 `pcwork_input` 同形 |
| `GET /pcwork/api/viewer` | 原生观看端状态与当前桌面模式 `{ ...viewerStatus, mode }` |
| `POST /pcwork/api/viewer` | 用户发起打开或关闭原生观看端：`{ action }`，`action` 为 `open` 或 `close`，默认 `open` |
| `GET /pcwork/api/assist` | 请求协助元数据列表；不含活票据，画面地址按请求单独取 |
| `GET /pcwork/api/assist/<id>/viewer` | 取指定请求的接管画面地址 `{ ok, id, viewer }`；归属某对话时带 `?session=<sessionId>`，跨会话回 403 `assist_forbidden`，请求已结束回 404 `assist_not_found` |
| `POST /pcwork/api/assist/complete` / `POST /pcwork/api/assist/skip` | 结算请求协助；请求体带 `id`，归属某对话时再带 `sessionId` 或 `?session=` |
| `POST /pcwork/api/assist/open` | 发起手动接管并返回请求与画面地址；同一桌面同一目标已有请求回 409 `handoff_busy` |
| `POST /pcwork/api/secure/input` | 向 UAC 安全桌面转发输入；需要预览页 `k` 参数或接管票据 |
| `POST /pcwork/api/snapshot` | 截取一帧落盘，返回 `{ path, width, height, sessionId, capturedAt, url }` |
| `GET /pcwork/api/snapshot/latest` | 最近一次截取的画面（PNG，带 `x-pcwork-captured-at`），没截取过就 404 |

失败一律是 `{"error":{"code":"…","message":"…"}}`。常见错误码：

- `unauthorized` / `forbidden`：认证失败。
- `invalid_request`：400。
- `method_not_allowed`：405。
- `unknown_endpoint` / `snapshot_missing`：404。
- `session_closed` / `helper_unavailable`：409。
- `credential_unavailable` / `preview_unavailable`：503。
- `platform_unsupported`：501。

## 生命周期

1. `pcwork_session open`：建目录，取凭据，取桌面租约，预检名额，写 `HKCU\…\Run\PCWorkHelper` 与登录任务，起会话服务与 `pcwork-stream`。
2. 会话服务通过 `ConnectToChildSession` 建子会话并等待登录。
3. 子会话登录后，Run 项或 `ONLOGON` 任务拉起 helper，它把回环端口与令牌写进 `stateDir/helper-endpoint.json`，宿主按这份登记连上。
4. 工具调用走 `127.0.0.1` 上的 helper 接口，请求带登记文件里的令牌；预览走 `/pcwork/preview/stream.ws`。
5. `pcwork_session close`：断开 helper，删登录项，停流进程，关会话服务，注销子会话，释放租约。
6. 没有用户调用 `close` 时宿主兜底：`idleCloseSeconds`（默认 300 秒）内没有宿主活动就自动执行第 5 步。`pcwork_session renew` 可以把这条兜底的截止时间往后推，单次上限 `idleRenewMaxSeconds`；续期只推迟自动注销，不改变让位规则，也不会缩短之后的普通活动。

全局只允许一个活跃子会话。只调用 `Disconnect` 会留下 `Disc` 空闲会话并一直占着名额，必须 `WTSLogoffSession` 才释放。

- 租约从 `open` 到 `close` 任务级独占，其他 Agent 的 `open` 在 `slotWaitMs` 内拿不到就报 `desktop_busy`，错误里带当前持有者、队位与重试间隔。
- 心跳 5 秒一次，30 秒没续算失联，但失联不等于可以夺：持有者可能只是在跑长命令。
- `desktop: "main"` 不参与租约，名额被其他程序占着时照样能用。

桌面归别的对话时：

- `pcwork_session close` 默认不动它，回 `desktop_busy`，`details.holder` 给出占用者的对话标题与宿主。要关得显式带 `force: true`，它会注销持有者的子会话并打断那个对话正在做的事。
- 面板在占用状态下只保留关闭按钮，确认框写明关的是谁的桌面。
- 租约里没有活持有者（进程已退出、心跳过期）时不需要 `force`，直接收回。

`keepSessionWhenClosed=true` 只用于排障：

- `close` 仍然让会话服务退出，但不调用 `WTSLogoffSession`，被保留的子会话停在断开状态并继续占用唯一名额。
- 插件不会在下次 `open` 时重连它，名额预检会报 `child_session_occupied`；恢复需要用户注销该会话，把选项改回 `false` 只影响之后的 `close`。

## 埋点

每次工具调用往 `metricsFile` 追加一行 JSON，`metricsEnabled: false` 可关掉。

- 固定字段：`ts` / `tool` / `action` / `ok` / `ms`。
- 失败时加 `error`（原因码）、`detail`（错误说明）、`details`（结构化上下文）与 `stack`。
- 能确定的再加 `channel` / `app` / `mode`，`probe` 命中缓存时还有 `cached: true`。
- 工具正常返回失败信封时也记 `ok: false`，不会记成成功。
- 写完就返回，不拖慢调用；调用本身失败也照样记一行。

<details>
<summary>查询示例</summary>

```bash
# 哪类调用最贵（按平均耗时）
cat ~/.dsh/pcwork/metrics.jsonl | jq -s 'group_by(.tool+"/"+.action)
  | map({k: .[0].tool+"/"+.[0].action, n: length, avg: (map(.ms)|add/length|round), max: (map(.ms)|max)})
  | sort_by(-.avg)'

# probe 的缓存命中率
cat ~/.dsh/pcwork/metrics.jsonl | jq -s '[.[] | select(.tool=="pcwork_ui" and .action=="probe")]
  | {total: length, cached: (map(select(.cached))|length)}'
```

</details>

## 画质与带宽

面板按 `streamCodec` 和当前 GPU 选择编码后端。

- NVIDIA：NVENC 可用的 H.264/HEVC/AV1 都走 GPU 零拷贝链路。WGC 或 GDI 画面经 VideoProcessor 转 NV12，直接交给 NVENC（`nvEncodeAPI64.dll`）。
- NVENC 启动失败：先试 Intel oneVPL 直连（`libvpl.dll`，编码表面由运行时分配，每帧在 GPU 内拷贝一次），再给 H.264 试 Microsoft AVC DX12 MFT，都失败则退 ffmpeg；HEVC/AV1 没有 MFT 后备，直接退 ffmpeg，并在 `stream.log` 写明原因。
- AMD 和软件兜底：仍由 ffmpeg 编码，保留 CPU 回读。

| GPU | 编码后端 | 零拷贝 | 说明 |
| --- | --- | --- | --- |
| NVIDIA | NVENC（H.264/HEVC/AV1） | 是 | NVENC 不可用时 H.264 再试 Microsoft AVC DX12 MFT |
| AMD | AMF（`*_amf`） | 是 | 硬件编码，GPU 内拷贝到编码表面；AMF 不可用时回退 ffmpeg |
| Intel | oneVPL（`*_qsv`） | 是 | 硬件编码，GPU 内拷贝到编码表面 |
| 无硬件编码器 | `libx264`（ffmpeg） | 否 | 软件编码 |

AMD 的 `*_amf` 走 AMF 直连（`amfrt64.dll` 随驱动安装），Intel 的 `*_qsv` 走 oneVPL 直连。所有 ffmpeg 路径由 `pcwork-stream` 调 ffmpeg 编码，宿主把编码输出原样转给浏览器。H.264/HEVC 是 Annex-B，AV1 是裸 OBU，都不下发 `description`，由 WebCodecs 按 Annex-B / low-overhead 位流解码。

<details>
<summary>CBR 实测</summary>

| 编码 | 条件 | 出帧 | 带宽 |
| --- | --- | --- | --- |
| `h264_nvenc` | 2560×1440、30 fps、8 Mbps | 26–28 fps | 7.1–7.2 Mbps |
| `hevc_nvenc` | 1280×720、30 fps、8 Mbps | 9 fps（画面变化少） | 0.6–2.3 Mbps |
| `av1_nvenc` | 1920×1080、60 fps、8 Mbps | 35–45 fps | 4–7 Mbps |

</details>

- `auto` 按 `av1_nvenc → hevc_nvenc → av1_qsv → hevc_qsv → av1_amf → hevc_amf → h264_nvenc → h264_qsv → h264_amf` 逐个试硬件编码器，NVENC、Intel QSV 与 AMD AMF 走 GPU 直连，失败后退 `libx264`：1080p 实时下 `libx265`、`libsvtav1` 跟不上。浏览器解不了当前 codec 时面板自动 `POST /stream` 降到 H.264，只降一次。
- 面板、画中画与请求协助画面的 WebRTC 通道支持 H.264、HEVC、AV1；浏览器解不了当前编码器时回退 `stream.ws` 加 WebCodecs。

<details>
<summary>抓帧与缩放</summary>

截取画面按需进行。`pcwork_snapshot` 先让独立桌面的 helper 在子会话里 BitBlt 抓一帧，1920×1080 下单次约 30 ms；helper 没连上或抓不到时退回 `/shot.png`，由会话服务在控制台会话 `PrintWindow` 抓一帧原始像素再编 PNG，2560×1440 下抓帧约 60 ms、PNG 编码约 15 ms。两条通道都适合取证据读小字，`channel` 字段说明这一帧走的是哪条。预览画面走 WebSocket；WebRTC 与 WebCodecs 的取舍见[设置](#设置)一节的「预览传输」。

`POST /stream` 改编码、帧率或画面尺寸都会重启流进程：WGC 捕获锁死启动时的尺寸，改分辨率只能换进程。GPU 直连路径的分辨率缩放由 VideoProcessor 做，其它路径在 ffmpeg 里做（`-vf scale=W:H:flags=fast_bilinear`），采集仍按桌面原尺寸。抓帧按 `streamFps` 节流，WGC 只在像素变化时出帧，静止桌面没有帧可发；`PreviewStream` 缓存最后一个关键帧，新订阅者加入时先补发它。

采集优先用 WGC；进程令牌为 Low 时 `CreateForMonitor` 会返回 `0x80070005`，自动退回 GDI BitBlt，链路照样出流。GDI 读的是桌面 DC，抓不到 GPU 合成层，WebGL/Canvas 区域会退化成页面背景，帧率也低，只是保底路径。`pcwork-stream` 启动日志里的 `integrity=` 可以直接看出当前是哪一种令牌。

</details>

返回 [README](../README.md)。
