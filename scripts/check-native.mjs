import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

const components = [
  ['pcwork-sidecar.exe', ['native/sidecar', 'native/common']],
  ['pcwork-session-ctl.exe', ['native/session', 'native/common']],
  ['pcwork-helper.exe', ['native/helper', 'native/common']],
  ['pcwork-stream.exe', [
    'native/encode/stream_server.cpp',
    'native/encode/encoder.h',
    'native/encode/encoder_util.h',
    'native/encode/encoder_nvenc.cpp',
    'native/encode/encoder_nvenc.h',
    'native/encode/encoder_vpl.cpp',
    'native/encode/encoder_vpl.h',
    'native/encode/encoder_amf.cpp',
    'native/encode/encoder_amf.h',
    'native/encode/mft_encoder.cpp',
    'native/encode/mft_encoder.h',
  ]],
  ['pcwork-desktop.exe', ['native/desktop', 'native/common']],
  ['pcwork-launch.exe', ['native/launch']],
]

async function sourceMtime(paths) {
  let newest = 0
  for (const path of paths) {
    const full = join(root, path)
    const info = await stat(full)
    if (info.isDirectory()) {
      for (const name of await readdir(full)) {
        if (!name.endsWith('.cs')) continue
        const entry = await stat(join(full, name))
        newest = Math.max(newest, entry.mtimeMs)
      }
    } else {
      newest = Math.max(newest, info.mtimeMs)
    }
  }
  return newest
}

for (const [name, sources] of components) {
  const exe = join(root, 'native/out', name)
  let info
  try {
    info = await stat(exe)
  } catch {
    throw new Error(`native/out/${name} 缺失；先按 README「构建」编译。`)
  }
  if (!info.isFile() || info.size === 0) {
    throw new Error(`native/out/${name} 为空；重新编译后再打包。`)
  }
  let sourceTime
  try {
    sourceTime = await sourceMtime(sources)
  } catch {
    continue
  }
  if (info.mtimeMs < sourceTime) {
    throw new Error(`native/out/${name} 早于源码；重新编译后再打包。`)
  }
}

console.log('native/out 的 6 个运行时程序齐全。')
