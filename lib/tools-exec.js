/**
 * 命令行与浏览器工具：pcwork_exec、pcwork_browser。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DESKTOP_PARAM, VIRTUAL_DESKTOP_PARAM } from './tool-schemas.js'
import { assertDesktopSupported } from './tool-runtime.js'

export function registerExecTools({ ctx, config, platformSupported, sessions, timed, runtime, options }) {
  const { agentIdentityOf, ownerOf, guardMain, skillGate } = runtime

  if (platformSupported && config.exposeExecTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_exec',
      description: '在独立桌面会话里执行命令，返回 stdout、stderr 和 exitCode。',
      parameters: {
        command: { type: 'string', description: '要执行的命令行，语法按 shell', required: true },
        shell: { type: 'string', enum: ['cmd', 'powershell'], description: '解释 command 的 shell，默认 cmd' },
        cwd: { type: 'string', description: '工作目录，默认继承 helper' },
        timeoutMs: { type: 'number', description: `超时毫秒数，上限 ${Math.round(options.execTimeoutMs)}；后台执行不受它限制` },
        run_in_background: { type: 'boolean', description: '立刻返回 jobId，输出用 job_output 读' },
        elevated: { type: 'boolean', description: '以管理员完整令牌执行，需要 pcwork-launch' },
        desktop: VIRTUAL_DESKTOP_PARAM,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            exitCode: { type: 'number', required: true },
            timedOut: { type: 'boolean', required: true },
            truncated: { type: 'boolean', required: true },
            stdoutTruncated: { type: 'boolean', description: 'stdout 是否被截断；截掉的尾部在 stdoutSpillPath' },
            stderrTruncated: { type: 'boolean', description: 'stderr 是否被截断；截掉的尾部在 stderrSpillPath' },
            durationMs: { type: 'number' },
            stdout: { type: 'string', required: true },
            stderr: { type: 'string', required: true },
            stdoutBytes: { type: 'number' },
            stderrBytes: { type: 'number' },
            stdoutSpillPath: { type: 'string', description: 'stdout 超出上限时，被截掉那段的宿主路径' },
            stderrSpillPath: { type: 'string', description: 'stderr 超出上限时，被截掉那段的宿主路径' },
            channel: { type: 'string', description: '执行通道：cmd=会话内 cmd.exe，powershell=会话内 PowerShell' },
            kind: { type: 'string', enum: ['terminal', 'background', 'promoted'], description: 'terminal=已结束，结果就是回包；background=刚 detach 出去；promoted=到点转后台' },
            jobId: { type: 'string', description: '宿主后台任务 id，用 job_output / job_kill 操作它' },
            stdoutLogPath: { type: 'string', description: '后台命令的 stdout 日志文件，job_output 就是从它读' },
            stderrLogPath: { type: 'string' },
            note: { type: 'string', description: '附加提示：桌面正在由用户接手时，说明命令可能与用户抢窗口' },
            elevated: { type: 'boolean', description: '是否用管理员完整令牌执行' },
            il: { type: 'string', description: '提权后进程的实际完整性级别，例如 High(0x3000)' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => {
          const background = value.kind === 'background' || value.kind === 'promoted'
          const flags = [value.timedOut ? 'timedOut' : '', value.truncated ? 'truncated' : ''].filter(Boolean).join(' ')
          const head = background
            ? `pcwork_exec ${value.kind} job=${value.jobId ?? ''}`
            : `pcwork_exec exit=${value.exitCode} ${value.durationMs ?? 0}ms${flags.length > 0 ? ` ${flags}` : ''}`
          const spill = [
            value.stdoutSpillPath ? `stdout 尾部：${value.stdoutSpillPath}` : '',
            value.stderrSpillPath ? `stderr 尾部：${value.stderrSpillPath}` : '',
          ].filter(Boolean).join('\n')
          const tail = value.stderr.length > 0 ? `\n[stderr]\n${value.stderr}` : ''
          const note = typeof value.note === 'string' && value.note.length > 0 ? `[提示] ${value.note}\n` : ''
          const extra = spill.length > 0 ? `\n[截断尾部]\n${spill}` : ''
          return [{ type: 'text', text: `${head}\n${note}${value.stdout}${tail}${extra}` }]
        },
      },
      async execute(args, exec) {
        assertDesktopSupported(args)
        return await timed('pcwork_exec', args.shell ?? 'cmd', () => sessions.exec(args, ownerOf(exec), agentIdentityOf(exec)))
      },
    })))
  }

  if (platformSupported && config.exposeBrowserTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_browser',
      description: '启动带 CDP 调试端口的 Chromium，返回 attachCommand 交给宿主侧驱动操作。',
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status', 'handoff', 'resume'], description: 'open 打开浏览器；close 关闭浏览器；status 查看实例；handoff 交给用户；resume 等用户处理完', required: true },
        url: { type: 'string', description: 'open 的初始地址' },
        urlContains: { type: 'string', description: 'handoff/resume 只认地址含这个子串的页面' },
        timeoutMs: { type: 'number', description: 'resume 等多久（毫秒），默认 120000' },
        desktop: DESKTOP_PARAM,
        visible: { type: 'boolean', description: 'open 时开窗口，默认 true' },
        proxy: { type: 'string', description: 'open 时用的代理，形如 http://127.0.0.1:7890' },
        downloadDir: { type: 'string', description: 'open 时的下载目录' },
        windowSize: { type: 'array', description: 'open 时的窗口尺寸 [宽,高]' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => {
          const url = typeof value?.viewer?.url === 'string' ? value.viewer.url : ''
          const head = `pcwork_browser ${args.action}: ${JSON.stringify(value)}`
          return [{ type: 'text', text: url.length > 0 ? `接手链接：${url}\n${head}` : head }]
        },
      },
      async execute(args, exec) {
        // 浏览器这条通道没有 allowTakeover，也没有令牌可拿：主桌面浏览器只归主 agent
        const guard = guardMain({ desktop: args.desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        skillGate.guard('pcwork_browser', args.action, exec)
        return await timed('pcwork_browser', args.action, async () => {
          if (args.action === 'close') return await sessions.closeBrowser({ desktop: args.desktop }, ownerOf(exec), agentIdentityOf(exec))
          if (args.action === 'status') return await sessions.browserStatus({ desktop: args.desktop })
          if (args.action === 'handoff') {
            return await sessions.handoff({ desktop: args.desktop, urlContains: args.urlContains })
          }
          if (args.action === 'resume') {
            return await sessions.resumeHandoff({
              desktop: args.desktop,
              urlContains: args.urlContains,
              timeoutMs: args.timeoutMs,
            })
          }
          return await sessions.openBrowser({
            url: args.url,
            desktop: args.desktop,
            visible: args.visible,
            proxy: args.proxy,
            downloadDir: args.downloadDir,
            windowSize: args.windowSize,
          }, ownerOf(exec), agentIdentityOf(exec))
        })
      },
    })))
  }
}
