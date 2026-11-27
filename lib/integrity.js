import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** 已处理过的目录：同一进程内不重复调用 icacls（每次调用都要起一个进程） */
const settled = new Set()

function icaclsPath() {
  return process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'icacls.exe') : 'icacls.exe'
}

/**
 * 让子会话里的低完整性进程也能往这个目录写。
 *
 * 子会话里的进程运行在 Low Mandatory Level（S-1-16-4096），宿主创建的目录对它们等于只读：
 * helper 日志、Chrome profile、ProcessSingleton 锁文件都写不进去，Chrome 报
 * `Lock file can not be created: 拒绝访问 (0x5)` 后 21 秒退出，CDP 端口起不来。
 *
 * 修法是给目录挂低完整性标签（`Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`），
 * Low 能写，Medium/High 照旧能写。没带标签的连整棵树一起重挂。
 */
export async function writableForLowIntegrity(dir, warn = () => {}) {
  if (typeof dir !== 'string' || dir.length === 0) return
  if (settled.has(dir)) return
  try {
    await mkdir(dir, { recursive: true })
  } catch (error) {
    warn(`目录建不出来：${dir}：${error.message}`)
    return
  }
  const icacls = icaclsPath()
  try {
    const { stdout } = await run(icacls, [dir], { windowsHide: true })
    if (/Low Mandatory Level/i.test(stdout)) {
      settled.add(dir)
      return
    }
  } catch (error) {
    // icacls 都跑不起来（非 Windows / 权限异常）就没必要往下折腾，只告警
    warn(`读取目录完整性标签失败（子会话里的进程可能写不进这个目录）：${dir}：${error.message}`)
    return
  }
  try {
    await run(icacls, [dir, '/setintegritylevel', '(OI)(CI)L', '/T', '/C', '/Q'], { windowsHide: true })
    settled.add(dir)
  } catch (error) {
    warn(`低完整性标签设置失败（子会话里的进程可能写不进这个目录）：${dir}：${error.message}`)
  }
}