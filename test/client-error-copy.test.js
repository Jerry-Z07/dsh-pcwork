// 面板把错误翻成用户说法：认得的错误码给一句能照做的，认不得的给通用兜底，原始报错不上界面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

/** 载入面板工厂，取 __testing 里的导出；不跑 effect，不发请求 */
function loadTesting() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const box = { loaded: null }
  const context = vm.createContext({
    URL,
    fetch: async () => {
      throw new Error('测试不联网')
    },
    window: { __ModuleLoader__: { load: (mod) => { box.loaded = mod } } },
  })
  vm.runInContext(source, context, { filename: 'lib/client.js' })
  const client = box.loaded.factory((name) => {
    if (name === 'react') {
      return {
        createElement: () => null,
        useState: () => [null, () => {}],
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
        useEffect: () => {},
        useRef: (init) => ({ current: init }),
      }
    }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`unexpected require: ${name}`)
  })
  return client.__testing
}

test('认得的错误码给一句能照做的', () => {
  const { explainError } = loadTesting()
  assert.equal(explainError({ code: 'session_required' }), '独立桌面没开，先打开它。')
  assert.equal(explainError({ code: 'credential_unavailable' }), '没有可用的登录密码，去设置页填写。')
  assert.equal(explainError({ code: 'platform_unsupported' }), '当前系统不支持这个操作。')
})

test('启动器错误说清卡在哪一步', () => {
  const { explainError } = loadTesting()
  assert.equal(
    explainError({ code: 'launcher_service_stuck' }),
    '启动器服务没有停下，更新没有完成。再更新一次会强制结束旧服务。'
  )
  assert.equal(explainError({ code: 'launcher_install_cancelled' }), '提权被取消，启动器没有更新。')
  assert.equal(explainError({ code: 'launcher_install_pending' }), '提权窗口被安全桌面挡住，请在本机点一次「是」。')
})

test('网络失败、超时和 5xx 各有说法', () => {
  const { explainError } = loadTesting()
  assert.equal(explainError(new TypeError('Failed to fetch')), '连不上本地服务，刷新页面后重试。')
  assert.equal(explainError(new Error('The operation was aborted.')), '等太久没有响应，重试一次。')
  assert.equal(explainError(new Error('HTTP 502')), '本地服务出错了，重试一次。')
})

test('认不得的错误只给兜底，原始报错不上界面', () => {
  const { explainError } = loadTesting()
  const text = explainError(new Error('TypeError: Cannot read properties of undefined'), '更新启动器')
  assert.equal(text, '更新启动器没有成功，重试一次。')
  assert.ok(!text.includes('Cannot read'), '原始报错不能出现在界面文案里')
  assert.equal(explainError(new Error('boom')), '没有成功，重试一次。')
})

test('已经是用户说法的错误原样返回', () => {
  const { explainError } = loadTesting()
  const error = new Error('没有可看的画面，先打开独立桌面')
  error.userCopy = true
  assert.equal(explainError(error), '没有可看的画面，先打开独立桌面')
})
