#!/usr/bin/env node
// Entry point DS Bot starts as a custom local agent:
//   command: node
//   args:    <this checkout>/chatgpt-web-adapter/bin/chatgpt-web-acp.mjs
// stdout carries ACP frames only; every diagnostic goes to stderr.

import { loadConfig } from '../src/config.js'
import { createLogger } from '../src/log.js'
import { SessionStore } from '../src/sessions.js'
import { AdvisorAgent } from '../src/agent.js'
import { AcpServer } from '../src/acp-server.js'
import { createTransport } from '../src/transport/index.js'

const config = loadConfig({
  warn: (at, message, fields) => process.stderr.write(`${JSON.stringify({ level: at, message, ...fields })}\n`),
})
const log = createLogger({ level: config.logLevel, path: config.logPath })

const store = new SessionStore({ path: config.statePath, log })
const transport = await createTransport(config, log)
const agent = new AdvisorAgent({
  transport,
  store,
  guard: config.guard,
  log,
  streaming: config.streaming,
  turnTimeoutMs: config.turnTimeoutMs,
})
const server = new AcpServer({ agent, input: process.stdin, output: process.stdout, log }).start()

log('info', 'adapter ready', {
  pid: process.pid,
  transport: config.transport,
  statePath: config.statePath,
  streaming: config.streaming,
})

let stopping = false
const stop = async (why) => {
  if (stopping) return
  stopping = true
  log('info', 'adapter stopping', { why })
  await server.stop().catch(() => {})
  process.exit(0)
}

process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))
process.stdin.on('end', () => void stop('stdin closed'))
process.stdout.on('error', () => void stop('stdout closed'))
