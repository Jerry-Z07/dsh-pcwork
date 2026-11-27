// 浏览器实例登记表：哪个桌面起了浏览器、监听哪个端口、pid 多少，落在 stateDir 上以便热重载后还查得回来。
// 端口从配置的起始口往后找第一个空闲的，不再写死一个口。用户自己的 Chrome 常常就占着默认那个。
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { portAlive, probeCdp } from './browser.js'

/** 端口扫描跨度：起始口 + 10，够一台机器上并存几个实例，又不会扫到其他程序的常用端口 */
export const PORT_SPAN = 10

/**
 * 选一个可用端口：登记表里已记的、以及正在监听的都跳过。
 * 返回 undefined 表示整段都被占，调用方据此报 browser_port_busy。
 */
export async function pickPort(start, span = PORT_SPAN) {
  for (let port = start; port < start + span; port++) {
    if (!(await portAlive(port))) return port
  }
  return undefined
}

/** 按 profile 目录反查进程：pid 丢了时用，profile 是这条通道独占的，不会命中用户自己的浏览器 */
export function killByProfileCommand(profileDir, name = 'chrome.exe') {
  return `Get-CimInstance Win32_Process -Filter "Name='${name}'" | Where-Object { $_.CommandLine -like '*${profileDir}*' } | ForEach-Object { $_.Terminate() }`
}

/** 宿主侧直接起进程（主桌面模式不经 helper）：detached 是为了让浏览器活过这次调用 */
export function spawnDetached(exe, argv) {
  const child = spawn(exe, argv, { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()
  return child.pid
}

/**
 * 登记表本体。读失败（首次运行、文件被写坏）一律当空表，不因为一个记录文件挡住开浏览器。
 */
export function createBrowserRegistry({ stateDir, logger }) {
  const file = `${stateDir}/browsers.json`

  async function readAll() {
    try {
      const text = await readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  async function writeAll(table) {
    try {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(table, null, 2), 'utf8')
    } catch (error) {
      logger?.warn?.(`[pcwork] 浏览器登记表写入失败：${error.message}`)
    }
  }

  return {
    file,
    async get(desktop) {
      const table = await readAll()
      return table[desktop]
    },
    async record(desktop, entry) {
      const table = await readAll()
      table[desktop] = { ...entry, desktop, since: new Date().toISOString() }
      await writeAll(table)
      return table[desktop]
    },
    async forget(desktop) {
      const table = await readAll()
      if (table[desktop] === undefined) return false
      delete table[desktop]
      await writeAll(table)
      return true
    },
    /** 端口还活着就算 alive，顺带把 /json/version 里的 Browser 与 webSocketDebuggerUrl 带回来 */
    async status(desktop) {
      const entry = await this.get(desktop)
      if (entry === undefined) return { alive: false, desktop }
      const identity = {
        ...(entry.owner === undefined ? {} : { owner: entry.owner }),
        ...(entry.agentName === undefined ? {} : { agentName: entry.agentName }),
        ...(entry.agentKind === undefined ? {} : { agentKind: entry.agentKind }),
        ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
      }
      if (!(await portAlive(entry.port))) {
        return { alive: false, desktop, port: entry.port, pid: entry.pid, since: entry.since, ...identity }
      }
      try {
        const version = await probeCdp(entry.port, 3000)
        return {
          alive: true,
          desktop,
          port: entry.port,
          pid: entry.pid,
          since: entry.since,
          browser: version.Browser ?? '',
          profileDir: entry.profileDir,
          headless: entry.headless === true,
          ...identity,
        }
      } catch {
        return { alive: false, desktop, port: entry.port, pid: entry.pid, since: entry.since, headless: entry.headless === true, ...identity }
      }
    },
  }
}