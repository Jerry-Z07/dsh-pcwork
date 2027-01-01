// POST /stream 的校验与接线：面板只发小 JSON，非法参数一律 400，合法参数原样交给会话层
// 外加一条：/state 轮询不能把会话的空闲计时推后
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { createApiHandler } from '../lib/api.js'

const options = {
  apiRoute: '/pcwork/api',
  previewRoute: '/pcwork/preview',
}

/** 起一个只挂 API 的临时服务，返回基址与调用记录 */
async function serve(calls, statusCalls = [], platform, watchCalls = [], previewOpenUrl, desktopCalls = [], overrides = {}) {
  const sessions = {
    status: async (statusOptions) => {
      statusCalls.push(statusOptions)
      return overrides.status ?? { open: false }
    },
    ...(typeof overrides.webRtcState === 'function' ? { webRtcState: overrides.webRtcState } : {}),
    openSession: async (request) => {
      desktopCalls.push({ action: 'open', request })
      return { open: true }
    },
    closeSession: async (actor, request) => {
      desktopCalls.push({ action: 'close', actor, request })
      return { open: false }
    },
    watchState: async () => {
      watchCalls.push(true)
      return {
        ok: true,
        targets: [
          {
            id: 'desktop',
            kind: 'desktop',
            desktop: 'virtual',
            label: '虚拟桌面',
            streamUrl: '/pcwork/preview/stream.ws?pip=1',
            since: '2026-01-01T00:00:00.000Z',
            agent: { id: 'session-1', name: 'lead', kind: 'root' },
            session: { id: 'session-1', title: '演示会话' },
          },
        ],
      }
    },
    previewKey: 'k'.repeat(32),
    get previewMode() {
      return overrides.previewMode ?? 'web'
    },
    viewerStatus: async () => ({ ok: true, open: false }),
    openViewer: async (openOptions) => {
      calls.push({ viewer: 'open', options: openOptions })
      return { ok: true, open: true }
    },
    closeViewer: async () => {
      calls.push({ viewer: 'close' })
      return { ok: true, closed: true }
    },
    setup: async () => ({ state: 'ready', available: true, next: ['open'], message: '可以开' }),
    install: async () => ({ changed: false, setup: { state: 'ready' } }),
    uninstallLauncher: overrides.uninstallLauncher ?? (async (options) => {
      calls.push({ uninstall: options })
      return { checks: { launcher: { ok: false } }, uninstall: { ok: true, removeData: options.removeData } }
    }),
    credential: async () => ({ ok: true, setup: { state: 'ready' } }),
    get credentialMode() {
      return overrides.credentialMode ?? 'dpapi'
    },
    saveCredential: async (password) => {
      calls.push({ saveCredential: password })
      return { ok: true, setup: { state: 'ready' } }
    },
    assistState: () => ({ ok: true, requests: overrides.assistRequests ?? [] }),
    completeAssist: overrides.completeAssist ?? (async (body) => {
      calls.push({ assist: body.action, id: body.id })
      return { ok: true }
    }),
    openManualAssist: overrides.openManualAssist ?? (async (body) => {
      calls.push({ assistOpen: body })
      return {
        ok: true,
        reused: false,
        assist: {
          id: 'assist-1',
          ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
          desktop: 'virtual',
          target: 'desktop',
          mode: 'manual',
          title: '接管独立桌面',
          message: '',
          actionLabel: '完成',
          state: 'pending',
          createdAt: 1,
          hasViewer: true,
        },
      }
    }),
    assistViewer: overrides.assistViewer ?? (async ({ id }) => ({
      ok: true,
      id,
      viewer: { url: 'http://127.0.0.1:1/pcwork/preview/viewer/?ticket=t' },
    })),
    setStream: async (patch) => {
      calls.push(patch)
      return { open: true, stream: { alive: true, settings: patch } }
    },
    secureInput: async (body) => {
      calls.push({ secureInput: body })
      if (body.cmd === 'inactive') {
        const error = new Error('当前没有活动的安全桌面')
        error.code = 'secure_inactive'
        throw error
      }
      return { ok: true, ...body }
    },
  }
  const handler = createApiHandler({
    sessions,
    options: { ...options, ...(overrides.options ?? {}) },
    logger: undefined,
    platform,
    previewOpenUrl,
    mirrorUrl: overrides.mirrorUrl,
    persistBrowserChoice: overrides.persistBrowserChoice,
  })
  const server = createServer((request, response) => {
    void handler(request, response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('POST /stream 把校验后的参数交给会话层', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ codec: 'hevc', fps: 60, width: 1920, height: 1080 }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      open: true,
      stream: { alive: true, settings: { codec: 'hevc', fps: 60, width: 1920, height: 1080 } },
    })
    assert.deepEqual(calls, [{ codec: 'hevc', fps: 60, width: 1920, height: 1080 }])
  } finally {
    await close()
  }
})

