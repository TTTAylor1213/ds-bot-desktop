// The hub the adapter hosts, so a browser extension can attach to it.
//
// Why this direction: an extension cannot listen on a socket, but the adapter is a
// normal process. So the adapter owns the loopback server and the extension polls
// it. The server speaks the same `v1` contract as `bridge.js`, which lets the
// adapter drive it with the already-tested BridgeTransport and lets any other
// driver attach without a second protocol.
//
//   adapter  --(v1, as a client)-->  this hub  <--(ext, long-poll)--  extension
//
// Two endpoint families, deliberately separate:
//   /v1/*   the turn contract (`bridge.js` documents it)
//   /ext/*  what the extension does: hello, next, events, bye
// Requests from a web page are refused: a loopback control port must not be
// drivable by whatever tab is open, so only `chrome-extension://` origins pass.

import { createServer } from 'node:http'

const TURN_TTL_MS = 10 * 60 * 1000
const CLIENT_STALE_MS = 25_000
const COMMAND_TTL_MS = 60_000
const TERMINAL = new Set(['complete', 'error', 'aborted'])

function readJson(request) {
  return new Promise(resolve => {
    let body = ''
    request.on('data', chunk => {
      body = `${body}${String(chunk)}`.slice(0, 1_000_000)
    })
    request.on('end', () => {
      try {
        resolve(body === '' ? {} : JSON.parse(body))
      } catch {
        resolve({})
      }
    })
  })
}

function send(response, status, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  response.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
  })
  response.end(payload)
}

export class ExtensionHub {
  #host
  #port
  #log
  #now
  #sweepMs
  #server
  #clients = new Map()
  #turns = new Map()
  #queue = []
  #waiters = []
  #sweeper

  constructor({ port = 8791, host = '127.0.0.1', log = () => {}, now = () => Date.now(), sweepMs = 5_000 } = {}) {
    this.#host = host
    this.#port = port
    this.#log = log
    this.#now = now
    this.#sweepMs = sweepMs
  }

  get url() {
    const address = this.#server?.address()
    const port = typeof address === 'object' && address !== null ? address.port : this.#port
    return `http://${this.#host}:${port}`
  }

  get port() {
    const address = this.#server?.address()
    return typeof address === 'object' && address !== null ? address.port : this.#port
  }

