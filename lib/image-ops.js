// 快照的裁剪与缩放：只在调用方明确给了 rect 或 maxDimension 时才起 PowerShell，
// 普通截取画面不受影响。用 System.Drawing 读写 PNG，不引入额外依赖。
import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { pngSize } from './preview-page.js'

const run = promisify(execFile)
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'image-ops.ps1')
const MIN_MAX_DIMENSION = 64
const MAX_MAX_DIMENSION = 4096
const MAX_TIMEOUT_MS = 30000
const PNG_HEADER_BYTES = 24

function failure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

async function readPngSize(path) {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(PNG_HEADER_BYTES)
    let bytesRead = 0
    while (bytesRead < header.length) {
      const result = await file.read(header, bytesRead, header.length - bytesRead, bytesRead)
      if (result.bytesRead === 0) break
      bytesRead += result.bytesRead
    }
    if (bytesRead < PNG_HEADER_BYTES) throw failure('invalid_png', 'PNG 太短，读不出尺寸')
    try {
      return pngSize(header)
    } catch {
      throw failure('invalid_png', 'PNG 头部无效')
    }
  } finally {
    await file.close()
  }
}

/**
 * 把外部传的矩形收进图像边界。
 * @param {unknown} rect 图内像素矩形 [x, y, w, h]
 * @param {number} width 源图宽度
 * @param {number} height 源图高度
 * @returns {{x: number, y: number, width: number, height: number}}
 */
export function normalizeRect(rect, width, height) {
  if (rect === undefined || rect === null) return { x: 0, y: 0, width, height }
  const values = Array.isArray(rect) ? rect.map((item) => Number(item)) : []
  if (values.length !== 4 || values.some((item) => !Number.isFinite(item))) {
    throw failure('bad_rect', 'rect 需要 4 个数字：[x, y, 宽, 高]')
  }
  const [x, y, w, h] = values.map((item) => Math.round(item))
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x >= width || y >= height) {
    throw failure('bad_rect', `rect 超出画面：图像 ${width}×${height}`)
  }
  return {
    x,
    y,
    width: Math.min(w, width - x),
    height: Math.min(h, height - y),
  }
}

/** maxDimension 留空表示不缩放；给了就必须在 64 到 4096 之间。 */
export function normalizeMaxDimension(value) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw failure('bad_max_dimension', 'maxDimension 需要正数')
  const rounded = Math.round(number)
  if (rounded < MIN_MAX_DIMENSION || rounded > MAX_MAX_DIMENSION) {
    throw failure('bad_max_dimension', `maxDimension 范围是 ${MIN_MAX_DIMENSION} 到 ${MAX_MAX_DIMENSION}`)
  }
  return rounded
}

/** 按长边等比缩小；已经小于上限时原样返回。 */
export function scaledSize(width, height, maxDimension) {
  if (maxDimension === undefined || Math.max(width, height) <= maxDimension) return { width, height }
  const scale = maxDimension / Math.max(width, height)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

async function runScript(path, crop, target, timeoutMs) {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(Math.round(timeoutMs), MAX_TIMEOUT_MS)
    : MAX_TIMEOUT_MS
  try {
    await run('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPT,
      '-Path', path,
      '-X', String(crop.x),
      '-Y', String(crop.y),
      '-Width', String(crop.width),
      '-Height', String(crop.height),
      '-OutWidth', String(target.width),
      '-OutHeight', String(target.height),
    ], { timeout, windowsHide: true, maxBuffer: 1024 * 1024 })
  } catch (error) {
    const detail = String(error?.stderr ?? error?.message ?? '').trim()
    throw failure('image_ops_failed', detail.length > 0 ? detail.slice(0, 400) : '快照裁剪失败')
  }
}

/**
 * 原地裁剪或缩放一张 PNG。
 * @param {string} path PNG 路径
 * @param {{rect?: number[], maxDimension?: number, timeoutMs?: number}} options
 * @returns {Promise<{width: number, height: number, imageScale: number, crop?: number[]}|undefined>}
 */
export async function cropSnapshot(path, { rect, maxDimension, timeoutMs } = {}) {
  if (rect === undefined && maxDimension === undefined) return undefined
  let before
  try {
    before = await readPngSize(path)
  } catch (error) {
    if (error?.code === 'invalid_png') throw failure('bad_image', '快照不是可识别的 PNG')
    throw error
  }
  if (!(before.width > 0) || !(before.height > 0)) {
    throw failure('bad_image', '快照不是可识别的 PNG')
  }
  const crop = normalizeRect(rect, before.width, before.height)
  const target = scaledSize(crop.width, crop.height, normalizeMaxDimension(maxDimension))
  const unchanged = crop.x === 0 && crop.y === 0
    && crop.width === before.width && crop.height === before.height
    && target.width === crop.width && target.height === crop.height
  if (unchanged) return { width: before.width, height: before.height, imageScale: 1 }
  await runScript(path, crop, target, timeoutMs)
  let after
  try {
    after = await readPngSize(path)
  } catch (error) {
    if (error?.code === 'invalid_png') throw failure('image_ops_failed', '裁剪后没有读出 PNG 尺寸')
    throw error
  }
  if (!(after.width > 0) || !(after.height > 0)) {
    throw failure('image_ops_failed', '裁剪后没有读出 PNG 尺寸')
  }
  const cropped = crop.width !== before.width || crop.height !== before.height || crop.x !== 0 || crop.y !== 0
  return {
    width: after.width,
    height: after.height,
    imageScale: after.width / crop.width,
    ...(cropped ? { crop: [crop.x, crop.y, crop.width, crop.height] } : {}),
  }
}
