# 插件设置页契约

适用范围：改 `lib/client.js` 的插件设置页、二十八个出流/传输/桌面/预览/桌面模式/画中画/空闲/凭据/浏览器/主桌面响应字段，或给插件再接一张配置页。
证据：`npm run test:unit` 覆盖注册接线、volatile 列表、表单规格与页面行为；`plugins.bundle.config` 槽位、`configForms.whileServed` 与 `SettingsFormModel` 的行为在本机已安装 DSH 源码核对。

## 硬规则

1. **页面挂在插件管理器的 `plugins.bundle.config` 槽位。** 注册项 `name` 为 `plugins.bundle.config`，`key` 为包名 `dsh-pcwork`，`locale` 为 `dsh-pcwork/settings`，`inject` 返回 `{ hooks, ...actions }`。彻底移除 `settings.section` 与 `settings.section.icon`，设置窗口左侧不再出现 PCWork。不要用 `plugins.row.config`。
2. **命名空间是 profile 条目 id。** 值是 `pcwork`，不是包名。注册包在 `ctx.configForms.whileServed(["pcwork"], …)` 里，宿主不服务这个命名空间时整页撤下，重新被服务时恢复。
3. **只有 volatile Config 字段进表单。** 二十八个键 `streamCodec` / `streamTransport` / `streamFps` / `streamWidth` / `streamHeight` / `streamBitrate` / `ffmpegPath` / `desktopWidth` / `desktopHeight` / `previewAspect` / `previewMode` / `pipMode` / `idleCloseSeconds` / `idleRenewMaxSeconds` / `windowAutoPark` / `sessionHud` / `keepSessionWhenClosed` / `takeOverForeignChildSession` / `browserPath` / `browserDriver` / `passwordMode` / `passwordEnvVar` / `mainDesktopHud` / `mainDesktopElevate` / `inputQuietMs` / `inputQuietMaxWaitMs` / `uiEffectWaitMs` / `execPromoteOnTimeout` 带 `.volatile()`。`browserMode` 与 `browserExtension` 是启动期配置，不进 volatile 表单，由浏览器分组的独立控件通过 `/browser-choice` 读写（见第 13 条）。读值走 `readConfigField(config, key)`，volatile 字段是 `.get()` 的引用。
4. **宿主监听要比对上次应用值。** `apply` 里的 `applied` 记这二十八项；`loader/volatile-update` 回调重读 `resolveOptions(config)`，与 `applied` 有差才动作。等值更新也发事件，不比就会重复重启流进程。新提升的十个字段变化时统一走 `sessions.applyLiveOptions(next)`，再把变化子集合并进 `applied`。
5. **每类设置走一个入口。** 流参数（含码率）→ `sessions.setStream({ codec, fps, width, height, bitrate })`，码率同改只触发这一次重启；传输偏好 → `sessions.setStreamTransport(mode)`，只影响新开的预览连接；桌面两项 → `sessions.applyDesktopSize(w, h)`，`0×0`（跟随控制台）要重开会话才成立；`previewAspect` → `sessions.setPreviewAspect(aspect)`，只改预览页外框；`previewMode` → `sessions.setPreviewMode(mode)`，`client`（界面写「窗口模式」）下 `openViewer()` 对非用户发起先出请求协助卡片（没有对话身份或子代理调用时回 `user_required` 并写 `#viewerRequestAt`），用户同意后直接开窗，`/watch` 不再自动出画中画，面板「打开接管窗口」改走 `/viewer` 并隐藏预览页与画中画入口，设置页隐藏画中画与预览传输；`web`（界面写「网页模式」）保持浏览器预览与右侧「请求协助」标签页；`pipMode` → `sessions.setPipMode(mode)`，只改下一次 `/watch` 的判断；`idleCloseSeconds` / `idleRenewMaxSeconds` → `sessions.setIdleLimits(close, renew)`，会话开着时按新空闲时长重排自动注销，`0` 关闭这条兜底；`browserPath` / `browserDriver` → `sessions.setBrowserConfig(path, driver)`；`passwordMode` / `passwordEnvVar` → `sessions.setCredential(mode, envVar)`；`keepSessionWhenClosed` / `takeOverForeignChildSession` → `sessions.setSessionPolicy(keep, takeOver)`。后三个入口都清 `#readiness`，下一次操作重新检查。`applyLiveOptions(next)` 规范化并更新 `inputQuietMs` / `inputQuietMaxWaitMs` / `uiEffectWaitMs` / `execPromoteOnTimeout` / `windowAutoPark` / `sessionHud` / `ffmpegPath` / `streamBitrate`，并把 `mainDesktopHud` / `mainDesktopElevate` 同步给单例 `DesktopBackend.updateOptions(patch)`；它不重启流，码率重启由 `setStream` 分支统一处理。
6. **请求尺寸与实际尺寸分开。** `#desktopRequest` 是配置要的尺寸（0 = 跟随控制台），`#desktop` 是会话服务回报的实际尺寸。`browserLaunchArgs` 读前者。
7. **成对字段一次点击写两条 op。** 出流尺寸与桌面尺寸各把宽高拼成 `宽x高` 当选择键（如 `1280x720`），选中时连调两次 `edit`；`overridden` 取两字段或；恢复默认连调两次 `resetField`。预设之外可以直接填宽高，只填一边时按另一边的默认补齐（出流 1280×720，桌面 1280×800）。填回字段默认值等同 unset，选择器才显示成「原生 / 跟随控制台」。
8. **一次性调整不落盘。** `POST /stream`、`POST /display` 改的是运行中的会话，不动 profile；设置页是唯一的持久化入口，面板不再提供这些控件。
9. **六个配置分组加一个启动器服务卡片一次性铺开，不嵌套二级页签。** 依次是观看、画面、独立桌面、启动器服务、凭据、浏览器、主桌面与响应；窗口模式下画中画与预览传输隐藏；凭据通道按 `dpapi` / `env` / `none` 只渲染密码框、环境变量框或后果说明；空闲自动关闭为 `0` 时单次续期上限禁用并换提示。每个字段的控件 id 为 `pcwork-settings-<字段>`（宽高组合的输入为 `pcwork-settings-streamSize-width/height` 与 `pcwork-settings-desktopSize-width/height`）。
10. **客户端用宿主自带的表单组件。** `require("@deepseek-ai/dsh-client-ui-primitives")` 的 `SettingsFormModel` / `SettingsValueField` / `SegmentedControl` / `Switch` / `Tag`；页面自绘 `<form>` 与底部固定操作条，必须自己承担官方 `SettingsForm` 的两项职责：卸载时调 `discard()` 丢弃草稿，`!shell.available` 时只渲染 `role="status"` 的不可用提示。写操作进行中禁用所有输入；只读时顶部显示 `role="status"` 提示。码率规格 `bitrateSpec` 在界面按 Mbps 显示、提交换算成 bps，`0` 按 unset 提交。
11. **保存按最新 revision 提交。** `SettingsFormModel` 用暂存时的 revision，volatile 值生效后宿主可能再涨一次，导致下一次保存误报冲突；`createSettingsController` 用 `revisionSafeScope` 包一层，提交前换最新 revision，失败且 revision 变了再重试一次。不要绕过这层直接调 `scope.mutate`。
12. **文案只在字典或 `ui()` 里。** 设置页中文文案放进 `SETTINGS_DICTIONARY`，zh/en 键必须一一对应；客户端源文件全文避开 `style-gate` 的旧术语。
13. **浏览器接入方式与独立浏览器方案二选一，默认浏览器插件。** 浏览器分组第一项「接入方式」在 `extension`（浏览器插件）与 `cdp`（独立浏览器）之间切换，默认 `extension`（Config 默认、`normalizeBrowserMode` 回退、onboarding 默认同此）。选浏览器插件时只显示扩展适配器（`browserExtension`），隐藏 `browserPath` 与 `browserDriver`；选独立浏览器时才显示路径与驱动；`dsh-browser` 与 `none` 只显示说明。当前值由宿主经 `pcworkBoot.browserMode` / `browserExtension` 注入；切换后在卡片内点「应用并重载」调用 `POST /browser-choice`，服务端校验后经 `persistBrowserChoice`（configEditor）写 profile 并重载 PCWork 插件条目，工具声明与首次引导行为随之更新；不绕过这条直接改 volatile 引用。GET `/browser-choice` 返回当前模式、扩展适配器、扩展状态与 dsh-browser 可用性。
14. **启动器服务卡片独立于 volatile 表单，由 `LauncherServiceCard` 子组件持有自己的 hooks。** 状态读 `GET /setup` 的 `checks.launcher.installed` 与 `usable`（不用 `ok`，`outdated` 在跑的服务仍显示运行中）；按 `installed` 显示「卸载启动器服务」（`pcwork-launcher-uninstall`）或「安装启动器服务」（`pcwork-launcher-install`）。安装调 `POST /install`（`frameRateBoost: false`）。卸载先弹原生 `<dialog>`（`showModal()` 打开、打开后焦点落在取消按钮上、Escape 关闭并归还焦点），确认框写清关闭当前独立桌面与其他 profile 影响，勾选框（`pcwork-launcher-remove-data`）默认不勾 `同时删除保存的密码和本机数据`，确认后调 `POST /uninstall`（只发 `{ removeData }`）。进行中按钮分别写「安装中…」「卸载中…」并禁用，旁边 `role="status"` 文案同步播报等待状态，不在按钮上放 `aria-busy`。UAC 取消/超时/未通过验证与 `desktop_busy` 映射为字典里的固定用户说法；数据清理发生在这一步，绝不推迟到插件 dispose。卸载按钮只处理原生层与所选数据，不移除 DSH 插件包。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| 设置菜单里还有 PCWork 分区 | 仍残留 `settings.section` / `settings.section.icon` 注册，应彻底移除 |
| 组合包详情里没有设置表单 | `whileServed` 还没回调：宿主没服务 `pcwork` 命名空间（字段漏了 volatile，或条目 id 不是 `pcwork`） |
| 页面在，选项改不了 | 该键被更高优先级的来源覆盖，settings 拒绝写入；看 `form` 的 `writable` |
| 保存后运行中没变 | 字段不是 volatile，宿主没发 `loader/volatile-update`；或监听里没更新 `applied` |
| 保存后流没重启 | 会话关着；值已记下，下次打开采用 |
| 保存后空闲时长没变 | 监听里漏了 `setIdleLimits`，或字段不是 volatile |
| 保存后浏览器仍用旧路径 | 监听里漏了 `setBrowserConfig`，或字段不是 volatile |
| 浏览器分组里看不到路径与驱动 | 当前接入方式是浏览器插件（默认）或 dsh-browser / none；切到独立浏览器才会显示 |
| 切换浏览器接入方式后工具声明没变 | 需要点「应用并重载」走 `POST /browser-choice` 触发插件条目重载；只改表单不会生效 |
| 未配置 browserMode 却仍走 CDP | Config 默认、`resolveOptions` 回退、`normalizeBrowserMode` 与 onboarding 默认必须都是 `extension` |
| 保存桌面模式后仍开浏览器接管画面 | 监听里漏了 `setPreviewMode`，或面板没按 `state.previewMode` 选入口 |
| 保存凭据后仍用旧密码 | 监听里漏了 `setCredential`，或 `#readiness` 没清 |
| 点卸载后卡片没变回安装入口 | 提权被取消、超时或未通过验证：看卡片 `role="alert"` 提示，凭据与数据未删 |
| 改了主桌面提权/提示牌没生效 | 监听里没调 `DesktopBackend.updateOptions`；提权立即生效，提示牌下次起 broker 生效 |
| 改了输入静默/界面等待没生效 | 监听里漏了 `applyLiveOptions`，或 `resolveOptions` 没把该键走 `readConfigField` |

## 不做

设置页不露 `uiToolMode`、`expose*Tool`、`previewCapture`、`previewRoute`、`execTimeoutMs`、`execMaxBytes`、`probeCacheTtlMs`、目录与工具开关：改这些仍要改 profile 配置并重载插件或重启宿主。`browserMode` / `browserExtension` 只在浏览器分组通过「接入方式」与「扩展适配器」的独立控件修改，不进入 volatile 表单，也不支持热更新。
