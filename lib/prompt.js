// 接管请求走 DSH 的原生答题卡：卡片落在对话的输入框上方，用户点选项就生效，
// 不靠模型把面板里的提示转述一遍。卡片只在 ask() 还等答案时显示，回答、被撤下或超时后自动消失。

const QUESTION_ID = 'viewer-open'
const OPEN_LABEL = '打开接管窗口'
const LATER_LABEL = '稍后'
// 卡片说明只放一句话，模型给的理由超长就截断
const REASON_MAX = 80

/** 说明用模型给的理由；没给就不写，问句和按钮已经说清要做什么。 */
function detailOf(reason) {
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text === '') return undefined
  const chars = Array.from(text)
  return chars.length > REASON_MAX ? `${chars.slice(0, REASON_MAX).join('')}…` : text
}

/**
 * 一条接管请求的答题卡。DSH 没装提问服务时 `requestOpen` 一律回 false，调用方保留面板提示。
 * @param logger - 插件日志，只用来记提问失败。
 */
export function createViewerPrompt(logger) {
  let service
  let active

  const cancel = () => {
    const current = active
    active = undefined
    current?.controller.abort()
  }

  return {
    /** 接上 DSH 的提问服务；传 undefined 表示服务没了，同时撤下还挂着的卡片。 */
    attach(next) {
      if (next === undefined) cancel()
      service = next
    },

    /**
     * 请用户确认是否打开观看端窗口。
     * @param agent - 发起调用的会话，DSH 用它把卡片投到对应的对话里。
     * @param onOpen - 用户点「打开接管窗口」后要执行的动作。
     * @param ttlMs - 用户一直不答时卡片挂多久。
     * @param reason - 模型给的一句话理由，显示在卡片说明里。
     * @returns 是否已经把请求交给答题卡；false 时调用方保留面板提示。
     */
    requestOpen({ agent, onOpen, ttlMs, reason }) {
      // 子代理没有自己的对话界面，DSH 也不接受子代理发起的提问
      if (service === undefined || agent === undefined || agent.session?.header?.origin === 'subagent') return false
      cancel()
      const controller = new AbortController()
      const entry = { controller }
      entry.timer = setTimeout(() => { if (active === entry) cancel() }, ttlMs)
      entry.timer.unref?.()
      active = entry
      const settle = () => {
        clearTimeout(entry.timer)
        if (active === entry) active = undefined
      }
      service.ask({
        questions: [{
          id: QUESTION_ID,
          question: '打开接管窗口？',
          detail: detailOf(reason),
          options: [{ label: OPEN_LABEL }, { label: LATER_LABEL }],
        }],
        agent,
        signal: controller.signal,
      }).then((answer) => {
        const selected = answer.answers.find((item) => item.id === QUESTION_ID)?.selected ?? []
        return selected.includes(OPEN_LABEL) ? onOpen() : undefined
      }).catch((error) => {
        // 用户撤下卡片或超时会让请求中止，这两种情况不用记日志
        if (controller.signal.aborted !== true) logger?.warn?.(`[pcwork] 接管提示没有送达：${error?.message ?? error}`)
      }).finally(settle)
      return true
    },

    /** 插件卸载或请求结束时撤下卡片。 */
    cancel,

    dispose() {
      cancel()
    },
  }
}
