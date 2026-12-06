// 单元测试进程连真启动器会改动本机状态：secure-arm 会把本机正在进行的 UAC helper 收掉，
// 装载还按实例抢会话。这里按进程起一个假服务，测试进程的启动器请求全部由它应答。
// 由 package.json 的 --import 预加载，覆盖 npm test 列出的每个文件。

import { createServer } from 'node:net'

const name = `pcwork-launch-test-${process.pid}`

/** 只应答状态查询和装载：单元测试没有启动器，拉起进程一律拒绝。 */
function reply(request) {
  if (request.op === 'ping') {
    return { ok: true, version: 'unit-test', pid: process.pid, session: 0, clientSession: 0, caps: [] }
  }
  if (request.op === 'secure-arm' || request.op === 'secure-stop') return { ok: true }
  if (request.op === 'secure-status') return { ok: true, armed: true, active: false, helpers: [], dir: '' }
  return { ok: false, error: 'launcher_absent', detail: '单元测试没有启动器' }
}

// 启动器只有 Windows 版本，别的平台上管道连不上，插件也已经降级，不必起假服务
if (process.platform === 'win32') {
  process.env.PCWORK_LAUNCHER_PIPE = name

  const server = createServer((socket) => {
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const at = buffer.indexOf('\n')
        if (at < 0) return
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        let request
        try {
          request = JSON.parse(line)
        } catch {
          socket.end('{"ok":false,"error":"launcher_bad_reply"}\n')
          return
        }
        socket.write(`${JSON.stringify(reply(request))}\n`)
      }
    })
  })

  server.listen(`\\\\.\\pipe\\${name}`)
  server.unref()
}
