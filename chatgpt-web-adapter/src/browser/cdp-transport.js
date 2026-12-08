// The CDP transport: drive the adapter's own Chromium through a real conversation.
//
// Invariants, in the order they matter:
//   1. The prompt is typed and verified before the send button is clicked, and the
//      click happens at most once. After that the turn is "submitted" for good.
//   2. Completion comes from the conversation record (`end_turn`), never from a DOM
//      guess. A rendered snapshot is not an append-only stream.
//   3. A cancelled turn asks the page to stop once and reports `aborted`; it never
//      turns into a second answer.
//   4. Reaching chatgpt.com without a session stops before typing, so a first run
//      can ask the user to log in instead of posting into the void.

import { setTimeout as sleep } from 'node:timers/promises'
import { conversationIdFromUrl, judgeConversation } from './chatgpt-page.js'
import { STAGE } from '../transport/transport.js'

export const CDP_CODES = Object.freeze({
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  CONVERSATION_UNAVAILABLE: 'CONVERSATION_UNAVAILABLE',
  CHALLENGE: 'CHALLENGE',
  PAGE_TIMEOUT: 'PAGE_TIMEOUT',
  COMPOSER_REJECTED: 'COMPOSER_REJECTED',
  SEND_FAILED: 'SEND_FAILED',
  SEND_UNCERTAIN: 'SEND_UNCERTAIN',
  RATE_LIMITED: 'RATE_LIMITED',
  INCOMPLETE: 'INCOMPLETE',
  MAX_TOKENS: 'MAX_TOKENS',
  BROWSER: 'BROWSER',
})

const ABORTABLE = Symbol('abortable-sleep')

