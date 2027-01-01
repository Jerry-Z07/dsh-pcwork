// 工具出口的无损 JSON 清理与计时包装：宿主 0.2.2-rc.5 起会按 output.schema 校验返回值，
// undefined 属性会让整次调用报 INVALID_TOOL_OUTPUT，所以这里把边界行为钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTimed, dropUndefined } from '../lib/metrics.js'
import { makeTempDir } from '../test-support/temp-dir.js'

test('dropUndefined 丢掉对象里的 undefined，保留 null 与其他原始值', () => {
  const input = {
    a: undefined,
    b: null,
    c: 0,
    d: false,
    e: '',
    nested: { x: undefined, y: 1 },
  }
  assert.deepEqual(dropUndefined(input), {
    b: null,
    c: 0,
    d: false,
    e: '',
    nested: { y: 1 },
  })
})

test('dropUndefined 把数组里的 undefined 换成 null，并递归清理数组项', () => {
  assert.deepEqual(
    dropUndefined([1, undefined, { a: undefined, b: 2 }, [undefined, 3]]),
    [1, null, { b: 2 }, [null, 3]],
  )
})

test('tools/result 观察者补记 INVALID_ARGS 埋点，不重复记录工具体抛出的错误', async (t) => {
  process.env.PCWORK_NO_STAGE = '1'
  const { collectTools, makeConfig, packageRoot } = await import('../test-support/harness.js')
  let dispose
  const stateDir = await makeTempDir(t, 'pcwork-invalid-metrics-', {
    beforeCleanup: async () => { await dispose?.() },
  })
  const metricsFile = join(stateDir, 'metrics.jsonl')
  let observer
  const collected = collectTools(makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    metricsFile,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'metrics-test',
  }), {
    on(event, fn) {
      if (event === 'tools/result') observer = fn
      return () => {}
    },
  })
  dispose = collected.dispose
  assert.equal(typeof observer, 'function')
  observer(
    { name: 'pcwork_ui', arguments: { action: 'click', x: 'bad' } },
    { isError: true, error: { message: 'invalid arguments: "x" must be a number', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } },
  )
  observer(
    { name: 'pcwork_ui', arguments: { action: 'probe' } },
    { isError: true, error: { message: 'blocked: 闸门拒绝', info: { code: 'blocked' } } },
  )
  observer(
    { name: 'pcwork_ui_steps', arguments: { steps: [{ action: 'tree', hwnd: 'bad' }] } },
    { isError: true, error: { message: 'invalid arguments: "steps[0].hwnd" must be a number', info: { code: 'INVALID_ARGS' } } },
  )
  observer(
    { name: 'read', arguments: {} },
    { isError: true, error: { message: 'invalid arguments', info: { code: 'INVALID_ARGS' } } },
  )
  await dispose()
  dispose = undefined
  const rows = (await readFile(metricsFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 2, '非 INVALID_ARGS 与非 pcwork_ 工具都不由这个观察者记录')
  assert.deepEqual(rows.map((row) => [row.tool, row.action, row.ok, row.error]), [
    ['pcwork_ui', 'click', false, 'INVALID_ARGS'],
    ['pcwork_ui_steps', 'run', false, 'INVALID_ARGS'],
  ])
  assert.match(rows[0].detail, /"x" must be a number/)
})

test('dropUndefined 遇到对象循环引用时停手，返回原对象', () => {
  const input = { name: 'x' }
  input.self = input
  const out = dropUndefined(input)
  assert.equal(out.name, 'x')
  assert.equal(out.self, input)
})

test('dropUndefined 遇到数组循环引用时不递归爆栈', () => {
  const input = []
  input.push(input)
  const out = dropUndefined(input)
  assert.equal(out[0], input)
})

test('dropUndefined 不改写非普通对象（类实例/Map 交给宿主报错）', () => {
  class Box {
    constructor() { this.value = undefined }
  }
  const box = new Box()
  assert.equal(dropUndefined(box), box)
  const map = new Map([['a', undefined]])
  assert.equal(dropUndefined(map), map)
})

test('createTimed 在对象出口剥 undefined 并补 ms', async () => {
  const entries = []
  const timed = createTimed({ record: (entry) => entries.push(entry) })
  const value = await timed('pcwork_test', 'run', async () => ({ ok: true, missing: undefined, nested: { a: undefined, b: 1 } }))
  assert.deepEqual(value, { ok: true, nested: { b: 1 }, ms: value.ms })
  assert.equal(typeof value.ms, 'number')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].ok, true)
  assert.equal(entries[0].tool, 'pcwork_test')
})

test('createTimed 对数组与原始值不加 ms、不改形状', async () => {
  const timed = createTimed({ record() {} })
  assert.deepEqual(await timed('t', 'a', async () => [1, undefined, 2]), [1, undefined, 2])
  assert.equal(await timed('t', 'a', async () => 'text'), 'text')
  assert.equal(await timed('t', 'a', async () => 42), 42)
})

test('createTimed 把错误包成 code: message，并记录失败', async () => {
  const entries = []
  const timed = createTimed({ record: (entry) => entries.push(entry) })
  const error = new Error('boom')
  error.code = 'test_code'
  error.details = { holder: 'alice', retryAfterMs: 1000 }
  await assert.rejects(timed('t', 'a', async () => { throw error }), (failure) => {
    assert.equal(failure.code, 'test_code')
    assert.deepEqual(failure.details, error.details)
    return true
  })
  assert.equal(entries[0].ok, false)
  assert.equal(entries[0].error, 'test_code')
  assert.equal(entries[0].detail, 'boom')
  assert.equal(entries[0].details, '{"holder":"alice","retryAfterMs":1000}')
  assert.match(entries[0].stack, /boom/)
})

test('createTimed 把 ok:false 失败信封记成失败，并留下原因与说明', async () => {
  const entries = []
  const timed = createTimed({ record: (entry) => entries.push(entry) })
  const value = await timed('pcwork_snapshot', 'shot', async () => ({
    ok: false,
    reason: 'stale',
    detail: '窗口已经不在了',
  }))
  assert.deepEqual(value, { ok: false, reason: 'stale', detail: '窗口已经不在了', ms: value.ms })
  assert.equal(entries[0].ok, false)
  assert.equal(entries[0].error, 'stale')
  assert.equal(entries[0].detail, '窗口已经不在了')
})

test('createTimed 给 pcwork_ui tree 记规模字段，不记标题', async () => {
  const entries = []
  const timed = createTimed({ record: (entry) => entries.push(entry) })
  await timed('pcwork_ui', 'tree', async () => ({
    ok: true,
    class: 'Notepad',
    title: '无标题 - 记事本',
    count: 42,
    emitted: 42,
    deepest: 7,
    truncated: true,
  }))
  assert.equal(entries[0].class, 'Notepad')
  assert.equal(entries[0].nodes, 42)
  assert.equal(entries[0].emitted, 42)
  assert.equal(entries[0].deepest, 7)
  assert.equal(entries[0].truncated, true)
  assert.equal(entries[0].title, undefined)
})
