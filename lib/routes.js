/**
 * 预览、面板 API 与 boot 配置的宿主 HTTP 路由。
 */
import { createApiHandler } from './api.js'
import { externalOpenUrl } from './external-open.js'
import { createPreviewMirror } from './mirror.js'
import { rejectUpgrade } from './ws.js'

export function registerRoutes(ctx, { sessions, options }) {
  // 预览与面板 API 都挂到宿主 HTTP 服务。webServer 与 connection 都是可选服务：
  // 用 ctx.inject 等它们就绪再注册，否则插件先于它们加载时这条路由会静默丢失。
  // connection.requestRejection 是宿主的信任与登录闸门，跳过它等于把 agent 的桌面
  // 暴露给本机任意进程，所以每条请求都先过一遍。
  let previewMirrorUrl = ''
  ctx.inject(['webServer', 'connection'], (routeCtx) => {
    // 桌面端内置浏览器只放行非宿主端口，预览页与接手页靠这个回环镜像才能打开
    routeCtx.effect(() => {
      const origin = routeCtx.webServer.getOrigin?.() ?? ''
      const mirror = createPreviewMirror({
        origin,
        route: options.previewRoute,
        previewKey: () => sessions.previewKey,
        connection: routeCtx.connection,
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
      resource: (request) => {
        const rejection = routeCtx.connection.requestRejection({ headers: request.headers })
        if (rejection !== undefined) {
          return Promise.resolve(new Response('Unauthorized', { status: rejection }))
        }
        return sessions.proxyPreview(request)
      },
    }), 'pcwork: preview route')

    // 预览页本身是 GET，流走同一前缀下的 WebSocket：'resource' 只接 GET/HEAD，
    // 升级请求必须单独注册到 webServer 的 upgrade 表（精确匹配，无匹配的会被直接断开）。
    // 认证闸门与 HTTP 路由一致：requestRejection 过 Host/Origin 围栏和登录凭证，
    // 不 claim socket（那是 API 对等体的语义，预览只需要读）。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/stream.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachPreviewStream(request, socket, head)
      },
    }), 'pcwork: preview stream')

    // WebRTC 信令：和预览流共用 Host/登录闸门，票据在 endpoint 内校验。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/webrtc.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachWebRtcSignal(request, socket, head)
      },
    }), 'pcwork: webrtc signal')

    // 接手页的输入通道：票据在连上后的第一条 auth 消息里，升级路由只做认证闸门。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/viewer.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        sessions.attachViewer(request, socket, head)
      },
    }), 'pcwork: viewer stream')

    // 画中画：无头浏览器的 CDP JPEG 扇出。和接手页一样，先过宿主的信任/登录闸门。
    routeCtx.effect(() => routeCtx.webServer.registerUpgrade({
      path: `${options.previewRoute}/browser.ws`,
      handler: (request, socket, head) => {
        const rejection = routeCtx.connection.requestRejection(request)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection, rejection === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        void sessions.attachBrowserWatch(request, socket, head).catch((error) => {
          rejectUpgrade(socket, error?.status ?? 500, error?.message ?? '画中画流启动失败')
        })
      },
    }), 'pcwork: browser watch')

    // 面板 API 含 open/close/snapshot 三个 POST，resource 只接 GET/HEAD，
    // 因此这里用 handler 自己持有整条响应生命周期（认证闸门在 handler 内）
    routeCtx.effect(() => routeCtx.webServer.register({
      kind: 'prefix',
      path: options.apiRoute,
      handler: createApiHandler({
        sessions,
        options,
        connection: routeCtx.connection,
        logger: ctx.logger,
        // 内置浏览器打不开宿主端口，面板据此换到镜像地址打开预览页与接手页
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
        },
      })
    }), 'pcwork: boot config')
  })
}