test('POST 请求体跨多个数据块时仍完整拼回 JSON', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const body = Buffer.from(JSON.stringify({ codec: 'h264', padding: '中文'.repeat(50_000) }), 'utf8')
    const status = await new Promise((resolve, reject) => {
      const request = httpRequest(`${base}/pcwork/api/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length },
      }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
      request.on('error', reject)
      for (let offset = 0; offset < body.length; offset += 4096) {
        request.write(body.subarray(offset, offset + 4096))
      }
      request.end()
    })
    assert.equal(status, 200)
    assert.deepEqual(calls, [{ codec: 'h264' }])
  } finally {
    await close()
  }
})

test('POST /secure/input 把安全桌面输入交给会话层', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], 'win32')
  try {
    const response = await fetch(`${base}/pcwork/api/secure/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'click', x: 10, y: 20, button: 'left' }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, cmd: 'click', x: 10, y: 20, button: 'left' })
    assert.deepEqual(calls, [{ secureInput: { cmd: 'click', x: 10, y: 20, button: 'left' } }])
  } finally {
    await close()
  }
})

test('安全桌面不活动时 /secure/input 回 409', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], 'win32')
  try {
    const response = await fetch(`${base}/pcwork/api/secure/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'inactive' }),
    })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error.code, 'secure_inactive')
  } finally {
    await close()
  }
})

test('POST /stream 把 0×0 归一成原生尺寸', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ width: 0, height: 0 }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls, [{ width: 0, height: 0 }])
  } finally {
    await close()
  }
})

test('POST /stream 拒绝未知编码与越界尺寸', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    for (const body of [{ codec: 'vp9' }, { fps: 0 }, { width: 100, height: 100 }, { bitrate: 1 }]) {
      const response = await fetch(`${base}/pcwork/api/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.equal((await response.json()).error.code, 'invalid_request')
    }
    assert.deepEqual(calls, [])
  } finally {
    await close()
  }
})

