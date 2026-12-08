import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

// Relays the ACP wire between DS Bot and the real adapter, unchanged, and records
// only the evidence the desktop check asserts.
const [adapterBin, audit, ...args] = process.argv.slice(2)
const child = spawn(process.execPath, [adapterBin, ...args], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })

function capture(direction, line) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return
  }
  const promptText = Array.isArray(row.params?.prompt)
    ? row.params.prompt.map(block => block.text ?? '').join('\n')
    : ''
  appendFileSync(audit, `${JSON.stringify({
    pid: child.pid,
    direction,
    method: row.method,
    id: row.id,
    sessionId: row.params?.sessionId ?? row.result?.sessionId,
    mcpKinds: row.params?.mcpServers?.map(server => server.type ?? 'stdio'),
    markers: promptText.match(/\bPROBE_[A-Z0-9_]+\b/g) ?? undefined,
    promptChars: promptText.length || undefined,
    briefInjected: promptText.includes('Your own chat with the user so far') || undefined,
    head: promptText.slice(0, 160) || undefined,
    update: row.params?.update?.sessionUpdate,
    stopReason: row.result?.stopReason,
    rejected: row.error !== undefined || undefined,
  })}\n`)
}

createInterface({ input: process.stdin }).on('line', line => {
  capture('host', line)
  child.stdin.write(`${line}\n`)
}).on('close', () => child.stdin.end())
createInterface({ input: child.stdout }).on('line', line => {
  capture('fixture', line)
  process.stdout.write(`${line}\n`)
})
child.on('exit', code => {
  process.exitCode = code ?? 1
  process.stdin.destroy()
})
