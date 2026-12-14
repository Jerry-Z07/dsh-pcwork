// 按住不放的键与鼠标键：跨调用记着，释放时按相反顺序。
//
// 只有 agent 经动作总线成功的 keydown/keyup/mousedown/mouseup 进这张表；
// 用户经接手页、观看端投进来的输入由各自的输入通道自己收尾。

/** 能改按住表的四个命令。 */
export const HELD_COMMANDS = new Set(['keydown', 'keyup', 'mousedown', 'mouseup'])

/**
 * 记一次成功的按下或抬起，返回新的按住表，按按下的先后排序。
 * 重复按下同一个键不叠加，抬起的键不在表里也不报错。
 * @param {Array<{kind: 'key', vk: number}|{kind: 'mouse', button: string}>} held
 * @param {string} command
 * @param {object} [params]
 * @returns {Array} 新表；没有变化时返回原表
 */
export function noteHeld(held, command, params = {}) {
  if (command === 'keydown' || command === 'keyup') {
    const vk = Math.round(Number(params.vk))
    if (!Number.isFinite(vk)) return held
    const rest = held.filter((item) => !(item.kind === 'key' && item.vk === vk))
    if (command === 'keyup') return rest.length === held.length ? held : rest
    return rest.length === held.length ? [...held, { kind: 'key', vk }] : held
  }
  if (command === 'mousedown' || command === 'mouseup') {
    const button = typeof params.button === 'string' && params.button.length > 0 ? params.button : 'left'
    const rest = held.filter((item) => !(item.kind === 'mouse' && item.button === button))
    if (command === 'mouseup') return rest.length === held.length ? held : rest
    return rest.length === held.length ? [...held, { kind: 'mouse', button }] : held
  }
  return held
}

/**
 * 释放顺序：后按下的先松开。
 * @param {Array<{kind: 'key', vk: number}|{kind: 'mouse', button: string}>} held
 * @returns {Array<{command: string, params: object}>}
 */
export function releaseSteps(held) {
  const steps = []
  for (let index = held.length - 1; index >= 0; index -= 1) {
    const item = held[index]
    if (item.kind === 'key') steps.push({ command: 'keyup', params: { vk: item.vk } })
    else steps.push({ command: 'mouseup', params: { button: item.button } })
  }
  return steps
}
