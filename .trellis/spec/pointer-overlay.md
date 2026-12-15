# Agent 指针覆盖层

适用范围：`native/common/PointerOverlay.cs`、`native/common/PointerTheme.cs`、helper 与主桌面 broker 的接入、`assets/agent-pointer/` 资源。结论日期 2026-12-12。

## 硬规则

1. **只做展示，不改输入链。** 覆盖层不注入输入、不参与控制权判定，也不改变 `preempted`、`awaiting_user`、租约和交接规则。Agent 的动作链维持现状，用户鼠标和 Agent 指针在视觉上可以同时出现。

2. **独立桌面用 helper 内的覆盖层，不走观看端协议。** 覆盖层是子会话里的 layered、置顶、点击穿透窗口，由 WGC 显示器采集带进预览流。不要打开 `IsCursorCaptureEnabled`，不要改 `stream.ws`、WebRTC、WebCodecs 或各观看端的渲染路径。

3. **用户接管时冻结淡出，不跟随用户光标。** host 把控制方同步给 helper：`user` 时覆盖层停在 Agent 最后的位置并按整体透明度淡出，`agent` 时恢复跟随当前系统光标。用户操作期间 `NotePointerInput` 不得更新覆盖层位置。

4. **主桌面只画标记，不替换系统光标。** 标记以动作坐标或前台档的真实光标为锚点，画在真实光标周围；不调用 `SetSystemCursor`、`SetCursor` 或 `ShowCursor` 改系统光标。用户真实键鼠到达时标记冻结淡出，输入链仍按「人永远赢」执行。UIA 动作拿不到坐标时不画标记。

5. **快照里不出现覆盖层。** helper 的 BitBlt 抓帧前后同步收起/恢复覆盖层。`sidecar` 的 `PrintWindow` 兜底路径属于已知缺口，排障时先确认快照里是否带指针。

6. **资源按固定契约加载。** `assets/agent-pointer/` 放八张透明 PNG：`agent-idle`、`agent-drag`、`agent-busy`、`marker-idle`、`marker-drag`、`marker-busy`，加两张柔光层 `agent-idle-glow`、`marker-idle-glow`。本体画布 Agent 64×64 逻辑像素、热点在 25% 宽高；marker 96×96、热点在正中心；交付 4 倍尺寸。覆盖层窗口比本体每边多 40 逻辑像素的柔光边距（Agent 144、marker 176），柔光层画的就是整个窗口，光心落在窗口内的热点处（Agent 0.3889、marker 0.5），半径取到最近边界、边界处 alpha 归零。本体图里不再烤光晕。资源缺失时代码画中性占位图，缺柔光层时只画静态本体。构建脚本按文件名嵌入 helper 与 desktop。`agent-busy.apng` 只作为动效源，helper 的 Agent 指针忙状态保持静态。`marker-busy.apng` 由 `scripts/pointer-frames.mjs` 抽成帧 PNG，只嵌进 desktop，仅供主桌面标记按 60ms 本地循环；预览流不播放忙状态动效。

7. **不承诺两个可独立点击的系统指针。** Windows 一个桌面只有一个系统光标；覆盖层是视觉标记，第二个能点击任意应用的鼠标指针需要应用自身支持笔或触控。主桌面前台档仍会移动用户的光标。

8. **DPI 与多显示器按物理像素处理。** 两个原生进程都按每显示器 DPI 感知启动；覆盖层按光标所在显示器的 DPI 缩放，热点随尺寸等比缩放，窗口保持置顶、不抢焦点、不吃点击。

9. **动效只发生在覆盖层内部。** 定时器按经过时间算出三件事：按下 75ms 收到 0.84 倍、松开 170ms 回弹带过冲；点击涟漪 680ms 扩散到 21 逻辑像素（marker 按画布比例放大）；Agent 空闲时柔光层按 ±3.5%、2.73s 周期呼吸。动效只改绘制，不改位置、不改输入投递时机，也不参与控制权判定。

## 判读

| 现象 | 先查 |
| --- | --- |
| 预览里看不到 Agent 指针 | helper 是否启动覆盖层、`info.pointer.visible`、WGC 是否抓到窗口、`control` 是否被设成 `user` |
| 用户动鼠标时 Agent 指针跟着跑 | `NotePointerInput` 是否在 `control=user` 或 `ghost` 时更新了位置 |
| 覆盖层挡住点击或抢焦点 | 窗口样式是否丢了 `WS_EX_TRANSPARENT`、`WS_EX_NOACTIVATE`、`WS_EX_LAYERED` |
| 快照里出现蓝色圆环 | helper 的 `SuspendForShot` 是否执行，或是否走了侧车兜底 |
| 主桌面看不到标记 | 动作是否带坐标、`mainDesktopHud` 是否关闭、broker 是否 High/Medium 两份各起了一个覆盖层 |
| 指针没有呼吸或按下不变形 | 柔光层是否嵌进二进制（`PointerTheme.HasGlow`）、`Tick` 是否停在 `suspended`、定时器是否还在跑 |
