/**
 * 相对坐标：0 到 999 的千分比，换算成最近一次截取画面里的桌面像素。
 *
 * 绝对坐标是桌面像素，画面缩放过时由调用方自己除 imageScale；相对坐标不吃这个换算，
 * 因为它参照的是画面的区域，与缩放无关。
 */

export const RELATIVE_MAX = 999

/** 成对出现的坐标字段。只给一半就是调用方写错了，不猜另一半。 */
const PAIRS = [['x', 'y'], ['x1', 'y1'], ['x2', 'y2']]

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 一根轴：千分比换成像素，左端与上端对齐区域起点。 */
function axis(name, value, length) {
  if (finite(value) !== true) return { ok: false, detail: `相对坐标 ${name} 不是数字` }
  if (value < 0 || value > RELATIVE_MAX) {
    return { ok: false, detail: `相对坐标 ${name} 超出 0 到 ${RELATIVE_MAX}：${value}` }
  }
  const span = Math.max(0, Math.round(length) - 1)
  return { ok: true, value: Math.round((value / RELATIVE_MAX) * span) }
}

/**
 * 一份截取画面覆盖的桌面区域，供相对坐标换算。
 * 裁过时用裁剪矩形，没裁过时用返回尺寸除以缩放比还原成桌面尺寸。
 */
export function regionOfShot({ origin = [0, 0], width, height, imageScale, crop } = {}) {
  const left = Array.isArray(origin) ? origin[0] : 0
  const top = Array.isArray(origin) ? origin[1] : 0
  if (Array.isArray(crop) && crop.length === 4) {
    return { left, top, width: crop[2], height: crop[3] }
  }
  const scale = finite(imageScale) && imageScale > 0 ? imageScale : 1
  return {
    left,
    top,
    width: Math.round((finite(width) ? width : 0) / scale),
    height: Math.round((finite(height) ? height : 0) / scale),
  }
}

/**
 * 把带 relative: true 或 normalized: true 的请求参数换成绝对像素。
 * 没有坐标字段时只摘掉 relative，不要用它去要画面。
 *
 * @param {object} params 请求参数
 * @param {{left: number, top: number, width: number, height: number}|undefined} region 最近一次截取画面的区域
 * @returns {{ok: true, params: object, applied: boolean}|{ok: false, reason: 'screenshot_required'|'blocked', detail: string}}
 */
export function resolveRelative(params = {}, region) {
  const { relative, normalized, ...rest } = params
  if (relative === true && normalized === false) {
    return { ok: false, reason: 'blocked', detail: 'relative 与 normalized 取值冲突：千分比坐标只传 normalized: true（或 relative: true）即可' }
  }
  // 后端只认像素坐标：不管真假都把 relative/normalized 摘掉，免得带进原生那一层
  if (normalized !== true && relative !== true) {
    return { ok: true, params: 'relative' in params || 'normalized' in params ? rest : params, applied: false }
  }
  const pairs = PAIRS.filter(([x, y]) => rest[x] !== undefined || rest[y] !== undefined)
  if (pairs.length === 0) return { ok: true, params: rest, applied: false }
  if (region === undefined) {
    return {
      ok: false,
      reason: 'screenshot_required',
      detail: '这条输入用相对坐标，会话里还没有截取画面；先调用一次 pcwork_snapshot',
    }
  }
  const out = { ...rest }
  for (const [x, y] of pairs) {
    if (rest[x] === undefined || rest[y] === undefined) {
      return { ok: false, reason: 'blocked', detail: `相对坐标 ${x} 与 ${y} 要一起给` }
    }
    const px = axis(x, rest[x], region.width)
    if (px.ok !== true) return { ok: false, reason: 'blocked', detail: px.detail }
    const py = axis(y, rest[y], region.height)
    if (py.ok !== true) return { ok: false, reason: 'blocked', detail: py.detail }
    out[x] = region.left + px.value
    out[y] = region.top + py.value
  }
  return { ok: true, params: out, applied: true }
}
