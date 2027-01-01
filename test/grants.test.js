// 令牌本体：签发、核对、记账、退款、收回。这里不碰桌面也不问用户。
// 「要不要签发」属于 lib/index.js 的工具，「桌面归谁」属于 lib/action-bus.js。
import test from 'node:test'
import assert from 'node:assert/strict'
import { GrantBook, GRANT_LIMITS, GRANT_PREFIX, labelOf } from '../lib/grants.js'
import { makeTempDir } from '../test-support/temp-dir.js'

const subagent = (id) => ({ id, origin: 'subagent' })
const need = (action, hwnd) => ({ action, hwnd })

function book(start = 1_000_000) {
  let clock = start
  const grants = new GrantBook({ now: () => clock })
  return { grants, tick: (ms) => { clock += ms } }
}

test('mint 生成带前缀的令牌，字段与额度都落在边界内', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', label: 'agent-1', actions: ['snapshot'], hwnd: 0x12, reason: '登录框' })

  assert.match(grant.id, new RegExp(`^${GRANT_PREFIX}`))
  assert.equal(grant.target, 's-1')
  assert.equal(grant.label, 'agent-1')
  assert.equal(grant.desktop, 'main')
  assert.deepEqual(grant.actions, ['snapshot'])
  assert.equal(grant.hwnd, 0x12)
  assert.equal(grant.maxActions, GRANT_LIMITS.maxActions)
  assert.equal(grant.used, 0)
  assert.equal(grant.reason, '登录框')
  assert.equal(grant.expiresAt, grant.createdAt + GRANT_LIMITS.ttlMs)
})

test('mint 夹取离谱的额度，不夹取就变成一张万能令牌', () => {
  const { grants } = book()
  const huge = grants.mint({ target: 's-1', actions: ['snapshot'], maxActions: 9_999, ttlMs: 9_999_999 })
  assert.equal(huge.maxActions, GRANT_LIMITS.maxActionCap)
  assert.equal(huge.expiresAt - huge.createdAt, GRANT_LIMITS.maxTtlMs)

  const tiny = grants.mint({ target: 's-1', actions: ['snapshot'], maxActions: 0, ttlMs: 1 })
  assert.equal(tiny.maxActions, 1)
  assert.equal(tiny.expiresAt - tiny.createdAt, 1_000)
})

test('mint 拒绝没有动作或没有目标的令牌', () => {
  const { grants } = book()
  assert.throws(() => grants.mint({ target: 's-1', actions: [] }), /至少一个动作/)
  assert.throws(() => grants.mint({ actions: ['snapshot'] }), /需要 target/)
})

test('authorize 放行时当场扣次数，票根逐条记账', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot', 'uiClick'], maxActions: 5 })
  const verdict = grants.authorize({
    token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot'), need('uiClick', 7)],
  })

  assert.equal(verdict.ok, true)
  assert.equal(grant.used, 2)
  assert.deepEqual(verdict.ticket.entries.map((entry) => entry.action), ['snapshot', 'uiClick'])
  assert.equal(verdict.ticket.entries[1].hwnd, 7)
  assert.equal(grant.ledger.length, 2)
})

test('别的子代理、别的桌面、陌生令牌都过不去', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot'] })

  const otherSession = grants.authorize({ token: grant.id, header: subagent('s-2'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(otherSession.ok, false)
  assert.equal(otherSession.code, 'token_rejected')
  assert.match(otherSession.detail, /另一个子代理/)

  const otherDesktop = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'virtual', needs: [need('snapshot')] })
  assert.equal(otherDesktop.code, 'token_rejected')

  const unknown = grants.authorize({ token: 'pwg_nope', header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'token_rejected')
  assert.equal(grant.used, 0)
})

test('过期令牌退回 token_expired，并当场从表里清掉', () => {
  const { grants, tick } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot'], ttlMs: 1_000 })
  tick(1_000)

  const verdict = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(verdict.code, 'token_expired')
  assert.equal(grants.size, 0)
})

test('次数用满后回 token_exhausted，半个动作也不放', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot'], maxActions: 1 })
  assert.equal(grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] }).ok, true)

  const second = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'token_exhausted')

  // 一次要多步也别放：原子性比「尽量满足」重要
  const batch = grants.mint({ target: 's-1', actions: ['snapshot', 'uiClick'], maxActions: 1 })
  const tooMany = grants.authorize({
    token: batch.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot'), need('uiClick')],
  })
  assert.equal(tooMany.code, 'token_exhausted')
  assert.equal(batch.used, 0)
})

