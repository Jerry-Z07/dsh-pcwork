# 插件设置页契约

适用范围：改 `lib/client.js` 的设置分区、十八个出流/传输/桌面/预览/桌面模式/画中画/空闲/高级字段，或给插件再接一张配置页。
证据：`npm run test:unit` 覆盖注册接线与 volatile 列表；`settings.section` 槽位、`configForms.whileServed` 与 `SettingsFormModel` 的行为在 DSH 0.2.2 源码核对。

## 硬规则

1. **页面挂在设置菜单的 `settings.section` 槽位。** 注册项 `name` 为 `settings.section`，`id` 为 `pcwork`，`order` 为 30，`locale` 为 `dsh-pcwork/settings`，`inject` 返回 `{ hooks, ...actions }`。同时注册 `settings.section.icon`，`id` 为 `pcwork`。不要用 `plugins.bundle.config` 或 `plugins.row.config`。
2. **命名空间是 profile 条目 id。** 值是 `pcwork`，不是包名。注册包在 `ctx.configForms.whileServed(["pcwork"], …)` 里，宿主不服务这个命名空间时整页撤下。
3. **只有 volatile Config 字段进表单。** 十八个键 `streamCodec` / `streamTransport` / `streamFps` / `streamWidth` / `streamHeight` / `desktopWidth` / `desktopHeight` / `previewAspect` / `previewMode` / `pipMode` / `idleCloseSeconds` / `idleRenewMaxSeconds` / `browserPath` / `browserDriver` / `keepSessionWhenClosed` / `takeOverForeignChildSession` / `passwordMode` / `passwordEnvVar` 带 `.volatile()`；`streamBitrate` 等普通字段设置页不露。读值走 `readConfigField(config, key)`，volatile 字段是 `.get()` 的引用。
4. **宿主监听要比对上次应用值。** `apply` 里的 `applied` 记这十八项；`loader/volatile-update` 回调重读 `resolveOptions(config)`，与 `applied` 有差才动作。等值更新也发事件，不比就会重复重启流进程。
5. **每类设置走一个入口。** 流四项 → `sessions.setStream({ codec, fps, width, height })`；传输偏好 → `sessions.setStreamTransport(mode)`，只影响新开的预览连接；桌面两项 → `sessions.applyDesktopSize(w, h)`，`0×0`（跟随控制台）要重开会话才成立；`previewAspect` → `sessions.setPreviewAspect(aspect)`，只改预览页外框；`previewMode` → `sessions.setPreviewMode(mode)`，`client`（界面写「窗口模式」）下 `openViewer()` 对非用户发起先出请求协助卡片（没有对话身份或子代理调用时回 `user_required` 并写 `#viewerRequestAt`），用户同意后直接开窗，`/watch` 不再自动出画中画，面板「打开接管窗口」改走 `/viewer` 并隐藏预览页与画中画入口，设置页隐藏画中画与预览传输；`web`（界面写「网页模式」）保持浏览器预览与右侧「请求协助」标签页；`pipMode` → `sessions.setPipMode(mode)`，只改下一次 `/watch` 的判断；`idleCloseSeconds` / `idleRenewMaxSeconds` → `sessions.setIdleLimits(close, renew)`，会话开着时按新空闲时长重排自动注销，`0` 关闭这条兜底；`browserPath` / `browserDriver` → `sessions.setBrowserConfig(path, driver)`；`passwordMode` / `passwordEnvVar` → `sessions.setCredential(mode, envVar)`；`keepSessionWhenClosed` / `takeOverForeignChildSession` → `sessions.setSessionPolicy(keep, takeOver)`。后三个入口都清 `#readiness`，下一次操作重新检查。
6. **请求尺寸与实际尺寸分开。** `#desktopRequest` 是配置要的尺寸（0 = 跟随控制台），`#desktop` 是会话服务回报的实际尺寸。`browserLaunchArgs` 读前者。
7. **成对字段一次点击写两条 op。** 出流尺寸与桌面尺寸各把宽高拼成 `宽x高` 当选择键（如 `1280x720`），选中时连调两次 `edit`；`overridden` 取两字段或；恢复默认连调两次 `resetField`。预设之外可以直接填宽高，只填一边时按另一边的默认补齐（出流 1280×720，桌面 1280×800）。填回字段默认值等同 unset，选择器才显示成「原生 / 跟随控制台」。
8. **一次性调整不落盘。** `POST /stream`、`POST /display` 改的是运行中的会话，不动 profile；设置页是唯一的持久化入口，面板不再提供这些控件。
9. **基础与高级分两个 tab。** 「基础」第一项是桌面模式，下面按「画面」「观看」「桌面」「会话时长」分组；窗口模式下「观看」分组整体隐藏。「高级」放浏览器、子会话策略与凭据。tab 用 `role="tablist"` / `role="tab"` / `role="tabpanel"`，支持左右方向键与 Home / End。
10. **客户端用宿主自带的表单组件。** `require("@deepseek-ai/dsh-client-ui-primitives")` 的 `SettingsForm` / `SettingsFormModel` / `SegmentedControl`；`package.json` 的 `dsh.client.inject` 声明 locale、ui-settings、ui-plugin-manager，保证对方 factory 先到。
11. **保存按最新 revision 提交。** `SettingsFormModel` 用暂存时的 revision，volatile 值生效后宿主可能再涨一次，导致下一次保存误报冲突；`createSettingsController` 用 `revisionSafeScope` 包一层，提交前换最新 revision，失败且 revision 变了再重试一次。不要绕过这层直接调 `scope.mutate`。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| 设置菜单里没有 PCWork 分区 | `whileServed` 还没回调：宿主没服务 `pcwork` 命名空间（字段漏了 volatile，或条目 id 不是 `pcwork`） |
| 页面在，选项改不了 | 该键被更高优先级的来源覆盖，settings 拒绝写入；看 `form` 的 `writable` |
| 保存后运行中没变 | 字段不是 volatile，宿主没发 `loader/volatile-update`；或监听里没更新 `applied` |
| 保存后流没重启 | 会话关着；值已记下，下次打开采用 |
| 保存后空闲时长没变 | 监听里漏了 `setIdleLimits`，或字段不是 volatile |
| 保存后浏览器仍用旧路径 | 监听里漏了 `setBrowserConfig`，或字段不是 volatile |
| 保存桌面模式后仍开浏览器接管画面 | 监听里漏了 `setPreviewMode`，或面板没按 `state.previewMode` 选入口 |
| 保存凭据后仍用旧密码 | 监听里漏了 `setCredential`，或 `#readiness` 没清 |

## 不做

设置页不露 `streamBitrate`、`previewCapture`、`previewRoute`、目录与工具开关：改这些仍要改 profile 配置并重启宿主。
