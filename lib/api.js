// 面板 API：把会话状态、开关与快照挂到宿主自己的 HTTP 服务上。
// 面板只发同源请求（浏览器自带登录 cookie），因此不需要额外端口、也不下发任何令牌。
// 认证由宿主的 auth 策略在分配请求前完成；错误一律回 { error: { code, message } }。
import { readFile } from 'node:fs/promises'
import { isSupportedPlatform, platformName, platformUnsupportedMessage } from './platform.js'
import { completeOnboarding, onboardingStatus } from './onboarding.js'
import { BROWSER_EXTENSIONS, BROWSER_MODES, normalizeBrowserExtension, normalizeBrowserMode } from './browser-mode.js'

/** /input 收的 action：与 pcwork_input 的 action 枚举必须一致，由 test/schema-contract.test.js 守着 */
export const INPUT_ACTIONS = ['move', 'click', 'type', 'paste', 'key', 'keydown', 'keyup', 'mousedown', 'mouseup', 'launch', 'moveRelative', 'wheel', 'drag', 'chord', 'hold']

/** 需要桌面后端才能执行的动作端点：非 Windows 宿主上统一回 platform_unsupported */
const ACTION_ENDPOINTS = ['/open', '/close', '/snapshot', '/stream', '/display', '/input', '/assist/complete', '/assist/skip', '/assist/open', '/setup', '/install', '/uninstall', '/credential', '/credential/save', '/secure/input']

/** 错误码 → HTTP 状态：面板按状态码给出可操作的提示 */
const STATUS_BY_CODE = {
  forbidden: 403,
  assist_forbidden: 403,
  handoff_busy: 409,
  unknown_endpoint: 404,
  assist_not_found: 404,
  snapshot_missing: 404,
  invalid_request: 400,
  method_not_allowed: 405,
  helper_unavailable: 409,
  session_closed: 409,
  desktop_busy: 409,
  secure_inactive: 409,
  platform_unsupported: 501,
  credential_unavailable: 503,
  credential_empty: 400,
  credential_mode_not_dpapi: 409,
  preview_unavailable: 503,
  browser_choice_unavailable: 503,
  launcher_uninstall_cancelled: 409,
  launcher_uninstall_pending: 409,
  launcher_uninstall_incomplete: 500,
  launcher_source_missing: 500,
}

/** 日志里保留堆栈与 details；响应体仍只给 code 与人话，避免把内部对象发给面板 */
function describeError(error) {
  const text = error?.stack ?? error?.message ?? String(error)
  if (error?.details === undefined) return text
  let details
  try {
    details = JSON.stringify(error.details)
  } catch {
    details = String(error.details)
  }
  return `${text}\ndetails: ${details.length > 2000 ? `${details.slice(0, 2000)}…` : details}`
}

/** 把任意异常整理成响应体，保留调用方设的 code */
function errorPayload(error) {
  const wrapped = error instanceof Error ? error : new Error(String(error))
  return {
    status: STATUS_BY_CODE[wrapped.code] ?? 500,
    body: { error: { code: wrapped.code ?? 'pcwork_error', message: wrapped.message } },
  }
}

/** 带 code 的失败，供本模块区分「请求写错」与「会话侧失败」 */
function failure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 创建 `apiRoute` 前缀的请求处理函数（node:http 的 handler 形态）。
 * 用 handler 而不是 resource，是因为 resource 只接 GET/HEAD，而 open/close/snapshot 是 POST。
 * @param {object} deps
 * @param {import('./session.js').SessionManager} deps.sessions 会话管理器（状态与操作的全部来源）
 * @param {Record<string, unknown>} deps.options 运行期选项（apiRoute、previewRoute、帧率质量默认值）
 * @param {{ warn: Function } | undefined} deps.logger 宿主 logger
 * @param {string} [deps.platform] 宿主平台，默认 process.platform（测试注入用）
 * @param {() => string} [deps.previewOpenUrl] 预览页的可打开地址；桌面端由插件层换成带 launch token 的入口
 * @param {() => string} [deps.mirrorUrl] 预览镜像的 origin，桌面端内置浏览器用它打开预览页与接管页
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>}
 */
