import test from 'node:test'
import assert from 'node:assert/strict'
import { checkReleaseNote } from '../scripts/release-notes.mjs'

const note = `# 更新内容（v0.2.0）

> 升级前先按当前源码构建 \`native/out\`。

- ✨ feat: 工具 新增 \`pcwork_xxx\`
- 🐛 fix: 独立桌面 修复断开后重连失败
`

test('标题带版本号且条目格式正确时通过', () => {
  assert.equal(checkReleaseNote({ version: '0.2.0', note }), '2 条')
})

test('缺少一级标题时失败', () => {
  assert.throws(
    () => checkReleaseNote({ version: '0.2.0', note: '- ✨ feat: 工具 新增能力\n' }),
    /缺少一级标题/
  )
})

test('标题必须带版本号', () => {
  assert.throws(
    () => checkReleaseNote({ version: '0.3.0', note }),
    /没有写 v0\.3\.0/
  )
})

test('条目必须带类型前缀', () => {
  assert.throws(
    () => checkReleaseNote({ version: '0.2.0', note: `${note}- 修复了重连失败\n` }),
    /条目要写成 - ✨ feat: 描述/
  )
})

test('没有条目时失败', () => {
  assert.throws(
    () => checkReleaseNote({ version: '0.2.0', note: '# 更新内容（v0.2.0）\n' }),
    /没有条目/
  )
})

test('版本号按字面匹配，不当作正则', () => {
  assert.throws(
    () => checkReleaseNote({ version: '0.2.0', note: note.replace('v0.2.0', 'v0x2x0') }),
    /没有写 v0\.2\.0/
  )
})
