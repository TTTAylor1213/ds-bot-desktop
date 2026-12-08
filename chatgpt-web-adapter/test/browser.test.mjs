import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CdpTransport, CDP_CODES } from '../src/browser/cdp-transport.js'
import {
  conversationIdFromUrl,
  judgeConversation,
} from '../src/browser/chatgpt-page.js'
import {
  browserCandidates,
  findOnPath,
  launchArgs,
  parseDevToolsActivePort,
} from '../src/browser/find-browser.js'
import { Throttle } from '../src/browser/throttle.js'

const collect = async (iterable) => {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}

function payloadFor({ state, text = '' }, conversationId = 'conv-1') {
  const finish = state === 'interrupted'
    ? { type: 'interrupted' }
    : state === 'max_tokens'
      ? { type: 'max_tokens' }
      : undefined
  return {
    conversation_id: conversationId,
    current_node: 'n2',
    mapping: {
      n1: { id: 'n1', parent: null, message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['question'] } } },
      n2: {
        id: 'n2',
        parent: 'n1',
        message: {
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: [text] },
          weight: 1,
          end_turn: state === 'done',
          metadata: finish === undefined ? {} : { finish_details: finish },
        },
      },
    },
  }
}

class FakePage {
  constructor({ login = false, limited = false, unavailable = false, typeResult, submitResult, stopResult, replies = [] } = {}) {
    this.url = 'https://chatgpt.com/'
    this.login = login
    this.limited = limited
    this.unavailable = unavailable
    this.hasComposer = !login
    this.typeResult = typeResult
    this.submitResult = submitResult
    this.stopResult = stopResult
    this.replies = [...replies]
    this.navigations = []
    this.types = []
    this.submits = 0
    this.stops = 0
    this.conversationCalls = 0
  }

  async snapshot() {
    return { url: this.url, hasComposer: this.hasComposer, stop: false, login: this.login, limited: this.limited, unavailable: this.unavailable, title: 'ChatGPT' }
  }

  async navigate(url) {
    this.navigations.push(url)
    this.url = url
  }

  async type(text) {
    this.types.push(text)
    return this.typeResult ?? { ok: true, chars: text.length }
  }

  async submit() {
    this.submits += 1
    if (this.submitResult !== undefined) return this.submitResult
    this.url = 'https://chatgpt.com/c/conv-1'
    return { ok: true, clicked: true }
  }

  async stop() {
    this.stops += 1
    if (this.stopResult !== undefined) return this.stopResult
    return { ok: true }
  }

  async conversation(conversationId) {
    this.conversationCalls += 1
    const next = this.replies.shift() ?? { state: 'running' }
    return { ok: true, payload: payloadFor(next, conversationId) }
  }
}

function transportFor(page, extras = {}) {
  return new CdpTransport({ getPage: async () => page, log: () => {}, pollMs: 5, ...extras })
}

test('a consultation types once, sends once, and ends on the record', async () => {
  const page = new FakePage({ replies: [{ state: 'running' }, { state: 'done', text: '最终答复' }] })
  const events = await collect(transportFor(page).generate({ requestId: 'r1', sessionId: 's1', prompt: '问一句' }))
  assert.deepEqual(page.types, ['问一句'])
  assert.equal(page.submits, 1)
  assert.equal(page.navigations[0], 'https://chatgpt.com/')
  const ready = events.find(event => event.type === 'session-ready')
  assert.equal(ready.conversationUrl, 'https://chatgpt.com/c/conv-1')
  assert.equal(events.find(event => event.type === 'complete').text, '最终答复')
})

test('continuing a conversation does not announce a session again', async () => {
  const page = new FakePage({ replies: [{ state: 'done', text: 'ok' }] })
  const events = await collect(transportFor(page).generate({
    requestId: 'r2',
    sessionId: 's1',
    conversationUrl: 'https://chatgpt.com/c/conv-1',
    prompt: '接着问',
  }))
  assert.equal(page.navigations[0], 'https://chatgpt.com/c/conv-1')
  assert.equal(events.some(event => event.type === 'session-ready'), false)
  assert.equal(events.find(event => event.type === 'complete').text, 'ok')
})

