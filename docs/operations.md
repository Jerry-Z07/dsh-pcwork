# 运维与限制

测试、启动器服务、排障、构建与平台限制。

返回 [README](../README.md) 查看安装与工具概览。常见安装与凭据问题见 [常见问题](faq.md)。

## 测试

| 命令 | 覆盖范围 | 前置条件 |
| --- | --- | --- |
| `npm test` | 单元与契约测试：配置校验、13 个工具的 `output.schema`、WebSocket 握手与帧编解码、Annex-B 切分与 codec 字符串等 | 无 |
| `npm run test:live` | 真实 `open → 工具链路 → close`，验证 Medium、名额回 0、无残留 | 真机桌面与唯一子会话名额；两次运行间隔 60 秒以上 |
| `npm run test:remote` | 无头 Chrome 的接手链路：CDP 帧、点击、文本输入与完成后的页面探测 | Chrome 或 Edge |
| `npm run test:desktop` | 整块桌面的接手链路：真实子会话、预览流、模拟用户、首帧与 `resume` 换新观测 | `PCWORK_E2E_DESKTOP=1`，`native/out` 有会话服务与桌面服务，机器登过桌面 |

## 启动器服务

子会话由 SYSTEM 服务 `pcwork-launch` 投递进程。它把进程以 Medium 完整性带进子会话，也给打包应用提供激活通道。安装位置 `%ProgramData%\PCWork\bin`，服务名 `pcwork-launch`，命名管道 `\\.\pipe\pcwork-launch`。

常用命令：

```text
pcwork-launch.exe --install
pcwork-launch.exe --repair
pcwork-launch.exe --uninstall
pcwork-launch.exe --status
```

`--status` 回 `service_state`、`dumps=…` 与 `pipe=…`，并据结果给出下一步：没装过用 `--install`，装了但已停止用 `--repair`，在跑但管道不通先重试再 `--repair`，能力列表缺 `spawn` 用 `--install` 更新。服务意外退出由 SCM 按 5 秒 / 10 秒 / 30 秒重启。安装与修复会登记 LocalDumps 到 `%ProgramData%\PCWork\dumps`，只有未处理异常才生成转储。

## 建会话失败怎么查

子会话建立是黑盒：`Connect()` 返回 0 只代表请求被控件接受，真正的失败发生在 RDP 层。按顺序看：

1. `<stateDir>/logs/sidecar.log` 的等待行，每 8 秒一条：`waiting <已等毫秒> connected=<0|-1> status='<控件状态文本>' extReason=<枚举> desc='<微软给的说明>' wts={<会话号:站名/用户/状态>, …}`。`wts` 里能看到全部会话，包括 `Shadow` 影子会话。
2. `诊断:` 结论。`控件从未进入已连接状态` 是传输层没通；`控件进入过已连接状态但会话没有落地` 是协商或登录阶段被拒，往凭据、CredSSP、名额被占几个方向查。
3. 会话服务启动第一行打印 `il=`，只有 `Medium(0x2000)` 有资格建会话。`Low(0x1000)` / `High(0x3000)` 会在传输阶段失败，不要再去查 TCP。
4. 日志保留：`helper-*.log` 保留 7 天且最多 100 个，`sidecar.log` 超过 4 MiB 滚成 `sidecar.log.1`，`stream.log` 每次编码进程启动都会重写。

完整的机制、已证伪的假设与判读表在 `.trellis/spec/child-session.md`。

## 构建

仓库里不含编译产物与 C++/WinRT 投影。首次克隆后按下面三组命令生成 `native/out/` 下的可执行文件，发布包不走这一步。

