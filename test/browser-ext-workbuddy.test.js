// WorkBuddy 适配器：握手、channel 隔离、租约续期、错误码和收尾。
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkBuddyAdapter } from '../lib/browser-ext/workbuddy.js'

function fakeWorkBuddy() {
  const sent = []
  const tabsByChannel = new Map()
  let nextTab = 20
  let adapter
  const result = (message, value) => queueMicrotask(() => adapter.onMessage({
    type: 'provider_result', command_id: message.command_id, ok: true, result: value,
  }))
  const error = (message, code, text) => queueMicrotask(() => adapter.onMessage({
    type: 'provider_result', command_id: message.command_id, ok: false, error: { code, message: text },
  }))
  const send = (message) => {
    sent.push(message)
    if (message.type !== 'command') return
    const tabs = tabsByChannel.get(message.channel_epoch) ?? []
    tabsByChannel.set(message.channel_epoch, tabs)
    switch (message.method) {
      case 'tabs.new': {
        const tab = { id: String(nextTab++), generation: 'g1', url: message.params.url ?? 'about:blank', title: 'T', selected: false }
        tabs.push(tab)
        result(message, tab)
        break
      }
      case 'tabs.list':
        result(message, tabs)
        break
      case 'dom_cua.get_visible_dom':
        result(message, 'node_id=1 button "Go"')
        break
      case 'tab.goto':
        result(message, { id: String(message.params.tabId), generation: message.params.generation, url: message.params.url, title: 'T', selected: false })
        break
      case 'tabs.finalize':
        tabsByChannel.set(message.channel_epoch, [])
        result(message, { closed: [], released: [] })
        break
      case 'force_error':
        error(message, 'tab_not_owned', 'this tab belongs to another session')
        break
      default:
        result(message, null)
    }
  }
  adapter = new WorkBuddyAdapter({ send, leaseTtlMs: 60, renewMs: 15, timeoutMs: 500 })
  return { adapter, sent }
}

function hello(adapter) {
  adapter.onMessage({ type: 'provider_hello', protocol_min: 1, protocol_max: 1, extension_id: 'x', extension_version: '0.2.10' })
}

test('WorkBuddy 握手回 ack，两个会话各开一个 channel 且不能串 tabId', async () => {
  const { adapter, sent } = fakeWorkBuddy()
  hello(adapter)
  const ack = sent.find((m) => m.type === 'provider_hello_ack')
  assert.equal(ack.protocol, 1)
  assert.equal(ack.shared_saas, true)
  assert.equal(typeof ack.provider_epoch, 'string')
  const a = await adapter.open('owner-a', { url: 'https://a.test' })
  const b = await adapter.open('owner-b', { url: 'https://b.test' })
  assert.notEqual(a.tabs[0].id, b.tabs[0].id)
  const opens = sent.filter((m) => m.type === 'channel_open')
  assert.equal(opens.length, 2)
  assert.notEqual(opens[0].channel_epoch, opens[1].channel_epoch)
  assert.ok(opens.every((m) => m.lease_ttl_ms === 60))
  await assert.rejects(() => adapter.perform('owner-a', 'snapshot', { tabId: b.tabs[0].id }), /不属于当前会话/)
  await adapter.perform('owner-a', 'snapshot', {})
  const snap = sent.findLast((m) => m.method === 'dom_cua.get_visible_dom')
  assert.equal(snap.channel_epoch, opens.find((m) => m.session_id === 'owner-a').channel_epoch)
  assert.equal(snap.params.tabId, a.tabs[0].id)
  await adapter.close('owner-a')
  await adapter.close('owner-b')
})

test('WorkBuddy 续租在租约 TTL 内发出，关闭后不再发', async () => {
  const { adapter, sent } = fakeWorkBuddy()
  hello(adapter)
  await adapter.open('owner', { url: 'https://a.test' })
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.ok(sent.some((m) => m.type === 'channel_renew'))
  await adapter.close('owner')
  const count = sent.length
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sent.length, count)
})

test('WorkBuddy 把扩展错误码原样带回，并把断线挂到进行中的调用', async () => {
  const { adapter } = fakeWorkBuddy()
  hello(adapter)
  await adapter.open('owner', { url: 'https://a.test' })
  await assert.rejects(() => adapter.connection.call('owner', 'force_error', {}), (error) => error.code === 'tab_not_owned')
  const pending = adapter.connection.call('owner', 'never_returns', {})
  adapter.onDisconnect('host exited')
  await assert.rejects(() => pending, /host exited/)
  await assert.rejects(() => adapter.perform('owner', 'snapshot', {}), /还没有完成握手/)
})
