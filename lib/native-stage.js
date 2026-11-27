// 原生二进制的运行位置。
//
// DSH 沙箱给工作区目录打上 Low 强制标签，规则被文件继承，从工作区启动的 exe 一律是 Low，
// 连 SYSTEM 服务用 Medium 令牌创建也压不过。子会话传输只发给 Medium 进程，所以运行时
// 必须把 exe 放到工作区之外。实测记录见 `.trellis/spec/child-session.md`。
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { isSupportedPlatform } from './platform.js'

/** 需要搬出去的原生程序；缺哪个就跳过哪个。readiness 也用它判断安装是否齐全。 */
export const STAGED = ['pcwork-sidecar.exe', 'pcwork-session-ctl.exe', 'pcwork-helper.exe', 'pcwork-stream.exe', 'pcwork-desktop.exe']

/** 清理同一根目录下非当前指纹的旧副本；旧进程还占着文件时删不掉，只记警告。 */
function cleanupStaleDirs(root, current, warn) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^bin-[0-9a-f]{12}$/.test(entry.name)) continue
    const path = join(root, entry.name)
    if (path === current) continue
    try {
      rmSync(path, { recursive: true, force: true })
    } catch (error) {
      warn(`旧的原生程序目录没删掉（${path}）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function localAppData() {
  const fromEnv = process.env.LOCALAPPDATA
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return join(homedir(), 'AppData', 'Local')
}

/**
 * 版本指纹：只认文件内容会变的那几个属性，够用且不必读全文。
 * 变化时换一个目录，避免正在运行的 exe 被覆盖（Windows 会拒绝写正在执行的文件）。
 */
function fingerprint(nativeDir) {
  const hash = createHash('sha1')
  for (const name of STAGED) {
    const path = join(nativeDir, name)
    if (!existsSync(path)) continue
    const stat = statSync(path)
    hash.update(`${name}:${stat.size}:${stat.mtimeMs};`)
  }
  return hash.digest('hex').slice(0, 12)
}

/**
 * 把原生程序复制到工作区之外的私有目录，返回改写过的 options。
 * 失败时原样返回，并把原因交给调用方记日志。这是性能/权限降级，不该让整个会话起不来。
 */
export function stageNative(options, warn = () => {}) {
  // 原生程序只有 Windows 版本：别的平台没有可搬的东西，也不该在 ~/AppData/Local 下建目录
  if (!isSupportedPlatform()) return options
  const nativeDir = options.nativeDir
  if (typeof nativeDir !== 'string' || nativeDir.length === 0) return options
  if (process.env.PCWORK_NO_STAGE === '1') return options

  try {
    const dir = join(localAppData(), 'dsh-pcwork', `bin-${fingerprint(nativeDir)}`)
    mkdirSync(dir, { recursive: true })
    let copied = 0
    for (const name of STAGED) {
      const source = join(nativeDir, name)
      if (!existsSync(source)) continue
      const target = join(dir, name)
      const fresh = existsSync(target) && statSync(target).size === statSync(source).size
      if (!fresh) {
        copyFileSync(source, target)
        copied += 1
      }
    }
    if (!existsSync(join(dir, 'pcwork-sidecar.exe'))) {
      warn(`侧车没搬成功（${nativeDir}），仍在原目录运行`)
      return options
    }
    if (copied > 0) warn(`原生程序已搬到 ${dir}`)
    cleanupStaleDirs(join(localAppData(), 'dsh-pcwork'), dir, warn)
    return {
      ...options,
      // readiness 需要知道原始安装包目录：pcwork-launch.exe 不参与 staging
      sourceNativeDir: nativeDir,
      nativeDir: dir,
      sidecarPath: join(dir, basename(options.sidecarPath ?? 'pcwork-sidecar.exe')),
      sessionCtlPath: join(dir, basename(options.sessionCtlPath ?? 'pcwork-session-ctl.exe')),
      helperPath: join(dir, basename(options.helperPath ?? 'pcwork-helper.exe')),
      streamPath: join(dir, basename(options.streamPath ?? 'pcwork-stream.exe')),
    }
  } catch (error) {
    warn(`原生程序搬家失败：${error instanceof Error ? error.message : String(error)}`)
    return options
  }
}