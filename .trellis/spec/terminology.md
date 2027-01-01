# PCWork 术语表

界面文案、工具说明、README 和错误消息的统一用词依据。代码标识符、接口字段和错误码不改。

## 总则

一个概念只用一个词。本表左列是唯一写法，右列列出的旧写法在后续改动中逐步清掉。

代码里指用户本人动手的标识符一律用 user：`waitUser`、`waitForUserClick`、`UserWatch`、`LastUserMs`、`WaitForUser`。

## 1. 角色与身份

| 统一用词 | 英文 | 代码或接口 | 定义 | 不要用 |
| --- | --- | --- | --- | --- |
| PCWork | PCWork | `pcwork`、`dsh-pcwork` | 产品名。 | PC Work、PCWORK、pcwork 插件 |
| 用户 | user | `user` | 使用 PCWork 的用户。叙述写「用户」，直接界面可写「你」。以「人」作主语时写「用户」；「人机验证」「人机接力」「本人」是固定词，不改。 | 使用者、操作者 |
| Agent | agent | `agent` | 调用工具、执行任务的模型实例，不翻译，正文统一写 Agent。 | AI、模型、机器人、智能体 |
| 子代理 | subagent | `subagent` | 主 Agent 派生的下级 Agent。 | 子 Agent、子智能体、子代理程序 |
| 主 Agent | lead agent | `lead` | 负责派发子任务、签发主桌面授权的 Agent。 | 主代理、主智能体 |
| 当前 Agent | current agent | `this.#owner` | 正持有或操作这块独立桌面的 Agent。 | 你（在可能指代不清的叙述里） |

## 2. 桌面与资源

| 统一用词 | 英文 | 代码或接口 | 定义 | 不要用 |
| --- | --- | --- | --- | --- |
| 独立桌面 | dedicated desktop | `desktop: "virtual"` | PCWork 启动的 Windows 子会话及其桌面环境，包含独立剪贴板；浏览器可独立运行或通过扩展复用用户浏览器。 | 虚拟桌面、子桌面、沙箱桌面、云桌面 |
| 主桌面 | main desktop | `desktop: "main"` | 用户自己登录并正在使用的 Windows 桌面。 | 用户桌面、本机桌面、主屏 |
| Windows 子会话 | Windows child session | `child session` | 支撑独立桌面的 Windows 会话对象。技术文档首次出现写全称，后文可写「会话」。 | 子桌面、虚拟会话 |
| 会话 | session | `session` | Windows 子会话的简称，也是 `pcwork_session` 管理的对象。Agent 与用户的对话写「对话」，不要写「会话」。 | 对话（指桌面会话时） |
| 桌面服务 | desktop service | `helper`、`pcwork-helper.exe` | 运行在独立桌面里的常驻程序，负责截取画面、输入和启动进程。用户界面写「桌面服务」，技术文档可写 `helper`。 | helper、助手、服务端 |
| 启动器服务 | launcher service | `launcher`、`pcwork-launch.exe` | 装在本机的 Windows 服务，负责把进程投递进 Windows 子会话。用户界面写「启动器服务」，安装与更新的按钮写「安装并开启」「更新启动器」。 | 侧车、launcher（面向用户时） |
| 会话服务 | session service | `sidecar`、`pcwork-sidecar.exe` | 创建并维持 Windows 子会话的宿主侧程序。只在技术文档使用。 | 侧车、sidecar（面向用户时） |
| 宿主 | host | `host` | 运行 DSH 与 PCWork 插件的本机进程和机器。面向用户写 PCWork，技术文档写宿主。 | 服务端、主机 |
| 状态牌 | status badge | `Badge.cs`、`PcworkBadgeWindow` | 独立桌面右上角的常驻状态牌，显示归属、已开时长、自动关闭倒计时、等待用户数和关闭入口。 | 徽章、角标、状态窗、悬浮窗 |
| 操作提示 | action overlay | `Hud.cs`、`PcworkHudWindow` | Agent 操作主桌面时显示的置顶提示层，包含动作计数和「继续」「收工」按钮。 | HUD、浮动条、操作牌 |
| Agent 指针 | agent pointer | `PointerOverlay.cs`、`PcworkPointerOverlay` | 独立桌面预览里显示 Agent 鼠标位置的覆盖层，用户接管时冻结淡出。 | 代理光标、虚拟鼠标、第二鼠标 |
| 操作标记 | action marker | `PointerVariant.Marker` | 主桌面操作时围绕真实光标或动作点的环形标记，只做展示，不替换系统光标。 | 代理鼠标、第二光标、鼠标皮肤 |
| 指针主题 | pointer theme | `PointerTheme.cs`、`assets/agent-pointer` | Agent 指针与操作标记使用的图形资源，包含 idle、drag、busy 三态。 | 鼠标皮肤、光标皮肤、光标包 |
| 名额 | slot | `slot*` 配置与状态字段 | 一个 Windows 子会话的独占名额，全局同时只有一个。 | 槽位、位置、配额 |
| 租约 | lease | `lease` | 某个 Agent 对一块桌面的独占使用权。 | 授权、锁、占用权 |
| 主桌面授权 | main desktop grant | `pcwork_grant`、`grantToken` | 用户允许子代理在主桌面上执行一组动作的临时许可。面向用户写「主桌面授权」。 | 主桌面租约、令牌（面向用户时） |
| 令牌 | token | `grantToken` | 主桌面授权的技术凭证。只用于 Agent 提示、工具参数和技术文档。 | 授权码、密钥 |
| 等待队列 | queue | `queue` | 等待使用独立桌面的会话列表。界面字段写「等待队列」，句中可用「排队」。 | 队列（界面字段） |
| 请求协助 | request assistance | `handoff`、`pcwork_handoff` | Agent 请用户完成登录、验证码或桌面操作；用户点「操作完成」或「跳过」后调用直接返回。 | 请用户接管、转人工、发接管链接 |
| 操作完成 | complete | `done` | 用户表示已经做完；浏览器请求完成后重新探测页面。 | 交还、提交、确定 |
| 跳过 | skip | `skip` | 用户表示不做这次协助；Agent 不要重复请求。 | 取消、拒绝、稍后 |

