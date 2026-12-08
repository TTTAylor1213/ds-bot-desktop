// The binding between an ACP session and the chatgpt.com conversation it drives.
// It outlives the process: DS Bot resumes with `session/load` after a restart and
// must land in the same conversation instead of starting a new one.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const VERSION = 1

export const SESSION_STATUS = Object.freeze({
  READY: 'ready',
  // A turn was dispatched and its outcome is unknown: never silently continue it,
  // and never resend it. The next turn starts from what the caller sends.
  UNCERTAIN: 'uncertain',
})

function emptyState() {
  return { version: VERSION, sessions: {} }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class SessionStore {
  #path
  #log
  #state
  #loading
  #writing = Promise.resolve()

  constructor({ path, log = () => {} }) {
    this.#path = path
    this.#log = log
  }

  get path() {
    return this.#path
  }

  async get(sessionId) {
    const state = await this.#load()
    const entry = state.sessions[sessionId]
    return entry === undefined ? undefined : { ...entry }
  }

  async list() {
    const state = await this.#load()
    return Object.keys(state.sessions)
  }

  async upsert(sessionId, patch) {
    const state = await this.#load()
    const previous = state.sessions[sessionId] ?? {}
    state.sessions[sessionId] = { ...previous, ...patch, updatedAt: new Date().toISOString() }
    await this.#persist()
    return { ...state.sessions[sessionId] }
  }

  async remove(sessionId) {
    const state = await this.#load()
    if (state.sessions[sessionId] === undefined) return false
    delete state.sessions[sessionId]
    await this.#persist()
    return true
  }

  async #load() {
    if (this.#state !== undefined) return this.#state
    if (this.#loading !== undefined) return await this.#loading
    this.#loading = (async () => {
      try {
        const raw = await readFile(this.#path, 'utf8')
        const decoded = JSON.parse(raw)
        if (!isRecord(decoded) || decoded.version !== VERSION || !isRecord(decoded.sessions)) {
          throw new Error(`adapter state file has an unsupported shape: ${this.#path}`)
        }
        this.#state = { version: VERSION, sessions: { ...decoded.sessions } }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // A corrupt binding file must not be silently replaced: the conversations
          // it named are still out there, and starting over would double-post.
          this.#log('warn', 'state file unreadable, starting empty', { path: this.#path, error: String(error?.message ?? error) })
        }
        this.#state = emptyState()
      }
      return this.#state
    })()
    try {
      return await this.#loading
    } finally {
      this.#loading = undefined
    }
  }

  async #persist() {
    const state = this.#state ?? emptyState()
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
