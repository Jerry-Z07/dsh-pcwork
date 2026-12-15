// 指针主题资源：renderAll 的产物要和仓库里的 PNG 对得上，每个 PNG 都要进原生嵌入清单。
// 尺寸与热点契约由 native-source.test.js 管，这里只管文件名与柔光层的语义。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderAll } from '../assets/agent-pointer/render.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const assetDir = join(root, 'assets', 'agent-pointer')

// 柔光画布就是覆盖层窗口，光心跟着热点走：Agent 窗口 144 逻辑像素里热点在 56，
// marker 窗口 208 里热点在正中 104。画布尺寸由 native-source.test.js 保证是 256 与 384。
const glows = [
  { name: 'agent-idle-glow.png', centre: 56 / 144 },
  { name: 'marker-idle-glow.png', centre: 0.5 },
]

// 渲染器只写 8 位 RGBA 非隔行 PNG，解码按这个形态来，够读出 alpha
function decodeRgba(bytes) {
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const parts = []
  let offset = 8
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') parts.push(bytes.subarray(offset + 8, offset + 8 + length))
    offset += 12 + length
  }
  const raw = inflateSync(Buffer.concat(parts))
  const stride = width * 4
  const data = Buffer.alloc(stride * height)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? cur[i - 4] : 0
      const b = prev[i]
      const c = i >= 4 ? prev[i - 4] : 0
      const v = row[i]
      if (filter === 0) cur[i] = v
      else if (filter === 1) cur[i] = (v + a) & 255
      else if (filter === 2) cur[i] = (v + b) & 255
      else if (filter === 3) cur[i] = (v + ((a + b) >> 1)) & 255
      else {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        cur[i] = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
    }
    cur.copy(data, y * stride)
    prev = cur
  }
  return { width, height, data }
}

const alphaAt = (image, x, y) => image.data[(y * image.width + x) * 4 + 3]

// alpha 总量：柔光铺得开但每一层都很淡，本体是实心形状，两者的量级不该接近
function alphaStats(image) {
  let sum = 0
  let max = 0
  for (let p = 0; p < image.width * image.height; p++) {
    const a = image.data[p * 4 + 3]
    sum += a
    if (a > max) max = a
  }
  return { sum, max }
}

const dir = await mkdtemp(join(tmpdir(), 'pcwork-pointer-'))
await renderAll(dir)
after(() => rm(dir, { recursive: true, force: true }))

const readPng = async (name) => decodeRgba(await readFile(join(dir, name)))
const committedPngs = async () => (await readdir(assetDir)).filter((name) => name.endsWith('.png'))

test('renderAll 写出的 PNG 与仓库里的 PNG 同名', async () => {
  const generated = (await readdir(dir)).filter((name) => name.endsWith('.png')).sort()
  const committed = (await committedPngs()).sort()
  assert.deepEqual(generated, committed, '两边的 PNG 文件名对不上：改了 render.mjs 没重新出图，或手改产物没改生成器')
})

test('每个 PNG 都进 build-native.ps1 的 $pointerAssets', async () => {
  const script = await readFile(join(root, 'scripts', 'build-native.ps1'), 'utf8')
  const list = script.match(/\$pointerAssets\s*=\s*@\(([\s\S]*?)\)/)
  assert.ok(list, 'scripts/build-native.ps1 里找不到 $pointerAssets 清单')
  const embedded = new Set([...list[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]))
  assert.ok(embedded.size > 0, `$pointerAssets 里没解析出资源名：${list[1].trim()}`)
  const missing = (await committedPngs()).filter((name) => !embedded.has(name.replace(/\.png$/, '')))
  assert.deepEqual(
    missing,
    [],
    `这些 PNG 不在 $pointerAssets 里：${missing.join('、')}。没有嵌进 pcwork-helper.exe 与 pcwork-desktop.exe，运行时只能退回代码里的占位图`,
  )
})

test('光晕最亮处落在光心，不低于 70', async () => {
  for (const { name, centre } of glows) {
    const image = await readPng(name)
    const cx = Math.floor(centre * image.width)
    const peak = alphaAt(image, cx, cx)
    // 峰值 0.30 到 0.34 落到 8 位是 77 到 87，低于 70 说明衰减起点被压暗或光心画偏了
    assert.ok(peak >= 70, `${name} 光心 (${cx},${cx}) 的 alpha 只有 ${peak}，柔光峰值要不低于 70`)
  }
})

test('光晕从光心到边界单调不增', async () => {
  for (const { name, centre } of glows) {
    const image = await readPng(name)
    const cx = Math.floor(centre * image.width)
    const cy = Math.floor(centre * image.height)
    let previous = alphaAt(image, cx, cy)
    let rises = 0
    for (let x = cx + 1; x < image.width; x++) {
      const value = alphaAt(image, x, cy)
      if (value > previous) {
        rises += 1
        assert.ok(value - previous <= 1, `${name} 在 x=${x} 处 alpha 从 ${previous} 抬到 ${value}，柔光往外走不该变亮`)
      }
      previous = value
    }
    // 8 位量化会制造少量平台和 1 级回抬，超过 2 处就不是量化而是光心与半径对不上
    assert.ok(rises <= 2, `${name} 沿 +x 有 ${rises} 处回抬，光心位置或半径和画布对不上`)
    assert.equal(previous, 0, `${name} 右边界 alpha 还是 ${previous}，柔光要在窗口边缘前落到 0`)
  }
})

test('光晕的 alpha 总量小于本体', async () => {
  for (const { name } of glows) {
    const glow = alphaStats(await readPng(name))
    const body = alphaStats(await readPng(name.replace('-glow', '')))
    // 本体填充的 alpha 在 224 以上，光晕层里出现接近不透明的像素就是把本体一起画了进来
    assert.ok(glow.max < 200, `${name} 最亮处 alpha ${glow.max}，柔光应当整层半透明`)
    const ratio = glow.sum / body.sum
    assert.ok(
      ratio < 1,
      `${name} 的 alpha 总量是 ${name.replace('-glow', '')} 的 ${ratio.toFixed(2)} 倍，看起来把本体也画进了柔光层`,
    )
  }
})

test('光晕在窗口边缘与四角完全透明', async () => {
  for (const { name } of glows) {
    const image = await readPng(name)
    const last = image.width - 1
    for (let i = 0; i < image.width; i++) {
      const edge = Math.max(alphaAt(image, i, 0), alphaAt(image, i, last), alphaAt(image, 0, i), alphaAt(image, last, i))
      // 半径等于光心到最近边界的距离，边界上有 alpha 就会在缩放时被窗口切出硬边
      assert.equal(edge, 0, `${name} 第 ${i} 条扫描线上的边界 alpha 是 ${edge}，柔光半径必须小于光心到边界的距离`)
    }
  }
})