## 3. 动作与工具

| 统一用词 | 英文 | 代码或接口 | 定义 | 不要用 |
| --- | --- | --- | --- | --- |
| 打开独立桌面 | open desktop | `pcwork_session open` | 创建并连接一块独立桌面。按钮写「打开独立桌面」。 | 打开会话、开启桌面 |
| 关闭独立桌面 | close desktop | `pcwork_session close` | 断开并注销独立桌面，释放名额。按钮写「关闭独立桌面」，确认标题写「关闭独立桌面？」。 | 关闭会话、关桌面 |
| 查看状态 | status | `pcwork_session status` | 只读查询当前状态，不改变桌面。 | 状态查询、查询状态 |
| 调整桌面尺寸 | resize | `pcwork_session resize` | 修改独立桌面的分辨率。 | 改分辨率、缩放桌面 |
| 截取画面 | capture screen | `pcwork_snapshot` | 保存当前画面，返回文件位置、尺寸和观测 ID。按钮写「截取画面」，进行中写「截取中…」。 | 抓快照、截图、截屏 |
| 键鼠输入 | input | `pcwork_input` | 在独立桌面里移动、点击、拖动、输入文本或按键。 | 操作、模拟操作 |
| 等待用户 | wait for user | `pcwork_wait` | 把主桌面交回用户，等待用户点「继续」或「收工」。 | 等人、等待接手 |
| 执行命令 | run command | `pcwork_exec` | 在独立桌面里执行一条命令行。 | 运行脚本、exec（面向用户时） |
| 打开浏览器 | open browser | `pcwork_browser open` | 在浏览器插件通道打开本会话的标签组，或在指定桌面启动独立 Chromium。 | 起浏览器、开浏览器 |
| 请求协助 | request assistance | `pcwork_browser handoff`、`pcwork_handoff` | 发起请求协助并阻塞等待用户点「操作完成」或「跳过」。 | 请用户接管、转人工、发接管链接 |
| 用户完成后继续 | continue after assist | 阻塞调用返回 | 调用返回后 Agent 重新观测并继续；不再有单独的恢复调用。 | resume、恢复、继续执行（含义不清时） |
| 扫描窗口 | probe | `pcwork_ui probe` | 枚举顶层窗口，返回每个窗口的能力摘要。 | 探测、探针 |
| 读取界面树 | read UI tree | `pcwork_ui tree` | 读取指定窗口的元素树和元素 token。 | 抓树、读树 |
| 点击元素 | click element | `pcwork_ui click` | 按元素 token 点击。 | 点按钮、点击控件 |
| 填写元素 | set value | `pcwork_ui set` | 按元素 token 写入值。 | 输入值、填写控件 |
| 执行步骤 | run steps | `pcwork_ui_steps` | 按顺序执行一组界面步骤，支持断言和重试。 | 批量操作、批量点击 |
| 任务级委托 | task delegation | `pcwork_task` | 把一段多轮桌面操作交给任务级委托管理。 | 委托任务、任务模式、任务代理 |
| 签发主桌面授权 | mint grant | `pcwork_grant mint` | 询问用户并签发一张主桌面授权。 | 生成令牌、申请授权 |
| 查看主桌面授权 | list grants | `pcwork_grant list` | 列出当前有效的授权与常允许范围。 | 查看令牌 |
| 撤销主桌面授权 | revoke grant | `pcwork_grant revoke` | 立即作废一张主桌面授权，或撤掉某个子代理名下的全部授权。 | 取消授权、删除令牌 |
| 收回「记住」的表态 | forget grant | `pcwork_grant forget` | 收回某个子代理「记住」的表态，已签发的令牌不动。 | 清空记住、删除常允许 |
| 通道建议 | channel recommendation | `pcwork_route` | 给出完成任务可用的操作通道及推荐顺序。 | 路由建议、方案建议 |
| 预览 | preview | `pcwork_preview` | 返回只读实时预览地址。 | 监控、直播、投屏 |

