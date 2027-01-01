# 本地开发

代码结构、测试、建会话日志与租约规则。构建命令见 README 的[构建](../README.md#构建)。

## 目录

- [代码结构](#代码结构)
- [客户端 chunk 缓存](#客户端-chunk-缓存)
- [测试](#测试)
- [持续集成](#持续集成)
- [构建原生程序](#构建原生程序)
- [Agent 指针覆盖层](#agent-指针覆盖层)
- [UIA 观测与动作](#uia-观测与动作)
- [安全桌面与 UAC 验证](#安全桌面与-uac-验证)
- [子会话建立失败](#子会话建立失败)
- [桌面归属与租约](#桌面归属与租约)
- [画面不可见](#画面不可见)
- [空闲回收](#空闲回收)

## 代码结构

```text
PCWork/
├─ lib/ 插件主体，按职责分十组；browser-ext/ 放浏览器扩展适配器与 native messaging host
├─ native/ 原生程序源码，构建产物写 native/out
│  ├─ sidecar/ session/ helper/ launch/ desktop/ encode/ viewer/ 七个 exe 的源码
│  ├─ common/ 各 exe 共用的 JSON、令牌与覆盖窗口源码，跟随各 exe 一起编译
│  ├─ tools/spawn/ 独立启动器，未进当前构建
│  ├─ tools/probes/ 未进当前构建的抓帧与指针注入探针
│  ├─ capture/ 只构建 wgc_probe
│  ├─ credential/ DPAPI 凭据写入脚本
│  └─ third_party/ AMF 与 VPL 头文件
├─ test/ e2e/ test-support/ 单元测试、真机端到端测试与测试夹具
├─ docs/ 用户文档、开发文档与设计计划
├─ scripts/ 原生构建与产物检查
├─ .trellis/ 长期约定、调研记录与工作日志
├─ assets/ 架构图与界面示意
└─ locale/ 中英文文案
```

根目录的 `package.json` 声明插件入口与脚本，`cordis.patch.yml` 决定装好后自动插入的插件条目。

`lib/` 是平铺的，下面按职责分组，不是真实子目录。

```text
lib/
├─ 入口与面板：index.js api.js client.js client.shared.js client.stream.js client.pip.js client.panel.js client.assist.js client.onboarding.js client.settings.js
├─ 工具与路由：config.js tool-schemas.js tool-runtime.js tools-session.js tools-exec.js tools-ui.js tools-grant.js routes.js system-prompt.js skill.js ui-tree.js ui-actions.js cua.js tool-visibility.js
├─ 会话与动作：session.js action-bus.js steps.js task.js exec-job.js route.js risk.js hud.js uicache.js apps.js coordinates.js escalation.js exec-guard.js held-inputs.js snapshot.js
├─ 独立桌面：sidecar.js child-session.js helper.js launcher.js launcher-uninstall.js native-stage.js integrity.js lease.js
├─ 预览流：preview-page.js stream.js stream-probe.js webrtc.js ws.js decode-backpressure.js mirror.js
├─ 请求协助：assist.js remote.js remote-cdp.js remote-viewer.js handoff.js desktop-handoff.js browser-watch.js viewer-bridge.js
├─ 浏览器：browser.js browser-session.js browser-mode.js cdp.js
├─ 主桌面：desktop.js desktop-guard.js grants.js secure-desktop.js main-activity.js
├─ 安装与就绪：readiness.js setup.js setup-install.js onboarding.js
└─ 共用：options.js platform.js metrics.js external-open.js log-retention.js line-reader.js host-entry.js image-ops.js
```

## 客户端 chunk 缓存

DSH 用 `lib/client.js` 的 mtime、ctime 与大小算客户端 bundle 的 rev，chunk 响应按这个 rev 做一年期不可变缓存。只改 `client.*.js` 而入口没动时 rev 不变，浏览器会继续用旧 chunk，设置页或面板的新代码不会出现。改完 chunk 后更新入口的 mtime，再刷新页面：

```powershell
(Get-Item lib/client.js).LastWriteTime = Get-Date
```

发布包解压时所有文件一起写入，不需要这一步。

## 测试

| 命令 | 覆盖范围 | 前置条件 |
| --- | --- | --- |
| `npm test` | 单元与契约测试：配置校验、15 个工具的 `output.schema`、WebSocket 握手与帧编解码、Annex-B 切分与 codec 字符串，以及流分片、消息缓冲、租约并发、帧源关闭与客户端恢复等边界 | 无 |
| `npm run test:live` | 真实 `open → 工具链路 → close`，验证 Medium、名额回 0、无残留 | 真机桌面与唯一子会话名额；两次运行间隔 60 秒以上 |
| `npm run test:remote` | 无头 Chrome 的接管链路：CDP 帧、点击、文本输入与完成后的页面探测 | Chrome 或 Edge |
| `npm run test:desktop` | 整块桌面的请求协助链路：真实子会话、预览流、模拟用户操作完成换新观测；再起一次真的观看端窗口，确认出帧后进程还在 | `PCWORK_E2E_DESKTOP=1`，`native/out` 有会话服务与桌面服务，机器登过桌面 |
| `npm run test:app` | 桌面端集成：把仓库 link 进独立 desktop profile，启动安装好的 DeepSeek Harness，打开 PCWork 面板与独立桌面 | `PCWORK_APP_E2E=1`，桌面端未运行，`native/out` 有 sidecar；用 `PCWORK_APP_EXE` 指定安装路径 |

单元测试临时目录统一用 `test-support/temp-dir.js` 的 `makeTempDir(t, prefix, { beforeCleanup })` 或 `makeTempDirSync`：它们注册 `t.after` 自动删除目录，`style-gate` 会拒绝测试文件里裸调 `mkdtemp`。需要先关会话或子进程才能删目录时，把关闭逻辑放进 `beforeCleanup`，不要依赖多个 `t.after` 的执行顺序。

`test/session-keep-session.test.js` 用假会话服务与预置租约覆盖 `keepSessionWhenClosed` 的 `close` 收尾和新实例的 `child_session_occupied`，不启动真实会话控制工具与会话服务。真实断开子会话的状态，以及 `resetSession:false` 与 `_preexistingSessionId` 的重连路径，不在单元测试覆盖范围内，也没有 `test:live` 用例。

`test/browser-ext-*.test.js` 与 `test/browser-mode.test.js` 覆盖浏览器扩展的 native messaging 帧、回环桥、host 安装账本、MiniMax / WorkBuddy 协议与会话隔离；`test/onboarding.test.js` 覆盖首次引导状态机。这些测试不启动真实浏览器、不写注册表；真实 Chrome/Edge 扩展的验收仍需人工完成。

发版前跑 `npm run release:check`；带 `--release`、`--tagged` 或 `--e2e=...` 参数时直接运行 `node scripts/release-check.mjs ...`，避免不同 npm 版本对 `--` 分隔符的处理差异：

- 裸跑：静态闸门、单元测试、打包清单、包元数据与 README 工具表逐项检查，失败时指出改哪里。
- 加 `--release`：再查工作树是否干净、版本是否已发布、`docs/release-notes/v<version>.md` 是否齐全、版本 tag 是否被占用、公开仓库的 `main` 已跟上当前提交。
- 版本是否已发布这项只在 `--release` 与 `--tagged` 下检查，裸跑 `npm run release:check` 不校验版本号是否已在线上或不高于线上。
- 真机测试默认不跑，需要时用 `--e2e=live,remote,desktop,app` 指定，指定后由 `release:check` 设好对应用例的 opt-in 变量；`live` 与 `desktop` 会占用子会话名额，`app` 需要先退出桌面端。

## 持续集成

- CI：公开仓库跑 `.github/workflows/ci.yml`，分两段：`windows-2022` 上并行跑 `engines.node` 两条支持线的 `npm test`，即 24.22.3 与最新的 26；同一镜像上构建原生程序，再跑 `npm run release:check`。镜像自带 VS 2022、Windows SDK 与 .NET Framework 4.7.2 目标包，构建前只做一次存在性检查。
- Registry：CI 把 registry 换成 npmjs，本机装包仍走华为云。`.npmrc` 打开 `omit-lockfile-registry-resolved`，锁文件不记录 tarball 的 registry 地址，本机与 CI 各自按配置的源解析。
- 真机测试：不进 CI，托管 runner 没有交互桌面，`live`、`desktop` 与 `app` 要在有桌面的机器上用 `--e2e=` 指定。
- 发版：走 `.github/workflows/release.yml`，由 `v*` tag 触发：补目标包、`npm ci`、`npm run build:native`、`npm run release:check -- --tagged`，`npm pack` 后用同一个 tgz 发布到 npm，再建 GitHub Release。`--tagged` 跑 `--release` 的公共检查，把 tag 检查换成 tag 与 `package.json` 版本一致。流程、两份文本的规则与失败处理见 [release.md](../.trellis/spec/release.md)。

## 构建原生程序

- 命令：原生程序用 `npm run build:native` 构建，命令与前置条件见 README 的[构建](../README.md#构建)。脚本是 `scripts/build-native.ps1`，默认输出到 `native/out`，产物不进 git。
- 工具链：投影缺失时，脚本按当前安装的 Windows SDK 生成 C++/WinRT 投影，再调用 `csc.exe` 与 `cl.exe`。需要先装 Visual Studio 的 C++ 桌面工作负载、Windows SDK 与 .NET Framework 4.7.2 目标包。
- 参数：`-OutDir <目录>` 改输出位置，`-ForceProjection` 强制重新生成投影。
- 重启：重建原生程序后要重启 DSH。已经在跑的进程用着 `%LOCALAPPDATA%\dsh-pcwork\bin-<指纹>` 里的旧二进制，目录名认的是搬家时的文件大小与 mtime，重启才会换到新目录。暂存目录被别的会话清掉时插件会自己补搬，但正在跑的那个 exe 不会换。
- DPI：会话服务在进程入口声明 `PerMonitorV2` DPI 感知；`pcwork-stream.exe` 同样声明。没有这步时，150% 缩放下 `PrintWindow` 只把画面画进位图的左上角，其余留白。

<details>
<summary>流探测与编码</summary>

`lib/session.js` 的 `#openStream` 会在启动流之前跑一次 `pcwork-stream --probe`，按适配器和 codec 去掉 NVENC 不支持的候选、没有对应厂商适配器的 QSV/AMF 候选，以及 oneVPL/AMF 探测不到的档位；探测失败时退回原来的逐个尝试顺序。

单独排查仍可直接跑 `native/out/pcwork-stream.exe --probe`：

- 输出 DXGI 适配器、每个适配器的 `outputs`、主显示器对应的 `primaryAdapter`、NVENC 支持的 codec 与上限，以及 Intel 适配器上的 oneVPL、AMD 适配器上的 AMF 逐档建会话与 Init 结果（`backends[].codecs`）。
- 不需要 `--ffmpeg`，也不进入抓帧。

运行期先在驱动主显示器的适配器上建 D3D11 device，编码器厂商不一致时再退到对应厂商的适配器，启动日志会打印 `adapter monitor=… encode=…`。

</details>

<details>
<summary>请求协助画面 WebRTC</summary>

- 信令与打包：请求协助画面的 WebRTC 主路径走 `/pcwork/preview/webrtc.ws` 信令，访问单元由 `node-datachannel` 打包成 RTP（H.264/HEVC 用长度前缀，AV1 用 `TemporalUnit`，载荷类型 96/97/98），浏览器 `<video>` 解码后再画到画布。
- 连接建立：远端候选可能早于 SDP 到达，请求协助画面与侧栏预览会先排队，等 `setRemoteDescription()` 完成后再调用 `addIceCandidate()`。
- 关键帧：轨道打开后，`previewStream.requestKeyframe()` 向流进程发一字节命令，NVENC 与 oneVPL 在下一帧强制 IDR；轨道打开前的请求会因还没有 `#open` 而丢掉。其它编码器仍靠 2 秒 GOP。
- 回退：node-datachannel 加载失败、ICE 不通或浏览器解不了当前编码器时回 WebCodecs。同一张接管票只保留最新控制连接，旧连接以 4001 关闭；控制 WS 与 WebRTC 信令都有心跳，30 秒收不到入站帧就断开。
- 解码恢复：WebCodecs 解码器报错或配置失败时会清理背压和待处理关键帧，重新向服务端请求配置；重建前旧解码器的迟到输出会被丢弃。
- 面板与画中画：面板主画布与画中画优先 WebRTC，失败时回 WebCodecs；面板在播同一块桌面时画中画镜像面板画布，不再单开一条观看端。
- 桌面端镜像：桌面端的预览页与请求协助画面由 `lib/mirror.js` 起的回环镜像端口承载：镜像只转发 `<previewRoute>/` 前缀，`enter` 用 launch token 换宿主 cookie，WS 升级原样转给宿主端口。

</details>

<details>
<summary>原生观看端</summary>

- 端口与帧格式：原生观看端读的是 `pcwork-stream` 的另一个端口，同样是 `[1B flags][4B BE len][8B BE 采集毫秒][访问单元]`，但只发访问单元、不经过宿主转发。
- 关键帧补发：流进程为每个新连接补发最近一个关键帧组，日志里的 `raw client connected, total=… replay=…` 是对应线索；`replay=0` 说明当时缓存里没有完整关键帧组，画面要等下一个关键帧。
- 交换链：观看端按解码尺寸建交换链、只显示桌面可见的部分，编码对齐多出的行列不参与显示。
- 解码路径：解码先枚举 H.264 硬件解码 MFT，没有可用的硬件 MFT 时再用 D3D11 感知的 MFT；NV12 解码纹理经 `ID3D11VideoProcessor` 转 BGRA 后直接上交换链，不回读 CPU。
- 回退与记录：硬件初始化、输出类型协商、解码或呈现任一步失败都会自动回退同步软解，`viewer.log` 的 `decode path=hardware|software` 行记录实际路径与 `reason=`，窗口标题同步显示「硬件解码」或「软件解码」；`--decode auto|hardware|software` 只用于 A/B 与回退验证，插件正常启动不传这个参数。
- 状态：`viewerStatus` 通过输入桥的 `s path=…` 行报 `transport=raw`、`decode=hardware|software`、`backend` 与 `fallbackReason`；网页端的对应字段见 [streaming.md](../.trellis/spec/streaming.md) 第 17 条。
- 输入法：观看端保留本机输入法组合。窗口每 200ms 向输入桥发 `y`，helper 的 `caret` 先读焦点线程的 Win32 光标，读不到再用 UIA 焦点元素的文本选区或元素矩形，回桌面屏幕像素；观看端按桌面到客户区的比例换算后，用 `ImmSetCompositionWindow` 与 `ImmSetCandidateWindow` 把组合窗与候选窗摆到画面里的输入点旁。helper 的 `type` 在焦点窗口的输入法带 `IME_PROP_ACCEPT_WIDE_VKEY` 时，向焦点窗口投 `WM_INPUTLANGCHANGEREQUEST`，临时切到不会处理注入 Unicode 的布局，输入完切回并卸载临时加载的美式键盘；回包的 `ime` 字段记录 `switched` 或 `unmanaged`。
- 流重启：流重启会重新分配原帧端口，`lib/viewer-bridge.js` 用 `p <port>` 与 `g <width> <height>` 把新端口和桌面尺寸发回观看端，观看端清掉没收完的半帧字节后重连。
- 安全桌面：窗口模式下面板与画中画不连流，桥用 `S <active> <w> <h>` 推状态、按 seq 用 `F <base64 JPEG>` 推帧；观看端用 WIC 解成 BGRA 覆盖显示，`viewer.log` 记 `secure desktop active`、`secure frame` 与 `secure desktop closed`。消失后断开并重连原帧通道，让流进程补发最近的关键帧组。
- 空闲回收：要同时数面板 WS、WebRTC 与原生观看端进程，漏掉后者会在 30 秒后停流，画面停在最后一帧。

</details>

<details>
<summary>WGC 完整性</summary>

WGC 需要 Medium 及以上完整性。用工作区路径直接运行 `pcwork-stream.exe` 或 `wgc_probe.exe` 时，命令沙箱会把进程降到 Low，`CreateForMonitor` 返回 `0x80070005`；把 exe 复制到 `%TEMP%` 再跑可以排除这个变量。

降级跟着可执行文件的路径走，不跟 shell 的令牌：

- 2026-11-30 实测同一条 shell 里 `whoami /groups` 报 `S-1-16-8192`（Medium），从工作区启动的流进程仍是 `integrity=low`，把同一份 exe 复制到 `%TEMP%` 启动就变成 `integrity=medium`、`capture wgc 2560x1440`。
- 判断 WGC 是否可用只看流进程自己启动日志里的 `integrity=`，不要看 shell 的完整性级别。
- 2026-11-29 实测同一份 `pcwork-stream.exe`：工作区里 `integrity=low`、`capture wgc failed hr=0x80070005`、退回 `capture gdi 2560x1440`；`%TEMP%` 下 `integrity=medium`、`capture wgc 2560x1440`、`encode path=gpu-nvenc`，2 秒出 48 帧。

</details>

## Agent 指针覆盖层

`native/common/PointerOverlay.cs` 是 helper 与主桌面 broker 共用的置顶窗口，`native/common/PointerTheme.cs` 负责主题资源与占位图。helper 用 `PointerVariant.Agent` 在子会话里画完整指针，broker 用 `PointerVariant.Marker` 在主桌面画环绕真实光标的标记；两边都只做展示。

- 窗口样式：覆盖层只注册一个窗口类 `PcworkPointerOverlay`，样式是 `WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，命中测试返回 `HTTRANSPARENT`，不抢焦点也不吃点击。`UpdateLayeredWindow` 每帧换位置和整体透明度，画面先画到 32 位 ARGB 位图，再预乘 alpha 拷进 DIB，避免半透明边缘发黑。
- 主题资源：按固定文件名从程序集资源读取：`pcwork.pointer.agent-idle.png`、`agent-drag.png`、`agent-busy.png`、`marker-idle.png`、`marker-drag.png`、`marker-busy.png`，以及两张柔光层 `agent-idle-glow.png`、`marker-idle-glow.png`。覆盖层窗口比本体每边多 40 逻辑像素，柔光层的画布就是这个窗口，光心对准热点，边界处 alpha 为 0；覆盖层先画柔光再画本体，呼吸只缩放柔光层，运行时把柔光整体压到 50% 透明。
- 资源嵌入：`scripts/build-native.ps1` 会把 `assets/agent-pointer/` 下存在的同名 PNG 以 `/resource:` 嵌进 helper 与 desktop；目录为空时 `PointerTheme` 画占位图。`assets/agent-pointer/` 的 PNG 更新后 `scripts/check-native.mjs` 会要求重新编译。
- 忙状态动效：`render.mjs` 还会生成 `agent-busy.apng` 与 `marker-busy.apng`。helper 的 Agent 忙状态保持静态；`scripts/pointer-frames.mjs` 从 `marker-busy.apng` 抽出 18 帧，构建时只嵌进 desktop，`PointerOverlay` 按 60ms 在主桌面标记上循环。预览流不播放忙状态动效，避免忙时持续出帧。
- 状态与命令：状态只有 `idle`、`drag`、`busy`，优先级 `drag > busy > idle`。helper 的 `pointer` 命令接收 `control`，`hud` 命令接收 `control` 与 `busy`；宿主在控制权切换时立即发 `pointer`，并每 3 秒用 `hud` 兜底。`control=user` 时覆盖层冻结在 Agent 最后的位置，按 1.2 秒整体淡出，不跟随用户光标；`control=agent` 时回到当前光标。主桌面 broker 在 `act` 带坐标时调用 `BeginAction`，前台档再用 `FollowCursor(true)`；真实键鼠钩子调用 `Release` 让标记就地淡出，租约与 `preempted` 判定不变。
- 动效：由覆盖层自己的定时器按经过时间算，不依赖动画帧资源：按下 75ms 收到 `0.84` 倍、松开 170ms 回弹并带一点过冲；点击涟漪 680ms 从热点扩散到 21 个逻辑像素（marker 画布更大，按 64 的比例放大）；Agent 空闲时柔光层按 `±3.5%`、2.73 秒周期呼吸，20fps 刷新。动效只改绘制，不改位置和输入投递时机。
- 抓帧：helper 的 `Shot` 在 BitBlt 前后调用 `PointerOverlay.SuspendForShot` / `SessionBadge.SuspendForShot` 与对应的恢复方法，避免抓屏把 Agent 指针与状态牌带进 `pcwork_snapshot`；传入 `hwnd` 时按 `GetWindowRect` 裁剪并把裁剪后的左上角作为 `origin` 回传。`sidecar` 的 `PrintWindow` 兜底路径不收起覆盖层、也不按 `hwnd` 裁剪，回包带 `cropSkipped: "hwnd"`，属于已知缺口。覆盖层是子会话里的普通窗口，WGC 显示器采集会把它带进预览流，不打开 `IsCursorCaptureEnabled`；因此不需要改 `stream.ws`、WebRTC、WebCodecs 或任何观看端。

<details>
<summary>验证记录</summary>

- WGC：把 `wgc_probe.exe` 与临时 `PointerVariant.Marker` 探针复制到 `%TEMP%` 后抓到 2560×1440 的显示器；标记圆环穿过画面中心时 `center_bgra` 从 `FFFFFFFF` 变成 `FFFAFBFC`。同一探针下 `CopyFromScreen` 看不到 layered 窗口，说明 BitBlt 路径不可靠，WGC 路径可用。
- 资源：六张 PNG 的 3×2 拼版能加载全部 idle/drag/busy 图块，没有回落到占位图；带 18 帧 marker busy 资源的探针执行 `BeginAction` 后，`info.pointer.frame` 依次为 8、10、13，helper 的 Agent busy 仍为静态。
- 主桌面标记：broker 用临时管道发 `lease`、带坐标的 `act`、`release` 后，`info.pointer` 依次报 `visible=true`、`ghost=true`、`visible=false`，`dpi=144`；`act` 走 `lane=pen` 且动作是 `type` 时回 `blocked`，没有真的点击。
- 未复测：子会话里的 helper 版本还需要在真实独立桌面确认一次。

</details>

## UIA 观测与动作

`native/helper/Helper.Ui.cs` 的 `Collect` 一次遍历同时产出节点、`cut`/`cc`、匹配数与耗时。

验证顺序：

1. `npm run build:native` 后重启 DSH，确认暂存目录里的 `pcwork-helper.exe` 与 `native/out` 同大小；运行中的进程不会自动换二进制。
2. 开独立桌面，`pcwork_ui tree` 读记事本，`complete=true`、`cut=0`、行首有 `*` 与缩进；再对资源管理器这类深树读一次，应出现 `cut` 与 `complete=false`。
3. `pcwork_ui tree { root: "<cut 节点 token>" }` 只回该子树；传已失效 token 应回整窗并带 `degraded=true`。
4. 同一参数连续读两次，第二次带 `since: "latest"`，回 `delta` 与 `sinceStatus: "delta"`；改 `query` 后应回 `full:query`。
5. `pcwork_ui click` 后看 `effect` 与 `surfaces`；点开菜单应出现新顶层窗口，`delivery=delivered_unverified`、`retry=unsafe`。
6. `pcwork_ui get` 与 `wait` 用 `ui_steps` 的 `expect` 验证输入框，比整树轮询少读一整个窗口。

`test/ui-render.test.js` 锁渲染投影，`test/action-bus.test.js` 锁 `delivery`/`retry`，`test/metrics.test.js` 锁 tree 埋点字段。真机验证走 `npm run test:live`，两次运行间隔不少于 60 秒。

## 安全桌面与 UAC 验证

- 信任路径：启动器安装时会把 `pcwork-helper.exe` 复制到 `C:\ProgramData\PCWork\bin`。安全桌面的 helper 由 SYSTEM 在 `winsta0\Winlogon` 启动，只从这个受信任路径取，不能执行用户目录里的副本。面板安装会把两件一起复制到临时目录再提权，安装器只从自己旁边找 helper。
- 输入端点：安全桌面页的点击和键盘走 `POST <apiRoute>/secure/input`。预览路由只接 GET/HEAD，把输入挂在预览路由下会被宿主回 405；改输入端点时要同时改 `securePage` 里的 `apiRoute`。
- 验证步骤：打开独立桌面，在子会话里执行 `Start-Process notepad -Verb RunAs`。预览页与原生观看端窗口都应显示安全桌面；点「是」或「否」后，`consent.exe` 退出，helper 停止，覆盖层自动收起。
- 已验证范围：2026-11-29 已用 session 26 实测通过，2026-12-06 用 session 24 复测了抓帧、鼠标点击「是」和 Alt+Y；面板和画中画所在的 `dsh-app://app` 跨 origin 路径还需要在真实 DSH 面板再验证一次。

安全桌面实现的约束：

- 安全桌面上 `SendInput` 需要先 `OpenInputDesktop` 再 `SetThreadDesktop`，否则按键和点击会被静默丢弃。`OpenDesktop("winsta0\\Winlogon")` 这种写法取不到桌面，桌面名在 `Winlogon` 窗口站里就叫 `Winlogon`。UAC 可能在 helper 启动后才切到 `Winlogon`，helper 每轮重新读当前输入桌面名，变化时重新绑定；`stage/open/openError/bound/bindError/name/switched` 写进 `secure-desktop/s<会话>/attach.json`，安全桌面上没有控制台，这是唯一的取证入口。
- 启动器按「装载它的实例」记安全桌面会话：每个插件实例带自己的 token 与目录，arm 只清理本实例上一轮报过的会话，stop 只停本实例的 helper；否则一个实例 arm 会把别的实例正在用的 helper 当成过期会话杀掉，多个 DSH 会话同时开着时 UAC 覆盖层会来回消失。
- 单元测试不碰本机启动器：`npm test` 用 `--import ./test-support/isolate-launcher.js` 把 `PCWORK_LAUNCHER_PIPE` 指到按进程命名的假服务，装载、停用和安全桌面查询由它应答，拉起进程一律回 `launcher_absent`。因此跑测试不会收掉正在进行的 UAC helper；`test:live`、`test:desktop` 这类 e2e 脚本不加这个预加载。
- 安全桌面消失后 helper 抓帧失败会留下 `failed: true` 的旧状态文件，`state()` 对它不做新鲜度判定，覆盖层会一直挂着。改状态判定时保留这条例外，否则抓帧卡住时覆盖层会闪。

## 子会话建立失败

子会话建立是黑盒：`Connect()` 返回 0 只代表请求被控件接受，真正的失败发生在 RDP 层。按顺序看：

1. `<stateDir>/logs/sidecar.log` 的等待行，每 8 秒一条：`waiting <已等毫秒> connected=<0|-1> status='<控件状态文本>' extReason=<枚举> desc='<微软给的说明>' wts={<会话号:站名/用户/状态>, …}`。`wts` 里能看到全部会话，包括 `Shadow` 影子会话。
2. `诊断:` 结论。`控件从未进入已连接状态` 是传输层没通；`控件进入过已连接状态但会话没有落地` 是协商或登录阶段被拒，往凭据、CredSSP、名额被占几个方向查。
3. 会话服务启动第一行打印 `il=`，只有 `Medium(0x2000)` 有资格建会话。`Low(0x1000)` / `High(0x3000)` 会在传输阶段失败，不要再去查 TCP。
4. 日志保留：`helper-*.log` 保留 7 天且最多 100 个，`sidecar.log` 超过 4 MiB 滚成 `sidecar.log.1`，`stream.log` 每次编码进程启动都会重写。

完整的机制、已证伪的假设与判读表在 `.trellis/spec/child-session.md`。

## 桌面归属与租约

- 多个 Agent 或多个宿主共用一个桌面时靠租约排队。同一个宿主里的多个 Agent 共用一份 `SessionManager`，动作总线上还有归属检查：桌面归开它的那个 Agent，别的 Agent 做 `act` / `exec` / `close` 会拿到 `desktop_not_owner`。侧栏面板点开的桌面没有 Agent 身份，第一个动手的 Agent 直接认领它。
- 心跳过期不等于可以夺：名额指向租约里的会话号、且持有者进程确实不在了，才当僵尸收回。进程在不在看持有者留在租约里的探活管道，pid 会被别的进程复用，只看 pid 会把死进程判成活的，名额再也回收不了。
- 租约同时记下是哪个对话开的（`hostSessionId`，面板会顺带写 `hostSessionTitle`），`pcwork_session status` 的 `slot` 在任何进程里都读得出占用方。面板据 `slot.mine` 与 `slot.hostSessionId` 区分「自己的」「同宿主别的对话」「别的宿主」，后两种显示为占用并禁用操作；`POST /close` 带上 `?session=`，与持有对话不同则回 409 `desktop_busy`。`slot.mine` 表示本进程持有桌面，`slot.ownedByMe` 按当前调用方 Agent 与归属校验同一口径判断是否持有或可认领桌面。
- `WTSGetChildSessionId` 指向的会话不一定属于我们。名额被远程控制软件之类占用时，`open` 直接报 `child_session_occupied`；`child_session_ghost` 是会话表里查不到但名额仍未释放，只有重启机器能清。`takeOverForeignChildSession=true` 时才强制注销占用名额的 Windows 会话。
- 启动项在子会话里是否执行取决于系统状态，不能当契约。注入桌面服务因此走两条通道：Run 项与 `ONLOGON` 登录任务。

## 画面不可见

- 会话服务跑在控制台会话，`PrintWindow` 抓的是控制台合成结果。控制台锁屏后合成停止，画面冻结或直接抓不到；子会话也随之停止渲染，helper 的 BitBlt 报错。两条通道都要等画面恢复。
- 会话服务按窗口最小化、窗口不可见、输入桌面不是 `Default` 判断，命中就回 409 `desktop_hidden`，宿主原样交给用户。锁屏后输入桌面要十几秒才切到 `Winlogon`，这段时间抓到的仍是实时画面。
- 客户端断开（`tsdiscon`、远程端主动断开）后子会话还活着，进程和窗口都在，但桌面停止渲染：helper 的 BitBlt 拿不到内容，会话服务的 `PrintWindow` 只会回白帧。会话服务按 RDP 事件 `OnDisconnected` 置位，命中就回 409 `session_disconnected`，不再交白图。
- 不要把窗口移到合成区域外当作「不可见」的实现：离开合成区域后控制台不再绘制，抓到的全是陈旧帧。

## 空闲回收

三处常驻内存按空闲时间自己还回去，都只在没有工作时生效，不改变正在进行的操作。

- 会话服务只在快照时需要抓帧缓冲，1080p 约 28MB、1440p 约 46MB。60 秒没有快照就释放，并压一次 LOH 让页真正退回系统；下一次快照重新分配。开关是 `Sidecar.cs` 的 `CaptureIdleReleaseMs`。
- Medium broker 300 秒没有收到命令就退出，下次动作再拉起。High broker 不设空闲退出，起它要用户点一次 UAC。开关是 `lib/desktop.js` 的 `MEDIUM_IDLE_SECONDS`，传给原生的是 `--idle-timeout`。
- 输入热路径查安全桌面状态最多等 40ms，超时按不在安全桌面放行，查询继续在后台补。状态缓存 1.2 秒，所以空闲后的第一下输入才付这笔钱，等太久会直接表现为点击延迟。开关是 `lib/session.js` 的 `SECURE_INPUT_STATE_WAIT_MS`。

返回 [README](../README.md)。