test('GET /stream 只承认 POST', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/stream`)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, POST')
    assert.deepEqual(calls, [])
  } finally {
    await close()
  }
})

test('GET /state 不把轮询算作活动', async () => {
  const calls = []
  const statusCalls = []
  const { base, close } = await serve(calls, statusCalls)
  try {
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(`${base}/pcwork/api/state`)
      assert.equal(response.status, 200)
    }
    assert.deepEqual(statusCalls, [{ touch: false }, { touch: false }])
  } finally {
    await close()
  }
})
test('GET /state 的 stream 带 transport 与后端统计', async () => {
  const status = {
    open: true,
    stream: { alive: true, backend: 'nvenc', codec: 'h264', width: 1920, height: 1080 },
  }
  const { base, close } = await serve([], [], 'win32', [], undefined, [], {
    status,
    webRtcState: () => ({ available: true, codec: 'h264', viewers: 1, maxViewers: 3 }),
  })
  try {
    const response = await fetch(`${base}/pcwork/api/state`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.stream.transport, 'webrtc')
    assert.equal(body.stream.backend, 'nvenc')
  } finally {
    await close()
  }
})

test('GET /state 在 WebRTC 不可用时把 stream.transport 标成 websocket', async () => {
  const { base, close } = await serve([], [], 'win32', [], undefined, [], {
    status: { open: true, stream: { alive: true, codec: 'h264' } },
    webRtcState: () => ({ available: false, viewers: 0, maxViewers: 3 }),
  })
  try {
    const response = await fetch(`${base}/pcwork/api/state`)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).stream.transport, 'websocket')
  } finally {
    await close()
  }
})

test('GET /assist 与 POST /assist/complete、/assist/skip 接到会话层', async () => {
  const calls = []
  const requests = [{
    id: 'assist-1', sessionId: 's1', desktop: 'virtual', target: 'browser', mode: 'assist',
    title: '请登录', message: '登录后点操作完成', actionLabel: '操作完成', state: 'pending', createdAt: 1,
  }]
  const { base, close } = await serve(calls, [], undefined, [], undefined, [], { assistRequests: requests })
  try {
    const state = await fetch(`${base}/pcwork/api/assist`)
    assert.equal(state.status, 200)
    const body = await state.json()
    assert.equal(body.ok, true)
    assert.equal(body.requests.length, 1)
    assert.equal(body.requests[0].title, '请登录')
    const complete = await fetch(`${base}/pcwork/api/assist/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'assist-1' }),
    })
    assert.equal(complete.status, 200)
    const skip = await fetch(`${base}/pcwork/api/assist/skip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'assist-1' }),
    })
    assert.equal(skip.status, 200)
    assert.deepEqual(calls, [
      { assist: 'complete', id: 'assist-1' },
      { assist: 'skip', id: 'assist-1' },
    ])
  } finally {
    await close()
  }
})

test('POST /assist/complete|skip 透传 sessionId，业务失败按码回 404/403 而不是 200 ok:false', async () => {
  const seen = []
  let nextResult = { ok: true }
  const { base, close } = await serve([], [], undefined, [], undefined, [], {
    completeAssist: async (body) => { seen.push(body); return nextResult },
  })
  try {
    const post = (subpath, payload) => fetch(`${base}/pcwork/api${subpath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    const okRes = await post('/assist/complete', { id: 'assist-7', sessionId: 's1' })
    assert.equal(okRes.status, 200)
    assert.deepEqual(seen[0], { id: 'assist-7', sessionId: 's1', action: 'complete' })

    nextResult = { ok: false, reason: 'assist_not_found', detail: '没有正在进行的请求协助' }
    const missing = await post('/assist/skip', { id: '' })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'assist_not_found')

    nextResult = { ok: false, reason: 'assist_forbidden', detail: '只能由发起这条请求的对话完成或跳过' }
    const wrongSession = await post('/assist/skip', { id: 'assist-7', sessionId: 's2' })
    assert.equal(wrongSession.status, 403)
    assert.equal((await wrongSession.json()).error.code, 'assist_forbidden')
  } finally {
    await close()
  }
})

test('POST /assist/open 建手动接管并回带画面地址', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/assist/open?session=s1`, { method: 'POST' })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.assist.id, 'assist-1')
    assert.equal(body.assist.sessionId, 's1')
    assert.equal(body.assist.viewer.url, 'http://127.0.0.1:1/pcwork/preview/viewer/?ticket=t')
    assert.deepEqual(calls, [{ assistOpen: { sessionId: 's1' } }])
  } finally {
    await close()
  }
})

test('/viewer：面板开窗带用户发起标记，GET 报桌面模式', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], 'win32', [], undefined, [], { previewMode: 'client' })
  try {
    const status = await fetch(`${base}/pcwork/api/viewer`)
    assert.equal(status.status, 200)
    assert.deepEqual(await status.json(), { ok: true, open: false, mode: 'client' })
    const opened = await fetch(`${base}/pcwork/api/viewer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'open' }),
    })
    assert.equal(opened.status, 200)
    const closed = await fetch(`${base}/pcwork/api/viewer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'close' }),
    })
    assert.equal(closed.status, 200)
    assert.deepEqual(calls, [
      { viewer: 'open', options: { userInitiated: true } },
      { viewer: 'close' },
    ])
  } finally {
    await close()
  }
})

test('GET /watch 返回可看目标，不触碰空闲计时', async () => {
  const calls = []
  const statusCalls = []
  const watchCalls = []
  const { base, close } = await serve(calls, statusCalls, undefined, watchCalls)
  try {
    const response = await fetch(`${base}/pcwork/api/watch`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.targets.length, 1)
    assert.equal(body.targets[0].id, 'desktop')
    assert.equal(body.targets[0].streamUrl, '/pcwork/preview/stream.ws?pip=1')
    assert.deepEqual(body.targets[0].agent, { id: 'session-1', name: 'lead', kind: 'root' })
    assert.deepEqual(body.targets[0].session, { id: 'session-1', title: '演示会话' })
    assert.deepEqual(watchCalls, [true])
    assert.deepEqual(statusCalls, [])
  } finally {
    await close()
  }
})

test('GET /preview 回预览页地址，由插件层算好', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], undefined, [], () => 'http://127.0.0.1:1/?token=t#pcwork-open=x')
  try {
    const response = await fetch(`${base}/pcwork/api/preview`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { url: 'http://127.0.0.1:1/?token=t#pcwork-open=x', mirror: '' })
  } finally {
    await close()
  }
})

test('GET /preview 与 POST /assist/open 同时给出镜像地址，内置浏览器才打得开', async () => {
  const calls = []
  const mirrorUrl = () => 'http://127.0.0.1:2'
  const entry = 'http://127.0.0.1:1/?token=t#pcwork-open=' + encodeURIComponent('http://127.0.0.1:1/pcwork/preview/?k=abc')
  const { base, close } = await serve(calls, [], undefined, [], () => entry, [], { mirrorUrl })
  try {
    const preview = await (await fetch(`${base}/pcwork/api/preview`)).json()
    assert.equal(preview.url, entry)
    assert.equal(preview.mirror, `http://127.0.0.1:2/pcwork/preview/enter?k=${'k'.repeat(32)}&to=${encodeURIComponent('/pcwork/preview/?k=abc')}`)
    const opened = await (await fetch(`${base}/pcwork/api/assist/open`, { method: 'POST' })).json()
    assert.equal(opened.assist.viewer.mirror, `http://127.0.0.1:2/pcwork/preview/enter?k=${'k'.repeat(32)}&to=${encodeURIComponent('/pcwork/preview/viewer/?ticket=t')}`)
    const pulled = await (await fetch(`${base}/pcwork/api/assist/${opened.assist.id}/viewer?session=s1`)).json()
    assert.deepEqual(pulled.viewer, opened.assist.viewer, '/assist/:id/viewer 与 /assist/open 返回完全一致的 viewer+mirror')
  } finally {
    await close()
  }
})

