import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createHash, createHmac } from 'node:crypto'
import { createPreviewMirror } from '../lib/mirror.js'
import { collectHostEntryUrl, registerHostEntry } from '../lib/host-entry.js'
import { createApiHandler } from '../lib/api.js'

const ROUTE = '/pcwork/preview'
const KEY = 'k'.repeat(32)

/** 假宿主：记下收到的请求，根路径签 cookie，其它路径回显请求头 */
function startHost() {
  const seen = []
  const server = http.createServer((request, response) => {
    seen.push({ url: request.url, host: request.headers.host, cookie: request.headers.cookie })
    if (request.url.startsWith('/?token=')) {
      response.writeHead(303, {
        location: './',
        'set-cookie': 'dsh-test=cookie-value; Path=/; HttpOnly; SameSite=Strict',
      })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ url: request.url, host: request.headers.host }))
  })
  server.on('upgrade', (request, socket) => {
    seen.push({ upgrade: request.url, host: request.headers.host })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.pipe(socket)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, seen, port: server.address().port })
    })
  })
}

/** 起一个镜像，返回地址；宿主入口地址里带固定 launch token */
function startMirror(origin) {
  return new Promise((resolve) => {
    const mirror = createPreviewMirror({
      origin,
      route: ROUTE,
      previewKey: () => KEY,
      entryUrl: () => 'http://127.0.0.1:1/?token=secret',
      onListen: (url) => { resolve({ mirror, url }) },
    })
  })
}

test('镜像用预览凭据换登录 cookie 再跳到目标页', async (t) => {
  const host = await startHost()
  const { mirror, url } = await startMirror(`http://127.0.0.1:${host.port}`)
  t.after(() => {
    mirror.close()
    host.server.close()
  })
  const enter = `${url}${ROUTE}/enter?k=${KEY}&to=${encodeURIComponent(`${ROUTE}/?k=${KEY}`)}`
  const answer = await fetch(enter, { redirect: 'manual' })
  assert.equal(answer.status, 303)
  assert.equal(answer.headers.get('location'), `${ROUTE}/?k=${KEY}`)
  assert.match(answer.headers.get('set-cookie'), /^dsh-test=cookie-value;/)
  // 宿主看到的 Host 是镜像端口，cookie 也就按这个权威签发
  const minted = host.seen.find((entry) => entry.url.startsWith('/?token='))
  assert.equal(minted.host, url.replace('http://', ''))
})

test('镜像拒绝错误的预览凭据与越界目标', async (t) => {
  const host = await startHost()
  const { mirror, url } = await startMirror(`http://127.0.0.1:${host.port}`)
  t.after(() => {
    mirror.close()
    host.server.close()
  })
  const wrongKey = await fetch(`${url}${ROUTE}/enter?k=nope&to=${encodeURIComponent(`${ROUTE}/`)}`, { redirect: 'manual' })
  assert.equal(wrongKey.status, 403)
  const outside = await fetch(`${url}${ROUTE}/enter?k=${KEY}&to=${encodeURIComponent('/pcwork/api/state')}`, { redirect: 'manual' })
  assert.equal(outside.status, 400)
  assert.equal(host.seen.length, 0)
})

test('镜像把预览前缀原样转给宿主', async (t) => {
  const host = await startHost()
  const { mirror, url } = await startMirror(`http://127.0.0.1:${host.port}`)
  t.after(() => {
    mirror.close()
    host.server.close()
  })
  const answer = await fetch(`${url}${ROUTE}/?k=${KEY}`, { headers: { cookie: 'dsh-test=cookie-value' } })
  assert.equal(answer.status, 200)
  const body = await answer.json()
  assert.equal(body.url, `${ROUTE}/?k=${KEY}`)
  assert.equal(body.host, url.replace('http://', ''))
  assert.equal(host.seen[0].cookie, 'dsh-test=cookie-value')
})

test('镜像只转发预览前缀，其它路径一律 404', async (t) => {
  const host = await startHost()
  const { mirror, url } = await startMirror(`http://127.0.0.1:${host.port}`)
  t.after(() => {
    mirror.close()
    host.server.close()
  })
  assert.equal((await fetch(`${url}/pcwork/api/state`)).status, 404)
  assert.equal((await fetch(`${url}/`)).status, 404)
  assert.equal(host.seen.length, 0)
})