  async start() {
    if (this.#server !== undefined) return { url: this.url, port: this.port }
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch(error => {
        this.#log('warn', 'hub request failed', { url: request.url, error: String(error?.message ?? error) })
        try {
          send(response, 500, { error: 'hub failure' })
        } catch {}
      })
    })
    await new Promise((resolve, reject) => {
      const onError = error => {
        this.#server.off('error', onError)
        if (error?.code === 'EADDRINUSE') {
          reject(Object.assign(
            new Error(`port ${this.#port} is already taken: another adapter process owns the hub, and only one may (point both adviser Bots at the same custom agent)`),
            { code: 'HUB_PORT_TAKEN' },
          ))
          return
        }
        reject(error)
      }
      this.#server.once('error', onError)
      this.#server.listen(this.#port, this.#host, () => {
        this.#server.off('error', onError)
        resolve()
      })
    })
    this.#sweeper = setInterval(() => this.#sweep(), this.#sweepMs)
    this.#sweeper.unref?.()
    this.#log('info', 'extension hub listening', { url: this.url })
    return { url: this.url, port: this.port }
  }

  async stop() {
    clearInterval(this.#sweeper)
    this.#sweeper = undefined
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve({ command: null })
    }
    await new Promise(resolve => {
      if (this.#server === undefined) return resolve(undefined)
      this.#server.close(() => resolve(undefined))
      this.#server = undefined
    })
  }

  /** The newest attached driver, or undefined. */
  #driver() {
    let newest
    for (const client of this.#clients.values()) {
      if (client.polling === true || this.#now() - client.lastSeen <= CLIENT_STALE_MS) {
        if (newest === undefined || client.lastSeen > newest.lastSeen) newest = client
      }
    }
    return newest
  }

  #enqueue(command) {
    const waiter = this.#waiters.shift()
    command.at = this.#now()
    if (waiter === undefined) {
      this.#queue.push(command)
      return
    }
    clearTimeout(waiter.timer)
    this.#markDelivered(command)
    waiter.resolve({ command })
  }

  #take() {
    return this.#queue.shift()
  }

  #eventsFor(requestId) {
    return this.#turns.get(requestId)?.events ?? []
  }

  #push(requestId, event) {
    const turn = this.#turns.get(requestId)
    if (turn === undefined) return
    const withSeq = { ...event, seq: turn.events.length }
    turn.events.push(withSeq)
    if (TERMINAL.has(withSeq.type)) turn.done = true
  }

  #sweep() {
    const now = this.#now()
    for (const [requestId, turn] of this.#turns) {
      if (now - turn.createdAt > TURN_TTL_MS) {
        this.#turns.delete(requestId)
        continue
      }
      if (turn.done === true) continue
      const typing = turn.events.some(event => event.type === 'state' && (event.stage === 'sent' || event.stage === 'generating'))
      if (now - turn.createdAt > COMMAND_TTL_MS && turn.delivered !== true) {
        this.#push(requestId, { type: 'error', code: 'EXTENSION_GONE', message: 'no browser extension picked up this turn', afterSend: false })
        continue
      }
      if (turn.delivered === true && typing && this.#driver() === undefined) {
        this.#push(requestId, { type: 'error', code: 'EXTENSION_GONE', message: 'the browser extension stopped answering mid-turn', afterSend: true })
        continue
      }
      if (turn.delivered === true && turn.events.length === 0 && now - turn.deliveredAt > COMMAND_TTL_MS) {
        this.#push(requestId, { type: 'error', code: 'EXTENSION_GONE', message: 'the browser extension accepted the turn but never reported', afterSend: false })
      }
    }
  }

  async #handle(request, response) {
    const origin = request.headers.origin
    if (typeof origin === 'string' && origin !== '' && !origin.startsWith('chrome-extension://')) {
      return send(response, 403, { error: 'only a browser extension may drive this port' })
    }
    const url = new URL(request.url, `http://${this.#host}`)
    const path = url.pathname

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': typeof origin === 'string' ? origin : '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      })
      return response.end()
    }

    if (path === '/' && request.method === 'GET') {
      return send(response, 200, statusPage(this.#status()))
    }
    if (path === '/ext/status' && request.method === 'GET') {
      return send(response, 200, this.#status())
    }
    if (path === '/ext/hello' && request.method === 'POST') {
      const body = await readJson(request)
      const id = String(body.client ?? '')
      if (id === '') return send(response, 400, { error: 'client id required' })
      this.#clients.set(id, { id, version: String(body.version ?? ''), tabUrl: String(body.tabUrl ?? ''), lastSeen: this.#now(), polling: false })
      this.#log('info', 'extension attached', { client: id, version: String(body.version ?? ''), tabUrl: String(body.tabUrl ?? '') })
      return send(response, 200, { ok: true, port: this.port })
    }
    if (path === '/ext/next' && request.method === 'GET') {
      const id = url.searchParams.get('client') ?? ''
      const wait = Math.min(Math.max(Number.parseInt(url.searchParams.get('wait') ?? '20000', 10) || 20_000, 1000), 60_000)
      const client = this.#clients.get(id)
      if (client === undefined) return send(response, 404, { error: 'call /ext/hello first' })
      client.lastSeen = this.#now()
      const queued = this.#take()
      if (queued !== undefined) {
        this.#markDelivered(queued)
        return send(response, 200, { command: queued })
      }
      await new Promise(resolve => {
        const waiter = { clientId: id, resolve: value => resolve(value), timer: undefined }
        waiter.timer = setTimeout(() => {
          const at = this.#waiters.indexOf(waiter)
          if (at !== -1) this.#waiters.splice(at, 1)
          resolve({ command: null })
        }, wait)
        waiter.timer.unref?.()
        client.polling = true
        this.#waiters.push(waiter)
        const finish = () => {
          client.polling = false
          client.lastSeen = this.#now()
        }
        request.on('close', finish)
      }).then(value => {
        client.polling = false
        client.lastSeen = this.#now()
        if (response.writableEnded) return
        send(response, 200, value)
      })
      return
    }
    if (path === '/ext/events' && request.method === 'POST') {
      const body = await readJson(request)
      const client = this.#clients.get(String(body.client ?? ''))
      if (client !== undefined) client.lastSeen = this.#now()
      const requestId = String(body.requestId ?? '')
      if (!this.#turns.has(requestId)) return send(response, 404, { error: 'unknown turn' })
      const events = Array.isArray(body.events) ? body.events : [body.events].filter(value => value !== undefined)
      for (const event of events) {
        if (event === null || typeof event !== 'object') continue
        this.#push(requestId, event)
      }
      return send(response, 200, { ok: true, count: events.length })
    }
    if (path === '/ext/bye' && request.method === 'POST') {
      const body = await readJson(request)
      this.#clients.delete(String(body.client ?? ''))
      return send(response, 200, { ok: true })
    }

    if (path === '/v1/health' && request.method === 'GET') {
      const driver = this.#driver()
      return send(response, 200, {
        ok: driver !== undefined,
        driver: 'chrome-extension',
        ...(driver === undefined ? {} : { account: driver.tabUrl, version: driver.version }),
      })
    }
    if (path === '/v1/generate' && request.method === 'POST') {
      const body = await readJson(request)
      const requestId = String(body.requestId ?? '')
      if (requestId === '') return send(response, 400, { error: 'requestId required' })
      this.#turns.set(requestId, { requestId, createdAt: this.#now(), events: [], done: false, delivered: false })
      this.#enqueue({
        type: 'generate',
        requestId,
        sessionId: String(body.sessionId ?? ''),
        prompt: String(body.prompt ?? ''),
        ...(typeof body.conversationUrl === 'string' ? { conversationUrl: body.conversationUrl } : {}),
      })
      return send(response, 200, { accepted: true })
    }
    if (path === '/v1/events' && request.method === 'GET') {
      const requestId = url.searchParams.get('requestId') ?? ''
      const after = Number.parseInt(url.searchParams.get('after') ?? '0', 10) || 0
      const turn = this.#turns.get(requestId)
      if (turn === undefined) return send(response, 200, { events: [], done: true })
      return send(response, 200, { events: turn.events.filter(event => event.seq >= after), done: turn.done })
    }
    if (path === '/v1/abort' && request.method === 'POST') {
      const body = await readJson(request)
      const requestId = String(body.requestId ?? '')
      if (this.#turns.has(requestId)) this.#enqueue({ type: 'abort', requestId })
      return send(response, 200, { aborted: true })
    }
    return send(response, 404, { error: `unknown path: ${path}` })
  }

  #markDelivered(command) {
    command.delivered = true
    if (command.type !== 'generate') return
    const turn = this.#turns.get(command.requestId)
    if (turn !== undefined) {
      turn.delivered = true
      turn.deliveredAt = this.#now()
    }
  }

  #status() {
    const driver = this.#driver()
    return {
      ok: true,
      adapter: 'chatgpt-web-adapter',
      port: this.port,
      connected: driver !== undefined,
      client: driver === undefined ? null : { id: driver.id, version: driver.version, tabUrl: driver.tabUrl, lastSeenMsAgo: this.#now() - driver.lastSeen },
      queued: this.#queue.length,
      turns: [...this.#turns.values()].map(turn => ({ requestId: turn.requestId, events: turn.events.length, done: turn.done })),
    }
  }
}

function statusPage(status) {
  const connection = status.connected ? 'connected' : 'waiting for the extension'
  return `<!doctype html><html><head><meta charset="utf-8"><title>chatgpt-web-adapter hub</title>
<style>
body{font:14px/1.6 system-ui,sans-serif;margin:32px;max-width:52rem;color:#1a1a1a}
code{background:#f3f3f3;padding:2px 5px;border-radius:3px}
h1{font-size:18px}
dl{display:grid;grid-template-columns:14rem 1fr;gap:4px 12px}
dt{color:#666}
</style></head><body>
<h1>chatgpt-web-adapter hub</h1>
<p><strong>${connection}</strong></p>
<dl>
<dt>port</dt><dd><code>${status.port}</code></dd>
<dt>extension</dt><dd>${status.client === null ? '—' : `${escapeHtml(status.client.id)} (v${escapeHtml(status.client.version)})`}</dd>
<dt>tab</dt><dd>${status.client === null ? '—' : escapeHtml(status.client.tabUrl)}</dd>
<dt>last seen</dt><dd>${status.client === null ? '—' : `${Math.round(status.client.lastSeenMsAgo / 1000)}s ago`}</dd>
<dt>queued commands</dt><dd>${status.queued}</dd>
<dt>turns</dt><dd>${status.turns.length}</dd>
</dl>
<p>The browser extension polls this port. Open <code>chatgpt.com</code> in that browser and it will attach automatically.</p>
</body></html>`
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character])
}
