// The DOM side: everything that touches the ChatGPT page happens here, in the tab
// the user can watch. It is the same page API the CDP transport drives, so a
// change to "type, verify, click once" lands in both routes.
//
// Invariants, in the order they matter:
//   1. The prompt is typed and read back before send is clicked, and the click
//      happens at most once. After that the turn is "submitted" for good.
//   2. Completion comes from the conversation record, never from a DOM guess.
//   3. A cancelled turn clicks stop once and reports `aborted`; it never turns
//      into a second answer.
//   4. Nothing is sent after a login form, a rate limit, or a refused composer.

/* global pageApi, conversationIdFromUrl, judgeConversation */

const api = pageApi()

const POLL_AFTER_SEND_MS = 1_500
const READY_DEADLINE_MS = 45_000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function report(requestId) {
  return async events => {
    try {
      await chrome.runtime.sendMessage({ type: 'turn-events', requestId, events })
    } catch {}
  }
}

async function stopOnce(turn) {
  if (turn.stopAttempted === true) return turn.stopResult
  turn.stopAttempted = true
  try {
    turn.stopResult = await api.stop()
  } catch (error) {
    turn.stopResult = { ok: false, reason: String(error?.message ?? error) }
  }
  return turn.stopResult
}

const failure = (code, message, afterSend) => ({ type: 'error', code, message, afterSend })

async function waitForReady(turn) {
  const deadline = Date.now() + READY_DEADLINE_MS
  let sawChallenge = false
  while (Date.now() < deadline) {
    if (turn.cancelled === true) return { cancelled: true }
    const snapshot = api.snapshot()
    if (snapshot.hasComposer === true || snapshot.login === true || snapshot.limited === true) return { snapshot }
    if (snapshot.challenge === true) sawChallenge = true
    await sleep(250)
  }
  return { sawChallenge }
}