test('GET /assist 防御性剥掉 viewer；GET /assist/:id/viewer 归属拒绝 403/404 与坏 URI 处理', async () => {
  const calls = []
  const leaky = [{ id: 'assist-1', sessionId: 's1', title: '标题', hasViewer: true, viewer: { url: 'http://x/?ticket=secret' } }]
  let viewerReply = { ok: false, reason: 'assist_forbidden', detail: '只能由发起这条请求的对话获取接管画面' }
  const seen = []
  const { base, close } = await serve(calls, [], undefined, [], undefined, [], {
    assistRequests: leaky,
    assistViewer: async (query) => { seen.push(query); return viewerReply },
  })
  try {
    const list = await (await fetch(`${base}/pcwork/api/assist`)).json()
    assert.equal(list.requests[0].viewer, undefined, '即使底层 assistState 混入 viewer，HTTP /assist 也剥掉')
    assert.ok(!JSON.stringify(list).includes('ticket='))

    const forbidden = await fetch(`${base}/pcwork/api/assist/assist-1/viewer?session=s2`)
    assert.equal(forbidden.status, 403)
    assert.equal((await forbidden.json()).error.code, 'assist_forbidden')
    assert.deepEqual(seen[0], { id: 'assist-1', sessionId: 's2' })

    viewerReply = { ok: false, reason: 'assist_not_found', detail: '没有正在进行的接管画面' }
    const missing = await fetch(`${base}/pcwork/api/assist/assist-1/viewer?session=s1`)
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'assist_not_found')

    const badUri = await fetch(`${base}/pcwork/api/assist/%E0%A4%A/viewer?session=s1`)
    assert.equal(badUri.status, 404)
    assert.equal((await badUri.json()).error.code, 'assist_not_found')

    const wrongMethod = await fetch(`${base}/pcwork/api/assist/assist-1/viewer`, { method: 'POST' })
    assert.equal(wrongMethod.status, 405)
  } finally {
    await close()
  }
})

test('POST /assist/open 遇到 busy 或跨会话 viewer 拒绝时回 409 / 403 而不是 200 ok:false', async () => {
  const { base, close } = await serve([], [], undefined, [], undefined, [], {
    openManualAssist: async () => ({ ok: false, desktop: 'virtual', reason: 'handoff_busy', detail: '这块桌面正在处理其它对话的请求协助' }),
  })
  try {
    const response = await fetch(`${base}/pcwork/api/assist/open?session=s2`, { method: 'POST' })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error.code, 'handoff_busy')
  } finally {
    await close()
  }
})

test('GET /preview 拿不到地址时回 503', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], undefined, [], () => '')
  try {
    const response = await fetch(`${base}/pcwork/api/preview`)
    assert.equal(response.status, 503)
    assert.equal((await response.json()).error.code, 'preview_unavailable')
  } finally {
    await close()
  }
})