```bash
# 1) 生成 C++/WinRT 投影（约 79 MB，只做一次）
"C:/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64/cppwinrt.exe" \
  -input sdk -output ./native/winrt/generated

# 2) C# 组件：sidecar、helper、launch、session-ctl、desktop
CSC='C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
"$CSC" /nologo /target:winexe "/out:native\out\pcwork-sidecar.exe" "native\sidecar\Sidecar.cs" \
  /r:System.Drawing.dll /r:System.Security.dll
"$CSC" /nologo /target:winexe "/out:native\out\pcwork-helper.exe" "native\helper\Helper.cs" "native\helper\Badge.cs" \
  /r:System.Drawing.dll \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll" \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationTypes.dll" \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\WindowsBase.dll"
"$CSC" /nologo /target:exe "/out:native\out\pcwork-launch.exe" "native\launch\Launch.cs"
"$CSC" /nologo /target:exe "/out:native\out\pcwork-session-ctl.exe" "native\session\SessionCtl.cs"
"$CSC" /nologo /target:exe /langversion:5 "/out:native\out\pcwork-desktop.exe" \
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll" \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationTypes.dll" \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\WindowsBase.dll" \
  "/r:C:\Program Files (x86)\Windows Kits\10\UnionMetadata\10.0.26100.0\Windows.winmd" \
  "/r:C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.WindowsRuntime.dll" \
  "/r:C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7.2\Facades\System.Runtime.dll" \
  "/r:C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7.2\Facades\System.Runtime.InteropServices.WindowsRuntime.dll" \
  "native\desktop\Broker.cs" "native\desktop\Native.cs" "native\desktop\Support.cs" "native\desktop\Lanes.cs" \
  "native\desktop\Capture.cs" "native\desktop\Pipe.cs" "native\desktop\Hud.cs"

# 3) C++ 组件：捕获探针与流服务（WGC + Media Foundation/ffmpeg）
#    INCLUDE/LIB 用 Windows 风格分号分隔路径，/utf-8
cl /nologo /std:c++17 /EHsc /O2 /MT /utf-8 /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS \
  /I "native\winrt\generated" "native\capture\wgc_probe.cpp" "/Fe:native\out\wgc_probe.exe" \
  /link windowsapp.lib d3d11.lib dxgi.lib user32.lib ole32.lib gdi32.lib
cl /nologo /std:c++17 /EHsc /O2 /MT /utf-8 /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS \
  /I "native\winrt\generated" "native\encode\stream_server.cpp" "/Fe:native\out\pcwork-stream.exe" \
  /link windowsapp.lib d3d11.lib dxgi.lib user32.lib ole32.lib gdi32.lib
```

`csc` 会把 `/` 开头的路径当成选项前缀，所以源码与 `/out:` 要用 Windows 反斜杠写法；命令在仓库根目录执行，相对路径按当前目录解析。`cl` 同理。

重建原生程序后要重启 DSH：原生程序只在插件启动时搬一次家，搬完的目录名认的是当时的文件大小与 mtime。不重启就覆盖 `%LOCALAPPDATA%\dsh-pcwork\bin-<指纹>` 里的同名文件，否则跑的还是旧二进制。

会话服务在进程入口声明 `PerMonitorV2` DPI 感知；`pcwork-stream.exe` 同样声明。没有这步时，150% 缩放下 `PrintWindow` 只把画面画进位图的左上角，其余留白。

## 限制与注意

### 应用与桌面

- 打包应用（Win11 计算器、设置、记事本、画图、照片）在独立桌面里只能激活，不能按 token 操作。它们的主窗口是 `ApplicationFrameWindow`，会在几百毫秒内被销毁重建，UIA 树基本为空。`pcwork_ui probe` 会回 `uia: false` 的降级条目，按矩形中心点，或先用 `pcwork_exec` 找命令行等价物。原生 Win32、WinForms、WPF、经典 Chromium 窗口不受影响。
- 独立桌面里的普通进程带 Low 完整性标签，写不进普通目录；启动器投递的会话服务与 helper 是 Medium。插件会给 `logDir`、`helperFramesDir`、`browserProfileDir` 打低完整性标签，其它目录不保证。
- 高完整性窗口只能靠提权代理。每会话只能有一个，管道只开一个实例。代理是 UAC 起的独立进程，插件不杀它。

### 会话与生命周期

