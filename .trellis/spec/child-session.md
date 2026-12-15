# 子会话建立契约

适用范围：任何要建 Windows child session、或往子会话里投递进程的改动。
结论日期 2026-11-19，宿主 `Low(0x1000)`、非提权，端到端实测通过。

## 硬规则

1. **会话服务必须是 `Medium(0x2000)` 令牌。**
   Low 与 High 都在「建追加传输」阶段失败，与配置、参数、客户端调用序列无关：
   Medium 在 0.2–1.2 秒 `OnConnected`；Low/High 16 秒后 `226 + 516`，或被控件等到超时。
   ETW（`Microsoft-Windows-TerminalServices-ClientActiveXCore`）里失败臂只有
   `TcpStateConnectingTransport`，从来等不到 `TcpEventTransportConnected`；netstat 采样零出站连接。
   所以失败不在 TCP，也不在属性门读 false。

2. **到达 Medium 的唯一可靠方式是服务投递 `launch`。**
   `pcwork-launch` 的 `SpawnInSession` 在 `DuplicateTokenEx` 之后显式
   `SetIntegrity(token, "medium")`，与调用方级别无关：Low 宿主也能拿到 Medium 子进程。
   `spawn-token` 走 WTS 完整令牌 → High，会话服务的传输路线不采用它，插件配置的 `serviceDelivery` 也不接受。
   提权执行与高权限输入中继仍用 `spawn-token` 把 `--exec-once` / `--input-relay` helper 投进子会话。
   本地直起（不经服务）在 DSH 沙箱宿主里不可用，见「未闭合」一节。

3. **被投递的 exe 不能放在带 Low 标签的目录里。**
   工作区 `D:\path\to\PCWork` 带 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`，
   从该目录启动的 exe 一律 `Low(0x1000)`，**连 SYSTEM 服务的 `SetIntegrity(medium)` 也压不过**（映像标签优先于令牌）。
   因此 `lib/native-stage.js` 在 `openSession` 前把 sidecar / session-ctl / helper 复制到
   `%LOCALAPPDATA%\dsh-pcwork\bin-<指纹>` 再启动。`PCWORK_NO_STAGE=1` 可关闭，仅用于对照实验。

4. **helper 投递传 `pid`，不传 `session`。**
   服务拿到 `session` 时按会话号取用户令牌；旧实现用 toolhelp 扫描取第一个用户进程，
   那个令牌可能来自受限/短命进程，`CreateProcessAsUser` 解析 `winsta0\default` 时返回
   267（目录名称无效）。现已改成先 `WTSQueryUserToken`、失败才退回扫描，两条路都实测通过，
   但客户端仍应优先借会话内 `explorer.exe` 的 pid（`#sessionProcesses` + 最多 3 个候选）。
   登录没完时一个可借令牌的进程都没有，这跟 367 一样是暂时的，`#launchInSession` 会在预算内重试；
   `open` 那次投递仍可能落空，`#ensureHelper` 接不上时会补投一次（5 秒节流），不要凭一次
   `open` 的 `helperError` 断定这个会话没有输入通道。

5. **名额只有重启能清。**
   残留子会话（含别的程序占着的）会让 `logoff --any` 返回 `win32Error=5`（Medium 下缺 SeTcbPrivilege）。
   `close` 之后必须校验 `pcwork-session-ctl status` 的 `childSessionId === 0`；
   `lib/session.js` 的 `#noteUnreleasedSlot` 会在没释放时把「只有重启机器能清」写进报错。

6. **同一路线允许退避重试。** `sessionAttempts` / `sessionRetryDelayMs` 默认 2 次 / 15 秒，
   只对 `session_unavailable` 重试，不重试 `child_session_occupied` 这类确定性错误。
   机器进入 churn 状态时同一命令会呈现三种结果（16 秒 516 / 60 秒卡死 / 偶发成功），
   靠单次结果判定机制会得出错误结论。

