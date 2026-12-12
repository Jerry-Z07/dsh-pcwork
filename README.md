<div align="center">
  <img src="icon.svg" width="84" height="84" alt="PCWork 图标">
  <h1>PCWork</h1>
  <p>给 agent 一个独立的 Windows 桌面。<br>独立会话、剪贴板与浏览器，真实键鼠操作，不影响你自己的桌面。</p>
  <p>
    <a href="https://github.com/Jerry-Z07/dsh-pcwork"><img src="https://img.shields.io/badge/GitHub-Jerry--Z07%2Fdsh--pcwork-181717?logo=github" alt="GitHub"></a>
    <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white" alt="Windows 10 或 11">
    <img src="https://img.shields.io/badge/DSH-%E2%89%A5%200.2.2--rc.1-5b8def" alt="DSH 0.2.2-rc.1 或更高">
    <img src="https://img.shields.io/badge/Node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933?logo=nodedotjs&logoColor=white" alt="Node.js ^22.19.0 或 >=24.0.0">
    <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0">
    <a href="https://dsh-plugin.org/plugins/jerry-z07/dsh-pcwork"><img src="https://dsh-plugin.org/badges/listed.svg" alt="Listed on dsh-plugin.org"></a>
  </p>
</div>

<p align="center">
  <img src="assets/hero.svg" alt="PCWork 界面示意：独立桌面、右侧面板与状态牌" width="100%">
</p>

| 隔离 | 真实 | 可查看 |
| --- | --- | --- |
| 独立 Windows 会话、剪贴板与浏览器，和主桌面分开 | 真实键鼠、UIA 与 CDP，按任务选择通道 | 侧栏面板、画中画与接手窗口，随时查看或接手 agent 的桌面 |

适合运行只支持 Windows 桌面程序的流程、网页登录与用户接手、跨应用操作，以及需要人机接力的任务。

<details>
<summary>架构与数据流</summary>
<p align="center">
  <img src="assets/architecture.svg" alt="PCWork 架构示意：DSH 宿主、启动器服务、Windows 子会话与用户界面" width="100%">
</p>
</details>

