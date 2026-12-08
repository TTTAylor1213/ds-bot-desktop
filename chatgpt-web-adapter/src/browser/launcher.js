// Launching (or reattaching to) the browser this adapter owns, then opening the
// chatgpt.com page over CDP.
//
// The browser is a real Chromium with its own profile directory. The adapter never
// drives the user's daytime window and never asks for an extension.

import { spawn } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { mkdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { CdpConnection, evaluate } from './cdp-connection.js'
import { callScript, installScript } from './chatgpt-page.js'
import { devToolsActivePortPath, launchArgs, parseDevToolsActivePort, pickBrowser } from './find-browser.js'

async function readPortFile(profileDir) {
  try {
    return parseDevToolsActivePort(await readFile(devToolsActivePortPath(profileDir), 'utf8'))
  } catch {
    return undefined
  }
}

async function listTargets(port, { timeoutMs = 1500 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`DevTools list answered ${response.status}`)
  return await response.json()
}

function pickPage(targets) {
  const pages = (Array.isArray(targets) ? targets : []).filter(target => target?.type === 'page' && typeof target.webSocketDebuggerUrl === 'string')
  return pages.find(target => /chatgpt\.com/.test(String(target.url ?? ''))) ?? pages[0]
}

/** Reattach to a browser already using this profile, or start one. */
export async function ensureBrowser({ executable, profileDir, log = () => {}, headless = false }) {
  const resolved = executable ?? pickBrowser()
  if (resolved === undefined) {
    throw Object.assign(new Error('no Chromium-based browser found; set browserPath in adapter.json'), { code: 'BROWSER_MISSING' })
  }
  const existing = await readPortFile(profileDir).catch(() => undefined)
  if (existing !== undefined) {
    try {
      const page = pickPage(await listTargets(existing.port))
      if (page !== undefined) {
        log('info', 'reattached to the adapter browser', { port: existing.port, url: page.url })
        return { executable: resolved, port: existing.port, wsUrl: page.webSocketDebuggerUrl, child: undefined }
      }
    } catch {}
    await rm(devToolsActivePortPath(profileDir), { force: true }).catch(() => {})
  }

  await mkdir(profileDir, { recursive: true })
  const child = spawn(resolved, launchArgs({ profileDir, headless }), {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: headless,
  })
  let stderr = ''
  child.stderr?.on('data', chunk => {
    stderr = `${stderr}${String(chunk)}`.slice(-2000)
  })
  let exited
  child.on('exit', code => {
    exited = code
  })

  const deadline = Date.now() + 45_000
  let port
  let lastError
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw Object.assign(new Error(`the browser exited during startup (code ${exited}): ${stderr.slice(-400)}`), { code: 'BROWSER_EXIT' })
    }
    const parsed = await readPortFile(profileDir).catch(() => undefined)
    if (parsed !== undefined) {
      try {
        const page = pickPage(await listTargets(parsed.port))
        if (page !== undefined) {
          port = parsed.port
          log('info', 'adapter browser ready', { executable: resolved, port: parsed.port, pid: child.pid })
          return { executable: resolved, port: parsed.port, wsUrl: page.webSocketDebuggerUrl, child }
        }
      } catch (error) {
        lastError = error
      }
    }
    await sleep(250)
  }
  child.kill()
  throw Object.assign(new Error(`the browser did not expose a page in time: ${String(lastError?.message ?? '')} ${stderr.slice(-300)}`), { code: 'BROWSER_TIMEOUT' })
}

export async function openChatgptPage({ wsUrl, log = () => {}, WebSocketImpl }) {
  const connection = await CdpConnection.open(wsUrl, { WebSocketImpl })
  await connection.send('Page.enable', {}, { timeoutMs: 10_000 })
  await connection.send('Runtime.enable', {}, { timeoutMs: 10_000 })
  const run = (script, options) => evaluate(connection, script, options)
  // The API lives on the page, so a navigation throws it away; reinstall lazily and
  // retry once, because the page can also reload itself between two calls.
  let installed = false
  const call = async (method, args, options) => {
    if (!installed) {
      await run(installScript(), { timeoutMs: 15_000 })
      installed = true
    }
    try {
      return await run(callScript(method, args), options)
    } catch (error) {
      if (installed !== true || error?.code !== 'PAGE_SCRIPT') throw error
      installed = false
      await run(installScript(), { timeoutMs: 15_000 })
      installed = true
      return await run(callScript(method, args), options)
    }
  }
  return {
    connection,
    async snapshot() {
      return await call('snapshot', [], { timeoutMs: 15_000 })
    },
    async navigate(url) {
      installed = false
      await connection.send('Page.navigate', { url }, { timeoutMs: 20_000 })
    },
    async type(text) {
      return await call('type', [text], { timeoutMs: 30_000 })
    },
    async submit() {
      return await call('submit', [], { timeoutMs: 15_000 })
    },
    async stop() {
      return await call('stop', [], { timeoutMs: 10_000 })
    },
    async conversation(conversationId) {
      return await call('conversation', [conversationId], { timeoutMs: 20_000 })
    },
    async currentUrl() {
      const result = await connection.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, { timeoutMs: 10_000 })
      return String(result?.result?.value ?? '')
    },
    close() {
      connection.close()
    },
  }
}
