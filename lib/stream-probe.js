// pcwork-stream --probe 的解析与候选过滤：探测只用来少起几个注定失败的流进程，
// 失败时退回原来的逐个尝试顺序。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { codecOfEncoder } from './stream.js'

const run = promisify(execFile)
const NVENC = /_nvenc$/

/**
 * 从 --probe 的标准输出里取探测结果。stdout 可能混有其它行，只认带 `probe: 1` 的 JSON。
 * @param {string} stdout
 * @returns {Record<string, unknown> | undefined}
 */
export function parseProbeOutput(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed?.probe === 1) return parsed
    } catch { /* 继续找上一行 */ }
  }
  return undefined
}

/**
 * 按探测结果过滤 NVENC 候选。没有探测结果、或探测里没有 nvenc 后端时原样返回。
 * oneVPL/AMF 在探测里只表示运行时在位，`*_qsv` / `*_amf` 仍按 ffmpeg 能力尝试。
 * @param {string[]} encoders 候选编码器
 * @param {Record<string, unknown> | undefined} probe `--probe` 结果
 * @param {{width?: number, height?: number}} [size] 出流尺寸，>0 时才按上限过滤
 * @returns {string[]}
 */
export function filterEncodersByProbe(encoders, probe, { width = 0, height = 0 } = {}) {
  if (!Array.isArray(encoders) || encoders.length === 0) return encoders
  const backends = Array.isArray(probe?.backends) ? probe.backends : undefined
  if (backends === undefined) return encoders
  const nvenc = backends.find((backend) => backend?.id === 'nvenc')
  if (nvenc === undefined) return encoders
  if (nvenc.available !== true) return encoders.filter((encoder) => !NVENC.test(encoder))

  const caps = new Map()
  for (const entry of Array.isArray(nvenc.codecs) ? nvenc.codecs : []) {
    if (typeof entry?.id === 'string') caps.set(entry.id, entry)
  }
  // 没有厂商适配器时，对应的 ffmpeg 硬件编码器也起不来；探测里有适配器列表才启用这层过滤。
  const adapters = Array.isArray(probe?.adapters) ? probe.adapters : undefined
  const hasVendor = (vendorId) => adapters === undefined
    || adapters.some((adapter) => adapter?.software !== true && Number(adapter?.vendorId) === vendorId)
  return encoders.filter((encoder) => {
    if (/_qsv$/.test(encoder) && !hasVendor(0x8086)) return false
    if (/_amf$/.test(encoder) && !hasVendor(0x1002)) return false
    if (!NVENC.test(encoder)) return true
    const codec = caps.get(codecOfEncoder(encoder))
    if (codec === undefined) return false
    if (width > 0 && Number(codec.maxWidth) > 0 && width > Number(codec.maxWidth)) return false
    if (height > 0 && Number(codec.maxHeight) > 0 && height > Number(codec.maxHeight)) return false
    return true
  })
}

/**
 * 在宿主里跑一次 --probe。超时或非零退出都返回 undefined，由调用方退回逐个尝试。
 * @param {string} streamPath pcwork-stream.exe
 * @param {number} timeoutMs
 * @returns {Promise<Record<string, unknown> | undefined>}
 */
export async function probeStream(streamPath, timeoutMs) {
  try {
    const { stdout } = await run(streamPath, ['--probe'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
    return parseProbeOutput(stdout)
  } catch {
    return undefined
  }
}
