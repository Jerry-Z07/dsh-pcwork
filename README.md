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
  </p>
</div>

<p align="center">
  <img src="assets/hero.svg" alt="PCWork 界面示意：独立桌面、右侧面板与状态牌" width="100%">
</p>

| 隔离 | 真实 | 可查看 |
| --- | --- | --- |
| 独立 Windows 会话、剪贴板与浏览器，和用户桌面分开 | 真实键鼠、UIA 与 CDP，按任务选择通道 | 侧栏面板、画中画、接手页，随时查看 agent 在做什么 |

适合运行只支持 Windows 桌面程序的流程、网页登录与人工接手、跨应用操作，以及需要人机接力的任务。

<details>
<summary>架构与数据流</summary>
<p align="center">
  <img src="assets/architecture.svg" alt="PCWork 架构示意：DSH 宿主、启动器服务、Windows 子会话与用户界面" width="100%">
</p>
</details>

PCWork 是一个 DSH 插件，为 agent 提供独立的 Windows 桌面。桌面会话、截图、键鼠、浏览器与文件执行都通过 `pcwork_*` 工具暴露。

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [工具](#工具)
- [界面](#界面)
- [配置与运维](#配置与运维)
- [构建](#构建)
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

非 Windows 宿主上插件照常加载，但不注册 `pcwork_*` 工具，右侧面板写明原因，`GET /pcwork/api/state` 回 `supported: false`，动作端点回 `platform_unsupported`。

### 四步开始

1. 安装插件。bundle 自带的 `cordis.patch.yml` 会插入插件条目 `pcwork`。

   ```bash
   # 从本地仓库安装
   dsh plugin --profile web add /path/to/PCWork
   # 发布后从 npm 安装
   dsh plugin --profile web add dsh-pcwork
   ```

2. 准备原生程序。发布包已经带 `native/out`；从源码运行时，先按[构建](#构建)生成可执行文件。
   缺文件时 `pcwork_session { action: "status" }` 的 `setup.state` 为 `binaries_missing`，`setup.checks.binaries.missing` 会列出缺哪几个。

3. 在右侧 PCWork 面板点「设置登录密码」和「安装并开启」。这两步必须用户本人在场。
   「安装并开启」会把启动器装到 `%ProgramData%\PCWork\bin`，把 `TermService` 设为自动启动，并写 `fDenyTSConnections=0` 打开本机远程桌面服务。Windows 防火墙默认仍拦外部 3389。

4. 检查并打开。

   ```text
   pcwork_session { action: "status" }   # setup.state 为 ready 才算全绿
   pcwork_session { action: "open" }     # 打开独立桌面
   ```

   `setup.state` 不是 `ready` 时，看 `setup.message` 与 `setup.checks` 里是哪一项不满足。

安装与凭据只在首次启用时做一次。面板背后是 `POST /pcwork/api/install` 与 `POST /pcwork/api/credential`。手工安装等价于把 `native/out/pcwork-launch.exe` 复制到 `%TEMP%` 再运行 `--install`，不能从仓库根直接运行。

### 凭据

子会话登录需要一次当前 Windows 账户的密码。密码只以 DPAPI 密文保存在 `%USERPROFILE%\.dsh\pcwork\credential.dpapi`，推荐用面板的「设置登录密码」。命令行等价：

```powershell
powershell -ExecutionPolicy Bypass -File native\credential\store-credential.ps1
```

不想用 DPAPI 时，把 `passwordMode` 设为 `env`，插件从 `passwordEnvVar` 指向的环境变量读取密码，并通过 stdin 交给会话服务，明文不会出现在进程命令行里。

## 快速开始

```text
pcwork_session { action: "open" }
pcwork_snapshot {}
pcwork_input { action: "click", x: 420, y: 260, observation: "<observationId>" }
pcwork_session { action: "close" }
```

动作要带上最近一次 `pcwork_snapshot` 或 `pcwork_ui tree` 返回的 `observation`。动作改变界面后旧编号立即作废，带旧编号会回 `stale`；`move` 不改变界面，编号可继续使用。

## 工具

PCWork 向 agent 注册 13 个 `pcwork_*` 工具。

| 工具 | 用途 |
| --- | --- |
| `pcwork_session` | 打开、关闭、查看或调整独立桌面。`setup` 字段说明当前能不能开、缺什么、下一步做什么。 |
| `pcwork_snapshot` | 截取当前画面，返回 `path`、尺寸与 `observationId`。 |
| `pcwork_input` | 发送真实键鼠输入，或启动程序。 |
| `pcwork_wait` | 把主桌面交还给用户，等待「继续」或「收工」。 |
| `pcwork_exec` | 在独立桌面执行命令行，返回 `stdout`、`stderr`、`exitCode`、`timedOut` 与 `truncated`。 |
| `pcwork_browser` | 打开、关闭、查看或交接浏览器。默认在独立桌面，`desktop: "main"` 在宿主会话里开，`visible: false` 无头。 |
| `pcwork_handoff` | 把整块独立桌面交给用户操作，支持 `handoff`、`resume` 与 `cancel`。 |
| `pcwork_ui` | 枚举窗口、读取界面树、按元素点击或填写。 |
| `pcwork_ui_steps` | 一次执行多步界面操作，支持每步断言与重试。 |
| `pcwork_task` | 任务级委托，管理步数预算、紧凑历史与完成前的验证画面。 |
| `pcwork_grant` | 签发、查看或撤销主桌面授权，供子代理使用主桌面时携带。 |
| `pcwork_route` | 给出通道建议，并记录已经跑通的配方。 |
| `pcwork_preview` | 返回实时预览地址。 |

完整的参数、回包、原因码、通道选择与主桌面规则见 [工具与通道](docs/tools.md)。

## 界面

PCWork 在 Web GUI 右侧提供侧栏面板、画中画、接手页和状态牌。

- 侧栏面板：预览、状态与开关，预览走 `<previewRoute>/stream.ws`。
- 画中画：独立桌面和无头浏览器的只读浮窗。
- 接手页：网页登录、验证码或整块桌面交给用户操作。
- 状态牌：独立桌面右上角显示归属、时长、空闲倒计时与等待队列。

完整说明见 [界面](docs/interface.md)。

## 配置与运维

- 设置菜单（默认快捷键 `Ctrl+Alt+,`）可改画面编码、帧率、画面尺寸与桌面尺寸。
- 配置项、HTTP API、生命周期、埋点与画质见 [配置与运维](docs/configuration.md)。
- 测试、启动器服务与建会话排障见 [运维与限制](docs/operations.md)。

## 构建

仓库不含编译产物。首次克隆后按 [构建](docs/operations.md#构建) 生成 `native/out`；发布包不走这一步。

## 限制与注意

- 同时只能有一个子会话，`desktop: "main"` 不占名额。
- 独立桌面里的进程带 Low 完整性标签，写不进普通目录。
- 打包应用（计算器、设置、记事本等）只能按坐标点击，不能按 token 操作。
- 接手页只覆盖页面视口；整块桌面接手时没有提权通道。
- 完整限制与排障见 [运维与限制](docs/operations.md#限制与注意)。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
