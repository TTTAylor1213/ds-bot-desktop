import { readFile } from 'node:fs/promises'
import { BridgeTransport } from './bridge.js'
import { FixtureTransport } from './fixture.js'

export { BridgeTransport, FixtureTransport }

export async function createTransport(config, log = () => {}) {
  if (config.transport === 'bridge') {
    return new BridgeTransport({ ...config.bridge, log })
  }
  if (config.transport !== 'fixture') {
    throw new Error(`unknown transport "${config.transport}" (expected fixture or bridge)`)
  }
  let script = {}
  if (typeof config.fixturePath === 'string' && config.fixturePath !== '') {
    script = JSON.parse(await readFile(config.fixturePath, 'utf8'))
  }
  log('info', 'fixture transport active (nothing leaves this process)', { path: config.fixturePath ?? '(empty script)' })
  return new FixtureTransport({ script, log, auditPath: config.fixtureAuditPath })
}
