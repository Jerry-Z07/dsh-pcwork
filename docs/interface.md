# 界面

PCWork 在 Web GUI 右侧提供面板、画中画、接管窗口与状态牌。

返回 [README](../README.md) 查看安装与工具概览。

## 右侧面板

插件在 Web GUI 右侧边栏注册 `PCWork` 功能区。装了 `dsh-better-sidebar` 时走它的 tab 名册，没装则注册成 shell 右栏自带的 tab 类型。

- 预览屏在上，状态与信息在下。画面套在窄边电视外框里，右下角一盏灯表示状态：红＝未打开，琥珀＝打开中、关闭中或被另一个对话占着，绿＝已打开。
- 信息最多两行：第一行是会话号、帧率、分辨率；第二行只在桌面服务断开或有人排队时出现。
- 操作：打开独立桌面、关闭独立桌面、截取画面、打开接管窗口、打开预览页、显示画中画。请求进行中按钮禁用，关闭前会确认。
- 桌面是整机一份，面板按当前对话判断归属。别的对话开着时，灯转琥珀、屏上写「另一个对话正在使用独立桌面」并带上那个对话的标题，打开、关闭、截取、接管、预览、画中画全部禁用；那个对话关掉之后自动恢复。
- 预览断线会自动重连 5 次，仍失败时显示原因与「重试预览」。

<details>
<summary>技术细节</summary>

- 预览走 `<previewRoute>/stream.ws`，H.264 / HEVC / AV1 由浏览器 WebCodecs 解码。
- 独立桌面的画面优先走 WebRTC（`<previewRoute>/webrtc.ws` 信令，支持 H.264 / HEVC / AV1）；浏览器解不了当前编码器、ICE 不通或媒体通道掉线时回退 `stream.ws` 加 WebCodecs，面板会写明已回退。
- `GET /pcwork/api/state` 的 `stream` 带 `transport`（`webrtc` / `websocket`）与 `backend`（`nvenc` / `onevpl` / `amf` / `ffmpeg`）；`transport` 是服务端首选路径，实际回退状态以观看页提示为准。
- 面板每 2 秒轮询一次状态；tab 隐藏或面板卸载时断开预览流并释放解码器。面板不直连会话服务端口，只走宿主同源路由。

</details>

## 接管窗口

侧栏预览和画中画都只负责看。要操作独立桌面时点「打开接管窗口」，或者双击预览画面、画中画，打开独立的大窗口；按钮和双击复用同一个窗口，不会越点越多。窗口里点一下画面就能用鼠标、滚轮、键盘和中文输入操作独立桌面，鼠标指针由窗口本地绘制，不等待视频帧回显。按「交还桌面」结束接管并把控制权交回 agent。

- 用户持有控制权时，`pcwork_input` 与 `pcwork_ui` 的点击、填写等写操作拒绝执行，`pcwork_snapshot`、`pcwork_wait` 与只读的 `pcwork_ui` 探测仍可用；`pcwork_exec` 不挡，只附一句提醒。用户脱离后 agent 恢复操作，再次观测会拿到新的窗口表。
- 窗口默认按 1600×1000 打开，可以继续拉大或最大化。

## 画中画

独立桌面和无头浏览器没有可看的窗口时，Web GUI 在页面右下角浮出一块只读画面。画中画每 2 秒检查一次有没有可看的画面：

- 独立桌面显示实时画面。
- 无头浏览器显示浏览器画面。
- 可见的主桌面浏览器不出现，用户已经能在屏幕上看它。

画中画可拖动、缩放、收起，画面按流分辨率的宽高比等比缩放。关掉之后不再自动出现，侧栏的「显示画中画」随时把它叫回来；设置页把「画中画」改成「手动」则只在点过这个按钮之后出现。

浏览器支持 Document Picture-in-Picture 时，标题栏的「弹出」可以把它变成置顶窗口；窗口拉大时按窗口大小重画画面，比例不同处留黑边。画面只读，要操作走接手页。

<details>
<summary>技术细节</summary>

- 画中画轮询 `GET /pcwork/api/watch`；独立桌面显示 `stream.ws?pip=1`，复用会话服务的 H.264 / HEVC / AV1 码流。
- 无头浏览器显示 `browser.ws?desktop=…`，帧来自 CDP screencast 的 JPEG。

