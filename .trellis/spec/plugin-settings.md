# 插件设置页契约

适用范围：改 `lib/client.js` 的设置页、九个出流/传输/桌面/预览比例/画中画字段，或给插件再接一张配置页。
证据：`npm run test:unit` 579 项；宿主 Config 投影与客户端 `plugins.bundle.config` 占用在运行中的 GUI 上核对过。

## 硬规则

1. **页面挂在组合包条目下。** 注册 `plugins.bundle.config`，`key` 用组合包包名 `dsh-pcwork`。条目页拿不到 `form`，页面自己调 `ctx.configForms.get("pcwork")`；`plugins.row.config` 是单行页面用的，key 为 `<包名>#<行 id>`，这里不用。
2. **命名空间是 profile 条目 id。** 值是 `pcwork`，不是包名。注册包在 `ctx.configForms.whileServed(["pcwork"], …)` 里，宿主不服务这个命名空间时整页撤下。
3. **只有 volatile Config 字段进表单。** 九个键 `streamCodec` / `streamTransport` / `streamFps` / `streamWidth` / `streamHeight` / `desktopWidth` / `desktopHeight` / `previewAspect` / `pipMode` 带 `.volatile()`；`streamBitrate` 是普通字段，设置页不露它。读值走 `readConfigField(config, key)`：volatile 字段是 `.get()` 的引用，直接取属性拿到的是引用本身。
4. **宿主监听要比对上次应用值。** `apply` 里的 `applied` 记这九项；`loader/volatile-update` 回调重读 `resolveOptions(config)`，与 `applied` 有差才动作。等值更新也发事件，不比就会重复重启流进程。
5. **流参数、传输偏好、桌面尺寸、预览比例与画中画各走一个入口。** 流四项 → `sessions.setStream({ codec, fps, width, height })`；传输偏好 → `sessions.setStreamTransport(mode)`，只影响新开的预览连接，已连上的要重开预览才换；桌面两项 → `sessions.applyDesktopSize(w, h)`，后者在会话关着时只记下默认值，`0×0`（跟随控制台）要重开会话才成立；`previewAspect` → `sessions.setPreviewAspect(aspect)`，只改预览页外框比例，不重启编码，已经打开的预览页要重新打开才换形；`pipMode` → `sessions.setPipMode(mode)`，只改下一次 `/watch` 的判断，已经显示出来的浮窗不动。
6. **请求尺寸与实际尺寸分开。** `#desktopRequest` 是配置要的尺寸（0 = 跟随控制台），`#desktop` 是会话服务回报的实际尺寸。`browserLaunchArgs` 读前者；读后者会让「从具体尺寸切回跟随控制台」之后浏览器窗口仍按旧尺寸开。
7. **成对字段一次点击写两条 op。** 出流尺寸与桌面尺寸各把宽高拼成 `宽x高` 当选择键（如 `1280x720`），选中时连调两次 `edit`；`overridden` 取两字段或；恢复默认连调两次 `resetField`。预设之外可以直接填宽高，只填一边时按另一边的默认补齐（出流 1280×720，桌面 1280×800），否则 0 会被当成「原生 / 跟随控制台」。填回字段默认值等同 unset（`parse` 返回 `{kind:"clear"}`），选择器才显示成「原生 / 跟随控制台」。
8. **一次性调整不落盘。** `POST /stream`、`POST /display` 改的是运行中的会话，不动 profile；设置页是唯一的持久化入口，面板不再提供这些控件。
9. **客户端用宿主自带的表单组件。** `require("@deepseek-ai/dsh-client-ui-primitives")` 的 `SettingsForm` / `SettingsFormModel` / `SegmentedControl`；`package.json` 的 `dsh.client.inject` 声明 locale、ui-settings、ui-plugin-manager，保证对方 factory 先到。

## 症状 → 判读

| 观察 | 含义 |
| --- | --- |
| 插件页里没有配置区 | `whileServed` 还没回调：宿主没服务 `pcwork` 命名空间（字段漏了 volatile，或条目 id 不是 `pcwork`） |
| 页面在，选项改不了 | 该键被更高优先级的来源覆盖，settings 拒绝写入；看 `form` 的 `writable` |
| 保存后运行中没变 | 字段不是 volatile，宿主没发 `loader/volatile-update`；或监听里没更新 `applied` |
| 保存后流没重启 | 会话关着；值已记下，下次打开采用 |

## 不做

设置页不露 `streamBitrate`、路径、凭据、工具开关：改这些仍要改 profile 配置并重启宿主。