test('动作不在集合里、窗口对不上都拒；没绑窗口则不校验窗口', () => {
  const { grants } = book()
  const bound = grants.mint({ target: 's-1', actions: ['uiClick'], hwnd: 0x20 })

  const wrongAction = grants.authorize({ token: bound.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(wrongAction.code, 'token_rejected')
  assert.match(wrongAction.detail, /不含/)

  const wrongHwnd = grants.authorize({ token: bound.id, header: subagent('s-1'), desktop: 'main', needs: [need('uiClick', 0x21)] })
  assert.equal(wrongHwnd.code, 'token_rejected')
  assert.match(wrongHwnd.detail, /只覆盖窗口/)

  // 坐标动作本来就不带 hwnd：绑了窗口的令牌也放行，交给桌面层的租约去管
  const noHwnd = grants.authorize({ token: bound.id, header: subagent('s-1'), desktop: 'main', needs: [need('uiClick')] })
  assert.equal(noHwnd.ok, true)

  const loose = grants.mint({ target: 's-1', actions: ['uiClick'] })
  const anyWindow = grants.authorize({ token: loose.id, header: subagent('s-1'), desktop: 'main', needs: [need('uiClick', 0x99)] })
  assert.equal(anyWindow.ok, true)
})

test('被前置闸门拦下的调用退款，真跑过的不退', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot'], maxActions: 3 })

  const stale = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(grant.used, 1)
  grants.settle(stale.ticket, { ok: false, reason: 'stale' })
  assert.equal(grant.used, 0)
  assert.equal(grant.ledger[0].state, 'refunded:stale')

  const ran = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  grants.settle(ran.ticket, { ok: false, reason: 'failed' })
  assert.equal(grant.used, 1)
  assert.equal(grant.ledger[1].state, 'failed')

  // 成功与没有票根都不该动账
  assert.deepEqual(grants.settle(stale.ticket, { ok: true }), { ok: true })
  assert.deepEqual(grants.settle(undefined, { ok: false, reason: 'stale' }), { ok: false, reason: 'stale' })
})

test('多步调用只退没执行的那几条：跑过的步骤照常计数', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['uiClick', 'snapshot'], maxActions: 10 })
  const verdict = grants.authorize({
    token: grant.id,
    header: subagent('s-1'),
    desktop: 'main',
    needs: [need('uiClick'), need('uiClick'), need('snapshot')],
  })
  assert.equal(grant.used, 3)

  grants.settle(verdict.ticket, { ok: false, reason: 'stale', executed: 1 })
  assert.equal(grant.used, 1)
  assert.equal(grant.ledger[0].state, 'stale')
  assert.equal(grant.ledger[1].state, 'refunded:stale')
  assert.equal(grant.ledger[2].state, 'refunded:stale')
})

test('view 给出剩余额度与最近记账，list 按签发时间倒序', () => {
  const { grants, tick } = book()
  const first = grants.mint({ target: 's-1', label: 'a', actions: ['snapshot'], maxActions: 2 })
  tick(10)
  const second = grants.mint({ target: 's-2', label: 'b', actions: ['uiProbe'] })
  grants.authorize({ token: first.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })

  const view = grants.view(first)
  assert.equal(view.remaining, 1)
  assert.equal(view.used, 1)
  assert.equal(view.ledger.length, 1)
  assert.equal(grants.list()[0].id, second.id)

  // 记账只留最后几行，防止一张长租约把回包撑成日志
  const chatty = grants.mint({ target: 's-3', actions: ['snapshot'], maxActions: 10 })
  for (let index = 0; index < 10; index += 1) {
    grants.authorize({ token: chatty.id, header: subagent('s-3'), desktop: 'main', needs: [need('snapshot')] })
  }
  assert.equal(grants.view(chatty).ledger.length, GRANT_LIMITS.ledgerLines)
})