function abortableSleep(ms, signal) {
  if (signal?.aborted === true) return Promise.resolve(ABORTABLE)
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(handle)
      resolve(ABORTABLE)
    }
    const handle = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(undefined)
    }, ms)
    handle.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class CdpTransport {
  #getPage
  #closePage
  #log
  #pollMs
  #throttle
  #running = new Map()
  #page

  constructor({
    getPage,
    closePage = async () => {},
    log = () => {},
    pollMs = 2000,
    throttle,
  }) {
    if (typeof getPage !== 'function') throw new TypeError('CdpTransport needs getPage()')
    this.#getPage = getPage
    this.#closePage = closePage
    this.#log = log
    this.#pollMs = Math.max(50, pollMs)
    this.#throttle = throttle
  }

  async health() {
    try {
      const page = await this.#pageFor()
      return { ok: true, ...(await page.snapshot()) }
    } catch (error) {
      return { ok: false, code: error?.code ?? CDP_CODES.BROWSER, message: String(error?.message ?? error) }
    }
  }

  async *generate(request, signal) {
    let seq = 0
    const next = event => ({ ...event, requestId: request.requestId, seq: seq++ })
    const fail = (code, message, afterSend) => next({ type: 'error', code, message, afterSend })

    const page = await this.#pageFor()
    const turn = { page, cancelled: false }
    this.#running.set(request.requestId, turn)

    try {
      yield next({ type: 'state', stage: STAGE.NAVIGATING })
      try {
        await page.navigate(request.conversationUrl ?? 'https://chatgpt.com/')
      } catch (error) {
        yield fail(CDP_CODES.BROWSER, `navigation failed: ${String(error?.message ?? error)}`, false)
        return
      }

      const deadline = Date.now() + 45_000
      let sawChallenge = false
      let ready
      while (Date.now() < deadline) {
        if (signal?.aborted === true) break
        const snapshot = await page.snapshot().catch(() => undefined)
        if (snapshot !== undefined) {
          if (snapshot.hasComposer || snapshot.login || snapshot.limited) {
            ready = snapshot
            break
          }
          if (snapshot.challenge) sawChallenge = true
        }
        if ((await abortableSleep(250, signal)) === ABORTABLE) break
      }
      if (ready === undefined) {
        yield sawChallenge
          ? fail(CDP_CODES.CHALLENGE, 'chatgpt.com is showing a browser challenge; open the adapter browser once and pass it', false)
          : fail(CDP_CODES.PAGE_TIMEOUT, 'the page never showed a composer or a login form', false)
        return
      }
      if (ready.login) {
        yield fail(CDP_CODES.LOGIN_REQUIRED, 'chatgpt.com shows a login form; sign in in the adapter browser once, then retry', false)
        return
      }
      if (ready.limited) {
        await this.#throttle?.record().catch(() => {})
        yield fail(CDP_CODES.RATE_LIMITED, 'the account is rate limited; the next attempt waits for the cooldown', false)
        return
      }
      if (ready.unavailable === true) {
        yield fail(CDP_CODES.CONVERSATION_UNAVAILABLE, 'chatgpt.com could not load this conversation; the id is stale or was never a real one', false)
        return
      }
      const gate = await this.#throttle?.check().catch(() => undefined)
      if (gate?.blocked === true) {
        yield fail(CDP_CODES.RATE_LIMITED, `account cooldown: retry in ${Math.ceil(gate.retryAfterMs / 60_000)} min`, false)
        return
      }

      const typed = await page.type(request.prompt)
      if (typed?.ok !== true) {
        yield fail(CDP_CODES.COMPOSER_REJECTED, `the composer did not accept the prompt (${typed?.reason ?? 'unknown'})`, false)
        return
      }
      yield next({ type: 'state', stage: STAGE.READY })

      if (signal?.aborted === true) {
        yield next({ type: 'aborted' })
        return
      }
      const submitted = await page.submit()
      if (submitted?.ok !== true) {
        // `send-uncertain` means a click happened but nothing proves it landed:
        // that is the never-resend case, whatever the reason string says.
        const uncertain = submitted?.reason === 'send-uncertain'
        yield fail(
          uncertain ? CDP_CODES.SEND_UNCERTAIN : CDP_CODES.SEND_FAILED,
          `send did not happen (${submitted?.reason ?? 'unknown'})`,
          uncertain,
        )
        return
      }
      yield next({ type: 'state', stage: STAGE.SENT })
      yield next({ type: 'state', stage: STAGE.GENERATING })

      let reported = false
      while (true) {
        if (signal?.aborted === true || turn.cancelled) {
          yield next({ type: 'aborted', stop: await this.#stopOnce(turn) })
          return
        }
        const slept = await abortableSleep(this.#pollMs, signal)
        if (slept === ABORTABLE) {
          yield next({ type: 'aborted', stop: await this.#stopOnce(turn) })
          return
        }

        const snapshot = await page.snapshot().catch(() => undefined)
        if (snapshot?.limited) {
          await this.#throttle?.record().catch(() => {})
          yield fail(CDP_CODES.RATE_LIMITED, 'the page reports a rate limit after sending', true)
          return
        }
        if (snapshot?.login) {
          yield fail(CDP_CODES.LOGIN_REQUIRED, 'the session expired while the answer was pending', true)
          return
        }
        if (snapshot?.unavailable === true) {
          yield fail(CDP_CODES.CONVERSATION_UNAVAILABLE, 'chatgpt.com lost this conversation while the answer was pending', true)
          return
        }
        const conversationId = conversationIdFromUrl(snapshot?.url ?? '')
        if (conversationId === undefined) continue
        if (!reported) {
          reported = true
          if (request.conversationUrl === undefined) {
            yield next({ type: 'session-ready', conversationUrl: `https://chatgpt.com/c/${conversationId}` })
          }
        }
        const record = await page.conversation(conversationId).catch(() => undefined)
        if (record?.ok !== true) continue
        const verdict = judgeConversation(record.payload)
        if (verdict.state === 'done') {
          if (turn.cancelled || signal?.aborted === true) {
            yield next({ type: 'aborted', stop: await this.#stopOnce(turn) })
            return
          }
          yield next({ type: 'complete', text: verdict.text })
          return
        }
        if (verdict.state === 'interrupted') {
          if (turn.cancelled || signal?.aborted === true) yield next({ type: 'aborted', stop: await this.#stopOnce(turn) })
          else yield fail(CDP_CODES.INCOMPLETE, 'the answer was interrupted before it finished', true)
          return
        }
        if (verdict.state === 'max_tokens') {
          yield fail(CDP_CODES.MAX_TOKENS, 'the answer hit the model output limit', true)
          return
        }
      }
    } finally {
      this.#running.delete(request.requestId)
    }
  }

  async abort(requestId) {
    const turn = this.#running.get(requestId)
    if (turn === undefined) return
    turn.cancelled = true
    await this.#stopOnce(turn)
  }

  async dispose() {
    for (const turn of this.#running.values()) {
      turn.cancelled = true
      await this.#stopOnce(turn).catch(() => {})
    }
    this.#running.clear()
    await this.#closePage().catch(() => {})
  }

  async #stopOnce(turn) {
    if (turn.stopRequested === true) return turn.stopResult
    turn.stopRequested = true
    try {
      turn.stopResult = await turn.page.stop()
    } catch (error) {
      turn.stopResult = { ok: false, reason: String(error?.message ?? error) }
      this.#log('warn', 'stop request failed', { error: String(error?.message ?? error) })
    }
    return turn.stopResult
  }

  async #pageFor() {
    if (this.#page !== undefined) return this.#page
    this.#page = await this.#getPage()
    return this.#page
  }
}
