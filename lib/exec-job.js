import { closeSync, openSync, readSync } from 'node:fs'

// 后台命令的输出由 native 写进日志文件，这里只按字节偏移搬运，读多少由宿主 registry 决定
const READ_CHUNK = 64 * 1024
// 内存里保留的最近输出；超出部分由宿主落盘，job_output 仍能读回
const OUTPUT_MEMORY_BYTES = 32 * 1024

/**
 * 宿主后台任务注册表。没加载 dsh-jobs 时返回 undefined，调用方据此回退到前台执行。
 */
export function jobsOf(ctx) {
  const jobs = ctx?.get?.('jobs')
  return typeof jobs?.start === 'function' ? jobs : undefined
}

/**
 * 把一条已经在 native 侧跑起来的命令登记成宿主后台任务。
 * 登记失败返回 undefined：命令还在跑，调用方必须结束它，不能装作已经转后台。
 * @param {object} spec
 * @param {string} spec.label 任务标题，用原始命令行
 * @param {string} spec.owner 会话 id，与 exec.Agent.id 同值
 * @param {{stdout: string, stderr: string, status: string}} spec.paths native 写日志与状态文件的宿主路径
 * @param {(reason: string) => void} spec.cancel 结束命令，必须同步返回
 * @param {Promise<{status: 'completed' | 'killed' | 'failed', detail?: string, result?: string}>} spec.done
 */
export function startExecJob(ctx, spec) {
  const jobs = jobsOf(ctx)
  if (jobs === undefined) return undefined
  try {
    const id = jobs.start({
      kind: 'pcwork-exec',
      label: spec.label,
      owner: spec.owner,
      outputLimitBytes: OUTPUT_MEMORY_BYTES,
      output: [
        fileSource('stdout', spec.paths.stdout),
        fileSource('stderr', spec.paths.stderr),
      ],
      run: () => ({
        cancel: (reason) => spec.cancel(reason ?? '已结束'),
        done: spec.done,
      }),
    })
    return { id }
  } catch (error) {
    ctx?.logger?.warn?.(`[pcwork] 后台命令登记失败：${error?.message ?? error}`)
    return undefined
  }
}

/**
 * 前台命令的超时：调用方给的值钳在 [1000, 上限]；没给或不是正数就用上限。
 * 下限 1000 与 native 侧一致，避免 0 被解释成「不等」。
 */
export function resolveExecTimeout(requested, maxTimeoutMs) {
  const value = Number(requested)
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.max(Math.round(value), 1000), maxTimeoutMs)
    : maxTimeoutMs
}

/**
 * native 的 exec 回包转成工具回包。截断标记按流分开，truncated 仍是两者的或：
 * 老调用方只看 truncated，新调用方要判断是哪一路被裁。
 */
export function execEnvelope(reply, shell) {
  return {
    exitCode: reply.exitCode ?? -1,
    timedOut: reply.timedOut === true,
    truncated: reply.truncated === true,
    stdoutTruncated: reply.stdoutTruncated === undefined ? reply.truncated === true : reply.stdoutTruncated === true,
    stderrTruncated: reply.stderrTruncated === true,
    durationMs: reply.durationMs ?? 0,
    stdout: reply.stdout ?? '',
    stderr: reply.stderr ?? '',
    stdoutBytes: reply.stdoutBytes ?? 0,
    stderrBytes: reply.stderrBytes ?? 0,
    channel: shell === 'pwsh' ? 'pwsh' : shell === 'powershell' ? 'powershell' : 'cmd',
    ...(reply.stdoutSpillPath === undefined ? {} : { stdoutSpillPath: reply.stdoutSpillPath }),
    ...(reply.stderrSpillPath === undefined ? {} : { stderrSpillPath: reply.stderrSpillPath }),
  }
}

/**
 * status.json 转成宿主 job 的结算结果。取消请求一旦发出就按 killed 结算：
 * native 可能来不及写 status，不能让 job 永远挂着。
 */
export function execOutcome(status, { cancelled = false, reason } = {}) {
  const killed = status.killed === true || cancelled
  const base = killed
    ? (reason ?? status.killedReason ?? '已结束')
    : (status.exitCode === 0 ? 'exit code 0' : `exit code ${status.exitCode}`)
  const logTruncated = status.stdoutLogTruncated === true || status.stderrLogTruncated === true
  return {
    status: killed ? 'killed' : (status.exitCode === 0 ? 'completed' : 'failed'),
    detail: logTruncated ? `${base}；输出超过日志上限，后面的内容没有落盘` : base,
    result: JSON.stringify({
      exitCode: status.exitCode,
      durationMs: status.durationMs,
      stdoutBytes: status.stdoutBytes,
      stderrBytes: status.stderrBytes,
    }),
  }
}

// 日志文件是追加写的，按绝对字节偏移读；文件还不存在时当作没有新内容
function fileSource(channel, path) {
  return {
    channel,
    read(fromByte) {
      let fd
      try {
        fd = openSync(path, 'r')
      } catch {
        return { text: '', nextOffset: fromByte, lossy: false }
      }
      try {
        const buffer = Buffer.allocUnsafe(READ_CHUNK)
        const size = readSync(fd, buffer, 0, READ_CHUNK, fromByte)
        if (size <= 0) return { text: '', nextOffset: fromByte, lossy: false }
        // 偏移必须落在码点边界上，否则下一段开头会多出替换字符
        const used = completeUtf8Length(buffer, size)
        return { text: buffer.toString('utf8', 0, used), nextOffset: fromByte + used, lossy: false }
      } catch {
        return { text: '', nextOffset: fromByte, lossy: false }
      } finally {
        try { closeSync(fd) } catch { }
      }
    },
  }
}

// 从尾部回退到最后一个完整序列的结束位置；读日志和写日志的两端可能正好卡在码点中间
function completeUtf8Length(buffer, length) {
  for (let back = 0; back < 4 && back < length; back += 1) {
    const byte = buffer[length - 1 - back]
    if ((byte & 0xc0) === 0x80) continue
    const need = byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return back + 1 >= need ? length : length - back - 1
  }
  return length
}
