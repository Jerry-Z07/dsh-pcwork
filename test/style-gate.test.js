import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const emDash = '\u2014\u2014'
const regionMarker = '#' + 'region'
const endRegionMarker = '#' + 'endregion'

const userDocs = [
  'README.md',
  'CONTRIBUTING.md',
  'docs/faq.md',
  'docs/interface.md',
  'docs/operations.md',
  'docs/configuration.md',
  'docs/development.md',
  'docs/tools.md',
]

const primaryUserDocs = [
  'README.md',
  'docs/faq.md',
  'docs/interface.md',
  'docs/operations.md',
]

const uiFiles = [
  'lib/client.js',
  'lib/client.shared.js',
  'lib/client.stream.js',
  'lib/client.pip.js',
  'lib/client.panel.js',
  'lib/client.settings.js',
  'lib/remote-viewer.js',
  'native/helper/Badge.cs',
  'native/desktop/Hud.cs',
  'locale/zh.json',
  'locale/en.json',
]

const clientFiles = [
  'lib/client.js',
  'lib/client.shared.js',
  'lib/client.stream.js',
  'lib/client.pip.js',
  'lib/client.panel.js',
  'lib/client.settings.js',
]

const bannedTerms = ['虚拟桌面', '抓快照', '打开会话', '关闭会话', '侧车', '智能体']
const bannedMeta = ['用户不需要', '日常使用不需要', '这页给', '这页是给', '不需要读这一页']
const bannedSlop = ['赋能', '至关重要', '深入探讨', '无缝', '闭环', '不仅仅是', '标志着', '让我们', '总而言之']

async function read(path) {
  return (await readFile(join(root, path), 'utf8')).replace(/\r\n/g, '\n')
}

async function walk(dir, extensions, skipNames) {
  const files = []
  const entries = await readdir(join(root, dir), { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (skipNames.has(entry.name)) continue
      files.push(...await walk(join(dir, entry.name), extensions, skipNames))
      continue
    }
    if (extensions.has(extname(entry.name))) files.push(join(dir, entry.name))
  }
  return files
}

async function readClientSources() {
  const sources = []
  for (const file of clientFiles) sources.push({ file, source: await read(file) })
  return sources
}

function markdownLinks(text) {
  const links = []
  const pattern = /\[[^\]]*\]\(([^)]+)\)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const target = match[1].trim().replace(/^<(.*)>$/, '$1')
    if (/^(https?:|mailto:)/.test(target) || target.startsWith('#')) continue
    links.push(target)
  }
  return links
}

test('主要用户文档不使用旧术语', async () => {
  for (const file of primaryUserDocs) {
    const text = await read(file)
    for (const term of bannedTerms) {
      assert.ok(!text.includes(term), `${file} 出现旧术语「${term}」`)
    }
  }
})

test('用户文档不写面向读者的元说明', async () => {
  for (const file of userDocs) {
    const text = await read(file)
    for (const phrase of bannedMeta) {
      assert.ok(!text.includes(phrase), `${file} 出现元说明「${phrase}」`)
    }
  }
})

test('用户文档不使用营销腔与 AI 套话', async () => {
  for (const file of userDocs) {
    const text = await read(file)
    for (const phrase of bannedSlop) {
      assert.ok(!text.includes(phrase), `${file} 出现套话「${phrase}」`)
    }
  }
})

test('文档与 spec 不使用破折号', async () => {
  const specFiles = await walk('.trellis/spec', new Set(['.md']), new Set())
  for (const file of [...userDocs, ...specFiles]) {
    const text = await read(file)
    assert.ok(!text.includes(emDash), `${file} 出现破折号`)
  }
})

test('README 章节顺序固定', async () => {
  const text = await read('README.md')
  const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim())
  const required = ['安装', '快速开始', '工具', '界面', '配置与运维', '构建', '限制与注意', '许可证']
  let previous = -1
  for (const heading of required) {
    const index = headings.indexOf(heading)
    assert.notEqual(index, -1, `README 缺少章节「${heading}」`)
    assert.ok(index > previous, `README 章节「${heading}」顺序不正确`)
    previous = index
  }
})