test('revoke 与 revokeFor 能把令牌立刻收回', () => {
  const { grants } = book()
  const one = grants.mint({ target: 's-1', actions: ['snapshot'] })
  const two = grants.mint({ target: 's-1', actions: ['snapshot'] })
  const three = grants.mint({ target: 's-2', actions: ['snapshot'] })

  assert.equal(grants.revoke(one.id), true)
  assert.equal(grants.revoke(one.id), false)
  assert.equal(grants.size, 2)

  assert.equal(grants.revokeFor('s-1'), 1)
  assert.equal(grants.size, 1)
  assert.equal(grants.revokeFor('s-2'), 1)
  assert.equal(grants.size, 0)

  const gone = grants.authorize({ token: three.id, header: subagent('s-2'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(gone.code, 'token_revoked')
})

test('撤销后的令牌回 token_revoked，与不认识的令牌分开', () => {
  const { grants } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot'] })
  grants.revoke(grant.id)
  const gone = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.equal(gone.code, 'token_revoked')
  assert.match(gone.detail, /撤销/)
})

test('派发前核对票根：还有效放行，被撤销回 token_revoked，过期回 token_expired', () => {
  const { grants, tick } = book()
  const grant = grants.mint({ target: 's-1', actions: ['snapshot', 'click'], maxActions: 2 })
  const first = grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  assert.deepEqual(grants.recheck(first.ticket), { ok: true })
  assert.deepEqual(grants.recheck(undefined), { ok: true })

  grants.revoke(grant.id)
  const revoked = grants.recheck(first.ticket)
  assert.equal(revoked.ok, false)
  assert.equal(revoked.code, 'token_revoked')
  // 派发前被拦下的照样退次数
  grants.settle(first.ticket, { ok: false, reason: revoked.code })
  assert.equal(grant.used, 0)

  const second = grants.mint({ target: 's-1', actions: ['snapshot'], ttlMs: 1000 })
  const ticket = grants.authorize({ token: second.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] }).ticket
  tick(1000)
  assert.equal(grants.recheck(ticket).code, 'token_expired')
})

test('permitOf 把派发前的拒绝折成回执信封；没有票根就没有许可回调', async () => {
  const { createToolRuntime } = await import('../lib/tool-runtime.js')
  const runtime = createToolRuntime({ ctx: { get: () => undefined, sessions: undefined }, skillGate: undefined })
  assert.equal(runtime.permitOf(undefined), undefined)
  const grant = runtime.grants.mint({ target: 's-1', actions: ['snapshot'] })
  const verdict = runtime.grants.authorize({ token: grant.id, header: subagent('s-1'), desktop: 'main', needs: [need('snapshot')] })
  const permit = runtime.permitOf(verdict.ticket)
  assert.equal(permit(), undefined)
  runtime.grants.revoke(grant.id)
  const refused = permit()
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'token_revoked')
  assert.equal(refused.lane, 'main')
  assert.equal(refused.delivery, 'not_delivered')
  assert.equal(refused.retry, 'safe')
})

test('labelOf 只翻译登记过的动作', () => {
  assert.equal(labelOf('uiClick'), '点击元素')
  assert.equal(labelOf('whatever'), 'whatever')
})
// 工具那一侧：签发要用户点头，令牌只签给本会话的子孙。

const lead = { agent: { id: 'lead', session: { header: { id: 'lead', origin: 'user' } } } }
const childRow = (id, label = 'probe') => ({ id, kind: 'child', parentId: 'lead', depth: 1, mode: 'continuable', label, activity: 'inactive' })

async function grantTool(t, extra) {
  const { join } = await import('node:path')
  const { collectTools, makeConfig, packageRoot } = await import('../test-support/harness.js')
  process.env.PCWORK_NO_STAGE = '1'
  let collected
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await collected?.dispose()
  }
  const stateDir = await makeTempDir(t, 'pcwork-grant-', { beforeCleanup: dispose })
  collected = collectTools(makeConfig({
    nativeDir: join(packageRoot, 'native', 'out'),
    stateDir,
    passwordBlobPath: join(stateDir, 'credential.dpapi'),
    userName: 'grant-test',
  }), extra)
  return { tool: collected.tools.get('pcwork_grant'), ...collected, dispose }
}