test('GET /preview 只承认 GET', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], undefined, [], () => 'http://127.0.0.1:1/preview/')
  try {
    const response = await fetch(`${base}/pcwork/api/preview`, { method: 'POST' })
    assert.equal(response.status, 405)
  } finally {
    await close()
  }
})

test('非 Windows 宿主：/state 报平台不可用，动作端点回 platform_unsupported', async () => {
  const calls = []
  const statusCalls = []
  const { base, close } = await serve(calls, statusCalls, 'darwin')
  try {
    const state = await fetch(`${base}/pcwork/api/state`)
    assert.equal(state.status, 200)
    assert.deepEqual(await state.json(), {
      open: false,
      apiRoute: '/pcwork/api',
      previewRoute: '/pcwork/preview',
      previewKey: 'k'.repeat(32),
      previewMode: 'client',
      streamUrl: '/pcwork/preview/stream.ws',
      webRtcUrl: '/pcwork/preview/webrtc.ws',
      webRtc: { available: false, viewers: 0, maxViewers: 3 },
      snapshotUrl: '/pcwork/api/snapshot/latest',
      platform: 'darwin',
      platformName: 'macOS',
      supported: false,
    })
    // 没有后端可查，状态不再向会话层要，轮询只剩面板自身的判断
    assert.deepEqual(statusCalls, [])

    for (const endpoint of ['open', 'close', 'snapshot', 'stream', 'display', 'input']) {
      const response = await fetch(`${base}/pcwork/api/${endpoint}`, { method: 'POST' })
      assert.equal(response.status, 501, endpoint)
      const body = await response.json()
      assert.equal(body.error.code, 'platform_unsupported', endpoint)
      assert.match(body.error.message, /只支持 Windows/, endpoint)
    }
    assert.deepEqual(calls, [])
  } finally {
    await close()
  }
})

test('POST /open 把面板所属对话交给会话层，没带就发一个空请求', async () => {
  const desktopCalls = []
  const { base, close } = await serve([], [], undefined, [], undefined, desktopCalls)
  try {
    const withSession = await fetch(`${base}/pcwork/api/open?session=conv-a`, { method: 'POST' })
    assert.equal(withSession.status, 200)
    const bare = await fetch(`${base}/pcwork/api/open`, { method: 'POST' })
    assert.equal(bare.status, 200)
    assert.deepEqual(desktopCalls, [
      { action: 'open', request: { sessionId: 'conv-a' } },
      { action: 'open', request: {} },
    ])
  } finally {
    await close()
  }
})

test('POST /close 把面板所属对话交给会话层', async () => {
  const desktopCalls = []
  const { base, close } = await serve([], [], undefined, [], undefined, desktopCalls)
  try {
    const response = await fetch(`${base}/pcwork/api/close?session=conv-b`, { method: 'POST' })
    assert.equal(response.status, 200)
    assert.deepEqual(desktopCalls, [{ action: 'close', actor: undefined, request: { sessionId: 'conv-b' } }])
  } finally {
    await close()
  }
})

test('关别的对话的桌面时回 409，不落到 500', async () => {
  const handler = createApiHandler({
    sessions: {
      status: async () => ({ open: true }),
      closeSession: async () => {
        const error = new Error('这块桌面是另一个对话开的，不能从这里关闭')
        error.code = 'desktop_busy'
        throw error
      },
    },
    options,
    logger: undefined,
    platform: 'win32',
  })
  const server = createServer((request, response) => {
    void handler(request, response)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/pcwork/api/close?session=conv-b`, {
      method: 'POST',
    })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error.code, 'desktop_busy')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('POST /credential/save 保存密码，回包与原样请求都不带明文', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const secret = 'pw-for-test-123'
    const response = await fetch(`${base}/pcwork/api/credential/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: secret }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(!text.includes(secret), '回包不能带回密码')
    assert.deepEqual(JSON.parse(text), { ok: true, setup: { state: 'ready' } })
    assert.deepEqual(calls, [{ saveCredential: secret }], '密码只交给会话层一次')
  } finally {
    await close()
  }
})

test('密码为空时 /credential/save 回 400，不碰会话层', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/credential/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: '' }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'credential_empty')
    assert.deepEqual(calls, [])
  } finally {
    await close()
  }
})