7. **归属由租约判定，不由会话号判定。**
   会话号是全机共享的，读到「名额等于某个会话号」并不能推出「那是我的残留」。`<stateDir>/lease/desktop.json`
   记着持有者身份、租约 token 与心跳，`close` 注销完会话才还租约。心跳过期不等于可以夺：
   名额指向租约里的会话号且持有者进程已死才算僵尸，进程还活着一律等。
   活着与否看持有者留在租约里的探活管道（`alivePipe`）：连得上就是在，回 `ENOENT` 说明进程没了。
   不能只看 pid：pid 会被同机的其他进程复用，`process.kill(pid, 0)` 对复用者照样成功，
   死进程就会被一直判成活的，名额再也回收不了。没有管道字段的是旧版租约，退回看 pid。
   `child-session.json` 是旧版记录，当前版本不再读写，归属只看租约。
   关停期间 `holder.state` 是 `closing`：那时 helper 端点已经不可用、流已停，`status` 看起来和崩溃残留一样，
   状态字段就是用来分开这两件事的。
   独占必须自带让位：`desktop_busy` 里带持有者的自动释放倒计时（`etaMs`），持有者闲置超过
   `slotYieldIdleSeconds` 又有 agent 在排队时提前释放。没有这两条，「排队」就退化成「比谁的兜底先到」，
   排队的 agent 只会原地重试。
   面板点开的桌面没有 agent 身份（`holder.owner` 是 `host`）：第一个动手的 agent 认领它，租约里的
   owner 一并改掉；已经有 agent 的桌面不转手，后来者拿 `desktop_not_owner`。

8. **helper 单实例。**
   一次登录里 Run 项与 ONLOGON 登录任务可能各拉起一个 helper。`pcwork-helper.exe` 用
   `Local\pcwork-helper-<登记文件路径哈希>` 命名互斥占位，第二个实例写 `DUP-EXIT` 后以 5 退出，
   避免再挂一块收不到宿主推送、永远停在「正在连接宿主…」的状态牌。

   helper 只绑 `127.0.0.1` 的临时端口，每次启动重生成令牌并写进登记文件；宿主读那份文件连，
   请求带 `Authorization: Bearer`。管道名由宿主选定，等于把端点暴露成全局可猜的名字，
   而管道 ACL 只按登录会话切分，同用户的其它进程照样能连。

9. **后台命令的生命周期绑在桌面上。**
   `exec` 在 helper 的工作线程里跑，不占连接：一条连接被占住时，同一连接上的 `hud`
   与截取画面会一起排队，牌面就会误报「已断开」。延迟命令计数（`_deferred`）期间空闲检查
   也不得注销桌面，否则连接先断、子进程跟着被杀。
   `exec-detach` 只负责在子会话里起进程并立即回 `pid`，输出由 helper 写到
   `stateDir/exec/<id>/{out.log,err.log,status.json}`；进程结束由 waiter 线程写 `status.json`。
   活跃命令期间空闲检查不得自动注销桌面；`closeSession` 必须先 `exec-kill` 收尾再断开 helper，
   否则进程会留在已经注销的会话里。宿主没有 `jobs` 服务时 `run_in_background` 退回前台执行，
   不能假装任务已经在后台。

10. **投递目标必须是子会话，不许落在宿主会话。**
   宿主会话由启动器按管道对端 pid 反查（`ping` 回 `clientSession`），不是插件自己算的，RDP 接入时也对得上。
   `lib/desktop-guard.js` 在投递前比对：目标等于宿主会话回 `session_is_host_desktop`，宿主会话未知回
   `host_session_unknown`（老启动器没有这个字段，拒绝而不放行）。启动器回报的 `session` 是 `ProcessIdToSessionId`
   核对过的真实会话，`SetSession` 失败或核对不一致时启动器杀掉进程并回 `session_mismatch`，插件侧再核对一次。
   宁可这次投递失败，也不能让进程、窗口、键鼠落到用户正在用的桌面上。闸门的拒绝码不允许降级成别的投递方式
   （`SESSION_GUARD_CODES`）：`pcwork_input launch` 退回 helper 的那条路会绕开闸门，因为 helper 就在那个会话里。