- 只能有一个子会话：同一个用户无法并行开第二个。`close` 会注销自己开的那个。中途被杀时，下次 `open` 会按租约认出自己的残留先注销，再重新登录。
- 多个 agent 或多个宿主共用一个桌面时靠租约排队。同一个宿主里的多个 agent 共用一份 `SessionManager`，动作总线上还有归属检查：桌面归开它的那个 agent，别的 agent 做 `act` / `exec` / `close` 会拿到 `desktop_not_owner`。侧栏面板点开的桌面没有 agent 身份，第一个动手的 agent 直接认领它。
- 租约同时记下是哪个对话开的（`hostSessionId`，面板会顺带写 `hostSessionTitle`），`pcwork_session status` 的 `slot` 在任何进程里都读得出占用方。面板据 `slot.mine` 与 `slot.hostSessionId` 区分「自己的」「同宿主别的对话」「别的宿主」，后两种显示为占用并禁用操作；`POST /close` 带上 `?session=`，与持有对话不同则回 409 `desktop_busy`。
- `WTSGetChildSessionId` 指向的会话不一定属于我们。名额被远程控制软件之类占用时，`open` 直接报 `child_session_occupied`；`child_session_ghost` 是会话表里查不到但名额仍未释放，只有重启机器能清。`takeOverForeignChildSession=true` 时才强制注销对方。
- 启动项在子会话里是否执行取决于系统状态，不能当契约。注入桌面服务因此走两条通道：Run 项与 `ONLOGON` 登录任务。
- 远程控制软件会把子会话当成一台新登录的电脑。子会话存在期间从主控端连进来，画面会落到独立桌面；要还回主桌面只能注销子会话，也就是 `close`。

### 画面与浏览器

- 接手页只覆盖页面视口：浏览器自己的地址栏、标签页、文件选择器、WebAuthn / 证书选择弹窗不在画面里。票据 10 分钟，同一时刻一个用户，过期就重新 `handoff`。
- 桌面接手页给整块桌面，但没有提权通道：任务管理器、管理员程序在接手页里点不动，UAC 提示只能由用户处理。交接期间 `pcwork_exec` 不挡，命令的窗口操作可能与用户抢。
- `--remote-debugging-port` 只绑 `127.0.0.1`，但 Windows 的 loopback 跨会话可达。主桌面任何进程都能连上去，用完 `pcwork_browser close`，不要把带端口的浏览器留在那里。
- 子会话里的浏览器继承同一份 HKCU 代理设置。`ProxyServer=127.0.0.1:80` 不可用时会 `net::ERR_TUNNEL_CONNECTION_FAILED`，需要单独给 `--proxy-server` 或 `--no-proxy-server`。
- CDP 附着有可检测特征（`Runtime.enable` 一类）。对检测敏感的目标退回真实输入。浏览器运行在子会话里，注销子会话会一起结束它；`pcwork_browser close` 先发 WM_CLOSE，让 Chrome 正常退出刷 profile，退不掉才强杀进程树。

### 命令与自动化

- 本机的 `powershell -EncodedCommand` 会挂死（宿主直接跑也一样，30 秒无输出）。`shell: powershell` 走 `powershell … -Command -`，把脚本从 stdin 喂进去。
- `launch` 对可直接执行的文件（`.exe` / `.cmd` / `.bat`）走 `CreateProcess`，只有 `shell:AppsFolder\…` 这类 shell 目标才走 `ShellExecute`。子会话里没有可用的 shell 时 `ShellExecute` 会一直等下去。
- `pcwork_ui` 的 `probe` 会跳过没有窗口类名、没有进程号的隐藏宿主窗口。元素在遍历途中消失时该条目报错而不是整条命令失败。`AutomationId` 常常缺失，定位优先用名字与类型。
- UIA 语义点击走元素引用，窗口挪位置也不影响；但它和 `tree` 之间只保留最近 4 份快照，更早的 token 会回 `snapshot_expired`。像素回退用的是快照当时记下的矩形，界面重排就会点偏，`mode` 一定要看：`invoke` / `value` 可靠，`pixel` 只当兜底。


---

返回 [README](../README.md)。
