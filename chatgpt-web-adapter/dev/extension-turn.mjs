// The extension route, without DS Bot in the way: this process hosts the hub, your
// browser extension attaches to it, and one consultation goes through your own
// signed-in chatgpt.com tab.
//
//   node chatgpt-web-adapter/dev/extension-turn.mjs                      (attach only)
//   node chatgpt-web-adapter/dev/extension-turn.mjs --send "用一句话解释 CAP"
//   node chatgpt-web-adapter/dev/extension-turn.mjs --send --conversation-url https://chatgpt.com/c/xxx "继续"
//   node chatgpt-web-adapter/dev/extension-turn.mjs --send --cancel-after 4000 "这轮会被取消"
//
// Without --send it never types and never clicks: it only proves that the extension
// is attached and which tab it would drive. --cancel-after cancels the turn that
// many milliseconds after the send, so the stop path can be checked by hand.

import { ExtensionHub } from '../src/extension/hub.js'
import { BridgeTransport } from '../src/transport/bridge.js'
import { canonicalConversationUrl } from '../src/transport/transport.js'

const args = process.argv.slice(2)
const flag = name => args.includes(`--${name}`)
const value = name => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const prompt = args.find(argument => !argument.startsWith('--') && argument !== value('conversation-url') && argument !== value('port') && argument !== value('wait') && argument !== value('cancel-after'))
const wantsSend = flag('send')
const port = Number.parseInt(value('port') ?? '8791', 10)
const waitSeconds = Number.parseInt(value('wait') ?? '30', 10)
const cancelAfterMs = Number.parseInt(value('cancel-after') ?? '', 10)
const conversationUrl = value('conversation-url') === undefined ? undefined : canonicalConversationUrl(value('conversation-url'))

const log = (level, message, fields = {}) => console.error(JSON.stringify({ level, message, ...fields }))
const say = evidence => console.log(JSON.stringify(evidence))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

if (wantsSend && (prompt === undefined || prompt.trim() === '')) {
  say({ ok: false, reason: 'no-prompt', hint: 'pass the prompt as the first non-flag argument' })
  process.exit(2)
}

const hub = new ExtensionHub({ port, log })
let transport
try {
  const started = await hub.start()
  say({ ok: true, phase: 'hub', url: started.url, hint: `open ${started.url} to watch the connection` })

  const deadline = Date.now() + waitSeconds * 1000
  let status = await (await fetch(`${started.url}/ext/status`)).json()
  while (status.connected !== true && Date.now() < deadline) {
    await sleep(500)
    status = await (await fetch(`${started.url}/ext/status`)).json()
  }
  if (status.connected !== true) {
    say({
      ok: false,
      reason: 'no-extension',
      waitedSeconds: waitSeconds,
      hint: 'load chatgpt-web-adapter/extension as an unpacked extension in the browser where you use chatgpt.com, then keep a chatgpt.com tab open',
    })
    process.exitCode = 1
  } else {
    say({ ok: true, phase: 'attached', client: status.client })

    if (wantsSend !== true) {
      say({ ok: true, phase: 'dry-run', hint: 'add --send "<prompt>" to spend one message in that tab' })
    } else {
      transport = new BridgeTransport({ url: started.url, log })
      const requestId = `ext-${Date.now()}`
      let outcome = 'none'
      let submissions = 0
      let cancelling
      for await (const event of transport.generate({
        requestId,
        sessionId: 'extension-turn',
        ...(conversationUrl === undefined ? {} : { conversationUrl }),
        prompt: prompt.trim(),
      })) {
        if (event.type === 'state') {
          if (event.stage === 'sent') submissions += 1
          // Cancelling is only meaningful after the send; before that it is a no-op.
          if (event.stage === 'sent' && Number.isFinite(cancelAfterMs) && cancelling === undefined) {
            cancelling = setTimeout(() => {
              log('info', 'cancelling the turn', { requestId, afterMs: cancelAfterMs })
              transport.abort(requestId).catch(() => {})
            }, cancelAfterMs)
            cancelling.unref?.()
          }
          continue
        }
        say({ ok: event.type === 'complete', phase: event.type, ...event })
        if (event.type === 'complete') outcome = 'complete'
        if (event.type === 'error') {
          outcome = 'error'
          process.exitCode = 1
        }
        if (event.type === 'aborted') {
          outcome = 'aborted'
          process.exitCode = 1
          // An abort that did not reach the page is worth shouting about: the tab
          // keeps writing, and the next turn will refuse to fight it.
          if (event.stop?.ok !== true) log('warn', 'the page may still be generating: the stop click was not confirmed', event.stop ?? {})
        }
      }
      clearTimeout(cancelling)
      say({ ok: outcome === 'complete', phase: 'summary', outcome, submissions })
    }
  }
} catch (error) {
  say({ ok: false, reason: String(error?.code ?? 'ERROR'), message: String(error?.message ?? error) })
  process.exitCode = 1
} finally {
  await transport?.dispose()
  await hub.stop()
}
