// 请求协助的页面判断：只看页面事实（地址、密码框、验证码 iframe、拦截字样），不靠模型猜。

import test from 'node:test'
import assert from 'node:assert/strict'
import { detectObstacle } from '../lib/handoff.js'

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

test('完成后再探一次：仍有障碍时给出证据', () => {
  const obstacle = detectObstacle({ ...loginPage, url: 'https://example.com/home' })
  assert.equal(obstacle.kind, 'login')
  assert.ok(obstacle.evidence.some((line) => line.includes('密码')))
})