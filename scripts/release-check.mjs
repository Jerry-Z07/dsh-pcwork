#!/usr/bin/env node
// 发版前的机械检查：静态闸门、单元测试、打包清单、版本与发版文本。
// 真机 e2e 依赖本机桌面与子会话名额，默认不跑，用 --e2e=live,remote,desktop,app 指定。

import { spawnSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { REQUIRED_BINARIES } from '../lib/readiness.js'
import { parsePackReport } from './pack-report.mjs'
import { checkReleaseNote } from './release-notes.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const forbiddenEntry = /(^|\/)(node_modules|test|e2e|\.tmp)\/|\.(obj|bak|log|pdb|user)$/
const e2eNames = ['live', 'remote', 'desktop', 'app']

const { values: options } = parseArgs({
  options: {
    release: { type: 'boolean', default: false },
    tagged: { type: 'boolean', default: false },
    e2e: { type: 'string', default: '' },
    help: { type: 'boolean', short: 'h', default: false }
  }
})

const releaseChecks = options.release || options.tagged

if (options.help) {
  console.log(`用法：npm run release:check [-- --release | --tagged] [-- --e2e=live,remote,desktop,app]

默认跑静态闸门、单元测试、打包清单与包元数据。
--release 本地发版前：额外要求工作树干净、版本未发布、发版文本齐全、tag 未占用、当前提交已镜像到 public。
--tagged 在已推送的 tag 上运行（CI）：要求版本未发布、发版文本齐全、tag 与版本号一致。
--e2e 指定要跑的真机测试，可组合，live 与 desktop 会占用桌面会话，app 需要桌面端未运行。`)
  process.exit(0)
}

const requestedE2e = options.e2e
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean)
for (const name of requestedE2e) {
  if (!e2eNames.includes(name)) {
    console.error(`未知的 e2e 名称 ${name}，可选 ${e2eNames.join('、')}`)
    process.exit(2)
  }
}

const results = []

function record(level, name, detail = '') {
  results.push({ level, name, detail })
}

async function step(name, fn, { soft = false } = {}) {
  try {
    record('ok', name, await fn())
  } catch (error) {
    record(soft && !releaseChecks ? 'warn' : 'fail', name, error.message)
  }
}

function shell(command, env = {}) {
  return spawnSync(command, {
    cwd: root,
    encoding: 'utf8',
    shell: true,
    env: { ...process.env, ...env },
    maxBuffer: 32 * 1024 * 1024,
  })
}