test('文档相对链接指向的文件存在', async () => {
  const specFiles = await walk('.trellis/spec', new Set(['.md']), new Set())
  for (const file of [...userDocs, ...specFiles]) {
    const text = await read(file)
    for (const link of markdownLinks(text)) {
      const path = link.split('#')[0]
      if (path === '') continue
      const target = resolve(dirname(join(root, file)), path)
      await assert.doesNotReject(stat(target), `${file} 的链接 ${link} 不存在`)
    }
  }
})

test('operations 与 development 保持文档边界', async () => {
  const operations = await read('docs/operations.md')
  const development = await read('docs/development.md')
  assert.ok(!/^## 测试/m.test(operations), 'operations 不应承载测试')
  assert.ok(!/^## 构建/m.test(operations), 'operations 不应承载构建')
  assert.ok(/^## 测试/m.test(development), 'development 应承载测试')
  assert.ok(/^## 构建原生程序/m.test(development), 'development 应承载原生构建')
  assert.ok(operations.includes('development.md'), 'operations 应指向 development')
})

test('UI 源文件不使用旧术语', async () => {
  for (const file of uiFiles) {
    const text = await read(file)
    for (const term of bannedTerms) {
      assert.ok(!text.includes(term), `${file} 出现旧术语「${term}」`)
    }
  }
})

test('源码注释没有装饰分隔、region 与破折号', async () => {
  const extensions = new Set(['.js', '.mjs', '.cs', '.cpp', '.ps1'])
  const skipNames = new Set(['node_modules', 'out', 'winrt', 'bin', 'logs', '.git', '.tmp'])
  const files = []
  for (const dir of ['lib', 'native', 'test', 'e2e', 'test-support', 'scripts']) {
    files.push(...await walk(dir, extensions, skipNames))
  }
  const separator = /^\s*\/\/\s*[-=*_]{3,}\s*$/m
  const blockSeparator = /^\s*\/\*+\s*[-=*_]{3,}/m
  for (const file of files) {
    const text = await read(file)
    assert.ok(!text.includes(regionMarker), `${file} 出现 ${regionMarker}`)
    assert.ok(!text.includes(endRegionMarker), `${file} 出现 ${endRegionMarker}`)
    assert.ok(!separator.test(text), `${file} 出现装饰分隔`)
    assert.ok(!blockSeparator.test(text), `${file} 出现装饰分隔`)
    assert.ok(!text.includes(emDash), `${file} 出现破折号`)
  }
})

test('README 的构建命令与 package.json 一致', async () => {
  const readme = await read('README.md')
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(typeof pkg.scripts?.['build:native'], 'string', 'package.json 缺少 build:native')
  assert.equal(typeof pkg.scripts?.['check:style'], 'string', 'package.json 缺少 check:style')
  assert.ok(readme.includes('npm run build:native'), 'README 缺少构建命令')
})

// 面板文案标记：ui("...") 里的参数原样上界面，闸门按它取文案。
// 设置页的 zh 字典按 t 键取，同样是用户文案，一并检查。
const panelCopyMarker = 'ui('
// 槽位描述与标签给开发看，不上界面
const devLabelPrefix = 'pcwork: '
const devLabels = new Set(['PCWork 预览画面'])
// 方位指路：说不出是哪个字段，只能让读者自己找
const directionWords = ['上方', '下方', '左侧', '右侧', '此处', '这里', '上面', '下面']
// 短串多是控件标签，同一个动词出现在多个按钮上不算重复
const sentenceLength = 10

/**
 * 扫客户端源文件的字符串字面量，跳过注释与模板字面量。
 * @param {string} source 源文件
 * @returns {{ marked: Array<{ text: string, line: number }>, unmarked: Array<{ text: string, line: number }> }}
 */
function scanClientCopy(source) {
  const marked = []
  const unmarked = []
  let i = 0
  let line = 1
  let depth = 0
  let dictionaryDepth = -1
  let expectDictionary = false

  const readQuoted = (quote) => {
    let j = i + 1
    while (j < source.length) {
      if (source[j] === '\\') { j += 2; continue }
      if (source[j] === quote) break
      j++
    }
    return { text: source.slice(i + 1, j), end: j + 1 }
  }

  while (i < source.length) {
    const c = source[i]
    if (c === '\n') { line++; i++; continue }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++
        i++
      }
      i += 2
      continue
    }
    if (c === '{') {
      depth++
      if (expectDictionary) { dictionaryDepth = depth; expectDictionary = false }
      i++
      continue
    }
    if (c === '}') {
      if (depth === dictionaryDepth) dictionaryDepth = -1
      depth--
      i++
      continue
    }
    if (source.startsWith('const SETTINGS_DICTIONARY', i)) {
      expectDictionary = true
      i += 'const SETTINGS_DICTIONARY'.length
      continue
    }
    if (c === '`') {
      const start = i + 1
      i++
      let nested = 0
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === '\n') { line++; i++; continue }
        if (source[i] === '$' && source[i + 1] === '{') { nested++; i += 2; continue }
        if (source[i] === '}' && nested > 0) { nested--; i++; continue }
        if (source[i] === '`' && nested === 0) break
        i++
      }
      const text = source.slice(start, i)
      const before = source.slice(0, start - 1).replace(/\s+$/, '')
      if (/[\u4e00-\u9fa5]/.test(text)) {
        if (before.endsWith(panelCopyMarker)) marked.push({ text, line })
        else unmarked.push({ text, line })
      }
      i++
      continue
    }
    if (c === '"' || c === "'") {
      const { text, end } = readQuoted(c)
      const startLine = line
      for (let k = i; k < end; k++) if (source[k] === '\n') line++
      const isCopy = /[\u4e00-\u9fa5]/.test(text)
        && !devLabels.has(text)
        && !text.startsWith(devLabelPrefix)
      if (isCopy) {
        const before = source.slice(0, i).replace(/\s+$/, '')
        if (dictionaryDepth >= 0 || before.endsWith(panelCopyMarker)) marked.push({ text, line: startLine })
        else unmarked.push({ text, line: startLine })
      }
      i = end
      continue
    }
    i++
  }
  return { marked, unmarked }
}