11. **helper 的一次性通道自己挡 console 会话。**
   `--exec-once` 与 `--input-relay` 在 `Main` 的 console 会话守卫之前就 return，不经过启动器，没有第二道校验。
   两条入口在 `InConsoleSession()` 为真时直接拒绝（`console_session_refused`，退出码 63 / 64）：
   在 console 会话里跑它们，键鼠和进程就在用户自己的桌面上。

12. **子会话必须是完整登录桌面。**
   `userinit` 登录时拉起 explorer 与该账户的整套启动项，这是子会话能接管窗口、
   弹文件对话框、用 shell 能力的前提；不为了减少依赖或内存去屏蔽 Run、Startup 文件夹
   或 StartupApproved。要缩小启动项面，只走独立用户配置这条路径，不改登录本身。

13. **显式续期只推迟自动注销。**
   `pcwork_session renew` 把自动注销的截止时间往后推，单次上限 `idleRenewMaxSeconds`，
   缺省等于 `idleCloseSeconds`。截止时间存绝对时刻、只往后推：普通活动不会把续期缩短，
   续期也不会被普通活动抹掉。续期不改变让位规则（`slotYieldIdleSeconds`）与 `close` 语义，
   agent 用完仍然立刻 `close`。续期只对已打开的桌面有效，别的对话的桌面不能续。
   `idleCloseSeconds` 与 `idleRenewMaxSeconds` 可在设置页改，改动对当前会话立即重排倒计时。
   `browserPath`、`browserDriver`、`passwordMode`、`passwordEnvVar` 影响下一次打开浏览器或桌面；`keepSessionWhenClosed` 与 `takeOverForeignChildSession` 影响下一次 open / close。

14. **提权窗口挡住 Medium 注入时走 High 中继。**
    低于 High 的进程往 High 窗口注入会被 UIPI 静默丢弃：`SendInput` 回成功，光标不动、按键无效。
    判据是前台窗口，以及点击/滚轮落点下的窗口；纯移动光标只看前台。
    helper 在注入前发现这一点就回 `needs_high`，插件换 `--input-relay` 重投，回包 `channel` 是 `high`。
    `HelperClient` 会把 `ok:false` 的应答转成异常，`needs_high` 必须带在 `error.code` 上再由 `input()` 捕获；
    只看正常回包会漏掉提权窗口，输入仍然静默失效。
    中继目录按会话分（`<stateDir>/input-relay/<会话号>`），请求文件先写 `.tmp` 再改名；
    上一个进程留下的中继还活着就接过来，不能再起一个，否则两个中继抢同一批请求文件、抢输的回 `bad_token`。
    关会话时先写 `stop` 再杀进程。

15. **宿主按连续失败判 helper 没了。**
    单次 `ECONNRESET` / `EPIPE` 只说明那条 keep-alive 连接被对端关掉，`HelperClient` 换一条 socket
    就能继续用。一旦置 `#dead`，`connected` 变 false，状态牌的推送、空闲计时与排队数全部停更，
    要等下一次工具调用或 `status()` 触发重连才恢复。所以连续两次传输失败才判死，任何一次完整应答都清零。
    helper 侧同理：空闲 30 秒被 `ReceiveTimeout` 断开是正常收尾，不写进日志的错误行。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| 会话服务日志 `il=Low(0x1000)` 或 `il=High(0x3000)` | 级别不对，先查投递路径与目录标签，不要怀疑配置 |
