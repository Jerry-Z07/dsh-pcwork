// 自动码率只依赖像素数与帧率，用几个真实分辨率把上下限和换算钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import { streamBitrateFor } from '../lib/options.js'

test('配置了具体码率就原样使用，不再按分辨率推算', () => {
  assert.equal(streamBitrateFor({ width: 2560, height: 1440, fps: 60, bitrate: 16_000_000 }), 16_000_000)
})

test('自动码率在 1080p30 上与原来的固定 16Mbps 基本持平', () => {
  assert.equal(streamBitrateFor({ width: 1920, height: 1080, fps: 30, bitrate: 0 }), 15_552_000)
})

test('自动码率在 1440p60 上给到 55Mbps，不把 1080p 的码率摊薄到一半', () => {
  assert.equal(streamBitrateFor({ width: 2560, height: 1440, fps: 60, bitrate: 0 }), 55_296_000)
})

test('自动码率有下限，小桌面不会低到没有意义', () => {
  assert.equal(streamBitrateFor({ width: 640, height: 480, fps: 30, bitrate: 0 }), 4_000_000)
})

test('自动码率有上限，4K 高帧率不会把编码器压满', () => {
  assert.equal(streamBitrateFor({ width: 3840, height: 2160, fps: 60, bitrate: 0 }), 60_000_000)
})
