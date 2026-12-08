// Offline transport: replays a scripted conversation and records what was sent.
// It is the fixture the first end-to-end checks run on, so a full ACP lifecycle can
// be exercised without a browser, an account, or the network.

import { appendFileSync } from 'node:fs'
import { STAGE } from './transport.js'

const DEFAULT_REPLY = 'fixture reply'

/** Script shape:
 * {
 *   "latencyMs": 0,
 *   "turns": [
 *     { "match": "substring in the prompt", "reply": "text", "fail": "error-before-send" },
 *     { "reply": "fallback for the next unmatched turn" }
 *   ]
 * }
 * `fail` is one of: error-before-send, error-after-send, aborted, timeout.
 * `echoPrompt: true` answers with what the transport received, so a test can prove
 * exactly what left the adapter.
 */
export class FixtureTransport {
  #script
  #log
  #auditPath
  #counter = 0
  /** Every generate() the adapter made, in order; tests read this. */
  calls = []
  aborts = []
  #pending = new Map()

  constructor({ script = {}, log = () => {}, auditPath } = {}) {
    this.#script = {
      latencyMs: Number.isFinite(script.latencyMs) ? script.latencyMs : 0,
      turns: Array.isArray(script.turns) ? script.turns : [],
    }
    this.#log = log
    // `auditPath` records exactly what the adapter handed to the transport, so an
    // out-of-process test can prove what did or did not leave the guard.
    this.#auditPath = typeof auditPath === 'string' && auditPath !== '' ? auditPath : undefined
  }

  #newConversationUrl() {
    this.#counter += 1
    return `https://chatgpt.com/c/fixture-${this.#counter}`
  }

  async *generate(request, signal) {
    const call = { requestId: request.requestId, sessionId: request.sessionId, conversationUrl: request.conversationUrl, prompt: request.prompt, attachments: request.attachments ?? [] }
    this.calls.push(call)
    if (this.#auditPath !== undefined) {
      try {
        appendFileSync(this.#auditPath, `${JSON.stringify(call)}\n`)
      } catch (error) {
        this.#log('warn', 'fixture audit write failed', { path: this.#auditPath, error: String(error?.message ?? error) })
      }
    }
    let seq = 0
    const next = event => ({ ...event, requestId: request.requestId, seq: seq++ })
    const turn = this.#takeTurn(request.prompt)
    const delay = turn?.delayMs === undefined ? this.#script.latencyMs : Number(turn.delayMs)
    const conversationUrl = request.conversationUrl ?? this.#newConversationUrl()

    const wait = async (ms) => {
      const timer = ms > 0
        ? new Promise(resolve => {
            const handle = setTimeout(resolve, ms)
            handle.unref?.()
          })
        : Promise.resolve()
      // abort() wakes the wait even if the signal listener has not run yet.
      const gate = new Promise(resolve => this.#pending.set(request.requestId, resolve))
      try {
        await Promise.race([timer, gate])
      } finally {
        this.#pending.delete(request.requestId)
      }
    }

    yield next({ type: 'state', stage: STAGE.NAVIGATING })
    if (signal?.aborted === true) {
      yield next({ type: 'aborted' })
      return
    }
    if (request.conversationUrl === undefined) {
      yield next({ type: 'session-ready', conversationUrl })
    }
    if (turn?.fail === 'error-before-send') {
      yield next({ type: 'error', code: 'FIXTURE_BEFORE_SEND', message: 'fixture refused before sending', afterSend: false })
      return
    }
    yield next({ type: 'state', stage: STAGE.READY })
    yield next({ type: 'state', stage: STAGE.SENT })
    yield next({ type: 'state', stage: STAGE.GENERATING })

    const aborted = new Promise(resolve => {
      if (signal === undefined) return
      signal.addEventListener('abort', () => resolve('aborted'), { once: true })
    })
    const outcome = await Promise.race([wait(delay).then(() => 'done'), aborted])

    if (outcome === 'aborted' || signal?.aborted === true) {
      this.#log('info', 'fixture turn aborted', { requestId: request.requestId })
      yield next({ type: 'aborted' })
      return
    }
    if (turn?.fail === 'error-after-send') {
      yield next({ type: 'error', code: 'FIXTURE_AFTER_SEND', message: 'fixture failed after sending', afterSend: true })
      return
    }
    if (turn?.fail === 'timeout') {
      yield next({ type: 'error', code: 'FIXTURE_TIMEOUT', message: 'fixture timed out waiting for the end of the turn', afterSend: true })
      return
    }
    const reply = typeof turn?.reply === 'string' ? turn.reply : DEFAULT_REPLY
    const text = turn?.echoPrompt === true
      ? `echo:${JSON.stringify({ conversationUrl: request.conversationUrl ?? null, prompt: request.prompt })}`
      : reply
    yield next({ type: 'complete', text })
  }

  async abort(requestId) {
    this.aborts.push(requestId)
    const resolve = this.#pending.get(requestId)
    if (resolve !== undefined) resolve()
  }

  async dispose() {
    this.#pending.clear()
  }

  #takeTurn(prompt) {
    const turns = this.#script.turns
    if (turns.length === 0) return undefined
    const hit = turns.find(turn => typeof turn?.match === 'string' && turn.match !== '' && prompt.includes(turn.match))
    if (hit !== undefined) return hit
    // Unmatched: consume the next unmarked turn once, so a script that lists whole
    // answers in order still works for a test that never writes `match`.
    const index = turns.findIndex(turn => turn?.match === undefined || turn.match === '')
    if (index === -1) return undefined
    return turns[index]
  }
}
