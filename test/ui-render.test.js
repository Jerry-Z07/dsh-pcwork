// tree 渲染：缩进、可操作标记、字符预算与翻页。只测纯函数，不碰真桌面。
import test from 'node:test'
import assert from 'node:assert/strict'
import { filterProbeResult, renderTreeText } from '../lib/index.js'

function node(index, depth, overrides = {}) {
  return {
    i: index,
    tok: `s1:${index}`,
    d: depth,
    t: 'Button',
    n: `按钮${index}`,
    r: [index, index, 80, 30],
    p: ['Invoke'],
    ...overrides,
  }
}

test('tree 按深度缩进，可操作节点带标记，默认省略矩形', () => {
  const text = renderTreeText({}, {
    snapshot: 's1',
    count: 2,
    deepest: 1,
    elapsedMs: 3,
    nodes: [
      node(0, 0, { t: 'Window', n: '记事本', p: [] }),
      node(1, 1, { n: '确定', aid: 'OkButton' }),
    ],
  })
  const lines = text.split('\n')
  assert.match(lines[0], /pcwork_ui tree s1 2 节点 深度 1 显示 0-1\/2 3ms/)
  assert.equal(lines[1], '  s1:0 Window 记事本')
  assert.equal(lines[2], '  * s1:1 Button 确定 #OkButton')
  assert.doesNotMatch(text, /\[0,0,80,30\]/)
})

test('compact=false 时给出矩形，供像素点击算坐标', () => {
  const text = renderTreeText({ compact: false }, { count: 1, nodes: [node(0, 0)] })
  assert.match(text, /\[0,0,80,30\]/)
})

test('字符预算会在节点边界停下，并给出下一页 offset', () => {
  const nodes = Array.from({ length: 100 }, (_, index) => node(index, 0, { n: `条目${'x'.repeat(30)}` }))
  const first = renderTreeText({ limit: 1000 }, { count: nodes.length, nodes })
  assert.ok(first.length < 1400)
  const tail = first.split('\n').at(-1)
  const match = tail.match(/还有 (\d+) 个节点，offset=(\d+) 继续/)
  assert.ok(match, tail)
  const nextOffset = Number(match[2])
  assert.ok(nextOffset > 0 && nextOffset < nodes.length)

  const second = renderTreeText({ limit: 1000, offset: nextOffset }, { count: nodes.length, nodes })
  assert.match(second.split('\n')[1], new RegExp(`^\\* s1:${nextOffset} `))
})

test('offset 超过节点数时回空页，不报错', () => {
  const text = renderTreeText({ offset: 50 }, { count: 2, nodes: [node(0, 0), node(1, 0)] })
  assert.match(text, /显示 0\/2/)
  assert.match(text, /\(空\)/)
})

test('query 投影后 count 与匹配数不同时两个都给', () => {
  const text = renderTreeText({}, { count: 12, matched: 1, query: '按钮', nodes: [node(0, 0)] })
  assert.match(text, /12 节点 匹配 1/)
})

test('隐藏的不可见节点计入 filteredOffscreen，显式包含时标 offscreen', () => {
  const text = renderTreeText({}, { count: 3, matched: 1, filteredOffscreen: 2, nodes: [node(0, 0)] })
  assert.match(text, /隐藏 2 个不可见节点/)
  const shown = renderTreeText({}, { count: 1, nodes: [node(0, 0, { off: true })] })
  assert.equal(shown.split('\n')[1], '* s1:0 Button 按钮0 offscreen')
})

test('filterProbeResult 按标题/类名/hwnd/pid 过滤窗口，不修改原回包且保留 totalWindows', () => {
  const raw = {
    ok: true,
    count: 3,
    types: { Chrome_WidgetWin_1: 2 },
    windows: [
      { hwnd: 101, title: '记事本 - 笔记', class: 'Notepad', pid: 10 },
      { hwnd: 102, title: 'Chrome', class: 'Chrome_WidgetWin_1', pid: 20 },
      { hwnd: 103, title: '设置', class: 'ApplicationFrameWindow', pid: 20 },
    ],
  }
  const filtered = filterProbeResult(raw, 'chrome')
  assert.equal(filtered.count, 1)
  assert.equal(filtered.totalWindows, 3)
  assert.deepEqual(filtered.windows.map((w) => w.hwnd), [102])
  assert.equal(raw.count, 3)
  assert.equal(raw.windows.length, 3)
  assert.deepEqual(filterProbeResult(raw, '20').windows.map((w) => w.hwnd), [102, 103])
  assert.equal(filterProbeResult(raw, '').count, 3)
  assert.equal(filterProbeResult(raw, '不存在的窗口').count, 0)
  assert.equal(filterProbeResult({ ok: false, reason: 'x' }, 'a').reason, 'x')
})

test('部分读取未读全的节点带标记并提示不要断言缺失', () => {
  const text = renderTreeText({}, {
    count: 2, hasUnreadableElements: true, complete: false,
    nodes: [node(0, 0, { cut: true, cc: 3, inc: true }), node(1, 1)],
  })
  assert.match(text, /有子项未读到/)
  assert.match(text, /\+3 \[子项未读全\]/)
})
