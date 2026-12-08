// Transport over a local bridge (an extension or a driver process owns the browser).
//
// Contract, versioned by `v1`:
//   POST {base}/v1/generate  {requestId, sessionId, conversationUrl?, prompt} -> {accepted: true}
//   GET  {base}/v1/events?requestId=<id>&after=<seq> -> {events: TransportEvent[], done: boolean}
//   POST {base}/v1/abort     {requestId} -> {aborted: true}
//   GET  {base}/v1/health    -> {ok: true, driver: "<name>", account?: "<label>"}
//
// The bridge reports itself; this file never touches a page, a cookie, or a token.

import { STAGE } from './transport.js'

const sleep = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

class BridgeError extends Error {
  constructor(message, code, afterSend = false) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.afterSend = afterSend
  }
}

export class BridgeTransport {
  #base
  #pollMs
  #timeoutMs
  #log
  calls = []

  constructor({ url, pollMs = 250, requestTimeoutMs = 15_000, log = () => {} }) {
    this.#base = String(url).replace(/\/$/, '')
    this.#pollMs = pollMs
    this.#timeoutMs = requestTimeoutMs
    this.#log = log
  }

  async health() {
    const response = await this.#fetch('GET', '/v1/health')
    return response
  }

  async *generate(request, signal) {
    this.calls.push({ requestId: request.requestId, sessionId: request.sessionId, conversationUrl: request.conversationUrl, prompt: request.prompt })
    let seq = 0
    let sent = false
    const next = event => ({ ...event, requestId: request.requestId, seq: seq++ })

    try {
      await this.#fetch('POST', '/v1/generate', {
        requestId: request.requestId,
        sessionId: request.sessionId,
        ...(request.conversationUrl === undefined ? {} : { conversationUrl: request.conversationUrl }),
        prompt: request.prompt,
      })
    } catch (error) {
      yield next({ type: 'error', code: error?.code ?? 'BRIDGE_UNREACHABLE', message: String(error?.message ?? error), afterSend: false })
      return
    }

    let after = 0
    while (true) {
      if (signal?.aborted === true) {
        yield next({ type: 'aborted' })
        return
      }
      let page
      try {
        page = await this.#fetch('GET', `/v1/events?requestId=${encodeURIComponent(request.requestId)}&after=${after}`)
      } catch (error) {
        yield next({
          type: 'error',
          code: error?.code ?? 'BRIDGE_POLL_FAILED',
          message: String(error?.message ?? error),
          afterSend: sent,
        })
        return
      }
      const events = Array.isArray(page?.events) ? page.events : []
      for (const event of events) {
        if (!Number.isSafeInteger(event?.seq) || event.seq < after) continue
        after = event.seq + 1
        if (event.type === 'state' && (event.stage === STAGE.SENT || event.stage === STAGE.GENERATING)) sent = true
        if (event.type === 'complete' || event.type === 'error' || event.type === 'aborted') sent ||= event.type !== 'aborted'
        yield { ...event, requestId: request.requestId }
        if (event.type === 'error') {
          // A bridge that reports an error after we already saw a stage past ready
          // is the uncertain case, whatever it claims.
          if (sent && event.afterSend !== true) yield { ...event, afterSend: true, seq: seq++ }
          return
        }
        if (event.type === 'complete' || event.type === 'aborted') return
      }
      if (page?.done === true) {
        yield next({ type: 'error', code: 'BRIDGE_ENDED_EARLY', message: 'bridge closed the turn without an outcome', afterSend: sent })
        return
      }
      await sleep(this.#pollMs)
    }
  }

  async abort(requestId) {
    try {
      await this.#fetch('POST', '/v1/abort', { requestId })
    } catch (error) {
      this.#log('warn', 'bridge abort failed', { requestId, error: String(error?.message ?? error) })
    }
  }

  async dispose() {}

  async #fetch(method, path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`bridge request timed out after ${this.#timeoutMs} ms`)), this.#timeoutMs)
    timer.unref?.()
    try {
      const response = await fetch(`${this.#base}${path}`, {
        method,
        ...(body === undefined ? {} : {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        signal: controller.signal,
      })
      if (!response.ok) throw new BridgeError(`bridge answered ${response.status} for ${path}`, 'BRIDGE_HTTP')
      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.includes('application/json')) return {}
      return await response.json()
    } catch (error) {
      if (error instanceof BridgeError) throw error
      if (controller.signal.aborted) throw new BridgeError(String(controller.signal.reason?.message ?? 'bridge request timed out'), 'BRIDGE_TIMEOUT')
      throw new BridgeError(`bridge is unreachable at ${this.#base}: ${String(error?.message ?? error)}`, 'BRIDGE_UNREACHABLE')
    } finally {
      clearTimeout(timer)
    }
  }
}
