// PCWork 插件入口：把「独立子会话 + 会话内 helper」封装成 15 个模型可见的工具，
// 并把实时预览挂到 DSH 自己的 HTTP 服务上。所有可调参数都从 Config 来，代码里不留运行期常量。
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createTimed, MetricsRecorder } from './metrics.js'
import { createCuaProbe } from './cua.js'
import { withActivityNotice } from './main-activity.js'
import { resolveOptions } from './options.js'
import { isSupportedPlatform, platformUnsupportedMessage } from './platform.js'
import { SessionManager } from './session.js'
import { registerRoutes } from './routes.js'
import { registerSystemPrompt } from './system-prompt.js'
import { createSkillGate, registerDesktopSkill } from './skill.js'
import { createBrowserMode } from './browser-mode.js'
import { createBrowserExtManager } from './browser-ext/index.js'
import { installExtensionHosts, uninstallExtensionHosts } from './browser-ext/host-install.js'
import { createToolRuntime } from './tool-runtime.js'
import { registerExecTools } from './tools-exec.js'
import { registerGrantTools } from './tools-grant.js'
import { registerSessionTools } from './tools-session.js'
import { registerUiTools } from './tools-ui.js'

export { Config } from './config.js'
export { filterProbeResult, renderTreeText } from './ui-tree.js'
export { browserToolSpec } from './tools-exec.js'
export { uiToolSpec } from './tools-ui.js'

export const inject = ['tools', 'subprocess']

