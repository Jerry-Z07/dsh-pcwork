import test from 'node:test'
import assert from 'node:assert/strict'
import { checkReleaseNote } from '../scripts/release-notes.mjs'

const note = `> 升级前先按当前源码构建 \`native/out\`。

- ✨ feat: 工具 新增 \`pcwork_xxx\`
- 🐛 fix: 独立桌面 修复断开后重连失败
`

test('条目格式正确时通过', () => {
  assert.equal(checkReleaseNote({ note }), '2 条')
})

test('正文不要求一级标题', () => {
  assert.equal(checkReleaseNote({ note: '- ✨ feat: 工具 新增能力\n' }), '1 条')
})

test('条目必须带类型前缀', () => {
  assert.throws(
    () => checkReleaseNote({ note: `${note}- 修复了重连失败\n` }),
    /条目要写成 - ✨ feat: 描述/
  )
})

test('没有条目时失败', () => {
  assert.throws(
    () => checkReleaseNote({ note: '> 升级前先按当前源码构建 `native/out`。\n' }),
    /没有条目/
  )
})
