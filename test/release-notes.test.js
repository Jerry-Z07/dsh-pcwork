import test from 'node:test'
import assert from 'node:assert/strict'
import { checkReleaseNote } from '../scripts/release-notes.mjs'

const note = `> 升级前先按当前源码构建 \`native/out\`。

## 工具

- 新增 \`pcwork_xxx\`

## 独立桌面

- 修复断开后重连失败
`

test('按分类分节的条目通过', () => {
  assert.equal(checkReleaseNote({ note }), '2 条，2 个分类')
})

test('正文不要求一级标题', () => {
  assert.equal(checkReleaseNote({ note: '## 工具\n\n- 新增能力\n' }), '1 条，1 个分类')
})

test('条目不写 emoji', () => {
  assert.throws(
    () => checkReleaseNote({ note: '## 工具\n\n- ✨ 新增能力\n' }),
    /不写 emoji/
  )
})

test('条目不写类型前缀', () => {
  assert.throws(
    () => checkReleaseNote({ note: '## 工具\n\n- feat: 新增能力\n' }),
    /不写类型前缀/
  )
})

test('条目必须写在分类标题下', () => {
  assert.throws(
    () => checkReleaseNote({ note: '- 新增能力\n' }),
    /要写在分类标题下/
  )
})

test('分类标题不能重复', () => {
  assert.throws(
    () => checkReleaseNote({ note: '## 工具\n\n- 新增能力\n\n## 工具\n\n- 修复问题\n' }),
    /分类标题重复/
  )
})

test('分类不能为空', () => {
  assert.throws(
    () => checkReleaseNote({ note: '## 工具\n\n## 独立桌面\n\n- 修复问题\n' }),
    /分类没有条目/
  )
})

test('正文只写二级分类标题', () => {
  assert.throws(
    () => checkReleaseNote({ note: '# 更新内容\n\n## 工具\n\n- 新增能力\n' }),
    /只写二级分类标题/
  )
  assert.throws(
    () => checkReleaseNote({ note: '### 工具\n\n- 新增能力\n' }),
    /只写二级分类标题/
  )
})

test('正文只允许分类标题与条目', () => {
  assert.throws(
    () => checkReleaseNote({ note: '## 工具\n\n新增能力\n' }),
    /条目要写成 - 描述/
  )
})

test('没有条目时失败', () => {
  assert.throws(
    () => checkReleaseNote({ note: '> 升级前先按当前源码构建 `native/out`。\n' }),
    /没有条目/
  )
})
