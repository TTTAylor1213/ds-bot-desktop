// Working folders: where a Bot's Sessions run. A group's folder holds for every member
// there, else a Bot works in its own folder, else in the team workspace. A Session's
// folder is fixed when it is made, so a change moves the conversation on to a fresh
// part (parts.js).
import { ownChatSessions } from './threads.js'
import { mkdir, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { unquote } from './text.js'

const PICK_TIMEOUT_MS = 10 * 60_000
const MAX_CHECK_PATHS = 256

const foldPath = path => (process.platform === 'win32' ? path.toLowerCase() : path)
export const within = (inner, outer) => {
  const a = foldPath(inner)
  const b = foldPath(outer)
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

export const expandHome = text => (text === '~' ? homedir() : /^~[\\/]/.test(text) ? join(homedir(), text.slice(2)) : text)

// Read as DSH reads it, so the team's data and the guarded folder are where DSH keeps
// its own: a blank value counts as unset.
export const dshHomeOf = value => resolve(expandHome(value?.trim() ? value : join(homedir(), '.dsh')))

export function install(rt) {
  const { ctx, state } = rt

  const teamFolder = () => ctx.workspaceRegistry?.get?.(state.workspaceId)?.path
  // The desktop app names the folder the user chose for the Bots' files.
  const defaultTeamFolder = () => rt.config.workspace ?? (process.env.DS_BOT_WORKSPACE?.trim() || join(rt.home, 'workspace'))
  // A member's own pick inside one group, made with working_directory there: a path,
  // or null for the team workspace, which a missing entry would read as the Bot's
  // folder. A group's folder outranks it; without one the Bot's folder is the default.
  const workDirOf = ({ botId, roomId } = {}) => {
    const room = rt.roomOf(roomId)
    if (room?.workDir !== undefined) return room.workDir
    if (room !== undefined && botId !== undefined && Object.hasOwn(room.memberDirs ?? {}, botId)) return room.memberDirs[botId] ?? undefined
    return rt.botOf(botId)?.workDir
  }
  const isFolder = path => stat(path).then(info => info.isDirectory(), () => false)
  const real = path => realpath(path).catch(() => resolve(path))
  // The real path of the deepest part that exists, with the rest after it.
  const realBeyond = async (path) => {
    const rest = []
    for (let at = path; ; at = dirname(at)) {
      const found = await realpath(at).catch(() => undefined)
      if (found !== undefined) return join(found, ...rest)
      if (dirname(at) === at) return path
      rest.unshift(basename(at))
    }
  }
  // The registry keeps the team workspace as it was given; folders compare as real paths.
  const realTeam = async () => {
    const team = teamFolder()
    return team === undefined ? undefined : real(team)
  }
  // Where `input` leads from `base`, as a real path, the way DSH's working_directory resolves
  // a change; undefined when nothing is there.
  const folderAt = (base, input) => realpath(resolve(base, input)).catch(() => undefined)
  // Where a Session works: the folder DSH has for it, else the one DS Bot made it for.
  const sessionFolder = (session) => {
    const reported = session?.header === undefined ? undefined : ctx.get?.('workingDirectory')?.get?.(session) ?? session.header.cwd
    if (reported !== undefined) return reported
    const id = session?.id
    const room = rt.roomOf(id)
    if (room !== undefined) return workDirOf({ roomId: room.id }) ?? teamFolder()
    const taskEntry = rt.taskBySession?.(id)?.task
    if (taskEntry?.workDir !== undefined) return taskEntry.workDir ?? teamFolder()
    return workDirOf({ botId: rt.selfOf?.(id), roomId: rt.groupOwners?.get(id)?.roomId ?? rt.taskOwners?.get(id)?.roomId }) ?? teamFolder()
  }
  // The desktop app runs its own DSH and names the user's, which Bots must not write either.
  const dataRoots = () => [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)

  // A Bot that could write where DSH or the team keeps its data could change its own
  // permissions or the team, so neither those folders nor one that holds them is allowed.
  // The workspace exception covers only a workspace lying inside the data root (the
  // plugin's default does): one that holds or is a data root does not open it up.
  async function folderGuard(workspace = false) {
    const configured = workspace ? resolve(defaultTeamFolder()) : undefined
    const [team, roots, fallback] = await Promise.all([
      realTeam(),
      Promise.all(dataRoots().map(real)),
      configured === undefined ? undefined : realBeyond(configured),
    ])
    const own = configured !== undefined
      ? join(await realBeyond(dirname(configured)), basename(configured))
      : undefined
    return {
      team,
      dataProblem(path) {
        if (roots.some(data => foldPath(data) === foldPath(path))) return 'data-root'
        if (roots.some(data => within(data, path))) return 'contains-data'
        if (workspace && path === own && fallback === own) return undefined
        if (roots.some(data => within(path, data)
          && (workspace || !(team !== undefined && within(path, team) && team !== data && within(team, data))))) return 'inside-data'
        return undefined
      },
    }
  }

  const guarded = async path => (await folderGuard()).dataProblem(path) !== undefined

  // A file a Bot names to read into the team, such as a photo, may not come from DSH's or
  // the team's data; the team workspace, which can lie in it, is the exception, for the
  // same reason as in guarded().
  async function inData(path) {
    const team = await realTeam()
    for (const root of dataRoots()) {
      const data = await real(root)
      if (within(path, data) && !(team !== undefined && within(path, team) && team !== data && within(team, data))) return true
    }
    return false
  }

  // A team's workspace may be created on save. Ordinary working folders must exist.
  async function workFolderProblem(text, { workspace = false, allowMissing = workspace, checkPrivate = true, botId, memo, guard } = {}) {
    const expanded = expandHome(text)
    if (!isAbsolute(expanded)) return { reason: 'not-absolute' }
    let path
    try {
      path = await realpath(expanded)
    } catch (error) {
      if (!allowMissing || error?.code !== 'ENOENT') {
        return { reason: error?.code === 'ENOTDIR' ? 'not-folder' : 'missing' }
      }
      path = await realBeyond(resolve(expanded))
    }
    guard ??= await folderGuard(workspace)
    const data = guard.dataProblem(path)
    if (data !== undefined) return { path, reason: data }
    try {
      if (!(await stat(path)).isDirectory()) return { reason: 'not-folder' }
    } catch (error) {
      if (!allowMissing || error?.code !== 'ENOENT') {
        return { reason: error?.code === 'ENOTDIR' ? 'not-folder' : 'missing' }
      }
    }
    if (checkPrivate && (path !== guard.team || botId !== undefined)) {
      const bot = botId === undefined ? undefined : rt.botOf(botId)
      if (bot?.private === true) {
        try {
          await rt.checkPrivacyChange(bot, { moving: true, workDir: path === guard.team ? undefined : path })
        } catch {
          return { reason: 'private-clash' }
        }
      } else {
        const clash = await rt.privateClash?.(path, { except: botId, memo })
        if (clash) return { clash, reason: 'private-clash' }
      }
    }
    return { path, team: guard.team, reason: 'ok' }
  }

  function requireFolder(text, { path, reason, clash }, workspace = false) {
    if (reason === 'ok') return path
    if (reason === 'not-absolute') throw new Error(`Give the full path of the folder, not ${text}`)
    if (reason === 'missing') throw new Error(`There is no folder at ${text}`)
    if (reason === 'not-folder') throw new Error(`${text} is a file, not a folder`)
    if (reason === 'private-clash') {
      if (workspace && clash) throw new Error(`${text} is in or around the folder of ${clash.name}, a private Bot, so it cannot be the team workspace`)
      throw new Error(`${text} overlaps a folder reserved for a private Bot. Choose another folder.`)
    }
    if (workspace) throw new Error(`${text} holds DeepSeek Harness data, so it cannot be the team workspace`)
    throw new Error(`${path} holds DeepSeek Harness data, so Bots cannot work there`)
  }

  // Saved as the real path. Privacy checks on writes run with the target Bot or
  // group's state just before commit, including when that state changes mid-save.
  async function cleanWorkDir(input, options) {
    const text = unquote(input)
    return text === '' ? undefined : workFolder(text, options)
  }

  async function workFolder(text, options) {
    const result = await workFolderProblem(text, { checkPrivate: false, ...options })
    const path = requireFolder(text, result)
    return path === result.team && options?.keepTeam !== true ? undefined : path
  }

  // Bots without their own folder move at their next turn. The old files stay put.
  async function setTeamWorkspace(input) {
    const text = unquote(input)
    const options = { workspace: true }
    requireFolder(text, await workFolderProblem(text, options), true)
    await mkdir(expandHome(text), { recursive: true })
    const result = await workFolderProblem(text, { ...options, allowMissing: false })
    const path = requireFolder(text, result, true)
    if (path === result.team) return path
    const workspace = await ctx.workspaceRegistry.resolveByPath(path) ?? await ctx.workspaceRegistry.create(path, 'DS Bot')
    state.workspaceId = workspace.id
    await rt.save()
    return path
  }

  // Every place (its live Session, if made yet, and the preset its fresh part gets) that
  // would work in the folder being set. A group with its own folder or a member's own
  // folder pick there does not inherit the Bot's folder; extra folders still do, so
  // their approval passes extra: true to keep such picks (matching extraDirsOf).
  const folderPlaces = ({ botId, room, botIds, places, sessions = [], extra = false }) => {
    if (places !== undefined) return places
    if (botId !== undefined) {
      const bot = rt.botOf(botId)
      const own = [...new Set([rt.chatOf(botId), ...ownChatSessions(bot)].filter(Boolean))]
      const list = own.length === 0
        ? [{ preset: bot?.permission }]
        : own.map(sessionId => ({ sessionId, preset: bot?.permission }))
      for (const entry of Object.values(state.rooms)) {
        if (!entry.members.includes(botId) || entry.workDir !== undefined || (!extra && Object.hasOwn(entry.memberDirs ?? {}, botId))) continue
        list.push({ sessionId: entry.sessions?.[botId], preset: entry.permission ?? bot?.permission })
      }
      return list
    }
    if (room !== undefined && botIds !== undefined) {
      return botIds.map(id => ({ sessionId: room.sessions?.[id], preset: room.permission ?? rt.botOf(id)?.permission }))
    }
    return [{ preset: undefined }, ...sessions.map(sessionId => ({ sessionId }))]
  }

  // A folder outside the team workspace widens where a bounded Session may write, so a
  // bounded caller that sets one for Sessions bounded by their folder asks the user first.
  // Both existing Sessions and the presets their fresh parts inherit count; a caller on
  // Full access (not Auto review or custom review) widens nothing beyond its own reach.
  async function approveFolder(exec, options) {
    const { path, who } = options
    const team = await realTeam()
    const policy = ctx.get?.('sandboxPolicy')
    if (path === undefined || (team !== undefined && within(path, team))) return
    const agent = exec.agent
    const places = folderPlaces(options)
    const sessions = [...new Set(places.map(place => place.sessionId).filter(Boolean))]
    if (policy !== undefined) {
      const presets = ctx.get?.('permissionPresets')
      if (agent?.session !== undefined && policy.resolve({ session: agent.session }).mode === 'danger-full-access') {
        if (presets === undefined) return
        try {
          if (presets.current?.(agent.session) === 'danger-full-access') return
        } catch { /* fail closed: keep checking affected places */ }
      }
      const fallback = policy.resolve().mode
      const presetMode = (name) => {
        if (presets === undefined) return fallback
        try {
          const chosen = name || presets.catalog?.()?.defaultPreset
          if (!chosen) return 'workspace-write'
          return presets.resolve(chosen)?.sandbox ?? fallback
        } catch {
          return 'workspace-write'
        }
      }
      const sessionModes = await Promise.all(sessions.map(async (id) => {
        if (rt.inspectSession !== undefined) {
          const inspected = await rt.inspectSession(id, session => policy.resolve({ session }).mode)
          if (inspected?.ok) return inspected.value
        }
        const entry = await rt.resolveAgent(id)
        return policy.resolve({ session: entry.session }).mode
      }))
      const modes = places.length === 0 ? [fallback] : [
        ...sessionModes,
        ...places.filter(place => Object.hasOwn(place, 'preset')).map(place => presetMode(place.preset)),
      ]
      if (!modes.includes('workspace-write')) return
    }
    // With no policy service a Session's bounds cannot be checked, so a folder outside
    // the workspace asks like a bounded one would; when nobody can be asked it throws.
    const approval = ctx.get?.('approval')
    if (approval === undefined || agent?.session === undefined) throw new Error(`Working in ${path} needs the user's approval, and there is no way to ask for it here, so nothing changed. The user can make this change in the settings.`)
    const outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
      agent,
      toolName: exec.name,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: `Let ${who.en} work in ${path}? Files there can then be changed.`,
      displayReason: { en: `Let ${who.en} work in ${path}? Files there can then be changed.`, zh: `允许${who.zh}在 ${path} 中工作吗？之后可以修改这个文件夹里的文件。` },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, { kind: 'folder', path, sessions, who, arguments: exec.arguments, persistent: true })
    if (outcome === 'allowed-once') return
    // An approval policy that never asks answers 'rejected' as well.
    throw new Error(outcome === 'rejected' ? `Working in ${path} was not allowed, so nothing changed. The user can make this change in the settings.`
      : outcome === 'cancelled' ? 'The approval was cancelled, so nothing changed.'
        : `Working in ${path} needs the user's approval, and no one could answer, so nothing changed. The user can make this change in the settings.`)
  }

  const picker = () => {
    try {
      return ctx.get?.('directoryPicker')?.capability()
    } catch {
      return undefined
    }
  }

  async function childSuggestion(path, options, signal) {
    const dir = await opendir(path).catch(() => undefined)
    if (dir === undefined) return null
    try {
      let remaining = 64
      for await (const entry of dir) {
        signal?.throwIfAborted()
        if (remaining-- === 0) break
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const child = join(path, entry.name)
        if (unquote(child) !== child) continue
        const result = await workFolderProblem(child, options)
        if (result.reason === 'ok' && within(result.path, path)) return child
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
    return null
  }

  async function folderEndpoint(endpoint, body, signal) {
    switch (endpoint) {
      case 'folders': {
        // A copied team has its workspace registered at its first turn; until then it is the default.
        const team = teamFolder() ?? resolve(defaultTeamFolder())
        const known = new Map()
        for (const workspace of ctx.workspaceRegistry.list?.() ?? []) {
          if (workspace.path !== team) known.set(workspace.path, workspace.title)
        }
        for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms)]) {
          for (const dir of [entry.workDir, ...(entry.extraDirs ?? [])]) {
            if (dir && !known.has(dir)) known.set(dir, basename(dir) || dir)
          }
        }
        const present = await Promise.all([...known].map(async ([path, title]) => (await isFolder(path) ? { path, title } : undefined)))
        const kind = picker()?.kind
        const data = rt.dshHome && resolve(rt.home) === resolve(rt.dshHome, 'bot') ? rt.dshHome : rt.home
        return {
          team,
          data,
          picker: kind === 'native' || kind === 'browse' ? kind : null,
          folders: present.filter(Boolean),
        }
      }
      case 'folder-pick': {
        const native = picker()
        if (native?.kind !== 'native') throw new Error('This DeepSeek Harness has no folder chooser')
        return await native.pick(AbortSignal.any([signal, AbortSignal.timeout(PICK_TIMEOUT_MS)].filter(Boolean)))
      }
      case 'folder-list': {
        const browse = picker()
        if (browse?.kind !== 'browse') throw new Error('This DeepSeek Harness cannot list folders')
        const listing = await browse.list(typeof body.path === 'string' && body.path !== '' ? body.path : undefined, signal)
        return { path: listing.path, home: listing.home, crumbs: listing.crumbs, entries: listing.entries, truncated: listing.truncated }
      }
      case 'folder-check': {
        const paths = body.paths ?? [body.workDir, ...(Array.isArray(body.extraDirs) ? body.extraDirs : [])].filter(path => path !== undefined)
        if (!Array.isArray(paths) || paths.length > MAX_CHECK_PATHS || paths.some(path => typeof path !== 'string')) {
          throw new Error('Invalid folder paths')
        }
        const workspace = body.workspace === true
        const botId = !workspace && typeof body.botId === 'string' ? body.botId : undefined
        const guard = await folderGuard(workspace)
        const options = { workspace, botId, guard, memo: new Map() }
        const results = []
        for (const path of paths) {
          signal?.throwIfAborted()
          const result = await workFolderProblem(unquote(path), options)
          results.push({
            path,
            ok: result.reason === 'ok',
            reason: result.reason,
            ...(result.reason === 'contains-data' && body.suggest === true
              ? { suggestion: await childSuggestion(result.path, options, signal) }
              : {}),
          })
        }
        return { team: teamFolder() ?? resolve(defaultTeamFolder()), results }
      }
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  Object.assign(rt, { teamFolder, defaultTeamFolder, workDirOf, sessionFolder, isFolder, real, realBeyond, folderAt, cleanWorkDir, workFolder, workFolderProblem, guarded, inData, setTeamWorkspace, approveFolder, folderEndpoint })
}
