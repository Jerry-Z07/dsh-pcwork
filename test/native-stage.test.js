// 原生程序 staging：同一个原生目录重复调用保留一天内的副本，只清理过期目录。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureStaged, stageNative } from '../lib/native-stage.js'

const STAGED = ['pcwork-sidecar.exe', 'pcwork-session-ctl.exe', 'pcwork-helper.exe', 'pcwork-stream.exe', 'pcwork-viewer.exe', 'pcwork-desktop.exe']

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'pcwork-stage-'))
  const nativeDir = join(root, 'native')
  const localAppData = join(root, 'local')
  await mkdir(nativeDir, { recursive: true })
  await mkdir(localAppData, { recursive: true })
  for (const [index, name] of STAGED.entries()) {
    await writeFile(join(nativeDir, name), `binary-${index}`)
  }
  return { root, nativeDir, localAppData }
}

function optionsFor(nativeDir) {
  return {
    nativeDir,
    sidecarPath: join(nativeDir, 'pcwork-sidecar.exe'),
    sessionCtlPath: join(nativeDir, 'pcwork-session-ctl.exe'),
    helperPath: join(nativeDir, 'pcwork-helper.exe'),
    streamPath: join(nativeDir, 'pcwork-stream.exe'),
    viewerPath: join(nativeDir, 'pcwork-viewer.exe'),
  }
}

test('stageNative 换指纹后保留一天内的副本，只清理过期目录', async (t) => {
  const previous = process.env.LOCALAPPDATA
  const fixture = await makeFixture()
  process.env.LOCALAPPDATA = fixture.localAppData
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    await rm(fixture.root, { recursive: true, force: true })
  })

  const root = join(fixture.localAppData, 'dsh-pcwork')
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  await mkdir(join(root, 'bin-deadbeef0000'), { recursive: true })
  await writeFile(join(root, 'bin-deadbeef0000', 'old.txt'), 'old')
  await utimes(join(root, 'bin-deadbeef0000'), stale, stale)
  await mkdir(join(root, 'bin-test'), { recursive: true })
  await writeFile(join(root, 'bin-test', 'keep.txt'), 'keep')

  const first = stageNative(optionsFor(fixture.nativeDir), () => {})
  const firstDir = first.nativeDir
  assert.match(firstDir, /[\\/]bin-[0-9a-f]{12}$/)
  assert.equal(await readFile(join(firstDir, 'pcwork-sidecar.exe'), 'utf8'), 'binary-0')
  assert.equal(await readFile(join(firstDir, 'pcwork-stream.exe'), 'utf8'), 'binary-3')
  assert.equal(first.streamPath, join(firstDir, 'pcwork-stream.exe'))
  assert.equal(await stat(join(root, 'bin-deadbeef0000')).then(() => true, () => false), false)
  assert.equal(await stat(join(root, 'bin-test', 'keep.txt')).then(() => true, () => false), true)

  // 换指纹：旧目录还留着，别的会话可能正跑着它
  const stamp = new Date(Date.now() + 2000)
  await utimes(join(fixture.nativeDir, 'pcwork-sidecar.exe'), stamp, stamp)
  const second = stageNative(optionsFor(fixture.nativeDir), () => {})
  const secondDir = second.nativeDir
  assert.notEqual(secondDir, firstDir)
  assert.equal(await stat(secondDir).then(() => true, () => false), true)
  assert.equal(await stat(firstDir).then(() => true, () => false), true)

  // 过期之后才清理
  await utimes(firstDir, stale, stale)
  stageNative(optionsFor(fixture.nativeDir), () => {})
  assert.equal(await stat(firstDir).then(() => true, () => false), false)
})

test('ensureStaged 在暂存目录被清掉后补搬一次', async (t) => {
  const previous = process.env.LOCALAPPDATA
  const fixture = await makeFixture()
  process.env.LOCALAPPDATA = fixture.localAppData
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    await rm(fixture.root, { recursive: true, force: true })
  })

  const staged = stageNative(optionsFor(fixture.nativeDir), () => {})
  assert.notEqual(staged.nativeDir, fixture.nativeDir)
  assert.equal(ensureStaged(staged, () => {}), staged)

  await rm(staged.nativeDir, { recursive: true, force: true })
  const healed = ensureStaged(staged, () => {})
  assert.notEqual(healed, staged)
  assert.equal(healed.sourceNativeDir, fixture.nativeDir)
  assert.equal(await readFile(join(healed.nativeDir, 'pcwork-sidecar.exe'), 'utf8'), 'binary-0')

  // 没搬过的 options 不动
  const plain = optionsFor(fixture.nativeDir)
  assert.equal(ensureStaged(plain, () => {}), plain)
})

test('PCWORK_NO_STAGE=1 时 stageNative 原样返回 options', async (t) => {
  const previous = process.env.PCWORK_NO_STAGE
  process.env.PCWORK_NO_STAGE = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.PCWORK_NO_STAGE
    else process.env.PCWORK_NO_STAGE = previous
  })
  const fixture = await makeFixture()
  t.after(async () => rm(fixture.root, { recursive: true, force: true }))
  const options = optionsFor(fixture.nativeDir)
  assert.equal(stageNative(options, () => {}), options)
})

test('非 Windows 平台不搬原生程序', async (t) => {
  const previous = process.env.LOCALAPPDATA
  const fixture = await makeFixture()
  process.env.LOCALAPPDATA = fixture.localAppData
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  t.after(async () => {
    Object.defineProperty(process, 'platform', descriptor)
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    await rm(fixture.root, { recursive: true, force: true })
  })

  let warned = 0
  const options = optionsFor(fixture.nativeDir)
  assert.equal(stageNative(options, () => { warned += 1 }), options)
  assert.equal(warned, 0)
  // 没有往回搬，就不该在 LOCALAPPDATA 下建出 dsh-pcwork
  assert.deepEqual(await readdir(fixture.localAppData), [])
})
