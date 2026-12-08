// The only seam between the ACP advisor and whatever drives the browser.
// A transport turns one consultation into a stream of events; it never imports
// DS Bot, DSH, or a specific browser driver.

export const STAGE = Object.freeze({
  NAVIGATING: 'navigating',
  READY: 'ready',
  SENT: 'sent',
  GENERATING: 'generating',
})

export const FAILURE = Object.freeze({
  // Nothing reached the page: safe to retry as a fresh turn.
  BEFORE_SEND: 'before-send',
  // The prompt reached the page: the outcome is unknown, never resend blindly.
  AFTER_SEND: 'after-send',
})

/**
 * A consultation request.
 * @typedef {object} GenerateRequest
 * @property {string} requestId
 * @property {string} sessionId
 * @property {string} [conversationUrl]
 * @property {string} prompt
 * @property {Array<{name: string, path: string, mimeType?: string}>} [attachments]
 */

/**
 * Events, in order:
 *   state            a stage of the send pipeline advanced
 *   session-ready    the conversation this turn drives (new or continued)
 *   delta            a browser snapshot of partial text (advisory, not authoritative)
 *   complete         the authoritative final answer
 *   aborted          the turn was cancelled
 *   error            failure, with afterSend telling whether it got dispatched
 */

// A conversation id is what chatgpt.com actually issues. The narrow charset matters:
// a placeholder like `<the id from above>` would otherwise pass and be navigated to,
// and the page answers that with its own "cannot load this conversation" error.
const MANAGED_URL = /^https:\/\/chatgpt\.com\/c\/([A-Za-z0-9_-]+)\/?$/

/** Rejects anything that is not a managed chatgpt.com conversation URL. */
export function canonicalConversationUrl(raw) {
  if (typeof raw !== 'string' || raw === '') throw new Error('conversation URL must be a non-empty string')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`conversation URL is not a URL: ${raw}`)
  }
  if (url.protocol !== 'https:' || url.hostname !== 'chatgpt.com' || url.port !== '' || url.username !== '' || url.password !== '') {
    throw new Error(`conversation URL must be https://chatgpt.com/c/<id>: ${raw}`)
  }
  const match = MANAGED_URL.exec(raw.replace(/\/$/, ''))
  if (match === null || match[1] === undefined) {
    throw new Error(`conversation URL must name /c/<id>, with the id chatgpt.com issued: ${raw}`)
  }
  return `https://chatgpt.com/c/${match[1]}`
}

export function assertTransport(transport) {
  for (const method of ['generate', 'abort', 'dispose']) {
    if (typeof transport?.[method] !== 'function') {
      throw new TypeError(`transport must implement ${method}()`)
    }
  }
  return transport
}

export function validateEvent(event) {
  if (event === null || typeof event !== 'object') throw new Error('transport event must be an object')
  const seq = event.seq
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('transport event seq must be a non-negative integer')
  switch (event.type) {
    case 'state':
      if (!Object.values(STAGE).includes(event.stage)) throw new Error(`unknown stage: ${String(event.stage)}`)
      return event
    case 'session-ready':
      return { ...event, conversationUrl: canonicalConversationUrl(event.conversationUrl) }
    case 'delta':
    case 'complete':
      if (typeof event.text !== 'string') throw new Error(`${event.type} event needs text`)
      return event
    case 'aborted':
      return event
    case 'error':
      if (typeof event.code !== 'string' || event.code === '') throw new Error('error event needs a code')
      if (typeof event.message !== 'string') throw new Error('error event needs a message')
      if (typeof event.afterSend !== 'boolean') throw new Error('error event needs afterSend')
      return event
    default:
      throw new Error(`unknown transport event: ${String(event.type)}`)
  }
}
