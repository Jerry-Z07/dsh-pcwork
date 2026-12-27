// 预览镜像：桌面端内置浏览器打不开宿主 origin 的页面，外壳只放行非宿主端口。
// 这里另起一个回环端口，把预览前缀原样转给宿主，Host 头保持镜像端口：
// 宿主的围栏认回环地址，Origin 与 Host 同权威，登录 cookie 按 Host 派生的 authority 签发并校验
// （BrowserAuth 的 cookieName(authority) 与 payload.authority 双重绑定 Host），
// 所以 mintCookie 与 forward/upgrade 都必须保留镜像 Host，不能改写成宿主端口，也不能透传宿主的登录 cookie。
import http from 'node:http'
import net from 'node:net'

/** 镜像上唯一自己处理的路径：签发登录 cookie 再跳到目标页 */
const ENTER_SUFFIX = '/enter'

/**
 * @param {object} options
 * @param {string} options.origin 宿主 HTTP origin，例如 http://127.0.0.1:1145
 * @param {string} options.route 预览路由前缀
 * @param {() => string} options.previewKey 预览凭据，挡住本机其它页面直接进来拿 cookie
 * @param {() => string} options.entryUrl 宿主签发的入口地址（带 launch token），为空时镜像不启用
 * @param {(url: string) => void} [options.onListen] 监听成功后回调镜像 origin
 * @param {object} [options.logger]
 * @returns {{ url: string, close: () => void }}
 */
export function createPreviewMirror(options) {
  const { origin, route, previewKey, entryUrl, onListen, logger } = options
  let upstream
  try {
    upstream = new URL(origin)
  } catch {
    return { url: '', close: () => {} }
  }
  // https 的宿主会用自签证书，进程内自连还得关校验，这里因此不提供镜像
  if (upstream.protocol !== 'http:') return { url: '', close: () => {} }
  if (typeof entryUrl !== 'function') return { url: '', close: () => {} }
  const upstreamPort = Number(upstream.port === '' ? 80 : upstream.port)
  const prefix = `${route}/`
  const enterPath = `${route}${ENTER_SUFFIX}`
  let url = ''

  function refuse(response, status, text) {
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`${text}\n`)
  }

  /** 用宿主的 launch token 换这个权威的登录 cookie，浏览器获取到后就能过宿主的闸门 */
  async function mintCookie() {
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const authority = `127.0.0.1:${port}`
    const entry = entryUrl()
    const token = entry === '' ? null : new URL(entry).searchParams.get('token')
    if (token === null) throw new Error('宿主没有给出 launch token')
    // 直接打宿主端口，Host 头写镜像权威：宿主的 cookie 按 Host 签发，不这么写就落在宿主自己名下。
    // 不带 Cookie 头请求，宿主签发的 set-cookie 全是本次有效凭据（不会混入过期清理用的 Max-Age=0 cookie）。
    return await new Promise((resolve, reject) => {
      const request = http.request({
        host: upstream.hostname,
        port: upstreamPort,
        path: `/?token=${encodeURIComponent(token)}`,
        headers: { host: authority },
        agent: false,
      }, (response) => {
        const raw = response.headers['set-cookie']
        const cookies = Array.isArray(raw) ? raw.filter((value) => typeof value === 'string' && value.length > 0) : []
        response.resume()
        if (response.statusCode !== 303 || cookies.length === 0) {
          reject(new Error(`宿主没有签发登录凭据（${response.statusCode}）`))
          return
        }
        resolve(cookies)
      })
      request.on('error', reject)
      request.end()
    })
  }

  async function enter(requestUrl, response) {
    const key = requestUrl.searchParams.get('k')
    if (key === null || key !== previewKey()) {
      refuse(response, 403, 'Forbidden')
      return
    }
    const to = requestUrl.searchParams.get('to') ?? prefix
    if (!to.startsWith(prefix)) {
      refuse(response, 400, 'Bad target')
      return
    }
    let cookies
    try {
      cookies = await mintCookie()
    } catch (error) {
      logger?.warn?.(`pcwork: 预览镜像登录失败 ${error?.message ?? error}`)
      refuse(response, 503, 'Not ready')
      return
    }
    response.writeHead(303, {
      location: to,
      'set-cookie': cookies.length === 1 ? cookies[0] : cookies,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    })
    response.end()
  }

  function forward(request, response) {
    const headers = { ...request.headers }
    // 每条请求单独建连接，转发 keep-alive 只会让上游多留一个空闲 socket
    delete headers.connection
    const answer = http.request({
      host: upstream.hostname,
      port: upstreamPort,
      method: request.method,
      path: request.url,
      headers,
      agent: false,
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    })
    answer.on('error', (error) => {
      logger?.warn?.(`pcwork: 预览镜像转发失败 ${error.message}`)
      if (!response.headersSent) response.writeHead(502)
      response.end()
    })
    request.pipe(answer)
  }

  const server = http.createServer((request, response) => {
    let requestUrl
    try {
      requestUrl = new URL(request.url ?? '/', 'http://mirror.invalid')
    } catch {
      refuse(response, 400, 'Bad request')
      return
    }
    if (requestUrl.pathname === enterPath) {
      void enter(requestUrl, response)
      return
    }
    if (!requestUrl.pathname.startsWith(prefix)) {
      refuse(response, 404, 'Not found')
      return
    }
    forward(request, response)
  })

  // 预览流与信令都是 WebSocket，升级请求要按原始字节转给宿主，宿主才能自己算握手
  server.on('upgrade', (request, socket, head) => {
    const path = (request.url ?? '/').split('?')[0]
    if (!path.startsWith(prefix)) {
      socket.destroy()
      return
    }
    const answer = net.connect(upstreamPort, upstream.hostname, () => {
      const lines = [`${request.method} ${request.url} HTTP/1.1`]
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`)
      }
      answer.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head !== undefined && head.length > 0) answer.write(head)
      socket.pipe(answer)
      answer.pipe(socket)
    })
    answer.on('error', () => socket.destroy())
    socket.on('error', () => answer.destroy())
    // 任一端关闭（含异常断开只发 close 不发 end）都要收掉另一端，避免半开隧道残留
    answer.on('close', () => socket.destroy())
    socket.on('close', () => answer.destroy())
  })

  server.on('error', (error) => {
    logger?.warn?.(`pcwork: 预览镜像启动失败 ${error.message}`)
  })

  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    url = `http://127.0.0.1:${port}`
    onListen?.(url)
  })

  return {
    get url() {
      return url
    },
    close() {
      server.close()
      server.closeAllConnections?.()
    },
  }
}
