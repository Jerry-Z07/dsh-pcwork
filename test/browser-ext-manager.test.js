// BrowserExtManager 与真实 WebSocket 桥：host 声明适配器后，open 经协议回到扩展。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserExtManager } from '../lib/browser-ext/index.js'

test('manager 接受 host 的 hello，open 经桥发 MiniMax call 并返回会话标签', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pcwork-ext-manager-'))
  const manager = createBrowserExtManager({
    options: { previewRoute: '/pcwork/preview', browserExtension: 'auto', stateDir },
    logger: { info() {}, warn() {} },
  })
  const server = createServer()
  server.on('upgrade', (request, socket, head) => {
    try { manager.bridge.handleUpgrade(request, socket, head) } catch (error) { socket.destroy(error) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/?token=${manager.bridge.token}`)
  await once(ws, 'open')
  const tabs = []
  ws.addEventListener('message', (event) => {
    const outer = JSON.parse(event.data)
    const message = outer.payload
    if (outer.type !== 'frame' || message?.type !== 'call') return
    let result
    if (message.tool === 'group_status') result = { text: '', routeMeta: { groupId: 1, tabIds: [...tabs] } }
    else if (message.tool === 'tab_open') { const id = 55 + tabs.length; tabs.push(id); result = { text: 'Created', routeMeta: { groupId: 1, tabIds: [id] } } }
    else result = { text: `${message.tool} ok` }
    ws.send(JSON.stringify({ type: 'frame', payload: { type: 'result', id: message.id, ok: true, result } }))
  })
  ws.send(JSON.stringify({ type: 'hello', adapter: 'minimax', browser: 'edge' }))
  for (let i = 0; i < 50 && manager.entries.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(manager.entries.size, 1)
  const opened = await manager.open('owner', { url: 'https://a.test' })
  assert.equal(opened.adapter, 'minimax')
  assert.equal(opened.tabs.length, 1)
  assert.equal(opened.tabs[0].id, 55)
  assert.equal(manager.status().selected, 'minimax:edge')
  await manager.close('owner')
  assert.equal(manager.status().sessions.length, 0)
  ws.close()
  manager.dispose()
  server.close()
})