| `session_is_host_desktop` / `host_session_unknown` | 投递目标是用户桌面会话，或启动器太旧报不出宿主会话；换新启动器后重试，不要绕过闸门 |
| `session_mismatch: pid=… real=… want=…` | 启动器把进程建到了别的会话，进程已被杀；查同一条日志里的 `set_session` 失败原因 |
| `console_session_refused` | `--exec-once` / `--input-relay` 被起在了 console 会话；这两条通道只用于子会话 |
| 输入回 `ok` 但桌面没反应，前台是提权窗口 | Medium 的注入被 UIPI 丢弃；helper 回 `needs_high`，插件改走 High 中继 |
| `OnConnecting` 后约 16 秒 `OnDisconnected reason=516` | 传输阶段失败，同上 |
| `Connect hr=0` 之后 60 秒连 `OnConnecting` 都没有 | 机器 churn，换一次干净启动再判 |
| `spawn_failed: 267` | 服务按会话号挑到的令牌不可用；改传 pid |
| `child_session_occupied` | 名额被别的程序占着（远程控制软件、另一台机器的 agent） |
| `child_session_ghost` | 会话号还在、会话表里查不到，注销返回 `win32Error:2`，只有重启机器能恢复；现场追加进 `<stateDir>/logs/ghost-sessions.jsonl` |
| `desktop_busy` | 另一个 owner 握着租约；按 `retryAfterMs` 重试，或改用 `desktop:"main"` |
| `desktop_busy` + `closing` 或 `status.closing:true` | 持有者正在关停（十几到二十秒），不是崩溃残留，等它收完 |
| `desktop_not_owner` | 会话是同一个宿主里另一个 agent 开的；`act`/`exec`/`close` 都会被挡，只有开它的那个 agent 能动。持有者是 `host`（面板点开的桌面）时不算越界：第一个动手的 agent 认领它，认领后归它 |
| `desktop_queue_full` | 排队数量超过 `slotQueueMax`，继续等也不会有位置 |
| `desktop_lost` / `desktop_reopened` | 租约已被别的 agent 接手或释放，手上的 token 失效，重新 `open` |

## 已被证伪的假设（不要再走）

- 「Medium 下静默忽略 `ConnectToChildSession`，退化连 `127.0.0.1:3389`」：ETW 与 netstat 都不支持。
- 「建会话前要由提权进程先 `WTSEnableChildSessions(true)` arm 一次」：会话服务自己传
  `--enable-child-sessions false` 也照样建成。这条只在子会话已启用的机器上成立；
  首次启用（`fEnableChildSessions=0`）由安装步骤在提权下写注册表并调用，运行期只读校验，
  见 [first-run.md](./first-run.md)。
- 「High 令牌更保险」：High 反而拿不到传输。
- 「先造一个残留子会话就能连上」：`preexisting=16/17` 时照样 516。
- 「`WinStationCreateChildSessionTransport` 可以直接调」：`winsta.dll` 导出返回 HRESULT，
  不是「BOOL + 出参句柄」，此前探针的签名是错的；走 `IMsRdpExtendedSettings`
  的 `ConnectToChildSession` 属性即可，不需要自己建传输。

## 已闭合

- `%LOCALAPPDATA%\dsh-pcwork\bin-*` 按 exe 指纹分目录，`native/out` 更新后旧目录留一天再清理，别的会话可能还在用自己的副本；暂存目录被清掉时，`ensureStaged` 在 `setup` 与 `openSession` 里补搬一次。

## 未闭合

- 本地直起（不投递）在同一台机器上即使拿到 Medium 也失败（`step 9`，0.1 秒断开）。
  推断是 DSH 沙箱作业对象限制了 winsta/桌面访问，没有直接取证。

## 证据与相关文件

- 代码：`lib/native-stage.js`、`lib/session.js`（plan / `#serviceRoutes` / `#spawnHelperInSession` / `#assertChildSession`）、
  `lib/desktop-guard.js`（会话闸门）、`lib/sidecar.js`（delivery / `identity` 事件）、`native/launch/Launch.cs`
  （`SpawnInSession`、`TokenFromSession`、`SetSession`、`NoteClient`）。
- 复跑：`pcwork-session-ctl.exe status|token`、`pcwork-launch.exe --status`；`npm test`（工具契约与边界）、
  `npm run test:live`（真机会话；需要空白子会话名额和可用的 `pcwork-launch`）。