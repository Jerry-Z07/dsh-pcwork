# Spec

durable contracts：短、可执行；放「下次必须遵守的边界」。

| Spec | 内容 | 何时读 |
| --- | --- | --- |
| [child-session.md](./child-session.md) | 子会话建立的硬规则（Medium-only、必须经启动器服务投递、映像目录 Low 标签、名额只有重启能清、长命令不占连接、投递失败可补投）与判读表 | 改 sidecar / session / launcher / helper 投递，或排查 `session_unavailable` 之前 |
| [first-run.md](./first-run.md) | 首次启用的四项前置检查、安装与凭据只走面板、启动器从包内复制到 `%TEMP%` 提权、2055 的含义 | 改 `readiness` / `setup` / `setup-install` / `/install` `/credential` 端点，或排查装完打不开独立桌面时 |
| [main-desktop-grants.md](./main-desktop-grants.md) | 子代理动主桌面的临时令牌：签发点、绑定项、守卫位置、退款与不覆盖的路径 | 新增接主桌面的工具、改 `guardMain` 或令牌绑定时 |
| [browser-handoff.md](./browser-handoff.md) | 请求协助的通用契约：阻塞式请求与完成/跳过语义、票据与鉴权、画面协议、两套适配器（浏览器 / 整块桌面）、统一画面设计与归属门 | 改 `pcwork_browser` 的 handoff、`pcwork_handoff`、请求协助卡片与标签页、观看端、帧源与输入汇时 |
| [desktop-skill.md](./desktop-skill.md) | 桌面决策手册：技能名与目录描述上限、回执的两个来源、只拦开桌面、注册失败时闸门必须关闭、正文按工具开关裁剪、系统提示与手册的分界、官方 CUA 可用时的主桌面归属 | 改 `lib/skill.js`、`lib/system-prompt.js`、`lib/cua.js`、技能描述或正文，或给别的工具加 `skillGate.guard` 之前 |
| [pointer-overlay.md](./pointer-overlay.md) | Agent 指针覆盖层：只做展示、不改输入链、用户接管冻结淡出、主桌面只画标记、快照抑制、资源契约与单光标边界 | 改 `PointerOverlay.cs`、`PointerTheme.cs`、helper 或主桌面 broker 的指针展示、`assets/agent-pointer/` 资源之前 |
| [streaming.md](./streaming.md) | 预览流与 WebRTC：帧格式、探测过滤、按显示器选适配器、观看端与关键帧、同票替换、失败回退、客户端绝对 ws 地址、桌面端镜像端口 | 改 `lib/stream.js`、`lib/stream-probe.js`、`lib/webrtc.js`、`lib/mirror.js`、预览页、接管页播放或 `native/encode/stream_server.cpp` 之前 |
| [plugin-settings.md](./plugin-settings.md) | 设置页的槽位与命名空间、volatile 字段的读写、流与桌面尺寸的应用入口、画中画与空闲时长的入口、成对字段提交 | 改设置页、出流/传输/桌面/画中画/空闲字段，或给插件再接一张配置页时 |
| [terminology.md](./terminology.md) | 界面与文档用词：角色、桌面资源、工具动作、固定文案、状态原因码与必须保留的代码标识 | 改任何用户可见文案、工具描述、README 或错误消息之前 |
| [content-policy.md](./content-policy.md) | 内容范围：只描述本项目自身的行为、接口与平台约束；不写无关产品名称、功能对比与宣传性描述 | 写文档、注释、提交信息，或新增文件名、变量名、环境变量之前 |
| [maintainer-gate.md](./maintainer-gate.md) | 提交闸门：文档、UI/UX、注释的硬标准，自动检查，停止条件与交付证据 | 改任何用户可见文案、文档、注释、交互，或判断一次改动能否交付之前 |
| [release.md](./release.md) | 版本号来源、两份同源的发版文本与条目规则、tag 打在 `main` 上的发版流程、发布流水线与失败处理 | 改版本号、写 CHANGELOG 或 release note、打 tag、改 `release.yml` 之前 |
| [tool-envelope.md](./tool-envelope.md) | 工具回包的硬规则：不带 `undefined` 键、render 先说失败原因、失败信封也过 schema、被闸门拦下不写埋点 | 新增或修改任何 `pcwork_*` 工具的 output / render / 埋点之前 |
| [uia-observation.md](./uia-observation.md) | UIA 引用生命周期、cut 与 root 下钻、since 增量、delivery 与 effect 映射、surfaces 与回包边界 | 改树遍历、树渲染、`pcwork_ui` 动作回包或 `pcwork_ui_steps` 之前 |