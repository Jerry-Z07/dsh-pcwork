// 虚拟桌面动作的会话闸门：动作只能落在子会话，落在用户此刻的桌面会话就拒绝。
// 宿主会话由启动器按管道对端 pid 反查（native/launch/Launch.cs 的 NoteClient），
// 不是插件自己算的，所以 RDP 连进来时也对得上。

function failure(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 会话闸门的拒绝码。调用方不得把这些失败降级成别的投递方式：
 * helper 本身就在那个会话里，退回 helper 等于绕开闸门。
 */
export const SESSION_GUARD_CODES = new Set([
  'session_is_host_desktop',
  'host_session_unknown',
  'spawn_session_mismatch',
  'spawn_session_unknown',
])

/**
 * 目标会话不能等于宿主会话。宿主会话未知时同样拒绝：宁可这次动作失败，也不落到主桌面。
 * @param {{session: number, hostSession?: number, action: string}} params
 * @returns {number} 目标会话号
 */
export function assertChildSession({ session, hostSession, action }) {
  const target = Number(session)
  if (!Number.isInteger(hostSession) || hostSession < 0) {
    throw failure('host_session_unknown',
      `${action}：宿主会话未知，已拒绝执行，避免动作落到主桌面。重新安装启动器后重试`)
  }
  if (target === hostSession) {
    throw failure('session_is_host_desktop',
      `${action}：目标会话就是用户桌面会话，已拒绝执行，避免动作落到主桌面`)
  }
  return target
}

/**
 * 启动器报回的会话必须就是请求的会话，否则进程已经落到别的桌面上。
 * @param {{requested: number, actual?: number, action: string}} params
 * @returns {number} 实际会话号
 */
export function assertSpawnedSession({ requested, actual, action }) {
  const want = Number(requested)
  const got = Number(actual)
  if (!Number.isInteger(got) || got < 0) {
    throw failure('spawn_session_unknown',
      `${action}：启动器没有报出进程所在会话，已按失败处理`)
  }
  if (got !== want) {
    throw failure('spawn_session_mismatch',
      `${action}：启动器把进程投到了会话 ${got}（请求 ${want}），进程已终止`)
  }
  return got
}