test('mint 在用户点允许之后签出令牌，list 看得到', async (t) => {
  const asked = []
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'grant', selected: ['允许一次'] }] }
      },
    },
  })
  try {
    const minted = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'], reason: '登录框' }, lead)
    assert.equal(minted.ok, true)
    assert.match(minted.token, /^pwg_/)
    assert.equal(minted.grant.target, 's-1')
    assert.deepEqual(minted.grant.actions, ['snapshot'])
    assert.equal(minted.grant.reason, '登录框')
    assert.equal(asked.length, 1)
    assert.equal(asked[0].agent, lead.agent)
    assert.match(asked[0].questions[0].detail, /登录框/)

    const listed = await tool.execute({ action: 'list' }, lead)
    assert.equal(listed.count, 1)
    assert.equal(listed.grants[0].token ?? listed.grants[0].id, minted.token)

    const revoked = await tool.execute({ action: 'revoke', token: minted.token }, lead)
    assert.equal(revoked.revoked, true)
    assert.equal((await tool.execute({ action: 'list' }, lead)).count, 0)
  } finally {
    await dispose()
  }
})

test('revoke 给 target 撤掉这个子代理名下的全部令牌，并收回它的「记住」', async (t) => {
  const asked = []
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1'), childRow('s-2')] },
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'grant', selected: ['本会话内始终允许'] }] }
      },
    },
  })
  try {
    const first = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    // 同一范围借「记住」不再询问，再签一张
    const second = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal(asked.length, 1)
    const other = await tool.execute({ action: 'mint', target: 's-2', actions: ['snapshot'] }, lead)
    assert.equal(asked.length, 2)

    const revoked = await tool.execute({ action: 'revoke', target: 's-1' }, lead)
    assert.equal(revoked.ok, true)
    assert.equal(revoked.removed, 2)
    assert.equal(revoked.forgotten, 1)
    assert.equal(revoked.count, 1)
    const listed = await tool.execute({ action: 'list' }, lead)
    assert.deepEqual(listed.grants.map((grant) => grant.id), [other.token])
    assert.deepEqual(listed.remembered.map((entry) => entry.target), ['s-2'])

    // 「记住」也一并收回：同一个范围要重新询问用户
    await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal(asked.length, 3)
    const again = await tool.execute({ action: 'revoke', target: 's-1' }, lead)
    assert.equal(again.ok, true)
    assert.equal(again.removed, 1)
    assert.equal((await tool.execute({ action: 'revoke', target: 's-1' }, lead)).reason, 'token_not_found')
    assert.equal((await tool.execute({ action: 'revoke' }, lead)).reason, 'token_required')
    assert.equal(first.token === second.token, false)
  } finally {
    await dispose()
  }
})

test('forget 单独收回「记住」的允许：令牌还在，同一范围重新询问用户', async (t) => {
  const asked = []
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'grant', selected: ['本会话内始终允许'] }] }
      },
    },
  })
  try {
    await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal((await tool.execute({ action: 'list' }, lead)).remembered.length, 1)
    const forgotten = await tool.execute({ action: 'forget', target: 's-1' }, lead)
    assert.equal(forgotten.ok, true)
    assert.equal(forgotten.forgotten, 1)
    const listed = await tool.execute({ action: 'list' }, lead)
    assert.equal(listed.remembered.length, 0)
    // 收回「记住」不动令牌本身
    assert.equal(listed.count, 1)
    await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal(asked.length, 2)
    assert.equal((await tool.execute({ action: 'forget' }, lead)).forgotten, 1)
    assert.equal((await tool.execute({ action: 'forget', target: 's-1' }, lead)).forgotten, 0)
  } finally {
    await dispose()
  }
})

