/**
 * 主桌面上的用户活动提醒。
 *
 * agent 在这块桌面上做事时用户动了键鼠，桌面已经交还，但 agent 下一轮看不见这件事：
 * 只有下一次动作才回 preempted。提醒放在这一轮模型输入之前，让它先问用户再重新观测。
 * 官方 CUA 的 activity notice 是同一件事，区别只是它按窗口记，这里按租约记。
 */

/** 提醒正文：只说发生了什么与下一步，窗口号去重后按出现顺序列出。 */
export function activityText(rows) {
  const windows = []
  for (const row of rows) {
    if (!windows.includes(row.hwnd)) windows.push(row.hwnd)
  }
  return `<system-reminder>\n用户在这块桌面上动过键鼠（窗口 ${windows.join('、')}）。停下问用户是否继续，再重新截取画面确认当前状态。\n</system-reminder>`
}

/**
 * 把提醒接到这一轮输入的最后。decision 不是 enter、或没有活动记录时原样返回。
 * createUserMessage 由调用方从宿主模块传进来，这里只拼内容。
 */
export function withActivityNotice(decision, rows, createUserMessage) {
  if (decision?.kind !== 'enter') return decision
  if (!Array.isArray(rows) || rows.length === 0) return decision
  const message = createUserMessage({
    source: { kind: 'pcwork-activity', form: 'notice', summary: '主桌面上的用户活动' },
    content: [{ type: 'text', text: activityText(rows) }],
  })
  return { ...decision, messages: [...(decision.messages ?? []), message] }
}
