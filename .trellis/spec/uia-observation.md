# UIA 观测与动作

`pcwork_ui` 的树、引用、增量与动作回包共用这套边界。改 `native/helper/Helper.cs`、`lib/session.js`、`lib/action-bus.js` 或树渲染前先读这里。

## 引用

- token 形如 `<snapshotId>:<节点序号>`，只在产出它的 helper 进程与那 4 份保留快照内有效。
- 新树不主动作废旧 token：`ui_steps` 里常见先 tree 再 click。动作前校验失效，回 `mode: "stale_ref"`；元素不可见回 `mode: "offscreen"`。
- 语义动作成功但无法证明时 `delivery: "delivered_unverified"`，不冒充 `delivered_verified`。只有 `ui_set_value` 回读一致才给 `delivered_verified`。

## 树

- `count` 是本次访问到的节点数，`matched` 是匹配数，`emitted` 是实际输出的行数。`query` 在遍历时过滤，预算只计匹配节点。
- `cut: true` 与 `cc` 标在还能下钻的最近匹配祖先上，最多 32 个。`complete=false` 表示存在截断、时间预算用尽或可下钻点。
- 子元素读取抛错或时间预算耗尽导致子列表没读完时，在最近已收集的父节点标 `inc: true`（必要时同时给 `cut`/`cc`），回包恒带 `hasUnreadableElements` 布尔字段，此时 `complete=false`，文本行尾追加 `[子项未读全]`。模型不得因部分树缺少某行就断言该控件不存在。
- `root: "<token>"` 从该节点遍历子树；锚点失效时退回整窗并置 `degraded=true`，下钻不能比全量更不可靠。
- `since` 只对同窗口、同 `root`/`query`/`depth`/`maxNodes`/`includeOffscreen` 的连续读取生效；不匹配时回全量并在 `sinceStatus` 说明 `full:query`、`full:no_base` 或 `full:scope_changed`。行号只在同一次读内有效。
- `hasUnreadableElements: true` 的部分树不写入 `since` 历史；当前读取为部分树且基线匹配时直接回全量并置 `sinceStatus: "full:unreadable"`，不做节点删除差集。
- 不可见节点（`IsOffscreen` 或 `-2147483648` 哨兵矩形）默认过滤，回包用 `filteredOffscreen` 计数；`includeOffscreen: true` 时保留并标 `off: true`。节点序号仍按完整树分配，token 不因过滤而漂移。
- 节点摘要带 `ck`（Toggle，`"mixed"` 为不确定）、`sel`（SelectionItem）、`exp`（ExpandCollapse）与 `rv`（RangeValue），并进入 `nodeSignature` 与 `since` 比较。

## 动作

- `click`、`dblclick`、`focus`、`select` 是四个独立语义；`click` 不再用 `ExpandCollapse` 兜底。
- `expand` / `collapse`（`ExpandCollapsePattern`，幂等，不因重复调用翻转状态）、`scrollIntoView`（`ScrollItemPattern.ScrollIntoView()`）、`restore`（`WindowPattern.SetWindowVisualState(Normal)` 或 `ShowWindow(hwnd, SW_SHOWNOACTIVATE)`，恢复最小化窗口但不抢前台）与四种 click 类手势共用 `ui_click` 命令（`gesture` 区分）；`pcwork_ui` 对这四个 action 传 `gesture`，独立桌面走 helper，主桌面走 broker `automation` 档对应方法。这四个新手势豁免动作前的 `offscreen` 直接拒绝；除 `expand` 在可见矩形上允许像素点击兜底外，其余三个不做盲目像素点击，缺模式回 `mode: "unavailable"`（`no_*` 前缀 `problem`）。四者 `escalation` 优先建议 `readback` 而非 `pixel`，避免二次点击翻转状态。
- 像素回退用动作前重读的矩形，不用建树时的矩形。
- 动作后用 `effect` 回答有没有可见变化：`changed`、`no_change`、`unknown`。在 `uiEffectWaitMs`（默认 500ms）内轮询同窗口的树；菜单、对话框、页面切换异步落地时等它出现再判。树读不出来（动作把窗口关了）算 `changed`。空 diff 不改 `delivery`。
- `surfaces` 只报动作后新出现、同进程、可见的顶层窗口；`kind` 为 `menu`、`dialog` 或 `window`。helper 动作后会再等约 100ms 复查，捕获异步创建的对话框/菜单。
- `get` 在 `patterns` 之外给元素状态：`checked`（Toggle On/Off；Indeterminate 给 `toggleState: "indeterminate"`）、`selected`、`expanded` 与 `rangeValue`。

## 回包

- `delivery` 与 `retry` 是一对：`not_delivered` 才 `safe`；成功一律 `unsafe`；超时或未知错误 `unknown`。
- 读类命令（`probe`、`tree`、`get`、`wait`）不带 `delivery`，重放安全性由 `replaySafe` 表达。
- 字段只增不改；`replaySafe`、`mode`、`detail` 的原语义不动。

## 不做

- token 硬失效：会打断同一次 `ui_steps` 里的 tree→click。
- `CacheRequest` 子树缓存：实测 Notepad 只回 10 个元素（应为 61），`CachedParent` 在未缓存属性上抛异常，当前实现不采用。

## 验收

- 单测：`test/ui-render.test.js`、`test/action-bus.test.js`、`test/metrics.test.js`、`test/session-status.test.js`（includeOffscreen、状态签名、effect 轮询）。
- 真机：`npm run test:live`，覆盖截断下钻、`since` 增量、`stale_ref`、`surfaces` 与 `effect`；两次运行间隔不少于 60 秒。
