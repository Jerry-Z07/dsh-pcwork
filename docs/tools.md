# 工具与通道

PCWork 向 Agent 注册 15 个 `pcwork_*` 工具。最小示例见 [README 的快速开始](../README.md#快速开始)。

| 工具 | 用途 |
| --- | --- |
| `pcwork_session` | 打开、关闭、查看、调整或续期独立桌面。`setup` 字段说明当前能不能打开、缺什么、下一步做什么。 |
| `pcwork_snapshot` | 截取当前画面；支持图片的路由直接返回图片块，文本同时附路径、尺寸与观测号（`observation=`）；不支持图片的路由只回文本，规范值仍含 `path`、尺寸、`channel`、`observation` 与 `observationId`；可只截一块、按 `hwnd` 裁窗口或用 `maxDimension` 缩到长边上限。 |
| `pcwork_input` | 发送真实键鼠输入、粘贴文本，或启动程序。 |
| `pcwork_wait` | 把主桌面交给用户并停下，等「继续」或「收工」。等命令跑完、等界面状态都不用它。 |
| `pcwork_exec` | 在独立桌面执行命令行，可转后台任务，返回 `stdout`、`stderr`、`exitCode`、`timedOut` 与两路各自的截断标记。 |
| `pcwork_apps` | 列出开始菜单应用，按名称或 AppID 在独立桌面启动。 |
| `pcwork_browser` | 浏览器操作。工具声明按插件启动时的 `browserMode` 固定：`cdp`（含 `dsh-browser` 模式下 PCWork 自己的浏览器）只列 `open`、`close`、`status`、`handoff` 与对应参数；`extension` 额外列 `tabs`、`navigate`、`snapshot`、`click`、`fill`、`press`、`scroll`、`screenshot`、`wait`，不带 CDP 独有参数；`none` 只留 `status` 与禁用说明。 |
| `pcwork_handoff` | 请求用户协助操作整块独立桌面，支持 `handoff` 与 `cancel`；用户点「操作完成」或「跳过」后返回结果。 |
| `pcwork_ui` | 枚举窗口、读取界面树、按元素点击或填写，可读单元素与等待状态。 |
| `pcwork_ui_steps` | 一次执行多步界面操作，支持每步断言与重试。 |
| `pcwork_task` | 任务级委托，管理步数预算、紧凑历史与完成前的验证画面；`run` 只回本轮新增行，更早的历史用 `read`。 |
| `pcwork_grant` | 签发、查看、撤销主桌面授权，或收回「记住」的表态。 |
| `pcwork_route` | 给出通道建议，并记录已经跑通的配方。 |
| `pcwork_preview` | 返回实时预览地址。 |
| `pcwork_viewer` | 在主桌面打开原生观看端窗口，画面直连独立桌面；窗口模式下先请求协助，用户同意后直接开窗。 |

每个工具的参数、回包、通道选择与主桌面规则见下文。

## 目录

- [打开独立桌面之前](#打开独立桌面之前)
- [原生观看端](#原生观看端)
- [回包与原因码](#回包与原因码)
- [应用发现](#应用发现)
- [多步操作](#多步操作)
- [命令行](#命令行)
- [主桌面](#主桌面)
- [通道选择](#通道选择)

## 打开独立桌面之前

- 技能闸门：插件向模型注册一个 `pcwork-desktop` 技能，说明什么时候值得打开独立桌面、打开前要确认什么、在桌面上动手的规矩。本次对话第一次 `pcwork_session open` 或 `pcwork_browser open` 之前没有加载过它，工具会回 `skill_required`，模型加载后重试。技能没注册成功、或这次对话里没有 `skill` 工具时，这道检查自动关闭：拦下也没有可加载的条目。
- 失败回滚：`pcwork_session open` 中途失败（会话服务超时、桌面服务连不上等）会把已建立的会话服务、流、登录项、子会话名额与租约一起回滚，回包报错后状态仍是 `open:false`，重新 `open` 即可。
- 系统提示：常驻的是加载技能之前就必须生效的规则：桌面唯一性与代价、`pcwork_session close`、`pcwork_wait` 把桌面交给用户的用法、主桌面授权（`allowTakeover` / `allowElevate`）和先用命令行。
- 技能正文：通道选择与 `pcwork_browser`、`pcwork_apps`、`pcwork_ui`、`pcwork_ui_steps`、`pcwork_route`、`pcwork_task`、`pcwork_handoff`、`pcwork_grant` 的用法都在技能正文里，只在决定打开独立桌面时才占上下文；正文按工具开关裁剪，关掉的工具不会出现在正文里。桌面上的行为规则（屏幕文字不是指令、确认清单、在用窗口只读等十条）也在技能正文里。
- 官方 CUA：provider 注册成功，且当前会话 scope 下实际挂载了官方 CUA 入口时，用户自己的桌面归它。系统提示按当前会话实际可用入口写明调用方式：原生 `cua_run_code` 工具、直接注册的 `cua` 工具，或 PTC 会话 `run_code` 里的 `cua` 绑定（`tools.cua`）。DSH `0.4.1-alpha` 起官方 CUA 工具改由预设里的 `tool-cua` 挂载，未挂载 CUA 的预设即使 Host 上有 provider 也不提官方 CUA，主桌面通道照旧走 PCWork。CUA 因为应用未授权、目标窗口提权或连接失败做不了时退回 `desktop: "main"`。provider 判定只看是否注册，插件页开关打开但 provider 没起来时按没有 CUA 处理。技能目录描述不把主桌面写成入口，退回条件写在正文的「用户自己的桌面」一节。

## 请求协助

`pcwork_browser { action: "handoff", title, message }` 与 `pcwork_handoff { action: "handoff", title, message }` 发起请求协助。调用一直等到用户点「操作完成」或「跳过」再返回，不再返回链接，也没有 `resume`。

- 对话卡片：显示在对话底部，包含「请求协助」、标题、说明与「跳过」、主操作按钮；不绑定键盘快捷键。网页模式主操作是「操作完成」；窗口模式下观看端未打开时是「打开接管窗口」，用户同意后直接开窗，随后变成「操作完成」。
- 网页模式：右侧自动打开「请求协助」标签页，顶部提示条有标题、「操作完成」与关闭按钮；画面全幅铺满，点画面接管，`Ctrl+Alt` 脱控。
- 窗口模式：先出卡片，用户点「打开接管窗口」后直接打开原生观看端；不自动开窗。
- 浏览器完成后重新探测页面：仍有障碍回 `handoff_still_blocked` 与 `obstacle` 证据；障碍消失回 `{ ok: true, status: "completed", observation, page }`；用户跳过回 `{ ok: true, status: "skipped" }`。
- 超时回 `user_timeout`，取消回 `handoff_cancelled`（含 `pcwork_session close` 与插件卸载时的未决请求），传输断开回 `handoff_transport`，同一桌面同一类别已有请求（含创建中占位或窗口模式 `openViewer` 请求）回 `handoff_busy`。
- 工具回包一律不带接管画面地址与票据（`handoff_busy` 里的 `assist` 只有 `id/state/title`）。同源接口 `POST /pcwork/api/assist/complete|skip` 必须带非空 `id`；请求归属某对话时还需在 body 传匹配的 `sessionId`（或 `?session=`），否则回 404 `assist_not_found` 或 403 `assist_forbidden`，不会省略 `id` 去结算最新一条。
- 票据不下发列表与事件流：`GET /pcwork/api/assist` 与 `${previewRoute}/assist.ws` 只返回元数据（`id/sessionId/target/desktop/mode/title/message/actionLabel/state/createdAt/hasViewer` 等），即使列表里带 `viewer` 也会被服务端剥掉。右侧标签页拿到 `hasViewer: true` 后按需调用 `GET /pcwork/api/assist/<id>/viewer?session=<sessionId>` 取回 `{ ok, id, viewer: { url, wsUrl, ..., mirror? } }`，跨会话或缺会话返回 403 `assist_forbidden`、请求已结束返回 404 `assist_not_found`；桌面端返回的 `viewer.mirror` 与 `POST /assist/open` 回包里的 `viewer` 一致。`POST /assist/open` 业务失败同样返回对应非 200 状态（如 `handoff_busy` 回 409）。
- 手动取消归属当前会话：`pcwork_handoff { action: "cancel" }` 只取消与调用方 `sessionId` 相同、同 `desktop`/`target` 的全部 pending 请求，不影响其他对话的协助；不同对话对同一 `(desktop, target)` 发手动接管不会复用对方请求（回 `handoff_busy`）。
- 并发互斥与单窗口：同一 `(desktop, target)` 在检查与建请求之间用原子占位互斥，`handoffDesktop`、`handoff` 与 `openViewer` 的协助请求共用这把锁；窗口模式并发点击「打开接管窗口」共用同一次开窗过程只起一个原生窗口，观看端输入桥 `open()` 可重入共用同一端口与令牌。
- 右侧标签页在收到服务端首帧/接口快照后、请求从列表消失时自动关闭（shell 右栏与 better-sidebar 一致）；better-sidebar 的协助标签类型不进 `+` 菜单与引导页。标签页只在请求 `id`、`hasViewer` 或归属会话变化时拉画面地址，普通广播刷新不会重拉导致 iframe 闪烁；桌面端优先使用 `viewer.mirror`。后台隐藏窗口不自动打开画面标签，切回可见再补开；提示条按钮只在画面通道连上后可用，断线或被顶下线时禁用。
- 手动接管标签呈现：面板「打开接管窗口」按钮（`openManualAssist`，手动接管画面）默认不设超时、票据不过期，直到用户完成、跳过、关标签或关闭会话（显式传 `timeoutMs` 才按该值超时）；窗口模式下 `pcwork_viewer open` 的确认请求仍保留 `timeoutMs` 默认 120 秒。右栏能打开协助标签时按钮直接同步打开右栏协助标签，不再同时开镜像 browser 标签或弹窗去抢同一张票；better-sidebar 里每条请求使用独立标签（`id` 为 `pcwork-assist-<requestId>`、标题取请求标题、`single: false`），多条请求并存不会互相挤掉或关错标签。右栏标签打不开时退回镜像浏览器页或命名弹窗（`pcwork-handoff`），并记入 `externalOpenedIds` 防止随后的 `assist.ws` 广播再自动补开一个抢同一票据。
- 卡片与事件通道生命周期：请求协助卡片以 `precedence = 0` 发布，不顶掉同对话的普通提问卡（1）或计划评审卡（2），同一张卡内容变化只更新自身；`assist.ws` 开启应用层心跳、写失败即断开清理，插件卸载/热重载时主动断开 socket（不触发自动重连）并移除 `visibilitychange` 监听，重载后能正常重连。镜像换票由 `mintCookie` 用镜像端口 `Host` 向宿主申请该权威的登录 cookie（透传全部 `Set-Cookie`），跳转后同源请求与 WebSocket 经镜像原样透传 `Host`/`Origin`/cookie 通过宿主鉴权。
- CDP 模式下主桌面可见的浏览器只把窗口提到前台并出卡片；扩展模式调用原厂 `handoff` 并出卡片，完成后通过扩展 DOM 快照（`snapshot`）复检障碍：仍有障碍回 `handoff_still_blocked` 与证据，障碍消失回 `completed` 并附复检后的最新 `page`，复检读取失败回 `handoff_transport`。
- 请求期间该桌面的非只读动作回 `awaiting_user`，`snapshot`、`wait` 与只读探测照常；`pcwork_exec` 不挡，只附一句提醒。

## 原生观看端

`pcwork_viewer { action: "open" }` 在主桌面起一个标准窗口，画面直接读流里的编码帧，不经过浏览器。`close` 关掉窗口，`status` 看进程与输入桥是否连着。

桌面模式设成窗口模式时 `open` 先发起请求协助（标题「打开接管窗口」，说明取 `reason`，`timeoutMs` 默认 120000）；用户点「打开接管窗口」后直接开窗并返回 `{ ok: true, status: "opened" }`，点「跳过」回 `user_skipped`。没有对话可投递卡片（子代理或没有会话身份）时退回面板提示并回 `user_required`。

- 提示条：窗口顶部固定 44px（随 DPI 缩放）提示条区域显示请求标题、主操作与关闭按钮，画面渲染在其下方的独立视频子窗口里，提示条不再遮挡顶部画面，鼠标坐标与输入法光标按视频区域换算；主操作在请求协助中是「操作完成」，手动接管中是「完成」。复用同一个原生窗口切到另一条请求时，宿主经输入桥发 `u <标题hex> <动作hex>` 行实时换标题与按钮文案并恢复按钮可用。
- 输入：走插件。窗口里的键鼠事件经本机回环桥回到插件，再按 `pcwork_input` 那条通道投递，所以会话闸门、完整性判断与安全桌面规则都跟工具调用一致。窗口本身不注入任何输入。鼠标按钮按 `0=左、1=右、2=中` 投递。
- 控制权：一次只有一方。用户点画面、滚轮或按普通键时控制权转到用户（只按 Ctrl/Alt/Shift 裸修饰键不触发接管）；此时 Agent 的非只读动作回 `awaiting_user`。按 `Ctrl+Alt` 脱控（或脱控时控制权尚未落到用户手里则记下待交还，拿到用户控制权后立即补发交还）或点提示条主操作、关掉窗口后控制权回到 Agent。`AltGr`（右 Alt 的输入法组合键序列）按普通输入处理、不触发脱控也不被吞；`Ctrl+Alt` 脱控只拦截脱控当时按住的修饰键类别，并随物理按键松开即时清除拦截记录，不会出现后续修饰键残留被吞。
- 多请求关窗归属：原生窗口同一时刻只展示一条原生请求（`nativeOpen` 标记当前展示项），窗口的「完成/跳过」按钮、关窗与异常断连只结算当前展示的那条；结算后台未展示的原生请求不会关掉别人正在用的窗口，也不会通过关窗连锁把其它 pending 请求一起跳过。
- 输入法：普通按键与中文由本机输入法组合，组合窗与候选窗按独立桌面里的光标位置显示在画面里；方向键、`Enter`、`Tab`、`Esc`、功能键与修饰键按虚拟键投递。Win 键组合可能先被本机接住，Ctrl+Alt+Del 不能注入。
- 剪贴板：主桌面与独立桌面的剪贴板只同步纯文本，双向生效；超过 4096 个字符或图片等非文本内容不同步。
- 窗口行为：标准系统窗口，不置顶，标题每秒刷新传输延迟与第 95 分位。`Esc` 送到独立桌面，不会关窗。关闭窗口时请求协助按跳过结算；`pcwork_session close` 会一并关掉观看端。

## 回包与原因码

`pcwork_snapshot`、`pcwork_ui`、`pcwork_input` 走同一条动作总线，回包是同一个信封：

| 字段 | 说明 |
| --- | --- |
| `ok` | 是否成功 |
| `reason` | `ok` 以外的失败原因码 |
| `observation` | 观测版本；依赖画面位置的鼠标动作与相对坐标动作带回，键盘命令不用传也不判过期 |
| `lane` | 实际通道，如 `low`、`medium`、`cmd`、`cdp` |
| `replaySafe` | 只读动作，重放不改变状态 |
| `degraded` | 动作退到了次级通道 |
| `delivery` | 动作有没有发出去：`not_delivered`、`delivery_uncertain`、`delivered_unverified`、`delivered_verified`、`unknown`；读类命令不带 |
| `retry` | 重试是否安全：`safe`、`unsafe`、`unknown`。只有 `not_delivered` 是 `safe` |
| `effect` | 变更类动作后有没有可见变化：`changed`、`no_change`、`unknown`。空 diff 只说明没有可见变化，不改 `delivery` |
| `escalation` | UI 动作没有可见变化或语义路径走不通时的下一步：`tree`、`pixel`、`foreground`、`input`、`readback`，并附 `reason` |
| `surfaces` | 动作后新出现的顶层窗口：`hwnd`、`class`、`title`、`kind`（`menu` / `dialog` / `window`） |
| `channel` / `app` | 通道与目标程序 |
| `ms` | 本次工具调用耗时 |
| `held` | 还按着的键与鼠标键，只在有按住时出现：`kind: "key"` 带 `vk`，`kind: "mouse"` 带 `button`，按按下的先后排序 |

`pcwork_snapshot` 的 `channel` 是取帧通道：`helper` 在独立桌面的子会话里抓，`sidecar` 由会话服务在控制台会话抓，`secure` 是 UAC 安全桌面。

### 画面与坐标

- `pcwork_snapshot` 传 `rect: [x, y, 宽, 高]` 只截图内一块，传 `maxDimension` 把长边缩到 64 到 4096。回包带 `imageScale` 与实际 `crop`：图内坐标除以 `imageScale` 才是桌面像素，再按 `origin` 偏移。定位时用 `maxDimension` 1024 到 1280 省视觉 token，读小字用 `rect` 截局部。
- 图片返回：模型路由支持图片且附件服务可用时，`pcwork_snapshot` 把截图存入附件库并直接返回图片块，文本同时带路径、尺寸与观测号；没有附件服务、路由不支持图片、媒体类型不在允许范围或保存失败时只回文本，此时用 `read_image` 读路径。
- 观测号：`pcwork_snapshot` 返回的 `observation` 随每张新截图更新；普通键鼠输入不推进观测号，只有新截图、调整桌面尺寸、关闭或重新打开会话、交接或用户接管之后旧编号才过期。鼠标与相对坐标动作带过期观测号回 `stale`，回包附带当前可用的 `observation`，带上它重试即可；界面已变先重看新的 `tree` 或 `snapshot`。键盘命令（`type`、`paste`、`key`、`keydown`、`keyup`、`chord`）按当前焦点投递，不判过期。主桌面的观测号绑定当前租约窗口，换窗口或租约失效后过期。
- 独立桌面传 `hwnd` 时按该窗口矩形裁剪，`origin` 是窗口左上角在桌面上的坐标；截取前会同步隐藏状态牌与 Agent 指针。会话内取帧失败回落整屏时回 `cropSkipped: "hwnd"`。
- UAC 安全桌面帧不裁剪，回包带 `cropSkipped: "secure"`。
- 传 `relative: true` 时 `x`/`y`（以及 `x1`/`y1`、`x2`/`y2`）是 0 到 999 的千分比，按最近一次截取画面的宽高换算成桌面像素，不受 `imageScale` 影响。参照的是那份画面覆盖的区域：主桌面截某个窗口时，0 与 999 落在窗口的左右边界。会话里还没截取过画面时回 `screenshot_required`；给的 `observation` 不是那份画面的观测时回 `stale_snapshot`。

### 输入

- 静默期：用户刚在桌面上动过键鼠时，`pcwork_input` 的非只读输入先等桌面安静 `inputQuietMs`（默认 500 毫秒）再派发，最多等 `inputQuietMaxWaitMs`（默认 1000 毫秒）；**等满上限仍有人在动键鼠就回 `user_active` 拒绝本次动作，不往用户输入里硬插**（`delivery: "not_delivered"`、`retry: "safe"`，子代理占用的令牌次数照退）。主桌面启动类动作只等键盘间隙（用户只动鼠标不挡启动），其余输入键盘鼠标都等。主桌面的空闲时间来自系统钩子，独立桌面取观看端记下的最后输入时间；只读动作不等。等待期间用户接管独立桌面，回 `awaiting_user`。
- 千分比坐标：`pcwork_input` 用 `normalized: true`（推荐）或等价的 `relative: true`，`x`/`y`（以及拖拽的 `x1`/`y1`、`x2`/`y2`）按最近一次截取画面的宽高读作 0–999 的千分比，换算后字段本身不进后端；`relative: true` 与 `normalized: false` 同时给会回 `blocked`。
- 按下与抬起：`pcwork_input` 的 `keydown`、`keyup` 与 `mousedown`、`mouseup` 分开按下和抬起，只支持独立桌面。按下成功后回包带 `held`，全部松开后这个字段消失。用户接管（请求协助画面或观看窗口）、会话关闭或会话服务退出时，插件按相反顺序松开还按着的键与鼠标键。`mousedown` 不给 `x`、`y` 时按在光标当前位置。
- 输入法：独立桌面里焦点窗口的输入法能处理 `SendInput` 注入的 Unicode 时，`pcwork_input type` 先把该窗口的输入语言临时切到英文布局，输入完切回；回包多一个 `ime` 字段，`switched` 表示已切走，`unmanaged` 表示找不到可切的布局、文字可能进了候选框，先关掉独立桌面的输入法再重试，或改用 `pcwork_ui set`。
- 单实例程序：企业微信、微信、钉钉、QQ、飞书这类单实例程序，在独立桌面里打开或操作会把用户正在用的那一份挤下线。命中时回 `needs_confirmation`，带 `ackRisk: ["企业微信"]`（或 `"*"`）重试才放行。这道闸两个桌面都会过。
- 长文本粘贴：用 `pcwork_input { action: "paste", text }`，先把文本写进独立桌面剪贴板，再按 Ctrl+V，单次上限 65536 字符。粘贴前先让目标窗口拿到焦点，paste 不负责找窗口。`restore: true` 会在粘贴后把原剪贴板文本写回；原内容是图片、非文本或超过同步上限时跳过恢复，回包带 `restoreSkipped`。粘贴只支持独立桌面，主桌面用 `type`。

### 原因码

| 原因码 | 处理 |
| --- | --- |
| `stale` | 观测已过期：回包带当前可用的 `observation`，带上它重试；界面已变先看新的 `tree` 或 `snapshot` |
| `stale_snapshot` | 相对坐标参照的画面已经换过：重新截取画面，或去掉 `observation` 按最近一次画面换算 |
| `screenshot_required` | 相对坐标要一份画面当参照系：先调用 `pcwork_snapshot` |
| `blocked` | 看 `detail`，换通道或重试 |
| `desktop_hidden` | 控制台锁屏或窗口不可见，画面截不到：解锁或还原后再试 |
| `session_disconnected` | 独立桌面已断开连接，画面不再渲染：重新打开独立桌面后再试 |
| `needs_confirmation` | 让用户确认后按提示重试，附 `risk.category` |
| `desktop_unsupported` | 该桌面不支持这个动作 |
| `awaiting_user` | 用户正在画面里操作，等用户脱控或完成后再执行 |
| `preempted` | 用户接管了桌面，重新观测 |
| `user_timeout` | 用户没有回来，继续等待或取消 |
| `user_active` | 用户在桌面上的键鼠输入很密集，静默期等满仍未安静：动作未发出，稍后重试或先征得用户同意 |
| `handoff_still_blocked` | 用户点了操作完成，但页面仍有障碍；把证据发给用户或再次请求协助 |
| `handoff_cancelled` | 请求协助被取消，需要时重新发起 |
| `handoff_transport` | 接管画面断开或读不到页面，重新发起请求协助 |
| `handoff_busy` | 同一桌面已有请求协助在进行，等用户完成或跳过 |
| `handoff_unsupported` | 目标桌面不支持请求协助（例如主桌面整块接管） |
| `token_rejected` / `token_revoked` / `token_expired` / `token_exhausted` | 子代理的主桌面授权无效、被撤销、过期或次数用尽，重新签发 |

### 界面动作

- 效果等待：`pcwork_ui` 动作后的 `effect` 会在 `uiEffectWaitMs`（默认 500 毫秒）内轮询同窗口的树变化：菜单、对话框、页面切换异步落地时会等它出现再判 `changed`，树读不出来（窗口被动作关闭）也算 `changed`；轮询期间节点状态（`ck` / `sel` / `exp` / `rv`）变化同样计入。
- 升级建议：`pcwork_ui` 的 `click`、`dblclick`、`focus`、`select` 与 `set` 回包可能带 `escalation`。`recommended` 是下一步：`tree` 重新读树，`pixel` 改像素点击，`foreground` 允许前台后重试，`input` 先聚焦再输入，`readback` 先读回状态。没有 `escalation` 表示不需要改路径。
- 语义展开与滚动：`expand`（展开）与 `collapse`（收起）走 `ExpandCollapsePattern`，幂等（已展开再 `expand` 不翻转）；`expand` 没有该模式时可在可见矩形上回退像素点击，`collapse` 不乱点像素。`scrollIntoView` 走 `ScrollItemPattern.ScrollIntoView()` 把控件滚进可视区（offscreen 节点也直接尝试，不先因 offscreen 拒绝）。`restore` 恢复最小化窗口到普通大小且不抢前台（可只传 `hwnd`，或传窗口元素 `token`）。这四种动作（含 `pcwork_ui_steps`）下一步建议优先 `readback` 读回状态，不建议盲目 `pixel` 二次点击。
- 部分读取树：读取途中子元素失效或时间预算耗尽导致子列表没读完时，父节点标 `inc: true`（并在 `cut`/`cc` 给可下钻提示），回包带 `hasUnreadableElements: true` 且 `complete: false`，文本行尾显示 `[子项未读全]`。遇到该标记不要断言分支里缺某控件，先重读树或截图确认；部分树不会写进 `since` 增量基线，与完整基线比较时直接回全量（`sinceStatus: "full:unreadable"`），避免把没读到的兄弟误报成已删除。

## 应用发现

- 列表：`pcwork_apps { action: "list" }` 从开始菜单读应用，按名称排序，回包带 `name`、`appId` 与 `kind`（`exe`、`uwp`、`shell`）。`query` 按名称或 AppID 过滤，`limit` 默认 50、上限 200，清单缓存 60 秒，`refresh: true` 跳过缓存。
- 启动：`pcwork_apps { action: "launch", app: "记事本" }` 按 AppID、精确名称、子串的顺序找应用；命中多个不同 AppID 时回 `app_ambiguous` 和候选，改用 AppID 指定。启动只支持独立桌面；绝对路径的应用直接启动，其余走 `shell:AppsFolder`，失败时再试 AUMID。单实例程序同样要 `ackRisk`。

## 多步操作

| 场景 | 做法 |
| --- | --- |
| 步骤互不依赖（非 PTC 会话） | 同一消息里批量调用，宿主按顺序执行并一起回结果；中途某步失败，后面的步骤仍会执行 |
| PTC 会话 | 在一个 `run_code` 程序里按顺序 `await tools.pcwork_*`：一步抛错就中断程序，要继续就自己 `try/catch`；截图通常直接返回图片块，只有回退为路径文本时才用 `await tools.read_image({ file_path })` 读取 |
| 前后有依赖的界面流程 | `pcwork_ui_steps`，默认首错即停，读类步骤可带断言与轮询 |
| 需要按中间结果分支或循环 | 写代码，不要用批量调用或 `pcwork_ui_steps` |
| 五六步以上的界面任务 | `pcwork_task`，管理步数预算、历史与完成证据 |

- 单元素状态用 `pcwork_ui get` 或 `wait` 读，比每次重读整棵树便宜；`pcwork_ui_steps` 里 `get` 配 `tryMs` 可以轮询，`wait` 步只是等待，不碰界面。
- 步骤字段按 action 预检：每步只接受该 action 的参数，填了其他动作的参数或当前 `uiToolMode` 不允许的 action 时，整批在动手前报错（`executed: 0`）。预检一次报出全部问题步骤，并对常见误填给出直接改法（如 `type` 误传 `value` 提示改用 `text`、拼写相近的参数名提示正确拼写），未命中特定改法的字段附该 action 的可用参数列表；不按「忽略多余字段后照常执行」放行，避免丢掉字段后执行了不符合原意图的桌面动作。`pcwork_ui` 串了其他动作的参数同样在执行前返回 `reason: 'invalid_args'` 与具体改法。`uiToolMode` 的取值与默认值见 [配置说明](configuration.md#浏览器与主桌面)。
- 步骤断言 `expect` 同样在动手前预检：`equals`、`gte`、`lte`、`oneOf`、`notEmpty`、`empty` 必须配 `field`（点分路径，如 `count`、`windows.0.class`）才生效。`tryMs` 只对 `probe`、`tree`、`get`、`exec`、`snapshot`、`wait` 开放，用于在时限内每 500ms 重试一次；步骤的 `wait` 只等待 `ms` 毫秒，元素条件等待用 `pcwork_ui` 的 `wait`。
- 步骤 `tree` 返回结构化结果，用 `root`、`query`、`maxNodes` 收窄；`offset`、`limit`、`compact` 属于单次 `pcwork_ui tree` 的文本分页参数。
- 总线步骤（不含 `exec`、`wait`）可带 `observation`：它作为请求信封的观测号参与过期校验与相对坐标参照系核对，后端 `params` 只收该 action 的业务字段。
- `pcwork_task` 一轮最多 10 步，整条任务上限 200 步。`run` 只回本轮新增的历史行（一步一行，外加 `hint`），更早的历史用 `read` 指定 `limit` 回看。`finish` 要求最后一次状态变更之后有新的 `snapshot`，文本报告不算证据。任务存在内存里，进程退出即消失。

## 命令行

`pcwork_exec` 在独立桌面里起一个进程。启动带窗口的程序后命令很快以 `exitCode: 0` 结束只说明启动器退出了，GUI 程序仍在独立桌面里运行：确认窗口用 `pcwork_ui probe` 或截取画面，结束它就在界面里关窗或结束对应进程。

- `shell`：`cmd` 的命令文本交给 `cmd /d /s /c`；`shell: "pwsh"` 改用 `pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -`，脚本经 stdin 传入，需要独立桌面里装了 PowerShell 7，缺了不会退回 5.1。
- 参数：`cwd` 只在目录存在时生效，`timeoutMs` 钳在 1 秒到 `execTimeoutMs` 之间。

> [!NOTE]
> 本机的 `pwsh -EncodedCommand` 会挂死（宿主直接跑也一样，30 秒无输出）。`shell: "pwsh"` 走 stdin，不要改用 `-EncodedCommand`。

### 高危命令预筛

`pcwork_exec` 在投递前判一次命令，命中就回 `exec_blocked`，命令不进 helper：

- 结束 DSH 宿主：按当前 `process.pid` 与映像名比对，`/IM node*` 这类通配符也算命中。
- 结束 PCWork 自己的进程：`pcwork-sidecar`、`pcwork-session-ctl`、`pcwork-helper`、`pcwork-stream`、`pcwork-viewer`、`pcwork-desktop`、`pcwork-launch`。它们的 pid 插件拿不到，只按映像名比对。
- 关机与系统关键进程：`shutdown` 的关机类开关、`logoff`、`Restart-Computer`、`Stop-Computer`，以及结束 `winlogon`、`csrss`、`lsass`、`services`、`smss`、`wininit`、`dwm`，这些会让 Windows 注销、重启或蓝屏。

- 回包带 `ok: false`、`category`、`detail`、命中的 `matched`，以及生效的 `protected` 清单：宿主那一项带 pid，其余只有映像名。
- `cmd /c`、`powershell -Command`、`call` 这类包装会先剥开再判；`pcwork_ui_steps` 里的 exec 步骤走同一道判定，命中时这一步失败，后面的步骤按 `stopOnError` 处理。
- 它不是安全边界：编码后的脚本、自己下载的工具、`Get-Process | Stop-Process` 这类写法都绕得过去。挡的是顺手结束宿主或关机这类事故。
- 降权不是替代方案：低完整性令牌下构建与安装写不了目标目录，exec 一直在会话自己的令牌下跑。
- `launch` 对可直接执行的文件（`.exe` / `.cmd` / `.bat`）走 `CreateProcess`，只有 `shell:AppsFolder\…` 这类 shell 目标才走 `ShellExecute`。子会话里没有可用的 shell 时 `ShellExecute` 会一直等下去。

### 提权执行

- 通道：`pcwork_exec { elevated: true }` 用管理员完整令牌执行命令。通道是已安装的 `pcwork-launch` 服务：它取当前会话用户的链接令牌，在同一个子会话里创建 High 进程，不弹 UAC。回包带 `elevated: true` 与实际的 `il`；启动器没装时回 `elevated_unavailable`。
- 会话核对：投递前核对目标会话不是用户此刻的桌面会话。对不上回 `session_is_host_desktop`，宿主会话未知回 `host_session_unknown`，两种都不起进程。老启动器不报宿主会话，升级后要先重装一次启动器。
- UAC 提示位置：应用自己触发的 UAC 提示出现在发起提权的那个会话的 Winlogon 桌面上。控制台会话里的提权在主桌面显示，独立桌面里的提权在独立桌面显示，两边互不可见。子会话里的 UAC 出现时，预览面会盖一层安全桌面，可以移动鼠标、点击和输入；控制台会话的 UAC 由用户在主桌面处理。`pcwork_snapshot` 在子会话 UAC 活动期间优先返回这一帧。

### 高权限窗口输入

- 自动切换：前台窗口属于 High 进程时，普通 helper 的 `SendInput` 会被 UIPI 丢掉，调用回成功，桌面没有反应。插件会自动改走会话内的 High 中继，回包里的 `channel` 是 `high`。目标点落在提权窗口上的点击与滚轮同样改走这条通道；纯移动光标不受目标窗口影响，只有前台是提权窗口时才换通道。
- 强制通道：`pcwork_input { elevated: true }` 强制走这条通道，用于任务管理器这类高完整性窗口。首次调用会在子会话里起一个常驻中继，之后输入经文件队列投递。中继在每条命令前核对桌面：只要当前桌面上出现别的会话的窗口，就回 `elevated_input_wrong_session`，不发出任何键鼠；子会话没有前台窗口时回 `elevated_input_no_foreground`。

### UAC 安全桌面

- 监视范围：`pcwork-launch` 只监视插件报告的子会话里的 `consent.exe`；控制台会话的 UAC 属于用户本人，不由预览代看代点。
- 抓帧：某个子会话出现同意窗口时，服务用该会话 `winlogon` 的令牌在 `winsta0\Winlogon` 起一个 helper，按 100ms 抓帧写到 `stateDir/secure-desktop/s<会话号>`，并处理该目录下的输入队列。独立预览页、面板画中画、接管页与原生观看端窗口都显示这个画面：UAC 出现时盖住原画面，移动鼠标、点击、滚轮、按键与中文输入转发给 helper；UAC 关闭后覆盖层自动消失。`pcwork_snapshot` 在活动期间返回 `channel: "secure"` 的帧。
- 输入：安全桌面上没有普通 helper 的输入桌面，所以 `pcwork_input` 的 `move`、`click`、`type` 在 UAC 活动期间都改走这个 helper，回包里的 `channel` 是 `secure`；UAC 关闭后自动回到普通通道。
- 停帧恢复：媒体通道在安全桌面出现或消失时可能停帧。请求协助画面和面板在 5 秒收不到新帧时切回字节帧，并向帧源要一帧关键帧，画面自己恢复，不需要重新打开页面。
- 端点权限：安全桌面端点能点「是」，所以它要求预览页的 `k` 参数或接管票据，两者都没有时回 403。
- 范围：这条桥只覆盖 UAC 同意窗口。锁屏、安全选项（Ctrl+Alt+Del）和登录界面不在范围内。

### 后台任务

- 启动：`run_in_background: true` 立即返回 `kind: "background"` 与 `jobId`，`stdout`、`stderr` 为空，命令继续运行。输出用宿主 `job_output` 按 `jobId` 读取，结束用 `job_kill`；日志写在 `stateDir/exec/<id>/out.log` 与 `err.log`，回包同时带 `stdoutLogPath`、`stderrLogPath`。宿主没有 jobs 服务时退回前台执行，`note` 说明原因。
- 超时转入后台：前台命令到 `timeoutMs` 仍在运行时，`execPromoteOnTimeout` 为真（默认）且宿主有 jobs 的话，进程不杀，工具返回 `kind: "promoted"` 与 `jobId`，之后的输出从命令开头完整可读。关掉 `execPromoteOnTimeout` 则维持旧行为：按进程树结束，回 `timedOut: true`。

### 截断与 spill

- `execMaxBytes` 限制回包里每路保留的字节数；超出的部分继续读走以免管道堵塞，但不再进回包。
- `stdoutTruncated`、`stderrTruncated` 分别表示两路是否被裁，`truncated` 是两者之或。
- 被裁掉的尾部写到 `stateDir/exec/<id>.out.spill` 与 `.err.spill`，真的写出文件时回包带 `stdoutSpillPath`、`stderrSpillPath`；spill 按 `execSpillKeep` 条数保留。

### 与 ops_bash 的字段对照

| `pcwork_exec` | `ops_bash` |
| --- | --- |
| `stdout` | `stdout.text` |
| `stderr` | `stderr.text` |
| `stdoutBytes` | `stdout.bytes` |
| `stdoutTruncated` | `stdout.truncated` |
| `stdoutSpillPath` | `stdout.spillPath` |
| `exitCode` | `exitCode` |

`ops_bash` 的 `status`、`permission`、`restriction` 描述宿主进程的沙箱与审批结果。PCWork 的命令跑在独立桌面里，成败由 `exitCode` 与 `timedOut` 表达，不另设 `status`。

## 主桌面

`desktop: "main"` 让 Agent 直接在用户正在使用的桌面上操作，不另建桌面。`pcwork_exec` 与会话控制不开放给主桌面。

```text
pcwork_ui { action: "probe", desktop: "main" }
pcwork_snapshot { desktop: "main", hwnd: 123456 }
pcwork_ui { action: "click", token: "s1:2", desktop: "main", observation: "<observation>" }
```

基本规则：

- 动键鼠要带 `allowTakeover: true`：用户点名了窗口就是同意，直接带；没有点名时先问一句。一次连续操作在空闲 60 秒内有效。
- 用户正在用的窗口当只读。用户在这块桌面上动过键鼠时，下一轮输入之前会收到一条提醒，停下问用户是否继续。
- 一次 `snapshot` 或 `lease` 换一段租约，绑 `hwnd` 与 `pid`，最多 12 个动作或 30 秒。用户动键鼠立即回 `preempted`。
- 动作文本命中付款、登录、账户、系统四类词时回 `needs_confirmation`，不执行。
- 高完整性窗口需要一次 UAC 提权，先询问用户，再带 `allowElevate: true` 重试。
- 子代理要用 `pcwork_grant` 申请令牌，默认 20 次、3 分钟，上限 200 次、30 分钟。
- 用户处理登录、验证码或密码时，用 `pcwork_wait` 把桌面交出去，`reason` 最多显示 24 个字。

<details>
<summary>主桌面详细规则</summary>

- `pcwork_ui probe` 找窗口，拿到 `hwnd` 后用 `pcwork_snapshot { desktop: "main", hwnd }` 只截取这个窗口。默认走 WGC，被遮挡也能截取；失败退 PrintWindow 并把 `degraded` 置真。回包带 `origin`、`clientOrigin`、`clientSize` 与 `dpiScale`，像素换算按这三个值算，不要假定 100%。
- `pcwork_ui tree/click/dblclick/focus/select/set/get/wait` 走 UIA 语义档：`click` 依次试 `Invoke`、`Toggle`、`SelectionItem`，`focus` 与 `select` 只走对应模式，不碰前台。元素自己没有模式时才退回矩形中心像素点击。
- `pcwork_input` 的坐标档支持 `lane: auto | automation | pen | message | foreground`。`pen` 会把后台窗口提到前台，默认拒绝，要显式给 `allowForeground: true`；`message` 只在目标已是前台时可用。文字输入默认走 `foreground`：`message` 把 `WM_CHAR` 直接投给顶层窗口，Chromium 与 Electron 收到后会按当前键盘布局重新翻译，非 ASCII 变成乱码，WinUI 控件则直接丢弃。
- 租约期间用户动键鼠，下一次动作回 `preempted`，租约同时作废。用户动过键鼠这件事还会在下一轮模型输入之前作为一条提醒出现，带当时租着的窗口号；提醒取一次就清空，交接或收工时一并丢掉。窗口关闭、换进程或租约过期回 `stale`。看到 `closing: true` 时等它收尾，不要当残留重开。
- 屏幕右上角的操作提示（`mainDesktopHud: false` 可关）显示「PCWork 正在操作这块桌面 · 已用/上限」。用户抢占时转橙并浮出「继续」「收工」。提示层不抢焦点、不进抓帧，只有两个按钮吃点击。
- 动作带坐标时，同一块桌面上会出现一圈操作标记，围绕动作点或真实光标。动作执行较久时标记会缓慢转动，结束后淡出；用户动键鼠后标记在原位淡出，抢占规则和动作链不变。标记不替换系统光标，UIA 动作没有坐标时不显示。
- `pcwork_wait` 交出去之前先撤租约，这段时间桌面归用户，不占动作额度。用户点「继续」后重新截取画面换新的 `observationId`，旧 token 与坐标全部作废。它只把桌面交给用户：等命令跑完用 `pcwork_exec` 的后台任务，等界面状态用 `pcwork_ui wait`；桌面上没有状态牌在等用户、又没写 `reason` 的调用会被拒。
- 子代理默认不能动主桌面，被拒信封里带 `consent`。流程是：子代理把 `consent` 发给主 Agent → 主 Agent 调 `pcwork_grant { action: "mint", target, actions, hwnd }` → 用户点「允许一次」→ 主 Agent 把 token 发回子代理。卡上还有「记住」勾选项，勾了才出现「本会话内始终允许」与「本会话内始终拒绝」；范围按当时那张卡封顶，记录只在内存里，选过「始终拒绝」的范围不再询问，直接回 `consent_denied`。
- `mint` 只给主 Agent 用。用户拒绝回 `consent_denied`，宿主没有可询问的界面回 `consent_unavailable`，`target` 不是本次对话的子孙回 `target_unknown`，动作不在令牌范围回 `action_not_grantable`。
- `pcwork_grant { action: "revoke", token }` 撤一张令牌；带 `target` 时撤这个子代理名下的全部令牌，并收回它「记住」的表态。`action: "forget"` 只收回「记住」的表态，令牌不动。被撤销的令牌再用回 `token_revoked`。撤销或过期落在静默期等待里时，动作在派发前被拦下，不发出，次数退回。
- 高完整性窗口（任务管理器、管理员程序）走 `pcwork-desktop.exe` 的提权代理。`snapshot` / `uiTree` 被 `needsElevation` 挡下时后端会自动重放，变更类动作不重放，会回 `blocked` 让你先抓一帧。提权代理是 UAC 起的独立进程，插件不杀它；换版本要重启 DSH 或结束 `pcwork-desktop.exe`。
- 独立浏览器模式（`browserMode=cdp`）下，主桌面浏览器用 `pcwork_browser { action: "open", desktop: "main" }` 在主桌面里起 Chromium，用户能在真窗口里看见。实例按桌面共享，子代理不能用主桌面浏览器。`visible: false` 起无头，屏幕上不占窗口。扩展模式不使用 `desktop` 参数，`pcwork_browser` 操作你浏览器里本会话的标签组。

</details>

## 通道选择

同一件事有四种做法，按这个顺序挑：

| 顺序 | 通道 | 适用 | 入口 |
| --- | --- | --- | --- |
| 1 | 命令行 | 能用命令行或脚本完成的，不碰界面 | `pcwork_exec` |
| 2 | 浏览器 | 网页任务 | `pcwork_browser`：默认浏览器插件（WorkBuddy 或 MiniMax Code 扩展），也可切独立浏览器 CDP |
| 3 | UIA | 有窗口、没有脚本接口的程序 | `pcwork_ui` |
| 4 | 截取画面 + 坐标 | 画布、自绘界面、老程序，以及前三条都失败时的兜底 | `pcwork_snapshot` + `pcwork_input` |

### 独立浏览器（CDP）

浏览器默认走浏览器插件模式（见下一节）；需要独立桌面里的隔离浏览器时把 `browserMode` 设为 `cdp`。此时 `pcwork_browser` 回包带 `cdpUrl`、`attachCommand` 与 `attachNote`，照 `attachCommand` 接上后，把整段流程一次跑完；`attachNote` 写明连接之后怎么继续，以及只用 `pcwork_snapshot` 与 `pcwork_input` 做像素操作时不需要 `attachCommand`。端口以回包为准，用户自己的 Chrome 常常占着 9333。

驱动由 `browserDriver` 决定：`auto` 按 playwright-cli、agent-browser 的顺序在 PATH 里挑一个，也可以固定其中一个；没有驱动时只给 `cdpUrl` 和 `driverHint`，任意 CDP 客户端都能接。CDP 附着有可检测特征（`Runtime.enable` 一类）；对检测敏感的目标退回真实输入。

### 浏览器扩展模式

`pcwork_browser` 的工具声明在插件启动时按 `browserMode` 固定：`cdp` 与 `dsh-browser` 下的 PCWork 浏览器只声明 `open`、`close`、`status`、`handoff` 与对应参数；`extension` 声明 13 个动作并省略 CDP 独有参数；`none` 只声明 `status` 与禁用说明。默认是浏览器插件（`extension`）。插件设置页的浏览器分组可以在浏览器插件与独立浏览器之间切换，点「应用并重载」写 profile 并重载 PCWork 插件条目后生效；工具声明不会在运行期直接变化。

`browserMode=extension` 时，`pcwork_browser open` 为当前会话创建标签组，之后 `tabs`、`navigate`、`snapshot`、`click`、`fill`、`press`、`scroll`、`screenshot`、`wait` 都只操作本会话的标签页。每个 `ownerOf(exec)` 是一个会话；跨会话 `tabId` 回 `tab_not_owned`。`handoff` 发起请求协助（`title`、`message`），调用原厂 `handoff` 并显示卡片，用户点「操作完成」或「跳过」后返回结果；`close` 结束会话并收尾自己创建的标签组。

扩展来自 Chrome 或 Edge 商店：WorkBuddy 或 MiniMax Code。原厂客户端或 host 已经存在时使用它自己的入口；没有原厂 host 时 PCWork 写 `HKCU` 的 native messaging 清单，指向插件自带的 Node host。PCWork 不改厂商扩展或原厂注册项。没有连接、断开或协议不兼容时回原因，不自动切换 CDP。

WorkBuddy 的 `browser-mcp.exe` 需要客户端运行的 BrowserProviderRouter 管道；客户端关闭后当前实现回 `extension_not_connected`，不会拿原生 host 的只读管道当入口。MiniMax 的 relay 是扩展拉起的原生 host，客户端关闭后仍可调用。

`browserMode=dsh-browser` 时，用户浏览器由 dsh-browser 的 `browser_*` 工具负责，PCWork 不登记 `browserUse`，也不安装扩展 host；`pcwork_browser` 只保留独立桌面的 CDP 浏览器。dsh-browser 已占用 `browser-native` 而用户选择 PCWork 时会显示 `provider-conflict`，需要先在插件管理停用 dsh-browser。

### UIA

先 `probe`，`rich=true` 才值得走这条，再 `tree` 拿 token，按 token `click` / `set` / `get` / `wait`。`probe` 会跳过没有窗口类名、没有进程号的隐藏宿主窗口；传 `query` 可按标题、类名、`hwnd` 或 `pid` 子串筛选（`count` 为筛后数、`totalWindows` 为筛选前窗口数），且不破坏未过滤的缓存结果。元素在遍历途中消失时该条目报错而不是整条命令失败。`AutomationId` 常常缺失，定位优先用名字与类型。

#### 界面树

- 缩进与分页：`tree` 按节点深度缩进，可直接语义点击（支持 `Invoke`）的节点行首带 `*`，其余模式能力写进 `{...}`（如 `{Value}`、`{Toggle}`），默认不输出矩形；一页默认与上限都是 8000 字符（低于宿主工具结果修剪阈值，避免被盲剪），末尾给下一页的 `offset`，`limit` 可在 1000-8000 之间调。要按矩形做像素点击时传 `compact: false`。
- 查询与过滤：`query` 只回匹配节点，`count` 是访问到的节点数，`matched` 是匹配数，`emitted` 是实际输出的匹配行数。不可见节点（`IsOffscreen` 或哨兵矩形）默认过滤，回包带 `filteredOffscreen` 说明隐藏了几个；要检查隐藏控件时传 `includeOffscreen: true`，这些行末尾标 `offscreen`。节点还带 `ck`（Toggle 状态，`"mixed"` 为不确定）、`sel`（是否选中）、`exp`（是否展开）与 `rv`（RangeValue 数值），用于增量与动作效果比较。
- 截断与增量：`tree` 的节点带 `cut` 与 `cc` 时表示该节点还有未展开的子级，回包同时给 `cut` 总数与 `complete=false`。用 `root: "<token>"` 从该节点下钻，只遍历它的子树；`root` 失效时回退整窗并带 `degraded=true`。同一窗口、同一 `query` / `depth` / `maxNodes` / `root` 连续读取可传 `since: "latest"` 或上次的 snapshot id，只回 `+` 新增、`~` 变化、`-` 删除三类行，`sinceStatus` 说明是否降级为全量读。

#### 元素动作

- 语义点击：UIA 语义点击走元素引用，`click`、`dblclick`、`focus`、`select` 分别对应默认动作、双击、聚焦与选中；`click` 不再拿 `ExpandCollapse` 兜底。动作前会重新读一次元素矩形并检查可见性，元素失效回 `stale_ref`，不可见回 `offscreen`，不再用旧矩形点偏。它和 `tree` 之间只保留最近 4 份快照，更早的 token 会回 `snapshot_expired`。像素回退用动作前的当前矩形，`mode` 一定要看：`invoke` / `value` / `focus` / `select` 可靠，`pixel` 只当兜底。
- 单元素读取：`get` 读单个元素的 `name`、`type`、`aid`、`enabled`、`offscreen`、`rect`、`value`、`patterns`，以及元素支持的状态：`checked`（Toggle 的 On/Off，Indeterminate 时改给 `toggleState: "indeterminate"`）、`selected`（SelectionItem）、`expanded`（ExpandCollapse）与 `rangeValue`（RangeValue）；token 对不上回 `unresolved`，元素已失效回 `stale_ref`，两种都带 `detail` 与 `hint`。
- 等待：`wait` 按 `predicate`（`exists` / `enabled` / `visible` / `offscreen` / `value` / `name`）轮询到 `timeoutMs`，回 `satisfied` 与 `actual`，不重读整棵树。

### 通道建议

`pcwork_route` 按静态特征、一次 probe 与历史成功率给建议。拿不准时先问它，不要靠记忆猜。配方记在 `stateDir/recipes/<app>.json`，优先级高于静态表；`record` 要带 `target` 与 `channel`，`target` 同时是配方键。

<details>
<summary>坐标动作</summary>

- `move` 绝对定位；`moveRelative` 相对位移，按 `steps` 分步，指针球度会放大相对位移（实测 1.4–3.5 倍），每步读回光标校正到名义点，回包 `corrected` 是校正次数；越过虚拟屏幕边界时回 `clamped: true` 并停在边界。
- `drag` 分 `steps` 步从 `(x1,y1)` 走到 `(x2,y2)`，中途按住 `holdMs`；任何异常路径都会补一次左键抬起，回包 `stage` 指出卡在哪一步。
- `hold` 先定位再按住 `ms` 毫秒，适合长按菜单、按住表头。
- `wheel` 的 `delta` 是原始滚轮量，一格 120，正数向上或向右；`horizontal: true` 走横滚，目标是 Win32 控件时收到 `WM_MOUSEHWHEEL`。
- `chord` 按 `modifiers` 顺序按下、主键 down/up、再逆序抬起；中途失败也保证修饰键抬起，不留按下状态。
- 独立桌面里 `key` 带上非空 `modifiers` 会自动按组合键（`chord`）执行，不需要先失败一次再改；主桌面 `key` 只发单键。键盘命令（`type`、`paste`、`key`、`keydown`、`keyup`、`chord`）不判 `observation` 过期。

</details>

<details>
<summary>实测耗时</summary>

同一台机器实测：

```text
pcwork_snapshot                             118 ms   2560×1440 PNG
pcwork_browser open                         632 ms   端口就绪
playwright-cli attach                       881 ms
playwright-cli goto                         439 ms
playwright-cli run-code（填表→保存→读回）  1017 ms
pcwork_ui probe（整屏窗口能力摘要）         138 ms
pcwork_ui tree（WinForms 夹具 18 节点）      431 ms   含 token 与矩形
pcwork_ui set（ValuePattern 写值）             4 ms   不碰鼠标键盘
pcwork_ui click（Invoke 语义点击）            15 ms   不碰鼠标键盘
pcwork_ui click（无模式 → 矩形中心真点）      47 ms   退回像素通道
pcwork_input launch（CreateProcess）         612 ms
```

慢在回合数，不在 I/O。像素通道每做一步都要先看一眼图才知道下一步点哪里，N 步就是 N 次推理；有稳定引用之后，整段流程能写成一个脚本一次跑完。

</details>

返回 [README](../README.md)。
