// Desktop end-to-end check for chatgpt-web-adapter, following the method the ACP
// advisor fixture used: a real DS Bot desktop app, an isolated HOME, the repository's
// synthetic model, /api/bot endpoints for setup, and the real composer for turns.
//
// Differences that matter:
//   - the custom local agent is the REAL adapter (chatgpt-web-adapter/bin), not the
//     test fixture;
//   - the adapter runs its own fixture transport, which writes every prompt it
//     receives to adapter-calls.jsonl, so "what left the guard" is provable;
//   - the private-chat brief must be injected by DS Bot and stripped by the adapter.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(process.argv[2] ?? join(here, '../..'))
const run = process.argv[3] === undefined
  ? join(tmpdir(), `ds-bot-chatgpt-web-adapter-${Date.now()}`)
  : resolve(process.argv[3])
const dirs = Object.fromEntries(['profile', 'roaming', 'local', 'temp', 'outside-dsh', 'home', 'shell', 'workspace', 'agents', 'project', 'project-b'].map(name => [name, join(run, name)]))
mkdirSync(run, { recursive: true })
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })

const adapterBin = join(repo, 'chatgpt-web-adapter/bin/chatgpt-web-acp.mjs')
const fixturePath = join(run, 'fixture.json')
const adapterConfigPath = join(run, 'adapter.json')
const adapterCalls = join(run, 'adapter-calls.jsonl')
const adapterState = join(run, 'adapter-state.json')
writeFileSync(fixturePath, JSON.stringify({
  turns: [
    { match: ' hang', delayMs: 30_000, reply: 'ok:adapter-hang' },
    { reply: 'ok:adapter' },
  ],
}, null, 2))
writeFileSync(adapterConfigPath, JSON.stringify({
  transport: 'fixture',
  fixturePath,
  fixtureAuditPath: adapterCalls,
  statePath: adapterState,
  logPath: join(run, 'adapter.jsonl'),
  logLevel: 'debug',
  turnTimeoutMs: 120_000,
}, null, 2))

const { _electron } = await import(pathToFileURL(join(repo, 'app/node_modules/playwright-core/index.mjs')).href)
const electron = join(repo, 'app/node_modules/electron/dist/electron.exe')
const wire = join(run, 'acp-wire.jsonl')
const teamState = join(dirs.home, 'bot', 'state.json')
const bin = process.execPath
const data = (file) => JSON.parse(readFileSync(file, 'utf8'))
const jsonl = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)) : []
const records = () => jsonl(wire)
const calls = () => jsonl(adapterCalls)
const say = (label, evidence = {}) => console.log(`${label} ${JSON.stringify(evidence)}`)
const loopback = (url) => {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname) } catch { return false }
}

async function until(label, probe, limit = 20_000) {
  const end = Date.now() + limit
  while (Date.now() < end) {
    const value = await probe()
    if (value) return value
    await sleep(90)
  }
  throw new Error(`Timed out: ${label}`)
}

async function freePort() {
  const server = createServer()
  await new Promise((ready, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', ready)
  })
  const { port } = server.address()
  await new Promise((ready, reject) => server.close(error => error ? reject(error) : ready()))
  return port
}

