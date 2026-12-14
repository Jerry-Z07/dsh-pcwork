import test from 'node:test'
import assert from 'node:assert/strict'
import { externalOpenUrl, isDesktopHost } from '../lib/external-open.js'
import { hostEntryUrl, registerHostEntry } from '../lib/host-entry.js'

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
