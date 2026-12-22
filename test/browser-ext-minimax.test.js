// MiniMax 适配器：协议 id、会话参数、标签归属和断线。
import test from 'node:test'
import assert from 'node:assert/strict'
import { MiniMaxAdapter } from '../lib/browser-ext/minimax.js'

function fakeMiniMax() {
  const sent = []
  const groups = new Map()
  let nextTab = 100
  let adapter
  const reply = (message) => {
    queueMicrotask(() => adapter.onMessage({ type: 'result', id: message.id, ok: true, result: message.result }))
  }
  adapter = new MiniMaxAdapter({
    send(message) {
      sent.push(message)
      if (message.type === 'hello') return
      if (message.type !== 'call') return
      const { tool, args } = message
      if (tool === 'group_status') {
        let group = groups.get(args.session)
        if (!group && args.autoCreate !== false) { group = { id: 1 + groups.size, tabs: new Set() }; groups.set(args.session, group) }
        reply({ ...message, result: group
          ? { text: `Your group (groupId ${group.id})`, routeMeta: { groupId: group.id, tabIds: [...group.tabs] } }
          : { text: 'No group' } })
        return
      }
      if (tool === 'tab_open') {
        const group = groups.get(args.session)
        const id = nextTab++
        group.tabs.add(id)
        reply({ ...message, result: { text: `Created tabId ${id} in group`, routeMeta: { groupId: group.id, tabIds: [id] } } })
        return
      }
      if (tool === 'group_done') {
        groups.delete(args.session)
        reply({ ...message, result: { text: 'Done' } })
        return
      }
      reply({ ...message, result: { text: `${tool} ok` } })
    },
  })
  return { adapter, sent, groups }
}

test('MiniMax 适配器用 session 隔离会话，并拒绝别会话的 tabId', async () => {
  const { adapter, sent } = fakeMiniMax()
  adapter.attach()
  assert.equal(sent[0].type, 'hello')
  const first = await adapter.open('owner-a', { url: 'https://a.test' })
  const second = await adapter.open('owner-b', { url: 'https://b.test' })
  assert.equal(first.tabs.length, 1)
  assert.notEqual(first.tabs[0].id, second.tabs[0].id)
  assert.ok(sent.filter((m) => m.type === 'call').every((m) => typeof m.args.session === 'string'))
  await assert.rejects(() => adapter.perform('owner-a', 'snapshot', { tabId: second.tabs[0].id }), /不属于当前会话/)
  const snap = await adapter.perform('owner-a', 'snapshot', {})
  assert.match(snap.text, /snapshot ok/)
  const click = sent.findLast((m) => m.tool === 'snapshot')
  assert.equal(click.args.session, 'owner-a')
  assert.equal(click.args.tabId, first.tabs[0].id)
})

test('MiniMax 适配器映射 fill 与断线后的调用', async () => {
  const { adapter, sent } = fakeMiniMax()
  adapter.attach()
  const opened = await adapter.open('owner', { url: 'https://a.test' })
  await adapter.perform('owner', 'fill', { ref: 'e1', text: 'hello' })
  const type = sent.findLast((m) => m.tool === 'type')
  assert.deepEqual(type.args, { tabId: opened.tabs[0].id, session: 'owner', ref: 'e1', text: 'hello', clear: true })
  const pending = adapter.perform('owner', 'wait', { text: 'never' })
  adapter.onDisconnect('browser closed')
  await assert.rejects(() => pending, /browser closed|断开/)
  await assert.rejects(() => adapter.perform('owner', 'snapshot', {}), /还没有连接/)
})
