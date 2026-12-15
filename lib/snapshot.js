// 独立桌面快照的两条通道：子会话内 helper 的 BitBlt 优先，侧车 /shot.png 作为后备。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pngSize } from './preview-page.js'

function shotError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 抓一帧快照，返回落盘路径、像素尺寸与取帧通道。
 * 优先 helper：它就在子会话里，BitBlt 直接读会话桌面像素；侧车要经控制台会话的
 * PrintWindow，每次抓帧都会把 mstscax 的合成池撑大。子会话没有在渲染时
 * （控制台锁屏、RDP 端已断开）BitBlt 无法获取内容，此时回落到侧车通道。
 */
export async function captureSessionShot({ helper, sidecar, dir, fetch: fetchImpl, timeoutMs, log, hwnd }) {
  const targetHwnd = Number.isFinite(Number(hwnd)) && Number(hwnd) > 0 ? Math.round(Number(hwnd)) : undefined
  if (helper !== undefined) {
    try {
      const shot = await shotThroughSession(helper, { dir, timeoutMs, hwnd: targetHwnd })
      return { ...shot, channel: 'helper' }
    } catch (error) {
      log?.(`会话内抓帧失败，改用侧车：${error.message}`)
    }
  }
  const fallback = await shotThroughSidecar(sidecar, { dir, fetch: fetchImpl, timeoutMs })
  return {
    ...fallback,
    channel: 'sidecar',
    ...(targetHwnd === undefined ? {} : { cropSkipped: 'hwnd' }),
  }
}

/** helper 自己写 PNG：像素与桌面坐标 1:1，不需要宿主再搬一次文件。 */
async function shotThroughSession(helper, { dir, timeoutMs, hwnd }) {
  const path = join(dir, `shot_${Date.now()}.png`)
  const reply = await helper.request('shot', { path, ...(hwnd === undefined ? {} : { hwnd }) }, timeoutMs)
  if (!(reply?.width > 0) || !(reply?.height > 0)) throw new Error('helper 没有回传快照尺寸')
  const originX = Number(reply.originX)
  const originY = Number(reply.originY)
  return {
    path: typeof reply.path === 'string' && reply.path.length > 0 ? reply.path : path,
    width: reply.width,
    height: reply.height,
    ...(Number.isFinite(originX) && Number.isFinite(originY) ? { origin: [originX, originY] } : {}),
  }
}

/** 侧车返回的是整帧无压缩图，像素与桌面坐标面 1:1，可以直接当快照坐标系用 */
async function shotThroughSidecar(sidecar, { dir, fetch: fetchImpl, timeoutMs = 5000 }) {
  const token = sidecar.previewToken
  if (typeof token !== 'string' || token.length === 0) {
    throw shotError('preview_token_missing', '预览令牌没有拿到，无法截取画面：重新打开独立桌面后再试')
  }
  const target = new URL(`http://127.0.0.1:${sidecar.port}/shot.png`)
  target.searchParams.set('token', token)
  const response = await (fetchImpl ?? fetch)(target, { signal: AbortSignal.timeout(timeoutMs) })
  if (response.status === 409) {
    // 控制台锁屏、窗口不可见或客户端已断开：侧车不给画面，把原因交给用户
    const reason = (await response.text().catch(() => '')).trim()
    if (reason === 'desktop_hidden') {
      throw shotError('desktop_hidden', '独立桌面当前不可见，无法截取画面：解锁控制台或还原窗口后再试')
    }
    if (reason === 'session_disconnected') {
      throw shotError('session_disconnected', '独立桌面已经断开连接，画面不再渲染：重新打开独立桌面后再试')
    }
    throw shotError(`sidecar_http_${response.status}`, `侧车抓帧被拒绝：${reason.length > 0 ? reason : '没有给原因'}`)
  }
  if (!response.ok) throw new Error(`侧车抓帧返回 HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const size = pngSize(bytes)
  const path = join(dir, `shot_${Date.now()}.png`)
  await mkdir(dir, { recursive: true })
  await writeFile(path, bytes)
  return { path, width: size.width, height: size.height }
}
