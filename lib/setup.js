// 独立桌面的可用性：开之前能问的那句「现在能不能开、缺什么、下一步做什么」。
//
// 失败原因散在 session.js 各处（名额被占、幽灵残留、开关没开、系统不支持），
// 有的是抛错、有的是埋在 status 里，模型只能靠读一段中文猜下一步。这里把它们收成一组
// 固定的 state，并给每种 state 一个 next。回包说什么，模型就照着做，不靠猜。
//
// 主桌面不在这个状态机里：它不开会话，只在 snapshot / ui / input 里接手。

/** 桌面可用性的取值。除 ready 之外都不该被当成「重试就好」。 */
export const SETUP_STATE = Object.freeze({
  ready: 'ready',
  /** native/out 缺文件：先按 README「构建」生成 */
  binaries_missing: 'binaries_missing',
  /** 凭据文件或环境变量缺失：先设置密码 */
  credential_missing: 'credential_missing',
  /** 启动器服务没装或不可用：先安装 / 修复 */
  launcher_missing: 'launcher_missing',
  /** 启动器服务可用，但与插件包里的版本不一致：更新启动器 */
  launcher_outdated: 'launcher_outdated',
  /** 子会话开关没开：装启动器时提权开启，或重启后再试 */
  requires_child_session: 'requires_child_session',
  /** 名额卡在没有对应会话的残留上：注销清不掉，只有重启 */
  requires_reboot: 'requires_reboot',
  /** 名额被另一块桌面真实占着：排队或等对方关闭 */
  occupied: 'occupied',
  /** 这台机器不支持会话隔离（家庭版、旧系统、被策略关掉） */
  unsupported: 'unsupported',
  /** 读不到会话控制工具：状态未知，但 open 仍会尝试 */
  unknown: 'unknown',
})

/**
 * @typedef {object} Setup
 * @property {string} state 取值见 SETUP_STATE
 * @property {boolean} available 现在能不能开（unknown 给 true：老路径仍会尝试）
 * @property {boolean} actionable 有没有「做点什么就能变好」的下一步
 * @property {boolean} requiresReboot
 * @property {number} childSessionId 名额上的会话号，0 表示没有
 * @property {string[]} next 建议的下一步，取值 open/build/install/credential/wait/reboot/close
 * @property {string} message 一句可读文本，说明现在是什么情况
 * @property {string} [hint] 面板上的说法，省略时面板照 message 显示
 * @property {string} [holder] 占着名额的用户名（occupied 才有）
 */

/**
 * 把 `pcwork-session-ctl status` 的回包折成可用性。
 * 入参为 undefined 表示工具缺失或调用失败。这种情况不判死，交给 open 去撞。
 * @param {object|undefined} status
 * @returns {Setup}
 */
export function describeSetup(status) {
  if (status === undefined || status === null) {
    return {
      state: SETUP_STATE.unknown,
      available: true,
      actionable: false,
      requiresReboot: false,
      childSessionId: 0,
      next: ['open'],
      message: '读不到会话控制工具（pcwork-session-ctl.exe），名额状态未知：open 仍会尝试，失败原因照原样带回',
    }
  }

  const childSessionId = Number(status.childSessionId ?? 0)
  const supported = status.supported !== false
  const enabled = status.enabled === true
  // status 命令回 enumOk，注销命令回 enumerated：两个都认，查不了时是 null
  const enumerated = status.enumerated ?? status.enumOk ?? null

  if (!supported) {
    return {
      state: SETUP_STATE.unsupported,
      available: false,
      actionable: false,
      requiresReboot: false,
      childSessionId,
      next: [],
      message: '这台机器不支持会话隔离（WTSIsChildSessionsEnabled 报不支持）：独立桌面开不出来，要操作界面只能用主桌面',
    }
  }

  if (childSessionId > 0 && enumerated === false) {
    return {
      state: SETUP_STATE.requires_reboot,
      available: false,
      actionable: true,
      requiresReboot: true,
      childSessionId,
      next: ['reboot'],
      message: `子会话名额卡在会话 ${childSessionId} 上：会话表里查不到它，注销调用也清不掉，只有重启机器能恢复`,
    }
  }

  if (childSessionId > 0) {
    const holder = status.session?.user
    const who = typeof holder === 'string' && holder.length > 0 ? `（${holder}）` : ''
    return {
      state: SETUP_STATE.occupied,
      available: false,
      actionable: false,
      requiresReboot: false,
      childSessionId,
      ...(who.length > 0 ? { holder } : {}),
      next: ['wait', 'close'],
      message: `名额正被会话 ${childSessionId}${who}占着：别原地重试，带 waitMs 排队或等它 close`,
      hint: `名额被会话 ${childSessionId}${who}占着，等它注销后再打开`,
    }
  }

  if (!enabled) {
    return {
      state: SETUP_STATE.requires_child_session,
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId,
      next: ['install'],
      message: '子会话开关还没打开：在 PCWork 面板点「安装并开启」（一次 UAC，需要本机确认），或重启后再试',
    }
  }

  return {
    state: SETUP_STATE.ready,
    available: true,
    actionable: false,
    requiresReboot: false,
    childSessionId,
    next: ['open'],
    message: '可以开',
  }
}

