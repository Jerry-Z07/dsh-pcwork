# 主桌面令牌

适用范围：任何改「子代理能不能动主桌面、能动到哪」的判定：新增接主桌面的工具、改 `guardMain`、改令牌绑定。
结论日期 2026-11-22，宿主审批策略为「从不询问」时实测：`userQuestions` 不受该策略影响，卡片照常推给用户。

## 硬规则

1. **令牌只能由主 Agent 在用户应答的卡片上签发。**
   `pcwork_grant action:"mint"` 内部调 `ctx.userQuestions.ask`，用户点「允许一次」或勾「记住」后选「本会话内始终允许」才 mint。
   不能改成「调用方不是子代理就签发」：那是把子代理自报换成主 Agent 自报，凭据还是自己开的。
   「本会话内始终允许」只在这一个进程里记得住：范围是签发时的子会话、桌面、动作集、窗口，次数与 TTL 取当时卡上的数
   （之后来要更大的额度，按当时那张卡封顶）。子会话收工或同范围令牌被撤销时一并清掉，进程重启即失效；
   不接受落盘、不跨会话。
   「本会话内始终拒绝」记在同一处，命中后直接回 `consent_denied`，不再问用户。
   DSH 0.3 起卡片用 `intent.remember = { approve, reject }` 承载这两条，旧的 `intent.always` 会让 `ask()` 抛 `BAD_INTENT`。

2. **签发前核对目标是本会话的子孙。**
   `ctx.subagents.listDescendants(leadSessionId)` 里找不到 `kind:"child"` 的行就回 `target_unknown`。
   `target` 接受 session id、名字与路径（`id` / `name` / `path` 任一相等即命中）；会话表只带 id 时
   再用 `subagents.resolveName` 解析一次。核对拿不到（服务不可用）时同样拒绝，不签给「大概是谁」。

3. **令牌绑死六项，任何一项不匹配都拒。**
   子会话 id、桌面、窗口 hwnd、动作集、次数上限、TTL。不做宽松匹配：窗口不符就回 `token_rejected`，
   不接受「反正坐标也点得到」。唯一例外是坐标动作不带 hwnd（`move`/`click`/`drag`），此时窗口归租约管。

4. **守卫只有一处，派发前再核一次。**
   `lib/tool-runtime.js` 的 `guardMain(request, exec)` 产出 `{ blocked?, ticket? }`；新增接主桌面的工具必须
   ①先调它并 `if (guard.blocked !== undefined) return guard.blocked`；②把 `permitOf(guard.ticket)` 交给
   `sessions.act`（单步）或 `runSteps` 的 `context.permit`（多步）；③动作结束后 `settle(guard.ticket, value)`。
   `act` 在静默期等完之后、真正派发之前调 `permit()`：等待期间令牌被撤销或过期就不派发。

5. **前置闸门拦下的调用不烧次数。**
   `stale` / `stale_snapshot` / `screenshot_required` / `blocked` / `needs_confirmation` / `preempted` /
`user_timeout` / `user_active` / `token_revoked` / `token_expired` 走退款；
   真正执行过但失败的调用照常计数。

6. **令牌不覆盖四类事。**
   `pcwork_wait` 的 handoff、`pcwork_browser`（主桌面实例、`handoff` 请求协助）、主桌面 `exec`
   与会话控制。前两类要用户看屏幕，第三类由 `lib/steps.js` 硬拒；令牌不是这些路径的旁路。

7. **被拒信封带 `consent`。**
   `{ target, desktop, actions, hwnd }` 是子代理该 `send_message` 给 lead 的原文，不靠自然语言转述。
   没有窗口时**不带** `hwnd` 这个键：DSH 的 lossless JSON 拒绝值为 `undefined` 的键，带上整条回包会变成
   `value is not lossless JSON`，子代理拿不到 `consent`（见 `tool-envelope.md`）。

8. **令牌只在内存，进程重启即全部失效。**
   不落盘、不做签名。令牌串会经过两个模型的上下文，所以保护来自「绑死 + 短 TTL + 次数上限」，不是保密。

9. **撤销可以按令牌，也可以按子代理。**
   `pcwork_grant action:"revoke"` 带 `token` 撤一张；带 `target` 撤这个子代理名下的全部令牌，并收回它
   「记住」的表态。`action:"forget"` 只收回「记住」的表态，令牌不动。被撤销的令牌串记在账上，
   再来用它回 `token_revoked`，与不认识的 `token_rejected` 分开。

## 判读

| 回包 | 含义 | 下一步 |
| --- | --- | --- |
| `desktop_unsupported` + `consent` | 没有令牌 | 子代理把 `consent` 发给 lead；lead 调 `mint` |
| `token_rejected` | 不认识的令牌 / 签给别的子会话 / 桌面或窗口不符 | 重新申请；不要换着令牌试 |
| `token_revoked` | 令牌被主 Agent 撤销了 | 停手，等主 Agent 重新签发 |
| `token_expired` | 到 TTL | 重新 mint，顺便缩短动作集 |
| `token_exhausted` | 次数用完 | 重新 mint；如果次数涨得快，说明这张授权开得太宽 |
| `consent_denied` | 用户点了拒绝，或本会话里拒绝过这个范围 | 停手，别重试；改成主 Agent 自己做 |
| `consent_unavailable` | 宿主没有可问用户的界面 | 主 Agent 自己做 |
