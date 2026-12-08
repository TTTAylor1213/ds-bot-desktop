// Configuration by environment variable or a JSON file (`--config <path>`).
// Everything has a safe default: the adapter starts on the fixture transport, so a
// misconfiguration can never spend the signed-in account's next message.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function flagValue(argv, name) {
  const at = argv.indexOf(`--${name}`)
  if (at === -1) return undefined
  const value = argv[at + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

function readJson(path, log) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    log?.('warn', 'config file not readable, using defaults', { path, error: String(error?.message ?? error) })
    return {}
  }
}

function intOr(value, fallback) {
  const number = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

function boolOr(value, fallback) {
  if (value === undefined) return fallback
  return /^(1|true|yes|on)$/i.test(String(value))
}

export function loadConfig({ env = process.env, argv = process.argv.slice(2), warn } = {}) {
  const configPath = flagValue(argv, 'config') ?? env.CWA_CONFIG
  const file = configPath === undefined ? {} : readJson(configPath, warn)

  const statePath = env.CWA_STATE_PATH
    ?? file.statePath
    ?? join(homedir(), '.chatgpt-web-adapter', 'state.json')

  const transport = String(env.CWA_TRANSPORT ?? file.transport ?? 'fixture').toLowerCase()
  const markers = env.CWA_INTERNAL_MARKERS !== undefined
    ? safelyParseMarkers(env.CWA_INTERNAL_MARKERS, warn)
    : (Array.isArray(file.internalMarkers) ? file.internalMarkers : undefined)

  return {
    statePath,
    transport,
    fixturePath: env.CWA_FIXTURE_PATH ?? file.fixturePath,
    fixtureAuditPath: env.CWA_FIXTURE_AUDIT ?? file.fixtureAuditPath,
    bridge: {
      url: (env.CWA_BRIDGE_URL ?? file.bridge?.url ?? 'http://127.0.0.1:8791').replace(/\/$/, ''),
      pollMs: intOr(env.CWA_BRIDGE_POLL_MS ?? file.bridge?.pollMs, 250),
      requestTimeoutMs: intOr(env.CWA_BRIDGE_TIMEOUT_MS ?? file.bridge?.requestTimeoutMs, 15_000),
    },
    // The extension route: the adapter hosts this port and the extension attaches.
    extension: {
      port: intOr(env.CWA_EXT_PORT ?? file.extension?.port, 8791),
      host: String(env.CWA_EXT_HOST ?? file.extension?.host ?? '127.0.0.1'),
      pollMs: intOr(env.CWA_EXT_POLL_MS ?? file.extension?.pollMs, 250),
    },
    // The CDP transport owns a browser and a profile of its own.
    profileDir: env.CWA_PROFILE_DIR ?? file.profileDir ?? join(homedir(), '.chatgpt-web-adapter', 'browser'),
    browserPath: env.CWA_BROWSER_PATH ?? file.browserPath,
    headless: boolOr(env.CWA_HEADLESS ?? file.headless, false),
    throttlePath: env.CWA_THROTTLE_PATH ?? file.throttlePath ?? join(homedir(), '.chatgpt-web-adapter', 'throttle.json'),
    cdpPollMs: intOr(env.CWA_POLL_MS ?? file.pollMs, 2000),
    guard: {
      stripPrivateBrief: boolOr(env.CWA_STRIP_PRIVATE_BRIEF ?? file.stripPrivateBrief, true),
      ...(markers === undefined ? {} : { internalMarkers: markers }),
    },
    streaming: boolOr(env.CWA_STREAMING ?? file.streaming, false),
    turnTimeoutMs: intOr(env.CWA_TURN_TIMEOUT_MS ?? file.turnTimeoutMs, 180_000),
    logLevel: String(env.CWA_LOG_LEVEL ?? file.logLevel ?? 'info').toLowerCase(),
    logPath: env.CWA_LOG_PATH ?? file.logPath,
  }
}

function safelyParseMarkers(raw, warn) {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.map(String)
  } catch (error) {
    warn?.('warn', 'CWA_INTERNAL_MARKERS is not JSON, keeping the defaults', { error: String(error?.message ?? error) })
  }
  return undefined
}