PCWork 是一个 DSH 插件，为 agent 提供独立的 Windows 桌面。独立桌面、截取画面、键鼠输入、浏览器与文件执行都通过 `pcwork_*` 工具暴露。

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [工具](#工具)
- [界面](#界面)
- [配置与运维](#配置与运维)
- [构建](#构建)
- [常见问题](docs/faq.md)
- [限制与注意](#限制与注意)
- [许可证](#许可证)

## 安装

### 前置要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Windows 10 或 Windows 11 |
| DSH | `>=0.2.2-rc.1 <0.2.3-0` |
| Node.js | `^22.19.0` 或 `>=24.0.0` |
| 首次安装 | 一次 UAC，一次当前 Windows 账户的密码输入 |

### 可选依赖

插件本身只依赖 Node.js 和 Windows 会话。下面这些只在对应功能上用到，缺了不影响其它工具。

| 依赖 | 用在哪 | 没有时 |
| --- | --- | --- |
| Chrome 或 Edge | `pcwork_browser` 打开浏览器，CDP 操作网页 | 回 `browser_missing`，在设置页的「高级」选项卡里指定浏览器路径（`browserPath`）；桌面、UIA、命令行照常 |
| `playwright-cli` 或 `agent-browser` | 宿主侧驱动网页操作，插件只提供调试端口 | 回包只给 `cdpUrl`，任意 CDP 客户端都能接 |
| ffmpeg | 预览流的软件编码 | NVENC、Intel oneVPL、AMD AMF 直连都不解析 ffmpeg；三家都不可用时回 `ffmpeg_missing` |
| GPU 驱动（NVENC / oneVPL / AMF） | 预览流硬件编码 | 退回软件编码，需要 ffmpeg |

网页驱动可在设置页的「高级」选项卡里选择，探测顺序见 [`browserDriver`](docs/configuration.md#浏览器与主桌面)。

### 三步开始

1. 安装插件。

   ```bash
   dsh plugin --profile web add dsh-pcwork
   ```

2. 在 DSH 侧边栏打开 PCWork，按面板提示完成「设置登录密码」「安装并开启」或「更新启动器」。按钮只在对应项缺失时出现，全部就绪时没有这一步。安装与更新会先弹确认框，可以勾选「把远程会话帧率上限提高到 60 fps」：这一项写本机注册表，重启电脑后生效，注册表里已有该值时不会覆盖。

3. 在面板点「打开独立桌面」。画面出现在预览区；独立桌面右上角的状态牌显示归属、已开时长与自动关闭倒计时；点「关闭独立桌面」结束。

面板的状态卡会写出当前缺什么、下一步做什么。

### 凭据

子会话登录需要一次当前 Windows 账户的密码。密码只以 DPAPI 密文保存在 `%USERPROFILE%\.dsh\pcwork\credential.dpapi`，可以在 PCWork 面板点「设置登录密码」，也可以在设置页「高级」选项卡的「登录密码」里直接填写。其他凭据模式见 [配置与高级选项](docs/configuration.md#目录与凭据)。

## 快速开始

以下为 agent 侧调用示例。

```text
pcwork_session { action: "open" }
pcwork_snapshot {}
pcwork_input { action: "click", x: 420, y: 260, observation: "<observationId>" }
pcwork_session { action: "close" }
```

动作要带上最近一次 `pcwork_snapshot` 或 `pcwork_ui tree` 返回的 `observation`。动作改变界面后旧编号立即作废，带旧编号会回 `stale`；`move` 不改变界面，编号可继续使用。

独立桌面全机唯一，用完立刻 `pcwork_session close`。确实要跨过空闲注销的窗口继续用时才 `pcwork_session { action: "renew", seconds: 1800 }` 续期，单次上限 `idleRenewMaxSeconds`；续期不是留着桌面的理由。

## 工具

PCWork 向 agent 注册 15 个 `pcwork_*` 工具。

| 工具 | 用途 |
| --- | --- |
| `pcwork_session` | 打开、关闭、查看、调整或续期独立桌面。`setup` 字段说明当前能不能开、缺什么、下一步做什么。 |
| `pcwork_snapshot` | 截取当前画面，返回 `path`、尺寸与 `observationId`；可只截一块或缩到长边上限。 |
| `pcwork_input` | 发送真实键鼠输入、粘贴文本，或启动程序。 |
| `pcwork_wait` | 把主桌面交给用户并停下，等「继续」或「收工」。等命令与等界面不用它。 |
| `pcwork_exec` | 在独立桌面执行命令行，可转后台任务，返回 `stdout`、`stderr`、`exitCode`、`timedOut` 与分路截断。 |
| `pcwork_apps` | 列出开始菜单应用，按名称或 AppID 在独立桌面启动。 |
| `pcwork_browser` | 打开、关闭、查看或交给用户操作。默认在独立桌面，`desktop: "main"` 在主桌面里开，`visible: false` 无头。 |
| `pcwork_handoff` | 把整块独立桌面交给用户操作，支持 `handoff`、`resume` 与 `cancel`。 |
| `pcwork_ui` | 枚举窗口、读取界面树、按元素点击或填写，可读单元素与等待状态。 |
| `pcwork_ui_steps` | 一次执行多步界面操作，支持每步断言与重试。 |
| `pcwork_task` | 任务级委托，管理步数预算、紧凑历史与完成前的验证画面。 |
| `pcwork_grant` | 签发、查看或撤销主桌面授权，供子代理使用主桌面时携带。 |
| `pcwork_route` | 给出通道建议，并记录已经跑通的配方。 |
| `pcwork_preview` | 返回实时预览地址。 |
| `pcwork_viewer` | 在主桌面打开原生观看端窗口，画面直连独立桌面；输入与剪贴板经插件投递。窗口模式下先在对话里请你确认，理由取 `reason`。 |

完整的参数、回包、原因码、通道选择与主桌面规则见 [工具与通道](docs/tools.md)。

## 界面

PCWork 在 Web GUI 右侧提供侧栏面板、画中画、接手窗口和状态牌。

- 侧栏面板：预览、状态与开关；点「打开接手窗口」或双击预览画面，在独立窗口里接手鼠标键盘。
- 接手窗口：agent 请求开窗时在对话里弹答题卡，点「打开接手窗口」打开窗口。
- 画中画：独立桌面和无头浏览器的只读画面。
- 接手页：网页登录、验证码或整块桌面交给用户操作。
- 状态牌：独立桌面右上角显示归属、时长、空闲倒计时与等待队列。

完整说明见 [界面](docs/interface.md)。

## 配置与运维

- 设置菜单（默认快捷键 `Ctrl+Alt+,`）的「基础」选项卡可改桌面模式、画面编码、帧率、画面尺寸、预览比例、画中画、预览传输、桌面尺寸、空闲自动关闭与单次续期上限；「高级」选项卡可改浏览器路径与驱动、凭据通道、子会话保留与强制关闭被占用的会话。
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

## 限制与注意

- 同时只能打开一个独立桌面。多个对话会排队；被别的对话占着时，面板会说明是谁在用。
- 独立桌面默认在 agent 停止操作 5 分钟后自动关闭，状态牌显示倒计时；正在跑的后台命令会阻止这次关闭。关闭独立桌面会注销整个 Windows 会话，里面的程序和浏览器一起结束。
- 独立桌面里的程序权限较低，默认写不进普通目录；需要落盘时放在 PCWork 的状态目录（`~/.dsh/pcwork`）下，其他目录可能失败。
- 打包应用（计算器、设置、记事本等）由启动器激活；激活后用 `pcwork_ui probe` 判断，rich 树可走 UIA，`rich=false` 或节点极少时才按坐标点击。
- 桌面模式为网页模式时，接手窗口需要浏览器允许弹出窗口；桌面端主窗口不弹窗，「打开预览页」与「打开接手窗口」在右栏的内置浏览器里打开，面板里的预览不受影响。窗口模式用原生观看端观看与接手，不需要弹出窗口。预览页只覆盖桌面内容，地址栏、标签页、文件选择器、系统弹窗不在画面里。整块桌面接手时没有管理员权限；agent 可以用提权执行启动管理员命令。独立桌面里的应用自己弹出的 UAC 提示会以安全桌面覆盖预览面，可直接点击和输入；主桌面上的 UAC 仍由用户自己处理。
- 远程控制软件会把独立桌面当成一台新登录的电脑：从主控端连进来会看到独立桌面；要回主桌面，先关闭独立桌面。
- 远程控制软件或其他程序占用 Windows 子会话时，独立桌面会打不开；关掉占用方，必要时重启电脑。
- 浏览器调试端口只绑本机，但主桌面上的程序也能连；用完让 agent 关闭浏览器，不要把带调试端口的浏览器留在后台。
- 完整限制与排障见 [运维与限制](docs/operations.md#使用限制)。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
