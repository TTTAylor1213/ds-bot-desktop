// The control panel: what the adapter sees, and a page check that never sends.
// Everything here is read-only except the port and the tab it opens.

const DEFAULT_PORT = 8791

const $ = id => document.getElementById(id)

async function port() {
  const stored = await chrome.storage.local.get({ port: DEFAULT_PORT })
  return Number(stored.port) || DEFAULT_PORT
}

function show(text) {
  $('out').textContent = text
}

async function refresh() {
  const current = await port()
  $('port').value = String(current)
  $('status').href = `http://127.0.0.1:${current}/`
  try {
    const response = await fetch(`http://127.0.0.1:${current}/ext/status`, { signal: AbortSignal.timeout(2000) })
    const status = await response.json()
    $('state').textContent = status.connected ? 'connected' : 'waiting for the adapter'
    $('state').className = `state ${status.connected ? 'ok' : 'bad'}`
    $('client').textContent = status.client === null ? '—' : `${status.client.id.slice(0, 8)}… (v${status.client.version})`
    $('tab').textContent = status.client?.tabUrl === '' || status.client === null ? '—' : status.client.tabUrl
  } catch {
    $('state').textContent = 'adapter is not running'
    $('state').className = 'state bad'
    $('client').textContent = '—'
    $('tab').textContent = '—'
  }
}

async function activeChatgptTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  return tab
}

$('save').addEventListener('click', async () => {
  const value = Number.parseInt($('port').value, 10)
  if (!Number.isFinite(value) || value < 1 || value > 65535) return show('the port must be 1-65535')
  await chrome.storage.local.set({ port: value })
  await refresh()
  show(`saved port ${value}; the extension reconnects by itself`)
})

$('probe').addEventListener('click', async () => {
  const tab = await activeChatgptTab()
  if (tab?.id === undefined) return show('no active tab')
  if (!String(tab.url ?? '').startsWith('https://chatgpt.com/')) return show(`this tab is not chatgpt.com: ${tab.url ?? '(unknown)'}`)
  try {
    const probe = await chrome.tabs.sendMessage(tab.id, { type: 'probe' })
    show(JSON.stringify(probe, null, 2))
  } catch (error) {
    show(`the content script is not in this tab yet; reload it\n${String(error?.message ?? error)}`)
  }
})

$('open').addEventListener('click', async () => {
  const tab = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: true })
  if (tab.id !== undefined) await chrome.storage.local.set({ pinnedTabId: tab.id })
  show(`opened tab ${tab.id} and pinned it: the adapter will use this one`)
})

refresh()
setInterval(refresh, 3000)
