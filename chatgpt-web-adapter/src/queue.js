// One request at a time, because a signed-in browser can only drive one composer.
// Later requests wait in arrival order; a waiter that is aborted leaves the queue
// without ever holding the slot.

export function abortReason(signal) {
  if (signal?.reason !== undefined) return signal.reason
  return Object.assign(new Error('operation aborted'), { code: 'ABORTED' })
}

export class SerialQueue {
  #busy = false
  #waiters = []

  get depth() {
    return this.#waiters.length
  }

  get busy() {
    return this.#busy
  }

  async acquire(signal) {
    if (signal?.aborted === true) throw abortReason(signal)
    if (!this.#busy) {
      this.#busy = true
      return this.#release()
    }
    return await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: undefined }
      if (signal !== undefined) {
        waiter.onAbort = () => {
          const at = this.#waiters.indexOf(waiter)
          if (at >= 0) this.#waiters.splice(at, 1)
          reject(abortReason(signal))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.#waiters.push(waiter)
    })
  }

  #release() {
    let released = false
    return () => {
      if (released) return
      released = true
      this.#handOver()
    }
  }

  #handOver() {
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()
      if (waiter === undefined) continue
      if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      if (waiter.signal?.aborted === true) {
        waiter.reject(abortReason(waiter.signal))
        continue
      }
      waiter.resolve(this.#release())
      return
    }
    this.#busy = false
  }
}
