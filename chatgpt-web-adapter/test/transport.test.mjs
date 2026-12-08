import assert from 'node:assert/strict'
import test from 'node:test'
import { FixtureTransport } from '../src/transport/fixture.js'
import { canonicalConversationUrl } from '../src/transport/transport.js'

const collect = async (iterable) => {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

test('a new conversation reports its managed URL before the answer', async () => {
  const transport = new FixtureTransport({ script: { turns: [{ reply: '你好' }] } })
  const events = await collect(transport.generate({ requestId: 'r1', sessionId: 's1', prompt: 'hi' }))
  const ready = events.find(event => event.type === 'session-ready')
  assert.ok(ready !== undefined)
  assert.equal(canonicalConversationUrl(ready.conversationUrl), ready.conversationUrl)
  const complete = events.find(event => event.type === 'complete')
  assert.equal(complete.text, '你好')
})

test('a continued conversation does not re-report its URL', async () => {
  const transport = new FixtureTransport({ script: { turns: [{ reply: 'a' }, { reply: 'b' }] } })
  await collect(transport.generate({ requestId: 'r1', sessionId: 's1', prompt: 'one' }))
  const events = await collect(transport.generate({
    requestId: 'r2',
    sessionId: 's1',
    conversationUrl: 'https://chatgpt.com/c/fixture-1',
    prompt: 'two',
  }))
  assert.equal(events.some(event => event.type === 'session-ready'), false)
  assert.equal(events.at(-1).type, 'complete')
})

test('a failure before sending is retryable, one after sending is not', async () => {
  const before = await collect(new FixtureTransport({ script: { turns: [{ fail: 'error-before-send' }] } })
    .generate({ requestId: 'r1', sessionId: 's1', prompt: 'x' }))
  assert.equal(before.find(event => event.type === 'error').afterSend, false)

  const after = await collect(new FixtureTransport({ script: { turns: [{ fail: 'error-after-send' }] } })
    .generate({ requestId: 'r2', sessionId: 's1', prompt: 'x' }))
  assert.equal(after.find(event => event.type === 'error').afterSend, true)
})

test('abort() wakes a slow turn and reports it as aborted', async () => {
  const transport = new FixtureTransport({ script: { turns: [{ match: 'SLOW', delayMs: 30_000, reply: 'never' }] } })
  const events = []
  const controller = new AbortController()
  const stream = transport.generate({ requestId: 'r-slow', sessionId: 's1', prompt: 'SLOW please' }, controller.signal)
  const task = (async () => {
    for await (const event of stream) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 20))
  await transport.abort('r-slow')
  controller.abort(new Error('cancelled'))
  await task
  assert.equal(events.at(-1).type, 'aborted')
  assert.deepEqual(transport.aborts, ['r-slow'])
})

test('echoPrompt lets a caller prove what the transport received', async () => {
  const transport = new FixtureTransport({ script: { turns: [{ match: 'PROBE', echoPrompt: true }] } })
  const events = await collect(transport.generate({
    requestId: 'r1',
    sessionId: 's1',
    conversationUrl: 'https://chatgpt.com/c/keep-me',
    prompt: 'PROBE 内容',
  }))
  const echoed = JSON.parse(events.find(event => event.type === 'complete').text.slice('echo:'.length))
  assert.equal(echoed.conversationUrl, 'https://chatgpt.com/c/keep-me')
  assert.equal(echoed.prompt, 'PROBE 内容')
})

test('only managed chatgpt.com conversation URLs are accepted', () => {
  assert.equal(canonicalConversationUrl('https://chatgpt.com/c/abc-123/'), 'https://chatgpt.com/c/abc-123')
  assert.equal(canonicalConversationUrl('https://chatgpt.com/c/6b17ca21-0d90-83e8-8efe-aa3aed187be7'), 'https://chatgpt.com/c/6b17ca21-0d90-83e8-8efe-aa3aed187be7')
  for (const bad of ['http://chatgpt.com/c/x', 'https://evil.com/c/x', 'https://chatgpt.com/g/x', 'https://chatgpt.com/c/']) {
    assert.throws(() => canonicalConversationUrl(bad), /conversation URL/)
  }
})

test('a placeholder is not a conversation id', () => {
  // The failure this prevents: navigating the tab to a literal `<the id from above>`
  // and getting chatgpt.com's own "cannot load this conversation" page.
  for (const placeholder of [
    'https://chatgpt.com/c/<上面的id>',
    'https://chatgpt.com/c/<id>',
    'https://chatgpt.com/c/上面的id',
    'https://chatgpt.com/c/abc 123',
  ]) {
    assert.throws(() => canonicalConversationUrl(placeholder), /conversation URL/)
  }
})
