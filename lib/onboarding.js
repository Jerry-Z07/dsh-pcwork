// 首次引导状态：密码 → UAC 安装 → 选择浏览器方式。
// 这里只读写 stateDir/onboarding.json 与根据现有 setup 推步骤；不保存密码。
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BROWSER_EXTENSIONS, BROWSER_MODES } from './browser-mode.js'

export const ONBOARDING_VERSION = 1

export function onboardingFile(stateDir) {
  return join(stateDir, 'onboarding.json')
}

export async function readOnboardingFile(stateDir) {
  try {
    const value = JSON.parse(await readFile(onboardingFile(stateDir), 'utf8'))
    if (value?.version !== ONBOARDING_VERSION) return undefined
    return value
  } catch {
    return undefined
  }
}

export async function writeOnboardingFile(stateDir, value) {
  const file = onboardingFile(stateDir)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2), 'utf8')
  return value
}

/** 根据现有 setup 状态推下一步；credential 先于安装，安装失败或需要重启时停在 install。 */
export function nextOnboardingStep(setup) {
  if (!setup || setup.state === 'credential_missing' || setup.next?.includes('credential')) return 'password'
  if (setup.state === 'launcher_missing' || setup.state === 'launcher_outdated' || setup.state === 'requires_child_session' || setup.requiresReboot === true) return 'install'
  return 'browser'
}

/**
 * 读向导状态。升级前已经 setup ready 的老用户直接视为已完成并落盘，不重弹。
 * @returns {{done:boolean, step:string, browserMode:string, browserExtension:string, setup?:object}}
 */
export async function onboardingStatus({ stateDir, setup, browserMode = 'extension', browserExtension = 'auto', browserExt } = {}) {
  let state = await readOnboardingFile(stateDir)
  if (state === undefined && setup !== undefined) {
    if (setup.state === 'ready') {
      // 第一次运行这个版本且 setup 已就绪：升级前已经配好的老用户，直接完成。
      state = await writeOnboardingFile(stateDir, {
        version: ONBOARDING_VERSION,
        completedAt: new Date().toISOString(),
        migrated: true,
      })
    } else {
      // 新用户第一次进向导就留下开始标记，避免装完启动器后被误当成老用户跳过选择浏览器。
      state = await writeOnboardingFile(stateDir, {
        version: ONBOARDING_VERSION,
        startedAt: new Date().toISOString(),
      })
    }
  }
  const done = typeof state?.completedAt === 'string' && state.completedAt.length > 0
  const step = done ? 'done' : nextOnboardingStep(setup)
  return {
    done,
    step,
    browserMode: state?.browserMode ?? browserMode,
    browserExtension: state?.browserExtension ?? browserExtension,
    ...(setup ? { setup: { state: setup.state, available: setup.available, requiresReboot: setup.requiresReboot === true, message: setup.message, next: setup.next ?? [] } } : {}),
    ...(browserExt ? { browserExt: browserExt.status?.() } : {}),
  }
}

/** 校验并保存选择。持久化通过调用方传入的 persist（配置编辑器）；成功后写完成标记。 */
export async function completeOnboarding({ stateDir, browserMode, browserExtension = 'auto', persist, now = new Date() } = {}) {
  if (!BROWSER_MODES.includes(browserMode)) throw new Error(`未知的浏览器方式 ${String(browserMode)}`)
  if (!BROWSER_EXTENSIONS.includes(browserExtension)) throw new Error(`未知的扩展适配器 ${String(browserExtension)}`)
  const value = {
    version: ONBOARDING_VERSION,
    completedAt: now.toISOString(),
    browserMode,
    browserExtension,
  }
  // 先落完成标记：配置编辑会触发插件重载，HTTP 处理可能中途被拆掉。
  const before = await readOnboardingFile(stateDir)
  await writeOnboardingFile(stateDir, value)
  if (typeof persist === 'function') {
    try {
      await persist({ browserMode, browserExtension })
    } catch (error) {
      if (before === undefined) await rm(onboardingFile(stateDir), { force: true })
      else await writeOnboardingFile(stateDir, before)
      throw error
    }
  }
  return value
}
