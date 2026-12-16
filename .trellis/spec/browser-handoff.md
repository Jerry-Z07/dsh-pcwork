# 接管（handoff）契约

适用范围：改 `pcwork_browser` 的 `handoff` / `resume`、`pcwork_handoff`、观看页、画中画帧流，或把 `RemoteSession` 接到别的桌面后端。
两套适配器：浏览器用 `CdpFrameSource` / `CdpInputSink`（`lib/remote-cdp.js`），整块桌面用 `DesktopFrameSource` / `DesktopInputSink`（`lib/desktop-handoff.js`）。
结论日期 2026-11-23；证据：`npm run test:unit` 270 项（含 `test/desktop-handoff.test.js` 19 条）、`npm run test:remote` 无头端到端 1 例。

## 硬规则

1. **一条 handoff 只给一个控制面。** `status.headless || desktop === 'virtual'` 时回 `viewer.url`（观看页）；主桌面可见实例仍把真实窗口交给本人，不创建观看页。不要同时提供两条路：「完成」信号只存在于观看页，用户在真窗口里操作会让 `resume` 等不到 `done`。主桌面不签观看页：`pcwork_handoff { desktop: 'main' }` 回 `handoff_unsupported` 并指向 `pcwork_wait`。
2. **票据由 handoff 签发，绑会话、桌面与类别。** TTL 600 秒；主桌面可见路径不签发。HTTP 页面校验 `?ticket=`（无效 403），WebSocket 首条消息 `{type:'auth',ticket}`（无效或 5 秒未发 1008）；WS 升级只按 `${previewRoute}/viewer.ws` 精确匹配，票据不放在升级 URL 里。`viewer.expiresAt` 与 `recommendedTimeoutMs`（300 秒）随回包给出。
3. **观看页与预览页过同一道登录闸门。** 页面与 WS 都走宿主路由的默认 `auth: 'required'`：由宿主在分配请求前查 Host/Origin 围栏与登录 cookie，不通过时回 401/403，插件不再自己查一遍；页面带 CSP `default-src 'none'`（style/script 内联、`connect-src 'self'`、`frame-ancestors 'none'`）、`cache-control: no-store`、`referrer-policy: no-referrer`、`nosniff`。输入、票据、帧内容不进日志。桌面端的外部链接由 `externalOpenUrl` 包装成 DSH 下发的入口地址，先换 cookie 再按 `#pcwork-open=` 跳到同源目标；token 与 hash 必须一起保留，否则会回到 401/403。
4. **客户端数据帧默认关闭。** `WsConnection.accept(request, socket, head, { allowClientData: true, maxClientFrame })` 才收文本/二进制；预览流仍是单向，收到数据帧回 1003。观看页上限 `MAX_MESSAGE_BYTES`（256 KiB），超限 1009，二进制/坏 JSON/未知类型 1008，handler 抛错 1011。
5. **观看页协议顺序固定。** 服务端连上先发 `hello {codec, capabilities, target}` 与 `status waiting`；客户端回 `ready` 后才推帧并转 `status active`；`done` 先 `probe()`（桌面接管没有 probe，直接结算）再 `settle`；收尾先发 `status ended {reason}` 再 `close(1000)`。断线后留 10 秒重连，超时按 `cancelled` 收。
6. **输入只走归一化坐标。** `pointer` 用 `u` / `v`（0–1，相对画面），`wheel` 同；服务端按最新 meta 换算：浏览器是 CSS px（`deviceWidth` / `deviceHeight`），桌面是会话原生像素（`#desktop.width/height`，不是编码流的输出尺寸）。键盘 `key` / `code` / `modifiers` 由适配器翻成输入：浏览器走 CDP，桌面走 helper 的虚拟键码。`ready` 前没有 meta 的输入丢弃。观看页先点一下画面才转发输入，没接管时移动与滚轮都不发，只有点下去才捕获；指针锁定成功时按相对位移累加，不请求 `unadjustedMovement`（保留系统加速，否则灵敏度只取决于鼠标 DPI）；`requestPointerLock` 被拒时退到绝对坐标模式，按指针位置直接换算，系统指针保持可见，状态栏写明原因（DSH 桌面端的内置浏览器禁用了这个权限）。按下与抬起按按钮表配对，脱离后重新接管的那一下照样转发，否则每次按 Esc 之后都要多点一下。
7. **resume 的语义按控制面分。** 观看者未连上：`ok: true, pending: true`，不结束会话；`done` 后浏览器重探页面（仍有障碍 `handoff_still_blocked`），成功换新 `observation`；`cancelled` / `timeout` / `transport` 分别回对应原因码。没有 viewer 的主桌面路径保留轮询。
8. **采集与输入解耦。** `RemoteSession` 只依赖 `FrameSource` / `InputSink` / `probe`。浏览器帧源的 config/key/delta 直接吃 screencast；桌面帧源订阅 `PreviewStream`（`subscribe`），把 `[1B flags][AU]` 翻成 `key`/`delta`，config 文本原样转成页面的 config 帧。`PreviewStream` 缓存最近一个关键帧，新订阅者在 config 之后先收到它，再收增量：WGC 在静止桌面不出帧，没有这一帧观看页会永远黑屏。如果缓存关键帧之后已经走过增量帧，补发只当静帧，服务端保持 `needKey` 等下一个真关键帧再放行增量，避免参考帧错位花屏。首次 meta 先于首帧发出。
9. **同一页面只有一条 CDP screencast。** 画中画帧流（`BrowserWatchStream`）与 handoff 互斥：`handoff` 探页面之前必须停掉同桌面的画中画；`watchState()` 对已有活跃 viewer 的桌面不再列出目标。画中画只读，不接输入，不签票据。`watchState()` 的 `agent` / `session` 只用于显示，权限判断仍以 `#owner` / `#assertOwner` 为准。桌面接管的观看页不占用这条：预览流是独立的一路，画中画与观看页可以同时出画。
10. **交接期间 Agent 不得继续驱动这块桌面。** 归属门在 `SessionManager.act`：虚拟桌面上有桌面接管时，除 `snapshot` 与 `waitUser` 外的动作一律回 `awaiting_user`。主桌面靠租约与用户抢占（`preempted`）自保护。`pcwork_exec` 不挡（命令可能本来就在用户接管前发出），回包里带 `note` 提醒。
11. **用户切走就抬键。** 观看页发 `release`（控制消息，不耗令牌桶），`RemoteSession` 在收到 `release`、观看者断开、`end()` 三处调 `sink.release()`；桌面输入汇抬起所有按住的按钮、键与修饰键，`release` 幂等。浏览器输入汇没有可抬的状态，忽略即可。
13. **桌面接管的指针形状由桌面给。** 观看页每 100 毫秒发 `{type:'cursor'}`，`RemoteSession` 用 `cursorShape` provider 问 helper 的 `cursor` 命令，回 `{type:'cursor',hash,hotspotX,hotspotY,width,height,image}`（PNG base64）；`hash` 与上一次相同不重发，桌面把光标藏起来或查询失败时不回，页面保留上一个形状。页面按热点对齐指针位置本地绘制，指针位置也由页面本地累加，不等帧回显。浏览器接管没有形状来源，用内置箭头。
12. **两套接管按 `target.kind` 分表。** `#viewerFor(desktop, kind)` 同时比桌面与类别：同一个虚拟桌面上可以并存一个浏览器接管与一个桌面接管，`resume` 只认自己那个，`busy` 只对自己那个成立。`#viewers` 按 ticket 存，不是按桌面存。
14. **原生观看窗口也是一条控制面，与网页接管互斥。** 窗口控制权在 Agent 与 user 之间切换，经输入桥的 `begin` / `release` 同步：用户第一次在画面里点击、滚轮或按键自动转 user，窗口右下角按钮在「继续操作」与「交还桌面」之间切换；窗口关闭或输入桥断开等于交还 Agent。未接管时鼠标在窗口里移动只是悬停，不把位置发给桌面，避免挪动独立桌面的光标与 Agent 指针。窗口保留本机输入法组合，按独立桌面的光标位置摆放组合窗与候选窗：窗口每 200ms 向输入桥要一次 helper 的 `caret`（Win32 光标优先，UIA 文本选区兜底，桌面屏幕像素），换算成客户区坐标后调用 `ImmSetCompositionWindow` / `ImmSetCandidateWindow`。user 持有时 `act` 的非只读动作回 `awaiting_user`，动作执行期间控制权变了回 `preempted`。鼠标按钮两端统一为 `0=左、1=右、2=中`。
15. **用户刚动过键鼠时，非只读输入等桌面安静再派发。** `SessionManager.act` 在归属门之后、派发之前按 `inputQuietMs`（默认 500）等桌面空闲，最多等 `inputQuietMaxWaitMs`（默认 1000），超时照常派发。主桌面的空闲时间来自 broker 的低层钩子（`idle` 命令；钩子没装或 broker 没连上就没有空闲时间，不等）；独立桌面取观看端记下的最后输入时间，网页接管与原生观看窗口的输入都算。只读动作不等；等待期间用户接管独立桌面，回 `awaiting_user`。
16. **主桌面上的用户输入在下一轮输入之前提醒一次。** broker 的低层钩子看到真实键鼠时，把当时租着的窗口记成一条 `{hwnd, at}`（每段租约最多一条）；`SessionManager.mainActivityNotice` 按「最后在主桌面上派发过动作的 Agent」认领，`agent/pre-step` 把 `activityText` 拼成 `createUserMessage`（`source.kind = 'pcwork-activity'`、`form: 'notice'`）接到这一轮输入的最后。记录取一次就清空，交接、收工与已回 `preempted` 的那次动作都会丢掉它。别的 Agent 拿不到这条记录：提醒跟着桌面上的实际动手方，不跟会话广播。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| `handoff` 回 `handoff_unsupported` | 桌面上没有活着的浏览器；先 `pcwork_browser open`。无头 / 虚拟桌面不再走这个码 |
| `pcwork_handoff` 回 `handoff_unsupported` | `desktop: 'main'`：主桌面用 `pcwork_wait`，不签观看页 |
| `pcwork_handoff` 回 `handoff_transport` | 预览流没起来（编码器缺失、流重连中）；看 `pcwork_preview` 是否有画面，再重试 |
| 观看页 403 | 没有 DSH 登录态，或票据过期；重新 handoff |
| WS 1008 | 票据无效、5 秒内没发 `auth`、会话已结束，或已有观看者 |
| WS 1009 | 客户端帧超过 256 KiB |
| 首帧迟迟不来 | 浏览器：静态页没有重绘，点「刷新」（`Page.captureScreenshot`）。桌面：新订阅者会先拿到缓存关键帧；如果缓存帧后面已走过增量帧，它只是一帧静画面，增量要等下一个真关键帧（`#lastKeyFresh` 为假时保持 `needKey`）。如果流刚开、还没出过关键帧，就要等第一个 GOP：`-g` 按帧率的两倍算，桌面静止时出帧慢，可能远不止 2 秒；流断了就重新 handoff |
| 桌面页显示「这个浏览器不支持 WebCodecs」 | 换 Chrome/Edge；JPEG 观看页（浏览器接管）仍可用 |
| `resume` 一直 `pending` | 链接还没被打开；提醒用户，票据过期后重新 handoff |
| 动作回 `awaiting_user` | 桌面正在由用户接管；先 `resume`，回来重新 `snapshot` / `tree` |
| 原生窗口里点右键变成中键或没反应 | 输入桥的按钮表按 `0=左、1=右、2=中` 映射，检查 `lib/viewer-bridge.js` 的 `BUTTONS` |
| 指针形状不跟着变 | 桌面接管的形状来自 helper 的 `cursor` 命令，先确认 helper 在、`hash` 有变化；浏览器接管固定内置箭头 |
| 点击位置偏 | 浏览器查 meta 的 `deviceWidth` / `deviceHeight`（CSS px）；桌面查 `#desktop` 的原生尺寸，别按流的分辨率算 |
| WS 1006 / 1011 | 断开后按 500ms 退避重连；1011 是服务端处理异常，查日志 |

## 不做

浏览器观看页只给页面视口：浏览器自己的地址栏、标签页、文件选择器、WebAuthn / 证书选择与原生权限弹窗不在画面里。粘贴按钮只读剪贴板，不提供剪贴板写回。
桌面观看页给的是整块桌面，但没有提权通道：高完整性窗口（任务管理器、管理员程序）点不动，UAC 提权提示只能由用户处理。
