import { readFile } from 'node:fs/promises'
import { BridgeTransport } from './bridge.js'
import { ExtensionTransport } from './extension.js'
import { FixtureTransport } from './fixture.js'
import { CdpTransport } from '../browser/cdp-transport.js'
import { ensureBrowser, openChatgptPage } from '../browser/launcher.js'
import { Throttle } from '../browser/throttle.js'

export { BridgeTransport, ExtensionTransport, FixtureTransport, CdpTransport }

export async function createTransport(config, log = () => {}) {
  if (config.transport === 'bridge') {
    return new BridgeTransport({ ...config.bridge, log })
  }
  if (config.transport === 'extension') {
    return new ExtensionTransport({
      port: config.extension.port,
      host: config.extension.host,
      pollMs: config.extension.pollMs,
      log,
    })
  }
  if (config.transport === 'cdp') {
    return createCdpTransport(config, log)
  }
  if (config.transport !== 'fixture') {
    throw new Error(`unknown transport "${config.transport}" (expected fixture, extension, bridge, or cdp)`)
  }
  let script = {}
  if (typeof config.fixturePath === 'string' && config.fixturePath !== '') {
    script = JSON.parse(await readFile(config.fixturePath, 'utf8'))
  }
  log('info', 'fixture transport active (nothing leaves this process)', { path: config.fixturePath ?? '(empty script)' })
  return new FixtureTransport({ script, log, auditPath: config.fixtureAuditPath })
}

function createCdpTransport(config, log) {
  const throttle = new Throttle({ path: config.throttlePath, log })
  let browserPromise
  let pagePromise

  const getPage = async () => {
    if (pagePromise !== undefined) {
      return await pagePromise.catch(error => {
        pagePromise = undefined
        throw error
      })
    }
    pagePromise = (async () => {
      browserPromise ??= ensureBrowser({
        executable: config.browserPath,
        profileDir: config.profileDir,
        headless: config.headless,
        log,
      }).catch(error => {
        browserPromise = undefined
        throw error
      })
      const browser = await browserPromise
      return await openChatgptPage({ wsUrl: browser.wsUrl, log })
    })()
    return await pagePromise
  }

  const closePage = async () => {
    const page = await pagePromise?.catch(() => undefined)
    page?.close()
    pagePromise = undefined
    const browser = await browserPromise?.catch(() => undefined)
    browserPromise = undefined
    browser?.child?.kill()
  }

  log('info', 'cdp transport active', { profileDir: config.profileDir, browserPath: config.browserPath ?? '(auto)' })
  return new CdpTransport({ getPage, closePage, log, pollMs: config.cdpPollMs, throttle })
}
