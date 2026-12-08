// The page side of the adapter: selectors, injected scripts, and the pure verdict
// over a /backend-api/conversation payload. Nothing here touches Node APIs, so the
// verdict logic is testable without a browser.

// Selector groups follow the working sets in the reference projects; the first
// visible match wins, and a missing composer stops the turn before anything is sent.
export const COMPOSER_SELECTOR = [
  '#prompt-textarea',
  '[data-testid="prompt-textarea"]',
  '[contenteditable="true"][data-lexical-editor="true"]',
  'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
  'form [data-composer-markdown][contenteditable="true"][role="textbox"]',
].join(', ')

export const SEND_SELECTOR = [
  'button[data-testid="send-button"]',
  'button[data-testid="fruitjuice-send-button"]',
  'button#composer-submit-button',
  'form[data-chatgpt-composer] button[type="submit"]',
  'form:has(#prompt-textarea) button[aria-label*="Send" i]',
].join(', ')

export const STOP_SELECTOR = [
  'button[data-testid="stop-button"]',
  'button[data-testid="composer-stop-button"]',
  'button[aria-label="Stop streaming"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="Stop answering"]',
].join(', ')

const MANAGED_URL = /^https:\/\/chatgpt\.com\/c\/([^/?#]+)\/?$/

export function conversationIdFromUrl(url) {
  const match = MANAGED_URL.exec(String(url ?? ''))
  return match?.[1]
}

/** Page state: what the transport needs before it types or clicks. */
export function snapshotScript() {
  return `(() => {
    const composer = ${JSON.stringify(COMPOSER_SELECTOR)};
    const boxes = [...document.querySelectorAll(composer)].filter(node => node.offsetParent !== null);
    const stop = !!document.querySelector(${JSON.stringify(STOP_SELECTOR)});
    const text = (document.body && document.body.innerText || '').slice(0, 4000);
    const title = document.title || '';
    const combined = (title + ' ' + text).slice(0, 5000);
    const login = !boxes.length && /(log in|sign up|登录|登入)/i.test(text);
    const limited = /(too many requests|rate limit|请求过于频繁|稍后再试|you've reached)/i.test(text);
    // A cloudflare-style interstitial ("Just a moment…", "请稍候…") is neither a
    // login form nor a rate limit: the transport waits for it to clear.
    const challenge = /(just a moment|checking your browser|verify you are human|确认您是真人|请稍候)/i.test(combined);
    return { url: location.href, hasComposer: boxes.length > 0, stop, login, limited, challenge, title };
  })()`
}

/**
 * Types the prompt the way the reference CLI does: clear, insert in chunks, then
 * read back and compare, so a half-written composer is never submitted as if whole.
 */
export function typeScript(text) {
  const literal = JSON.stringify(text)
  return `(() => {
    const composer = ${JSON.stringify(COMPOSER_SELECTOR)};
    const box = [...document.querySelectorAll(composer)].find(node => node.offsetParent !== null);
    if (!box) return { ok: false, reason: 'composer-missing' };
    box.focus();
    const value = ${literal};
    const normalize = s => String(s || '').replace(/\\s+/g, ' ').trim();
    if (box.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(box, '');
      const chunk = 1500;
      for (let at = 0; at < value.length; at += chunk) {
        setter.call(box, box.value + value.slice(at, at + chunk));
      }
    } else {
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      const chunk = 1500;
      for (let at = 0; at < value.length; at += chunk) {
        document.execCommand('insertText', false, value.slice(at, at + chunk));
      }
    }
    const read = box.tagName === 'TEXTAREA' ? box.value : box.innerText;
    if (normalize(read) !== normalize(value)) return { ok: false, reason: 'composer-mismatch', read: normalize(read).slice(0, 120) };
    return { ok: true, chars: value.length };
  })()`
}

/** Clicks send exactly once. A disabled or missing button is a before-send failure. */
export function submitScript() {
  return `(() => {
    const send = ${JSON.stringify(SEND_SELECTOR)};
    const buttons = [...document.querySelectorAll(send)].filter(node => node.offsetParent !== null);
    const button = buttons.find(node => node.getAttribute('aria-disabled') !== 'true' && !node.disabled);
    if (!button) return { ok: false, reason: buttons.length ? 'send-disabled' : 'send-missing' };
    button.click();
    return { ok: true, clicked: true };
  })()`
}

export function stopScript() {
  return `(() => {
    const stop = document.querySelector(${JSON.stringify(STOP_SELECTOR)});
    if (!stop) return { ok: false, reason: 'no-stop' };
    stop.click();
    return { ok: true };
  })()`
}

/** The conversation record, fetched inside the page so the cookie jar applies. */
export function conversationScript(conversationId) {
  return `(async () => {
    const id = ${JSON.stringify(conversationId)};
    let token;
    try {
      const session = await fetch('/api/auth/session', { credentials: 'include' });
      if (session.ok) token = (await session.json()).accessToken;
    } catch {}
    const response = await fetch('/backend-api/conversation/' + encodeURIComponent(id), {
      credentials: 'include',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, payload: await response.json() };
  })()`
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
