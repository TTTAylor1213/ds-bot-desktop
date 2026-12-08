// The page side of the adapter: one implementation of every DOM operation, shared
// by the CDP transport and by the browser extension.
//
// `pageApi()` is deliberately self-contained: the CDP transport ships its source
// into the page with `toString()`, and the extension calls it directly in its
// content script. One copy of "type, verify, click once" for both routes.
//
// Nothing here touches Node APIs, so the verdict and the URL rules are testable
// without a browser.

export function pageApi() {
  // The first visible match wins. A missing composer stops the turn before
  // anything is typed, which is what makes a before-send failure retryable.
  const COMPOSER = [
    '#prompt-textarea',
    '[data-testid="prompt-textarea"]',
    '[contenteditable="true"][data-lexical-editor="true"]',
    'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
    'form [data-composer-markdown][contenteditable="true"][role="textbox"]',
  ].join(', ')
  const SEND = [
    'button[data-testid="send-button"]',
    'button[data-testid="fruitjuice-send-button"]',
    'button#composer-submit-button',
    'form[data-chatgpt-composer] button[type="submit"]',
    'form:has(#prompt-textarea) button[aria-label*="Send" i]',
  ].join(', ')
  const STOP = [
    'button[data-testid="stop-button"]',
    'button[data-testid="composer-stop-button"]',
    'button[aria-label="Stop streaming"]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop answering"]',
  ].join(', ')

  const visible = selector => [...document.querySelectorAll(selector)].filter(node => node.offsetParent !== null)
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim()

  return {
    /** What a caller must know before it types or clicks. */
    snapshot() {
      const boxes = visible(COMPOSER)
      const stop = document.querySelector(STOP) !== null
      const text = (document.body?.innerText ?? '').slice(0, 4000)
      const title = document.title || ''
      // A cloudflare-style interstitial is neither a login form nor a rate limit.
      return {
        url: location.href,
        hasComposer: boxes.length > 0,
        stop,
        login: boxes.length === 0 && /(log in|sign up|登录|登入)/i.test(text),
        limited: /(too many requests|rate limit|请求过于频繁|稍后再试|you've reached)/i.test(text),
        challenge: /(just a moment|checking your browser|verify you are human|确认您是真人|请稍候)/i.test(`${title} ${text}`.slice(0, 5000)),
        title,
      }
    },

    /**
     * Clear, insert in chunks, then read back and compare, so a half-written
     * composer is never submitted as if it were whole.
     */
    type(text) {
      const box = visible(COMPOSER)[0]
      if (box === undefined) return { ok: false, reason: 'composer-missing' }
      const value = String(text ?? '')
      box.focus()
      if (box.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(box, '')
        for (let at = 0; at < value.length; at += 1500) setter.call(box, box.value + value.slice(at, at + 1500))
      } else {
        document.execCommand('selectAll', false, null)
        document.execCommand('delete', false, null)
        for (let at = 0; at < value.length; at += 1500) document.execCommand('insertText', false, value.slice(at, at + 1500))
      }
      const read = box.tagName === 'TEXTAREA' ? box.value : box.innerText
      if (normalize(read) !== normalize(value)) return { ok: false, reason: 'composer-mismatch', read: normalize(read).slice(0, 120) }
      return { ok: true, chars: value.length }
    },

    /** Click send exactly once. A disabled or missing button is a before-send failure. */
    submit() {
      const buttons = visible(SEND)
      const button = buttons.find(node => node.getAttribute('aria-disabled') !== 'true' && node.disabled !== true)
      if (button === undefined) return { ok: false, reason: buttons.length > 0 ? 'send-disabled' : 'send-missing' }
      button.click()
      return { ok: true, clicked: true }
    },

    stop() {
      const button = document.querySelector(STOP)
      if (button === null) return { ok: false, reason: 'no-stop' }
      button.click()
      return { ok: true }
    },

    /** The conversation record, fetched in the page so the cookie jar applies. */
    async conversation(conversationId) {
      let token
      try {
        const session = await fetch('/api/auth/session', { credentials: 'include' })
        if (session.ok) token = (await session.json()).accessToken
      } catch {}
      const response = await fetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
        credentials: 'include',
        headers: typeof token === 'string' ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!response.ok) return { ok: false, status: response.status }
      return { ok: true, payload: await response.json() }
    },
  }
}

/** Installs the API on the page once, so later calls are cheap and stateless. */
export function installScript() {
  return `(() => { window.__chatgptWebAdapter = (${pageApi.toString()})(); return true })()`
}

export function callScript(method, args = []) {
  return `window.__chatgptWebAdapter[${JSON.stringify(method)}](${args.map(argument => JSON.stringify(argument)).join(', ')})`
}

const MANAGED_URL = /^https:\/\/chatgpt\.com\/c\/([^/?#]+)\/?$/

export function conversationIdFromUrl(url) {
  const match = MANAGED_URL.exec(String(url ?? ''))
  return match?.[1]
}

function partsText(content) {
  const parts = Array.isArray(content?.parts) ? content.parts : []
  return parts
    .map(part => (typeof part === 'string' ? part : (part?.text ?? '')))
    .filter(part => typeof part === 'string')
    .join('')
}

/**
 * The newest assistant answer for the conversation's current leaf.
 * Walks parent links from `current_node` and stops at the first user message: an
 * answer is only ever the reply to the latest question.
 */
export function judgeConversation(payload) {
  if (payload === null || typeof payload !== 'object') return { state: 'running', text: '' }
  const mapping = payload.mapping ?? {}
  const seen = new Set()
  let cursor = payload.current_node
  const chain = []
  while (typeof cursor === 'string' && mapping[cursor] !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    const node = mapping[cursor]
    chain.push(node)
    cursor = node?.parent
  }
  for (const node of chain) {
    const message = node?.message
    if (message === undefined || message === null) continue
    const role = message.author?.role
    if (role === 'user') break
    if (role !== 'assistant') continue
    const finish = message.metadata?.finish_details ?? {}
    if (finish.type === 'interrupted' || finish.type === 'max_tokens') {
      return { state: finish.type, text: '' }
    }
    if (message.weight === 0) continue
    const contentType = message.content?.content_type
    if (contentType === 'reasoning_recap' || contentType === 'thoughts') continue
    const text = partsText(message.content)
    if (text.trim() === '') continue
    return {
      state: message.end_turn === true ? 'done' : 'running',
      text,
    }
  }
  return { state: 'running', text: '' }
}
