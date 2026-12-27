import test from 'node:test'
import assert from 'node:assert/strict'
import { externalOpenUrl, isDesktopHost } from '../lib/external-open.js'
import { collectHostEntryUrl, hostEntryUrl, registerHostEntry } from '../lib/host-entry.js'

/** Desktop 的 Host 进程是 Electron 的 Node 模式；测试进程是普通 Node，临时补上字段 */
function asDesktop(run) {
  const previous = process.versions.electron
  process.versions.electron = '44.7.0'
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.versions.electron
    else process.versions.electron = previous
  }
}

function fakeContext({ origin = 'http://127.0.0.1:4321' } = {}) {
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => origin }
      return undefined
    },
  }
}

/** 模拟 Cordis 同步 emit：按注册顺序逐个调用监听器，调用期间 entries 是同一个可变数组 */
function makeEntryBus() {
  const listeners = []
  return {
    listeners,
    on(event, fn) { if (event === 'webserver/entry-url') listeners.push(fn) },
    emit(target, event, baseUrl, entries) {
      assert.equal(target, this.webServer)
      assert.equal(event, 'webserver/entry-url')
      for (const fn of [...listeners]) fn(baseUrl, entries)
    },
    webServer: { getOrigin: () => 'http://127.0.0.1:4321' },
  }
}

test('collectHostEntryUrl：错过一次性公告后主动 emit 收集到 launch token，与 PCWork 监听器先后顺序无关', () => {
  for (const pcworkFirst of [true, false]) {
    const origin = `http://127.0.0.1:${pcworkFirst ? '54321' : '54322'}`
    const bus = makeEntryBus()
    const ctx = {
      webServer: bus.webServer,
      get: (name) => (name === 'webServer' ? bus.webServer : undefined),
      on: (event, fn) => bus.on(event, fn),
      emit: (target, event, baseUrl, entries) => bus.emit(target, event, baseUrl, entries),
    }
    // 宿主一次性公告发生在 PCWork 加载之前：registerHostEntry 当时不在场，缓存仍是 null
    const tokenListener = (_baseUrl, entries) => {
      entries.push({ label: 'dsh web', url: `${origin}/?token=launch-fresh`, open: true })
    }
    if (pcworkFirst) {
      registerHostEntry(ctx)
      bus.listeners.push(tokenListener)
    } else {
      bus.listeners.push(tokenListener)
      registerHostEntry(ctx)
    }
    assert.equal(hostEntryUrl(origin), '', '错过启动公告时被动缓存为空')

    const collected = collectHostEntryUrl(ctx, origin)
    assert.equal(collected, `${origin}/?token=launch-fresh`, `pcworkFirst=${pcworkFirst} 时也要拿到 token 入口`)
    assert.equal(hostEntryUrl(origin), collected, '主动收集结果同时写入缓存')

    // 连被动监听器顺序恰好排在 token 监听器前面导致缓存被空 entries 清掉时，collect 仍能取回完整 entries
    bus.emit(bus.webServer, 'webserver/entry-url', origin, [])
    assert.equal(collectHostEntryUrl(ctx, origin), `${origin}/?token=launch-fresh`)
  }
})

test('externalOpenUrl：Desktop 下被动缓存为空时通过主动 collectHostEntryUrl 自愈', () => {
  const origin = 'http://127.0.0.1:54323'
  const bus = makeEntryBus()
  bus.webServer.getOrigin = () => origin
  const ctx = {
    get(name) { return name === 'webServer' ? bus.webServer : undefined },
    webServer: bus.webServer,
    on: (event, fn) => bus.on(event, fn),
    emit: (target, event, baseUrl, entries) => {
      assert.equal(target, bus.webServer)
      for (const fn of bus.listeners) fn(baseUrl, entries)
    },
  }
  registerHostEntry(ctx)
  bus.listeners.push((_baseUrl, entries) => {
    entries.push({ label: 'dsh web', url: `${origin}/?token=self-heal`, open: true })
  })
  const url = `${origin}/pcwork/preview/viewer/?ticket=abc`
  const wrapped = asDesktop(() => externalOpenUrl(ctx, url))
  assert.equal(wrapped, `${origin}/?token=self-heal#pcwork-open=${encodeURIComponent(url)}`)
})

/** 广播一次宿主入口地址事件，entries 原样交给订阅方 */
function announce(baseUrl, entries) {
  registerHostEntry({
    on(event, handler) {
      assert.equal(event, 'webserver/entry-url')
      handler(baseUrl, entries)
    },
  })
}

/** 记录一条与 baseUrl 同源的入口地址 */
function announceEntry(baseUrl, token = 'launch') {
  announce(baseUrl, [{ label: 'dsh web', url: `${baseUrl.replace(/\/$/, '')}/?token=${token}`, open: true }])
}

test('isDesktopHost 只看 Electron 版本字段', () => {
  assert.equal(isDesktopHost({ electron: '44.7.0', node: '24.21.0' }), true)
  assert.equal(isDesktopHost({ node: '24.21.0' }), false)
  assert.equal(isDesktopHost(undefined), false)
})

test('入口地址按 origin 记录，其它 origin 与坏地址都取不到', () => {
  announceEntry('http://127.0.0.1:4321')
  assert.equal(hostEntryUrl('http://127.0.0.1:4321'), 'http://127.0.0.1:4321/?token=launch')
  assert.equal(hostEntryUrl('http://127.0.0.1:9999'), '')
  announce('http://127.0.0.1:4321', [{ label: 'dsh web', url: 'http://127.0.0.1:4321/', open: true }])
  assert.equal(hostEntryUrl('http://127.0.0.1:4321'), 'http://127.0.0.1:4321/')
  announce('not a url', [{ label: 'dsh web', url: 'http://127.0.0.1:4321/?token=launch', open: true }])
  assert.equal(hostEntryUrl('http://127.0.0.1:4321'), 'http://127.0.0.1:4321/')
})

test('Web 宿主原样返回绝对预览地址', () => {
  const url = 'http://127.0.0.1:4321/pcwork/preview/'
  assert.equal(externalOpenUrl(fakeContext(), url), url)
})

test('Desktop 宿主把同源预览地址包成 launch token 入口', () => {
  announceEntry('http://127.0.0.1:4321')
  const url = 'http://127.0.0.1:4321/pcwork/preview/'
  const wrapped = asDesktop(() => externalOpenUrl(fakeContext(), url))
  assert.equal(
    wrapped,
    'http://127.0.0.1:4321/?token=launch#pcwork-open=' + encodeURIComponent(url),
  )
})

test('Desktop 宿主接受相对地址与 originOverride', () => {
  announceEntry('http://127.0.0.1:4321')
  const wrapped = asDesktop(() => externalOpenUrl(
    fakeContext(),
    '/pcwork/preview/viewer/?ticket=t',
    'http://127.0.0.1:4321',
  ))
  assert.equal(
    wrapped,
    'http://127.0.0.1:4321/?token=launch#pcwork-open='
      + encodeURIComponent('http://127.0.0.1:4321/pcwork/preview/viewer/?ticket=t'),
  )
})

test('Desktop 宿主不包装跨源地址，入口地址缺失时也不包装', () => {
  announceEntry('http://127.0.0.1:4321')
  const cross = 'http://evil.test/pcwork/preview/'
  assert.equal(asDesktop(() => externalOpenUrl(fakeContext(), cross)), cross)
  assert.equal(
    asDesktop(() => externalOpenUrl(fakeContext({ origin: 'http://127.0.0.1:9999' }), 'http://127.0.0.1:9999/pcwork/preview/')),
    'http://127.0.0.1:9999/pcwork/preview/',
  )
})
