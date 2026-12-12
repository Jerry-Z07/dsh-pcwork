import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REQUIRED_BINARIES } from '../lib/readiness.js'

const root = fileURLToPath(new URL('..', import.meta.url))

const components = [
  ['pcwork-sidecar.exe', ['native/sidecar', 'native/common']],
  ['pcwork-session-ctl.exe', ['native/session', 'native/common']],
  ['pcwork-helper.exe', ['native/helper', 'native/common', 'assets/agent-pointer']],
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
  ['pcwork-desktop.exe', [
    'native/desktop',
    'native/common',
    'assets/agent-pointer',
    'assets/agent-pointer/render.mjs',
    'assets/agent-pointer/marker-busy.apng',
    'scripts/pointer-frames.mjs',
  ]],
  ['pcwork-launch.exe', ['native/launch']],
  ['pcwork-viewer.exe', ['native/viewer/viewer.cpp', 'native/viewer/h264_decoder.cpp', 'native/viewer/h264_decoder.h']],
]

const unchecked = REQUIRED_BINARIES.filter((name) => !components.some(([component]) => component === name))
if (unchecked.length > 0) throw new Error(`检查清单缺少运行时程序：${unchecked.join('、')}`)

async function sourceMtime(paths) {
  let newest = 0
  for (const path of paths) {
    const full = join(root, path)
    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    if (info.isDirectory()) {
      for (const name of await readdir(full)) {
        if (!name.endsWith('.cs') && !name.endsWith('.png')) continue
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

console.log(`native/out 的 ${components.length} 个运行时程序齐全。`)
