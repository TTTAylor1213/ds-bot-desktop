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
    '[data-testid="stop-button"]',
    '[data-testid="composer-stop-button"]',
    '[data-testid*="stop" i]',
    'button[aria-label*="stop" i]',
    '[role="button"][aria-label*="stop" i]',
    'button[title*="stop" i]',
    // The label is localized: a Chinese UI says 停止 / 中止, not "Stop".
    '[aria-label*="停止"]',
    '[aria-label*="中止"]',
    '[title*="停止"]',
  ].join(', ')

  const visible = selector => [...document.querySelectorAll(selector)].filter(node => node.offsetParent !== null)
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

  const composerNode = () => visible(COMPOSER)[0]
  const composerText = () => {
    const box = composerNode()
    if (box === undefined) return ''
    return box.tagName === 'TEXTAREA' ? box.value : box.innerText
  }
  const usable = node => node.disabled !== true && node.getAttribute('aria-disabled') !== 'true'
  const describe = node => ({
    tag: node.tagName.toLowerCase(),
    testid: node.getAttribute('data-testid') ?? null,
    ariaLabel: node.getAttribute('aria-label') ?? null,
    type: node.getAttribute('type') ?? null,
    disabled: node.disabled === true || node.getAttribute('aria-disabled') === 'true',
    text: String(node.innerText ?? '').slice(0, 40),
  })

  // Waits for proof that a click did something. A rendered bubble, a stop button,
  // a URL change, or a cleared composer all count; silence does not.
  const waitForEvidence = async before => {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (document.querySelectorAll('[data-message-author-role="user"]').length > before.bubbles) return 'message-appeared'
      if (before.stop !== true && document.querySelector(STOP) !== null) return 'stop-appeared'
      if (location.href !== before.url) return 'url-changed'
      if (before.text !== '' && normalize(composerText()) === '') return 'composer-cleared'
      await wait(120)
    }
    return undefined
  }

  // Every visible button, for the case where a click did not do what it should
  // have: the caller gets the real inventory instead of a guess.
  const allButtons = () => [...document.querySelectorAll('button, [role="button"]')]
    .filter(node => node.offsetParent !== null)
    .slice(0, 40)
    .map(describe)

  const waitForStopGone = async () => {
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const node = document.querySelector(STOP)
      if (node === null) return 'stop-gone'
      if (node.offsetParent === null) return 'stop-hidden'
      await wait(100)
    }
    return undefined
  }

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
        readyState: document.readyState,
        hasComposer: boxes.length > 0,
        stop,
        login: boxes.length === 0 && /(log in|sign up|登录|登入)/i.test(text),
        limited: /(too many requests|rate limit|请求过于频繁|稍后再试|you've reached)/i.test(text),
        challenge: /(just a moment|checking your browser|verify you are human|确认您是真人|请稍候)/i.test(`${title} ${text}`.slice(0, 5000)),
        // chatgpt.com answers a dead conversation id with its own error page, which
        // still has a composer; typing into it would send into nothing.
        unavailable: /(couldn'?t load|unable to load|conversation not found|无法加载|会话不存在)/i.test(text),
        title,
      }
    },

    /** Every candidate the send step can see, for a human to compare against the page. */
    inventory() {
      return {
        url: location.href,
        composerCount: visible(COMPOSER).length,
        composerChars: composerText().length,
        composerTag: composerNode()?.tagName?.toLowerCase() ?? null,
        sendCandidates: [...document.querySelectorAll(SEND)].map(describe),
        stopCandidates: [...document.querySelectorAll(STOP)].map(describe),
        buttons: allButtons(),
      }
    },

    /**
     * Clear, insert in chunks, then read back and compare, so a half-written
     * composer is never submitted as if it were whole.
     *
     * A page that is still hydrating can reset the composer a moment after the
     * insert lands: the text was there, the click then hit a composer that React
     * had already rebuilt, and nothing was sent. Retrying the insert before any
     * click is safe, so this re-types once when the text does not stick.
     */
    async type(text) {
      const value = String(text ?? '')
      if (composerNode() === undefined) return { ok: false, reason: 'composer-missing' }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const box = composerNode()
        if (box === undefined) return { ok: false, reason: 'composer-missing' }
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
        // A controlled composer listens for `input` to enable its send button. The
        // synthetic event is harmless when the browser already fired one, and it is
        // the difference between a live button and a grey one when it did not.
        box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
        await wait(attempt === 1 ? 400 : 200)
        if (normalize(composerText()) === normalize(value)) return { ok: true, chars: value.length, attempt }
      }
      return { ok: false, reason: 'composer-mismatch', read: normalize(composerText()).slice(0, 120) }
    },

    /**
     * Click send exactly once, and only when the button is actually usable.
     *
     * The send button enables a tick after the text lands, so clicking the first
     * visible candidate can hit a disabled button and silently do nothing: the
     * text stays in the composer and nothing is sent. So this waits for a usable
     * candidate, clicks once, and then demands evidence that something happened.
     * The click is never repeated, because a second click is a second message.
     *
     * A click with no evidence is split in two, because the difference decides
     * whether a retry is safe: if the composer still holds the same text, the
     * click did nothing; if it changed, the outcome is unknown.
     */
    async submit() {
      if (normalize(composerText()) === '') return { ok: false, reason: 'composer-empty' }
      const details = () => ({
        url: location.href,
        readyState: document.readyState,
        composerChars: composerText().length,
        userBubbles: document.querySelectorAll('[data-message-author-role="user"]').length,
      })
      const pick = excluded => visible(SEND).find(node => usable(node) && !excluded.includes(node))

      const enableDeadline = Date.now() + 3_000
      let button = pick([])
      while (button === undefined && Date.now() < enableDeadline) {
        await wait(120)
        button = pick([])
      }
      if (button === undefined) return { ok: false, reason: visible(SEND).length > 0 ? 'send-disabled' : 'send-missing' }

      const before = {
        text: normalize(composerText()),
        url: location.href,
        stop: document.querySelector(STOP) !== null,
        bubbles: document.querySelectorAll('[data-message-author-role="user"]').length,
      }
      button.click()
      const evidence = await waitForEvidence(before)
      if (evidence !== undefined) return { ok: true, clicked: describe(button), evidence }
      // The composer changing is the only sign that could mean "it went"; keep it
      // out of the retry path.
      if (normalize(composerText()) !== before.text) return { ok: false, reason: 'send-uncertain', clicked: describe(button), details: details() }

      // The text is untouched, so nothing was sent: one different candidate is safe.
      const other = pick([button])
      if (other !== undefined) {
        other.click()
        const second = await waitForEvidence(before)
        if (second !== undefined) return { ok: true, clicked: describe(other), evidence: second }
        if (normalize(composerText()) !== before.text) return { ok: false, reason: 'send-uncertain', clicked: describe(other), details: details() }
      }
      return { ok: false, reason: 'send-ignored', clicked: describe(button), details: details() }
    },

    /**
     * Stop the answer that is generating, and prove it stopped.
     *
     * Clicking stop twice cannot send anything, so a retry on another candidate is
     * safe here in a way a retried send never is. Reporting `aborted` without
     * checking was the bug: the turn was cancelled in the adapter while the page
     * kept writing.
     */
    async stop() {
      if (document.querySelector(STOP) === null) return { ok: true, evidence: 'nothing-to-stop' }
      const candidates = visible(STOP)
      if (candidates.length === 0) return { ok: false, reason: 'stop-not-visible', buttons: allButtons() }
      const first = candidates[0]
      first.click()
      const evidence = await waitForStopGone()
      if (evidence !== undefined) return { ok: true, clicked: describe(first), evidence }
      const second = visible(STOP).find(node => node !== first)
      if (second !== undefined) {
        second.click()
        const after = await waitForStopGone()
        if (after !== undefined) return { ok: true, clicked: describe(second), evidence: after }
      }
      return { ok: false, reason: 'stop-no-effect', clicked: describe(first), buttons: allButtons() }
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

const MANAGED_URL = /^https:\/\/chatgpt\.com\/c\/([A-Za-z0-9_-]+)\/?$/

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
