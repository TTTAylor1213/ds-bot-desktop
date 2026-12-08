// The ACP agent surface: sessions, the one-at-a-time consultation queue, the
// outbound guard, and the mapping to a real conversation.
//
// It deliberately knows nothing about DS Bot. Everything DS Bot needs from a local
// agent (member identity, per-group sessions, @mentions, approvals, memory) is
// already supplied by the host; this class only answers `session/prompt` turns.

import { randomUUID } from 'node:crypto'
import { inspectPrompt } from './guard.js'
import { SerialQueue } from './queue.js'
import { SESSION_STATUS } from './sessions.js'
import { validateEvent } from './transport/transport.js'

export const ADAPTER_NAME = 'chatgpt-web-adapter'
export const ADAPTER_VERSION = '0.1.0'

export class AdapterError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'AdapterError'
    this.code = code
    this.data = data
  }
}

const STOP = Object.freeze({
  END: 'end_turn',
  CANCELLED: 'cancelled',
  REFUSAL: 'refusal',
})

function textOfBlocks(blocks) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (typeof block?.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.join('\n\n')
}

function abortError(reason) {
  return Object.assign(new Error(String(reason ?? 'cancelled')), { code: 'CANCELLED' })
}

export class AdvisorAgent {
  #transport
  #store
  #queue
  #guard
  #log
  #streaming
  #turnTimeoutMs
  /** @type {Map<string, {id: string, cwd?: string, status: string, conversationUrl?: string, activeTurn?: object}>} */
  #sessions = new Map()

  constructor({
    transport,
    store,
    queue = new SerialQueue(),
    guard = {},
    log = () => {},
    streaming = false,
    turnTimeoutMs = 180_000,
  }) {
    if (transport === undefined) throw new TypeError('AdvisorAgent needs a transport')
    if (store === undefined) throw new TypeError('AdvisorAgent needs a session store')
    this.#transport = transport
    this.#store = store
    this.#queue = queue
    this.#guard = guard
    this.#log = log
    this.#streaming = streaming
    this.#turnTimeoutMs = turnTimeoutMs
  }

