// The hub and the extension route, without a browser: a test client speaks the
// same two endpoint families the real extension uses.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { ExtensionHub } from '../src/extension/hub.js'
import { BridgeTransport } from '../src/transport/bridge.js'
import { ExtensionTransport } from '../src/transport/extension.js'
import { render } from '../scripts/build-extension.mjs'
import { readFile } from 'node:fs/promises'

// fetch refuses a list of ports outright ("bad port"), and Windows hands out
// ephemeral ports upward from 1024, so port 0 can land on one of them.
const REFUSED_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080])

async function startHub(t, options = {}) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const hub = new ExtensionHub({ port: 0, log: () => {}, ...options })
    await hub.start()
    if (!REFUSED_PORTS.has(Number(new URL(hub.url).port))) {
      t.after(() => hub.stop())
      return hub
    }
    await hub.stop()
  }
  throw new Error('no port the test client can reach')
}

async function post(hub, path, body, headers = {}) {
  return await fetch(`${hub.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function get(hub, path, headers = {}) {
  const response = await fetch(`${hub.url}${path}`, { headers })
  return { status: response.status, body: await response.json() }
}

function testClient(hub, id = 'test-client') {
  return {
    id,
    async hello(tabUrl = 'https://chatgpt.com/c/test') {
      const response = await post(hub, '/ext/hello', { client: id, version: '0.0.0-test', tabUrl })
      return response.status
    },
    async next(wait = 1_000) {
      const response = await fetch(`${hub.url}/ext/next?client=${id}&wait=${wait}`)
      assert.equal(response.status, 200)
      return (await response.json()).command
    },
    async send(requestId, events) {
      const response = await post(hub, '/ext/events', { client: id, requestId, events })
      assert.equal(response.status, 200)
      return await response.json()
    },
  }
}

test('the hub reports no driver until an extension attaches', async t => {
  const hub = await startHub(t)
  const health = await get(hub, '/v1/health')
  assert.equal(health.body.ok, false)
  assert.equal(health.body.driver, 'chrome-extension')
  const status = await get(hub, '/ext/status')
  assert.equal(status.body.connected, false)
  assert.equal(status.body.client, null)

  const client = testClient(hub)
  assert.equal(await client.hello(), 200)
  const attached = await get(hub, '/v1/health')
  assert.equal(attached.body.ok, true)
  assert.equal(attached.body.account, 'https://chatgpt.com/c/test')
})

test('a turn waits in a long poll for the extension that attaches later', async t => {
  const hub = await startHub(t)
  const client = testClient(hub)
  await client.hello()

  const pending = client.next(2_000)
  await sleep(50)
  const accepted = await post(hub, '/v1/generate', { requestId: 'r1', sessionId: 's1', prompt: 'hello there' })
  assert.equal(accepted.status, 200)
  assert.deepEqual(await accepted.json(), { accepted: true })

  const command = await pending
  assert.equal(command.type, 'generate')
  assert.equal(command.requestId, 'r1')
  assert.equal(command.prompt, 'hello there')
  assert.equal(command.conversationUrl, undefined)
})

test('the extension decides when a turn is done and the adapter reads it in order', async t => {
  const hub = await startHub(t)
  const client = testClient(hub)
  await client.hello()

  const pending = client.next(2_000)
  await post(hub, '/v1/generate', { requestId: 'r2', sessionId: 's2', conversationUrl: 'https://chatgpt.com/c/abc', prompt: 'go' })
  await pending

  await client.send('r2', [{ type: 'state', stage: 'navigating' }, { type: 'state', stage: 'ready' }])
  await client.send('r2', [{ type: 'state', stage: 'sent' }, { type: 'complete', text: 'the answer' }])

  const page = await get(hub, '/v1/events?requestId=r2&after=0')
  assert.deepEqual(page.body.events.map(event => [event.seq, event.type]), [[0, 'state'], [1, 'state'], [2, 'state'], [3, 'complete']])
  assert.equal(page.body.done, true)

  const later = await get(hub, '/v1/events?requestId=r2&after=3')
  assert.deepEqual(later.body.events.map(event => event.type), ['complete'])
})

test('an abort travels to the extension as a command', async t => {
  const hub = await startHub(t)
  const client = testClient(hub)
  await client.hello()

  const pending = client.next(2_000)
  await post(hub, '/v1/generate', { requestId: 'r3', sessionId: 's3', prompt: 'go' })
  await pending

  const aborting = client.next(2_000)
  const response = await post(hub, '/v1/abort', { requestId: 'r3' })
  assert.deepEqual(await response.json(), { aborted: true })
  const command = await aborting
  assert.equal(command.type, 'abort')
  assert.equal(command.requestId, 'r3')
})

test('a web page may not drive the loopback port', async t => {
  const hub = await startHub(t)
  const refused = await fetch(`${hub.url}/v1/health`, { headers: { origin: 'https://evil.example' } })
  assert.equal(refused.status, 403)
  const extension = await fetch(`${hub.url}/v1/health`, { headers: { origin: 'chrome-extension://abcdefghijklmnop' } })
  assert.equal(extension.status, 200)
})

test('a turn nobody picks up fails before send', async t => {
  let clock = 1_000_000
  const hub = await startHub(t, { now: () => clock, sweepMs: 10 })
  await post(hub, '/v1/generate', { requestId: 'r4', sessionId: 's4', prompt: 'go' })
  clock += 70_000
  await sleep(80)
  const page = await get(hub, '/v1/events?requestId=r4&after=0')
  const last = page.body.events.at(-1)
  assert.equal(last.type, 'error')
  assert.equal(last.code, 'EXTENSION_GONE')
  assert.equal(last.afterSend, false)
  assert.equal(page.body.done, true)
})

test('an extension that vanishes after the send is the uncertain case', async t => {
  let clock = 1_000_000
  const hub = await startHub(t, { now: () => clock, sweepMs: 10 })
  const client = testClient(hub)
  await client.hello()

  const pending = client.next(1_000)
  await sleep(30)
  await post(hub, '/v1/generate', { requestId: 'r5', sessionId: 's5', prompt: 'go' })
  await pending
  await client.send('r5', [{ type: 'state', stage: 'sent' }])

  clock += 40_000
  await sleep(80)
  const page = await get(hub, '/v1/events?requestId=r5&after=0')
  const last = page.body.events.at(-1)
  assert.equal(last.code, 'EXTENSION_GONE')
  assert.equal(last.afterSend, true)
})

test('the bridge client drives a hub end to end', async t => {
  const hub = await startHub(t)
  const client = testClient(hub)
  await client.hello()
  const transport = new BridgeTransport({ url: hub.url, pollMs: 20, log: () => {} })

  const pump = (async () => {
    const command = await client.next(3_000)
    assert.equal(command.prompt, 'translate this')
    await client.send(command.requestId, [{ type: 'state', stage: 'navigating' }, { type: 'state', stage: 'ready' }])
    await client.send(command.requestId, [
      { type: 'state', stage: 'sent' },
      { type: 'state', stage: 'generating' },
      { type: 'session-ready', conversationUrl: 'https://chatgpt.com/c/new-one' },
      { type: 'complete', text: '译文在此' },
    ])
  })()

  const events = []
  for await (const event of transport.generate({ requestId: 'b1', sessionId: 's', prompt: 'translate this' })) events.push(event)
  await pump

  assert.deepEqual(events.map(event => event.type), ['state', 'state', 'state', 'state', 'session-ready', 'complete'])
  assert.equal(events.at(-1).text, '译文在此')
  assert.equal(events.find(event => event.type === 'session-ready').conversationUrl, 'https://chatgpt.com/c/new-one')
  assert.deepEqual(events.map(event => event.seq), [0, 1, 2, 3, 4, 5])
})

test('the extension transport hosts a hub and reports it as unreachable until one attaches', async t => {
  const transport = new ExtensionTransport({ port: 0, pollMs: 20, log: () => {} })
  t.after(() => transport.dispose())
  const health = await transport.health()
  assert.equal(typeof transport.hubUrl, 'string')
  assert.equal(health.ok, false)
  assert.equal(health.driver, 'chrome-extension')
})

test('only one adapter process may own the hub port', async t => {
  const first = await startHub(t)
  const second = new ExtensionHub({ port: first.port, log: () => {} })
  t.after(() => second.stop())
  await assert.rejects(second.start(), error => {
    assert.equal(error.code, 'HUB_PORT_TAKEN')
    assert.match(error.message, /only one may/)
    return true
  })
})

test('the generated extension page library matches its source', async () => {
  const generated = await readFile(new URL('../extension/page-lib.js', import.meta.url), 'utf8')
  assert.equal(generated, await render())
})
