// pcwork_browser 的 extension 分支：动作分发、截图落盘与错误信封。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserExtError } from '../lib/browser-ext/actions.js'
import { runExtensionBrowserAction } from '../lib/browser-ext/tool.js'
import { makeTempDir } from '../test-support/temp-dir.js'

function fakeManager() {
  return {
    calls: [],
    async open(owner, args) { this.calls.push(['open', owner, args]); return { ok: true, tabs: [{ id: 1 }] } },
    async close(owner) { this.calls.push(['close', owner]); return { ok: true, closed: true } },
    status() { return { connected: [], selected: null, sessions: [] } },
    async listTabs(owner) { return [{ id: 1, url: 'https://a.test' }] },
    async perform(owner, action, args) {
      this.calls.push([action, owner, args])
      if (action === 'snapshot') return { text: 'node 1 button', tabId: 1 }
      if (action === 'screenshot') return { image: { data: Buffer.from('img').toString('base64'), mimeType: 'image/png' }, width: 2, height: 3 }
      if (action === 'click') throw new BrowserExtError('tab_not_owned', 'this tab belongs to another session')
      return { text: `${action} ok` }
    },
  }
}

test('extension 动作分发走 manager，截图写入 snapshotDir', async (t) => {
  const manager = fakeManager()
  const snapshotDir = await makeTempDir(t, 'pcwork-ext-shot-')
  const opened = await runExtensionBrowserAction({ browserExt: manager, owner: 'owner', args: { action: 'open', url: 'https://a.test' }, snapshotDir })
  assert.equal(opened.ok, true)
  assert.deepEqual(manager.calls[0], ['open', 'owner', { url: 'https://a.test' }])
  const snapshot = await runExtensionBrowserAction({ browserExt: manager, owner: 'owner', args: { action: 'snapshot' }, snapshotDir })
  assert.equal(snapshot.ok, true)
  assert.match(snapshot.text, /node 1/)
  const screenshot = await runExtensionBrowserAction({ browserExt: manager, owner: 'owner', args: { action: 'screenshot' }, snapshotDir })
  assert.equal(screenshot.ok, true)
  assert.equal(screenshot.width, 2)
  assert.equal((await readFile(screenshot.path, 'utf8')), 'img')
})

test('扩展错误折成 ok:false 信封，不抛给工具层', async () => {
  const result = await runExtensionBrowserAction({ browserExt: fakeManager(), owner: 'owner', args: { action: 'click', ref: '1' }, snapshotDir: tmpdir() })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'tab_not_owned')
  assert.match(result.detail, /another session/)
})