function run(command, env = {}) {
  const result = shell(command, env)
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-12).join('\n')
    throw new Error(output || `${command} 退出码 ${result.status}`)
  }
  return result.stdout ?? ''
}

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(' ')} 失败`)
  return result.stdout
}

function exists(path) {
  return stat(join(root, path)).then(() => true, () => false)
}

function flatten(value, prefix = '', out = new Map()) {
  for (const [key, item] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) flatten(item, path, out)
    else out.set(path, item)
  }
  return out
}

function semver(value) {
  const [core, pre = ''] = String(value).split('-')
  const parts = core.split('.').map((item) => Number.parseInt(item, 10) || 0)
  return { parts, pre }
}

function isNewer(candidate, baseline) {
  const left = semver(candidate)
  const right = semver(baseline)
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] > right.parts[index]
  }
  if (left.pre === right.pre) return false
  if (left.pre === '') return true
  if (right.pre === '') return false
  return left.pre > right.pre
}

await step('工作树干净', async () => {
  const status = git(['status', '--porcelain']).trim()
  if (status === '') return ''
  throw new Error(`${status.split('\n').length} 个文件未提交，先提交再发版`)
}, { soft: true })

await step('没有尾随空白与冲突标记', async () => {
  for (const args of [['diff', '--check'], ['diff', '--cached', '--check']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stdout.trim().split('\n').slice(0, 6).join('；'))
  }
  return ''
})

await step('仓库没有构建产物与备份文件', async () => {
  const tracked = git(['ls-files']).split('\n').filter(Boolean)
  const shipped = tracked.filter((path) => !path.startsWith('.trellis/'))
  const bad = shipped.filter((path) => /\.(obj|bak|log|pdb|user|tmp)$/.test(path) || path.startsWith('native/out/'))
  if (bad.length > 0) throw new Error(`被跟踪的文件：${bad.slice(0, 5).join('、')}，用 git rm --cached 移出仓库`)
  return `${tracked.length} 个跟踪文件`
})

await step('原生程序齐全且不早于源码', async () => {
  if (process.platform !== 'win32') return '非 Windows，跳过'
  run('node scripts/check-native.mjs')
  return `${REQUIRED_BINARIES.length} 个可执行文件`
})

await step('单元测试', async () => {
  const output = run(pkg.scripts.test)
  const pass = output.match(/ℹ pass (\d+)/)
  const fail = output.match(/ℹ fail (\d+)/)
  if (fail !== null && Number(fail[1]) > 0) {
    const names = output.split('\n').filter((line) => line.startsWith('✖')).slice(0, 5)
    throw new Error(`${fail[1]} 项失败：${names.join('；') || '见 npm test 输出'}`)
  }
  return `${pass === null ? '通过' : `${pass[1]} 项通过`}`
})

await step('打包清单', async () => {
  const output = run('npm pack --dry-run --json --ignore-scripts')
  const report = parsePackReport(output)
  const files = new Set(report.files.map((item) => item.path))
  const required = [
    'lib/index.js',
    'lib/client.js',
    'cordis.patch.yml',
    'locale/zh.json',
    'locale/en.json',
    'README.md',
    'docs/operations.md',
    ...REQUIRED_BINARIES.map((name) => `native/out/${name}`)
  ]
  const missing = required.filter((path) => !files.has(path))
  if (missing.length > 0) throw new Error(`包内缺少 ${missing.join('、')}，检查 files 白名单与 native 构建`)
  const extra = [...files].filter((path) => forbiddenEntry.test(path))
  if (extra.length > 0) throw new Error(`包内混入 ${extra.slice(0, 5).join('、')}`)
  if (report.unpackedSize > 6 * 1024 * 1024) {
    throw new Error(`解包后 ${Math.round(report.unpackedSize / 1024)} KB，超过 6 MB`)
  }
  return `${files.size} 个文件，解包 ${Math.round(report.unpackedSize / 1024)} KB`
})

await step('包元数据', async () => {
  if (pkg.private === true) throw new Error('package.json 仍有 private: true，npm 会拒绝发布')
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) throw new Error('package.json 缺少 files 白名单')
  for (const key of ['repository', 'homepage', 'bugs', 'license']) {
    if (pkg[key] === undefined) throw new Error(`package.json 缺少 ${key}`)
  }
  if (pkg.engines?.node === undefined) throw new Error('package.json 缺少 engines.node')
  if (pkg.engines?.dsh === undefined) throw new Error('package.json 缺少 engines.dsh')
  return `${pkg.name}@${pkg.version}`
})

await step('导出目标与 dsh 声明', async () => {
  const targets = []
  const collect = (value) => {
    if (typeof value === 'string') targets.push(value)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect)
  }
  collect(pkg.exports)
  const missing = []
  for (const target of targets) {
    if (target.endsWith('package.json') || target.includes('*')) continue
    if (!await exists(target)) missing.push(target)
  }
  if (missing.length > 0) throw new Error(`exports 指向的文件不存在：${missing.join('、')}`)
  const patch = pkg.dsh?.bundle?.patch
  if (typeof patch !== 'string') throw new Error('package.json 缺少 dsh.bundle.patch')
  if (!await exists(patch)) throw new Error(`dsh.bundle.patch 指向的 ${patch} 不存在`)
  const injected = pkg.dsh?.client?.inject ?? []
  const local = injected.filter((name) => pkg.dependencies?.[name] !== undefined)
  if (local.length > 0) throw new Error(`dsh.client.inject 里的 ${local.join('、')} 同时是本包依赖，客户端会加载两份`)
  const foreign = injected.filter((name) => !name.startsWith('@deepseek-ai/'))
  if (foreign.length > 0) throw new Error(`dsh.client.inject 只能列宿主模块：${foreign.join('、')}`)
  return `${targets.length} 个导出目标，注入 ${injected.length} 个宿主模块`
})

await step('README 工具表与注册工具一致', async () => {
  const files = (await readdir(join(root, 'lib'))).filter((file) => /^tools-.*\.js$/.test(file))
  const sources = await Promise.all(files.map((file) => readFile(join(root, 'lib', file), 'utf8')))
  const registered = new Set([...sources.join('\n').matchAll(/name: '(pcwork_[a-z_]+)'/g)].map((match) => match[1]))
  const readme = await readFile(join(root, 'README.md'), 'utf8')
  const section = readme.slice(readme.indexOf('## 工具'), readme.indexOf('## 界面'))
  const documented = new Set([...section.matchAll(/^\| `(pcwork_[a-z_]+)`/gm)].map((match) => match[1]))
  const missing = [...registered].filter((name) => !documented.has(name))
  const stale = [...documented].filter((name) => !registered.has(name))
  if (missing.length > 0) throw new Error(`README 工具表缺少 ${missing.join('、')}`)
  if (stale.length > 0) throw new Error(`README 工具表里的 ${stale.join('、')} 已不在 lib/tools-*.js`)
  const claim = readme.match(/注册 (\d+) 个/)
  if (claim === null) throw new Error('README 没有写注册工具数量')
  if (Number(claim[1]) !== registered.size) throw new Error(`README 写注册 ${claim[1]} 个，实际 ${registered.size} 个`)
  return `${registered.size} 个工具`
})

await step('中英文语言包键一致', async () => {
  const zh = flatten(JSON.parse(await readFile(join(root, 'locale/zh.json'), 'utf8')))
  const en = flatten(JSON.parse(await readFile(join(root, 'locale/en.json'), 'utf8')))
  const missing = [...zh.keys()].filter((key) => !en.has(key))
  const extra = [...en.keys()].filter((key) => !zh.has(key))
  if (missing.length > 0) throw new Error(`en.json 缺少 ${missing.slice(0, 5).join('、')}`)
  if (extra.length > 0) throw new Error(`en.json 多出 ${extra.slice(0, 5).join('、')}`)
  return `${zh.size} 个键`
})

if (releaseChecks) {
  await step('版本未发布', async () => {
    const published = JSON.parse(run('npm view dsh-pcwork versions --json'))
    const versions = Array.isArray(published) ? published : [published]
    if (versions.includes(pkg.version)) throw new Error(`${pkg.version} 已经在 npm 上，先改 package.json 的版本号`)
    const latest = run('npm view dsh-pcwork version').trim()
    if (latest !== '' && !isNewer(pkg.version, latest)) {
      throw new Error(`${pkg.version} 不高于线上 ${latest}，确认是否漏了版本号`)
    }
    return `${pkg.version} 高于线上 ${latest}`
  })

  await step('发版文本', async () => {
    const notePath = `docs/release-notes/v${pkg.version}.md`
    const note = await readFile(join(root, notePath), 'utf8').catch(() => {
      throw new Error(`缺少 ${notePath}，按 .trellis/spec/release.md 补一份`)
    })
    return `${notePath}，${checkReleaseNote({ version: pkg.version, note })}`
  })

  if (options.tagged) {
    await step('tag 与版本号一致', async () => {
      const tag = (process.env.GITHUB_REF_NAME ?? git(['describe', '--tags', '--exact-match', 'HEAD'])).trim()
      if (tag !== `v${pkg.version}`) throw new Error(`tag ${tag} 与 package.json 的 ${pkg.version} 不一致`)
      return tag
    })
  } else {
    await step('版本 tag 未被占用', async () => {
      const tags = git(['tag', '-l', `v${pkg.version}`]).trim()
      if (tags !== '') throw new Error(`本地已有 tag ${tags}，换版本号或删掉旧 tag`)
      return `v${pkg.version} 未创建`
    })

    await step('当前提交已镜像到 public', async () => {
      const head = git(['rev-parse', 'HEAD']).trim()
      const state = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/pcwork/published-main'], { cwd: root, encoding: 'utf8' })
      if (state.status !== 0) throw new Error('缺少 refs/pcwork/published-main，镜像状态不完整，先跑一次提交钩子')
      if (state.stdout.trim() !== head) {
        throw new Error('当前提交还没镜像到 public，先让提交钩子跑完再打 tag')
      }
      const published = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/pcwork/published-public'], { cwd: root, encoding: 'utf8' })
      if (published.status !== 0) throw new Error('缺少 refs/pcwork/published-public，镜像状态不完整')
      return `tag 打在 ${published.stdout.trim().slice(0, 8)}`
    })

    await step('public 已推到公开仓库', async () => {
      const local = git(['rev-parse', 'refs/heads/public']).trim()
      const remote = git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0].trim()
      if (remote === '') throw new Error('公开仓库还没有 main 分支，先跑 git push origin public:main')
      if (remote !== local) {
        throw new Error(`公开仓库 main 在 ${remote.slice(0, 8)}，本地 public 在 ${local.slice(0, 8)}，先跑 git push origin public:main`)
      }
      return `origin/main 在 ${local.slice(0, 8)}`
    })
  }
}

// 真机用例靠环境变量 opt-in。这里显式跑到哪个就替用户设好，跳过时按用例给下一步。
const e2eSetup = {
  desktop: { env: { PCWORK_E2E_DESKTOP: '1' }, hint: '先跑 npm run build:native 并确认机器登录过桌面' },
  app: { env: { PCWORK_APP_E2E: '1' }, hint: '先退出桌面端并确认 native/out 里有 sidecar' },
}

for (const name of requestedE2e) {
  await step(`真机测试 ${name}`, async () => {
    const setup = e2eSetup[name] ?? { env: {}, hint: '确认桌面与凭据是否就绪' }
    const output = run(`npm run test:${name}`, setup.env)
    const skipped = (output.match(/ℹ skipped (\d+)/) ?? [])[1]
    if (Number(skipped) > 0) throw new Error(`${skipped} 项被跳过，${setup.hint}`)
    return '通过'
  })
}

const symbol = { ok: '✓', warn: '!', fail: '✗' }
console.log(`\n${pkg.name}@${pkg.version} 发版前检查`)
for (const item of results) {
  console.log(`${symbol[item.level]} ${item.name}${item.detail === '' ? '' : `：${item.detail}`}`)
}

if (requestedE2e.length === 0) {
  console.log('· 真机测试未运行，需要时加 --e2e=live,remote,desktop,app')
}

const failed = results.filter((item) => item.level === 'fail')
const warned = results.filter((item) => item.level === 'warn')
console.log(failed.length === 0 ? `\n全部通过${warned.length === 0 ? '' : `，${warned.length} 项提醒`}` : `\n${failed.length} 项未通过`)
process.exit(failed.length === 0 ? 0 : 1)
