// Account-level cooldown, mirroring the reference CLI's rule: hits escalate
// 5 -> 15 -> 30 minutes, a running cooldown is never shortened, and an hour of
// quiet starts the ladder over.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

const COOLDOWNS_SECONDS = [5 * 60, 15 * 60, 30 * 60]
const REPEAT_WINDOW_MS = 60 * 60 * 1000

export class Throttle {
  #path
  #log
  #cooldowns
  #windowMs
  #now
  #loaded
  #writing = Promise.resolve()

  constructor({ path, log = () => {}, cooldowns = COOLDOWNS_SECONDS, windowMs = REPEAT_WINDOW_MS, now = () => Date.now() } = {}) {
    this.#path = path
    this.#log = log
    this.#cooldowns = cooldowns
    this.#windowMs = windowMs
    this.#now = now
  }

  get path() {
    return this.#path
  }

  async check() {
    const state = await this.#load()
    const now = this.#now()
    const until = Number(state.until ?? 0)
    if (until > now) {
      return { blocked: true, retryAfterMs: until - now, hits: Number(state.hits ?? 0) }
    }
    return { blocked: false, retryAfterMs: 0, hits: Number(state.hits ?? 0) }
  }

  async record() {
    const state = await this.#load()
    const now = this.#now()
    const lastHit = Number(state.lastHit ?? 0)
    const previousHits = Number(state.hits ?? 0)
    const hits = previousHits > 0 && now - lastHit <= this.#windowMs ? previousHits + 1 : 1
    const step = this.#cooldowns[Math.min(hits - 1, this.#cooldowns.length - 1)] * 1000
    const until = Math.max(Number(state.until ?? 0), now + step)
    const next = { version: 1, hits, lastHit: now, until }
    this.#loaded = next
    await this.#persist(next)
    this.#log('warn', 'account cooldown recorded', { hits, retryAfterMs: until - now })
    return { hits, until }
  }

  async reset() {
    const next = { version: 1, hits: 0, lastHit: 0, until: 0 }
    this.#loaded = next
    await this.#persist(next)
    return next
  }

  async #load() {
    if (this.#loaded !== undefined) return this.#loaded
    try {
      const decoded = JSON.parse(await readFile(this.#path, 'utf8'))
      if (decoded === null || typeof decoded !== 'object') throw new Error('not an object')
      this.#loaded = {
        version: 1,
        hits: Number(decoded.hits ?? 0),
        lastHit: Number(decoded.lastHit ?? 0),
        until: Number(decoded.until ?? 0),
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#log('warn', 'throttle file unreadable, starting clean', { error: String(error?.message ?? error) })
      this.#loaded = { version: 1, hits: 0, lastHit: 0, until: 0 }
    }
    return this.#loaded
  }

  async #persist(state) {
    const directory = dirname(this.#path)
    const temporary = `${this.#path}.tmp-${process.pid}-${randomUUID()}`
    this.#writing = this.#writing.then(async () => {
      await mkdir(directory, { recursive: true })
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.#path)
    })
    return await this.#writing
  }
}
