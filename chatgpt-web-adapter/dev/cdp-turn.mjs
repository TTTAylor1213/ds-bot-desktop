// One real round against the adapter's own browser. Default is a dry run: it only
// opens chatgpt.com and reports whether the profile is logged in, so it can never
// spend a message by accident. `--send` is the explicit opt-in.
//
//   node chatgpt-web-adapter/dev/cdp-turn.mjs                                  (dry run)
//   node chatgpt-web-adapter/dev/cdp-turn.mjs --send "用一句话解释 CAP"
//   node chatgpt-web-adapter/dev/cdp-turn.mjs --send --conversation-url https://chatgpt.com/c/xxx "继续"
//
// The profile defaults to the one the adapter really uses, so a login done here is
// the login the advisor will use.

import { homedir } from 'node:os'
import { join } from 'node:path'
import { CdpTransport } from '../src/browser/cdp-transport.js'
import { ensureBrowser, openChatgptPage } from '../src/browser/launcher.js'
import { pickBrowser } from '../src/browser/find-browser.js'

const args = process.argv.slice(2)
const flag = name => args.includes(`--${name}`)
const value = name => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const prompt = args.find(arg => !arg.startsWith('--') && arg !== value('conversation-url') && arg !== value('profile'))
const profileDir = value('profile') ?? join(homedir(), '.chatgpt-web-adapter', 'browser')
const conversationUrl = value('conversation-url')
const wantsSend = flag('send')
const headless = flag('headless')
const log = (level, message, fields = {}) => console.error(JSON.stringify({ level, message, ...fields }))
const say = evidence => console.log(JSON.stringify(evidence))

let browser
let page
try {
  if (wantsSend && (prompt === undefined || prompt.trim() === '')) {
    say({ ok: false, reason: 'no-prompt', hint: 'pass the prompt as the first non-flag argument' })
    process.exit(2)
  }
  const executable = pickBrowser()
  if (executable === undefined) {
    say({ ok: false, reason: 'no-browser' })
    process.exit(2)
  }
  browser = await ensureBrowser({ executable, profileDir, headless, log })
  page = await openChatgptPage({ wsUrl: browser.wsUrl, log })
  await page.navigate(conversationUrl ?? 'https://chatgpt.com/')

  // Wait for a settled page state before deciding anything.
  const deadline = Date.now() + 45_000
  let snapshot
  while (Date.now() < deadline) {
    snapshot = await page.snapshot().catch(() => undefined)
    if (snapshot !== undefined && (snapshot.hasComposer || snapshot.login || snapshot.limited)) break
    if (snapshot?.challenge === true) log('info', 'challenge page, waiting', {})
    await new Promise(resolve => setTimeout(resolve, 500))
  }

  const state = {
    deterministic: 'navigated',
    url: snapshot?.url,
    title: snapshot?.title,
    composer: snapshot?.hasComposer === true,
    loginForm: snapshot?.login === true,
    challenge: snapshot?.challenge === true,
    rateLimited: snapshot?.limited === true,
  }
  say({ ok: true, phase: 'page', profileDir, ...state })

  if (!wantsSend) {
    say({ ok: true, phase: 'dry-run', hint: 'add --send "<prompt>" to run one real round' })
  } else if (snapshot?.hasComposer !== true) {
    say({ ok: false, reason: snapshot?.login ? 'login-required' : 'composer-missing', hint: 'run once with --headed and sign in' })
    process.exitCode = 1
  } else if (snapshot?.limited === true) {
    say({ ok: false, reason: 'rate-limited' })
    process.exitCode = 1
  } else {
    const transport = new CdpTransport({ getPage: async () => page, log, pollMs: 2000 })
    const events = []
    for await (const event of transport.generate({
      requestId: `turn-${Date.now()}`,
      sessionId: 'cdp-turn',
      ...(conversationUrl === undefined ? {} : { conversationUrl }),
      prompt: prompt.trim(),
    })) {
      events.push(event)
      if (event.type === 'complete') {
        say({ ok: true, phase: 'complete', conversationUrl: events.findLast(entry => entry.type === 'session-ready')?.conversationUrl ?? conversationUrl, chars: event.text.length, text: event.text.slice(0, 400) })
      } else if (event.type === 'error') {
        say({ ok: false, phase: 'error', code: event.code, message: event.message, afterSend: event.afterSend })
        process.exitCode = 1
      } else if (event.type === 'aborted') {
        say({ ok: false, phase: 'aborted' })
        process.exitCode = 1
      }
    }
    const submissions = events.filter(event => event.type === 'state' && event.stage === 'sent').length
    say({ ok: process.exitCode === undefined, phase: 'summary', submissions, events: events.length })
  }
} catch (error) {
  say({ ok: false, reason: String(error?.code ?? 'ERROR'), message: String(error?.message ?? error) })
  process.exitCode = 1
} finally {
  page?.close()
  browser?.child?.kill()
}
