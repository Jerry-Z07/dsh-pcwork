// pcwork_browser 在 extension 模式下的动作分发：把模型动作变成 BrowserExtManager 调用。
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BrowserExtError } from './actions.js'

/** 把扩展返回的 base64 截图写到 snapshotDir，返回给模型的只有路径和尺寸。 */
export async function saveScreenshot(result, snapshotDir) {
  const image = result?.image ?? result
  const data = typeof image?.data === 'string' ? image.data : undefined
  if (data === undefined) return { text: result?.text ?? '截图没有返回图像数据' }
  const mime = image.mimeType ?? 'image/jpeg'
  const ext = mime === 'image/png' ? 'png' : 'jpg'
  await mkdir(snapshotDir, { recursive: true })
  const file = join(snapshotDir, `browser-ext-${randomUUID()}.${ext}`)
  await writeFile(file, Buffer.from(data, 'base64'))
  const width = image.width ?? result.width
  const height = image.height ?? result.height
  return { path: file, ...(width ? { width } : {}), ...(height ? { height } : {}) }
}

/**
 * 运行扩展模式下的 pcwork_browser 动作。成功返回原结果并补 ok:true；
 * 失败统一成 {ok:false, reason, detail}，模型据此决定下一步，不抛到工具层。
 */
export async function runExtensionBrowserAction({ browserExt, owner, args, snapshotDir }) {
  try {
    switch (args.action) {
      case 'open':
        return await browserExt.open(owner, { url: args.url })
      case 'close':
        return await browserExt.close(owner)
      case 'status':
        return { ok: true, channel: 'extension', ...browserExt.status() }
      case 'tabs':
        return { ok: true, tabs: await browserExt.listTabs(owner) }
      case 'handoff':
        return { ok: true, ...(await browserExt.perform(owner, 'handoff', { reason: args.reason, kind: args.kind })) }
      case 'resume':
        return { ok: true, ...(await browserExt.perform(owner, 'snapshot', {})) }
      case 'screenshot': {
        const result = await browserExt.perform(owner, 'screenshot', { tabId: args.tabId })
        return { ok: true, ...(await saveScreenshot(result, snapshotDir)) }
      }
      case 'navigate':
      case 'snapshot':
      case 'click':
      case 'fill':
      case 'press':
      case 'scroll':
      case 'wait': {
        const result = await browserExt.perform(owner, args.action, args)
        return { ok: true, ...result }
      }
      default:
        return { ok: false, reason: 'unsupported_action', detail: `当前是浏览器扩展模式，不支持动作 ${args.action}` }
    }
  } catch (error) {
    const failure = error instanceof BrowserExtError ? error : new BrowserExtError('browser_ext_error', error?.message ?? String(error))
    return { ok: false, reason: failure.code, detail: failure.message }
  }
}
