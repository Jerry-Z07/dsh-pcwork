// Chrome/Edge native messaging host 的安装与清理：只在原厂 host 不存在时写我们自己的注册项。
// 测试通过注入 registry 与临时 stateDir，不碰真实机器。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bridgeFilePath } from './bridge.js'

const execFileAsync = promisify(execFile)
const DEFAULT_HOST_ENTRY = fileURLToPath(new URL('./host-entry.js', import.meta.url))

export const BROWSERS = ['chrome', 'edge']
export const ADAPTERS = ['workbuddy', 'minimax']

export const HOST_NAMES = {
  workbuddy: ['com.workbuddy.extension', 'com.workbuddy_ai.extension'],
  minimax: ['com.minimax.mcode_browser'],
}

export const EXTENSION_IDS = {
  workbuddy: [
    'kkjblpnnljnmbhaaakgcmfioipgamgii',
    'ajnnogdfpilbhkeggdjlcokgglijmdde',
    'ndbfelmlimfjklodckmbalfioaehegpc',
  ],
  minimax: [
    'dikdibhbmegbieeigjacifcjdockofko',
    'aoalhfmkmbmaclcklmfhcngoipekoiej',
  ],
}

export const REGISTRY_ROOTS = {
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
}

/** 读 reg query 的默认值；解析不出来返回 undefined。 */
export function parseRegQueryDefault(stdout) {
  // reg.exe 的默认值标签跟随系统语言（可能是乱码），只认 REG_SZ 后的路径即可。
  const match = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(stdout ?? ''))
  return match ? match[1].trim() : undefined
}

