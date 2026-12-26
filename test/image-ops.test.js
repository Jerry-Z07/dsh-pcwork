// 快照裁剪：纯计算覆盖边界，真实裁剪在有 Windows PowerShell 的机器上跑一次。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { cropSnapshot, normalizeMaxDimension, normalizeRect, scaledSize } from '../lib/image-ops.js'
import { pngSize } from '../lib/preview-page.js'

const run = promisify(execFile)

test('rect 收进图像边界，越界直接拒绝', () => {
  assert.deepEqual(normalizeRect(undefined, 100, 80), { x: 0, y: 0, width: 100, height: 80 })
  assert.deepEqual(normalizeRect([10, 10, 40, 30], 100, 80), { x: 10, y: 10, width: 40, height: 30 })
  assert.deepEqual(normalizeRect([90, 70, 40, 30], 100, 80), { x: 90, y: 70, width: 10, height: 10 })
  assert.throws(() => normalizeRect([101, 0, 10, 10], 100, 80), /bad_rect|超出/)
  assert.throws(() => normalizeRect([0, 0, 0, 10], 100, 80), /bad_rect|超出/)
})

test('maxDimension 只接受 64 到 4096', () => {
  assert.equal(normalizeMaxDimension(undefined), undefined)
  assert.equal(normalizeMaxDimension(128), 128)
  assert.throws(() => normalizeMaxDimension(0), /bad_max_dimension|正数/)
  assert.throws(() => normalizeMaxDimension(32), /bad_max_dimension|范围/)
  assert.throws(() => normalizeMaxDimension(8192), /bad_max_dimension|范围/)
})

test('按长边等比缩小，小图不动', () => {
  assert.deepEqual(scaledSize(100, 80, undefined), { width: 100, height: 80 })
  assert.deepEqual(scaledSize(100, 80, 200), { width: 100, height: 80 })
  assert.deepEqual(scaledSize(200, 100, 64), { width: 64, height: 32 })
})

test('PNG 头部短于 24 字节或签名错误时拒绝快照', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-image-header-'))
  try {
    const shortPath = join(dir, 'short.png')
    await writeFile(shortPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await assert.rejects(cropSnapshot(shortPath, { maxDimension: 64 }), (error) => error.code === 'bad_image')

    const invalidPath = join(dir, 'invalid.png')
    const invalidHeader = Buffer.alloc(24)
    await writeFile(invalidPath, invalidHeader)
    await assert.rejects(cropSnapshot(invalidPath, { maxDimension: 64 }), (error) => error.code === 'bad_image')

    const missingPath = join(dir, 'missing.png')
    await assert.rejects(cropSnapshot(missingPath, { maxDimension: 64 }), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('只凭 24 字节 PNG 头部读取尺寸', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-image-header-'))
  try {
    const path = join(dir, 'header.png')
    const header = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
    header.writeUInt32BE(128, 16)
    header.writeUInt32BE(96, 20)
    await writeFile(path, header)

    assert.deepEqual(await cropSnapshot(path, { maxDimension: 256 }), {
      width: 128,
      height: 96,
      imageScale: 1,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('真实裁剪与缩放', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcwork-image-'))
  try {
    const path = join(dir, 'source.png')
    await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap(200,100); $b.Save('${path.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); $b.Dispose()`,
    ], { windowsHide: true })

    const cropped = await cropSnapshot(path, { rect: [20, 10, 100, 60] })
    assert.deepEqual(cropped.crop, [20, 10, 100, 60])
    assert.equal(cropped.width, 100)
    assert.equal(cropped.height, 60)
    assert.equal(cropped.imageScale, 1)
    assert.deepEqual(pngSize(await readFile(path)), { width: 100, height: 60 })

    const scaled = await cropSnapshot(path, { maxDimension: 64 })
    assert.equal(scaled.width, 64)
    assert.equal(scaled.height, 38)
    assert.ok(scaled.imageScale > 0.6 && scaled.imageScale < 0.65)
    assert.deepEqual(pngSize(await readFile(path)), { width: 64, height: 38 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
