import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createPreviewMirror } from '../lib/mirror.js'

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

/** 起一个镜像，返回地址；连接服务用固定 token 换 cookie */
function startMirror(origin) {
  return new Promise((resolve) => {
    const mirror = createPreviewMirror({
      origin,
      route: ROUTE,
      previewKey: () => KEY,
      connection: { authenticatedUrl: (base) => `${base}?token=secret` },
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
