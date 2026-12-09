// npm pack --json 的返回结构随 npm 版本变化：可能是数组，也可能是以包名为键的对象。
export function parsePackReport(output) {
  const text = String(output)
  const match = /^[\[{]/m.exec(text)
  if (match === null) throw new Error('npm pack 没有返回 JSON')
  const parsed = JSON.parse(text.slice(match.index))
  const reports = Array.isArray(parsed) ? parsed : Object.values(parsed)
  const report = reports[0]
  if (report === undefined || !Array.isArray(report.files)) throw new Error('npm pack 的 JSON 缺少 files')
  return report
}
