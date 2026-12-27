/**
 * 会话类工具：pcwork_session、pcwork_snapshot、pcwork_input、pcwork_wait。
 */
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DESKTOP_PARAM,
  VIRTUAL_DESKTOP_PARAM,
  OBSERVATION_PARAM,
  GRANT_TOKEN_PARAM,
  ACK_RISK_PARAM,
  statusSchema,
} from './tool-schemas.js'
import { assertDesktopSupported } from './tool-runtime.js'

/**
 * 桌面没有在等用户接管、调用方也没写 reason：这是把交接工具当作等待手段。
 * 真交接一定有牌子：被抢占时 broker 自己摆出「继续」「收工」，请用户做事时由 reason 摆出来。
 */
const WAIT_WITHOUT_REASON = {
  ok: false,
  lane: 'main',
  replaySafe: true,
  degraded: false,
  observation: null,
  reason: 'blocked',
  detail: '桌面没有在等你接管，也没写 reason：pcwork_wait 只把桌面交出去。等命令用 pcwork_exec 的后台任务，等界面状态用 pcwork_ui wait。',
  delivery: 'not_delivered',
  retry: 'safe',
}

/** 会话状态渲染只保留决策与排障要看的字段，检查明细与流统计留在回包里。 */
function failedSetupChecks(setup) {
  const checks = setup?.checks
  if (checks === null || checks === undefined || typeof checks !== 'object') return []
  return Object.entries(checks)
    .filter(([, check]) => check !== null && typeof check === 'object' && (check.ok === false || check.available === false))
    .map(([name]) => name)
}

function compactSetup(setup, failedChecks) {
  const out = {}
  for (const key of ['state', 'available', 'actionable', 'requiresReboot', 'childSessionId', 'next', 'message', 'hint', 'holder']) {
    if (setup[key] !== undefined) out[key] = setup[key]
  }
  if (failedChecks.length > 0) out.failedChecks = failedChecks
  return out
}

function compactSessionStatus(value) {
  const out = {}
  for (const key of ['open', 'sessionId', 'helperId', 'previewUrl', 'desktop', 'idleSeconds', 'autoCloseInMs', 'closing', 'slot', 'hud', 'helperError']) {
    if (value[key] !== undefined) out[key] = value[key]
  }
  for (const key of ['closed', 'reason', 'renewal', 'slotLost']) {
    if (value[key] !== undefined) out[key] = value[key]
  }
  const stream = value.stream
  if (stream !== null && typeof stream === 'object') {
    const streamFields = {}
    if (stream.alive !== undefined) streamFields.alive = stream.alive
    if (typeof stream.error === 'string' && stream.error.length > 0) streamFields.error = stream.error
    if (Object.keys(streamFields).length > 0) out.stream = streamFields
  }
  const sidecar = value.sidecar
  if (sidecar !== null && typeof sidecar === 'object') {
    const sidecarFields = {}
    for (const key of ['session', 'pid', 'width', 'height', 'il']) {
      if (sidecar[key] !== undefined) sidecarFields[key] = sidecar[key]
    }
    if (Object.keys(sidecarFields).length > 0) out.sidecar = sidecarFields
  }
  const setup = value.setup
  if (setup !== null && typeof setup === 'object') {
    const failedChecks = failedSetupChecks(setup)
    if (value.open === false || failedChecks.length > 0 || setup.available === false) {
      out.setup = compactSetup(setup, failedChecks)
    }
  }
  return out
}

function renderInputLine(action, value) {
  if (value === null || typeof value !== 'object') return `pcwork_input ${action}`
  if (value.ok === false) {
    const detail = typeof value.detail === 'string' && value.detail.length > 0 ? ` ${value.detail}` : ''
    const delivery = typeof value.delivery === 'string' && value.delivery !== 'not_delivered' ? ` delivery=${value.delivery}` : ''
    return `pcwork_input ${action} 失败：${value.reason ?? 'unknown'}${detail}${delivery}`
  }
  const parts = []
  const via = value.via ?? value.channel
  if (typeof via === 'string' && via.length > 0) parts.push(`via=${via}`)
  if (typeof value.mode === 'string' && value.mode.length > 0) parts.push(`mode=${value.mode}`)
  if (typeof value.effect === 'string' && value.effect.length > 0) parts.push(`effect=${value.effect}`)
  if (Number.isFinite(value.x) && Number.isFinite(value.y)) parts.push(`pos=${value.x},${value.y}`)
  if (Number.isFinite(value.pid)) parts.push(`pid=${value.pid}`)
  if (Array.isArray(value.held) && value.held.length > 0) parts.push(`held=${JSON.stringify(value.held)}`)
  if (typeof value.escalation?.recommended === 'string') parts.push(`下一步=${value.escalation.recommended}`)
  if (Array.isArray(value.surfaces) && value.surfaces.length > 0) {
    parts.push(`新界面: ${value.surfaces.map((s) => `${s.hwnd} ${s.class ?? ''} "${s.title ?? ''}"`).join(', ')}`)
  }
  const head = `pcwork_input ${action} ok${parts.length > 0 ? ` ${parts.join(' ')}` : ''}`
  return typeof value.observation === 'string' && value.observation.length > 0 ? `${head} observation=${value.observation}` : head
}

