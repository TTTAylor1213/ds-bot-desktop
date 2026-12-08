import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_INTERNAL_MARKERS,
  PRIVATE_BRIEF_FOOTER,
  PRIVATE_BRIEF_HEADER,
  inspectPrompt,
} from '../src/guard.js'

const brief = [
  PRIVATE_BRIEF_HEADER,
  'User: 这段是我的私聊内容，不该出现在群里。',
  'Assistant: 收到，我不会带出去。',
  PRIVATE_BRIEF_FOOTER,
].join('\n')

test('the private-chat brief never reaches the transport', () => {
  const verdict = inspectPrompt(`${brief}\n\n把这句话翻译成英文：今天下午开会。`)
  assert.equal(verdict.stripped, true)
  assert.equal(verdict.internal, false)
  assert.equal(verdict.text, '把这句话翻译成英文：今天下午开会。')
})

test('a brief with no footer is cut at its first blank line', () => {
  const half = `${PRIVATE_BRIEF_HEADER}\nUser: 只有头部\n\n真正的请求`
  const verdict = inspectPrompt(half)
  assert.equal(verdict.stripped, true)
  assert.equal(verdict.text, '真正的请求')
})

test('the host greeting is housekeeping, not a consultation', () => {
  const verdict = inspectPrompt('[Bot team setup]\n你是翻译官，向团队打个招呼。')
  assert.equal(verdict.internal, true)
  assert.match(verdict.reason, /internal marker/)
})

test('the context steward call is housekeeping even without a prefix', () => {
  const verdict = inspectPrompt(`${DEFAULT_INTERNAL_MARKERS[1]}\n…最近的消息…`)
  assert.equal(verdict.internal, true)
})

test('memory review and model probes are likewise internal', () => {
  const markers = [...DEFAULT_INTERNAL_MARKERS, '[Memory review]']
  const verdict = inspectPrompt('[memory review] 读一下新消息', { internalMarkers: markers })
  assert.equal(verdict.internal, true)
})

test('the real memory review text the host sends is refused', () => {
  // Copied from a live review request: on a local-agent route the host asks through
  // localAgentAsk, which opens a one-off ACP session, so this text really arrives.
  const own = `You keep the long-term memory of one Bot in DS Bot, an app where a team of AI Bots works for the user. After each turn of a conversation you read the new messages and decide what the Bot should still know in its later conversations, which will not have these messages. Most turns hold nothing worth keeping.

Reply with one JSON object and nothing else: {"changes": […]}, with an empty list when nothing should change.

The Bot: 翻译官 chatgpt, Communication Liaison.`
  assert.equal(inspectPrompt(own).internal, true)
  assert.equal(inspectPrompt(own).reason.startsWith('internal marker'), true)

  const group = 'You keep the long-term memory of one group chat in DS Bot, an app where a team of AI Bots works for the user. The members read it in their later conversations in this group.'
  assert.equal(inspectPrompt(group).internal, true)

  const skill = 'You review a stretch of finished work by an AI Bot and decide whether it taught a skill worth keeping.'
  assert.equal(inspectPrompt(skill).internal, true)

  const project = "You review a stretch of finished work that AI Bots did in one project folder, and decide whether the project's AGENTS.md should change."
  assert.equal(inspectPrompt(project).internal, true)
})

test('an empty prompt is refused instead of sent', () => {
  const verdict = inspectPrompt('   ')
  assert.equal(verdict.internal, true)
  assert.equal(verdict.reason, 'empty prompt')
})

test('a normal consultation is forwarded unchanged', () => {
  const verdict = inspectPrompt('请解释一下 CAP 定理。')
  assert.equal(verdict.internal, false)
  assert.equal(verdict.text, '请解释一下 CAP 定理。')
  assert.equal(verdict.stripped, false)
})

test('stripping can be turned off for a deliberate handoff', () => {
  const verdict = inspectPrompt(brief, { stripPrivateBrief: false })
  assert.equal(verdict.stripped, false)
  assert.ok(verdict.text.includes(PRIVATE_BRIEF_HEADER))
})
