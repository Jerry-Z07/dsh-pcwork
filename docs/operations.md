# 运维与限制

打不开独立桌面、名额被占用、启动器服务，以及独立桌面的使用限制。

## 目录

- [打不开独立桌面](#打不开独立桌面)
- [启动器服务](#启动器服务)
- [会话帧率上限](#会话帧率上限)
- [名额被占用](#名额被占用)
- [日志](#日志)
- [使用限制](#使用限制)

## 打不开独立桌面

先看侧栏面板的状态卡，它会写当前缺什么、下一步点哪个按钮。已经装好但打开失败时，按顺序核对以下内容。

### 启动器服务

PCWork 用一个 Windows 后台服务把程序送进独立桌面。服务名 `pcwork-launch`，装在 `%ProgramData%\PCWork\bin`，通过命名管道 `\\.\pipe\pcwork-launch` 接收请求。

设置页的「启动器服务」分组显示服务状态，并提供「安装启动器服务」「卸载启动器服务」按钮。这里的卸载只处理启动器服务、系统挂载与启动器文件，不移除 DSH 插件包；之后想装回来，直接在同一分组点「安装启动器服务」，插件和保存的数据都还在。

面板上的「安装并开启」和「更新启动器」同样负责安装与升级。手工安装与自检可以在 `%ProgramData%\PCWork\bin` 下执行：

```text
pcwork-launch.exe --install
pcwork-launch.exe --repair
pcwork-launch.exe --status
```

- `--status` 会给出下一步：没装过用 `--install`；装了但已停止用 `--repair`；在跑但管道不通，先重试再 `--repair`；能力列表缺 `spawn`，用 `--install` 更新。
- 服务意外退出时，Windows 会按 5 秒、10 秒、30 秒的间隔重启。
- 安装与修复会把崩溃转储登记到 `%ProgramData%\PCWork\dumps`，只有未处理异常才生成转储。
- 卸载时会忽略「关闭时保留子会话」和保留登录项的策略，强制注销本插件的子会话并删除开机启动项；如果独立桌面正被其他对话占用，卸载会拒绝执行并提示先关闭它。
- 卸载默认保留 `stateDir` 里的密码密文、浏览器数据与操作配方，方便重新安装后继续使用；在确认框勾选「同时删除保存的密码和本机数据」才会一并删除这些数据（未知外来文件和自定义 `stateDir` 根目录保留）。
- 子会话开关相关的共享设置（`fEnableChildSessions`、`fDenyTSConnections` 和 `TermService` 启动类型）只在安装器存有首次安装原值备份（`system-settings-backup.json`）、且当前值仍是 PCWork 写入值时按备份还原，不强停 `TermService`；没有原值备份的旧安装保持现状并在结果里注明。
- 之后再用 DSH 插件管理页的卸载按钮移除当前 profile 的插件包与依赖即可。手写进 `cordis.patch.yml` 的配置覆盖和其他 profile 的插件包不由 DSH 卸载按钮清理。

安装与更新的确认框支持按 Escape 关闭，按 Tab 在可操作控件之间循环；关闭后焦点回到原来的「安装并开启」或「更新启动器」按钮。设置页的卸载确认框同样支持 Escape 关闭，取消按钮默认获得焦点，关闭后焦点回到触发按钮。

#### 手工卸载启动器

不要直接在 `%ProgramData%\PCWork\bin` 里运行 `pcwork-launch.exe --uninstall`：正在运行的 exe 会占住目录，导致目录删不掉。用下面的 PowerShell 先复制到临时目录再提权执行：

```powershell
$dir = Join-Path $env:TEMP ("pcwork-uninstall-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $dir | Out-Null
Copy-Item "$env:ProgramData\PCWork\bin\pcwork-launch.exe" (Join-Path $dir "pcwork-launch.exe")
$p = Start-Process (Join-Path $dir "pcwork-launch.exe") -ArgumentList '--uninstall' -Verb RunAs -PassThru -Wait
$p.ExitCode
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
```

退出码 `0` 表示逐项检查全部通过，`1` 表示仍有残留步骤未通过。加 `--result-file <ProgramData 之外的文件路径>` 可以把 JSON 格式的逐项结果写到指定文件（结果文件不要放在 `%ProgramData%\PCWork` 下，它会在卸载时一起被删除）。

### 会话帧率上限

面板的安装与更新会先弹确认框，其中「把远程会话帧率上限提高到 60 fps」默认勾选。

> [!WARNING]
> 此项修改会影响全局 RDP 会话的帧率上限。

- 勾选后安装器在 `HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations` 下写 `DWMFRAMEINTERVAL = 15`（十进制毫秒），远程会话的合成上限从 30 fps 提到 60 fps。
- 注册表里已有这个值时勾选框锁住，安装器也不覆盖；卸载时只删除安装器自己写的那一次。
- 写入后要重启电脑才生效。
手工执行时加 `--frame-rate-boost`：

```text
pcwork-launch.exe --install --frame-rate-boost
```

### 名额被占用

Windows 同时只允许一个子会话。远程控制软件、另一个用户或残留会话占着名额时，打开会失败：

| 原因码 | 含义与处理 |
| --- | --- |
| `child_session_occupied` | 名额正被别的程序或用户占用，也可能是自己在插件页 PCWork 的「设置」里打开「关闭时保留子会话」（`keepSessionWhenClosed`）留下的断开会话。先断开或关闭占用方；自己留下时用 `pcwork-session-ctl.exe logoff --expect <会话号> --wait-ms 15000` 注销。 |
| `child_session_ghost` | 会话表里查不到占用方，但名额还没释放。重启电脑后再试。 |

在插件页 PCWork 的「设置」里打开「强制关闭被占用的会话」（`takeOverForeignChildSession`）后才会注销占用名额的 Windows 会话，默认不开。

「关闭时保留子会话」（`keepSessionWhenClosed`）是排障开关。打开后 `close` 保留的子会话不会在下次 `open` 时被重连或自动注销，会一直占着名额；插件只报 `child_session_occupied`，不会误连或误杀。把选项关掉只避免之后继续保留，当前会话仍需注销或重启电脑。

### 日志

日志在 `<stateDir>/logs`。

- `sidecar.log` 记录子会话建立过程。
- `helper-*.log` 记录独立桌面里的桌面服务。

把日志和面板上的错误码一起提供，便于定位。日志字段与判读见[本地开发](development.md#子会话建立失败)。

## 使用限制

### 应用与桌面

- 打包应用（Win11 计算器、设置、记事本、画图、照片）在独立桌面里由启动器激活，激活后用 `pcwork_ui probe` 判断能否按元素操作。Windows 11 记事本（窗口类 `Notepad`）实测有 61 个节点的完整树；计算器（窗口类 `ApplicationFrameWindow`）在 Medium helper 下实测 95 个节点，都能走 UIA。只有 probe 报 `rich=false` 或节点极少的窗口才按矩形中心点，或先用 `pcwork_exec` 找命令行等价物。原生 Win32、WinForms、WPF、经典 Chromium 窗口不受影响。
- 独立桌面里的普通程序权限较低，写不进普通目录；启动器投递的会话服务与桌面服务是 Medium。插件会给 `logDir`、`browserProfileDir` 打低完整性标签，其他目录不保证。
- 任务管理器、管理员程序这类高完整性窗口只能靠提权代理。每会话只能有一个，管道只开一个实例。代理是 UAC 起的独立进程，插件不杀它。

### 会话与生命周期

- 同时只能有一个独立桌面：同一个用户无法并行开第二个。`close` 会注销自己开的那个。中途被杀时，下次 `open` 会认出自己的残留先注销，再重新登录。
- 多个对话共用一块桌面时排队。桌面归打开它的对话；别的对话操作会收到 `desktop_not_owner`。面板会区分「自己的」「同宿主别的对话」「别的宿主」，后两种显示为占用并禁用操作。
- 默认 Agent 停止操作 5 分钟后自动关闭独立桌面；后台命令还在跑时不会关闭，状态牌显示倒计时。插件页 PCWork「设置」里的「空闲自动关闭」可以调整，`0` 表示不自动关闭。确实要跨过这段空闲继续用时，Agent 调 `pcwork_session renew` 续期，单次上限在同页的「单次续期上限」里改；续期不改变排队让位规则。
- 关闭独立桌面会注销整个 Windows 会话，里面的程序、浏览器与未保存的内容一起结束。
- 远程控制软件会把子会话当成一台新登录的电脑。子会话存在期间从主控端连进来，画面会落到独立桌面；要还回主桌面只能注销子会话，也就是 `close`。

### 画面与浏览器

- 独立浏览器（CDP）的请求协助画面只覆盖页面视口：浏览器自己的地址栏、标签页、文件选择器、WebAuthn / 证书选择弹窗不在画面里。同一时刻一个用户，请求超时就重新发起。
- 独立桌面的画面优先走 WebRTC，H.264 / HEVC / AV1 都走这条路；浏览器解不了当前编码器或 ICE 不通时用 `stream.ws` 加 WebCodecs，带宽与延迟按后者算。媒体通道中途掉线时画面自动切到兼容模式，等下一个关键帧恢复。
- 桌面请求协助给整块桌面，但画面本身没有提权通道：任务管理器、管理员程序在画面里点不动。Agent 可以用 `pcwork_exec { elevated: true }` 启动管理员命令；程序自己弹出的 UAC 提示会以安全桌面覆盖画面，可以直接点击和输入。请求期间 `pcwork_exec` 不挡，命令的窗口操作可能与用户抢。
- 独立浏览器（CDP）的 `--remote-debugging-port` 只绑 `127.0.0.1`，但 Windows 的 loopback 跨会话可达。主桌面任何进程都能连上去，用完 `pcwork_browser close`，不要把带端口的浏览器留在那里。
- 独立浏览器（CDP）运行在子会话里，继承同一份 HKCU 代理设置。`ProxyServer=127.0.0.1:80` 不可用时会 `net::ERR_TUNNEL_CONNECTION_FAILED`，需要单独给 `--proxy-server` 或 `--no-proxy-server`。
- 独立浏览器（CDP）运行在子会话里，注销子会话会一起结束它；`pcwork_browser close` 先发 WM_CLOSE，让 Chrome 正常退出刷 profile，退不掉才强杀进程树。
- 浏览器插件模式只操作本会话创建的标签组；扩展未连接、断开或协议不兼容时回原因，不自动切换 CDP；原厂扩展与 host 不替换。

### 浏览器扩展 host 清理

- `browserMode=extension` 时，PCWork 只在原厂 host 不存在的情况下写 `HKCU\Software\Google\Chrome\NativeMessagingHosts` 或 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts` 下自己的条目，指向 `stateDir/browser-ext/` 的 wrapper 和 manifest。原厂注册项和扩展不动。
- 停用或卸载 PCWork 会删除自己写过的键与文件；如果键已经被别的程序改成另一个路径，只保留不删。
- 原厂客户端自己的 browser-mcp.exe 或 MiniMax relay 只被当作本机入口调用；PCWork 不替换它们，不杀它们的进程。

测试与原生构建见[本地开发](development.md)。常见安装与凭据问题见 [常见问题](faq.md)。

返回 [README](../README.md)。