const SNAPSHOT_MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function imageAttachmentOf(ref) {
  return {
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...(ref.name === undefined ? {} : { name: ref.name }),
    ...(ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } }),
  }
}

/**
 * 把已落盘的截图存进宿主附件库，让 render 直接带图片块（参照官方 read_image）。
 * 无附件服务、当前路由未声明 image 输入、或存附件失败时都原样回退路径文本，不影响截图本身。
 */
export async function attachSnapshotImage(ctx, exec, value, routeCache) {
  if (value === null || typeof value !== 'object' || value.ok === false
    || typeof value.path !== 'string' || value.path.length === 0) {
    return value
  }
  try {
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return value
    const routed = exec?.agent?.session?.requestHeader?.()?.config
    const provider = routed?.provider ?? exec?.agent?.options?.provider
    const model = routed?.model ?? exec?.agent?.options?.model
    const llm = ctx.get?.('llm')
    if (provider === undefined || model === undefined || typeof llm.resolveModelInfo !== 'function') return value
    const key = `${provider}/${model}`
    let capable = routeCache.get(key)
    if (capable === undefined) {
      const info = await llm.resolveModelInfo(provider, model, exec?.signal)
      capable = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
      if (routeCache.size >= 32) routeCache.clear()
      routeCache.set(key, capable)
    }
    if (!capable) return value
    const mediaType = SNAPSHOT_MEDIA_TYPES[extname(value.path).toLowerCase()] ?? 'image/png'
    const accepted = attachments.imageLimits?.mediaTypes
    if (Array.isArray(accepted) && !accepted.includes(mediaType)) return value
    const data = await readFile(value.path)
    const ref = await attachments.saveImage({ data, mediaType, name: basename(value.path) })
    if (ref === undefined || ref === null || typeof ref.attachmentId !== 'string') return value
    return { ...value, image: imageAttachmentOf(ref) }
  } catch (error) {
    ctx.logger?.debug?.(`[pcwork] snapshot 附加图片块跳过：${error?.message ?? error}`)
    return value
  }
}