test('镜像转发 WebSocket 升级', async (t) => {
  const host = await startHost()
  const { mirror, url } = await startMirror(`http://127.0.0.1:${host.port}`)
  t.after(() => {
    mirror.close()
    host.server.close()
  })
  const port = Number(url.split(':').pop())
  const head = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${ROUTE}/stream.ws?k=${KEY} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      )
    })
    socket.once('data', (chunk) => {
      socket.destroy()
      resolve(chunk.toString('latin1'))
    })
    socket.on('error', reject)
  })
  assert.match(head, /^HTTP\/1\.1 101 /)
  assert.equal(host.seen.at(-1).upgrade, `${ROUTE}/stream.ws?k=${KEY}`)
  assert.equal(host.seen.at(-1).host, `127.0.0.1:${port}`)
})

/** 复刻宿主 dsh-host-authentication-token 的规则：authority=Host含端口、cookieName(authority)、payload.authority 绑定 */
function authorityOf(request) {
  return new URL(`http://${request.headers.host}`).host
}

function authorityCookieName(authority) {
  return `dsh-auth-${createHash('sha256').update(authority).digest('base64url')}`
}

/** 模拟带鉴权与 Set-Cookie 的真实宿主 + Cordis 同步 emit 事件总线 */
function startAuthenticatingHost({ launchToken = 'launch-secret-token', multiCookie = false } = {}) {
  const secret = 'host-session-signing-secret'
  const seen = { exchanges: [], authedHttp: [], authedUpgrade: [], rejectedHttp: 0 }
  const tokenFor = (authority) => {
    const nonce = `n${authority.length}`
    const mac = createHmac('sha256', secret).update(`${nonce}.${authority}`).digest('base64url')
    return `${nonce}.${mac}`
  }
  const verifyCookieHeader = (rawCookie, authority) => {
    if (typeof rawCookie !== 'string') return false
    const expectedName = authorityCookieName(authority)
    const pairs = rawCookie.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
      const eq = part.indexOf('=')
      return eq < 0 ? [part, ''] : [part.slice(0, eq), part.slice(eq + 1)]
    })
    const found = pairs.filter(([name]) => name === expectedName).at(-1)
    if (found === undefined) return false
    const value = found[1]
    const parts = value.split('.')
    if (parts.length !== 2) return false
    const expectedMac = createHmac('sha256', secret).update(`${parts[0]}.${authority}`).digest('base64url')
    return parts[1] === expectedMac
  }
  // 与 dsh-client-connection isTrustedApiRequest 一致：Host 回环即放行，Origin 有则必须与 Host 同权威
  const trustedFence = (request) => {
    const authority = authorityOf(request)
    const url = new URL(`http://${authority}`)
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return false
    if (request.headers['sec-fetch-site'] === 'cross-site') return false
    if (request.headers.origin !== undefined && request.headers.origin !== `http://${authority}`) return false
    return true
  }

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
    if (url.pathname === '/' && url.searchParams.get('token') === launchToken) {
      const authority = authorityOf(request)
      const minted = `${authorityCookieName(authority)}=${tokenFor(authority)}; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict`
      seen.exchanges.push({ authority, cookieName: authorityCookieName(authority), hostHeader: request.headers.host })
      // exchange 允许返回 [minted, ...superseded]；这里多给一个其它 authority 的清理 cookie 验证数组透传
      const cookies = multiCookie
        ? [minted, `${authorityCookieName('127.0.0.1:1')}=stale; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`]
        : [minted]
      response.writeHead(303, { location: './', 'set-cookie': cookies })
      response.end()
      return
    }
    if (url.pathname.startsWith(ROUTE + '/')) {
      const authority = authorityOf(request)
      const ok = trustedFence(request) && verifyCookieHeader(request.headers.cookie, authority)
      if (!ok) {
        seen.rejectedHttp += 1
        response.writeHead(401, { 'content-type': 'text/plain' })
        response.end('unauthorized')
        return
      }
      seen.authedHttp.push({ url: request.url, authority, host: request.headers.host })
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<!doctype html><title>viewer-ok</title>')
      return
    }
    response.writeHead(404)
    response.end()
  })
  const upgradedSockets = new Set()
  server.on('upgrade', (request, socket) => {
    upgradedSockets.add(socket)
    socket.on('close', () => upgradedSockets.delete(socket))
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`)
    const authority = authorityOf(request)
    if (!url.pathname.startsWith(ROUTE + '/') || !trustedFence(request) || !verifyCookieHeader(request.headers.cookie, authority)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    seen.authedUpgrade.push({ url: request.url, authority, host: request.headers.host })
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('end', () => socket.end())
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const origin = `http://127.0.0.1:${server.address().port}`
      // Cordis 同步 emit：按注册顺序调用监听器，所有监听器跑完 entries 才完整
      const listeners = []
      const bus = {
        webServer: { getOrigin: () => origin },
        on(event, fn) { if (event === 'webserver/entry-url') listeners.push(fn) },
        emit(target, event, baseUrl, entries) {
          if (target !== bus.webServer || event !== 'webserver/entry-url') throw new Error('unexpected emit')
          for (const fn of [...listeners]) fn(baseUrl, entries)
        },
      }
      // 宿主 token 插件监听器：与 dsh-host-authentication-token 一样往 entries push authenticatedUrl
      const tokenListener = (baseUrl, entries) => {
        const url = new URL(baseUrl)
        url.pathname = '/'
        url.searchParams.set('token', launchToken)
        entries.push({ label: 'dsh web', url: url.href, open: true })
      }
      resolve({ server, origin, seen, bus, tokenListener, upgradedSockets })
    })
  })
}