</details>

## 接手页

网页要求登录、验证码或别的操作时，agent 会把页面交给用户接手。主桌面且窗口可见时，窗口会到最上层并闪一下任务栏；无头实例或独立桌面上的实例会返回一个接手页链接，用户在自己的浏览器里打开。

- 接手页显示页面视口，鼠标、滚轮、键盘与中文输入都发到页面。右下「交还桌面」结束本次接管，旁边有「刷新画面」与「粘贴」。
- 链接默认 10 分钟有效；同一时刻只接受一个用户，断开后留 10 秒重连。同一张票在另一个窗口打开时，旧页面停止重连并提示查看页已在别处打开。
- 画面优先走 WebRTC；媒体通道掉线后自动切到兼容模式，状态栏写明「已连接（兼容模式）」，最多等一个关键帧（2 秒）恢复画面。
- 地址栏、标签页、文件选择器、WebAuthn 与证书选择不在画面里，做不了。
- 整块独立桌面也可以交给用户接手，看到的是桌面画面，开始菜单、任务栏与系统对话框都在里面。高完整性窗口点不动；agent 可以用提权执行启动管理员命令。程序自己弹出的 UAC 提示会覆盖接手页，可以直接操作。

<details>
<summary>agent 侧行为</summary>

- 浏览器用 `pcwork_browser { action: "handoff" }`，整块桌面用 `pcwork_handoff { action: "handoff", desktop: "virtual" }`。主桌面且窗口可见时撤掉租约、把窗口摆到最上层；否则回 `viewer.url`。
- `resume` 读页面直到障碍消失，默认 `timeoutMs` 120 秒；用户没连上回 `pending: true`，页面仍有障碍回 `handoff_still_blocked`，用户关页面 10 秒宽限后回 `handoff_cancelled`。整块桌面的 `resume` 默认等 300 秒，`viewer.recommendedTimeoutMs` 是这个建议值。
- 交接期间 `pcwork_input` 与 `pcwork_ui` 的写操作回 `awaiting_user`，`snapshot`、`wait` 与只读探测照常；`pcwork_exec` 不挡，只附一句提醒，命令启动的窗口可能和用户抢焦点。
- 接手页与预览页共用 DSH 登录态。Web 形态下浏览器里已经登进 Web GUI，预览页就能直接开；没有 cookie 会拿到 401。桌面端不要手拼地址，工具返回的链接会先走 DSH 的 launch token 入口换 cookie，再跳到目标页。
- 地址只作证据不作判据。过完墙之后地址常常还是 `/login`，要看密码框、登录字样、验证码或拦截字样这类实体信号。

</details>

## 状态牌

独立桌面右上角有一块常驻状态牌，写清这块桌面归谁在用、开了多久、空闲多久、几点自动注销、几个用户在排队。点「关闭」会先问「确认关闭独立桌面？」，10 秒内不确认就取消；确认后按正常收尾注销子会话。

状态牌不抢焦点、不进任务栏，牌体命中穿透，只有按钮吃点击；agent 点不到关闭按钮，按钮也不进 UIA 树。`sessionHud: false` 可以关掉。

宿主每 3 秒推一次状态，牌面自己按秒走表。推不上去时继续重试。有工具在跑时牌面显示「正在执行」，超过 15 秒没有推送才显示「PCWork 已断开」。

## DeepSeek Harness 桌面端

桌面端把 Web GUI 放在 `dsh-app://app` 下，宿主仍是同一个 DSH Host 进程，插件按 Web 客户端加载。

<details>
<summary>桌面端技术说明</summary>

- 面板、画中画、预览页与接手页的 WebSocket 先取 `globalThis.__DSH_TRANSPORT__.streamBaseUrl` 当 base，再换成 `ws://127.0.0.1:<port>/...`；没有注入时退回页面 origin。
- `pcwork_preview` 与接手页返回的 `url` 在桌面端包装成 DSH 根入口：先带 `?token=` 换登录 cookie，再由客户端按 `#pcwork-open=` 跳到同源目标。
- 插件装在 profile 里，Web 形态用 `web`，桌面端用 `desktop`，两边各装一次。桌面 profile 只由应用管理，`dsh plugin --profile desktop` 会被 CLI 拒绝。

</details>

---

返回 [README](../README.md)。