export function registerSessionTools({ ctx, config, platformSupported, sessions, timed, runtime }) {
  const { agentIdentityOf, ownerOf, guardMain, settle, permitOf, skillGate } = runtime
  const snapshotRoutes = new Map()

  if (platformSupported && config.exposeSessionTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_session',
      description: "独立桌面会话：open 打开，close 关闭并结束会话，status 查状态，resize 调整尺寸，renew 续期空闲倒计时。桌面全机唯一，用完立刻 close；续期只为跨过空闲窗口，不是留着桌面的理由。",
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status', 'resize', 'renew'], description: '要执行的动作', required: true },
        desktop: VIRTUAL_DESKTOP_PARAM,
        waitMs: { type: 'number', description: 'open 时最多等多久（毫秒），默认 0' },
        width: { type: 'number', description: '新桌面宽度（像素，最小 200）' },
        height: { type: 'number', description: '新桌面高度（像素，最小 200）' },
        seconds: { type: 'number', description: 'renew 续期多少秒，缺省等于 idleCloseSeconds，上限见 idleRenewMaxSeconds' },
        force: { type: 'boolean', description: 'close 时桌面归另一个对话：注销它的子会话并收回桌面；会打断那个对话' },
      },
      output: {
        schema: statusSchema,
        render: (args, value) => {
          if (value.ok === false) {
            const detail = typeof value.detail === 'string' && value.detail.length > 0 ? ` ${value.detail}` : ''
            return [{ type: 'text', text: `pcwork_session ${args.action} 失败：${value.reason ?? 'unknown'}${detail}` }]
          }
          return [{ type: 'text', text: `pcwork_session ${args.action}: ${JSON.stringify(compactSessionStatus(value))}` }]
        },
      },
      isConcurrencySafe: (args) => args.action === 'status',
      async execute(args, exec) {
        assertDesktopSupported(args)
        skillGate.guard('pcwork_session', args.action, exec)
        return await timed('pcwork_session', args.action, async () => {
          if (args.action === 'open') {
            const waitMs = Math.round(Number(args.waitMs ?? 0))
            const identity = agentIdentityOf(exec)
            return await sessions.openSession({
              owner: identity.owner,
              ownerName: identity.ownerName,
              agentKind: identity.agentKind,
              sessionId: identity.sessionId,
              waitMs: Number.isFinite(waitMs) ? waitMs : 0,
            })
          }
          if (args.action === 'close') {
            return await sessions.closeSession(ownerOf(exec), {
              sessionId: agentIdentityOf(exec).sessionId,
              force: args.force === true,
            })
          }
          if (args.action === 'resize') {
            const width = Math.round(Number(args.width))
            const height = Math.round(Number(args.height))
            if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200) {
              throw new Error('resize 需要 width 与 height，且都不小于 200')
            }
            await sessions.resize(width, height, 100, ownerOf(exec), agentIdentityOf(exec))
            return { ...await sessions.status({ actor: ownerOf(exec) }), setup: await sessions.setup() }
          }
          if (args.action === 'renew') {
            const renewal = sessions.renew(args.seconds, ownerOf(exec))
            return { ...await sessions.status({ actor: ownerOf(exec) }), renewal, setup: await sessions.setup() }
          }
          return { ...await sessions.status({ actor: ownerOf(exec) }), setup: await sessions.setup() }
        })
      },
    })))
  }

  if (platformSupported && config.exposeSnapshotTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_snapshot',
      description: "截取当前画面，支持图片的路由直接返回图片（附路径与观测号 observation），否则回文件路径。定位建议带 maxDimension 1024~1280 省视觉 token，读小字用 rect 截局部。UAC 安全桌面出现时截取安全桌面。",
      parameters: {
        desktop: DESKTOP_PARAM,
        hwnd: { type: 'number', description: '要截取的窗口：独立桌面按窗口矩形裁剪，主桌面省略则截取当前窗口' },
        rect: { type: 'array', items: { type: 'number' }, description: '图内像素矩形 [x, y, 宽, 高]；只截这一块' },
        maxDimension: { type: 'number', description: '返回图长边上限，64 到 4096，按比例缩小；定位用建议 1024~1280' },
        grantToken: GRANT_TOKEN_PARAM,
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
      },
      output: {
        // 抓帧失败时回的是原因信封（没有 path/width/height），路由不支持图片或没挂附件服务时不带 image；
        // output.schema 不进 Native 工具声明，字段含义写在注释里，避免在 PTC tools:sdk 里生成大段 JSDoc。
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            path: { type: 'string' },
            width: { type: 'number' },
            height: { type: 'number' },
            sessionId: { type: 'number' },
            observation: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            observationId: { type: 'string' },
            imageScale: { type: 'number' },
            crop: { type: 'array', items: { type: 'number' } },
            origin: { type: 'array', items: { type: 'number' } },
            clientOrigin: { type: 'array', items: { type: 'number' } },
            clientSize: { type: 'array', items: { type: 'number' } },
            dpiScale: { type: 'number' },
            hwnd: { type: 'number' },
            channel: { type: 'string' },
            captureStatus: { type: 'string' },
            cropSkipped: { type: 'string' },
            detail: { type: 'string' },
            reason: { type: 'string' },
            lane: { type: 'string' },
            replaySafe: { type: 'boolean' },
            degraded: { type: 'boolean' },
            risk: { type: 'object', additionalProperties: true },
            ms: { type: 'number' },
            image: {
              type: 'object',
              additionalProperties: true,
              properties: {
                attachmentId: { type: 'string', required: true },
                mediaType: { type: 'string', required: true },
                bytes: { type: 'number', required: true },
                width: { type: 'number', required: true },
                height: { type: 'number', required: true },
              },
            },
          },
        },
        render: (args, value) => {
          if (value.ok === false || value.path === undefined) {
            return [{ type: 'text', text: `pcwork_snapshot 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}`.trim() }]
          }
          const dims = typeof value.width === 'number' && typeof value.height === 'number'
            ? ` (${value.width}×${value.height})`
            : ''
          const scale = typeof value.imageScale === 'number' && value.imageScale < 1 ? ` imageScale=${value.imageScale}` : ''
          const skipped = typeof value.cropSkipped === 'string' ? ' 未裁剪' : ''
          const obs = value.observationId ?? value.observation
          const observation = typeof obs === 'string' && obs.length > 0
            ? ` observation=${obs}`
            : ''
          const text = { type: 'text', text: `${value.path}${dims}${scale}${skipped}${observation}` }
          if (value.image !== null && typeof value.image === 'object' && typeof value.image.attachmentId === 'string') {
            return [text, { type: 'image', attachment: value.image }]
          }
          return [text]
        },
      },
      // 只读：抓帧不改桌面状态，几路并发没有冲突（落盘文件名带时间戳）
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: 'snapshot', hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const value = await timed('pcwork_snapshot', 'shot', () => sessions.act({
          desktop: args.desktop,
          command: 'snapshot',
          params: {
            hwnd: args.hwnd,
            allowElevate: args.allowElevate,
            rect: args.rect,
            maxDimension: args.maxDimension,
          },
            permit: permitOf(guard.ticket),
          }, ownerOf(exec), agentIdentityOf(exec)))
        return await attachSnapshotImage(ctx, exec, settle(guard.ticket, value), snapshotRoutes)
      },
    })))
  }

  if (platformSupported && config.exposeInputTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_input',
      description: "执行真实键鼠输入，坐标取当前截取画面的像素；截图缩放过时先除以 imageScale。normalized 或 relative 为真时坐标是 0 到 999 的千分比，按最近一次截取画面的宽高换算。keydown/keyup 与 mousedown/mouseup 分开按下和抬起，松开前一直按着，只支持独立桌面；还按着时回包的 held 列着这些键，用户接管或会话关闭时按相反顺序松开。",
      parameters: {
        action: {
          type: 'string',
          enum: ['move', 'click', 'type', 'paste', 'key', 'keydown', 'keyup', 'mousedown', 'mouseup', 'launch', 'moveRelative', 'wheel', 'drag', 'chord', 'hold'],
          description: '输入类型；paste 先把文本写进独立桌面剪贴板再按 Ctrl+V（仅独立桌面）；组合键用 key+modifiers 或 chord（主桌面 key 只发单键）；keydown/keyup 与 mousedown/mouseup 仅独立桌面',
          required: true,
        },
        desktop: DESKTOP_PARAM,
        observation: OBSERVATION_PARAM,
        hwnd: { type: 'number', description: '主桌面：动作的目标窗口' },
        grantToken: GRANT_TOKEN_PARAM,
        lane: { type: 'string', enum: ['auto', 'automation', 'pen', 'message', 'foreground'], description: '主桌面：强制投递档位，默认 auto' },
        allowForeground: { type: 'boolean', description: '主桌面：允许抢前台' },
        allowTakeover: { type: 'boolean', description: '用户已同意接管时带' },
        allowElevate: { type: 'boolean', description: '用户已同意提权时带' },
        ackRisk: ACK_RISK_PARAM,
        via: { type: 'string', enum: ['auto', 'low', 'medium'], description: '投递通道，auto 自动升到 Medium' },
        elevated: { type: 'boolean', description: '独立桌面：走 High 通道（需启动器）' },
        normalized: { type: 'boolean', description: '千分比坐标推荐写法（等价 relative: true）：x/y、x1/y1、x2/y2 读作 0 到 999，参照最近一次截取画面的宽高；没有截取过回 screenshot_required' },
        relative: { type: 'boolean', description: '兼容写法，等价 normalized: true；新调用建议用 normalized: true' },
        x: { type: 'number', description: 'click/move/hold 的横坐标；mousedown 省略就按在光标当前位置' },
        y: { type: 'number', description: 'click/move/hold 的纵坐标；mousedown 省略就按在光标当前位置' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'click/mousedown/mouseup 使用的按键，默认 left' },
        dx: { type: 'number', description: 'moveRelative 的横向位移' },
        dy: { type: 'number', description: 'moveRelative 的纵向位移' },
        steps: { type: 'number', description: 'moveRelative/drag 的分步数，默认 10/12' },
        x1: { type: 'number', description: 'drag 起点横坐标' },
        y1: { type: 'number', description: 'drag 起点纵坐标' },
        x2: { type: 'number', description: 'drag 终点横坐标' },
        y2: { type: 'number', description: 'drag 终点纵坐标' },
        holdMs: { type: 'number', description: 'drag 按下后的停顿（毫秒），默认 0' },
        ms: { type: 'number', description: 'hold 的按住时长（毫秒），默认 500' },
        delta: { type: 'number', description: '滚动量，一格 120' },
        horizontal: { type: 'boolean', description: '水平滚动，默认 false' },
        modifiers: {
          type: 'array',
          items: { type: 'number' },
          description: '修饰键虚拟键码，Ctrl=17、Shift=16、Alt=18；chord 用它，独立桌面 key 带上它也自动按组合键执行',
        },
        text: { type: 'string', description: 'type 要输入的文本；paste 要粘贴的文本' },
        restore: { type: 'boolean', description: 'paste 后把原剪贴板文本写回，默认 false' },
        vk: { type: 'number', description: 'key/chord/keydown/keyup 的虚拟键码；组合键配 modifiers 传' },
        exe: { type: 'string', description: 'launch 的可执行文件' },
        args: { type: 'string', description: 'launch 的参数' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: renderInputLine(args.action, value) }],
      },
      async execute(args, exec) {
        const guard = guardMain({
          desktop: args.desktop,
          grantToken: args.grantToken,
          needs: [{ action: args.action, hwnd: args.hwnd }],
        }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        // grantToken 只在守卫里消费，不进总线
        const { action, desktop, observation, grantToken, ...rest } = args
        const value = await timed('pcwork_input', action, () => sessions.act({
          desktop, observation, command: action, params: rest, permit: permitOf(guard.ticket),
        }, ownerOf(exec), agentIdentityOf(exec)))
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeInputTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_wait',
      description: "把主桌面交给用户并停下，等用户点「继续」或「收工」；交出去之前先撤租约，回来带新观测。等命令、等界面、等页面都不用它。",
      parameters: {
        desktop: { type: 'string', enum: ['main', 'virtual'], description: '默认 main；独立桌面用 pcwork_handoff' },
        reason: { type: 'string', description: '要用户做什么，牌上只显示前 24 字' },
        hwnd: { type: 'number', description: '接着操作的窗口，取 snapshot 或 preempted 回包的 hwnd' },
        timeoutMs: { type: 'number', description: '最多等多久（毫秒），默认 120000' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{
          type: 'text',
          text: value.ok === false
            ? `pcwork_wait 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}`.trim()
            : `pcwork_wait: ${value.state ?? value.reason}`,
        }],
      },
      async execute(args, exec) {
        const desktop = args.desktop ?? 'main'
        // 交接要用户看屏幕：这条路径不接受令牌，子代理永远走不了
        const guard = guardMain({ desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
        if (desktop === 'main' && reason === '') {
          // 牌子已经摆出来才算真交接；没牌子又没写 reason，就是把它当作等待手段
          const waiting = await sessions.waitingForUser()
          if (waiting === false) return { ...WAIT_WITHOUT_REASON }
        }
        const timeoutMs = Math.max(1000, Math.trunc(args.timeoutMs ?? 120000))
        return await timed('pcwork_wait', 'wait', () => sessions.act({
          desktop,
          command: 'waitUser',
          params: { hwnd: args.hwnd, reason: args.reason, timeoutMs },
          deadlineMs: timeoutMs + 15000,
        }, ownerOf(exec), agentIdentityOf(exec)))
      },
    })))
  }

  if (platformSupported && config.exposeSessionTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_viewer',
      description: "原生观看端：open 在宿主桌面起一个标准窗口，画面直连独立桌面的原帧通道；close 关掉；status 查状态。输入经插件回环桥投递，与 pcwork_input 同一条通道。桌面模式设成窗口模式时 open 先在对话里请求协助，用户同意后直接开窗。",
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status'], description: '要执行的动作', required: true },
        reason: { type: 'string', description: '打开前给用户看的一句话理由，显示在请求协助卡片上' },
        timeoutMs: { type: 'number', description: 'open 最多等用户确认多久（毫秒），默认 120000' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: `pcwork_viewer ${args.action}: ${JSON.stringify(value)}` }],
      },
      isConcurrencySafe: (args) => args.action === 'status',
      async execute(args, exec) {
        return await timed('pcwork_viewer', args.action, async () => {
          if (args.action === 'open') {
            return await sessions.openViewer({
              agent: exec.agent,
              reason: args.reason,
              sessionId: agentIdentityOf(exec).sessionId,
              timeoutMs: args.timeoutMs,
            })
          }
          if (args.action === 'close') return await sessions.closeViewer()
          return await sessions.viewerStatus()
        })
      },
    })))
  }
}
