// 接手判断：只看页面事实（地址、密码框、验证码 iframe、拦截字样、连续没变化），不靠模型猜。

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HANDOFF_REASONS,
  createHandoff,
  detectObstacle,
  handoffMessage,
  pageFingerprint,
} from '../lib/handoff.js'

const loginPage = {
  url: 'https://example.com/login',
  title: '登录',
  text: '账号 密码 登录',
  passwordInputs: 1,
  frames: [],
  readyState: 'complete',
  elementCount: 120,
}

const workPage = {
  url: 'https://example.com/dashboard',
  title: '工作台',
  text: '任务列表',
  passwordInputs: 0,
  frames: ['https://cdn.example.com/app.js'],
  readyState: 'complete',
  elementCount: 400,
}

test('登录墙：地址像登录页或有密码框', () => {
  const obstacle = detectObstacle(loginPage)
  assert.equal(obstacle.kind, 'login')
  assert.ok(obstacle.evidence.length >= 2)
  assert.match(handoffMessage(obstacle), /登录/)
})

test('验证码：iframe 域名或页面字样都算', () => {
  const obstacle = detectObstacle({ ...workPage, frames: ['https://www.google.com/recaptcha/api.js'] })
  assert.equal(obstacle.kind, 'captcha')
  const byText = detectObstacle({ ...workPage, text: '请完成下方验证后继续' })
  assert.equal(byText.kind, 'captcha')
})

test('拦截页：拒绝访问 / 请求过于频繁', () => {
  const obstacle = detectObstacle({ ...workPage, text: '请求过于频繁，请稍后再试' })
  assert.equal(obstacle.kind, 'blocked')
})

test('过完墙的登录页：地址还带 login、页面写着已登录，就该放行', () => {
  const after = {
    url: 'file:///x/login.html?in=1',
    title: 'PCWORK_HANDOFF_WORKBENCH',
    text: '已登录 工作台：3 个待办。',
    passwordInputs: 0,
    frames: [],
    readyState: 'complete',
    elementCount: 60,
  }
  // 地址还带 login，但已经没有密码框、没有登录字样：不该再挡着
  assert.equal(detectObstacle(after), undefined)
})

test('正常页面没有障碍', () => {
  assert.equal(detectObstacle(workPage), undefined)
  assert.equal(detectObstacle(undefined), undefined)
})

test('指纹随页面实质变化而变', () => {
  assert.equal(pageFingerprint(workPage), pageFingerprint({ ...workPage }))
  assert.notEqual(pageFingerprint(workPage), pageFingerprint({ ...workPage, elementCount: 401 }))
  assert.notEqual(pageFingerprint(workPage), pageFingerprint({ ...workPage, text: '另外一段更长的正文' }))
})

test('连续同样的观测达到阈值才判卡住', () => {
  const handoff = createHandoff({ stallLimit: 3 })
  // 这一页本身没有登录墙也没有验证码：前两次只记计数，第三次才算「没变化」
  assert.equal(handoff.observe(workPage).obstacle, undefined)
  assert.equal(handoff.observe(workPage).stallCount, 1)
  assert.equal(handoff.observe(workPage).stallCount, 2)
  const third = handoff.observe(workPage)
  assert.equal(third.stalled, true)
  assert.equal(third.obstacle.kind, 'stalled')
})

test('状态机：idle → observing → awaiting_user → resuming → done', () => {
  const handoff = createHandoff()
  handoff.observe(loginPage)
  assert.equal(handoff.state, 'observing')
  const begun = handoff.begin()
  assert.equal(begun.ok, true)
  assert.equal(handoff.state, 'awaiting_user')
  assert.equal(begun.obstacle.kind, 'login')
  assert.equal(handoff.resume().state, 'resuming')
  assert.equal(handoff.complete().state, 'done')
})

test('没有障碍时不允许把用户叫来', () => {
  const handoff = createHandoff()
  handoff.observe(workPage)
  const begun = handoff.begin()
  assert.equal(begun.ok, false)
  assert.equal(begun.reason, HANDOFF_REASONS.notReady)
  assert.equal(handoff.state, 'observing')
})

test('没有在等用户时 resume 直接拒', () => {
  const handoff = createHandoff()
  handoff.observe(loginPage)
  const resume = handoff.resume()
  assert.equal(resume.ok, false)
  assert.equal(resume.reason, HANDOFF_REASONS.notReady)
})

test('取消与重置', () => {
  const handoff = createHandoff()
  handoff.observe(loginPage)
  handoff.begin()
  const cancelled = handoff.cancel('用户不想处理')
  assert.equal(cancelled.reason, HANDOFF_REASONS.cancelled)
  assert.equal(handoff.state, 'done')
  assert.equal(handoff.reset(), 'idle')
  assert.equal(handoff.stallCount, 0)
})