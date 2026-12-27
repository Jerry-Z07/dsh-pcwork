// 预览页与纯函数：独立桌面预览页的 HTML 与 CSP，以及快照尺寸和 UI 树 diff。
import { decodeBackpressureSource } from './decode-backpressure.js'

/**
 * 接管页的响应头：脚本和样式内联，连接和 iframe 只认自己。
 * 光标位图走 data: URL，所以要单独放行 data: 图片，否则 img 被 default-src 'none' 挡掉，页面显示破图。
 */
export const VIEWER_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self' dsh-app:"

/** 预览页：画布接同前缀下的 WebSocket，H.264 交 WebCodecs 解码，与侧边栏面板用同一套流协议 */
export function previewPage(options) {
  const desktopWidth = options.desktopWidth || 1280
  const desktopHeight = options.desktopHeight || 800
  const previewAspect = {
    '16:9': '16 / 9',
    '16:10': '16 / 10',
    '4:3': '4 / 3',
    '21:9': '21 / 9',
  }[options.previewAspect]
  const stageAspect = previewAspect === undefined ? '' : `aspect-ratio: ${previewAspect}; `
  const canvasFit = previewAspect === undefined ? 'height: auto;' : 'height: 100%; object-fit: contain;'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>PCWork 预览</title>
<style>
  :root { color-scheme: dark }
  body { margin: 0; background: #111; color: #ccc; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif }
  header { display: flex; gap: 12px; align-items: baseline; padding: 8px 12px }
  header b { color: #fff }
  #stage { position: relative; width: 100%; max-width: ${desktopWidth}px; ${stageAspect}margin: 0 auto }
  canvas { display: block; width: 100%; ${canvasFit} background: #000 }
  #secure { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: #000; display: none }
</style>
</head>
<body>
<header><b>PCWork</b><span id="hint" role="status" aria-live="polite">${options.streamFps} fps · 只读预览</span></header>
<div id="stage">
<canvas id="screen" width="${desktopWidth}" height="${desktopHeight}" aria-label="独立桌面预览画面"></canvas>
<iframe id="secure" title="安全桌面" src="${options.previewRoute}/secure?k=${options.secureKey || ''}" aria-label="UAC 安全桌面"></iframe>
</div>
<script>
(() => {
  const canvas = document.getElementById('screen')
  const stage = document.getElementById('stage')
  const hint = document.getElementById('hint')
  const hintBase = hint.textContent
  let secureActive = false
  let statusText = hintBase
  const secure = document.getElementById('secure')
  secure.onload = () => {
    try { secure.contentWindow.postMessage({ type: 'pcwork-secure-hello' }, '*') } catch { /* 页面还没挂上 */ }
  }
  // 安全桌面出现时整块盖住预览：UAC 只存在于控制台会话，子会话画面里没有它
  window.addEventListener('message', (event) => {
    if (event.source !== secure.contentWindow) return
    const data = event.data
    if (!data || data.type !== 'pcwork-secure') return
    secureActive = data.active === true
    secure.style.display = secureActive ? 'block' : 'none'
    hint.textContent = secureActive ? '安全桌面（UAC）' : statusText
  })
  const ctx = canvas.getContext('2d')
  let decoder
  let socket
  let codecConfig = null
  let stamp = 0
  let retries = 0
  let statsLabel = ''
  let latencyShownAt = 0

  // 采集时刻的合理下限（2001 年）；低于是老版本流没带这个字段
  const CAPTURE_FLOOR_MS = 1e12

  // 帧消息头 9 字节：flags(1) + 采集时刻(8, BE)，载荷紧接其后
  function frameCapturedAt(bytes) {
    if (bytes.length < 9) return 0
    let value = 0
    for (let index = 1; index < 9; index += 1) value = value * 256 + bytes[index]
    return value
  }
  const createDecodeBackpressure = ${decodeBackpressureSource}
  const backpressure = createDecodeBackpressure({
    getDecoder: () => decoder,
    onRequestKeyframe: () => {
      if (socket !== undefined && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'keyframe' }))
    },
    onReset: (target) => {
      if (target === null || target === undefined || codecConfig === null) return
      try {
        target.configure({ codec: codecConfig.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
      } catch {
        try { target.configure({ codec: codecConfig.codec, optimizeForLatency: true }) } catch { /* 等下一个 config 重建 */ }
      }
    },
  })

  if (typeof VideoDecoder === 'undefined') {
    show('当前浏览器不支持 WebCodecs，无法显示预览。')
    return
  }

  function show(text) {
    statusText = text
    if (!secureActive) hint.textContent = text
  }

  function configure(config) {
    backpressure.detach()
    if (decoder !== undefined) {
      try { decoder.close() } catch { /* 已经关了 */ }
      decoder = undefined
    }
    codecConfig = config
    decoder = new VideoDecoder({
      output(frame) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth
          canvas.height = frame.displayHeight
          stage.style.maxWidth = frame.displayWidth + 'px'
        }
        ctx.drawImage(frame, 0, 0)
        // 采集时刻就在时间戳里：浏览器按自己的节奏出帧，还可能丢输出，队列配对算不准
        const capturedAt = frame.timestamp / 1000
        frame.close()
        if (capturedAt >= CAPTURE_FLOOR_MS) {
          const now = Date.now()
          // 每秒刷新四次即可，逐帧写 textContent 会让状态栏一直重排
          if (now - latencyShownAt > 250) {
            latencyShownAt = now
            show(statsLabel + ' · 延迟 ' + Math.round(Math.max(0, now - capturedAt)) + ' ms')
          }
        }
      },
      error(error) {
        backpressure.detach()
        decoder = undefined
        show('画面解码失败，重新打开预览。')
        if (socket !== undefined && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'config' }))
      },
    })
    try {
      // 不带 description：H.264/HEVC 按 Annex-B 解析、AV1 按裸 OBU，关键帧里自带参数集。
      // 硬件解码要靠码流里的 bitstream_restriction_flag 才知道没有重排帧，编码器不声明时会攒到六帧才出图
      try {
        decoder.configure({ codec: config.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
      } catch {
        // 有浏览器把不认识的字段当配置错误抛出来，退回最小配置
        decoder.configure({ codec: config.codec, optimizeForLatency: true })
      }
    } catch (error) {
      show('当前浏览器无法解码 ' + config.codec + '。')
      return
    }
    statsLabel = config.codec + (config.width ? ' · ' + config.width + '×' + config.height : '') + ' · ' + config.fps + ' fps'
    show(statsLabel)
    retries = 0
    backpressure.attach(decoder)
  }

  function connect() {
    const transport = typeof globalThis !== 'undefined' ? globalThis.__DSH_TRANSPORT__ : undefined
    let origin = location.origin
    if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl.length > 0) {
      try {
        const candidate = new URL(transport.streamBaseUrl)
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') origin = candidate.origin
      } catch { /* 注入值坏了就按页面 origin */ }
    }
    // 预览页可能被不带尾斜杠地打开，补斜杠再拼 stream.ws。这里在模板字符串里，
    // 正则中的转义序列会被消耗一个反斜杠，因此用 endsWith 拼接。
    const path = (location.pathname.endsWith('/') ? location.pathname : location.pathname + '/') + 'stream.ws'
    const socketUrl = new URL(path, origin)
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    socket = new WebSocket(socketUrl.href)
    socket.binaryType = 'arraybuffer'
    socket.onopen = () => {
      if (backpressure.needKey) socket.send(JSON.stringify({ type: 'keyframe' }))
    }
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const message = JSON.parse(event.data)
        if (message.type === 'config') configure(message)
        return
      }
      // 收到第一段字节前还没有解码器配置
      if (decoder === undefined || decoder.state !== 'configured') return
      const bytes = new Uint8Array(event.data)
      const key = (bytes[0] & 1) === 1
      const capturedAt = frameCapturedAt(bytes)
      // 等关键帧时只放行关键帧：delta 的参考链已经断了，单独丢帧会让画面花掉
      try {
        backpressure.feed(key, () => {
          // 采集时刻写进时间戳，出图时直接读回来。时间戳要单调，补发的关键帧可能更旧
          stamp = Math.max(capturedAt * 1000, stamp + 1)
          decoder.decode(new EncodedVideoChunk({
            type: key ? 'key' : 'delta',
            timestamp: stamp,
            data: bytes.subarray(9),
          }))
        })
      } catch (error) {
        backpressure.fail('decode-error')
      }
    }
    socket.onclose = (event) => {
      backpressure.detach()
      if (event.code === 1000) return
      if (retries >= 5) { show('预览已断开：独立桌面可能已关闭。'); return }
      retries += 1
      show('预览断开，正在重连（' + retries + '/5）')
      setTimeout(connect, 500 * retries)
    }
  }

  connect()
})()
</script>`
}

/** PNG 的宽高就在 IHDR 里（16..24 字节，大端）：据此给出快照坐标系，不引入图像库 */
export function pngSize(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 24) throw new Error('PNG 太短，读不出尺寸')
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) throw new Error('不是 PNG：签名不匹配')
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** 单窗口探测才能给出唯一的 app；多窗口时留空，免得把统计搅浑 */
export function appOf(windows) {
  if (!Array.isArray(windows) || windows.length !== 1) return undefined
  const className = windows[0]?.class
  return typeof className === 'string' && className.length > 0 ? className : undefined
}

/**
 * tree 的 since 增量：节点没有稳定 id，用「父路径 + 同层序号 + 类型/名字/AutomationId」当键。
 * 界面稳定时同一次读取内序号稳定；插入或删除会让后面的兄弟整体换键，所以只能当近似 diff。
 */
export function keyTreeNodes(nodes) {
  const stack = []
  const map = new Map()
  let rootCount = 0
  for (const node of nodes) {
    const depth = Math.max(0, Math.round(Number(node?.d) || 0))
    while (stack.length > depth) stack.pop()
    const parent = depth > 0 ? stack[depth - 1] : undefined
    const index = parent ? parent.childCount : rootCount
    if (parent) parent.childCount += 1
    else rootCount += 1
    const prefix = parent ? parent.key : ''
    const key = `${prefix}/${index}\u0000${node?.t ?? ''}\u0000${node?.n ?? ''}\u0000${node?.aid ?? ''}`
    map.set(key, node)
    if (stack.length === depth) stack.push({ key, childCount: 0 })
    else if (stack.length > depth) stack[depth] = { key, childCount: 0 }
  }
  return map
}

export function nodeSignature(node) {
  return [
    node?.t ?? '',
    node?.n ?? '',
    node?.aid ?? '',
    JSON.stringify(node?.r ?? []),
    node?.en === false ? '0' : '1',
    node?.ck === undefined ? '' : String(node.ck),
    node?.sel === undefined ? '' : String(node.sel),
    node?.exp === undefined ? '' : String(node.exp),
    node?.rv === undefined ? '' : String(node.rv),
    node?.off === true ? 'off' : '',
  ].join('\u0000')
}

export function diffTreeNodes(previous, current) {
  const before = keyTreeNodes(previous)
  const after = keyTreeNodes(current)
  const plus = []
  const changed = []
  const removed = []
  for (const [key, node] of after) {
    if (!before.has(key)) plus.push(node)
    else if (nodeSignature(before.get(key)) !== nodeSignature(node)) changed.push(node)
  }
  for (const [key, node] of before) if (!after.has(key)) removed.push(node)
  return { plus, changed, removed }
}
