// host 安装账本与注册表避让：原厂 host 在时不覆盖，清理只删自己的键。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOST_NAMES,
  REGISTRY_ROOTS,
  installExtensionHosts,
  parseRegQueryDefault,
  uninstallExtensionHosts,
} from '../lib/browser-ext/host-install.js'

function memoryRegistry(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async readDefault(key) { return map.get(key) },
    async writeDefault(key, value) { map.set(key, value) },
    async deleteKey(key) { map.delete(key) },
  }
}

test('parseRegQueryDefault 读 reg query 的默认值', () => {
  assert.equal(parseRegQueryDefault('HKEY_CURRENT_USER\\X\r\n    (Default)    REG_SZ    C:\\a\\manifest.json\r\n'), 'C:\\a\\manifest.json')
  assert.equal(parseRegQueryDefault('    (Default)    REG_EXPAND_SZ    %USERPROFILE%\\m.json'), '%USERPROFILE%\\m.json')
  assert.equal(parseRegQueryDefault('no value'), undefined)
})

test('没有原厂 host 时写 manifest、wrapper 与注册表，并生成账本', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-host-install-'))
  const registry = memoryRegistry()
  const results = await installExtensionHosts({ stateDir, registry, adapters: ['minimax'], browsers: ['edge'], nodePath: 'C:\\node\\node.exe' })
  assert.equal(results.length, 1)
  assert.equal(results[0].installed, true)
  const key = `${REGISTRY_ROOTS.edge}\\${HOST_NAMES.minimax[0]}`
  const manifestPath = registry.map.get(key)
  assert.ok(manifestPath)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifest.name, 'com.minimax.mcode_browser')
  assert.equal(manifest.type, 'stdio')
  assert.deepEqual(manifest.allowed_origins, [
    'chrome-extension://dikdibhbmegbieeigjacifcjdockofko/',
    'chrome-extension://aoalhfmkmbmaclcklmfhcngoipekoiej/',
  ])
  const wrapper = await readFile(manifest.path, 'utf8')
  assert.match(wrapper, /--adapter minimax --browser edge/)
  assert.ok((await stat(manifest.path)).isFile())
  const ledger = JSON.parse(await readFile(join(stateDir, 'browser-ext', 'install.json'), 'utf8'))
  assert.equal(ledger.entries.length, 1)
  assert.equal(ledger.entries[0].key, key)
})

test('原厂 host 已注册时跳过，不覆盖它的路径', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-host-vendor-'))
  const key = `${REGISTRY_ROOTS.chrome}\\${HOST_NAMES.minimax[0]}`
  const registry = memoryRegistry({ [key]: 'C:\\vendor\\relay.cmd' })
  const results = await installExtensionHosts({ stateDir, registry, adapters: ['minimax'], browsers: ['chrome'] })
  assert.equal(results[0].installed, false)
  assert.equal(results[0].skipped, 'vendor-host')
  assert.equal(registry.map.get(key), 'C:\\vendor\\relay.cmd')
  await assert.rejects(() => stat(join(stateDir, 'browser-ext', 'minimax', 'chrome', 'run.cmd')))
})

test('卸载只删自己写的注册项，原厂路径和已改变的键保留', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-host-uninstall-'))
  const registry = memoryRegistry()
  await installExtensionHosts({ stateDir, registry, adapters: ['workbuddy'], browsers: ['edge'] })
  const keys = [...registry.map.keys()]
  assert.equal(keys.length, 2)
  const first = keys[0]
  const manifestPath = registry.map.get(first)
  registry.map.set(first, 'C:\\someone-else\\manifest.json')
  const results = await uninstallExtensionHosts({ stateDir, registry })
  assert.equal(registry.map.get(first), 'C:\\someone-else\\manifest.json')
  assert.equal(registry.map.has(keys[1]), false)
  assert.ok(results.some((r) => r.reason === 'changed-by-someone-else'))
  await assert.rejects(() => stat(manifestPath))
  await assert.rejects(() => stat(join(stateDir, 'browser-ext', 'install.json')))
})
