// Diagnostics go to stderr (DS Bot spawns the agent with stderr inherited) and,
// when configured, to a JSON-lines file. stdout belongs to the ACP protocol.

import { appendFileSync } from 'node:fs'

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }

export function createLogger({ level = 'info', path, sink = process.stderr } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info
  const log = (at, message, fields = {}) => {
    if ((LEVELS[at] ?? LEVELS.info) > threshold) return
    const line = JSON.stringify({
      at: new Date().toISOString(),
      level: at,
      component: 'chatgpt-web-adapter',
      message,
      ...fields,
    })
    try {
      sink.write(`${line}\n`)
    } catch {}
    if (path !== undefined) {
      try {
        appendFileSync(path, `${line}\n`)
      } catch {}
    }
  }
  return log
}
