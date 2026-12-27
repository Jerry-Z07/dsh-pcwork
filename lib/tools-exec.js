/**
 * 命令行、应用发现与浏览器工具：pcwork_exec、pcwork_apps、pcwork_browser。
 */
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { allStartApps, listStartApps, resolveApp } from './apps.js'
import { assessExec, execBlockedPayload } from './exec-guard.js'
import { ACK_RISK_PARAM, DESKTOP_PARAM, GRANT_TOKEN_PARAM, VIRTUAL_DESKTOP_PARAM } from './tool-schemas.js'
import { assertDesktopSupported } from './tool-runtime.js'
import { runExtensionBrowserAction } from './browser-ext/tool.js'

const EXPLORER = process.env.SystemRoot ? join(process.env.SystemRoot, 'explorer.exe') : 'explorer.exe'

export function registerExecTools({ ctx, config, platformSupported, sessions, timed, runtime, options, browserExt }) {
  const { agentIdentityOf, ownerOf, guardMain, settle, permitOf, skillGate } = runtime

  if (platformSupported && config.exposeExecTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_exec',
      description: '在独立桌面会话里执行命令，返回 stdout、stderr 和 exitCode。',
      parameters: {
        command: { type: 'string', description: '要执行的命令行，语法按 shell', required: true },
        shell: { type: 'string', enum: ['cmd', 'pwsh'], description: '解释 command 的 shell：cmd=cmd.exe，pwsh=PowerShell 7，默认 cmd' },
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
            ok: { type: 'boolean', description: '被护栏挡下时为 false；正常执行不带这个字段' },
            reason: { type: 'string', description: '挡下的原因，目前只有 exec_blocked' },
            detail: { type: 'string', description: '挡下的说明，含下一步怎么做' },
            category: { type: 'string', enum: ['self', 'shutdown', 'system'], description: '命中类别：self=DSH 或 PCWork 自身进程，shutdown=关机注销，system=系统关键进程' },
            command: { type: 'string', description: '被挡下的命令行，截到 500 字' },
            matched: {
              type: 'array',
              description: '命中的目标：命令、目标名、护住的进程',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  verb: { type: 'string', required: true },
                  target: { type: 'string', required: true },
                  category: { type: 'string', enum: ['self', 'shutdown', 'system'], required: true },
                  image: { type: 'string' },
                  pid: { type: 'number' },
                  role: { type: 'string' },
                },
              },
            },
            protected: {
              type: 'array',
              description: '这条护栏当前护住的进程：DSH 宿主带 pid，其余按镜像名',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  category: { type: 'string', enum: ['self', 'system'], required: true },
                  image: { type: 'string', required: true },
                  pid: { type: 'number' },
                  role: { type: 'string', required: true },
                },
              },
            },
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
            channel: { type: 'string', description: '执行通道：cmd=会话内 cmd.exe，pwsh=会话内 PowerShell 7' },
            kind: { type: 'string', enum: ['terminal', 'background', 'promoted', 'blocked'], description: 'terminal=已结束，结果就是回包；background=刚 detach 出去；promoted=到点转后台；blocked=被护栏挡下，没有执行' },
            jobId: { type: 'string', description: '宿主后台任务 id，用 job_output / job_kill 操作它' },
            stdoutLogPath: { type: 'string', description: '后台命令的 stdout 日志文件，job_output 就是从它读' },
            stderrLogPath: { type: 'string' },
            note: { type: 'string', description: '附加提示：桌面正在由用户接管时，说明命令可能与用户抢窗口' },
            elevated: { type: 'boolean', description: '是否用管理员完整令牌执行' },
            il: { type: 'string', description: '提权后进程的实际完整性级别，例如 High(0x3000)' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => {
          if (value.reason === 'exec_blocked') {
            const hits = (value.matched ?? []).map((item) => {
              const role = item.role === undefined ? '' : `（${item.role}${item.pid === undefined ? '' : ` pid ${item.pid}`}）`
              return `${item.verb} ${item.target}${role}`
            })
            return [{ type: 'text', text: `pcwork_exec 没有执行：${value.detail}\n命中：${hits.join('、')}` }]
          }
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
        const assessment = assessExec(args.command)
        if (assessment.blocked) return execBlockedPayload(args.command, assessment)
        return await timed('pcwork_exec', args.shell ?? 'cmd', () => sessions.exec(args, ownerOf(exec), agentIdentityOf(exec)))
      },
    })))
  }

  if (platformSupported && config.exposeAppsTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_apps',
      description: '列出开始菜单应用，或按名称/AppID 在独立桌面启动。启动只支持独立桌面；主桌面用官方 CUA。',
      parameters: {
        action: { type: 'string', enum: ['list', 'launch'], description: 'list 列出应用；launch 按名称或 AppID 启动', required: true },
        query: { type: 'string', description: 'list 的名称或 AppID 子串' },
        limit: { type: 'number', description: 'list 最多返回多少个，默认 50，上限 200' },
        refresh: { type: 'boolean', description: '跳过 60 秒缓存，重新读开始菜单' },
        app: { type: 'string', description: 'launch 的名称或 AppID；多个同名时用 AppID' },
        desktop: DESKTOP_PARAM,
        grantToken: GRANT_TOKEN_PARAM,
        ackRisk: ACK_RISK_PARAM,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
            count: { type: 'number', description: '本次返回的应用数' },
            total: { type: 'number', description: '过滤后命中的应用数' },
            apps: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  appId: { type: 'string', required: true },
                  kind: { type: 'string', enum: ['exe', 'uwp', 'shell'] },
                },
              },
            },
            truncated: { type: 'boolean' },
            app: { type: 'string', description: 'launch 命中的应用名' },
            appId: { type: 'string' },
            desktop: { type: 'string' },
            launched: { type: 'object', additionalProperties: true, description: '动作总线的启动回包' },
            candidates: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  appId: { type: 'string', required: true },
                  kind: { type: 'string', enum: ['exe', 'uwp', 'shell'] },
                },
              },
            },
            reason: { type: 'string' },
            detail: { type: 'string' },
            ms: { type: 'number' },
          },
        },
        render: (args, value) => {
          if (value.ok === false) {
            const candidates = Array.isArray(value.candidates) && value.candidates.length > 0
              ? ` 候选: ${value.candidates.map((item) => `${item.name} (${item.appId})`).join('、')}`
              : ''
            return [{ type: 'text', text: `pcwork_apps ${args.action} 失败：${value.reason ?? 'unknown'} ${value.detail ?? ''}${candidates}`.trim() }]
          }
          if (args.action === 'list') {
            const rows = (value.apps ?? []).map((item) => `${item.name}  ${item.appId}`)
            const more = value.truncated === true
              ? `\n还有 ${Math.max(0, (value.total ?? 0) - (value.apps?.length ?? 0))} 个，用 query 或 limit 收窄`
              : ''
            return [{ type: 'text', text: `pcwork_apps list: ${value.total ?? value.count ?? 0} 个应用\n${rows.join('\n')}${more}`.trim() }]
          }
          const launched = value.launched ?? {}
          const via = typeof launched.via === 'string' ? ` via=${launched.via}` : ''
          return [{ type: 'text', text: `pcwork_apps launch: ${value.app ?? value.appId ?? ''} 已启动${via}`.trim() }]
        },
      },
      async execute(args, exec) {
        if (args.action === 'list') {
          return await timed('pcwork_apps', 'list', async () => {
            try {
              const result = await listStartApps({ query: args.query, limit: args.limit, refresh: args.refresh })
              return { ok: true, count: result.apps.length, total: result.total, apps: result.apps, truncated: result.truncated }
            } catch (error) {
              return { ok: false, reason: error.code ?? 'apps_unavailable', detail: error.message }
            }
          })
        }
        const desktop = args.desktop ?? 'virtual'
        const guard = guardMain({ desktop, grantToken: args.grantToken, needs: [{ action: 'launch' }] }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        const value = await timed('pcwork_apps', 'launch', async () => {
          if (desktop !== 'virtual') {
            return { ok: false, desktop, reason: 'desktop_unsupported', detail: '应用启动只在独立桌面提供；主桌面请用官方 CUA' }
          }
          let listed
          try {
            listed = await allStartApps({ refresh: args.refresh })
          } catch (error) {
            return { ok: false, desktop, reason: error.code ?? 'apps_unavailable', detail: error.message }
          }
          const resolved = resolveApp(listed, args.app)
          if (resolved.error === 'app_ambiguous') {
            return { ok: false, desktop, reason: 'app_ambiguous', detail: '匹配到多个应用，用 AppID 指定一个', candidates: resolved.candidates }
          }
          if (resolved.error !== undefined) {
            return {
              ok: false,
              desktop,
              reason: resolved.error,
              detail: resolved.error === 'app_not_found'
                ? `没有找到 ${typeof args.app === 'string' && args.app.trim().length > 0 ? args.app.trim() : '这个应用'}；先用 list 查一次，已知路径用 pcwork_input launch`
                : 'launch 需要 app：应用名或 AppID',
            }
          }
          const app = resolved.app
          const ack = args.ackRisk === undefined ? {} : { ackRisk: args.ackRisk }
          const primary = app.kind === 'exe'
            ? { exe: app.appId, app: app.name, ...ack }
            : { exe: EXPLORER, args: `shell:AppsFolder\\${app.appId}`, app: app.name, ...ack }
          let launched = await sessions.act({
            desktop, command: 'launch', params: primary, permit: permitOf(guard.ticket),
          }, ownerOf(exec), agentIdentityOf(exec))
          if (launched.ok !== true && launched.reason !== 'needs_confirmation' && launched.reason !== 'stale') {
            const fallback = app.kind === 'uwp'
              ? { aumid: app.appId, app: app.name, ...ack }
              : { exe: `shell:AppsFolder\\${app.appId}`, app: app.name, ...ack }
            const retried = await sessions.act({
              desktop, command: 'launch', params: fallback, permit: permitOf(guard.ticket),
            }, ownerOf(exec), agentIdentityOf(exec))
            if (retried.ok === true || retried.reason === 'needs_confirmation') launched = retried
          }
          return {
            ok: launched.ok === true,
            desktop,
            app: app.name,
            appId: app.appId,
            launched,
            ...(launched.ok === true ? {} : { reason: launched.reason ?? 'blocked', detail: launched.detail }),
          }
        })
        return settle(guard.ticket, value)
      },
    })))
  }

  if (platformSupported && config.exposeBrowserTool) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'pcwork_browser',
      description: '浏览器操作。CDP 模式启动带调试端口的 Chromium 并返回 attachCommand；extension 模式用 Chrome/Edge 扩展操作本会话的标签组。handoff 请求用户协助处理登录、验证码等，用户点操作完成后返回结果。',
      parameters: {
        action: { type: 'string', enum: ['open', 'close', 'status', 'handoff', 'tabs', 'navigate', 'snapshot', 'click', 'fill', 'press', 'scroll', 'screenshot', 'wait'], description: 'CDP 模式：open/close/status/handoff。扩展模式另有 tabs/navigate/snapshot/click/fill/press/scroll/screenshot/wait', required: true },
        url: { type: 'string', description: 'open 的初始地址' },
        urlContains: { type: 'string', description: 'handoff 只认地址含这个子串的页面' },
        timeoutMs: { type: 'number', description: 'handoff 最多等用户多久（毫秒），默认 300000' },
        desktop: DESKTOP_PARAM,
        visible: { type: 'boolean', description: 'open 时开窗口，默认 true' },
        proxy: { type: 'string', description: 'open 时用的代理，形如 http://127.0.0.1:7890' },
        downloadDir: { type: 'string', description: 'open 时的下载目录' },
        windowSize: { type: 'array', description: 'open 时的窗口尺寸 [宽,高]' },
        tabId: { type: 'integer', description: '扩展模式：目标标签页 id；省略时用当前会话的标签页' },
        ref: { type: 'string', description: '扩展模式：snapshot 返回的元素引用' },
        text: { type: 'string', description: '扩展模式：fill 要填入的文字' },
        key: { type: 'string', description: '扩展模式：press 的按键序列，如 Enter 或 Control+A' },
        direction: { type: 'string', enum: ['up', 'down'], description: '扩展模式：scroll 的方向' },
        amount: { type: 'number', description: '扩展模式：scroll 的滚动量' },
        selector: { type: 'string', description: '扩展模式：wait 等待的 CSS 选择器' },
        maxChars: { type: 'number', description: '扩展模式：snapshot 的文本上限' },
        title: { type: 'string', description: 'handoff 的标题，例如「请登录账号」' },
        message: { type: 'string', description: 'handoff 给用户的说明：需要做什么、做完后点操作完成' },
        reason: { type: 'string', description: '扩展模式：handoff 给用户的说明（同 message）' },
        kind: { type: 'string', description: '扩展模式：handoff 的类别，如 login' },
        button: { type: 'string', description: '扩展模式：click 的鼠标按键' },
        double: { type: 'boolean', description: '扩展模式：click 是否双击' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => [{ type: 'text', text: `pcwork_browser ${args.action}: ${JSON.stringify(value)}` }],
      },
      async execute(args, exec) {
        if (options.browserMode === 'extension' && args.action !== 'handoff') {
          skillGate.guard('pcwork_browser', args.action, exec)
          return await timed('pcwork_browser', args.action, () => runExtensionBrowserAction({
            browserExt,
            owner: ownerOf(exec),
            args,
            snapshotDir: options.snapshotDir,
          }))
        }
        // 浏览器这条通道没有 allowTakeover，也无法获取令牌：主桌面浏览器只归主 Agent
        const guard = guardMain({ desktop: args.desktop, grantable: false }, exec)
        if (guard.blocked !== undefined) return guard.blocked
        skillGate.guard('pcwork_browser', args.action, exec)
        return await timed('pcwork_browser', args.action, async () => {
          if (options.browserMode === 'none') {
            return { ok: false, reason: 'browser_disabled', detail: 'browserMode=none：浏览器操作已关闭' }
          }
          if (args.action === 'close') return await sessions.closeBrowser({ desktop: args.desktop }, ownerOf(exec), agentIdentityOf(exec))
          if (args.action === 'status') return await sessions.browserStatus({ desktop: args.desktop })
          if (args.action === 'handoff') {
            return await sessions.handoff({
              desktop: args.desktop,
              urlContains: args.urlContains,
              title: args.title,
              message: args.message ?? args.reason,
              timeoutMs: args.timeoutMs,
              kind: args.kind,
            }, ownerOf(exec), agentIdentityOf(exec))
          }
          if (args.action !== 'open') {
            return { ok: false, reason: 'unsupported_action', detail: `当前是 CDP 模式，不支持扩展动作 ${args.action}` }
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
