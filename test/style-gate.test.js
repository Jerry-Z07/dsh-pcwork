import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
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
  'lib/client.assist.js',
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
  'lib/client.assist.js',
  'lib/client.settings.js',
]

const bannedTerms = ['虚拟桌面', '抓快照', '打开会话', '关闭会话', '侧车', '智能体']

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

function proseText(text) {
  const lines = []
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    lines.push(line.replace(/`[^`]*`/g, ''))
  }
  return lines.join('\n')
}

function localMarkdownTargets(text) {
  const targets = []
  const lines = []
  let inFence = false
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) lines.push(line.replace(/`[^`]*`/g, ''))
  }
  const body = lines.join('\n')
  for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].trim().replace(/^<(.*)>$/, '$1')
    if (/^(https?:|mailto:|data:|#)/.test(target)) continue
    targets.push(target)
  }
  for (const match of body.matchAll(/<(?:img|a)\b[^>]*\b(?:src|href)="([^"]+)"/gi)) {
    const target = match[1].trim()
    if (/^(https?:|mailto:|data:|#)/.test(target)) continue
    targets.push(target)
  }
  return targets
}

test('主要用户文档不使用旧术语', async () => {
  for (const file of primaryUserDocs) {
    const text = proseText(await read(file))
    for (const term of bannedTerms) {
      assert.ok(!text.includes(term), `${file} 出现旧术语「${term}」`)
    }
  }
})

test('文档本地链接与图片指向的文件存在', async () => {
  const specFiles = await walk('.trellis/spec', new Set(['.md']), new Set())
  for (const file of [...userDocs, ...specFiles]) {
    const text = await read(file)
    for (const target of localMarkdownTargets(text)) {
      const path = target.split(/[?#]/)[0]
      if (path === '') continue
      const resolved = resolve(dirname(join(root, file)), path)
      await assert.doesNotReject(stat(resolved), `${file} 的链接或图片 ${target} 不存在`)
    }
  }
})

test('UI 源文件不使用旧术语', async () => {
  for (const file of uiFiles) {
    const text = await read(file)
    for (const term of bannedTerms) {
      assert.ok(!text.includes(term), `${file} 出现旧术语「${term}」`)
    }
  }
})

test('源码注释没有装饰分隔与 region', async () => {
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

test('测试文件统一用 makeTempDir 注册清理，不裸调 mkdtemp 留残留目录', async () => {
  const entries = (await readdir(join(root, 'test'), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
    .map((entry) => `test/${entry.name}`)
  const needle = 'mkdtemp' + '('
  const syncNeedle = 'mkdtempSync' + '('
  const offenders = []
  for (const file of entries) {
    const lines = (await read(file)).split('\n')
    lines.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, '')
      if (code.includes(needle) || code.includes(syncNeedle)) offenders.push(`${file}:${index + 1}`)
    })
  }
  assert.deepEqual(offenders, [], '改用 test-support/temp-dir.js 的 makeTempDir / makeTempDirSync 自动清理')
})
