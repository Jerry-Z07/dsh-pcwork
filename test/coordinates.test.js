// 相对坐标：千分比换桌面像素、区域偏移、缺一半与越界、没有画面时的原因码。
import test from 'node:test'
import assert from 'node:assert/strict'
import { RELATIVE_MAX, regionOfShot, resolveRelative } from '../lib/coordinates.js'

const region = { left: 0, top: 0, width: 1000, height: 500 }

test('千分比按区域宽高换算，999 落在最后一格', () => {
  assert.deepEqual(resolveRelative({ relative: true, x: 0, y: 0 }, region), {
    ok: true, params: { x: 0, y: 0 }, applied: true,
  })
  assert.deepEqual(resolveRelative({ relative: true, x: RELATIVE_MAX, y: RELATIVE_MAX }, region), {
    ok: true, params: { x: 999, y: 499 }, applied: true,
  })
  assert.deepEqual(resolveRelative({ relative: true, x: 500, y: 500 }, region), {
    ok: true, params: { x: 500, y: 250 }, applied: true,
  })
})

test('区域有偏移时坐标从区域左上角算起', () => {
  const result = resolveRelative({ relative: true, x: 0, y: 999 }, { left: 120, top: 40, width: 800, height: 600 })
  assert.deepEqual(result.params, { x: 120, y: 40 + 599 })
})

test('拖拽的两端一起换算', () => {
  const result = resolveRelative({ relative: true, x1: 0, y1: 0, x2: 999, y2: 999 }, region)
  assert.deepEqual(result.params, { x1: 0, y1: 0, x2: 999, y2: 499 })
})

test('没写 relative 时原样透传，不摘字段', () => {
  const params = { x: 10, y: 20 }
  const result = resolveRelative(params, region)
  assert.equal(result.ok, true)
  assert.equal(result.applied, false)
  assert.equal(result.params, params)
})

test('normalized: true 等价 relative: true 换算像素并摘掉字段，不与 relative:false 混淆', () => {
  assert.deepEqual(resolveRelative({ normalized: true, x: 500, y: 500 }, region), {
    ok: true, params: { x: 500, y: 250 }, applied: true,
  })
  assert.deepEqual(resolveRelative({ normalized: true, relative: true, x: 0, y: 0 }, region), {
    ok: true, params: { x: 0, y: 0 }, applied: true,
  })
  const off = resolveRelative({ normalized: false, x: 12, y: 34 }, region)
  assert.equal(off.applied, false)
  assert.deepEqual(off.params, { x: 12, y: 34 })
  const conflict = resolveRelative({ relative: true, normalized: false, x: 1, y: 2 }, region)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.reason, 'blocked')
})

test('写了 relative 但没有坐标时只摘掉这个字段', () => {
  const result = resolveRelative({ relative: true, text: 'hi' }, undefined)
  assert.deepEqual(result, { ok: true, params: { text: 'hi' }, applied: false })
})

test('没有截取过画面时回 screenshot_required', () => {
  const result = resolveRelative({ relative: true, x: 1, y: 2 }, undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'screenshot_required')
  assert.match(result.detail, /pcwork_snapshot/)
})

test('越界、非数字与只给一半都回 blocked', () => {
  const over = resolveRelative({ relative: true, x: 1000, y: 1 }, region)
  assert.equal(over.reason, 'blocked')
  assert.match(over.detail, /超出 0 到 999/)

  const nan = resolveRelative({ relative: true, x: '5', y: 1 }, region)
  assert.equal(nan.reason, 'blocked')
  assert.match(nan.detail, /不是数字/)

  const half = resolveRelative({ relative: true, x: 5 }, region)
  assert.equal(half.reason, 'blocked')
  assert.match(half.detail, /要一起给/)
})

test('裁剪过的画面按裁剪矩形算区域，没裁过时按缩放比还原', () => {
  assert.deepEqual(regionOfShot({ origin: [200, 100], width: 400, height: 300, imageScale: 0.5, crop: [10, 20, 800, 600] }), {
    left: 200, top: 100, width: 800, height: 600,
  })
  assert.deepEqual(regionOfShot({ width: 1280, height: 720, imageScale: 0.5 }), {
    left: 0, top: 0, width: 2560, height: 1440,
  })
  assert.deepEqual(regionOfShot({ width: 1024, height: 768 }), {
    left: 0, top: 0, width: 1024, height: 768,
  })
})

test('写了 relative: false 只摘字段，仍按像素坐标走', () => {
  const result = resolveRelative({ relative: false, x: 10, y: 20 }, undefined)
  assert.deepEqual(result, { ok: true, params: { x: 10, y: 20 }, applied: false })
})
