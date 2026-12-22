#!/usr/bin/env node
// Chrome/Edge 通过 native messaging 拉起的 Node host。
// 只做三件事：按 native messaging 帧读写 stdio、读会合文件回连插件、转发 JSON 消息。
// 扩展协议和会话状态都不在这里，避免 host 重启后丢失状态。
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { readRendezvous, encodeNativeMessage, createNativeMessageReader } from './bridge.js'

/** 解析 wrapper 传进来的 --bridge / --adapter / --browser 参数。 */
export function parseHostArgs(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index]
    if (key === '--bridge' || key === '--adapter' || key === '--browser') {
      values[key.slice(2)] = argv[++index]
    }
  }
  if (!values.bridge || !values.adapter || !['chrome', 'edge'].includes(values.browser)) {
    throw new Error('host-entry 需要 --bridge <file> --adapter <workbuddy|minimax> --browser <chrome|edge>')
  }
  return values
}

/** 把令牌放进查询串；URL 本身来自会合文件，不拼用户输入。 */
export function bridgeUrl(rendezvous) {
  const url = new URL(rendezvous.url)
  url.searchParams.set('token', rendezvous.token)
  return url.href
}

/**
 * host 主循环。stdin 的每条扩展消息包成 {type:"frame", payload} 发到插件；
 * 插件的 {type:"frame", payload} 写回 stdout。stdout 只能写协议帧，诊断写 stderr。
 */
export function runHost({
  bridgeFile, adapter, browser,
  stdin = process.stdin, stdout = process.stdout,
  WebSocketImpl = globalThis.WebSocket,
  stderr = process.stderr,
  onClose = () => process.exit(0),
}) {
  let socket
  let closed = false
  const fail = (error) => {
    if (closed) return
    closed = true
    try { stderr.write(`[pcwork browser host] ${error?.message ?? String(error)}\n`) } catch { /* stderr 可能已关 */ }
    try { socket?.close() } catch { /* 已断开 */ }
    onClose()
  }
  readRendezvous(bridgeFile).then((rendezvous) => {
    if (rendezvous === undefined) throw new Error('浏览器连接会合文件不存在或无效')
    socket = new WebSocketImpl(bridgeUrl(rendezvous))
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'hello', adapter, browser }))
      const read = createNativeMessageReader((message) => {
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'frame', payload: message }))
      }, { onError: fail })
      stdin.on('data', read)
      stdin.on('end', () => { try { socket.close(1000, 'stdin closed') } catch { /* 已断开 */ } })
    })
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { fail(new Error('桥返回了无效 JSON')); return }
      if (message?.type === 'frame') {
        try { stdout.write(encodeNativeMessage(message.payload)) } catch (error) { fail(error) }
      }
    })
    socket.addEventListener('error', () => fail(new Error('浏览器桥连接失败')))
    socket.addEventListener('close', () => fail(new Error('浏览器桥已断开')))
  }).catch(fail)
}

/** 只有直接运行这个文件时才进入 host 模式。 */
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseHostArgs(process.argv.slice(2))
    runHost({ bridgeFile: args.bridge, adapter: args.adapter, browser: args.browser })
  } catch (error) {
    process.stderr.write(`[pcwork browser host] ${error.message}\n`)
    process.exit(1)
  }
}
