// 日志目录维护：helper 日志按数量和时间清，常驻日志按大小轮转，诊断时读尾部若干行。
// 清理只处理插件自己生成的文件名，不碰用户放进 logDir 的其他文件。
import { readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000

/** helper 每个管道一份日志，按天增长的是文件数，不是单文件体积 */
export const LOG_RETENTION_DEFAULTS = {
  helperMaxAgeMs: 7 * DAY_MS,
  helperMaxFiles: 100,
  rotateBytes: 4 * 1024 * 1024,
}

/** 由插件或原生进程持续追加的日志；只滚一代，旧文件由下一次写入重新创建。
 * stream.log 每次编码进程启动都按截断方式重开，不会累积，故不在这里轮转。 */
const ROTATED_LOGS = new Set(['sidecar.log', 'plugin.jsonl'])

const HELPER_LOG = /^helper-.*\.log$/i

async function remove(path, result) {
  try {
    await rm(path, { force: true })
    result.removed += 1
  } catch {
    result.failed += 1
  }
}

async function rotate(path, result) {
  try {
    const backup = `${path}.1`
    await rm(backup, { force: true })
    await rename(path, backup)
    result.rotated += 1
  } catch {
    // Windows 上文件被进程占用时 rename 会失败；下一天再试，不影响当前写入
    result.failed += 1
  }
}

/**
 * 清理一轮日志。
 * @param {string} logDir 日志目录
 * @param {object} [options] 覆盖默认保留参数，测试用
 * @param {number} [options.now] 当前时间，测试用
 * @returns {Promise<{removed:number, rotated:number, failed:number}>}
 */
export async function pruneLogs(logDir, options = {}) {
  const helperMaxAgeMs = options.helperMaxAgeMs ?? LOG_RETENTION_DEFAULTS.helperMaxAgeMs
  const helperMaxFiles = options.helperMaxFiles ?? LOG_RETENTION_DEFAULTS.helperMaxFiles
  const rotateBytes = options.rotateBytes ?? LOG_RETENTION_DEFAULTS.rotateBytes
  const now = options.now ?? Date.now()
  const result = { removed: 0, rotated: 0, failed: 0 }

  let entries
  try {
    entries = await readdir(logDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return result
    throw error
  }

  const helpers = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(logDir, entry.name)
    if (HELPER_LOG.test(entry.name)) {
      let info
      try {
        info = await stat(path)
      } catch {
        result.failed += 1
        continue
      }
      if (info.mtimeMs < now - helperMaxAgeMs) await remove(path, result)
      else helpers.push({ path, mtimeMs: info.mtimeMs })
      continue
    }
    if (!ROTATED_LOGS.has(entry.name)) continue
    let info
    try {
      info = await stat(path)
    } catch {
      result.failed += 1
      continue
    }
    if (info.size > rotateBytes) await rotate(path, result)
  }

  helpers.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const overflow = helpers.length - Math.max(0, helperMaxFiles)
  for (let index = 0; index < overflow; index += 1) await remove(helpers[index].path, result)

  return result
}

/** 读不到的行按空处理，诊断不能因为日志缺失而抛错 */
async function readLines(path) {
  try {
    const trimmed = (await readFile(path, 'utf8')).trimEnd()
    return trimmed.length === 0 ? [] : trimmed.split('\n')
  } catch {
    return []
  }
}

/**
 * 取会话服务日志末尾若干行。
 * 当前文件不足时补读轮转出的 `.1`：刚滚过一代时失败现场在上一代里。
 * @param {string} logDir 日志目录
 * @param {number} [lines] 需要的行数
 * @returns {Promise<string>} 一行都没有时返回空串
 */
export async function readLogTail(logDir, lines = 8) {
  const current = await readLines(join(logDir, 'sidecar.log'))
  if (current.length >= lines) return current.slice(-lines).join('\n')
  const rotated = await readLines(join(logDir, 'sidecar.log.1'))
  return [...rotated, ...current].slice(-lines).join('\n')
}
