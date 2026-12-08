// ACP over stdio: one JSON-RPC message per line, responses to requests, and
// session/update notifications while a turn runs.

import { createInterface } from 'node:readline'
import {
  INTERNAL_ERROR,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  Peer,
  parseFrame,
} from './wire.js'

const NOTIFICATIONS = new Set(['session/cancel'])

export class AcpServer {
  #agent
  #input
  #output
  #log
  #peer
  #reader
  #closed = false

  constructor({ agent, input, output, log = () => {} }) {
    this.#agent = agent
    this.#input = input
    this.#output = output
    this.#log = log
    this.#peer = new Peer({ write: line => output.write(line), log })
  }

  start() {
    this.#reader = createInterface({ input: this.#input, crlfDelay: Infinity })
    this.#reader.on('line', line => {
      void this.#onLine(line)
    })
    this.#reader.on('close', () => this.#shutdown())
    this.#input.on?.('close', () => this.#shutdown())
    this.#input.resume?.()
    return this
  }

  async stop() {
    if (this.#closed) return
    this.#closed = true
    this.#reader?.close()
    await this.#agent.dispose()
  }

  async #onLine(line) {
    let message
    try {
      message = parseFrame(line)
    } catch (error) {
      this.#peer.fail(null, error?.code ?? PARSE_ERROR, String(error?.message ?? error))
      return
    }
    if (message === undefined) return
    const id = message.id
    const method = message.method
    if (typeof method !== 'string') {
      // A response to something we never asked: nothing to do.
      return
    }
    if (NOTIFICATIONS.has(method)) {
      try {
        await this.#dispatch(method, message.params ?? {})
      } catch (error) {
        this.#log('warn', 'notification failed', { method, error: String(error?.message ?? error) })
      }
      return
    }
    try {
      const result = await this.#dispatch(method, message.params ?? {}, id)
      this.#peer.reply(id, result)
    } catch (error) {
      const code = error?.code !== undefined && typeof error.code === 'number' ? error.code : INTERNAL_ERROR
      if (code === INTERNAL_ERROR) {
        this.#log('error', 'request failed', { method, error: String(error?.message ?? error) })
      }
      this.#peer.fail(id, code, String(error?.message ?? error), error?.data)
    }
  }

  async #dispatch(method, params, id) {
    switch (method) {
      case 'initialize':
        return this.#agent.initialize()
      case 'authenticate':
        return {}
      case 'session/new':
        return await this.#agent.newSession(params)
      case 'session/load':
        return await this.#agent.loadSession(params)
      case 'session/close':
        return await this.#agent.closeSession(params)
      case 'session/cancel':
        return await this.#agent.cancel(params)
      case 'session/set_mode':
      case 'session/set_model':
      case 'session/set_config_option':
        // No modes, models, or config options are advertised, so a compliant client
        // never asks; accepting keeps a probing one from failing the open.
        return {}
      case 'session/prompt': {
        const sessionId = params.sessionId
        const emit = chunk => {
          if (typeof chunk?.text !== 'string' || chunk.text === '') return
          this.#peer.notify('session/update', {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: chunk.text },
            },
          })
        }
        return await this.#agent.prompt(params, { emit, id })
      }
      case 'adapter/status':
        return await this.#agent.status()
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: METHOD_NOT_FOUND })
    }
  }

  #shutdown() {
    if (this.#closed) return
    this.#closed = true
    this.#agent.dispose().catch(error => this.#log('warn', 'dispose failed', { error: String(error?.message ?? error) }))
  }
}
