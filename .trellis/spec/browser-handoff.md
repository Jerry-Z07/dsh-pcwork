# 请求协助（handoff）契约

适用范围：改 `pcwork_browser` 的 `handoff`、`pcwork_handoff`、`pcwork_viewer`、请求协助卡片、右侧「请求协助」标签页、接管画面与原生观看端时。
两套适配器：浏览器用 `CdpFrameSource` / `CdpInputSink`（`lib/remote-cdp.js`），整块桌面用 `DesktopFrameSource` / `DesktopInputSink`（`lib/desktop-handoff.js`）。结论日期 2026-12-26。

## 硬规则

1. **一次请求只对应一个桌面与一个类别。** 同一桌面同一类别（互斥键 `(desktop, target)`，粒度同规则 12）同时只允许一条 `pending` 请求（含创建期原子占位），重复发起回 `handoff_busy`；`openViewer` 的协助请求与 `handoffDesktop`/`openManualAssist` 共用 `(virtual, desktop)` 互斥。请求记录在 `SessionManager.#assists`，同源客户端通过 `/pcwork/api/assist`、按需 viewer 接口与 `${previewRoute}/assist.ws` 读取与操作，不经过 Agent 回包。
2. **工具调用阻塞到用户决定。** `pcwork_browser { action: "handoff" }` 与 `pcwork_handoff { action: "handoff" }` 带上 `title` 与 `message`，调用等到用户点「操作完成」或「跳过」、超时或取消后直接返回；不再返回接管链接，也没有 `resume`。`cancel` 保留给 Agent 主动取消（只取消调用方会话与目标匹配的请求，批量全取消；会话内部清理走私有同步 `#endAssists`）。浏览器请求不再要求先探到障碍，完成后仍用 `detectObstacle` 复检。
3. **票据只给已校验归属的同源客户端。** 接管画面地址与票据不进列表/广播（`GET /assist`、`/assist.ws`、`#assistView` 一律不含 `viewer`，只带 `hasViewer` 元数据）也不进 Agent 工具输出（`handoff_busy`、`handoff_still_blocked` 等分支也不带 `viewer`）。票据只在按 id 校验过 `sessionId` 归属的同源接口返回：`GET /pcwork/api/assist/<id>/viewer?session=`（403 `assist_forbidden` / 404 `assist_not_found`）与 `POST /assist/open`（回包附带同一 `viewer` 对象，含桌面端 `mirror`）。`assistViewer` 对无 `sessionId` 的旧内部请求放行，对绑定了 `sessionId` 的请求要求严格相等。页面与 WS 走宿主路由默认的 `auth: 'required'`，由宿主查 Host/Origin 与登录 cookie；页面带 CSP `default-src 'none'`（style/script 内联、`connect-src 'self'`、`frame-ancestors 'self' dsh-app:`）、`cache-control: no-store`、`referrer-policy: no-referrer`、`nosniff`。
4. **客户端数据帧默认关闭。** `WsConnection.accept(request, socket, head, { allowClientData: true, maxClientFrame })` 才收文本/二进制；事件通道 `/assist.ws` 与服务端推送通道保持单向，收到数据帧回 1003。观看页上限 `MAX_MESSAGE_BYTES`（256 KiB），超限 1009，二进制/坏 JSON/未知类型 1008，handler 抛错 1011。
5. **观看页协议顺序固定。** 服务端连上先发 `hello {codec, capabilities, target, presentation}` 与 `status waiting`；客户端回 `ready` 后才推帧并转 `status active`；`done` 先 `probe()`（桌面接管没有 probe，直接结算）再 `settle`；`skip` 直接按跳过收尾；收尾先发 `status ended {reason}` 再 `close(1000)`。断线后留 10 秒重连，超时按 `cancelled` 收（对请求协助按跳过结算）。提示条按钮只在 `viewer.ws` 连上并收到 `hello` 后可用；断线或 4001 被顶下线时禁用，重连拿到 `hello` 恢复；发送 `done/skip` 未成功不置 `doneSent`，提示稍候再试。
6. **输入只走归一化坐标。** `pointer` 用 `u` / `v`（0–1，相对画面），`wheel` 同；坐标按 `object-fit: contain` 的实际绘制矩形（`contentRect()`）换算，黑边内点击 `clamp01` 到边缘，自绘光标与相对位移用同一矩形。服务端按最新 meta 换算：浏览器是 CSS px（`deviceWidth` / `deviceHeight`），桌面是会话原生像素（`#desktop.width/height`，不是编码流的输出尺寸）。键盘 `key` / `code` / `modifiers` 由适配器翻成输入：浏览器走 CDP，桌面走 helper 的虚拟键码。`ready` 前没有 meta 的输入丢弃。观看页先点一下画面才转发输入，没接管时移动与滚轮都不发，只有点下去才捕获；指针锁定被拒时退到绝对坐标模式，按指针位置直接换算，系统指针保持可见。按下与抬起按按钮表配对，脱离后重新接管的那一下照样转发。
7. **完成后再探测浏览器页面。** 浏览器请求完成后调用 `probePage` 并 `detectObstacle`：障碍消失回 `{ ok: true, status: "completed", observation, page }`；仍有障碍回 `handoff_still_blocked` 与证据；用户跳过回 `{ ok: true, status: "skipped" }`。超时回 `user_timeout`，取消回 `handoff_cancelled`，传输断开回 `handoff_transport`。主桌面可见浏览器只把窗口提到前台并出卡片；扩展模式调用原厂 `handoff` 并出卡片。
8. **采集与输入解耦。** `RemoteSession` 只依赖 `FrameSource` / `InputSink` / `probe`。桌面帧源订阅 `PreviewStream`，把 `[1B flags][AU]` 翻成 `key` / `delta`，config 文本原样转成页面的 config 帧；`PreviewStream` 缓存最近一个关键帧，新订阅者在 config 之后先收到它再收增量；首次 meta 先于首帧发出。
9. **画中画与请求协助互斥。** 同一页面的 CDP screencast 只能有一条：`handoff` 前必须停掉同桌面画中画；`watchState()` 对已有活跃浏览器接管的桌面不再列出目标。画中画只读，不接输入，不签票据。
10. **请求期间 Agent 不得继续驱动这块桌面。** 归属门在 `SessionManager.act`：虚拟桌面上有桌面接管时，除 `snapshot` 与 `waitUser` 外的动作一律回 `awaiting_user`。主桌面靠租约与用户抢占（`preempted`）自保护。`pcwork_exec` 不挡，回包里带 `note` 提醒。
11. **用户切走就抬键。** `release`（控制消息，不耗令牌桶）在收到 `release`、观看者断开、`end()` 三处调 `sink.release()`；桌面输入汇抬起所有按住的按钮、键与修饰键，幂等。浏览器输入汇没有可抬的状态，忽略即可。
12. **两套接管按 `target.kind` 分表。** `#viewerFor(desktop, kind, mode)` 同时比桌面、类别与模式；同一个虚拟桌面上可以并存浏览器请求与桌面请求；`#viewers` 按 ticket 存，不是按桌面存。
13. **桌面与网页接管画面共用一套设计。** 全幅画面、顶部提示条（标题 + 主操作 + 关闭）、无冗余文字；点画面接管，`Ctrl+Alt` 脱控，主操作完成，关闭或关窗跳过。网页端刷新与粘贴是图标按钮；原生观看端用 `--banner` 与 `--action` 参数，经输入桥的 `done` / `skip` / `r` 行与宿主交互。原生观看端优先硬件解码，失败回退软解，`viewer.log` 记录解码路径与回退原因。
14. **窗口模式先出卡片，用户同意后直接开窗。** 请求协助与 `pcwork_viewer open` 都不自动开窗；用户点「打开接管窗口」后调用 `openViewer({ userInitiated: true })` 直接开窗，不再要求去面板二次点击。`pcwork_viewer open` 没有对话身份或子代理调用时退回面板提示并回 `user_required`。
15. **主桌面上的用户输入在下一轮输入之前提醒一次。** broker 的低层钩子看到真实键鼠时记一条 `{hwnd, at}`；`SessionManager.mainActivityNotice` 按最后在主桌面上派发过动作的 Agent 认领，`agent/pre-step` 拼成 `createUserMessage` 接到这一轮输入的最后。记录取一次就清空，交接、收工与已回 `preempted` 的那次动作都会丢掉它。
16. **完成/跳过校验会话，标签按快照收尾，单窗口呈现。** `completeAssist` 必须收非空 `id`，请求带 `sessionId` 时要求调用方 `sessionId` 相等（HTTP 传 body `sessionId` 或 `?session=`），否则回 `assist_not_found`（404）或 `assist_forbidden`（403），省略 `id` 不再取最新一条。卡片以 `precedence` 函数 `() => 0` 注册（不顶掉 precedence 1 的普通提问卡与 0 的 approval 之外的非本卡覆盖语义由宿主 pendingDomains 规则决定），提交时带 `sessionId` 并用 `useRef` 锁防同一 tick 连点，`ok:false` 响应展示 `detail`；HTTP 端点业务失败抛错返回对应非 200 状态（`assist_not_found` 404、`assist_forbidden` 403、`handoff_busy` 409）。shell 与 better-sidebar 的协助标签都只在 `shared.assist.ready` 为真且请求不在列表时关闭一次（覆盖刷新遗留的过期标签）；better-sidebar 标签类型设 `hidden: true` 不进 `+` 菜单/引导页。`document.hidden` 的窗口不自动开画面标签，切回可见补开，减少多窗口自动互踢 4001。
17. **标签页按需拉 viewer 且不随广播闪烁。** `AssistTabBody` 拉 viewer 的 effect 只依赖原语 `[requestId, hasViewer, sessionId]`，不因 `requests` 数组每次广播换引用而重拉或更换 iframe `src`；iframe 优先用 `viewer.mirror`（桌面端非宿主端口可用），退回 `viewer.url`。`openAssistTab` 与 `openPendingTabs` 依据元数据 `hasViewer === true` 判断是否开画面标签。
18. **创建占位与异步资源收尾。** `handoff`、`handoffDesktop`、`openManualAssist`、`openViewer`（非 userInitiated 且 previewMode 为 client）通过 `#claimAssistSlot(desktop, target)` 同步占位（查 `#assistFor` 与 `#assistPreparing`），`await` 准备资源期间并发同键请求立即回 `handoff_busy`；`finally` 释放占位，未建成请求时已创建的 viewer 从 `#viewers` 删除并 `end('cancelled')` 回收。`#spawnViewerProcess` 以 `#viewerSpawnPromise` 单飞去重，`closeViewer` 先等在途 spawn 落地；`#completeAssist` 原生首开用 `request.nativeOpenPromise` 单飞去重，若 spawn 完成前请求已非 pending，则 `closeViewer()` 收掉孤儿窗口并回 `assist_not_found`。`viewer-bridge.open()` 缓存进行中 Promise 并同步占位 `server`，`close()` 清掉 Promise，并发调用拿到同一有效 `port`/`token`。
19. **取消原因码与 WS 生命周期。** `closeSession`/`dispose` 调同步 `#endAssists()` 先把全部 pending 置 `cancelledByAgent` 并立即 `#finishAssist(..., { status: 'cancelled' })`，再异步 `viewer.end`（`viewer.settled` 不会抢先把状态改成 transport），等待方拿 `handoff_cancelled`。`attachAssistEvents` 在 accept 后调用 `peer.startHeartbeat()`，首帧或 `#broadcastAssist` 的 `sendText` 返回 false 时从 `#assistClients` 移除并 `peer.close(1011, ...)`；`dispose()` 遍历 `#assistClients` `peer.close(1001, ...)` 并清空集合。客户端 `closeAssistEvents()` 先把 `state.assist.socket` 置 null、清回调再 `close()`（`onclose` 校验 `state.assist.socket === socket` 防旧 socket 误重连），与 `visibilitychange` 监听一起在 `mountAssist` 的 `ctx.effect` disposer 里清理。
20. **镜像换票与入口地址收集。** `host-entry` 保留 `registerHostEntry` 被动监听（只读 entries，找不到同源条目置 null），并提供 `collectHostEntryUrl(ctx, origin)` 主动同步 `ctx.emit(webServer, 'webserver/entry-url', origin, entries)` 收集带 `token` 的同源入口（监听器只 push 不 emit，故不递归；`ctx.emit` 异常 catch 后退回被动缓存）。`routes.js` 的镜像 `entryUrl` 与 `external-open.js` 的 `externalOpenUrl` 都用它。`mirror.js` `mintCookie` 直接打宿主端口但请求 `host` 写镜像 `authority`（`requestAudience` 按 Host 含端口取 authority，`cookieName(authority)` 绑定镜像端口，因此后续转发也必须保留镜像 Host 而不能改写成宿主 Host），透传完整 `set-cookie` 列表（单条传字符串、多条传数组），`http.request` 用 `agent: false` 避免全局 keep-alive 池在上游残留空闲连接，`upgrade` 隧道任一端 `close`/`error` 销毁另一端（`http.Server.close()` 不会关闭 upgrade 后的裸 socket）。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| `handoff` 回 `handoff_unsupported` | 桌面上没有活着的浏览器；先 `pcwork_browser open`。`pcwork_handoff` 对 `desktop: 'main'` 也回这个码，主桌面用 `pcwork_wait` |
| `handoff` 回 `handoff_busy` | 同一桌面同一类别已有请求协助在进行；等用户完成或跳过，或先 `cancel` |
| `handoff_transport` | 接管画面断开或读不到页面；看 `pcwork_preview` 是否有画面，再重试 |
| `handoff_still_blocked` | 用户点了操作完成，但页面仍有障碍；把证据发给用户或再次请求协助 |
| 观看页 403 | 没有 DSH 登录态，或票据过期；重新发起请求协助 |
| WS 1008 | 票据无效、5 秒内没发 `auth`、会话已结束，或已有观看者 |
| WS 1009 | 客户端帧超过 256 KiB |
| 首帧迟迟不来 | 浏览器：静态页没有重绘，点刷新图标（`Page.captureScreenshot`）。桌面：新订阅者会先拿到缓存关键帧；如果缓存帧后面已走过增量帧，它只是一帧静画面，增量要等下一个真关键帧 |
| 桌面页显示「当前浏览器不支持 WebCodecs」 | 换 Chrome/Edge；JPEG 观看页（浏览器接管）仍可用 |
| 卡片不出现 | 当前宿主没有 `uiSession` 或 `conversation.composer`，或请求来自子代理；改用面板提示与右侧标签页 |
| 动作回 `awaiting_user` | 桌面正在由用户操作；等用户脱控或完成后再继续 |
| 原生窗口里点右键变成中键或没反应 | 输入桥的按钮表按 `0=左、1=右、2=中` 映射，检查 `lib/viewer-bridge.js` 的 `BUTTONS` |
| 原生窗口里 `Ctrl+Alt` 没脱控 | 检查 `viewer.cpp` 的 `ctrlAlt` 判断与 `swallowedKeys`，以及桥是否收到 `release` |
| 点击位置偏 | 浏览器查 meta 的 `deviceWidth` / `deviceHeight`（CSS px）；桌面查 `#desktop` 的原生尺寸，别按流的分辨率算 |

## 不做

浏览器观看页只给页面视口：浏览器自己的地址栏、标签页、文件选择器、WebAuthn / 证书选择与原生权限弹窗不在画面里。粘贴按钮只读剪贴板，不提供剪贴板写回。
桌面观看页给的是整块桌面，但没有提权通道：高完整性窗口（任务管理器、管理员程序）点不动，UAC 提权提示只能由用户处理。