## 4. 界面部件与固定文案

| 位置 | 统一用词 | 不要用 |
| --- | --- | --- |
| 产品标题 | PCWork 独立桌面 | PCWork 虚拟桌面、PCWork 桌面 |
| 面板内标题 | 不设，名称由 Tab 承担 | 独立桌面、独立桌面面板 |
| 侧栏面板 | 侧栏面板 | 面板、控制台 |
| Tab 标题 | PCWork | PCWork 面板 |
| Tab 说明 | 独立桌面：预览与输入控制 | 独立桌面：实时画面与输入控制 |
| 设置页 | 设置页 | 配置页、设置面板 |
| 预览页 | 预览页 | 监控页、直播页 |
| 预览页：标题 | PCWork 预览 | PCWork 实时预览、PCWork 监控 |
| 画中画 | 画中画 | 浮窗、悬浮窗 |
| 空态标题 | 独立桌面 | 虚拟桌面、桌面会话 |
| 不可用状态 | 当前系统不支持 | 目前不可用 |
| 打开按钮 | 打开独立桌面 / 打开中… | 打开会话、开启 |
| 关闭按钮 | 关闭独立桌面 / 关闭中… | 关闭会话、关闭 |
| 截取按钮 | 截取画面 / 截取中… | 抓快照、截图、抓取中… |
| 重试按钮 | 重试预览 | 重试画面 |
| 安装确认框：标题 | 安装启动器服务 / 更新启动器服务 | 安装独立桌面服务、更新独立桌面服务 |
| 安装确认框：按钮 | 安装并开启 / 更新启动器 | 继续 |
| 状态字段：会话 | 会话 | 会话号（可作为说明） |
| 状态字段：帧率 | 帧率 | FPS |
| 状态字段：累计帧 | 累计帧 | 总帧数 |
| 状态字段：分辨率 | 分辨率 | 画面、尺寸 |
| 状态字段：编码 | 编码 | 编码器、Codec |
| 状态字段：等待队列 | 等待队列 | 排队、队列 |
| 状态字段：桌面服务 | 桌面服务 | helper、助手 |
| 状态字段：当前窗口 | 当前窗口 | 前台窗口、焦点窗口 |
| 授权卡：标题 | 主桌面授权 | 主桌面授权卡 |
| 授权卡：问题 | 允许子代理 {名称} 使用主桌面吗？ | 允许子代理使用主桌面吗（无名称） |
| 授权卡：按钮 | 允许一次、拒绝、本会话内始终允许、本会话内始终拒绝（后两条勾「记住」时用；本会话指 Agent 与用户的对话） | 允许一次租约、本次会话内总是允许、拒绝 |
| 设置页：画面编码 | 画面编码 | 出流编码、编码器 |
| 设置页：预览传输 | 预览传输 | 传输方式、连接方式 |
| 设置页：帧率 | 帧率 | 出流帧率、FPS |
| 设置页：画面尺寸 | 画面尺寸 | 出流尺寸、输出尺寸 |
| 设置页：桌面尺寸 | 桌面尺寸 | 分辨率 |
| 设置页：预览比例 | 预览比例 | 预览画面比例、屏幕比例 |
| 设置页：预览比例选项 | 跟随桌面 / 16:9 / 16:10 / 4:3 / 21:9 | 自动、原始比例 |
| 设置页：宽高输入 | 宽 / 高 | 宽度、高度 |
| 设置页：自动 | 自动 | 自动选择（选项里只写「自动」） |
| 设置页：原始尺寸 | 原始尺寸 | 原生、不缩放 |
| 设置页：跟随主显示器 | 跟随主显示器 | 跟随控制台 |
| 设置页：桌面模式 | 桌面模式 / 窗口模式 / 网页模式 | 观看方式、接管方式、观看模式 |
| 设置页：分组 | 观看 / 画面 / 独立桌面 / 启动器服务 / 凭据 / 浏览器 / 主桌面与响应 | 常用设置、基础设置 |
| 设置页：画中画 | 画中画 / 自动 / 手动 | 画中画模式、浮窗 |
| 设置页：空闲自动关闭 | 空闲自动关闭（秒） | 空闲超时、自动注销 |
| 设置页：单次续期上限 | 单次续期上限（秒） | 续期时长、最大续期 |
| 设置页：强制关闭被占用的会话 | 强制关闭被占用的会话 | 强制接管被占用的会话 |
| 设置页：登录密码 | 登录密码 / 保存密码 | 密码框、凭据密码 |
| 设置页：保存 | 保存 / 保存中… / 保存失败，草稿已保留。 | 提交、存储 |
| 画中画：目标 | 独立桌面、主桌面浏览器、独立桌面浏览器 | 虚拟桌面、虚拟桌面浏览器 |
| 画中画：按钮 | 展开、收起、弹出、关闭 | 打开、收起窗口 |
| 画中画：对话标签 | 对话： | 会话： |
| 侧栏面板：显示画中画 | 显示画中画 | 打开画中画、显示预览 |
| 侧栏面板：打开接管窗口 | 打开接管窗口 | 打开观看端、打开客户端 |
| 原生观看端窗口 | 观看端窗口、窗口 | 客户端窗口、播放器 |
| 请求协助卡片 | 眉题「请求协助」；按钮「跳过」「操作完成」；窗口模式观看端未打开时主按钮是「打开接管窗口」 | 请求用户协助、提交、稍后 |
| 请求协助标签页 | Tab 标题「请求协助」；页面标题「请求协助」 | 接管页、观看页、远程页 |
| 请求协助提示条 | 标题 + 「操作完成」（手动接管为「完成」）+ 关闭 | 交还桌面、接管浏览器、接管独立桌面（提示条标题） |
| 请求协助：状态 | 安全桌面（UAC）、已结束，可以关闭这个页面。；不再常驻显示连接状态 | 连接中…、已连接、操作中、已连接，等待画面 |
| 请求协助：图标按钮 | 悬停提示写「刷新画面」「粘贴」 | 刷新、提交 |
| 状态牌标题 | PCWork 独立桌面 | PCWork 虚拟桌面 |
| 状态牌：连接 | 正在连接 PCWork…、PCWork 已断开 | 正在连接宿主…、宿主离线 |
| 状态牌：关闭提示 | 可以点「关闭」关闭这块独立桌面 | 可以点「关闭」注销这块桌面 |
| 状态牌：关闭确认 | 关闭独立桌面？ | 确认关闭独立桌面？ |
| 状态牌：等待用户数 | N 个用户等待 | N 人等 |
| 操作提示标题 | PCWork 正在操作这块桌面 | PCWork 正在操作桌面 |
| 操作提示：动作额度 | 动作 N 次以内；操作鼠标或键盘就会交还给你 | 动作 N 次以内；动一下鼠标或键盘就还给你 |
| 操作提示：等待 | PCWork 请你接管 / PCWork 停手，等你接管 | 等待人工、请接手 |
| 操作提示：按钮 | 继续、收工 | 恢复、结束 |