export function apply(ctx, config) {
  const options = resolveOptions(config)
  // 后端只有 Windows 实现：其余平台不注册工具，模型不该看到调不通的能力；
  // 面板与 API 照常挂载，用户从面板里能看到原因。
  const platformSupported = isSupportedPlatform()
  if (!platformSupported) ctx.logger?.warn?.(`[pcwork] ${platformUnsupportedMessage()}`)
  const sessions = new SessionManager(ctx, options)
  // 浏览器槽位先于工具注册决定：dsh-browser 在时让出，不抢它的 browserUse 登记。
  const browserMode = createBrowserMode(ctx, options.browserMode)
  sessions.browserMode = browserMode
  sessions.dshBrowserDetected = typeof ctx.tools?.get === 'function' && ctx.tools.get('browser_status') !== undefined
  const browserExt = createBrowserExtManager({ options, logger: ctx.logger })
  sessions.browserExt = browserExt
  let vendorProbe = Promise.resolve()
  if (platformSupported && options.browserMode === 'extension') {
    vendorProbe = browserExt.discoverVendor().catch((error) => ctx.logger?.warn?.(`[pcwork] 探测原厂浏览器桥失败：${error.message}`))
  }
  const shouldInstallHosts = platformSupported && options.browserMode === 'extension' && browserMode.status().status !== 'provider-conflict'
  let hostsInstall = Promise.resolve()
  if (shouldInstallHosts) {
    // 选择扩展模式才写 HKCU 的 host 清单；原厂 host 存在时 installer 会跳过。
    hostsInstall = installExtensionHosts({ stateDir: options.stateDir, logger: ctx.logger }).catch((error) => {
      ctx.logger?.warn?.(`[pcwork] 安装浏览器扩展 host 失败：${error.message}`)
    })
  }
  // 每次工具调用都过这一层：计时、把 ms 写入回包、失败也落一行埋点。
  // 埋点是旁路，不 await、不抛错；工具该获取到的错误照旧。
  const metrics = new MetricsRecorder(options, ctx.logger)
  const timed = createTimed(metrics)
  // defineTool 在业务体之前抛 INVALID_ARGS，timed 看不到；只补记这类拒绝，业务体失败仍由 timed 记，不重复计数
  ctx.effect(() => ctx.on('tools/result', (exec, result) => {
    if (!exec?.name?.startsWith('pcwork_') || result?.isError !== true || result?.error?.info?.code !== 'INVALID_ARGS') return
    const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments : undefined
    metrics.record({
      tool: exec.name,
      action: typeof args?.action === 'string' ? args.action : exec.name === 'pcwork_ui_steps' ? 'run' : 'INVALID_ARGS',
      ok: false,
      error: 'INVALID_ARGS',
      detail: String(result.error.message ?? '').slice(0, 500),
    })
  }), 'pcwork: invalid-args metrics')
  // 清掉上次崩溃/强杀留下的登录项：不留到下一次子会话登录时去拉起野 helper
  if (platformSupported) {
    void sessions.init().catch((error) => ctx.logger?.warn?.(`[pcwork] 启动清理失败：${error.message}`))
  }

  // 设置页写的是持久化配置。volatile 字段改动不重载插件，只发一次 loader/volatile-update，
  // 这里把新值同步给正在跑的会话；会话关着的那部分自然留作下次 open 的默认。
  let applied = {
    streamCodec: options.streamCodec,
    streamTransport: options.streamTransport,
    streamFps: options.streamFps,
    streamWidth: options.streamWidth,
    streamHeight: options.streamHeight,
    desktopWidth: options.desktopWidth,
    desktopHeight: options.desktopHeight,
    pipMode: options.pipMode,
    previewAspect: options.previewAspect,
    previewMode: options.previewMode,
    idleCloseSeconds: options.idleCloseSeconds,
    idleRenewMaxSeconds: options.idleRenewMaxSeconds,
    browserPath: options.browserPath,
    browserDriver: options.browserDriver,
    passwordMode: options.passwordMode,
    passwordEnvVar: options.passwordEnvVar,
    keepSessionWhenClosed: options.keepSessionWhenClosed,
    takeOverForeignChildSession: options.takeOverForeignChildSession,
    mainDesktopHud: options.mainDesktopHud,
    mainDesktopElevate: options.mainDesktopElevate,
    sessionHud: options.sessionHud,
    windowAutoPark: options.windowAutoPark,
    execPromoteOnTimeout: options.execPromoteOnTimeout,
    inputQuietMs: options.inputQuietMs,
    inputQuietMaxWaitMs: options.inputQuietMaxWaitMs,
    uiEffectWaitMs: options.uiEffectWaitMs,
    streamBitrate: options.streamBitrate,
    ffmpegPath: options.ffmpegPath,
  }
  /** 设置页新提升为 volatile 的 10 个字段：变化时统一经 applyLiveOptions 落点 */
  const liveKeys = [
    'mainDesktopHud', 'mainDesktopElevate', 'sessionHud', 'windowAutoPark', 'execPromoteOnTimeout',
    'inputQuietMs', 'inputQuietMaxWaitMs', 'uiEffectWaitMs', 'streamBitrate', 'ffmpegPath',
  ]
  ctx.effect(() => ctx.on('loader/volatile-update', () => {
    const next = resolveOptions(config)
    if (next.streamCodec !== applied.streamCodec || next.streamFps !== applied.streamFps
      || next.streamWidth !== applied.streamWidth || next.streamHeight !== applied.streamHeight
      || next.streamBitrate !== applied.streamBitrate) {
      applied = {
        ...applied,
        streamCodec: next.streamCodec,
        streamFps: next.streamFps,
        streamWidth: next.streamWidth,
        streamHeight: next.streamHeight,
        streamBitrate: next.streamBitrate,
      }
      void sessions.setStream({
        codec: next.streamCodec,
        fps: next.streamFps,
        width: next.streamWidth,
        height: next.streamHeight,
        bitrate: next.streamBitrate,
      })
        .catch((error) => ctx.logger?.warn?.(`[pcwork] 应用出流设置失败：${error.message}`))
    }
    if (next.desktopWidth !== applied.desktopWidth || next.desktopHeight !== applied.desktopHeight) {
      applied = { ...applied, desktopWidth: next.desktopWidth, desktopHeight: next.desktopHeight }
      void sessions.applyDesktopSize(next.desktopWidth, next.desktopHeight)
        .catch((error) => ctx.logger?.warn?.(`[pcwork] 应用桌面尺寸失败：${error.message}`))
    }
    if (next.streamTransport !== applied.streamTransport) {
      applied = { ...applied, streamTransport: next.streamTransport }
      sessions.setStreamTransport(next.streamTransport)
    }
    if (next.pipMode !== applied.pipMode) {
      applied = { ...applied, pipMode: next.pipMode }
      sessions.setPipMode(next.pipMode)
    }
    if (next.previewAspect !== applied.previewAspect) {
      applied = { ...applied, previewAspect: next.previewAspect }
      sessions.setPreviewAspect(next.previewAspect)
    }
    if (next.previewMode !== applied.previewMode) {
      applied = { ...applied, previewMode: next.previewMode }
      sessions.setPreviewMode(next.previewMode)
    }
    if (next.idleCloseSeconds !== applied.idleCloseSeconds || next.idleRenewMaxSeconds !== applied.idleRenewMaxSeconds) {
      applied = {
        ...applied,
        idleCloseSeconds: next.idleCloseSeconds,
        idleRenewMaxSeconds: next.idleRenewMaxSeconds,
      }
      sessions.setIdleLimits(next.idleCloseSeconds, next.idleRenewMaxSeconds)
    }
    if (next.browserPath !== applied.browserPath || next.browserDriver !== applied.browserDriver) {
      applied = { ...applied, browserPath: next.browserPath, browserDriver: next.browserDriver }
      sessions.setBrowserConfig(next.browserPath, next.browserDriver)
    }
    if (next.passwordMode !== applied.passwordMode || next.passwordEnvVar !== applied.passwordEnvVar) {
      applied = { ...applied, passwordMode: next.passwordMode, passwordEnvVar: next.passwordEnvVar }
      sessions.setCredential(next.passwordMode, next.passwordEnvVar)
    }
    if (next.keepSessionWhenClosed !== applied.keepSessionWhenClosed
      || next.takeOverForeignChildSession !== applied.takeOverForeignChildSession) {
      applied = {
        ...applied,
        keepSessionWhenClosed: next.keepSessionWhenClosed,
        takeOverForeignChildSession: next.takeOverForeignChildSession,
      }
      sessions.setSessionPolicy(next.keepSessionWhenClosed, next.takeOverForeignChildSession)
    }
    const changed = liveKeys.filter((key) => next[key] !== applied[key])
    if (changed.length > 0) {
      sessions.applyLiveOptions(next)
      applied = { ...applied, ...Object.fromEntries(changed.map((key) => [key, next[key]])) }
    }
  }), 'pcwork: volatile settings')

  // 开桌面之前先要求读过决策手册；技能没注册成功时闸门自动关掉
  const skillGate = createSkillGate({ ctx })
  registerDesktopSkill({ ctx, gate: skillGate, config })
  const runtime = createToolRuntime({ ctx, skillGate })
  // 子会话收工（含被中断）后它名下的令牌与常允许一起收掉：留着其他用户也用不到，只会把账记糊
  ctx.effect(() => ctx.on('subagent/end', (info) => runtime.revokeForSubagent(info?.id)), 'pcwork: grants')

  // 官方 CUA 装上之后用户自己的桌面归它，本插件的主桌面通道降为回退；判定每请求求值
  registerSystemPrompt(ctx, () => applied, createCuaProbe({ ctx }), {
    exposes: (flag) => platformSupported && Boolean(config?.[flag]),
  })

  // Agent 那边的动静也算「在用」：回合与任何工具调用都重置倒计时，工具在途时到期也不收。
  // 会话号要一起传下去：别处的 Agent 排队查 status 不该把持有者的倒计时续上。
  ctx.effect(() => ctx.on('session/event', (session, event) => sessions.noteHostEvent(session?.id ?? session?.header?.id, event)), 'pcwork: host activity')

  // 用户在主桌面上动过键鼠：下一轮输入之前提醒一次，避免 Agent 依据旧观测继续操作
  ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    const rows = await sessions.mainActivityNotice(payload?.agent?.id).catch(() => [])
    return withActivityNotice(decision, rows, createUserMessage)
  }), 'pcwork: main activity notice')

  registerSessionTools({ ctx, config, platformSupported, sessions, timed, runtime })
  registerExecTools({ ctx, config, platformSupported, sessions, timed, runtime, options, browserExt })
  registerUiTools({ ctx, config, platformSupported, sessions, timed, runtime })
  registerGrantTools({ ctx, config, platformSupported, sessions, timed, runtime, options })

  registerRoutes(ctx, { sessions, options, browserExt })

  // 卸载插件（或 reload）时把侧车、helper、登录项一并收掉
  ctx.effect(() => async () => {
    // 先把队列里的埋点排空再拆会话：最后几行正好是「关掉了没有」
    await metrics.close().catch(() => {})
    browserExt.dispose()
    // 启动期的 host 安装与原厂探测落定后再拆连接，避免 dispose 后又写回文件或挂上新连接
    await Promise.all([hostsInstall, vendorProbe])
    browserExt.dispose()
    const cleanupHosts = shouldInstallHosts
      ? uninstallExtensionHosts({ stateDir: options.stateDir }).catch(() => {})
      : Promise.resolve()
    await Promise.all([sessions.dispose(), cleanupHosts])
  })
}
