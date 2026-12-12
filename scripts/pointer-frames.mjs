// 从 marker-busy.apng 提取忙状态帧，供主桌面 broker 本地循环播放。
// 帧数和帧间隔以 APNG 的 acTL/fcTL 为准；原生侧按 60ms 播放，改动动效时同步检查。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderMarker, encodePng } from '../assets/agent-pointer/render.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const apngPath = join(root, 'assets', 'agent-pointer', 'marker-busy.apng')
const outDir = process.argv[2] ?? join(root, 'native', 'out', 'pointer-frames')

let frames = 18
let delayMs = 60
try {
  const apng = readFileSync(apngPath)
  let offset = 8
  while (offset + 12 <= apng.length) {
    const length = apng.readUInt32BE(offset)
    const type = apng.toString('ascii', offset + 4, offset + 8)
    if (type === 'acTL') frames = apng.readUInt32BE(offset + 8)
    if (type === 'fcTL') {
      const num = apng.readUInt16BE(offset + 8 + 20)
      const den = apng.readUInt16BE(offset + 8 + 22)
      if (num > 0) delayMs = den === 0 ? num : Math.round((num * 1000) / den)
      break
    }
    offset += 12 + length
  }
} catch {
  console.warn('marker-busy.apng 缺失，按 18 帧 / 60ms 生成')
}

mkdirSync(outDir, { recursive: true })
if (delayMs !== 60) {
  throw new Error(`marker-busy.apng 帧间隔是 ${delayMs}ms；PointerOverlay 固定按 60ms 播放，同步修改后再构建`)
}
for (let k = 0; k < frames; k++) {
  const { rgba, size } = renderMarker('busy', (k * 360) / frames)
  const name = `marker-busy-${String(k).padStart(2, '0')}.png`
  writeFileSync(join(outDir, name), encodePng(size, size, rgba))
}
console.log(`pointer frames: ${frames} x ${delayMs}ms -> ${outDir}`)
