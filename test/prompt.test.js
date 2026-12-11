// 只测插件自己的判断：开窗分支、退回面板的守卫、卡片不残留。文案和渲染由用户核对。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createViewerPrompt } from '../lib/prompt.js'

const agent = { id: 'root', session: { header: { origin: 'root' } } }
// 卡片把用户点的选项标签回填成 selected，这里按同一个标签作答
const OPEN = '打开接手窗口'
const LATER = '稍后'

/** 模拟宿主的答题卡：记下请求，等测试自己决定答案或中止 */
function stubQuestions() {
  const requests = []
  return {
    requests,
    ask(request) {
      requests.push(request)
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        request.resolve = resolve
      })
    },
  }
}

function answerWith(request, label) {
  request.resolve({ answers: [{ id: request.questions[0].id, selected: [label] }] })
}

test('用户点「打开接手窗口」才开窗，「稍后」什么都不做', async () => {
  const questions = stubQuestions()
  const prompt = createViewerPrompt()
  prompt.attach(questions)
  let opened = 0
  const onOpen = () => { opened += 1 }

  prompt.requestOpen({ agent, onOpen, ttlMs: 60_000 })
  assert.equal(questions.requests.length, 1)
  assert.equal(questions.requests[0].agent, agent)

  answerWith(questions.requests[0], LATER)
  await Promise.resolve()
  assert.equal(opened, 0)

  prompt.requestOpen({ agent, onOpen, ttlMs: 60_000 })
  answerWith(questions.requests[1], OPEN)
  await Promise.resolve()
  assert.equal(opened, 1)
})

test('没装提问服务、没有会话或子代理调用时退回面板提示', () => {
  const prompt = createViewerPrompt()
  const onOpen = () => {}
  assert.equal(prompt.requestOpen({ agent, onOpen, ttlMs: 1000 }), false)

  const questions = stubQuestions()
  prompt.attach(questions)
  assert.equal(prompt.requestOpen({ onOpen, ttlMs: 1000 }), false)
  assert.equal(prompt.requestOpen({ agent: { id: 'child', session: { header: { origin: 'subagent' } } }, onOpen, ttlMs: 1000 }), false)
  assert.equal(questions.requests.length, 0)
})

test('新的请求撤下旧的卡片，超时也撤下', async (t) => {
  const questions = stubQuestions()
  const prompt = createViewerPrompt()
  prompt.attach(questions)
  const onOpen = () => {}

  prompt.requestOpen({ agent, onOpen, ttlMs: 60_000 })
  const first = questions.requests[0]
  prompt.requestOpen({ agent, onOpen, ttlMs: 60_000 })
  assert.equal(first.signal.aborted, true)
  assert.equal(questions.requests[1].signal.aborted, false)

  await new Promise((resolve) => { setTimeout(resolve, 20) })
  prompt.requestOpen({ agent, onOpen, ttlMs: 5 })
  await new Promise((resolve) => { setTimeout(resolve, 30) })
  assert.equal(questions.requests[2].signal.aborted, true)

  prompt.requestOpen({ agent, onOpen, ttlMs: 60_000 })
  prompt.cancel()
  assert.equal(questions.requests[3].signal.aborted, true)
  t.diagnostic('卡片撤下后 ask 以中止收场，调用方不用再处理')
})