  initialize() {
    return {
      protocolVersion: 1,
      // No mcpCapabilities: this agent connects to no MCP server. DS Bot probes
      // once, and session/new accepts and ignores whatever it offers.
      agentCapabilities: {
        // Images need an upload path the first version does not have; claiming them
        // would silently drop the user's screenshots.
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {} },
      },
      agentInfo: { name: ADAPTER_NAME, version: ADAPTER_VERSION },
    }
  }

  async newSession(params = {}) {
    const sessionId = `acp-${randomUUID()}`
    const session = {
      id: sessionId,
      cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
      status: SESSION_STATUS.READY,
    }
    this.#sessions.set(sessionId, session)
    await this.#store.upsert(sessionId, {
      cwd: session.cwd,
      status: SESSION_STATUS.READY,
      createdAt: new Date().toISOString(),
    })
    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
      // Accepted and ignored on purpose: DS Bot hands its team MCP servers to every
      // local agent, but this one must not connect them (a lookalike of DS Bot's own
      // tools inside a third-party chat is exactly the leak this avoids).
      this.#log('info', 'mcp servers ignored', { sessionId, offered: params.mcpServers.length })
    }
    this.#log('info', 'session opened', { sessionId })
    return { sessionId }
  }

  async loadSession(params = {}) {
    const sessionId = params.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new AdapterError('session/load needs a sessionId', 'INVALID_PARAMS')
    }
    const known = this.#sessions.get(sessionId) ?? await this.#restore(sessionId)
    if (known === undefined) {
      // DS Bot falls back to session/new on anything but an auth/timeout failure.
      throw new AdapterError(`no saved conversation for ${sessionId}`, 'SESSION_UNKNOWN', { sessionId })
    }
    known.cwd = typeof params.cwd === 'string' ? params.cwd : known.cwd
    this.#log('info', 'session resumed', { sessionId, bound: known.conversationUrl !== undefined })
    return { sessionId }
  }

  async closeSession(params = {}) {
    const sessionId = params.sessionId
    const session = sessionId === undefined ? undefined : this.#sessions.get(sessionId)
    if (session !== undefined) {
      session.activeTurn?.controller.abort(abortError('session closed'))
      this.#sessions.delete(sessionId)
    }
    return {}
  }

  async cancel(params = {}) {
    const sessionId = params.sessionId
    const session = sessionId === undefined ? undefined : this.#sessions.get(sessionId)
    const turn = session?.activeTurn
    if (turn === undefined) return
    turn.cancelled = true
    turn.controller.abort(abortError('cancelled by the client'))
    await this.#transport.abort(turn.requestId).catch(() => {})
    this.#log('info', 'turn cancelled', { sessionId, requestId: turn.requestId })
  }

  /**
   * One consultation. `emit` receives { text } once, for the authoritative answer.
   * Returns an ACP stop reason.
   */
  async prompt(params = {}, { emit } = {}) {
    const sessionId = params.sessionId
    const session = await this.#sessionFor(sessionId)
    const blocks = Array.isArray(params.prompt) ? params.prompt : []
    const raw = textOfBlocks(params.prompt)
    // Only types and sizes, never the text: this is what answers "did the document
    // arrive as text, or did it not arrive at all".
    this.#log('info', 'prompt received', {
      sessionId,
      blocks: blocks.map(block => (typeof block?.type === 'string' ? block.type : 'unknown')),
      chars: raw.length,
    })
    const verdict = inspectPrompt(raw, this.#guard)

    if (verdict.stripped) {
      this.#log('warn', 'private-chat brief stripped before consulting', {
        sessionId,
        originalChars: raw.length,
        sentChars: verdict.text.length,
      })
    }
    if (verdict.internal) {
      // Kickoff greetings, the context steward's decision, the memory review: DS Bot
      // housekeeping. Consulting would spend the account's next message on text the
      // user never asked for, and would open a conversation for it.
      if (verdict.reply !== undefined) {
        // A memory review takes a JSON answer, so "nothing changed" settles it: the
        // host advances its cursor instead of retrying for the rest of the session.
        this.#log('info', 'internal call answered inside the adapter', {
          sessionId,
          kind: verdict.kind,
          chars: verdict.reply.length,
        })
        emit?.({ text: verdict.reply })
        return { stopReason: STOP.END }
      }
      this.#log('info', 'internal prompt not consulted', { sessionId, reason: verdict.reason })
      return { stopReason: STOP.REFUSAL }
    }

    // The turn exists before it holds the queue slot, so a cancel that arrives while
    // it waits behind another conversation still ends it instead of letting it run.
    const turn = {
      requestId: `req-${randomUUID()}`,
      cancelled: false,
      controller: new AbortController(),
    }
    session.activeTurn = turn
    const timer = this.#turnTimeoutMs > 0
      ? setTimeout(() => {
          turn.timedOut = true
          turn.controller.abort(abortError(`turn exceeded ${this.#turnTimeoutMs} ms`))
        }, this.#turnTimeoutMs)
      : undefined
    timer?.unref?.()

    let release
    try {
      release = await this.#queue.acquire(turn.controller.signal)
    } catch (error) {
      clearTimeout(timer)
      if (session.activeTurn === turn) session.activeTurn = undefined
      if (turn.cancelled || turn.timedOut) return { stopReason: STOP.CANCELLED }
      throw error
    }

    let finalText
    let failure
    let aborted = false
    this.#log('info', 'consultation started', {
      sessionId,
      requestId: turn.requestId,
      conversation: session.conversationUrl ?? 'new',
    })
    try {
      const stream = this.#transport.generate({
        requestId: turn.requestId,
        sessionId,
        ...(session.conversationUrl === undefined ? {} : { conversationUrl: session.conversationUrl }),
        prompt: verdict.text,
        ...(verdict.attachments === undefined ? {} : { attachments: verdict.attachments }),
      }, turn.controller.signal)

      for await (const raw of stream) {
        const event = validateEvent(raw)
        if (event.type === 'session-ready') {
          session.conversationUrl = event.conversationUrl
          await this.#store.upsert(sessionId, {
            conversationUrl: event.conversationUrl,
            status: SESSION_STATUS.READY,
          })
          continue
        }
        if (event.type === 'delta') {
          if (this.#streaming) emit?.({ text: event.text })
          continue
        }
        if (event.type === 'complete') {
          finalText = event.text
          continue
        }
        if (event.type === 'aborted') {
          aborted = true
          continue
        }
        if (event.type === 'error') {
          failure = event
          continue
        }
      }
    } catch (error) {
      if (turn.cancelled || turn.timedOut) {
        aborted = true
      } else {
        failure = {
          code: error?.code ?? 'TRANSPORT_THREW',
          message: String(error?.message ?? error),
          afterSend: true,
        }
      }
    } finally {
      clearTimeout(timer)
      if (session.activeTurn === turn) session.activeTurn = undefined
      release()
    }

    if (turn.cancelled || aborted || turn.timedOut) {
      // A cancelled turn leaves the binding usable: the conversation itself is fine,
      // the user simply stopped this answer, and the next turn continues in it.
      this.#log('info', turn.timedOut ? 'turn timed out' : 'turn aborted', { sessionId, requestId: turn.requestId })
      return { stopReason: STOP.CANCELLED }
    }

    if (failure !== undefined) {
      if (failure.afterSend === true) {
        // Dispatched but unresolved: never resend, and record that the conversation
        // may now hold a turn we cannot account for.
        await this.#store.upsert(sessionId, { status: SESSION_STATUS.UNCERTAIN })
        session.status = SESSION_STATUS.UNCERTAIN
      }
      throw new AdapterError(
        `consultation failed (${failure.code}): ${failure.message}`,
        failure.afterSend === true ? 'CONSULTATION_UNCERTAIN' : 'CONSULTATION_FAILED',
        { code: failure.code, afterSend: failure.afterSend === true },
      )
    }

    if (typeof finalText !== 'string' || finalText.trim() === '') {
      await this.#store.upsert(sessionId, { status: SESSION_STATUS.UNCERTAIN })
      throw new AdapterError('consultation finished without an answer', 'EMPTY_ANSWER', { sessionId })
    }
    if (session.conversationUrl === undefined) {
      throw new AdapterError('answer arrived without a conversation binding', 'CONVERSATION_MISSING', { sessionId })
    }

    await this.#store.upsert(sessionId, {
      status: SESSION_STATUS.READY,
      conversationUrl: session.conversationUrl,
      lastTurnAt: new Date().toISOString(),
      lastAnswerChars: finalText.length,
    })
    session.status = SESSION_STATUS.READY
    emit?.({ text: finalText })
    this.#log('info', 'consultation answered', { sessionId, requestId: turn.requestId, chars: finalText.length })
    return { stopReason: STOP.END }
  }

  async status() {
    return {
      queue: { busy: this.#queue.busy, waiting: this.#queue.depth },
      sessions: [...this.#sessions.values()].map(session => ({
        id: session.id,
        bound: session.conversationUrl !== undefined,
        status: session.status,
        busy: session.activeTurn !== undefined,
      })),
    }
  }

  async dispose() {
    for (const session of this.#sessions.values()) session.activeTurn?.controller.abort(abortError('adapter disposed'))
    this.#sessions.clear()
    await this.#transport.dispose().catch(() => {})
  }

  #sessionFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return Promise.reject(new AdapterError('session/prompt needs a sessionId', 'INVALID_PARAMS'))
    }
    const known = this.#sessions.get(sessionId)
    if (known !== undefined) return Promise.resolve(known)
    // A prompt after a resume the host never sent through session/load still works
    // when the store knows the conversation.
    return this.#restore(sessionId).then(restored => {
      if (restored !== undefined) return restored
      throw new AdapterError(`unknown session: ${sessionId}`, 'SESSION_UNKNOWN', { sessionId })
    })
  }

  async #restore(sessionId) {
    const saved = await this.#store.get(sessionId).catch(() => undefined)
    if (saved === undefined) return undefined
    const session = {
      id: sessionId,
      cwd: saved.cwd,
      status: saved.status ?? SESSION_STATUS.READY,
      conversationUrl: saved.conversationUrl,
    }
    this.#sessions.set(sessionId, session)
    return session
  }
}
