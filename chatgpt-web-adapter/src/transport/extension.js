// The transport for the browser-extension route: the user's own browser, the user's
// own chatgpt.com session, and the adapter hosting the hub they attach to.
//
// The turn contract is not reimplemented here. The hub speaks the same `v1`
// endpoints as `bridge.js`, so this transport is that already-tested client pointed
// at the hub running in this same process. One contract, one set of polling and
// `afterSend` rules, and a driver that hosts its own server can still attach.

import { BridgeTransport } from './bridge.js'
import { ExtensionHub } from '../extension/hub.js'

export class ExtensionTransport {
  #hub
  #log
  #pollMs
  #ready

  constructor({ port = 8791, host = '127.0.0.1', pollMs = 250, log = () => {} } = {}) {
    this.#log = log
    this.#pollMs = pollMs
    this.#hub = new ExtensionHub({ port, host, log })
    this.#ready = this.#start()
  }

  async #start() {
    const { url } = await this.#hub.start()
    this.#log('info', 'extension transport active: the adapter hosts the hub', { hub: url })
    return new BridgeTransport({ url, pollMs: this.#pollMs, log: this.#log })
  }

  /** Where the extension attaches; also the page a user can open to see the state. */
  get hubUrl() {
    return this.#hub.url
  }

  async health() {
    try {
      return await (await this.#ready).health()
    } catch (error) {
      return { ok: false, code: 'HUB_UNAVAILABLE', message: String(error?.message ?? error) }
    }
  }

  async *generate(request, signal) {
    let bridge
    try {
      bridge = await this.#ready
    } catch (error) {
      yield { type: 'error', requestId: request.requestId, seq: 0, code: 'HUB_UNAVAILABLE', message: String(error?.message ?? error), afterSend: false }
      return
    }
    let seq = 0
    for await (const event of bridge.generate(request, signal)) {
      yield { ...event, seq: seq++ }
    }
  }

  async abort(requestId) {
    try {
      await (await this.#ready).abort(requestId)
    } catch (error) {
      this.#log('warn', 'extension abort failed', { requestId, error: String(error?.message ?? error) })
    }
  }

  async dispose() {
    await (await this.#ready.catch(() => undefined))?.dispose()
    await this.#hub.stop()
  }
}