export function createApiHandler({ sessions, options, logger, platform = process.platform, previewOpenUrl, mirrorUrl, persistBrowserChoice, hasDshBrowserTool }) {
  // 平台在创建时定型：宿主进程的平台不会中途变
  const supported = isSupportedPlatform(platform)
  // 最近一次快照的字节：面板抓完立刻用 <img> 取，不必再回磁盘读一遍
  let latest = null

  /**
   * 把宿主给的打开地址换到镜像上：内置浏览器打不开宿主端口，只能走镜像，
   * 镜像再用预览凭据换登录 cookie 后跳到目标页。取不到就返回空串。
   */
  function mirrorOpen(url) {
    const origin = typeof mirrorUrl === 'function' ? mirrorUrl() : ''
    if (typeof origin !== 'string' || origin.length === 0) return ''
    let target
    try {
      target = new URL(url)
    } catch {
      return ''
    }
    // 桌面端的入口地址把真目标放在 hash 里，取出来才是页面路径
    if (target.hash.startsWith('#pcwork-open=')) {
      try {
        target = new URL(decodeURIComponent(target.hash.slice('#pcwork-open='.length)))
      } catch {
        return ''
      }
    }
    const path = `${target.pathname}${target.search}`
    if (!path.startsWith(`${options.previewRoute}/`)) return ''
    return `${origin}${options.previewRoute}/enter?k=${sessions.previewKey}&to=${encodeURIComponent(path)}`
  }

  function sendJson(request, response, status, body) {
    const text = JSON.stringify(body)
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
      ...(status === 405 ? { allow: 'GET, POST' } : {}),
    })
    response.end(request.method === 'HEAD' ? undefined : text)
  }

  /** 读 JSON 请求体：面板只发小 JSON，超过 1 MiB 直接拒绝，避免无界缓冲 */
  function readJsonBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        chunks.length = 0
        reject(error)
      }
      request.on('data', (chunk) => {
        if (settled) return
        size += chunk.length
        if (size > 1_048_576) {
          fail(failure('invalid_request', '请求体过大'))
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        if (settled) return
        settled = true
        if (chunks.length === 0) { resolve({}); return }
        const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
        try { resolve(JSON.parse(bytes.toString('utf8'))) } catch { reject(failure('invalid_request', '请求体不是合法 JSON')) }
      })
      request.on('error', fail)
    })
  }

  function sendPng(request, response, snapshot) {
    response.writeHead(200, {
      'content-type': 'image/png',
      'cache-control': 'no-store',
      'content-length': snapshot.bytes.length,
      'x-pcwork-captured-at': String(snapshot.at),
    })
    response.end(request.method === 'HEAD' ? undefined : snapshot.bytes)
  }

  /** 状态里补上面板需要的路由与平台结论，客户端因此不用写死任何路径 */
  async function stateBody() {
    // 面板每两秒轮询一次；轮询不是「有用户在用」，不能因此推后空闲回收
    const status = supported ? await sessions.status({ touch: false }) : { open: false }
    const webRtc = typeof sessions.webRtcState === 'function'
      ? sessions.webRtcState()
      : { available: false, viewers: 0, maxViewers: 3 }
    return {
      ...status,
      ...(status.stream === undefined
        ? {}
        : { stream: { ...status.stream, transport: status.stream.transport ?? (webRtc.available === true ? 'webrtc' : 'websocket') } }),
      apiRoute: options.apiRoute,
      previewRoute: options.previewRoute,
      // 宿主重启后页面里注入的凭据会过期；信令与安全桌面用状态接口里的最新值
      previewKey: sessions.previewKey,
      previewMode: supported ? sessions.previewMode : 'client',
      streamUrl: `${options.previewRoute}/stream.ws`,
      webRtcUrl: `${options.previewRoute}/webrtc.ws`,
      webRtc,
      snapshotUrl: `${options.apiRoute}/snapshot/latest`,
      platform,
      platformName: platformName(platform),
      supported,
      ...(supported ? { setup: await sessions.setup() } : {}),
    }
  }

  /** 接管画面地址在桌面端补上镜像入口 */
  function viewerWithMirror(viewer) {
    if (viewer === undefined || viewer === null || typeof viewer.url !== 'string') return viewer
    const mirror = mirrorOpen(viewer.url)
    return mirror.length > 0 ? { ...viewer, mirror } : viewer
  }

  /** 请求协助元数据列表：不含任何活票据，viewer 地址由标签页按 id+sessionId 单独拉取 */
  function assistBody() {
    const state = typeof sessions.assistState === 'function' ? sessions.assistState() : { ok: true, requests: [] }
    const requests = (state.requests ?? []).map((item) => {
      const copy = { ...item }
      delete copy.viewer
      return copy
    })
    return { ...state, requests }
  }

  /** 读取指定请求的活 viewer 地址（含桌面端镜像入口），由会话层校验会话归属 */
  async function assistViewerBody(id, sessionId) {
    const result = typeof sessions.assistViewer === 'function'
      ? await sessions.assistViewer({ id, sessionId })
      : { ok: false, reason: 'assist_not_found', detail: '接管画面接口不可用' }
    if (result?.ok !== true) throw failure(result?.reason ?? 'assist_not_found', result?.detail ?? '没有正在进行的接管画面')
    return { ok: true, id, viewer: viewerWithMirror(result.viewer) }
  }

  async function takeSnapshot() {
    // 先区分「会话没开」与「会话开了但 helper 没连上」，面板据此给不同提示
    if (!sessions.open) throw failure('session_closed', '会话未打开：先 POST open 打开独立桌面')
    const shot = await sessions.snapshot()
    const bytes = await readFile(shot.path)
    latest = { bytes, at: Date.now(), path: shot.path, width: shot.width, height: shot.height }
    return {
      path: shot.path,
      width: shot.width,
      height: shot.height,
      sessionId: shot.sessionId,
      capturedAt: latest.at,
      url: `${options.apiRoute}/snapshot/latest`,
    }
  }

  /** 只放行列出的方法；HEAD 视作不带体 GET，其余方法 405 */
  function requireMethod(request, allowed) {
    const method = request.method ?? 'GET'
    if (allowed.includes(method) || (allowed.includes('GET') && method === 'HEAD')) return
    throw failure('method_not_allowed', `${method} 不被支持，允许：${allowed.join(', ')}`)
  }

  /** 出流参数校验：面板只发这几个键，范围限制在 WebCodecs 与 ffmpeg 能接受的区间内 */
  function streamPatch(body) {
    const patch = {}
    if (body.codec !== undefined) {
      if (!['auto', 'h264', 'hevc', 'av1'].includes(body.codec)) {
        throw failure('invalid_request', 'codec 只能是 auto、h264、hevc 或 av1')
      }
      patch.codec = body.codec
    }
    if (body.fps !== undefined) {
      const fps = Math.round(Number(body.fps))
      if (!Number.isFinite(fps) || fps < 1 || fps > 120) throw failure('invalid_request', 'fps 要在 1..120 之间')
      patch.fps = fps
    }
    if (body.bitrate !== undefined) {
      const bitrate = Math.round(Number(body.bitrate))
      if (!Number.isFinite(bitrate) || bitrate < 100_000 || bitrate > 50_000_000) {
        throw failure('invalid_request', 'bitrate 要在 100000..50000000 之间')
      }
      patch.bitrate = bitrate
    }
    if (body.width !== undefined || body.height !== undefined) {
      const width = Math.round(Number(body.width ?? 0))
      const height = Math.round(Number(body.height ?? 0))
      // 0×0 表示按桌面原生尺寸出流；非零时按缩放后的画面尺寸
      const native = width === 0 && height === 0
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw failure('invalid_request', 'width/height 要是数字')
      if (!native && (width < 320 || width > 3840 || height < 200 || height > 2160)) {
        throw failure('invalid_request', '缩放尺寸要在 320×200 到 3840×2160 之间')
      }
      patch.width = native ? 0 : width
      patch.height = native ? 0 : height
    }
    return patch
  }

  /**
   * 面板属于哪个对话。面板把它当 `?session=` 发过来，open/close 据此判断
   * 「这块桌面是不是本对话的」。取不到就不带，退回按 Agent 归属判定。
   */
  function conversationOf(searchParams) {
    const value = searchParams.get('session')
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  async function dispatch(request, response, pathname, searchParams) {
    const subpath = pathname.slice(options.apiRoute.length).replace(/\/+$/, '') || '/'
    // 动作端点没有后端可调用：返回 platform_unsupported，避免调用方等待到 sidecar 启动失败
    if (!supported && ACTION_ENDPOINTS.includes(subpath)) {
      throw failure('platform_unsupported', platformUnsupportedMessage(platform))
    }

    if (subpath === '/') {
      requireMethod(request, ['GET'])
      return sendJson(request, response, 200, {
        name: 'pcwork api',
        endpoints: ['GET state', 'GET preview', 'GET setup', 'POST install', 'POST uninstall', 'POST credential', 'POST credential/save', 'GET browser-choice', 'POST browser-choice', 'GET onboarding', 'POST onboarding/complete', 'GET watch', 'GET assist', 'GET assist/:id/viewer', 'POST assist/complete', 'POST assist/skip', 'POST assist/open', 'POST open', 'POST close', 'POST snapshot', 'GET snapshot/latest', 'POST display', 'POST input', 'POST stream', 'POST secure/input'],
      })
    }
    // 面板的「打开预览页」按钮：地址由插件层按宿主形态算好，面板不自己拼，
    // 桌面端才有机会换成带 launch token 的入口。这里回 JSON 而不是 302：
    // 新标签页不带宿主 cookie，直接跳会 401。
    if (subpath === '/preview') {
      requireMethod(request, ['GET'])
      const url = typeof previewOpenUrl === 'function' ? previewOpenUrl() : ''
      if (typeof url !== 'string' || url.length === 0) {
        throw failure('preview_unavailable', '预览地址不可用：宿主 HTTP 服务还没就绪')
      }
      return sendJson(request, response, 200, { url, mirror: mirrorOpen(url) })
    }
    if (subpath === '/setup') {
      requireMethod(request, ['GET'])
      return sendJson(request, response, 200, await sessions.setup({ fresh: true }))
    }
    if (subpath === '/install') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      return sendJson(request, response, 200, await sessions.install({ frameRateBoost: body?.frameRateBoost === true }))
    }
    if (subpath === '/uninstall') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      return sendJson(request, response, 200, await sessions.uninstallLauncher({ removeData: body?.removeData === true }))
    }
    if (subpath === '/credential') {
      requireMethod(request, ['POST'])
      return sendJson(request, response, 200, await sessions.credential())
    }
    // 设置页的密码框：密码只在这条请求体里出现，不回包、不写日志、不进 profile
    if (subpath === '/credential/save') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const password = typeof body?.password === 'string' ? body.password : ''
      if (password.length === 0) throw failure('credential_empty', '密码为空：先输入当前 Windows 账户的密码')
      if (password.length > 256) throw failure('invalid_request', '密码超过 256 个字符')
      if (sessions.credentialMode !== 'dpapi') {
        throw failure('credential_mode_not_dpapi', '当前凭据通道不是 DPAPI：先把凭据通道改成 DPAPI，再保存密码')
      }
      return sendJson(request, response, 200, await sessions.saveCredential(password))
    }
    if (subpath === '/browser-choice') {
      requireMethod(request, ['GET', 'POST'])
      if (request.method === 'POST') {
        const body = await readJsonBody(request)
        const browserMode = body?.browserMode
        const browserExtension = body?.browserExtension ?? 'auto'
        if (!BROWSER_MODES.includes(browserMode)) throw failure('invalid_request', `未知的浏览器方式 ${String(browserMode)}`)
        if (!BROWSER_EXTENSIONS.includes(browserExtension)) throw failure('invalid_request', `未知的扩展适配器 ${String(browserExtension)}`)
        if (typeof persistBrowserChoice !== 'function') throw failure('browser_choice_unavailable', '当前宿主不支持修改浏览器方式')
        await persistBrowserChoice({ browserMode, browserExtension })
        return sendJson(request, response, 200, { ok: true, browserMode, browserExtension })
      }
      const mode = sessions.browserMode?.status?.()
      return sendJson(request, response, 200, {
        browserMode: normalizeBrowserMode(options.browserMode),
        browserExtension: normalizeBrowserExtension(options.browserExtension),
        browserExt: typeof sessions.browserExt?.status === 'function' ? sessions.browserExt.status() : undefined,
        dshBrowserAvailable: mode?.provider === 'browser-native' || mode?.status === 'delegated' || sessions.dshBrowserDetected === true || (typeof hasDshBrowserTool === 'function' && hasDshBrowserTool() === true),
      })
    }
    if (subpath === '/onboarding') {
      requireMethod(request, ['GET'])
      const setup = supported ? await sessions.setup() : undefined
      const mode = sessions.browserMode?.status?.()
      const state = await onboardingStatus({
        stateDir: options.stateDir,
        setup,
        browserMode: options.browserMode,
        browserExtension: options.browserExtension,
        browserExt: sessions.browserExt,
      })
      return sendJson(request, response, 200, {
        ...state,
        dshBrowserAvailable: mode?.provider === 'browser-native' || mode?.status === 'delegated' || sessions.dshBrowserDetected === true || (typeof hasDshBrowserTool === 'function' && hasDshBrowserTool() === true),
      })
    }
    if (subpath === '/onboarding/complete') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const saved = await completeOnboarding({
        stateDir: options.stateDir,
        browserMode: body?.browserMode,
        browserExtension: body?.browserExtension ?? 'auto',
        persist: persistBrowserChoice,
      })
      return sendJson(request, response, 200, { ok: true, ...saved })
    }
    if (subpath === '/state') {
      requireMethod(request, ['GET'])
      return sendJson(request, response, 200, await stateBody())
    }
    if (subpath === '/watch') {
      requireMethod(request, ['GET'])
      return sendJson(request, response, 200, await sessions.watchState())
    }
    if (subpath === '/open') {
      requireMethod(request, ['POST'])
      const sessionId = conversationOf(searchParams)
      return sendJson(request, response, 200, await sessions.openSession(sessionId === undefined ? {} : { sessionId }))
    }
    if (subpath === '/close') {
      requireMethod(request, ['POST'])
      const sessionId = conversationOf(searchParams)
      const force = searchParams.get('force') === '1' || searchParams.get('force') === 'true'
      return sendJson(request, response, 200, await sessions.closeSession(undefined, force ? { sessionId, force } : { sessionId }))
    }
    if (subpath === '/snapshot') {
      requireMethod(request, ['POST'])
      return sendJson(request, response, 200, await takeSnapshot())
    }
    if (subpath === '/stream') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      return sendJson(request, response, 200, await sessions.setStream(streamPatch(body)))
    }
    if (subpath === '/display') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const width = Number(body.width)
      const height = Number(body.height)
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw failure('invalid_request', '需要 width 与 height')
      const parsed_width = Math.round(width)
      const parsed_height = Math.round(height)
      if (parsed_width < 200 || parsed_height < 200) throw failure('invalid_request', '宽高不能小于 200')
      return sendJson(request, response, 200, await sessions.resize(parsed_width, parsed_height, Number(body.scale) || 100))
    }
    if (subpath === '/input') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const action = typeof body.action === 'string' ? body.action : ''
      if (!INPUT_ACTIONS.includes(action)) throw failure('invalid_request', '不支持的 input action')
      return sendJson(request, response, 200, await sessions.input(action, body))
    }
    if (subpath === '/viewer') {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return sendJson(request, response, 200, { ...await sessions.viewerStatus(), mode: sessions.previewMode })
      }
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const action = typeof body.action === 'string' ? body.action : 'open'
      if (action === 'open') return sendJson(request, response, 200, await sessions.openViewer({ userInitiated: true }))
      if (action === 'close') return sendJson(request, response, 200, await sessions.closeViewer())
      throw failure('invalid_request', '不支持的 viewer action')
    }
    if (subpath === '/assist') {
      requireMethod(request, ['GET'])
      return sendJson(request, response, 200, assistBody())
    }
    const assistViewerMatch = /^\/assist\/([^/]+)\/viewer$/.exec(subpath)
    if (assistViewerMatch !== null) {
      requireMethod(request, ['GET'])
      let id
      try {
        id = decodeURIComponent(assistViewerMatch[1])
      } catch {
        throw failure('assist_not_found', '请求协助 id 不合法')
      }
      return sendJson(request, response, 200, await assistViewerBody(id, conversationOf(searchParams)))
    }
    if (subpath === '/assist/complete' || subpath === '/assist/skip') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const result = await sessions.completeAssist({
        id: body?.id,
        sessionId: body?.sessionId ?? conversationOf(searchParams),
        action: subpath === '/assist/skip' ? 'skip' : 'complete',
      })
      if (result?.ok !== true) throw failure(result?.reason ?? 'assist_not_found', result?.detail ?? '协助请求不存在或已结束')
      return sendJson(request, response, 200, result)
    }
    if (subpath === '/assist/open') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      const sessionId = conversationOf(searchParams) ?? body?.sessionId
      const result = await sessions.openManualAssist({ sessionId })
      if (result?.ok === true && result.assist !== undefined) {
        if (result.assist.viewer !== undefined) {
          return sendJson(request, response, 200, { ...result, assist: { ...result.assist, viewer: viewerWithMirror(result.assist.viewer) } })
        }
        const viewerBody = await assistViewerBody(result.assist.id, sessionId)
        return sendJson(request, response, 200, { ...result, assist: { ...result.assist, viewer: viewerBody.viewer } })
      }
      if (result?.ok !== true) throw failure(result?.reason ?? 'handoff_busy', result?.detail ?? '无法开始手动接管')
      return sendJson(request, response, 200, result)
    }
    if (subpath === '/secure/input') {
      requireMethod(request, ['POST'])
      const body = await readJsonBody(request)
      return sendJson(request, response, 200, await sessions.secureInput(body))
    }
    if (subpath === '/snapshot/latest') {
      requireMethod(request, ['GET'])
      if (latest === null) throw failure('snapshot_missing', '还没有截取画面：先 POST snapshot')
      return sendPng(request, response, latest)
    }
    throw failure('unknown_endpoint', `未知端点 ${subpath}：可用 state、watch、open、close、snapshot、snapshot/latest、stream、display、input、control、window、secure/input`)
  }

  return async function handleApiRequest(request, response) {
    const method = request.method ?? 'GET'
    // 本模块不读请求体：先排空，免得 keep-alive 连接卡在未消费的 body 上
    if (method !== 'GET' && method !== 'HEAD') request.resume()

    try {
      const url = new URL(request.url ?? '/', 'http://pcwork.invalid')
      await dispatch(request, response, url.pathname, url.searchParams)
    } catch (error) {
      const payload = errorPayload(error)
      if (payload.status >= 500) logger?.warn?.(`[pcwork] api ${request.url} 失败：${describeError(error)}`)
      if (response.headersSent) {
        response.end()
        return
      }
      sendJson(request, response, payload.status, payload.body)
    }
  }
}
