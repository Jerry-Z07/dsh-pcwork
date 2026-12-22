// 技能正文随 browserMode 切换通道，不让模型在扩展模式还去接 CDP。
import test from 'node:test'
import assert from 'node:assert/strict'
import { contentOf } from '../lib/skill.js'

test('browserMode=extension 的技能正文写扩展动作，不再写 CDP attachCommand', () => {
  const text = contentOf({ browserMode: 'extension' })
  assert.match(text, /浏览器用扩展模式/)
  assert.match(text, /snapshot/)
  assert.doesNotMatch(text, /CDP 自动化模式/)
})

test('browserMode=dsh-browser 指向 browser_*，none 关闭浏览器操作', () => {
  assert.match(contentOf({ browserMode: 'dsh-browser' }), /browser_\*/)
  assert.match(contentOf({ browserMode: 'none' }), /browserMode=none/)
})
