// Newline-delimited JSON-RPC 2.0, the framing ACP uses on stdio.
// One message per line, both directions; no Content-Length headers.

export const JSONRPC_VERSION = '2.0'
export const PARSE_ERROR = -32700
export const INVALID_REQUEST = -32600
export const METHOD_NOT_FOUND = -32601
export const INVALID_PARAMS = -32602
export const INTERNAL_ERROR = -32603

export function frame(message) {
  return `${JSON.stringify(message)}\n`
}

export function parseFrame(line) {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  const decoded = JSON.parse(trimmed)
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw Object.assign(new Error('JSON-RPC message must be an object'), { code: PARSE_ERROR })
  }
  return decoded
}

/** Writes responses and notifications towards the client. */
export class Peer {
  #write
  #log

  constructor({ write, log = () => {} }) {
    if (typeof write !== 'function') throw new TypeError('Peer needs a write function')
    this.#write = write
    this.#log = log
  }

  notify(method, params) {
    this.#write(frame({ jsonrpc: JSONRPC_VERSION, method, ...(params === undefined ? {} : { params }) }))
  }

  reply(id, result) {
    if (id === undefined || id === null) return
    this.#write(frame({ jsonrpc: JSONRPC_VERSION, id, result: result ?? {} }))
  }

  fail(id, code, message, data) {
    if (id === undefined || id === null) return
    this.#write(frame({
      jsonrpc: JSONRPC_VERSION,
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    }))
  }
}
