// 按换行切分文本流。StringDecoder 保留跨块的多字节 UTF-8，逐行回调跳过空行。
import { StringDecoder } from 'node:string_decoder'

export function createLineSplitter(onLine) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  return (chunk) => {
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0
    for (;;) {
      const end = pending.indexOf('\n', start)
      if (end < 0) break
      const line = pending.slice(start, end).trim()
      if (line.length > 0) onLine(line)
      start = end + 1
    }
    if (start > 0) pending = pending.slice(start)
  }
}