async function runTurn({ requestId, prompt, newConversation, expectConversationId }, turn) {
  const emit = report(requestId)
  try {
    await emit([{ type: 'state', stage: 'navigating' }])
    const initial = api.snapshot()
    if (initial.stop === true) {
      // Typing into a tab that is still writing would fight the previous answer.
      return await emit([failure('TAB_BUSY', 'this tab is still generating an earlier answer; wait for it or press stop yourself', false)])
    }
    const ready = await waitForReady(turn)
    if (ready.cancelled === true) return await emit([{ type: 'aborted', stop: await stopOnce(turn) }])
    if (ready.snapshot === undefined) {
      return await emit([ready.sawChallenge === true
        ? failure('CHALLENGE', 'the page is showing a browser challenge; open the tab and pass it', false)
        : failure('PAGE_TIMEOUT', 'the page never showed a composer or a login form', false)])
    }
    if (ready.snapshot.login === true) return await emit([failure('LOGIN_REQUIRED', 'this tab is not signed in; sign in once in the browser you use', false)])
    if (ready.snapshot.limited === true) return await emit([failure('RATE_LIMITED', 'the account is rate limited; wait for the cooldown', false)])
    if (ready.snapshot.unavailable === true) return await emit([failure('CONVERSATION_UNAVAILABLE', 'chatgpt.com could not load this conversation; the id is stale or was never a real one', false)])

    // The page must be the conversation this turn was told to use. chatgpt.com can
    // bounce a navigation back to the conversation it was already showing, and typing
    // then would append one chat's text to another's history, so the mismatch is
    // reported instead of sent. Nothing has been typed at this point.
    const onPage = conversationIdFromUrl(location.href)
    if (newConversation === true) {
      if (onPage !== undefined) {
        return await emit([failure('CONVERSATION_NOT_NEW', `the tab opened conversation ${onPage} instead of a new chat`, false)])
      }
    } else if (expectConversationId !== undefined && onPage !== expectConversationId) {
      return await emit([failure('CONVERSATION_LOST', `the tab is on ${onPage === undefined ? 'a new chat' : `conversation ${onPage}`} instead of conversation ${expectConversationId}`, false)])
    }

    const typed = await api.type(prompt)
    if (typed.ok !== true) return await emit([failure('COMPOSER_REJECTED', `the composer did not accept the prompt (${typed.reason ?? 'unknown'})`, false)])
    await emit([{ type: 'state', stage: 'ready' }])

    if (turn.cancelled === true) return await emit([{ type: 'aborted' }])
    const submitted = await api.submit()
    if (submitted.ok !== true) {
      // `send-uncertain` means a click landed but nothing proves it took: never resend.
      const uncertain = submitted.reason === 'send-uncertain'
      const detail = submitted.details === undefined ? '' : ` ${JSON.stringify(submitted.details)}`
      return await emit([failure(uncertain ? 'SEND_UNCERTAIN' : 'SEND_FAILED', `send did not happen (${submitted.reason ?? 'unknown'})${detail}`, uncertain)])
    }
    await emit([{ type: 'state', stage: 'sent' }, { type: 'state', stage: 'generating' }])

    let announced = false
    while (true) {
      if (turn.cancelled === true) {
        return await emit([{ type: 'aborted', stop: await stopOnce(turn) }])
      }
      await sleep(POLL_AFTER_SEND_MS)
      if (turn.cancelled === true) {
        return await emit([{ type: 'aborted', stop: await stopOnce(turn) }])
      }
      const live = api.snapshot()
      if (live.limited === true) return await emit([failure('RATE_LIMITED', 'the page reports a rate limit after sending', true)])
      if (live.login === true) return await emit([failure('LOGIN_REQUIRED', 'the session expired while the answer was pending', true)])
      if (live.unavailable === true) return await emit([failure('CONVERSATION_UNAVAILABLE', 'chatgpt.com lost this conversation while the answer was pending', true)])

      const conversationId = conversationIdFromUrl(location.href)
      if (conversationId === undefined) continue
      if (announced === false && newConversation === true) {
        announced = true
        await emit([{ type: 'session-ready', conversationUrl: `https://chatgpt.com/c/${conversationId}` }])
      }
      const record = await api.conversation(conversationId).catch(() => undefined)
      if (record?.ok !== true) continue
      const verdict = judgeConversation(record.payload)
      if (verdict.state === 'done') {
        if (turn.cancelled === true) return await emit([{ type: 'aborted', stop: await stopOnce(turn) }])
        return await emit([{ type: 'complete', text: verdict.text }])
      }
      if (verdict.state === 'interrupted') return await emit([failure('INCOMPLETE', 'the answer was interrupted before it finished', true)])
      if (verdict.state === 'max_tokens') return await emit([failure('MAX_TOKENS', 'the answer hit the model output limit', true)])
    }
  } catch (error) {
    await emit([failure('PAGE_SCRIPT', String(error?.message ?? error), false)])
  }
}

let current

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'turn') {
    if (current !== undefined) {
      report(message.requestId)([failure('TAB_BUSY', 'this tab is already running a turn', false)])
      sendResponse({ accepted: false })
      return true
    }
    const turn = { requestId: message.requestId, cancelled: false, stopped: false }
    current = turn
    runTurn(message, turn).finally(() => {
      if (current === turn) current = undefined
    })
    sendResponse({ accepted: true })
    return true
  }
  if (message?.type === 'abort') {
    if (current !== undefined && current.requestId === message.requestId) current.cancelled = true
    sendResponse({ ok: true })
    return true
  }
  if (message?.type === 'probe') {
    // Reads the page and touches nothing: the check a user can run safely.
    const snapshot = api.snapshot()
    sendResponse({
      ok: true,
      url: snapshot.url,
      title: snapshot.title,
      hasComposer: snapshot.hasComposer,
      hasSend: document.querySelectorAll('button[data-testid="send-button"], button[data-testid="fruitjuice-send-button"], button#composer-submit-button, form[data-chatgpt-composer] button[type="submit"]').length > 0,
      conversationId: conversationIdFromUrl(location.href) ?? null,
      login: snapshot.login,
      limited: snapshot.limited,
      challenge: snapshot.challenge,
      unavailable: snapshot.unavailable,
      busy: current !== undefined,
      inventory: api.inventory(),
    })
    return true
  }
  return false
})
