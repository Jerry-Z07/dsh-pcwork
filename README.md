<div align="center">
  <img src="icon.svg" width="84" height="84" alt="PCWork 图标">
  <h1>PCWork</h1>
  <p>给 Agent 一个独立的 Windows 桌面。<br>独立会话与剪贴板，真实键鼠操作，不影响你自己的桌面；浏览器默认复用你的登录态，也可在独立桌面里运行。</p>
  <p>
    <a href="https://github.com/Jerry-Z07/dsh-pcwork"><img src="https://img.shields.io/badge/GitHub-Jerry--Z07%2Fdsh--pcwork-181717?logo=github" alt="GitHub"></a>
    <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white" alt="Windows 10 或 11">
    <img src="https://img.shields.io/badge/DSH-0.3.0--rc.1%20%7C%200.4.0--rc.1%20%7C%200.4.1--alpha-5b8def" alt="DSH ^0.3.0-rc.1、^0.4.0-rc.1 或 ^0.4.1-alpha.1">
    <img src="https://img.shields.io/badge/Node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933?logo=nodedotjs&logoColor=white" alt="Node.js ^24.22.3 或 >=26.13.1">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0">
    <a href="https://dsh-plugin.org/plugins/jerry-z07/dsh-pcwork"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
  </p>
</div>

<p align="center">
  <img src="assets/hero.svg" alt="PCWork 界面示意：独立桌面、右侧面板与状态牌" width="100%">
</p>

| 隔离 | 真实 | 可查看 |
| --- | --- | --- |
| 独立 Windows 会话与剪贴板；浏览器默认用扩展复用登录态，也可隔离运行 | 真实键鼠、UIA 与浏览器扩展/CDP，按任务选择通道 | 侧栏面板、画中画与请求协助，随时查看或接管 Agent 的桌面 |

适合运行只支持 Windows 桌面程序的流程、网页登录与请求用户协助、跨应用操作，以及需要人机接力的任务。

<details>
<summary>架构与数据流</summary>
<p align="center">
  <img src="assets/architecture.svg" alt="PCWork 架构示意：DSH 宿主、启动器服务、Windows 子会话与用户界面" width="100%">
</p>
</details>

