// 打包清单必须覆盖运行时原生程序；npm pack 的 JSON 结构随 npm 版本变化。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REQUIRED_BINARIES } from '../lib/readiness.js'
import { parsePackReport } from '../scripts/pack-report.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('package.json 的 files 覆盖运行时原生程序', () => {
  const files = new Set(pkg.files)
  for (const name of REQUIRED_BINARIES) {
    assert.ok(files.has(`native/out/${name}`), `缺少 native/out/${name}`)
  }
})

test('npm pack 的数组输出解析为第一份报告', () => {
  const report = parsePackReport(JSON.stringify([{ files: [{ path: 'lib/index.js' }], unpackedSize: 10 }]))
  assert.equal(report.files[0].path, 'lib/index.js')
  assert.equal(report.unpackedSize, 10)
})

test('npm pack 的对象输出解析为第一份报告', () => {
  const report = parsePackReport(JSON.stringify({ 'dsh-pcwork': { files: [{ path: 'lib/index.js' }], unpackedSize: 10 } }))
  assert.equal(report.files[0].path, 'lib/index.js')
  assert.equal(report.unpackedSize, 10)
})

test('npm pack 的前置输出不影响 JSON 解析', () => {
  const report = parsePackReport('native/out 的 7 个运行时程序齐全。\n{"dsh-pcwork":{"files":[],"unpackedSize":0}}')
  assert.deepEqual(report.files, [])
})

test('npm pack 输出没有 files 时抛错', () => {
  assert.throws(() => parsePackReport('{"dsh-pcwork":{}}'), /缺少 files/)
})

test('锁文件只记录可移植的 tarball 地址', () => {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
  const urls = Object.values(lock.packages ?? {}).map((entry) => entry?.resolved).filter(Boolean)
  const bad = urls.filter((url) => !url.startsWith('https://registry.npmjs.org/'))
  assert.deepEqual(bad, [], `package-lock.json 只能写 https://registry.npmjs.org/ 地址：${bad.slice(0, 3).join('、')}`)
})

test('npm test 与 test:unit 覆盖 test 目录下全部测试文件，不再漏跑新增测试', () => {
  const listed = {
    test: new Set(pkg.scripts.test.split(/\s+/)),
    unit: new Set(pkg.scripts['test:unit'].split(/\s+/)),
  }
  const all = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.test.js')).map((name) => `test/${name}`)
  assert.ok(all.length >= 91)
  for (const file of all) {
    assert.ok(listed.test.has(file), `npm test 漏了 ${file}`)
    assert.ok(listed.unit.has(file), `test:unit 漏了 ${file}`)
  }
})
