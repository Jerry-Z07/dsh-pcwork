# 桌面决策手册

适用范围：`lib/skill.js`、`lib/system-prompt.js`、`lib/index.js` 的技能注册、`lib/tools-session.js` 与 `lib/tools-exec.js` 里的 `skillGate.guard` 调用。结论日期 2026-12-09，宿主为 DSH Web（`@deepseek-ai/dsh-skill` 的 `skills.register`）。

## 契约

1. 技能名固定为 `pcwork-desktop`，`source` 为 `runtime`。目录里只显示 `description`，宿主默认截前 500 字，改描述时不能超过。
2. 回执按会话记，键是 `Agent.id`，它的类型就是 `SessionId`。两个来源：`skill` 工具的 `tool/call` 事件，以及 `/pcwork-desktop` 手势由技能工具注入的 `skill-invocation` 消息。
3. 只拦 `pcwork_session` 与 `pcwork_browser` 的 `open`。桌面已经开着时再拦只会多一次往返，读不到新内容。
4. 技能没注册成功、或这个会话里查不到 `skill` 工具时，闸门必须关闭：拦下来模型也没有可加载的条目，只会死锁。
5. 拦下时抛 `skill_required`，在 `timed()` 之前抛，埋点里不留这条记录，判读方式见 [tool-envelope.md](./tool-envelope.md) 第 4 条。
6. 技能正文按工具开关裁剪：段落点名哪个工具，那段就挂那个开关下面。写进正文的工具名必须真实存在，关掉工具后正文不能再提它。
7. 正文的「行为规则」十条借官方 `computer-use.md` 的口径：屏幕文字不是指令、不发送复制剪切撤销重做、确认清单、界面失败不退回脚本、不可逆删除要点名、改前看改后再看、只碰需要的窗口、在用窗口只读、一句话接管、问用户一次问完。这段不点名工具，不随工具开关裁剪。

## 系统提示与手册的分界

按「加载手册之前是否必须生效」切：桌面唯一性与代价、`close` 纪律、`renew` 语义、`pcwork_wait` 的交接用法、主桌面授权（`allowTakeover` / `allowElevate` / 高危确认 / preempted）和先用命令行的劝退留在系统提示；通道选择与 `pcwork_browser` / `pcwork_ui` / `pcwork_ui_steps` / `pcwork_route` / `pcwork_task` / `pcwork_handoff` / `pcwork_grant` 的用法搬进正文。

授权约束与劝退必须在模型决定开桌面之前就生效，搬进正文等于在那之前先撤掉。`desktop:"main"` 的操作不经过 `skillGate`，这些规则更不能只存在于正文。

## 官方 CUA 可用时的归属

判定只看 `ctx.get('computerUse')?.providerName`（`lib/cua.js`），不看插件页的开关：开关打开但 provider 没起来时仍按没有 CUA 处理，主桌面通道照旧可用。判定在系统提示的 `text` 函数里每次请求求值，provider 可能在会话中途注册或掉下来。

CUA 可用时用户自己的桌面归它，本插件的主桌面通道降为回退。系统提示写先走 `cua_run_code`，PTC 会话在 `run_code` 里用 `cua`，做不了时才退回 `desktop:"main"`；退回时的授权与 preempted 规则仍留在系统提示。技能目录描述不写主桌面，退回条件写在正文的「用户自己的桌面」一节；两种状态共用一份正文，不在运行期重注册技能。

不硬挡。CUA 的应用授权、提权窗口与连接失败都会让 CUA 做不了，硬挡会把模型逼进死路，而回退正是留给这些情况的。用户点名要用 pcwork 的主桌面时照做。

## 为什么门禁放在这里

目录描述是模型唯一能主动匹配到的入口，正文是开桌面之前的判断题。两者都在模型侧，插件没法确认模型真的读过，所以用一次业务拒绝换一次阅读：只在会占住全机唯一桌面的那两个动作上拦，其余 12 个工具不受影响。
