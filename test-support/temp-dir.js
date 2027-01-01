// 测试临时目录统一出口：由 t.after 负责删除，禁止测试文件裸调 mkdtemp 后把目录留在系统 Temp。
import { mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }

/**
 * 创建测试临时目录并注册清理。
 * beforeCleanup 用于先关会话/停子进程：清理时必须先执行它再删目录，不依赖多个 t.after 的先后顺序。
 */
export async function makeTempDir(t, prefix = 'pcwork-test-', { baseDir, beforeCleanup } = {}) {
  const root = baseDir ?? tmpdir()
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, prefix))
  t.after(async () => {
    if (beforeCleanup !== undefined) await beforeCleanup().catch(() => {})
    await rm(dir, RM_OPTIONS)
  })
  return dir
}

export function makeTempDirSync(t, prefix = 'pcwork-test-', { baseDir, beforeCleanup } = {}) {
  const root = baseDir ?? tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, prefix))
  t.after(async () => {
    try { await beforeCleanup?.() } catch { /* 清理继续 */ }
    await rm(dir, RM_OPTIONS)
  })
  return dir
}
