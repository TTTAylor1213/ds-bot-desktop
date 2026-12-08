// The relay between the adapter and the ChatGPT tab.
//
// A service worker cannot see the page, and a content script may not reach the
// loopback port (the page's own CSP applies to its fetches). So this file owns the
// network and the content script owns the DOM:
//
//   adapter hub  <-- long-poll -->  background.js  <-- message -->  content.js
//
// The long-poll doubles as the keep-alive: while a poll is in flight the worker
// stays alive, and Chrome restarts it through the alarm if it is ever reclaimed.

const DEFAULT_PORT = 8791
const POLL_WAIT_MS = 20_000
const CHATGPT_URL = 'https://chatgpt.com/'
const TAB_WAIT_MS = 45_000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let cached
async function settings() {
  if (cached !== undefined) return cached
  const stored = await chrome.storage.local.get({ port: DEFAULT_PORT, clientId: undefined })
  if (typeof stored.clientId !== 'string' || stored.clientId === '') {
    stored.clientId = crypto.randomUUID()
    await chrome.storage.local.set({ clientId: stored.clientId })
  }
  cached = { port: Number(stored.port) || DEFAULT_PORT, clientId: stored.clientId }
  return cached
}

async function hello({ port, clientId }) {
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' })
  const tab = tabs.find(candidate => candidate.active === true) ?? tabs[0]
  const response = await fetch(`http://127.0.0.1:${port}/ext/hello`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client: clientId, version: chrome.runtime.getManifest().version, tabUrl: tab?.url ?? '' }),
  })
  return response.ok
}

async function postEvents({ port, clientId }, requestId, events) {
  if (events.length === 0) return
  try {
    await fetch(`http://127.0.0.1:${port}/ext/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client: clientId, requestId, events }),
    })
  } catch {}
}

/** The tab this adapter drives: a chatgpt.com tab, preferring one pinned by the user. */
async function targetTab() {
  const { pinnedTabId } = await chrome.storage.local.get({ pinnedTabId: undefined })
  if (typeof pinnedTabId === 'number') {
    const tab = await chrome.tabs.get(pinnedTabId).catch(() => undefined)
    if (tab !== undefined) return tab
  }
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' })
  return tabs.find(candidate => candidate.active === true) ?? tabs[0]
}

function waitForLoad(tabId) {
  return new Promise(resolve => {
    let settled = false
    const finish = tab => {
      if (settled) return
      settled = true
      chrome.tabs.onUpdated.removeListener(listener)
      clearTimeout(timer)
      resolve(tab)
    }
    const listener = (id, info, tab) => {
      if (id === tabId && info.status === 'complete') finish(tab)
    }
    const timer = setTimeout(() => finish(undefined), TAB_WAIT_MS)
    chrome.tabs.onUpdated.addListener(listener)
  })
}

/** Talks to the content script, waiting for it because it loads after the page. */
async function sendToContent(tabId, message, { timeoutMs = TAB_WAIT_MS } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await chrome.tabs.sendMessage(tabId, message)
    } catch (error) {
      lastError = error
      await sleep(300)
    }
  }
  throw lastError ?? new Error('the content script never answered')
}

async function handleGenerate(context, command) {
  const tab = await targetTab()
  if (tab?.id === undefined) {
    await postEvents(context, command.requestId, [
      { type: 'error', code: 'NO_TAB', message: 'no chatgpt.com tab is open in this browser', afterSend: false },
    ])
    return
  }
  const wanted = new URL(command.conversationUrl ?? CHATGPT_URL).href
  if (!wanted.startsWith('https://chatgpt.com/')) {
    await postEvents(context, command.requestId, [
      { type: 'error', code: 'BAD_URL', message: `refusing to navigate this tab to ${wanted}`, afterSend: false },
    ])
    return
  }
  if (new URL(tab.url ?? CHATGPT_URL).href !== wanted) {
    const loading = waitForLoad(tab.id)
    await chrome.tabs.update(tab.id, { url: wanted })
    await loading
    await sleep(400)
  }
  try {
    const bound = command.conversationUrl === undefined ? undefined : String(command.conversationUrl).match(/\/c\/([A-Za-z0-9_-]+)/)?.[1]
    await sendToContent(tab.id, {
      type: 'turn',
      requestId: command.requestId,
      prompt: command.prompt,
      newConversation: command.conversationUrl === undefined,
      expectConversationId: bound,
    })
  } catch (error) {
    await postEvents(context, command.requestId, [
      { type: 'error', code: 'NO_CONTENT_SCRIPT', message: String(error?.message ?? error), afterSend: false },
    ])
  }
}

async function handleAbort(command) {
  const tab = await targetTab()
  if (tab?.id === undefined) return
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'abort', requestId: command.requestId })
  } catch {}
}

let polling = false

async function loop() {
  if (polling === true) return
  polling = true
  let attached = false
  try {
    while (true) {
      const context = await settings()
      try {
        if (!attached) attached = await hello(context)
        const response = await fetch(`http://127.0.0.1:${context.port}/ext/next?client=${encodeURIComponent(context.clientId)}&wait=${POLL_WAIT_MS}`, {
          signal: AbortSignal.timeout(POLL_WAIT_MS + 10_000),
        })
        if (response.status === 404) {
          attached = false
          continue
        }
        if (!response.ok) {
          attached = false
          await sleep(2_000)
          continue
        }
        const payload = await response.json()
        const command = payload?.command
        if (command === null || command === undefined) continue
        if (command.type === 'generate') await handleGenerate(context, command).catch(() => undefined)
        else if (command.type === 'abort') await handleAbort(command).catch(() => undefined)
      } catch {
        attached = false
        await sleep(3_000)
      }
    }
  } finally {
    polling = false
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'turn-events') return false
  settings().then(async context => {
    await postEvents(context, message.requestId, Array.isArray(message.events) ? message.events : [])
    sendResponse({ ok: true })
  })
  return true
})

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('hub-poll', { periodInMinutes: 0.5 })
  loop()
})
chrome.runtime.onStartup.addListener(() => loop())
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'hub-poll') loop()
})
chrome.storage.onChanged.addListener(() => {
  cached = undefined
})
loop()