test('a login form stops the turn before anything is typed', async () => {
  const page = new FakePage({ login: true })
  const events = await collect(transportFor(page).generate({ requestId: 'r3', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.LOGIN_REQUIRED)
  assert.equal(error.afterSend, false)
  assert.equal(page.types.length, 0)
  assert.equal(page.submits, 0)
})

test('a composer that does not accept the text is refused, not sent', async () => {
  const page = new FakePage({ typeResult: { ok: false, reason: 'composer-mismatch' } })
  const events = await collect(transportFor(page).generate({ requestId: 'r4', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.COMPOSER_REJECTED)
  assert.equal(error.afterSend, false)
  assert.equal(page.submits, 0)
})

test('a send that never happened is retryable', async () => {
  const page = new FakePage({ submitResult: { ok: false, reason: 'send-disabled' } })
  const events = await collect(transportFor(page).generate({ requestId: 'r5', sessionId: 's1', prompt: 'x' }))
  assert.equal(events.find(event => event.type === 'error').code, CDP_CODES.SEND_FAILED)
  assert.equal(page.submits, 1)
})

test('a click with no proof of sending is uncertain, not retryable', async () => {
  const page = new FakePage({ submitResult: { ok: false, reason: 'send-uncertain' } })
  const events = await collect(transportFor(page).generate({ requestId: 'r5b', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.SEND_UNCERTAIN)
  assert.equal(error.afterSend, true)
  assert.equal(page.submits, 1)
})

test('a conversation chatgpt.com cannot load stops before anything is typed', async () => {
  const page = new FakePage({ unavailable: true })
  const events = await collect(transportFor(page).generate({
    requestId: 'r5c',
    sessionId: 's1',
    conversationUrl: 'https://chatgpt.com/c/conv-1',
    prompt: 'x',
  }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.CONVERSATION_UNAVAILABLE)
  assert.equal(error.afterSend, false)
  assert.deepEqual(page.types, [])
  assert.equal(page.submits, 0)
})

test('an interrupted answer after sending is uncertain, never retried', async () => {
  const page = new FakePage({ replies: [{ state: 'interrupted' }] })
  const events = await collect(transportFor(page).generate({ requestId: 'r6', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.INCOMPLETE)
  assert.equal(error.afterSend, true)
})

test('the output limit is reported as a failure after sending', async () => {
  const page = new FakePage({ replies: [{ state: 'max_tokens' }] })
  const events = await collect(transportFor(page).generate({ requestId: 'r7', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.MAX_TOKENS)
  assert.equal(error.afterSend, true)
})

test('cancel asks the page to stop once and reports aborted', async () => {
  const page = new FakePage({ replies: Array.from({ length: 20 }, () => ({ state: 'running' })) })
  const transport = transportFor(page, { pollMs: 100 })
  const events = []
  const task = (async () => {
    for await (const event of transport.generate({ requestId: 'r8', sessionId: 's1', prompt: 'x' })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 30))
  await transport.abort('r8')
  await task
  assert.equal(page.stops, 1)
  assert.equal(events.at(-1).type, 'aborted')
  assert.equal(events.at(-1).stop.ok, true)
})

test('an abort carries the stop result, including a stop the page ignored', async () => {
  // Reporting `aborted` without checking is what let a cancelled turn keep writing
  // on the page; the event now says what the page actually did.
  const page = new FakePage({
    stopResult: { ok: false, reason: 'stop-no-effect' },
    replies: Array.from({ length: 20 }, () => ({ state: 'running' })),
  })
  const transport = transportFor(page, { pollMs: 100 })
  const events = []
  const task = (async () => {
    for await (const event of transport.generate({ requestId: 'r8b', sessionId: 's1', prompt: 'x' })) events.push(event)
  })()
  await new Promise(resolve => setTimeout(resolve, 30))
  await transport.abort('r8b')
  await task
  assert.equal(events.at(-1).type, 'aborted')
  assert.equal(events.at(-1).stop.ok, false)
  assert.equal(events.at(-1).stop.reason, 'stop-no-effect')
})

test('a recorded cooldown refuses the turn before anything is typed', async () => {
  const page = new FakePage()
  let recorded = 0
  const throttle = { check: async () => ({ blocked: true, retryAfterMs: 120_000 }), record: async () => { recorded += 1 } }
  const events = await collect(transportFor(page, { throttle }).generate({ requestId: 'r9', sessionId: 's1', prompt: 'x' }))
  const error = events.find(event => event.type === 'error')
  assert.equal(error.code, CDP_CODES.RATE_LIMITED)
  assert.equal(error.afterSend, false)
  assert.equal(page.types.length, 0)
  assert.equal(recorded, 0)
})

test('a rate-limit notice on the page is recorded and reported', async () => {
  const page = new FakePage({ limited: true })
  let recorded = 0
  const throttle = { check: async () => ({ blocked: false }), record: async () => { recorded += 1 } }
  const events = await collect(transportFor(page, { throttle }).generate({ requestId: 'r10', sessionId: 's1', prompt: 'x' }))
  assert.equal(events.find(event => event.type === 'error').code, CDP_CODES.RATE_LIMITED)
  assert.equal(recorded, 1)
})

test('the cooldown ladder escalates and never shortens a running window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cwa-throttle-'))
  try {
    let now = 1_000_000
    const throttle = new Throttle({ path: join(dir, 'throttle.json'), now: () => now })
    const first = await throttle.record()
    assert.equal(first.hits, 1)
    assert.equal((await throttle.check()).blocked, true)
    now += 1000
    const second = await throttle.record()
    assert.equal(second.hits, 2)
    assert.ok(second.until >= first.until + 10 * 60 * 1000 - 1000)
    now += 61 * 60 * 1000
    const third = await throttle.record()
    assert.equal(third.hits, 1, 'an hour of quiet starts the ladder over')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the verdict follows the parent chain and stops at the latest question', () => {
  assert.deepEqual(judgeConversation(payloadFor({ state: 'done', text: 'a' })), { state: 'done', text: 'a' })
  assert.deepEqual(judgeConversation(payloadFor({ state: 'interrupted' })), { state: 'interrupted', text: '' })
  const running = judgeConversation(payloadFor({ state: 'running', text: 'partial' }))
  assert.equal(running.state, 'running')

  const thoughts = payloadFor({ state: 'done', text: 'answer' })
  thoughts.mapping.n2.message.content.content_type = 'thoughts'
  assert.deepEqual(judgeConversation(thoughts), { state: 'running', text: '' })

  const zeroWeight = payloadFor({ state: 'done', text: 'answer' })
  zeroWeight.mapping.n2.message.weight = 0
  assert.equal(judgeConversation(zeroWeight).state, 'running')

  // The newest node is a user message: never report an older assistant answer.
  const afterQuestion = payloadFor({ state: 'done', text: 'old answer' })
  afterQuestion.mapping.n3 = { id: 'n3', parent: 'n2', message: { author: { role: 'user' }, content: { parts: ['new question'] } } }
  afterQuestion.current_node = 'n3'
  assert.deepEqual(judgeConversation(afterQuestion), { state: 'running', text: '' })
})

test('only a managed /c/ URL yields a conversation id', () => {
  assert.equal(conversationIdFromUrl('https://chatgpt.com/c/abc-123'), 'abc-123')
  assert.equal(conversationIdFromUrl('https://chatgpt.com/c/abc-123/'), 'abc-123')
  assert.equal(conversationIdFromUrl('https://chatgpt.com/'), undefined)
  assert.equal(conversationIdFromUrl('https://chatgpt.com/g/g-123'), undefined)
  assert.equal(conversationIdFromUrl(undefined), undefined)
})

test('browser discovery is ordered and platform-aware', () => {
  const candidates = browserCandidates({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:/Users/x/AppData/Local', ProgramFiles: 'C:/Program Files', 'ProgramFiles(x86)': 'C:/Program Files (x86)' },
  })
  const normalized = candidates.map(path => path.replaceAll('\\', '/'))
  assert.ok(normalized.some(path => path.endsWith('Google/Chrome/Application/chrome.exe')))
  assert.ok(normalized.some(path => path.endsWith('Microsoft/Edge/Application/msedge.exe')))
  const found = findOnPath(['chrome'], { pathEnv: 'C:/one;C:/two', platform: 'win32', exists: path => path === 'C:\\two\\chrome.exe' || path === 'C:/two/chrome.exe' })
  assert.ok(found !== undefined)
})

test('DevToolsActivePort parsing rejects junk and launch args keep the profile isolated', () => {
  assert.deepEqual(parseDevToolsActivePort('9222\n/devtools/browser/abc'), { port: 9222, path: '/devtools/browser/abc' })
  assert.throws(() => parseDevToolsActivePort('not-a-port'), /usable port/)
  const args = launchArgs({ profileDir: 'C:/p', headless: true })
  assert.ok(args.includes('--remote-debugging-port=0'))
  assert.ok(args.includes('--user-data-dir=C:/p'))
  assert.ok(args.includes('--headless=new'))
})
