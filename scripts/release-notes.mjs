// 发版文本的机械检查：release note 的标题与条目格式。
// 判定规则见 .trellis/spec/release.md，调用方是 scripts/release-check.mjs 的发版模式。

export const noteTypes = ['✨ feat', '🐛 fix', '⚡ perf', '♻️ refactor']

const bulletPattern = new RegExp(`^- (${noteTypes.join('|')}): \\S`)

function normalize(text) {
  return String(text).replace(/\r\n/g, '\n')
}

export function noteTitle(text) {
  const match = normalize(text).match(/^# (.+)$/m)
  return match === null ? null : match[1].trim()
}

export function bullets(text) {
  return normalize(text)
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .map((line) => line.trim())
}

// note 同时是 GitHub Release 正文，标题要带版本号，条目要能对上类型。
export function checkReleaseNote({ version, note }) {
  const title = noteTitle(note)
  if (title === null) throw new Error('release note 缺少一级标题')
  if (!title.includes(`v${version}`)) throw new Error(`release note 标题「${title}」没有写 v${version}`)

  const items = bullets(note)
  if (items.length === 0) throw new Error('release note 没有条目')
  const bad = items.filter((line) => !bulletPattern.test(line))
  if (bad.length > 0) throw new Error(`release note 的条目要写成 - ✨ feat: 描述：${bad[0]}`)

  return `${items.length} 条`
}
