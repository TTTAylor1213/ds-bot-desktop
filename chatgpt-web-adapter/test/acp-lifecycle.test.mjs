// End-to-end over a real child process and real stdio: initialize, two members with
// independent sessions, multi-turn continuation, the private-brief guard, internal
// calls, cancellation, and a restart that resumes the same conversation.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PRIVATE_BRIEF_FOOTER, PRIVATE_BRIEF_HEADER } from '../src/guard.js'

const BIN = fileURLToPath(new URL('../bin/chatgpt-web-acp.mjs', import.meta.url))

const FIXTURE = {
  turns: [
    { match: '问题A', echoPrompt: true },
    { match: '追问', echoPrompt: true },
    { match: '问题B', echoPrompt: true },
    { match: 'SLOW', delayMs: 30_000, reply: 'never' },
    { match: '[Bot team setup]', reply: 'this must never be consulted' },
  ],
}

function echoOf(text) {
  assert.ok(text.startsWith('echo:'), `expected an echoed answer, got: ${text.slice(0, 80)}`)
  return JSON.parse(text.slice('echo:'.length))
}

function startAdapter(env) {
  const child = spawn(process.execPath, [BIN], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const pending = new Map()
  const notices = []
  let nextId = 1
  let stderr = ''
  child.stderr.on('data', chunk => {
    stderr += String(chunk)
  })
  const reader = createInterface({ input: child.stdout })
  reader.on('line', line => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.method === 'session/update') {
      notices.push(message.params)
      return
    }
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    clearTimeout(waiter.timer)
    if (message.error !== undefined) waiter.reject(Object.assign(new Error(message.error.message), { rpc: message.error }))
    else waiter.resolve(message.result)
  })
  const client = {
    get stderr() {
      return stderr
    },
    request(method, params, timeoutMs = 15_000) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`timed out waiting for ${method}\n--- stderr ---\n${stderr}`))
        }, timeoutMs)
        pending.set(id, { resolve, reject, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    chunks(sessionId) {
      return notices
        .filter(entry => entry.sessionId === sessionId)
        .map(entry => entry.update?.content?.text ?? '')
        .filter(text => text !== '')
    },
    async close() {
      child.stdin.end()
      await once(child, 'exit')
    },
  }
  return client
}