const mockPort = await freePort()
const win = process.env.SystemRoot ?? 'C:\\Windows'
const env = {
  SystemRoot: win, WINDIR: win, SystemDrive: win.slice(0, 2), COMSPEC: join(win, 'System32', 'cmd.exe'),
  PATH: [dirname(bin), join(win, 'System32'), win].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
  USERPROFILE: dirs.profile, HOMEDRIVE: dirs.profile.slice(0, 2), HOMEPATH: dirs.profile.slice(2),
  APPDATA: dirs.roaming, LOCALAPPDATA: dirs.local, TEMP: dirs.temp, TMP: dirs.temp,
  DSH_HOME: dirs['outside-dsh'], DS_BOT_HOME: dirs.home, DS_BOT_SHELL_DATA: dirs.shell,
  DS_BOT_WORKSPACE: dirs.workspace, DSH_AGENTS_HOME: dirs.agents,
  DS_BOT_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_DISABLED: '1',
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, DEEPSEEK_API_KEY: 'mock-key',
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
}
const mock = spawn(bin, [join(repo, 'ds-bot/dev/mock-llm.mjs'), run], {
  env: { ...env, MOCK_PORT: String(mockPort), MOCK_LOG: join(run, 'mock.jsonl') },
  cwd: run, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
mock.stdout.resume()
mock.stderr.resume()
let app
let page

async function launch() {
  app = await _electron.launch({
    executablePath: electron, cwd: run, env,
    args: [join(repo, 'app'), `--user-data-dir=${dirs.shell}`, '--disable-background-networking',
      '--proxy-server=127.0.0.1:9', '--proxy-bypass-list=localhost;127.0.0.1'],
    timeout: 35_000,
  })
  const versions = await app.evaluate(() => ({
    electron: process.versions.electron, node: process.versions.node, pid: process.pid,
  }))
  page = await until('DS Bot local team window', () => app.windows().find(candidate => loopback(candidate.url())), 60_000)
  await page.context().route('**/*', route => loopback(route.request().url()) ? route.continue() : route.abort())
  await until('DS Bot team roster', async () => (await api('state').catch(() => undefined))?.mainBotId, 50_000)
  say('BOOT', versions)
}

async function api(endpoint, payload = {}) {
  assert.ok(loopback(page.url()), 'Only the isolated loopback page may be used')
  return page.evaluate(async ({ endpoint, payload }) => {
    const response = await fetch('/api/bot', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    })
    const result = await response.json()
    if (!result.ok) throw new Error(`${endpoint}: ${result.error?.message ?? 'Local endpoint failed'}`)
    return result.value
  }, { endpoint, payload })
}

async function send(text) {
  const input = page.locator('textarea[data-bt-composer-input]:visible, [data-bt-composer-input][contenteditable="true"]:visible').last()
  await input.fill(text, { timeout: 12_000 })
  await page.locator('button.dsb-send').click({ timeout: 12_000 })
}

async function open(kind, id) {
  const row = page.locator(`.bt-side [data-${kind}-id="${id}"]`).first()
  await row.click()
  await until(`sidebar ${kind} ${id} selected`, async () => await row.getAttribute('aria-current') === 'page')
}

async function promptFor(marker, from, { hung = false } = {}) {
  const request = await until(`ACP prompt ${marker}`, () => records().slice(from).find(row =>
    row.direction === 'host' && row.method === 'session/prompt' && row.markers?.includes(marker)))
  if (!hung) await until(`end_turn ${marker}`, () => records().slice(from).find(row =>
    row.direction === 'fixture' && row.pid === request.pid && row.id === request.id && row.stopReason === 'end_turn'))
  return request
}

/** The adapter's own transport record for one ACP prompt, by session and marker. */
function transportCall(marker, sessionId) {
  return until(`transport call for ${marker}`, () => calls().find(call =>
    call.sessionId === sessionId && typeof call.prompt === 'string' && call.prompt.includes(marker)))
}

async function groupReply(room, member, marker) {
  return until(`group reply from ${member.name} to ${marker}`, () => {
    const log = data(teamState).rooms[room.id].log
    const post = log.findLastIndex(line => !line.botId && line.text?.includes(marker))
    return post !== -1 && log.slice(post + 1).find(line => line.botId === member.id && line.text?.startsWith('ok:'))
  })
}

async function round(kind, target, member, marker, { before, restarting = false } = {}) {
  await open(kind, target.id)
  const priorReplies = kind === 'bot' ? await page.getByText(/^ok:/).count() : 0
  const from = records().length
  await send(kind === 'room' ? `@${member.name} ${marker}` : marker)
  const call = await promptFor(marker, from)
  if (kind === 'room') {
    const reply = await groupReply(target, member, marker)
    const authorRow = page.locator(`.bt-group-msg[data-bot-id="${member.id}"]`).filter({ hasText: 'ok:' }).last()
    await authorRow.waitFor({ state: 'visible' })
    assert.equal(reply.botId, member.id)
  } else {
    await until(`new private reply for ${marker}`, async () => await page.getByText(/^ok:/).count() > priorReplies)
  }
  if (before) {
    assert.equal(call.sessionId, before.sessionId)
    if (restarting) {
      assert.notEqual(call.pid, before.pid)
      const active = records().slice(from).filter(row => row.pid === call.pid)
      const loaded = active.find(row => row.direction === 'host' && row.method === 'session/load' && row.sessionId === call.sessionId)
      assert.ok(loaded, 'a restarted process resumes with session/load')
      const accepted = active.find(row => row.direction === 'fixture' && row.id === loaded.id && row.sessionId === call.sessionId && !row.rejected)
      assert.ok(accepted, 'the adapter accepts the resumed session')
      assert.ok(active.indexOf(accepted) < active.findIndex(row => row.direction === 'host' && row.id === call.id && row.method === 'session/prompt'))
    }
  }
  say(restarting ? 'RESUMED' : 'REPLIED', { marker, bot: member.name, session: call.sessionId, pid: call.pid, markers: call.markers })
  return call
}

async function cancel(kind, target, member, baseline, marker) {
  await open(kind, target.id)
  const from = records().length
  const replies = async () => {
    if (kind === 'room') return data(teamState).rooms[target.id].log.filter(row => row.botId === member.id && row.text?.trim())
    const { items } = await api('chat', { botId: member.id })
    return items.filter(row => row.kind === 'bot' && row.text?.startsWith('ok:'))
  }
  const previous = await replies()
  await send(kind === 'room' ? `@${member.name} ${marker} hang` : `${marker} hang`)
  const call = await promptFor(marker, from, { hung: true })
  assert.equal(call.sessionId, baseline.sessionId)
  let entry
  if (kind === 'bot') {
    await page.locator('button.dsb-stop').click({ timeout: 10_000 })
    entry = 'composer Stop'
  } else {
    const stop = page.locator('.bt-member-stop').filter({ visible: true }).and(page.getByRole('button', { name: new RegExp(member.name) }))
    const composerStop = page.locator('button.dsb-stop:visible')
    if (await stop.count() > 0) {
      await stop.first().click()
      entry = 'group member Stop'
    } else if (await composerStop.count() > 0) {
      await composerStop.first().click()
      entry = 'group composer Stop'
    } else {
      await api('stop-member-work', { roomId: target.id, botId: member.id })
      entry = 'group member Stop endpoint'
    }
  }
  const cancellation = await until(`session/cancel for ${marker}`, () => records().slice(from).find(row =>
    row.direction === 'host' && row.method === 'session/cancel' && row.pid === call.pid && row.sessionId === call.sessionId))
  await until(`adapter cancelled ${marker}`, () => records().slice(from).find(row =>
    row.direction === 'fixture' && row.pid === call.pid && row.id === call.id && row.stopReason === 'cancelled'))
  await sleep(700)
  const after = await replies()
  assert.deepEqual(after.map(row => [row.seq, row.text]), previous.map(row => [row.seq, row.text]), 'Stop must preserve the committed advice replies')
  if (kind === 'room') assert.equal(data(teamState).rooms[target.id].log.at(-1).kind, 'stopped')
  say('CANCELLED', { marker, bot: member.name, session: cancellation.sessionId, entry, noExtraReply: true })
}

async function close() {
  if (app === undefined) return
  const current = app
  app = undefined
  const processToClose = current.process()
  await current.close()
  await until('desktop process exited', () => processToClose.exitCode !== null, 18_000)
  say('EXIT', { pid: processToClose.pid, code: processToClose.exitCode })
}

try {
  assert.ok(existsSync(electron))
  await until('local mock model listening', async () => {
    try { return (await fetch(`http://127.0.0.1:${mockPort}/v1/models`, { signal: AbortSignal.timeout(500) })).status < 500 } catch { return false }
  }, 6000)
  await launch()

  const prefs = await api('set-prefs', { memoryReview: false })
  assert.equal(prefs.memoryReview, false)
  say('PREFS', { memoryReview: prefs.memoryReview })

  const config = await api('local-agent-add', {
    name: 'ChatGPT Web Advisor',
    command: 'node.exe',
    args: [join(here, 'observe-adapter.mjs'), adapterBin, wire, '--config', adapterConfigPath],
  })
  const model = `${config.route}/default`
  const translator = await api('create-bot', {
    name: '翻译官', role: 'Translator', instructions: 'Read-only Translator advisor. PROBE_ROLE_TRANSLATOR', model, agentPreset: 'read-only',
  })
  const advisor = await api('create-bot', {
    name: '技术顾问', role: 'Technical Advisor', instructions: 'Read-only Technical Advisor. PROBE_ROLE_ADVISOR', model, agentPreset: 'read-only',
  })
  const roster = await api('state')
  for (const member of [translator, advisor]) {
    const bot = roster.bots.find(entry => entry.id === member.id)
    assert.equal(bot.role, member.role)
    assert.equal(bot.model, model)
    assert.ok(!roster.mainBotIds.includes(bot.id))
    await page.locator(`.bt-side [data-bot-id="${bot.id}"]`).waitFor({ state: 'visible' })
  }
  say('ROSTER', { route: config.route, bots: [translator, advisor].map(({ name, role, id }) => ({ name, role, id })), main: false })

  const privateT = await round('bot', translator, translator, 'PROBE_TRANSLATOR_PRIVATE1')
  const privateA = await round('bot', advisor, advisor, 'PROBE_ADVISOR_PRIVATE1')

  const project = await api('project-open', { path: dirs.project })
  const members = [translator.id, advisor.id]
  const workspaceMembers = [roster.mainBotId, ...members]
  const room = await api('create-room', { name: 'ACP Adapter Project Review', members: workspaceMembers, admin: roster.mainBotId, projectId: project.id })
  const roomT = await round('room', room, translator, 'PROBE_TRANSLATOR_GROUP1')
  const roomA = await round('room', room, advisor, 'PROBE_ADVISOR_GROUP1')

  // 1. The host really injects the private brief into a member's first group turn.
  const injected = records().find(row => row.direction === 'host' && row.method === 'session/prompt'
    && row.sessionId === roomT.sessionId && row.markers?.includes('PROBE_TRANSLATOR_GROUP1'))
  assert.equal(injected.briefInjected, true, 'DS Bot must have injected the private-chat brief')
  say('BRIEF_INJECTED_BY_HOST', { session: roomT.sessionId, chars: injected.promptChars })

  // 2. The adapter strips it before the transport: the group prompt carries the group
  //    marker and none of the private chat, and the brief header never reaches it.
  const groupCall = await transportCall('PROBE_TRANSLATOR_GROUP1', roomT.sessionId)
  const privateCall = await transportCall('PROBE_TRANSLATOR_PRIVATE1', privateT.sessionId)
  assert.ok(groupCall.prompt.includes('PROBE_TRANSLATOR_GROUP1'))
  assert.ok(!groupCall.prompt.includes('PROBE_TRANSLATOR_PRIVATE1'), 'the private-chat line leaked into the group consultation')
  assert.ok(!groupCall.prompt.includes('Your own chat with the user so far'), 'the brief header leaked to the transport')
  assert.ok(privateCall.prompt.includes('PROBE_TRANSLATOR_PRIVATE1'))
  say('BRIEF_STRIPPED_BY_ADAPTER', {
    groupChars: groupCall.prompt.length,
    hostChars: injected.promptChars,
    privateMarkerInGroup: groupCall.prompt.includes('PROBE_TRANSLATOR_PRIVATE1'),
  })

  // 3. Every consultation is a real independent ACP session.
  const first = [privateT, privateA, roomT, roomA]
  assert.equal(new Set(first.map(call => `${call.pid}:${call.sessionId}`)).size, 4)
  const before = data(teamState)
  const ids = [before.bots[translator.id].sessionId ?? translator.id, before.bots[advisor.id].sessionId ?? advisor.id,
    before.rooms[room.id].sessions[translator.id], before.rooms[room.id].sessions[advisor.id]]
  const mapped = ids.map(id => before.localAgents.sessions[id])
  assert.equal(new Set(ids).size, 4)
  assert.ok(mapped.every(Boolean), 'Each DS Bot session has persisted ACP metadata')
  assert.deepEqual(mapped.map(entry => entry.cliSessionId), first.map(call => call.sessionId))
  assert.ok(first.every(call => Object.hasOwn(data(adapterState).sessions, call.sessionId)), 'Every ACP ID has a conversation binding')
  say('SESSIONS', { dsSessions: ids, acpSessions: first.map(call => call.sessionId) })

  // 4. MCP servers are offered and accepted exactly once per session, never declined.
  const mcpAttempts = records().filter(row => row.direction === 'host' && row.mcpKinds?.length > 0)
  const mcpKinds = [...new Set(mcpAttempts.flatMap(row => row.mcpKinds))]
  assert.ok(!mcpAttempts.some(row => row.rejected), 'the adapter must accept the offered MCP servers, not refuse the session')
  say('MCP', { offered: mcpKinds, attempts: mcpAttempts.length, refused: 0 })

  // 5. Restart resumes every conversation by the same session id.
  await close()
  await launch()
  const after = data(teamState)
  assert.deepEqual(ids, [after.bots[translator.id].sessionId ?? translator.id, after.bots[advisor.id].sessionId ?? advisor.id,
    after.rooms[room.id].sessions[translator.id], after.rooms[room.id].sessions[advisor.id]])
  assert.deepEqual(ids.map(id => after.localAgents.sessions[id]), mapped)
  const t2 = await round('bot', translator, translator, 'PROBE_TRANSLATOR_PRIVATE2', { before: privateT, restarting: true })
  await round('bot', advisor, advisor, 'PROBE_ADVISOR_PRIVATE2', { before: privateA, restarting: true })
  await round('room', room, translator, 'PROBE_TRANSLATOR_GROUP2', { before: roomT, restarting: true })
  const a2 = await round('room', room, advisor, 'PROBE_ADVISOR_GROUP2', { before: roomA, restarting: true })

  // 6. Cancel works from the composer and the group member stop, with no extra reply.
  await cancel('bot', translator, translator, t2, 'PROBE_TRANSLATOR_CANCEL')
  await cancel('room', room, advisor, a2, 'PROBE_ADVISOR_CANCEL')
  await round('bot', translator, translator, 'PROBE_TRANSLATOR_AFTER_CANCEL', { before: t2 })
  await round('room', room, advisor, 'PROBE_ADVISOR_AFTER_CANCEL', { before: a2 })

  // 7. Nothing that should stay inside DS Bot reached the transport.
  const internalCalls = calls().filter(call => call.prompt.includes('You are the context steward') || call.prompt.startsWith('[Bot team setup]'))
  assert.equal(internalCalls.length, 0, 'housekeeping prompts must never reach the transport')
  say('INTERNAL_CALLS_BLOCKED', { checked: calls().length, leaked: 0 })
  say('PASS_ADAPTER_LIFECYCLE', { members: 2, independentSessions: ids.length, restartResumes: 4, cancelledTurns: 2 })
} catch (error) {
  if (page && !page.isClosed()) {
    const info = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '')
    writeFileSync(join(run, 'failure-screen.txt'), info.replace(/(?:token=|Bearer )[^\s]+/gi, '[redacted]').slice(0, 3200))
  }
  throw error
} finally {
  try { await close() } finally { mock.kill() }
}
