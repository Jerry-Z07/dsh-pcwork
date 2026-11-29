# 本地开发

测试、建会话日志与租约规则。构建命令见 README 的[构建](../README.md#构建)。

返回 [README](../README.md) 查看安装与工具概览。

## 测试

| 命令 | 覆盖范围 | 前置条件 |
| --- | --- | --- |
| `npm test` | 单元与契约测试：配置校验、13 个工具的 `output.schema`、WebSocket 握手与帧编解码、Annex-B 切分与 codec 字符串等 | 无 |
| `npm run test:live` | 真实 `open → 工具链路 → close`，验证 Medium、名额回 0、无残留 | 真机桌面与唯一子会话名额；两次运行间隔 60 秒以上 |
| `npm run test:remote` | 无头 Chrome 的接手链路：CDP 帧、点击、文本输入与完成后的页面探测 | Chrome 或 Edge |
| `npm run test:desktop` | 整块桌面的接手链路：真实子会话、预览流、模拟用户、首帧与 `resume` 换新观测 | `PCWORK_E2E_DESKTOP=1`，`native/out` 有会话服务与桌面服务，机器登过桌面 |

## 构建原生程序

原生程序用 `npm run build:native` 构建，命令与前置条件见 README 的[构建](../README.md#构建)。脚本是 `scripts/build-native.ps1`，默认输出到 `native/out`，产物不进 git。

投影缺失时，脚本按当前安装的 Windows SDK 生成 C++/WinRT 投影，再调用 `csc.exe` 与 `cl.exe`。需要先装 Visual Studio 的 C++ 桌面工作负载、Windows SDK 与 .NET Framework 4.7.2 目标包。`-OutDir <目录>` 改输出位置，`-ForceProjection` 强制重新生成投影。

重建原生程序后要重启 DSH：原生程序只在插件启动时搬一次家，搬完的目录名认的是当时的文件大小与 mtime。不重启就覆盖 `%LOCALAPPDATA%\dsh-pcwork\bin-<指纹>` 里的同名文件，否则跑的还是旧二进制。

会话服务在进程入口声明 `PerMonitorV2` DPI 感知；`pcwork-stream.exe` 同样声明。没有这步时，150% 缩放下 `PrintWindow` 只把画面画进位图的左上角，其余留白。

预览流编码排查用 `native/out/pcwork-stream.exe --probe`：输出 DXGI 适配器、NVENC 支持的 codec 与上限，以及 oneVPL/AMF 运行时是否在位，不需要 `--ffmpeg`，也不进入抓帧。

## 安全桌面与 UAC 验证

启动器安装时会把 `pcwork-helper.exe` 复制到 `C:\ProgramData\PCWork\bin`。安全桌面的 helper 由 SYSTEM 在 `winsta0\Winlogon` 启动，只从这个受信任路径取，不能执行用户目录里的副本。

验证时打开独立桌面，在子会话里执行 `Start-Process notepad -Verb RunAs`。预览页应显示安全桌面；点「是」或「否」后，`consent.exe` 退出，helper 停止，覆盖层自动收起。2026-11-29 已用 session 26 实测通过；面板和画中画所在的 `dsh-app://app` 跨 origin 路径还需要在真实 DSH 面板再验证一次。

## 子会话建立失败

子会话建立是黑盒：`Connect()` 返回 0 只代表请求被控件接受，真正的失败发生在 RDP 层。按顺序看：

1. `<stateDir>/logs/sidecar.log` 的等待行，每 8 秒一条：`waiting <已等毫秒> connected=<0|-1> status='<控件状态文本>' extReason=<枚举> desc='<微软给的说明>' wts={<会话号:站名/用户/状态>, …}`。`wts` 里能看到全部会话，包括 `Shadow` 影子会话。
2. `诊断:` 结论。`控件从未进入已连接状态` 是传输层没通；`控件进入过已连接状态但会话没有落地` 是协商或登录阶段被拒，往凭据、CredSSP、名额被占几个方向查。
3. 会话服务启动第一行打印 `il=`，只有 `Medium(0x2000)` 有资格建会话。`Low(0x1000)` / `High(0x3000)` 会在传输阶段失败，不要再去查 TCP。
4. 日志保留：`helper-*.log` 保留 7 天且最多 100 个，`sidecar.log` 超过 4 MiB 滚成 `sidecar.log.1`，`stream.log` 每次编码进程启动都会重写。

完整的机制、已证伪的假设与判读表在 `.trellis/spec/child-session.md`。

## 桌面归属与租约

- 多个 agent 或多个宿主共用一个桌面时靠租约排队。同一个宿主里的多个 agent 共用一份 `SessionManager`，动作总线上还有归属检查：桌面归开它的那个 agent，别的 agent 做 `act` / `exec` / `close` 会拿到 `desktop_not_owner`。侧栏面板点开的桌面没有 agent 身份，第一个动手的 agent 直接认领它。
- 租约同时记下是哪个对话开的（`hostSessionId`，面板会顺带写 `hostSessionTitle`），`pcwork_session status` 的 `slot` 在任何进程里都读得出占用方。面板据 `slot.mine` 与 `slot.hostSessionId` 区分「自己的」「同宿主别的对话」「别的宿主」，后两种显示为占用并禁用操作；`POST /close` 带上 `?session=`，与持有对话不同则回 409 `desktop_busy`。
- `WTSGetChildSessionId` 指向的会话不一定属于我们。名额被远程控制软件之类占用时，`open` 直接报 `child_session_occupied`；`child_session_ghost` 是会话表里查不到但名额仍未释放，只有重启机器能清。`takeOverForeignChildSession=true` 时才强制注销对方。
- 启动项在子会话里是否执行取决于系统状态，不能当契约。注入桌面服务因此走两条通道：Run 项与 `ONLOGON` 登录任务。

---

返回 [README](../README.md)。
