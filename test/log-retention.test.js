// 日志保留：helper 按时间和数量清，sidecar/plugin 超过上限滚一代。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneLogs, readLogTail } from '../lib/log-retention.js'

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 10, 25, 12)

async function makeDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-log-retention-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeFile(dir, name, { ageMs = 0, bytes = 0 } = {}) {
  const path = join(dir, name)
  await writeFile(path, Buffer.alloc(bytes, 0x78))
  if (ageMs > 0) {
    const at = new Date(NOW - ageMs)
    await utimes(path, at, at)
  }
  return path
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

test('删掉超过保留期的 helper 日志，保留近期日志和不相关的文件', async (t) => {
  const dir = await makeDir(t)
  const old = await makeFile(dir, 'helper-old.log', { ageMs: 8 * DAY_MS })
  const recent = await makeFile(dir, 'helper-recent.log', { ageMs: DAY_MS })
  const other = await makeFile(dir, 'dda-child.log', { ageMs: 8 * DAY_MS })

  const result = await pruneLogs(dir, { now: NOW })

  assert.equal(result.removed, 1)
  assert.equal(await exists(old), false)
  assert.equal(await exists(recent), true)
  assert.equal(await exists(other), true)
})

test('helper 日志超过数量上限时只留最新的几个', async (t) => {
  const dir = await makeDir(t)
  const paths = []
  for (let index = 0; index < 5; index += 1) {
    paths.push(await makeFile(dir, `helper-${index}.log`, { ageMs: (index + 1) * DAY_MS }))
  }

  const result = await pruneLogs(dir, { now: NOW, helperMaxFiles: 2 })

  assert.equal(result.removed, 3)
  assert.equal(await exists(paths[0]), true)
  assert.equal(await exists(paths[1]), true)
  assert.equal(await exists(paths[2]), false)
  assert.equal(await exists(paths[3]), false)
  assert.equal(await exists(paths[4]), false)
})

test('sidecar 日志超过上限时滚成 .1，覆盖上一代', async (t) => {
  const dir = await makeDir(t)
  const path = await makeFile(dir, 'sidecar.log', { bytes: 10 })
  const backup = join(dir, 'sidecar.log.1')
  await writeFile(backup, 'previous')

  const result = await pruneLogs(dir, { now: NOW, rotateBytes: 4 })

  assert.equal(result.rotated, 1)
  assert.equal(await exists(path), false)
  assert.equal(await readFile(backup, 'utf8'), 'xxxxxxxxxx')
})

test('日志目录不存在时静默返回', async (t) => {
  const dir = join(await makeDir(t), 'missing')
  const result = await pruneLogs(dir, { now: NOW })
  assert.deepEqual(result, { removed: 0, rotated: 0, failed: 0 })
})

test('当前日志够行数时只读当前文件', async (t) => {
  const dir = await makeDir(t)
  await writeFile(join(dir, 'sidecar.log'), 'a\nb\nc\n')
  await writeFile(join(dir, 'sidecar.log.1'), 'old1\nold2\n')

  assert.equal(await readLogTail(dir, 2), 'b\nc')
})

test('刚轮转过一代时从 .1 补齐，顺序仍是旧的在前', async (t) => {
  const dir = await makeDir(t)
  await writeFile(join(dir, 'sidecar.log'), 'after\n')
  await writeFile(join(dir, 'sidecar.log.1'), 'before1\nbefore2\nbefore3\n')

  assert.equal(await readLogTail(dir, 2), 'before3\nafter')
  assert.equal(await readLogTail(dir, 3), 'before2\nbefore3\nafter')
})

test('两代日志都为空时返回空串', async (t) => {
  const dir = await makeDir(t)
  assert.equal(await readLogTail(dir, 8), '')

  await writeFile(join(dir, 'sidecar.log'), '\n')
  assert.equal(await readLogTail(dir, 8), '')
})
