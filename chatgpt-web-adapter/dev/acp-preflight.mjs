// Pre-flight the exact command DS Bot spawns for a custom local agent.
//
// It starts the adapter with the command and arguments you are about to paste into
// Settings -> Models -> Local agents, speaks the ACP handshake over stdio, and then
// waits for the browser extension to attach to the hub. If this passes, saving that
// configuration cannot fail for a reason inside the adapter.
//
//   node chatgpt-web-adapter/dev/acp-preflight.mjs
//   node chatgpt-web-adapter/dev/acp-preflight.mjs --config C:\path\adapter.json
//   node chatgpt-web-adapter/dev/acp-preflight.mjs --prompt "用一句话解释什么是 CAP"
//
// --prompt runs one real consultation through the ACP surface, which is the same
// path a group message takes, minus DS Bot itself.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { frame, parseFrame } from '../src/wire.js'

const here = dirname(fileURLToPath(import.meta.url))
const adapterBin = resolve(here, '..', 'bin', 'chatgpt-web-acp.mjs')

const args = process.argv.slice(2)
const value = name => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const configPath = value('config') ?? join(homedir(), '.chatgpt-web-adapter', 'adapter.json')
const prompt = value('prompt')
const say = evidence => console.log(JSON.stringify(evidence))
const log = (level, message, fields = {}) => console.error(JSON.stringify({ level, message, ...fields }))

const config = JSON.parse(await readFile(configPath, 'utf8'))
const port = Number(config.extension?.port ?? 8791)
const hub = `http://127.0.0.1:${port}`

// The exact argv a user pastes into the local-agent fields.
const command = process.execPath
const commandArgs = [adapterBin, '--config', configPath]
say({ ok: true, phase: 'spawn', command, args: commandArgs })

const child = spawn(command, commandArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
let stderr = ''
child.stderr.on('data', chunk => {
  const text = String(chunk)
  stderr = `${stderr}${text}`.slice(-4000)
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() !== '') log('adapter', line.trim().slice(0, 200), {})
  }
})

const pending = new Map()
const notifications = []
let buffer = ''
child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    if (line.trim() === '') continue
    let message
    try {
      message = parseFrame(line)
    } catch {
      continue
    }
    if (message === undefined) continue
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve: settle, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error !== undefined) reject(new Error(`${message.error.code}: ${message.error.message}`))
      else settle(message.result ?? {})
      continue
    }
    notifications.push(message)
  }
})

let nextId = 1
function request(method, params, timeoutMs = 60_000) {
  const id = nextId++
  const promise = new Promise((settle, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, {
      resolve: value => {
        clearTimeout(timer)
        settle(value)
      },
      reject: error => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
  child.stdin.write(frame({ jsonrpc: '2.0', id, method, params }))
  return promise
}

function notify(method, params) {
  child.stdin.write(frame({ jsonrpc: '2.0', method, params }))
}

let failures = 0
const check = (name, ok, detail) => {
  say({ check: name, ok: ok === true, ...(detail === undefined ? {} : { detail }) })
  if (ok !== true) failures += 1
}

try {
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'acp-preflight', version: '0' },
  })
  check('initialize answers with agent capabilities', typeof init?.agentCapabilities === 'object', init)
  check('no MCP servers are accepted from the host', init?.agentCapabilities !== undefined)

  const created = await request('session/new', { cwd: process.cwd(), mcpServers: [{ type: 'http', url: 'http://127.0.0.1:1/mcp', name: 'preflight' }] })
  const sessionId = created?.sessionId
  check('session/new returns a session id', typeof sessionId === 'string' && sessionId.startsWith('acp-'), { sessionId })

  let status
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    status = await fetch(`${hub}/ext/status`).then(response => response.json()).catch(() => undefined)
    if (status?.connected === true) break
    await sleep(400)
  }
  check('the adapter hosts the hub', status !== undefined, { hub })
  check('the browser extension attached to it', status?.connected === true, status?.client ?? { hint: 'the extension polls this port; keep a chatgpt.com tab open' })

  if (typeof prompt === 'string' && prompt.trim() !== '') {
    const turn = request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt.trim() }] }, 300_000)
    const answer = await turn
    const chunks = notifications
      .filter(message => message.method === 'session/update')
      .map(message => message.params?.update)
      .filter(update => update?.sessionUpdate === 'agent_message_chunk')
      .map(update => update.content?.text ?? '')
    check('session/prompt returns end_turn', answer?.stopReason === 'end_turn', { stopReason: answer?.stopReason })
    check('the answer arrived over session/update', chunks.length > 0, { chunks: chunks.length, chars: chunks.join('').length, text: chunks.join('').slice(0, 200) })
  }

  notify('session/close', { sessionId, ...{} })
  say({ ok: failures === 0, phase: 'summary', failures })
  process.exitCode = failures === 0 ? 0 : 1
} catch (error) {
  say({ ok: false, reason: String(error?.message ?? error) })
  process.exitCode = 1
} finally {
  child.stdin.end()
  await sleep(100)
  child.kill()
  if (stderr.trim() !== '') say({ phase: 'adapter-log-tail', lines: stderr.trim().split(/\r?\n/).slice(-6) })
}
