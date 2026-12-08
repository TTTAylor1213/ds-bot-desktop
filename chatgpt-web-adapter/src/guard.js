// What may leave this process for a real chatgpt.com conversation.
//
// Two things must never be forwarded as a consultation:
//   1. A fresh group Session opens with a private-chat brief (DS Bot injects it on
//      a member's first turn in a group). Forwarding it would paste one chat's
//      private messages into another conversation, and into the account's history.
//   2. DS Bot makes internal calls the user never sees: the kickoff greeting, the
//      context steward's compaction decision, and the memory review. Those are
//      housekeeping, not consultations.
//
// Both are handled here, inside the adapter, so the DS Bot host keeps its behavior.

export const PRIVATE_BRIEF_HEADER = 'Your own chat with the user so far (latest messages, oldest first; private, so share only what the group needs):'
export const PRIVATE_BRIEF_FOOTER = 'This brief does not change. Call read_own_chat when you need something newer or older from your own chat.'

// A greeting held for a new Bot, and the steward's request (steward.js
// STEWARD_SYSTEM opens with this sentence).
export const DEFAULT_INTERNAL_MARKERS = Object.freeze([
  '[Bot team setup]',
  "You are the context steward of an AI assistant's long-running conversation.",
])

function cutBrief(text) {
  const start = text.indexOf(PRIVATE_BRIEF_HEADER)
  if (start === -1) return undefined
  const footer = text.indexOf(PRIVATE_BRIEF_FOOTER, start)
  const end = footer === -1
    ? (() => {
        // No footer: the brief is the first paragraph; the real prompt follows a
        // blank line.
        const blank = text.indexOf('\n\n', start + PRIVATE_BRIEF_HEADER.length)
        return blank === -1 ? text.length : blank
      })()
    : footer + PRIVATE_BRIEF_FOOTER.length
  const before = text.slice(0, start).trim()
  const after = text.slice(end).replace(/^[\s]+/, '')
  return [before, after].filter(part => part !== '').join('\n\n')
}

/**
 * Decides what a prompt becomes before any transport sees it.
 * Returns { text, stripped, internal, reason }.
 */
export function inspectPrompt(raw, {
  stripPrivateBrief = true,
  internalMarkers = DEFAULT_INTERNAL_MARKERS,
} = {}) {
  let text = typeof raw === 'string' ? raw : ''
  let stripped = false
  if (stripPrivateBrief && text.includes(PRIVATE_BRIEF_HEADER)) {
    const cut = cutBrief(text)
    if (cut !== undefined) {
      text = cut
      stripped = true
    }
  }
  const head = text.trimStart().toLowerCase()
  for (const marker of internalMarkers) {
    const needle = String(marker ?? '').trim().toLowerCase()
    if (needle !== '' && head.startsWith(needle)) {
      return { text, stripped, internal: true, reason: `internal marker: ${String(marker).slice(0, 40)}` }
    }
  }
  if (text.trim() === '') return { text, stripped, internal: true, reason: 'empty prompt' }
  return { text, stripped, internal: false, reason: undefined }
}