/**
 * 名额落在本次会话自己开的子会话上时不算被占，那正是「已打开」。
 * @param {Setup} childSession describeSetup 的结论
 * @param {number} [currentSessionId] 本次会话自己开的子会话号
 * @returns {Setup}
 */
function markOwnSession(childSession, currentSessionId) {
  if (childSession.state !== SETUP_STATE.occupied) return childSession
  if (!(currentSessionId > 0) || childSession.childSessionId !== currentSessionId) return childSession
  return {
    state: SETUP_STATE.ready,
    available: true,
    actionable: false,
    requiresReboot: false,
    childSessionId: childSession.childSessionId,
    next: ['open'],
    message: '独立桌面已打开，名额在它的子会话手上',
  }
}

/**
 * 把安装前置与子会话状态合成一个可执行结论。顺序是先能装、再能开：
 * binaries → credential → launcher 可用性 → launcher 版本 → childSession。
 * @param {{binaries?: object, credential?: object, launcher?: object, childSession?: object}} checks
 * @param {{currentSessionId?: number}} [context] 本次会话自己开的子会话号，用来把「自己持有」和「被别的对话占用」分开
 * @returns {Setup & {checks: object}}
 */
export function describeReadiness(checks = {}, context = {}) {
  const binaries = checks.binaries ?? { ok: true, missing: [] }
  const credential = checks.credential ?? { ok: true, message: '' }
  const launcher = checks.launcher ?? { ok: true, installed: true, usable: true }
  const childSession = markOwnSession(checks.childSession ?? describeSetup(undefined), context.currentSessionId)
  const childSessionId = Number(childSession.childSessionId ?? 0)
  const merged = { checks }

  if (binaries.ok !== true) {
    const missing = Array.isArray(binaries.missing) && binaries.missing.length > 0
      ? binaries.missing.join('、')
      : '原生程序'
    return {
      ...merged,
      state: SETUP_STATE.binaries_missing,
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId,
      next: ['build'],
      message: `缺少原生程序：${missing}。仓库不包含编译产物，先按 README「构建」用 csc / cl / cppwinrt 生成 native/out`,
    }
  }

  if (credential.ok !== true) {
    // env 模式的密码由用户自己写进环境变量，面板的密码框写的是 DPAPI 文件，对它没用。
    const byDialog = credential.mode !== 'env'
    return {
      ...merged,
      state: SETUP_STATE.credential_missing,
      available: false,
      actionable: byDialog,
      requiresReboot: false,
      childSessionId,
      next: byDialog ? ['credential'] : [],
      message: credential.message || '凭据缺失：在 PCWork 面板点「设置登录密码」生成',
    }
  }

  if (credential.mode !== 'none' && launcher.usable !== true) {
    const state = launcher.serviceState === undefined ? '' : `（${launcher.serviceState}）`
    let message
    if (launcher.capsMissing === true) {
      message = '启动器版本过旧：服务在跑，但能力列表缺少 spawn；在 PCWork 面板点「安装并开启」用插件包内版本升级（一次 UAC）'
    } else if (launcher.installed === false) {
      message = '启动器服务未安装：在 PCWork 面板点「安装并开启」从插件包内安装（一次 UAC）'
    } else {
      message = `启动器服务不可用${state}：在 PCWork 面板点「安装并开启」修复（一次 UAC）`
    }
    return {
      ...merged,
      state: SETUP_STATE.launcher_missing,
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId,
      next: ['install'],
      message,
    }
  }

  if (credential.mode !== 'none' && launcher.outdated === true) {
    return {
      ...merged,
      state: SETUP_STATE.launcher_outdated,
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId,
      next: ['install'],
      message: '启动器版本与插件包不一致：在 PCWork 面板点「更新启动器」升级（一次 UAC）',
    }
  }

  if (childSession.state === SETUP_STATE.requires_child_session) {
    return {
      ...merged,
      state: SETUP_STATE.requires_child_session,
      available: false,
      actionable: true,
      requiresReboot: false,
      childSessionId,
      next: ['install'],
      message: '子会话开关还没打开：在 PCWork 面板点「安装并开启」（一次 UAC，需要本机确认），或重启后再试',
    }
  }

  return { ...merged, ...childSession }
}

/**
 * 读一次可用性。控制工具缺失（undefined）时回 unknown，不抛。
 * @param {{status?: () => Promise<object|undefined>}|undefined} ctl lib/child-session.js 的 ChildSessionCtl
 */
export async function readSetup(ctl) {
  if (ctl === undefined || typeof ctl.status !== 'function') return describeSetup(undefined)
  return describeSetup(await ctl.status())
}