test('选了「本会话内始终允许」：同一范围再要就不询问用户，撤销后重新询问', async (t) => {
  const asked = []
  const always = {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'grant', selected: ['本会话内始终允许'] }] }
      },
    },
  }
  const { tool, dispose } = await grantTool(t, always)
  try {
    const first = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'], maxActions: 4 }, lead)
    assert.equal(first.ok, true)
    assert.equal(first.remembered, true)

    // 卡片得是 DSH 认的批准形状：允许 / 拒绝两条常选项、加上「记住」后的两条、detail 非空、单问题、不带 wait
    const card = asked[0].questions[0]
    assert.equal(asked[0].questions.length, 1)
    assert.equal(card.intent.kind, 'approval')
    assert.deepEqual(card.options.map((option) => option.label), [
      card.intent.approve, card.intent.reject, card.intent.remember.approve, card.intent.remember.reject,
    ])
    assert.equal(new Set(card.options.map((option) => option.label)).size, card.options.length)
    assert.equal(card.multiSelect, false)
    assert.equal(asked[0].wait, undefined)
    assert.ok(card.detail.length > 0)

    // 同一范围再来：不询问用户；额度按当时那张卡封顶
    const again = await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'], maxActions: 9 }, lead)
    assert.equal(again.ok, true)
    assert.equal(again.remembered, true)
    assert.equal(again.grant.maxActions, 4)
    assert.equal(asked.length, 1)

    // 多要一个动作就不算同一个范围，仍然得问
    await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot', 'uiClick'] }, lead)
    assert.equal(asked.length, 2)

    // 撤销同范围的令牌，常允许一并失效
    await tool.execute({ action: 'revoke', token: first.token }, lead)
    await tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'], maxActions: 4 }, lead)
    assert.equal(asked.length, 3)
  } finally {
    await dispose()
  }
})

test('选了「本会话内始终拒绝」：同一范围不再询问，直接回拒绝', async (t) => {
  const asked = []
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'grant', selected: ['本会话内始终拒绝'] }] }
      },
    },
  })
  try {
    const first = await tool.execute({ action: 'mint', target: 's-1', actions: ['click'] }, lead)
    assert.equal(first.reason, 'consent_denied')

    const again = await tool.execute({ action: 'mint', target: 's-1', actions: ['click'] }, lead)
    assert.equal(again.reason, 'consent_denied')
    assert.equal(asked.length, 1)
    assert.deepEqual((await tool.execute({ action: 'list' }, lead)).remembered.map((entry) => entry.denied), [true])

    // 多要一个动作就不算同一个范围，仍然得问
    await tool.execute({ action: 'mint', target: 's-1', actions: ['click', 'uiClick'] }, lead)
    assert.equal(asked.length, 2)
  } finally {
    await dispose()
  }
})

test('用户点拒绝就不签，账上不留东西', async (t) => {
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: { ask: async () => ({ answers: [{ id: 'grant', selected: ['拒绝'] }] }) },
  })
  try {
    const denied = await tool.execute({ action: 'mint', target: 's-1', actions: ['click'] }, lead)
    assert.equal(denied.reason, 'consent_denied')
    assert.equal((await tool.execute({ action: 'list' }, lead)).count, 0)
  } finally {
    await dispose()
  }
})

test('mint 也接受子代理名字，不只 session id', async (t) => {
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [{ ...childRow('s-1'), name: 'agent-1' }] },
    userQuestions: { ask: async () => ({ answers: [{ id: 'grant', selected: ['允许一次'] }] }) },
  })
  try {
    const result = await tool.execute({ action: 'mint', target: 'agent-1', actions: ['snapshot'] }, lead)
    assert.equal(result.ok, true)
    assert.equal(result.grant.target, 's-1')
  } finally {
    await dispose()
  }
})

