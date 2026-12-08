// A minimal Chrome DevTools Protocol client: JSON over one WebSocket, request ids,
// and event handlers. Node 22+ ships a global WebSocket, so no dependency.

export class CdpError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'CdpError'
    this.code = code
    this.data = data
  }
}

export class CdpConnection {
  #socket
  #nextId = 1
  #pending = new Map()
  #listeners = new Map()
  #closed = false

  constructor(socket) {
    this.#socket = socket
    socket.addEventListener('message', event => this.#onMessage(event.data))
    socket.addEventListener('close', () => this.#closeAll(new CdpError('CDP socket closed', 'CDP_CLOSED')))
    socket.addEventListener('error', () => this.#closeAll(new CdpError('CDP socket failed', 'CDP_SOCKET')))
  }

  static async open(url, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 15_000 } = {}) {
    if (typeof WebSocketImpl !== 'function') throw new CdpError('this Node has no WebSocket', 'CDP_NO_WEBSOCKET')
    const socket = new WebSocketImpl(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError(`CDP socket did not open in ${timeoutMs} ms`, 'CDP_TIMEOUT')), timeoutMs)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      socket.addEventListener('error', event => {
        clearTimeout(timer)
        reject(new CdpError(`CDP socket error: ${String(event?.message ?? 'unknown')}`, 'CDP_SOCKET'))
      }, { once: true })
    })
    return new CdpConnection(socket)
  }

  send(method, params = {}, { timeoutMs = 20_000 } = {}) {
    if (this.#closed) return Promise.reject(new CdpError('CDP connection is closed', 'CDP_CLOSED'))
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.#pending.delete(id)
            reject(new CdpError(`CDP ${method} timed out after ${timeoutMs} ms`, 'CDP_TIMEOUT'))
          }, timeoutMs)
        : undefined
      timer?.unref?.()
      this.#pending.set(id, { resolve, reject, timer, method })
      try {
        this.#socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(new CdpError(`CDP send failed: ${String(error?.message ?? error)}`, 'CDP_SOCKET'))
      }
    })
  }

  on(method, handler) {
    const set = this.#listeners.get(method) ?? new Set()
    set.add(handler)
    this.#listeners.set(method, set)
    return () => set.delete(handler)
  }

  close() {
    if (this.#closed) return
    this.#closeAll(new CdpError('CDP connection closed', 'CDP_CLOSED'))
    try {
      this.#socket.close()
    } catch {}
  }

  get closed() {
    return this.#closed
  }

  #closeAll(error) {
    if (this.#closed) return
    this.#closed = true
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }

  #onMessage(raw) {
    let message
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    } catch {
      return
    }
    if (message.id !== undefined) {
      const entry = this.#pending.get(message.id)
      if (entry === undefined) return
      this.#pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error !== undefined) {
        entry.reject(new CdpError(`CDP ${entry.method}: ${message.error.message}`, 'CDP_ERROR', message.error))
      } else {
        entry.resolve(message.result ?? {})
      }
      return
    }
    const handlers = this.#listeners.get(message.method)
    if (handlers === undefined) return
    for (const handler of handlers) {
      try {
        handler(message.params ?? {})
      } catch {}
    }
  }
}

/** Evaluates a JS expression in the page and returns its JSON value. */
export async function evaluate(connection, expression, { timeoutMs = 20_000, userGesture = true } = {}) {
  const result = await connection.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture,
  }, { timeoutMs })
  if (result?.exceptionDetails !== undefined) {
    const text = result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text ?? 'page script threw'
    throw new CdpError(`page script failed: ${String(text).slice(0, 200)}`, 'PAGE_SCRIPT')
  }
  return result?.result?.value
}