for (const multiCookie of [false, true]) {
  test(`/assist/open、/assist/:id/viewer 与镜像 /enter 全链路（multiCookie=${multiCookie}）：换票 303 后能过宿主鉴权拿到 200 与 WS 101`, async (t) => {
    const host = await startAuthenticatingHost({ multiCookie })

    // 场景 1：宿主一次性公告发生在 PCWork 加载前 → 被动缓存为空（旧代码在此拿 '' 导致 503）
    // 场景 2：PCWork 被动监听器排在 token 监听器之前 → 被动监听时 entries 还是空的
    const bus = host.bus
    bus.emit(bus.webServer, 'webserver/entry-url', host.origin, [])
    registerHostEntry({ on: (event, fn) => bus.on(event, fn) }) // PCWork 先注册（早于 token 监听器）
    bus.on('webserver/entry-url', host.tokenListener)
    // 用 host-entry 的主动收集函数当 mirror.entryUrl
    const ctx = {
      webServer: bus.webServer,
      get: (name) => (name === 'webServer' ? bus.webServer : undefined),
      emit: (target, event, baseUrl, entries) => bus.emit(target, event, baseUrl, entries),
    }

    const mirror = createPreviewMirror({
      origin: host.origin,
      route: ROUTE,
      previewKey: () => KEY,
      entryUrl: () => collectHostEntryUrl(ctx, host.origin),
      onListen: () => {},
    })
    await new Promise((resolve) => {
      if (mirror.url !== '') return resolve()
      const timer = setInterval(() => { if (mirror.url !== '') { clearInterval(timer); resolve() } }, 10)
    })

    const options = { apiRoute: '/pcwork/api', previewRoute: ROUTE }
    const viewerUrl = `http://127.0.0.1:${new URL(host.origin).port}${ROUTE}/viewer/?ticket=live-ticket`
    const assistRequest = {
      id: 'assist-m1', sessionId: 's-desk', state: 'pending', mode: 'manual', target: 'desktop', desktop: 'virtual',
      title: '接管独立桌面', message: '', actionLabel: '完成', hasViewer: true, createdAt: 1,
    }
    const sessions = {
      previewKey: KEY,
      assistState: () => ({ ok: true, requests: [assistRequest] }),
      openManualAssist: async ({ sessionId } = {}) => ({ ok: true, reused: false, assist: { ...assistRequest, sessionId: sessionId ?? 's-desk' } }),
      assistViewer: async ({ id, sessionId } = {}) => {
        if (id !== assistRequest.id) return { ok: false, reason: 'assist_not_found', detail: '不存在' }
        if (sessionId !== 's-desk') return { ok: false, reason: 'assist_forbidden', detail: '归属不符' }
        return { ok: true, id, viewer: { url: viewerUrl } }
      },
    }
    const apiHandler = createApiHandler({ sessions, options, previewOpenUrl: () => viewerUrl, mirrorUrl: () => mirror.url })
    const apiServer = http.createServer((request, response) => { void apiHandler(request, response) })
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve))
    const apiBase = `http://127.0.0.1:${apiServer.address().port}`
    // 注意 node:test 的 t.after 按注册顺序执行：统一在一个收尾里先关镜像再关宿主与 apiServer，
    // 并主动销毁已升级的隧道 socket（http.Server 的 close/closeAllConnections 不管 upgrade 后的裸 socket）
    t.after(async () => {
      mirror.close()
      apiServer.closeAllConnections?.()
      host.server.closeAllConnections?.()
      for (const socket of host.upgradedSockets) socket.destroy()
      const closed = Promise.all([
        new Promise((resolve) => apiServer.close(resolve)),
        new Promise((resolve) => host.server.close(resolve)),
      ])
      await closed
    })

    // 桌面端（非宿主端口）拉取 viewer：按需接口与 /assist/open 返回相同且带 mirror
    const list = await (await fetch(`${apiBase}${options.apiRoute}/assist`)).json()
    assert.equal(list.requests[0].viewer, undefined, '列表不带票')
    const fromOpen = await (await fetch(`${apiBase}${options.apiRoute}/assist/open?session=s-desk`, { method: 'POST' })).json()
    const fromPull = await (await fetch(`${apiBase}${options.apiRoute}/assist/assist-m1/viewer?session=s-desk`)).json()
    assert.equal(typeof fromPull.viewer.mirror, 'string')
    assert.deepEqual(fromOpen.assist.viewer, fromPull.viewer, '两条取画面入口返回的 viewer+mirror 一致')
    assert.match(fromPull.viewer.mirror, new RegExp(`^${mirror.url.replaceAll('.', '\\.')}${ROUTE}/enter\\?`))
    assert.ok(!JSON.stringify(list).includes('ticket='))

    // 浏览器跟着 mirror 地址走：/enter 303 换到镜像 authority 的登录 cookie（旧行为这里 503 Not ready）
    const enterAnswer = await fetch(fromPull.viewer.mirror, { redirect: 'manual' })
    assert.equal(enterAnswer.status, 303, '/enter 必须成功换票而不是 503')
    const location = enterAnswer.headers.get('location')
    assert.ok(location.startsWith(`${ROUTE}/viewer/`))
    assert.equal(new URL(location, mirror.url).origin, mirror.url, '跳转留在镜像 origin，由镜像 forward 给宿主')

    const rawSetCookies = enterAnswer.headers.getSetCookie()
    assert.ok(rawSetCookies.length >= 1)
    // 模拟浏览器 cookie jar：Max-Age=0 的删除，其余按名保存
    const jar = new Map()
    for (const line of rawSetCookies) {
      const pair = line.split(';')[0]
      const eq = pair.indexOf('=')
      const name = pair.slice(0, eq)
      if (/Max-Age=0/i.test(line)) jar.delete(name)
      else jar.set(name, pair)
    }
    const cookieHeader = [...jar.values()].join('; ')
    const mirrorAuthority = new URL(mirror.url).host
    assert.ok(jar.has(authorityCookieName(mirrorAuthority)), 'cookie 名字必须对应镜像端口 authority 而不是宿主端口')
    assert.equal(host.seen.exchanges.at(-1).authority, mirrorAuthority, 'mintCookie 打宿主端口但 Host 写镜像权威，宿主按镜像权威签发')

    const targetOnMirror = new URL(location, mirror.url).href
    const noCookie = await fetch(targetOnMirror, { redirect: 'manual' })
    assert.equal(noCookie.status, 401, '不经 /enter 不带 cookie 直接打 viewer 页会被宿主拒绝（证明鉴权是真的）')

    const authedPage = await fetch(targetOnMirror, { headers: { cookie: cookieHeader, 'sec-fetch-site': 'same-origin' } })
    assert.equal(authedPage.status, 200, '/enter 之后带 cookie 访问受保护 viewer 页必须 200')
    assert.match(await authedPage.text(), /viewer-ok/)

    // 跨域围栏检查：带跨站 sec-fetch-site 即使带 cookie 也被拒绝
    const crossSite = await fetch(targetOnMirror, { headers: { cookie: cookieHeader, 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSite.status, 401)

    // WebSocket 升级经镜像 upgrade 透传（viewer 页 Origin 是镜像 origin）也过 cookie 与围栏
    const wsResult = await new Promise((resolve, reject) => {
      const req = http.request(`${mirror.url}${ROUTE}/viewer.ws?ticket=live-ticket`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': Buffer.from('mirror-ws-auth-check').toString('base64'),
          origin: mirror.url,
          cookie: cookieHeader,
        },
      })
      req.on('upgrade', (response, socket) => { socket.destroy(); resolve(101) })
      req.on('response', (response) => { response.resume(); resolve(response.statusCode) })
      req.on('error', reject)
      req.end()
    })
    assert.equal(wsResult, 101, 'viewer.ws 经镜像透传后用镜像 cookie 鉴权通过')
    assert.equal(host.seen.authedUpgrade.at(-1).authority, mirrorAuthority)
  })
}