## 5. 状态与原因码

原因码本身只用于代码、工具参数和技术文档，不翻译。用户可见的说明按右列写。

| 原因码 | 用户可见说明 |
| --- | --- |
| `ready` | 可以打开独立桌面 |
| `requires_child_session` | 需要先启用 Windows 子会话 |
| `requires_reboot` | 需要重启电脑后生效 |
| `occupied` | 独立桌面正被其他程序占用 |
| `unsupported` | 当前系统不支持 |
| `unknown` | 状态未知，请重试 |
| `stale` | 观测已过期，带新观测重试或重新截取 |
| `stale_snapshot` | 相对坐标参照的画面已更换，请重新截取 |
| `screenshot_required` | 相对坐标需要先截取画面 |
| `blocked` | 操作被阻止 |
| `needs_confirmation` | 需要用户确认 |
| `desktop_unsupported` | 当前桌面不支持这个操作 |
| `preempted` | 用户已接管 |
| `user_timeout` | 等待用户超时 |
| `token_rejected` | 主桌面授权无效 |
| `token_expired` | 主桌面授权已过期 |
| `token_exhausted` | 主桌面授权次数已用完 |
| `awaiting_user` | 等待用户接管 |
| `handoff_still_blocked` | 用户点了操作完成，但页面仍有障碍 |
| `handoff_cancelled` | 请求协助已取消 |
| `handoff_transport` | 请求协助连接断开 |
| `handoff_busy` | 同一桌面已有请求协助在进行 |
| `handoff_unsupported` | 目标桌面不支持请求协助 |
| `user_skipped` | 用户跳过了请求协助 |
| `platform_unsupported` | 当前系统不支持 |

## 6. 必须保留的代码标识

以下内容只作为技术标识出现，不翻译、不改成中文：

- 工具名：`pcwork_session`、`pcwork_snapshot`、`pcwork_input`、`pcwork_wait`、`pcwork_exec`、`pcwork_apps`、`pcwork_browser`、`pcwork_handoff`、`pcwork_ui`、`pcwork_ui_steps`、`pcwork_task`、`pcwork_grant`、`pcwork_route`、`pcwork_preview`、`pcwork_viewer`
- 工具参数与枚举：`desktop: "virtual"`、`desktop: "main"`、`action`、`observation`、`observationId`、`grantToken`、`forget`、`hwnd`、`lane`、`allowTakeover`、`allowElevate`、`keydown`、`keyup`、`mousedown`、`mouseup`、`held`
- 原因码：见第 5 节
- 配置键：`streamCodec`、`streamFps`、`streamWidth`、`streamHeight`、`desktopWidth`、`desktopHeight` 等
- 内部程序名：`helper`、`sidecar`、`broker`、`launcher`、`pcwork-helper.exe`、`pcwork-sidecar.exe`

技术文档首次解释这些标识时，可以写成「桌面服务（`helper`）」这种形式，后文按本表用中文名。