test('面板文案都包在 ui() 里', async () => {
  const listing = []
  for (const { file, source } of await readClientSources()) {
    for (const { text, line } of scanClientCopy(source).unmarked) listing.push(`${file}:${line}: ${text}`)
  }
  assert.deepEqual(listing, [], '这些中文字没包 ui()，用户看的字和开发看的字分不开')
})

test('同一句界面文案只写一次', async () => {
  const seen = new Map()
  for (const { file, source } of await readClientSources()) {
    for (const { text, line } of scanClientCopy(source).marked) {
      if (text.length < sentenceLength) continue
      seen.set(text, [...(seen.get(text) ?? []), `${file}:${line}`])
    }
  }
  const repeated = [...seen]
    .filter(([, lines]) => lines.length > 1)
    .map(([text, lines]) => `${lines.join('/')}: ${text}`)
  assert.deepEqual(repeated, [], '同一句写了两遍，抽成常量，让代码和文案说同一件事')
})

test('界面文案不写方位指路', async () => {
  const hits = []
  for (const { file, source } of await readClientSources()) {
    for (const { text, line } of scanClientCopy(source).marked) {
      if (directionWords.some((word) => text.includes(word))) hits.push(`${file}:${line}: ${text}`)
    }
  }
  assert.deepEqual(hits, [], '文案要说出是哪个字段，不用上方、下方、这里指路')
})