PCWork 是一个 DSH 插件，为 Agent 提供独立的 Windows 桌面。独立桌面、截取画面、键鼠输入、浏览器与文件执行都通过 `pcwork_*` 工具暴露。

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [工具](#工具)
- [界面](#界面)
- [配置与运维](#配置与运维)
- [构建](#构建)
- [常见问题](docs/faq.md)
- [限制与提醒](#限制与提醒)
- [许可证](#许可证)

## 安装

### 前置要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10 或 Windows 11 |
| DSH | `^0.3.0-rc.1`、`^0.4.0-rc.1` 或 `^0.4.1-alpha.1`（含 `0.4.1-alpha` 与 `0.4.x` 正式版） |
| Cordis | `~4.2.0`、`~4.3.0` 或 `~4.3.1-alpha.1`（随 DSH 宿主提供） |
| Node.js | `^24.22.3` 或 `>=26.13.1` |
| 首次安装 | 一次 UAC，一次当前 Windows 账户的密码输入 |

### 可选依赖

插件本身只依赖 Node.js 和 Windows 会话。下面这些只在对应功能上用到，缺了不影响其它工具。

| 依赖 | 用在哪 | 没有时 |
| --- | --- | --- |
| Chrome 或 Edge | 浏览器插件模式（默认）用你浏览器里的扩展操作网页；独立浏览器模式（`browserMode=cdp`）用独立桌面里的 Chrome 或 Edge | 插件模式没有扩展连接时回 `extension_not_connected`；CDP 模式回 `browser_missing`，可在插件页 PCWork 的「设置」里指定浏览器路径（`browserPath`）；桌面、UIA、命令行照常 |
| WorkBuddy 或 MiniMax Code 扩展 | 浏览器插件模式（默认，`browserMode=extension`）下操作网页，复用登录态，只操作本会话创建的标签组 | 回 `extension_not_connected`；在 Chrome 或 Edge 扩展商店安装后打开浏览器即可连接，也可在插件页 PCWork 的「设置」里改用独立浏览器（CDP） |
| `dsh-browser` 插件 | `browserMode=dsh-browser` 时把用户浏览器交给它的 `browser_*` 工具，PCWork 不安装扩展 host | 首次引导不显示该选项；`pcwork_browser` 仍可用独立桌面里的 CDP 浏览器 |
| `playwright-cli` 或 `agent-browser` | 独立浏览器模式（`browserMode=cdp`）下由宿主侧驱动页面操作，插件只提供调试端口 | 回包只给 `cdpUrl` 与 `driverHint`，任意 CDP 客户端都能接 |
| ffmpeg | 预览流的软件编码 | NVENC、Intel oneVPL、AMD AMF 直连都不解析 ffmpeg；三家都不可用时回 `ffmpeg_missing` |
| GPU 驱动（NVENC / oneVPL / AMF） | 预览流硬件编码 | 退回软件编码，需要 ffmpeg |

浏览器接入方式、扩展适配器与网页驱动可在插件页 PCWork 的「设置」里选择；各模式与 `browserDriver` 的探测顺序见 [配置项](docs/configuration.md#浏览器与主桌面)。

### 快速开始

1. 安装插件。

   ```bash
   dsh plugin --profile web add dsh-pcwork
   ```
   或在插件-添加插件内输入包名`dsh-pcwork`并安装

2. 在 DSH 侧边栏打开 PCWork，按面板提示完成「设置登录密码」「安装并开启」或「更新启动器」。按钮只在对应项缺失时出现。

   首次打开会出现三步向导：登录密码、管理员安装、选择浏览器方式。浏览器方式默认是浏览器插件，也可选独立桌面里的 Chrome（CDP）、已安装的 dsh-browser 或暂不使用；浏览器插件用 Chrome/Edge 里的 WorkBuddy 或 MiniMax Code 扩展，复用浏览器登录态，只操作本会话创建的标签组，原厂 host 已注册时不覆盖。

> [!TIP]
> 可以在安装或更新确认框中勾选「把远程会话帧率上限提高到 60 fps」以获得更好的远程体验，此项会更改注册表，重启电脑后生效。

3. 在面板点「打开独立桌面」。画面出现在预览区或接管窗口（需要另外打开）；独立桌面右上角的状态牌会显示归属、已开启时长与自动关闭倒计时；点「关闭独立桌面」结束。

卸载时：先在设置页「启动器服务」分组卸载启动器服务（可选是否同时删除密码和本机数据），再到 DSH 插件管理页卸载插件包即可移除依赖与插件文件。

### 凭据

子会话登录需要一次当前 Windows 账户的密码。密码只以 DPAPI 密文保存在 `%USERPROFILE%\.dsh\pcwork\credential.dpapi`，可以在 PCWork 面板点「设置登录密码」，也可以在插件页 PCWork 的「设置」里直接填写「登录密码」。其他凭据模式见 [配置与高级选项](docs/configuration.md#目录与凭据)。

> [!IMPORTANT]
> 这里需要的凭据不是PIN码，而是账户密码！
> 如果你的账户此前没有设置过密码（空密码），请先设置一个密码后再继续，否则无法正常使用。

## 调用示例

以下为 Agent 侧调用示例。

```text
pcwork_session { action: "open" }
pcwork_snapshot {}
pcwork_input { action: "click", x: 420, y: 260, observation: "<observation>" }
pcwork_session { action: "close" }
```

鼠标点击等依赖画面位置的动作带上最近一次 `pcwork_snapshot` 返回的 `observation`；键盘输入不用传。普通输入不会让观测号失效，只有新截图、改桌面尺寸、交接或用户接管之后旧编号才算过期；真过期回 `stale` 时会附上可直接重试的新 `observation`。

独立桌面全机唯一，用完立刻 `pcwork_session close`。确实要跨过空闲注销的窗口继续用时才 `pcwork_session { action: "renew", seconds: 1800 }` 续期，单次上限 `idleRenewMaxSeconds`；续期不是留着桌面的理由。

## 工具

PCWork 向 Agent 注册 15 个 `pcwork_*` 工具。

| 工具 | 用途 |
| --- | --- |
| `pcwork_session` | 打开、关闭、查看、调整或续期独立桌面。`setup` 字段说明当前能不能开、缺什么、下一步做什么。 |
| `pcwork_snapshot` | 截取当前画面；支持图片的路由直接返回图片块，否则只回文件路径、尺寸与观测号；可只截一块或用 `maxDimension` 缩到长边上限。 |
| `pcwork_input` | 发送真实键鼠输入、粘贴文本，或启动程序。 |
| `pcwork_wait` | 把主桌面交给用户并停下，等「继续」或「收工」。等命令与等界面不用它。 |
| `pcwork_exec` | 在独立桌面执行命令行，可转后台任务，返回 `stdout`、`stderr`、`exitCode`、`timedOut` 与分路截断。 |
| `pcwork_apps` | 列出开始菜单应用，按名称或 AppID 在独立桌面启动。 |
| `pcwork_browser` | 浏览器操作；默认浏览器插件（WorkBuddy/MiniMax Code 扩展），也可切独立浏览器（CDP）；工具声明按启动时 `browserMode` 固定，只列出当前模式支持的动作与参数。 |
| `pcwork_handoff` | 请求用户协助操作整块独立桌面，支持 `handoff` 与 `cancel`；用户点「操作完成」或「跳过」后返回结果。 |
| `pcwork_ui` | 枚举窗口、读取界面树、按元素点击或填写，可读单元素与等待状态。 |
| `pcwork_ui_steps` | 一次执行多步界面操作，支持每步断言与重试。 |
| `pcwork_task` | 任务级委托，管理步数预算、紧凑历史与完成前的验证画面；`run` 只回本轮新增行，更早的历史用 `read`。 |
| `pcwork_grant` | 签发、查看、撤销主桌面授权，或收回「记住」的表态。 |
| `pcwork_route` | 给出通道建议，并记录已经跑通的配方。 |
| `pcwork_preview` | 返回实时预览地址。 |
| `pcwork_viewer` | 在主桌面打开原生观看端窗口，画面直连独立桌面；输入与剪贴板经插件投递。窗口模式下先在对话里请求协助，同意后直接开窗，理由取 `reason`。 |

完整的参数、回包、原因码、通道选择与主桌面规则见 [工具与通道](docs/tools.md)。

## 界面

PCWork 在 Web GUI 右侧提供侧栏面板、画中画、请求协助卡片与接管画面。

- 请求协助：Agent 需要你登录、过验证码或操作桌面时，在对话底部显示「请求协助」卡片，带上标题与说明，按钮是「跳过」和「操作完成」。
- 网页模式：右侧打开「请求协助」标签页，顶部提示条有标题、「操作完成」与关闭按钮；画面全幅铺满，点画面接管，`Ctrl+Alt` 脱控。
- 窗口模式：点卡片上的「打开接管窗口」后直接打开原生观看端窗口，顶部有同一套提示条与操作。
- 侧栏面板：预览、状态与开关；点击「打开接管窗口」或双击预览画面进入同一个接管画面。
- 画中画：独立桌面与独立浏览器（CDP）无头模式的只读画面。
- 状态牌：独立桌面右上角显示归属、时长、空闲倒计时与等待队列。

完整说明见 [界面](docs/interface.md)。

## 配置与运维

- 插件设置页在「插件」页 PCWork 组合包详情的「设置」标签里。
- 配置项、HTTP API、生命周期、埋点与画质见 [配置与高级选项](docs/configuration.md)。
- 安装与凭据问题见 [常见问题](docs/faq.md)。
- 打不开、被占用、启动器服务与完整限制见 [运维与限制](docs/operations.md)。
- 测试、建会话日志与租约规则见 [本地开发](docs/development.md)。

## 构建

npm 安装包已经包含 `native/out`。源码运行需要先构建：准备 Visual Studio 的 C++ 桌面工作负载、Windows SDK 与 .NET Framework 4.7.2 目标包，然后在仓库根目录执行：

```powershell
npm run build:native
```

脚本是 `scripts/build-native.ps1`。它用 `vswhere` 找到 Visual Studio；C++/WinRT 投影缺失时按当前 SDK 生成，然后编译 C# 与 C++ 组件。构建完重启 DSH。

## 限制与提醒

- 同时只能打开一个独立桌面。多个对话会排队；被别的对话占着时，面板会说明是谁在用，如果一直提示占用而找不到占用者（有可能是远程控制软件或其他程序占用 Windows 子会话），建议关掉占用方或重启电脑后再试。
- 独立桌面默认在 Agent 停止操作 5 分钟后自动关闭；正在跑的后台命令会阻止这次关闭。关闭独立桌面会注销该桌面内的 Windows 会话。
- 独立桌面里的程序权限较低，如果遇到权限问题，请考虑使用用户桌面+CUA操作。
- 桌面模式为网页模式时，接管窗口需要浏览器允许弹出窗口，使用窗口模式则无需该权限。
- 部分远程控制软件的虚拟屏功能会把独立桌面当成一台新登录的电脑：从主控端连进来会看到独立桌面；要回主桌面，先关闭独立桌面。
- 独立浏览器（CDP）模式的调试端口只绑本机，但主桌面上的程序也能连接到；用完让 Agent 关闭浏览器，不要把带调试端口的浏览器留在后台。
- 完整限制与排障见 [运维与限制](docs/operations.md#使用限制)。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