test('凭据通道不是 DPAPI 时 /credential/save 回 409，说清先改通道', async () => {
  const calls = []
  const { base, close } = await serve(calls, [], undefined, [], undefined, [], { credentialMode: 'env' })
  try {
    const response = await fetch(`${base}/pcwork/api/credential/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'pw' }),
    })
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.error.code, 'credential_mode_not_dpapi')
    assert.match(body.error.message, /DPAPI/)
    assert.deepEqual(calls, [], '通道不符时不该写任何凭据')
  } finally {
    await close()
  }
})

test('密码超过 256 个字符时 /credential/save 回 400', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const response = await fetch(`${base}/pcwork/api/credential/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(257) }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'invalid_request')
    assert.deepEqual(calls, [])
  } finally {
    await close()
  }
})

test('GET /browser-choice 回当前接入方式，POST 校验后经配置编辑器持久化', async () => {
  const calls = []
  const persisted = []
  const { base, close } = await serve(calls, [], undefined, [], undefined, [], {
    options: { browserMode: 'cdp', browserExtension: 'minimax' },
    persistBrowserChoice: async (value) => { persisted.push(value) },
  })
  try {
    const initial = await (await fetch(`${base}/pcwork/api/browser-choice`)).json()
    assert.equal(initial.browserMode, 'cdp')
    assert.equal(initial.browserExtension, 'minimax')

    const saved = await fetch(`${base}/pcwork/api/browser-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ browserMode: 'extension', browserExtension: 'workbuddy' }),
    })
    assert.equal(saved.status, 200)
    assert.deepEqual(await saved.json(), { ok: true, browserMode: 'extension', browserExtension: 'workbuddy' })
    assert.deepEqual(persisted, [{ browserMode: 'extension', browserExtension: 'workbuddy' }])

    const badMode = await fetch(`${base}/pcwork/api/browser-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ browserMode: 'nope' }),
    })
    assert.equal(badMode.status, 400)
    assert.equal((await badMode.json()).error.code, 'invalid_request')

    const badExt = await fetch(`${base}/pcwork/api/browser-choice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ browserMode: 'extension', browserExtension: 'nope' }),
    })
    assert.equal(badExt.status, 400)
    assert.equal(persisted.length, 1)
  } finally {
    await close()
  }
})

test('未配置 browserMode 时 /browser-choice 回默认浏览器插件模式', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const value = await (await fetch(`${base}/pcwork/api/browser-choice`)).json()
    assert.equal(value.browserMode, 'extension')
    assert.equal(value.browserExtension, 'auto')
  } finally {
    await close()
  }
})

test('POST /uninstall 只透传布尔 removeData，其他字段忽略', async () => {
  const calls = []
  const { base, close } = await serve(calls)
  try {
    const plain = await fetch(`${base}/pcwork/api/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stateDir: 'C:\\forbidden', force: true }),
    })
    assert.equal(plain.status, 200)
    assert.deepEqual(calls.at(-1), { uninstall: { removeData: false } })

    const flagged = await fetch(`${base}/pcwork/api/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ removeData: true }),
    })
    assert.equal(flagged.status, 200)
    assert.deepEqual(calls.at(-1), { uninstall: { removeData: true } })
  } finally {
    await close()
  }
})

test('POST /uninstall 限制方法与平台，卸载错误映射到对应 HTTP 状态', async () => {
  const calls = []
  const linux = await serve(calls, [], 'linux')
  try {
    const response = await fetch(`${linux.base}/pcwork/api/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 501)
    assert.equal((await response.json()).error.code, 'platform_unsupported')
    assert.equal(calls.length, 0)
  } finally {
    await linux.close()
  }

  const cases = [
    ['launcher_uninstall_cancelled', 409],
    ['launcher_uninstall_pending', 409],
    ['desktop_busy', 409],
    ['launcher_uninstall_incomplete', 500],
    ['launcher_source_missing', 500],
  ]
  for (const [code, expectedStatus] of cases) {
    const failing = await serve([], [], undefined, [], undefined, [], {
      uninstallLauncher: async () => { throw Object.assign(new Error(code), { code }) },
    })
    try {
      const wrongMethod = await fetch(`${failing.base}/pcwork/api/uninstall`, { method: 'GET' })
      assert.equal(wrongMethod.status, 405)
      const response = await fetch(`${failing.base}/pcwork/api/uninstall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(response.status, expectedStatus, code)
      assert.equal((await response.json()).error.code, code)
    } finally {
      await failing.close()
    }
  }
})