test('会话表只有 id 时按名字解析子代理', async (t) => {
  const { tool, dispose } = await grantTool(t, {
    subagents: {
      listDescendants: async () => [childRow('s-1')],
      resolveName: async (caller, name) => {
        assert.equal(caller, lead.agent)
        assert.equal(name, 'agent-1')
        return 's-1'
      },
    },
    userQuestions: { ask: async () => ({ answers: [{ id: 'grant', selected: ['允许一次'] }] }) },
  })
  try {
    const result = await tool.execute({ action: 'mint', target: 'agent-1', actions: ['snapshot'] }, lead)
    assert.equal(result.ok, true)
    assert.equal(result.grant.target, 's-1')
  } finally {
    await dispose()
  }
})

test('不是本会话的子孙、或者没给动作，都不签', async (t) => {
  const allow = { ask: async () => ({ answers: [{ id: 'grant', selected: ['允许一次'] }] }) }
  const { tool, dispose } = await grantTool(t, {
    subagents: { listDescendants: async () => [childRow('s-1')] },
    userQuestions: allow,
  })
  try {
    const stranger = await tool.execute({ action: 'mint', target: 's-9', actions: ['snapshot'] }, lead)
    assert.equal(stranger.reason, 'target_unknown')

    const empty = await tool.execute({ action: 'mint', target: 's-1', actions: [] }, lead)
    assert.equal(empty.reason, 'actions_required')

    assert.equal((await tool.execute({ action: 'list' }, lead)).count, 0)
  } finally {
    await dispose()
  }
})

test('拿不到子会话表或没有询问用户的界面时，明说办不到', async (t) => {
  // 能询问用户但读不到子代理列表：不签给「大概是谁」
  const noTable = await grantTool(t, {
    userQuestions: { ask: async () => ({ answers: [{ id: 'grant', selected: ['允许一次'] }] }) },
  })
  try {
    const unavailable = await noTable.tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal(unavailable.reason, 'subagents_unavailable')
  } finally {
    await noTable.dispose()
  }

  // 有子代理列表但宿主没配询问用户的界面：同样不签
  const noUi = await grantTool(t, { subagents: { listDescendants: async () => [childRow('s-1')] } })
  try {
    const result = await noUi.tool.execute({ action: 'mint', target: 's-1', actions: ['snapshot'] }, lead)
    assert.equal(result.reason, 'consent_unavailable')
  } finally {
    await noUi.dispose()
  }
})

test('子代理撞主桌面守卫时回包 hint 明确告知 allowTakeover/lane 参数不能替代 grantToken，原 detail 不变', async () => {
  const { createToolRuntime } = await import('../lib/tool-runtime.js')
  const runtime = createToolRuntime({ ctx: { get: () => undefined, sessions: undefined }, skillGate: undefined })
  const childExec = { agent: { id: 'child-1', session: { header: subagent('child-1') } } }
  const guarded = runtime.guardMain({ desktop: 'main', needs: [{ action: 'click' }] }, childExec)
  assert.ok(guarded.blocked)
  assert.equal(guarded.blocked.reason, 'desktop_unsupported')
  assert.equal(guarded.blocked.detail, '没有可用的 grantToken：主桌面只给主 Agent 用，子代理要它得先让主 Agent 签发一张')
  assert.match(guarded.blocked.hint, /allowTakeover/)
  assert.match(guarded.blocked.hint, /pcwork_grant/)

  const leadExec = { agent: { id: 'lead-1', session: { header: { id: 'lead-1', origin: 'user' } } } }
  const allowed = runtime.guardMain({ desktop: 'main', needs: [{ action: 'click' }] }, leadExec)
  assert.equal(allowed.blocked, undefined)

  const grant = runtime.grants.mint({ target: 'child-1', actions: ['click'] })
  const verdict = runtime.grants.authorize({ token: grant.id, header: subagent('child-1'), desktop: 'main', needs: [{ action: 'click' }] })
  assert.equal(verdict.ok, true)
  assert.equal(grant.used, 1)
  runtime.settle(verdict.ticket, { ok: false, reason: 'user_active', delivery: 'not_delivered' })
  assert.equal(grant.used, 0, 'user_active 未发出到桌面，令牌次数退回')
})