test('the advisor adapter runs a full ACP lifecycle on the fixture transport', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cwa-e2e-'))
  const fixturePath = join(dir, 'fixture.json')
  writeFileSync(fixturePath, JSON.stringify(FIXTURE, null, 2))
  const env = {
    CWA_TRANSPORT: 'fixture',
    CWA_STATE_PATH: join(dir, 'state.json'),
    CWA_FIXTURE_PATH: fixturePath,
    CWA_LOG_LEVEL: 'warn',
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let client = startAdapter(env)
  t.after(async () => {
    await client.close().catch(() => {})
  })

  await t.test('initialize advertises no MCP servers and no image upload', async () => {
    const init = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'ds-bot-test' } })
    assert.equal(init.protocolVersion, 1)
    assert.equal(init.agentCapabilities.mcpCapabilities, undefined)
    assert.equal(init.agentCapabilities.promptCapabilities.image, false)
    assert.equal(init.agentInfo.name, 'chatgpt-web-adapter')
  })

  const a = await client.request('session/new', {
    cwd: dir,
    // DS Bot offers its team MCP servers to every local agent; they must be ignored.
    mcpServers: [{ name: 'dsbot-team', command: 'node', args: ['team-mcp.js'] }],
  })
  const b = await client.request('session/new', { cwd: dir, mcpServers: [] })
  assert.notEqual(a.sessionId, b.sessionId)

  await t.test('a private-chat brief is stripped before the consultation', async () => {
    const brief = [
      PRIVATE_BRIEF_HEADER,
      'User: 私聊里的秘密内容',
      'Assistant: 收到',
      PRIVATE_BRIEF_FOOTER,
    ].join('\n')
    const result = await client.request('session/prompt', {
      sessionId: a.sessionId,
      prompt: [{ type: 'text', text: `${brief}\n\n问题A：帮我翻译一下` }],
    })
    assert.equal(result.stopReason, 'end_turn')
    const chunks = client.chunks(a.sessionId)
    assert.equal(chunks.length, 1)
    const echoed = echoOf(chunks[0])
    assert.equal(echoed.conversationUrl, null, 'the first turn opens a conversation')
    assert.ok(!echoed.prompt.includes('私聊里的秘密内容'), 'the brief never left the adapter')
    assert.ok(echoed.prompt.includes('问题A'))
  })

  let firstConversation
  await t.test('a second turn continues the same conversation', async () => {
    const result = await client.request('session/prompt', {
      sessionId: a.sessionId,
      prompt: [{ type: 'text', text: '追问：再补一句' }],
    })
    assert.equal(result.stopReason, 'end_turn')
    const echoed = echoOf(client.chunks(a.sessionId).at(-1))
    assert.match(String(echoed.conversationUrl), /^https:\/\/chatgpt\.com\/c\//)
    firstConversation = echoed.conversationUrl
  })

  await t.test('the two members keep independent conversations', async () => {
    await client.request('session/prompt', { sessionId: b.sessionId, prompt: [{ type: 'text', text: '问题B：你好' }] })
    const firstEcho = echoOf(client.chunks(b.sessionId).at(-1))
    assert.equal(firstEcho.conversationUrl, null)
    await client.request('session/prompt', { sessionId: b.sessionId, prompt: [{ type: 'text', text: '追问：继续' }] })
    const secondEcho = echoOf(client.chunks(b.sessionId).at(-1))
    assert.notEqual(secondEcho.conversationUrl, firstConversation)
  })

  await t.test('the kickoff greeting is refused, not consulted', async () => {
    const result = await client.request('session/prompt', {
      sessionId: b.sessionId,
      prompt: [{ type: 'text', text: '[Bot team setup]\n你好，介绍一下自己' }],
    })
    assert.equal(result.stopReason, 'refusal')
    const last = client.chunks(b.sessionId).at(-1)
    assert.ok(!String(last).includes('must never be consulted'))
  })

  await t.test('the memory review is answered without a conversation', async () => {
    // One-off session, as localAgentAsk opens it: the host runs a review after every
    // turn, so this text arrives again and again.
    const review = await client.request('session/new', { cwd: dir, mcpServers: [] })
    const text = 'You keep the long-term memory of one Bot in DS Bot, an app where a team of AI Bots works for the user. After each turn of a conversation you read the new messages and decide what the Bot should still know.\n\nReply with one JSON object and nothing else: {"changes": […]}, with an empty list when nothing should change.\n\nThe Bot: 翻译官 chatgpt, Communication Liaison.'
    const result = await client.request('session/prompt', {
      sessionId: review.sessionId,
      prompt: [{ type: 'text', text }],
    })
    assert.equal(result.stopReason, 'end_turn')
    const chunks = client.chunks(review.sessionId)
    assert.equal(chunks.length, 1)
    assert.deepEqual(JSON.parse(chunks[0]), { changes: [] })
  })

  await t.test('cancel ends the turn and the session stays usable', async () => {
    const running = client.request('session/prompt', {
      sessionId: a.sessionId,
      prompt: [{ type: 'text', text: 'SLOW：想一想再答' }],
    })
    await new Promise(resolve => setTimeout(resolve, 150))
    client.notify('session/cancel', { sessionId: a.sessionId })
    const result = await running
    assert.equal(result.stopReason, 'cancelled')
  })

  await t.test('a turn queued behind another is cancelled before it is sent', async () => {
    const slow = client.request('session/prompt', {
      sessionId: a.sessionId,
      prompt: [{ type: 'text', text: 'SLOW：占住队列' }],
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const before = client.chunks(b.sessionId).length
    const queued = client.request('session/prompt', {
      sessionId: b.sessionId,
      prompt: [{ type: 'text', text: '问题B：排队中' }],
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    client.notify('session/cancel', { sessionId: b.sessionId })
    const result = await queued
    assert.equal(result.stopReason, 'cancelled')
    assert.equal(client.chunks(b.sessionId).length, before, 'a cancelled waiter never reaches the transport')
    client.notify('session/cancel', { sessionId: a.sessionId })
    assert.equal((await slow).stopReason, 'cancelled')
  })

  await t.test('a restart resumes the bound conversation by session id', async () => {
    await client.close()
    client = startAdapter(env)
    const init = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'ds-bot-test' } })
    assert.equal(init.protocolVersion, 1)
    const loaded = await client.request('session/load', { cwd: dir, mcpServers: [], sessionId: a.sessionId })
    assert.equal(loaded.sessionId, a.sessionId)
    const result = await client.request('session/prompt', { sessionId: a.sessionId, prompt: [{ type: 'text', text: '追问：重启之后' }] })
    assert.equal(result.stopReason, 'end_turn')
    const echoed = echoOf(client.chunks(a.sessionId).at(-1))
    assert.equal(echoed.conversationUrl, firstConversation, 'the resumed turn must not open a new conversation')
  })

  await t.test('an unknown session fails session/load instead of inventing one', async () => {
    await assert.rejects(
      client.request('session/load', { cwd: dir, mcpServers: [], sessionId: 'acp-does-not-exist' }),
      /no saved conversation/,
    )
  })
})
