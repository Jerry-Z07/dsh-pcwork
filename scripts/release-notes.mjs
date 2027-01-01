// 发版文本的机械检查：release note 的分类与条目格式。
// 判定规则见 .trellis/spec/release.md，调用方是 scripts/release-check.mjs 的发版模式。

const categoryPattern = /^## (\S.*)$/
const bulletPattern = /^- (\S.*)$/
const legacyTypePattern = /^(?:feat|fix|perf|refactor):/
const emojiPattern = /\p{Extended_Pictographic}/u

function normalize(text) {
  return String(text).replace(/\r\n/g, '\n')
}

// note 同时是 GitHub Release 正文：条目按二级标题分类，一级标题留给 Release 的 tag。
export function checkReleaseNote({ note }) {
  const sections = []
  let current = null
  let items = 0

  for (const raw of normalize(note).split('\n')) {
    const line = raw.trimEnd()
    if (line === '') continue
    if (emojiPattern.test(line)) throw new Error(`release note 不写 emoji：${line}`)
    if (line.startsWith('>')) continue

    const category = categoryPattern.exec(line)
    if (category) {
      const name = category[1].trim()
      if (sections.some((section) => section.name === name)) {
        throw new Error(`release note 的分类标题重复：## ${name}`)
      }
      current = { name, items: 0 }
      sections.push(current)
      continue
    }
    if (line.startsWith('#')) throw new Error(`release note 只写二级分类标题：${line}`)

    const bullet = bulletPattern.exec(line)
    if (!bullet) throw new Error(`release note 的条目要写成 - 描述：${line}`)
    if (legacyTypePattern.test(bullet[1])) throw new Error(`release note 的条目不写类型前缀：${line}`)
    if (current === null) throw new Error(`release note 的条目要写在分类标题下：${line}`)
    current.items += 1
    items += 1
  }

  if (items === 0) throw new Error('release note 没有条目')
  const empty = sections.find((section) => section.items === 0)
  if (empty) throw new Error(`release note 的分类没有条目：## ${empty.name}`)

  return `${items} 条，${sections.length} 个分类`
}