/** 真实 Windows 注册表读写（HKCU）。 */
export function createRegistry({ exec = execFileAsync } = {}) {
  return {
    async readDefault(key) {
      try {
        const { stdout } = await exec('reg', ['query', key, '/ve'], { windowsHide: true })
        return parseRegQueryDefault(stdout)
      } catch {
        return undefined
      }
    },
    async writeDefault(key, value) {
      await exec('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true })
    },
    async deleteKey(key) {
      try { await exec('reg', ['delete', key, '/f'], { windowsHide: true }) } catch { /* 已不存在 */ }
    },
  }
}

function normalized(value) {
  return value ? normalize(resolve(value)).toLowerCase() : ''
}

function cmdQuote(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

/** 生成 wrapper 的 .cmd 内容：Node 与脚本都用绝对路径。 */
export function wrapperContent({ nodePath, hostEntryPath, bridgeFile, adapter, browser }) {
  return [
    '@echo off',
    'chcp 65001 >nul 2>&1',
    `${cmdQuote(nodePath)} ${cmdQuote(hostEntryPath)} --bridge ${cmdQuote(bridgeFile)} --adapter ${adapter} --browser ${browser}`,
    '',
  ].join('\r\n')
}

/** 生成 native messaging 清单；allowed_origins 只写已知扩展 ID，不用通配。 */
export function hostManifest({ hostName, wrapperPath, adapter }) {
  return {
    name: hostName,
    description: `PCWork browser extension host (${adapter})`,
    path: wrapperPath,
    type: 'stdio',
    allowed_origins: EXTENSION_IDS[adapter].map((id) => `chrome-extension://${id}/`),
  }
}

/** 一个 adapter + browser 的原厂 host 是否已经注册（不是我们写的）。 */
export async function detectVendorHost({ registry, adapter, browser, ledger = [] }) {
  const root = REGISTRY_ROOTS[browser]
  for (const hostName of HOST_NAMES[adapter]) {
    const key = `${root}\\${hostName}`
    const current = await registry.readDefault(key)
    if (current === undefined) continue
    const ours = ledger.some((entry) => entry.key.toLowerCase() === key.toLowerCase() && normalized(entry.manifestPath) === normalized(current))
    if (!ours) return { vendor: true, hostName, key, path: current }
  }
  return { vendor: false }
}

/**
 * 安装 PCWork 自己的 host。原厂 host 已在任一 host 名上注册时跳过整个 adapter+browser，
 * 不覆盖它的注册项。返回每个 adapter/browser 的结果，供首次引导和设置页显示。
 */
export async function installExtensionHosts({
  stateDir, nodePath = process.execPath, hostEntryPath = DEFAULT_HOST_ENTRY,
  registry = createRegistry(), adapters = ADAPTERS, browsers = BROWSERS, logger,
} = {}) {
  const dir = join(stateDir, 'browser-ext')
  const ledgerFile = join(dir, 'install.json')
  let ledger = []
  try { ledger = JSON.parse(await readFile(ledgerFile, 'utf8')).entries ?? [] } catch { ledger = [] }
  const results = []
  for (const adapter of adapters) {
    for (const browser of browsers) {
      const vendor = await detectVendorHost({ registry, adapter, browser, ledger })
      if (vendor.vendor) {
        results.push({ adapter, browser, installed: false, skipped: 'vendor-host', hostName: vendor.hostName })
        continue
      }
      const folder = join(dir, adapter, browser)
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const wrapperPath = join(folder, 'run.cmd')
      const bridgeFile = bridgeFilePath(stateDir)
      await writeFile(wrapperPath, wrapperContent({ nodePath, hostEntryPath, bridgeFile, adapter, browser }), 'utf8')
      for (const hostName of HOST_NAMES[adapter]) {
        const manifestPath = join(folder, `${hostName}.json`)
        const manifest = hostManifest({ hostName, wrapperPath, adapter })
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
        const key = `${REGISTRY_ROOTS[browser]}\\${hostName}`
        const current = await registry.readDefault(key)
        const ours = ledger.find((entry) => entry.key.toLowerCase() === key.toLowerCase())
        if (current !== undefined && !(ours && normalized(ours.manifestPath) === normalized(current))) {
          results.push({ adapter, browser, installed: false, skipped: 'vendor-host', hostName })
          continue
        }
        await registry.writeDefault(key, manifestPath)
        const entry = { key, hostName, adapter, browser, manifestPath, manifestFile: manifestPath, wrapperFile: wrapperPath }
        const index = ledger.findIndex((value) => value.key.toLowerCase() === key.toLowerCase())
        if (index >= 0) ledger[index] = entry
        else ledger.push(entry)
        results.push({ adapter, browser, installed: true, hostName, manifestPath })
      }
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(ledgerFile, JSON.stringify({ version: 1, entries: ledger }, null, 2), 'utf8')
  logger?.info?.(`[pcwork] browser extension host install: ${results.filter((r) => r.installed).length} written`)
  return results
}

/**
 * 清理 PCWork 写过的所有 host：先核对注册表值仍是我们的 manifest，才删键；
 * 原厂扩展、原厂注册项和它的二进制都不动。返回每个键的清理结果。
 */
export async function uninstallExtensionHosts({ stateDir, registry = createRegistry() } = {}) {
  const dir = join(stateDir, 'browser-ext')
  const ledgerFile = join(dir, 'install.json')
  let ledger = []
  try { ledger = JSON.parse(await readFile(ledgerFile, 'utf8')).entries ?? [] } catch { ledger = [] }
  const results = []
  for (const entry of ledger) {
    const current = await registry.readDefault(entry.key)
    if (current === undefined) {
      results.push({ key: entry.key, removed: false, reason: 'missing' })
    } else if (normalized(current) !== normalized(entry.manifestPath)) {
      results.push({ key: entry.key, removed: false, reason: 'changed-by-someone-else' })
    } else {
      await registry.deleteKey(entry.key)
      results.push({ key: entry.key, removed: true })
    }
    for (const file of new Set([entry.manifestFile, entry.wrapperFile])) {
      if (typeof file === 'string' && file.startsWith(dir)) await rm(file, { force: true }).catch(() => {})
    }
  }
  for (const adapter of ADAPTERS) {
    for (const browser of BROWSERS) await rm(join(dir, adapter, browser), { recursive: true, force: true }).catch(() => {})
  }
  await rm(ledgerFile, { force: true }).catch(() => {})
  await rm(join(dir, 'bridge.json'), { force: true }).catch(() => {})
  return results
}
