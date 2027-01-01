/**
 * 预览、面板 API 与 boot 配置的宿主 HTTP 路由。
 */
import { createApiHandler } from './api.js'
import { hasDshBrowserStatusTool } from './browser-mode.js'
import { externalOpenUrl } from './external-open.js'
import { collectHostEntryUrl, registerHostEntry } from './host-entry.js'
import { createPreviewMirror } from './mirror.js'
import { rejectUpgrade } from './ws.js'

export function registerRoutes(ctx, { sessions, options, browserExt }) {
  // 预览与面板 API 都挂到宿主 HTTP 服务。webServer 是可选服务：用 ctx.inject 等它就绪
  // 再注册，否则插件先于它加载时这条路由会静默丢失。
  // 认证交给宿主：每条路由默认 auth: 'required'，Host/Origin 围栏与登录 cookie 由宿主
  // 自己查，不通过时回 401/403；这里不再自己挡一遍。
  let previewMirrorUrl = ''
  ctx.inject(['webServer'], (routeCtx) => {
    registerHostEntry(routeCtx)
    // 浏览器扩展 host 通过回环 WebSocket 连回来；会合文件与路由由 manager 自己发布。
    browserExt?.mount?.(routeCtx)

    // 桌面端内置浏览器只放行非宿主端口，预览页与接管页靠这个回环镜像才能打开
    routeCtx.effect(() => {
      const origin = routeCtx.webServer.getOrigin?.() ?? ''
      const mirror = createPreviewMirror({
        origin,
        route: options.previewRoute,
        previewKey: () => sessions.previewKey,
        entryUrl: () => collectHostEntryUrl(routeCtx, origin),
        onListen: (value) => { previewMirrorUrl = value },
        logger: ctx.logger,
      })
      return () => {
        previewMirrorUrl = ''
        mirror.close()
      }
    }, 'pcwork: preview mirror')

    // 预览页与无损帧（shot.png）是纯读取，用 resource 交给宿主统一处理 GET/HEAD
    routeCtx.effect(() => routeCtx.webServer.register({
      kind: 'prefix',
      path: options.previewRoute,
      resource: (request) => sessions.proxyPreview(request),
    }), 'pcwork: preview route')

    // 预览页本身是 GET，流走同一前缀下的 WebSocket：'resource' 只接 GET/HEAD，
    // 升级请求必须单独注册到 webServer 的 upgrade 表（精确匹配，无匹配的会被直接断开）。
    // 认证同样交给宿主的 auth 策略，不通过时宿主在分配前就拒绝升级。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/stream.ws`,
      handler: (request, socket, head) => { sessions.attachPreviewStream(request, socket, head) },
    }), 'pcwork: preview stream')

    // WebRTC 信令：票据在 endpoint 内校验。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/webrtc.ws`,
      handler: (request, socket, head) => { sessions.attachWebRtcSignal(request, socket, head) },
    }), 'pcwork: webrtc signal')

    // 接管页的输入通道：票据在连上后的第一条 auth 消息里。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/viewer.ws`,
      handler: (request, socket, head) => { sessions.attachViewer(request, socket, head) },
    }), 'pcwork: viewer stream')

    // 请求协助的同源事件通道：对话卡片与右侧标签页靠它即时出现与撤下。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/assist.ws`,
      handler: (request, socket, head) => { sessions.attachAssistEvents(request, socket, head) },
    }), 'pcwork: assist events')

    // 画中画：无头浏览器的 CDP JPEG 扇出。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/browser.ws`,
      handler: (request, socket, head) => {
        void sessions.attachBrowserWatch(request, socket, head).catch((error) => {
          rejectUpgrade(socket, error?.status ?? 500, error?.message ?? '画中画流启动失败')
        })
      },
    }), 'pcwork: browser watch')

    // 面板 API 含 open/close/snapshot 三个 POST，resource 只接 GET/HEAD，
    // 因此这里用 handler 自己持有整条响应生命周期。
    routeCtx.effect(() => routeCtx.webServer.register({
      kind: 'prefix',
      path: options.apiRoute,
      handler: createApiHandler({
        sessions,
        options,
        logger: ctx.logger,
        // 首次引导选择浏览器方式：写 profile 配置，由 loader 按非 volatile 字段重载本插件。
        persistBrowserChoice: async ({ browserMode, browserExtension }) => {
          const editor = ctx.get?.('configEditor') ?? ctx.configEditor
          if (!editor || typeof editor.edit !== 'function') throw new Error('配置编辑器不可用，无法保存浏览器方式')
          const entry = editor.entries().find((row) => row.options?.id === 'pcwork')
          if (!entry) throw new Error('找不到 pcwork 配置条目，无法保存浏览器方式')
          await editor.edit(entry, (current) => ({ ...current, browserMode, browserExtension }))
        },
        hasDshBrowserTool: () => hasDshBrowserStatusTool(ctx),
        // 内置浏览器打不开宿主端口，面板据此换到镜像地址打开预览页与接管页
        mirrorUrl: () => previewMirrorUrl,
        // 预览页地址只在服务端算得对：桌面端要先用 launch token 换宿主 cookie
        previewOpenUrl: () => {
          const url = sessions.previewPageUrl()
          // 宿主 HTTP 还没起来时只有路径，新标签页打不开，当作地址不可用
          return url.startsWith('/') ? '' : externalOpenUrl(ctx, url)
        },
      }),
    }), 'pcwork: api routes')

    // 客户端 bundle 不写死任何路径：路由前缀跟着 index 注入下发给页面。
    // 面板在 apply 之后才读这个全局，经典脚本（global 行）先于模块脚本执行，读得到。
    routeCtx.effect(() => routeCtx.on('webserver/index-inject', (table) => {
      table.push({
        kind: 'global',
        name: 'pcworkBoot',
        value: {
          apiRoute: options.apiRoute,
          previewRoute: options.previewRoute,
          previewKey: sessions.previewKey,
          streamUrl: `${options.previewRoute}/stream.ws`,
          snapshotUrl: `${options.apiRoute}/snapshot/latest`,
          browserMode: options.browserMode,
          browserExtension: options.browserExtension,
        },
      })
    }), 'pcwork: boot config')
  })
}
