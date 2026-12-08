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

test('a memory review is answered inside the adapter, never consulted', () => {
  const own = `You keep the long-term memory of one Bot in DS Bot, an app where a team of AI Bots works for the user. After each turn of a conversation you read the new messages and decide what the Bot should still know in its later conversations, which will not have these messages. Most turns hold nothing worth keeping.

Reply with one JSON object and nothing else: {"changes": […]}, with an empty list when nothing should change.`
  const verdict = inspectPrompt(own)
  assert.equal(verdict.internal, true)
  assert.equal(verdict.kind, 'memory-review')
  assert.deepEqual(JSON.parse(verdict.reply), { changes: [] })

  const group = inspectPrompt('You keep the long-term memory of one group chat in DS Bot, an app where a team of AI Bots works for the user. The members read it in their later conversations in this group.')
  assert.equal(group.kind, 'group-memory-review')
  assert.deepEqual(JSON.parse(group.reply), { changes: [] })
})

test('the other internal calls are refused rather than answered', () => {
  const kickoff = inspectPrompt('[Bot team setup]\n你是翻译官，向团队打个招呼。')
  assert.equal(kickoff.kind, 'kickoff')
  assert.equal(kickoff.reply, undefined)

  const steward = inspectPrompt(`${DEFAULT_INTERNAL_MARKERS[1]}\n…最近的消息…`)
  assert.equal(steward.kind, 'steward')
  assert.equal(steward.reply, undefined)

  const skill = inspectPrompt('You review a stretch of finished work by an AI Bot and decide whether it taught a skill worth keeping.')
  assert.equal(skill.kind, 'skill-learning')
  assert.equal(skill.reply, undefined)

  const project = inspectPrompt("You review a stretch of finished work that AI Bots did in one project folder, and decide whether the project's AGENTS.md should change.")
  assert.equal(project.kind, 'project-learning')
  assert.equal(project.reply, undefined)
})

test('a marker the host does not know is still internal, with no answer to give', () => {
  const verdict = inspectPrompt('[memory review] 读一下新消息', { internalMarkers: ['[memory review]'] })
  assert.equal(verdict.internal, true)
  assert.equal(verdict.kind, 'custom')
  assert.equal(verdict.reply, undefined)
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
