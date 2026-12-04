import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FolderIcon, PencilIcon, PlusIcon } from './icons.js'
import { Caret, useAnchoredMenu } from './model-menu.js'
import { hostText, t } from './i18n.js'

export const MAX_EXTRA_DIRS = 8
const MAX_REMEMBERED = 24
const CHECK_BATCH_SIZE = 128

async function checkPaths(actions, paths, options) {
  if (typeof actions?.folderCheck !== 'function') return []
  const batches = []
  for (let i = 0; i < paths.length; i += CHECK_BATCH_SIZE) {
    batches.push(actions.folderCheck(paths.slice(i, i + CHECK_BATCH_SIZE), options))
  }
  return (await Promise.all(batches)).flatMap(response => response.results)
}

function folderProblem(result) {
  if (!result || result.ok) return ''
  const { path, suggestion } = result
  switch (result.reason) {
    case 'contains-data':
      return suggestion
        ? t('{path} contains DS Bot or DeepSeek Harness data. Choose a project folder such as {suggestion}.', { path, suggestion })
        : t('{path} contains DS Bot or DeepSeek Harness data. Choose a project subfolder.', { path })
    case 'data-root':
    case 'inside-data':
      return t('{path} is in a protected data location. Choose a folder outside it.', { path })
    case 'private-clash':
      return t('{path} overlaps a folder reserved for a private Bot. Choose another folder.', { path })
    case 'missing':
      return hostText(`There is no folder at ${path}`)
    case 'not-folder':
      return hostText(`${path} is a file, not a folder`)
    case 'not-absolute':
      return hostText(`Give the full path of the folder, not ${path}`)
    default:
      return ''
  }
}

// The last segment of a host path, Windows or POSIX; a root keeps its own spelling.
export const folderName = path => String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(path)

const Tick = ({ on }) => h('span', { className: 'bt-model-tick', 'aria-hidden': true }, on ? h(CheckIcon) : null)

const parsePathLines = text => [...new Set(String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))]

const normalizeSelection = (workDir, extraDirs = []) => {
  const primary = workDir || ''
  const seen = new Set(primary ? [primary] : [])
  const extras = []
  for (const entry of extraDirs ?? []) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    extras.push(entry)
  }
  return { workDir: primary, extraDirs: extras }
}

const selectionKey = sel => JSON.stringify([sel.workDir, sel.extraDirs])

const sameSelection = (a, b) => a.workDir === b.workDir
  && a.extraDirs.length === b.extraDirs.length
  && a.extraDirs.every((entry, idx) => entry === b.extraDirs[idx])

export const applyFolderOp = (raw, op) => {
  const sel = normalizeSelection(raw.workDir, raw.extraDirs)
  const teamPath = op.teamPath || ''
  if (op.type === 'pickSingle') {
    const next = op.path || ''
    return { workDir: teamPath && next === teamPath ? '' : next, extraDirs: [] }
  }
  if (op.type === 'collapseSingle') {
    return { workDir: sel.workDir, extraDirs: [] }
  }
  if (op.type === 'toggleDefault') {
    if (sel.workDir === '') {
      return sel.extraDirs.length > 0
        ? { workDir: sel.extraDirs[0], extraDirs: sel.extraDirs.slice(1) }
        : sel
    }
    if (teamPath !== '') {
      if (sel.extraDirs.includes(teamPath)) {
        return { workDir: sel.workDir, extraDirs: sel.extraDirs.filter(entry => entry !== teamPath) }
      }
      return { workDir: sel.workDir, extraDirs: [...sel.extraDirs, teamPath] }
    }
    const extras = sel.extraDirs.includes(sel.workDir) ? sel.extraDirs : [sel.workDir, ...sel.extraDirs]
    return { workDir: '', extraDirs: extras }
  }
  if (op.type === 'toggle') {
    const path = op.path || ''
    if (!path) return sel
    if (teamPath && path === teamPath) {
      return applyFolderOp(sel, { type: 'toggleDefault', teamPath })
    }
    if (path === sel.workDir) {
      if (sel.extraDirs.length === 0) return { workDir: '', extraDirs: [] }
      const [first, ...rest] = sel.extraDirs
      return teamPath && first === teamPath
        ? { workDir: '', extraDirs: rest }
        : { workDir: first, extraDirs: rest }
    }
    if (sel.extraDirs.includes(path)) {
      return { workDir: sel.workDir, extraDirs: sel.extraDirs.filter(entry => entry !== path) }
    }
    return { workDir: sel.workDir, extraDirs: [...sel.extraDirs, path] }
  }
  if (op.type === 'addMany') {
    const workDir = sel.workDir
    const extraDirs = [...sel.extraDirs]
    for (const path of op.paths ?? []) {
      if (!path) continue
      if (teamPath && path === teamPath) {
        if (workDir !== '' && !extraDirs.includes(teamPath)) extraDirs.push(teamPath)
        continue
      }
      if (path === workDir || extraDirs.includes(path)) continue
      extraDirs.push(path)
    }
    return { workDir, extraDirs }
  }
  return sel
}

const mergeFolderEntries = (base, additions, skipPath = '') => {
  const out = [...base]
  const seen = new Set(out.map(entry => entry.path))
  for (const raw of additions) {
    const path = typeof raw === 'string' ? raw : raw?.path
    if (!path || path === skipPath || seen.has(path)) continue
    seen.add(path)
    const title = typeof raw === 'string' ? folderName(path) : (raw.title || folderName(path))
    out.push({ path, title })
  }
  return out
}

// Where a Bot, or every member of a group, works. Defaults to single-select (one click
// picks and closes); when `multiple: true`, a compact `Multiple` switch in the menu
// header toggles staged multi-select on demand without shifting menu geometry or firing
// per-click saves. Closing via Done or clicking outside commits once atomically; Escape
// discards uncommitted changes. `team` and private Bots stay strictly single-select.
export function FolderMenu({
  botId,
  value,
  extraDirs = [],
  maxExtra = MAX_EXTRA_DIRS,
  group = false,
  team = false,
  project = false,
  multiple = false,
  actions,
  run,
  onPick,
  onCommit,
  wide = false,
  disabled = false,
}) {
  const committedSel = normalizeSelection(value, extraDirs)
  const allowMultiple = multiple && !team && typeof onCommit === 'function'
  const [info, setInfo] = useState(null)
  const [view, setView] = useState('list')
  const [typedDraft, setTypedDraft] = useState('')
  const [listing, setListing] = useState(null)
  const [problem, setProblem] = useState('')
  const [multiMode, setMultiMode] = useState(allowMultiple && committedSel.extraDirs.length > 0)
  const [draftSel, setDraftSel] = useState(committedSel)
  const [sessionFolders, setSessionFolders] = useState([])
  const [typedCheck, setTypedCheck] = useState(null)
  const [rowCheck, setRowCheck] = useState(null)
  const [nativePicking, setNativePicking] = useState(false)

  const rememberedRef = useRef([])
  const activeRef = useRef(false)
  const openId = useRef(0)
  const browseId = useRef(0)
  const nativeRef = useRef(false)
  useEffect(() => () => { activeRef.current = false }, [])
  const initialRef = useRef(committedSel)
  const draftRef = useRef(committedSel)
  const multiRef = useRef(multiMode)
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit

  const rememberEntries = (entries) => {
    const next = mergeFolderEntries(rememberedRef.current, entries)
    rememberedRef.current = next.length > MAX_REMEMBERED ? next.slice(next.length - MAX_REMEMBERED) : next
  }

  const committedKey = selectionKey(committedSel)
  // Remember any selected folders so unchecking them never makes them vanish mid-session.
  useEffect(() => {
    rememberEntries([...(committedSel.workDir ? [committedSel.workDir] : []), ...committedSel.extraDirs])
  }, [committedKey])

  const teamPath = !group && !team && info?.team ? info.team : ''

  // Prefetch folder metadata so the first menu open does not pop in asynchronously.
  useEffect(() => {
    if (typeof actions?.folders !== 'function') return undefined
    let live = true
    void Promise.resolve(actions.folders()).then(
      (next) => {
        if (!live || !next) return
        rememberEntries(next.folders ?? [])
        setInfo(next)
      },
      () => {},
    )
    return () => { live = false }
  }, [actions])

  const commitStaged = () => {
    if (!activeRef.current) return
    activeRef.current = false
    if (!allowMultiple) return
    const finalSel = multiRef.current
      ? draftRef.current
      : { workDir: draftRef.current.workDir, extraDirs: [] }
    draftRef.current = finalSel
    setDraftSel(finalSel)
    rememberEntries([...(finalSel.workDir ? [finalSel.workDir] : []), ...finalSel.extraDirs])
    if (!sameSelection(finalSel, initialRef.current)) {
      void onCommitRef.current?.({ workDir: finalSel.workDir, extraDirs: finalSel.extraDirs })
    }
  }

  const cancelStaged = () => {
    if (!activeRef.current) return
    activeRef.current = false
    draftRef.current = initialRef.current
    setDraftSel(initialRef.current)
  }

  const handleDismiss = (reason) => {
    if (reason === 'escape') cancelStaged()
    else commitStaged()
  }

  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu(240, 'right', handleDismiss)

  const menuSel = activeRef.current || leaving ? draftSel : committedSel
  const multi = allowMultiple && multiMode
  const fallback = group ? t("Each Bot's own folder") : t('Team workspace')
  const menuUsingDefault = !menuSel.workDir
  const defaultChecked = multi
    ? (menuUsingDefault || (Boolean(teamPath) && menuSel.extraDirs.includes(teamPath)))
    : menuUsingDefault
  const menuExtraCount = menuSel.extraDirs.length
  const totalSelected = 1 + menuExtraCount
  const atLimit = multi && Number.isFinite(maxExtra) && menuExtraCount >= maxExtra
  const folders = teamPath ? sessionFolders.filter(folder => folder.path !== teamPath) : sessionFolders
  const inside = listing?.entries?.filter(entry => !entry.hidden) ?? []
  const parsedDraft = multi ? parsePathLines(typedDraft) : (typedDraft.trim() ? [typedDraft.trim()] : [])
  const canCheck = typeof actions?.folderCheck === 'function'
  const typedKey = JSON.stringify(parsedDraft)
  const rowKey = JSON.stringify(view === 'browse' && listing
    ? [...new Set([listing.path, ...inside.map(entry => entry.path)])]
    : view === 'list' ? folders.map(folder => folder.path) : [])
  const typedPending = canCheck && parsedDraft.length > 0 && typedCheck?.key !== typedKey
  const typedProblem = typedCheck?.key === typedKey ? folderProblem(typedCheck.result) : ''
  const checkedRows = rowCheck?.key === rowKey ? rowCheck.results : undefined
  const rowsPending = canCheck && rowKey !== '[]' && checkedRows === undefined
  const rowProblem = path => folderProblem(checkedRows?.get(path))

  useEffect(() => {
    if (!isOpen || view !== 'type' || !canCheck || typedKey === '[]') return undefined
    let live = true
    const timer = setTimeout(() => {
      void checkPaths(actions, JSON.parse(typedKey), { botId, workspace: team, suggest: true }).then(
        results => { if (live) setTypedCheck({ key: typedKey, result: results.find(result => !result.ok) }) },
        () => { if (live) setTypedCheck({ key: typedKey }) },
      )
    }, 250)
    return () => { live = false; clearTimeout(timer) }
  }, [isOpen, view, canCheck, actions, typedKey, botId, team])

  useEffect(() => {
    if (!isOpen || !canCheck || rowKey === '[]') return undefined
    let live = true
    const paths = JSON.parse(rowKey)
    // Browsing remains possible through a blocked parent, so the user can reach a project below it.
    void checkPaths(actions, paths, { botId, workspace: team, suggest: view === 'browse' }).then(
      results => { if (live) setRowCheck({ key: rowKey, results: new Map(results.map(result => [result.path, result])) }) },
      () => { if (live) setRowCheck({ key: rowKey, results: new Map() }) },
    )
    return () => { live = false }
  }, [isOpen, canCheck, actions, rowKey, botId, team, view, listing])

  const isPathChecked = (path) => {
    if (!path) return false
    if (!multi) return path === menuSel.workDir
    if (path === menuSel.workDir || menuSel.extraDirs.includes(path)) return true
    if (teamPath && path === teamPath && menuUsingDefault) return true
    return false
  }

  const snapshotFolders = (latestInfo, sel) => {
    const skip = !group && !team && latestInfo?.team ? latestInfo.team : ''
    const pickedNow = [...(sel.workDir ? [sel.workDir] : []), ...sel.extraDirs]
    return mergeFolderEntries([], [...pickedNow, ...(latestInfo?.folders ?? []), ...rememberedRef.current], skip)
  }

  const openMenu = () => {
    const startMulti = allowMultiple && committedSel.extraDirs.length > 0
    initialRef.current = committedSel
    draftRef.current = committedSel
    multiRef.current = startMulti
    activeRef.current = true
    openId.current += 1
    setRowCheck(null)
    setTypedCheck(null)
    setView('list')
    setProblem('')
    setDraftSel(committedSel)
    setMultiMode(startMulti)
    setSessionFolders(snapshotFolders(info, committedSel))
    // Projects added in DSH meanwhile show up; append only so visible rows never shift.
    if (typeof actions?.folders === 'function') {
      void Promise.resolve(actions.folders()).then((next) => {
        if (!next) return
        rememberEntries(next.folders ?? [])
        setInfo(next)
        const skip = !group && !team && next.team ? next.team : ''
        setSessionFolders(prev => mergeFolderEntries(prev, next.folders ?? [], skip))
      }).catch(() => setInfo(last => last ?? { team: null, picker: null, folders: [] }))
    }
    open()
  }

  const toggle = () => {
    if (isOpen) {
      commitStaged()
      close()
      return
    }
    openMenu()
  }

  const commitSingle = (path, checked = false) => {
    if (!checked && path && (rowsPending || rowProblem(path))) return
    activeRef.current = false
    const next = applyFolderOp(initialRef.current, { type: 'pickSingle', path, teamPath })
    draftRef.current = next
    setDraftSel(next)
    if (next.workDir) rememberEntries([next.workDir])
    close()
    if (allowMultiple) {
      if (!sameSelection(next, initialRef.current)) {
        void onCommitRef.current?.({ workDir: next.workDir, extraDirs: [] })
      }
      return
    }
    if (path !== (value ?? '')) void onPick?.(path)
  }

  const toggleMode = () => {
    if (!allowMultiple) return
    setProblem('')
    const nextMulti = !multiRef.current
    multiRef.current = nextMulti
    setMultiMode(nextMulti)
  }

  const toggleDefault = () => {
    setProblem('')
    if (!multi) {
      commitSingle('')
      return
    }
    const currentlyChecked = !draftRef.current.workDir || (Boolean(teamPath) && draftRef.current.extraDirs.includes(teamPath))
    if (!currentlyChecked && Number.isFinite(maxExtra) && draftRef.current.extraDirs.length >= maxExtra) {
      setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
      return
    }
    const next = applyFolderOp(draftRef.current, { type: 'toggleDefault', teamPath })
    draftRef.current = next
    setDraftSel(next)
  }

  const toggleMulti = (path) => {
    if (!path) return
    const already = isPathChecked(path)
    if (!already && (rowsPending || rowProblem(path))) return
    if (!already && atLimit) {
      setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
      return
    }
    setProblem('')
    const next = applyFolderOp(draftRef.current, { type: 'toggle', path, teamPath })
    draftRef.current = next
    setDraftSel(next)
    rememberEntries([path])
    setSessionFolders(prev => mergeFolderEntries(prev, [path], teamPath))
  }

  const finishDone = () => {
    commitStaged()
    close()
  }

  const browse = (path) => {
    setProblem('')
    const current = openId.current
    const request = ++browseId.current
    const active = () => activeRef.current && current === openId.current && request === browseId.current
    void Promise.resolve(actions.folderList(path)).then((next) => {
      if (!active()) return
      setRowCheck(null)
      setListing(next)
      setView('browse')
    }).catch(failure => { if (active()) setProblem(hostText(failure?.message ?? String(failure))) })
  }

  const pickNative = () => {
    if (nativeRef.current) return
    nativeRef.current = true
    setNativePicking(true)
    setProblem('')
    const current = openId.current
    const active = () => activeRef.current && current === openId.current
    void run((async () => {
      const path = await actions.folderPick()
      if (!path || !active()) return
      const results = await checkPaths(actions, [path], { botId, workspace: team, suggest: true }).catch(() => [])
      if (!active()) return
      const error = folderProblem(results[0])
      if (error) {
        setProblem(error)
        return
      }
      if (!allowMultiple || !multiRef.current) {
        commitSingle(path, true)
        return
      }
      const next = applyFolderOp(draftRef.current, { type: 'addMany', paths: [path], teamPath })
      if (Number.isFinite(maxExtra) && next.extraDirs.length > maxExtra) {
        setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
        return
      }
      draftRef.current = next
      setDraftSel(next)
      rememberEntries([path])
      setSessionFolders(prev => mergeFolderEntries(prev, [path], teamPath))
      finishDone()
    })().finally(() => {
      nativeRef.current = false
      setNativePicking(false)
    }))
  }

  const typed = () => {
    if (typedPending || typedProblem) return
    if (multi) {
      const paths = parsePathLines(typedDraft)
      if (paths.length === 0) return
      const next = applyFolderOp(draftRef.current, { type: 'addMany', paths, teamPath })
      if (Number.isFinite(maxExtra) && next.extraDirs.length > maxExtra) {
        setProblem(t('Up to {count} extra folders.', { count: maxExtra }))
        return
      }
      draftRef.current = next
      setDraftSel(next)
      rememberEntries(paths)
      setSessionFolders(prev => mergeFolderEntries(prev, paths, teamPath))
      setProblem('')
      setTypedDraft('')
      setView('list')
      return
    }
    const path = typedDraft.trim()
    if (path !== '') {
      setTypedDraft('')
      commitSingle(path, true)
    }
  }

  const hasTopItems = !team || folders.length > 0

  const modeBar = allowMultiple
    ? h(Fragment, null,
      h('div', { className: 'bt-folder-mode' },
        h('div', { className: 'bt-folder-mode-left' },
          h('span', { className: 'bt-folder-mode-label' }, t('Multiple')),
          h('button', {
            type: 'button',
            role: 'switch',
            className: 'bt-switch bt-folder-mode-switch',
            'aria-checked': multi,
            'aria-label': t('Multiple'),
            onClick: toggleMode,
          }, h('span', { className: 'bt-switch-knob', 'aria-hidden': true }))),
        multi ? h('button', { type: 'button', className: 'bt-folder-mode-done', onClick: finishDone },
          totalSelected > 1 ? t('Done ({count})', { count: totalSelected }) : t('Done')) : null),
      h('div', { className: 'bt-menu-sep', role: 'separator' }))
    : null

  const changeTyped = (event) => {
    setProblem('')
    setTypedDraft(event.target.value)
  }

  const defaultBlockedByLimit = multi && !defaultChecked && atLimit
  const listView = h('div', { key: 'list', className: 'bt-folder-view' },
    modeBar,
    team || project ? null : h('button', {
      type: 'button',
      role: multi ? 'menuitemcheckbox' : 'menuitemradio',
      'aria-checked': defaultChecked,
      disabled: defaultBlockedByLimit,
      title: defaultBlockedByLimit ? t('Up to {count} extra folders.', { count: maxExtra }) : (group ? undefined : info?.team ?? undefined),
      onClick: toggleDefault,
    },
    h('span', { className: 'bt-folder-copy' },
      h('span', { className: 'bt-menu-label' }, fallback),
      !group && info?.team ? h('span', { className: 'bt-folder-path' }, info.team) : null),
    h(Tick, { on: defaultChecked })),
    folders.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Folders')) : null,
    folders.map((folder) => {
      const isPicked = isPathChecked(folder.path)
      const removing = multi && isPicked
      const warning = rowProblem(folder.path)
      const blockedByLimit = !isPicked && atLimit
      return h('button', {
        key: folder.path,
        type: 'button',
        role: multi ? 'menuitemcheckbox' : 'menuitemradio',
        'aria-checked': isPicked,
        disabled: !removing && (rowsPending || Boolean(warning) || blockedByLimit),
        'data-folder-problem': Boolean(warning) || undefined,
        title: warning || (blockedByLimit ? t('Up to {count} extra folders.', { count: maxExtra }) : folder.path),
        onClick: () => multi ? toggleMulti(folder.path) : commitSingle(folder.path),
      },
        h('span', { className: 'bt-folder-copy' }, h('span', { className: 'bt-menu-label' }, folder.title), h('span', { className: 'bt-folder-path' }, folder.path)),
        h(Tick, { on: isPicked }))
    }),
    hasTopItems ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
    info?.picker === 'native' ? h('button', { type: 'button', role: 'menuitem', disabled: atLimit || nativePicking, onClick: pickNative }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Choose a folder…'))) : null,
    info?.picker === 'browse' ? h('button', { type: 'button', role: 'menuitem', onClick: () => browse(menuSel.workDir || (teamPath || undefined)) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Browse folders…'))) : null,
    h('button', { type: 'button', role: 'menuitem', disabled: atLimit || nativePicking, onClick: () => { setProblem(''); setTypedCheck(null); setTypedDraft(multi ? '' : (menuSel.workDir || '')); setView('type') } }, h(PencilIcon), h('span', { className: 'bt-menu-label' }, multi ? t('Enter paths…') : t('Enter a path…'))),
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: maxExtra })) : null)

  const typeView = h('div', { key: 'type', className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    multi
      ? h('textarea', {
          className: 'bt-folder-input bt-folder-textarea',
          autoFocus: true,
          rows: 4,
          value: typedDraft,
          spellCheck: false,
          'aria-label': t('Folder paths'),
          'aria-invalid': Boolean(typedProblem) || undefined,
          placeholder: t('One folder path per line'),
          onChange: changeTyped,
          onKeyDown: (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              typed()
            }
          },
        })
      : h('input', {
          className: 'bt-folder-input', autoFocus: true, value: typedDraft, spellCheck: false, 'aria-label': t('Folder path'), placeholder: t('Full path of a folder'),
          'aria-invalid': Boolean(typedProblem) || undefined,
          onChange: changeTyped,
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); typed() }
          },
        }),
    h('button', {
      type: 'button',
      className: 'bt-folder-use',
      disabled: parsedDraft.length === 0 || typedPending || Boolean(typedProblem),
      onClick: typed,
    }, multi ? (parsedDraft.length > 1 ? t('Add {count} folders', { count: parsedDraft.length }) : t('Add folder')) : t('Use this folder')))

  const parent = listing?.crumbs?.length > 1 ? listing.crumbs.at(-2) : undefined
  const currentIsPicked = Boolean(listing?.path && isPathChecked(listing.path))
  const currentProblem = listing ? rowProblem(listing.path) : ''
  const currentBlocked = !(multi && currentIsPicked) && (rowsPending || Boolean(currentProblem) || atLimit)
  const browseView = listing ? h('div', { key: `browse:${listing.path}`, className: 'bt-folder-view' },
    h('button', { type: 'button', className: 'bt-folder-back', onClick: () => { setProblem(''); setView('list') } }, h(ChevronLeftIcon), h('span', { className: 'bt-menu-label' }, t('Back'))),
    h('div', { className: 'bt-folder-path bt-folder-here' }, listing.path),
    parent ? h('button', { type: 'button', role: 'menuitem', title: parent.path, onClick: () => browse(parent.path) }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Up one level'))) : null,
    inside.map((entry) => {
      const warning = rowProblem(entry.path)
      const navProps = {
        type: 'button', title: warning || entry.path, onClick: () => browse(entry.path),
        'data-folder-problem': Boolean(warning) || undefined,
      }
      if (!multi) {
        return h('button', { key: entry.path, role: 'menuitem', ...navProps },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon))
      }
      const isPicked = isPathChecked(entry.path)
      const blockedByLimit = !isPicked && atLimit
      return h('div', { key: entry.path, className: 'bt-folder-browse-row' },
        h('button', { className: 'bt-folder-browse-nav', ...navProps },
          h(FolderIcon), h('span', { className: 'bt-menu-label' }, entry.name), h(ChevronRightIcon)),
        h('button', {
          type: 'button',
          role: 'menuitemcheckbox',
          className: 'bt-folder-pick-toggle',
          'aria-checked': isPicked,
          'data-picked': isPicked || undefined,
          disabled: !isPicked && (rowsPending || Boolean(warning) || blockedByLimit),
          'data-folder-problem': Boolean(warning) || undefined,
          'aria-label': isPicked ? t('Remove {folder}', { folder: entry.path }) : t('Add {folder}', { folder: entry.path }),
          title: warning || (blockedByLimit ? t('Up to {count} extra folders.', { count: maxExtra }) : isPicked ? t('Remove') : t('Add folder')),
          onClick: () => toggleMulti(entry.path),
        }, isPicked ? h(CheckIcon) : h(PlusIcon)))
    }),
    inside.length === 0 ? h('div', { className: 'bt-model-none' }, t('No folders inside.')) : null,
    listing.truncated ? h('div', { className: 'bt-folder-path bt-folder-here' }, t('Some folders are not shown.')) : null,
    atLimit ? h('div', { className: 'bt-folder-limit' }, t('Up to {count} extra folders.', { count: maxExtra })) : null,
    h('div', { className: 'bt-menu-sep', role: 'separator' }),
    multi
      ? h('div', { className: 'bt-folder-browse-foot' },
        h('button', {
          type: 'button',
          className: 'bt-folder-use',
          disabled: currentBlocked,
          title: currentProblem || undefined,
          onClick: () => toggleMulti(listing.path),
        }, currentIsPicked ? t('Remove this folder') : t('Add this folder')),
        h('button', { type: 'button', className: 'bt-folder-done', onClick: finishDone },
          totalSelected > 1 ? t('Done ({count})', { count: totalSelected }) : t('Done')))
      : h('button', { type: 'button', className: 'bt-folder-use', disabled: currentBlocked, title: currentProblem || undefined, onClick: () => commitSingle(listing.path) }, t('Use this folder'))) : null
  const shownView = view === 'type' ? typeView : view === 'browse' && browseView ? browseView : listView
  const shownProblem = problem || (view === 'type' ? typedProblem : view === 'browse' ? currentProblem : '')

  const committedExtras = committedSel.extraDirs
  const committedExtraCount = committedExtras.length
  const triggerName = committedExtraCount > 0
    ? `${committedSel.workDir ? folderName(committedSel.workDir) : fallback} +${committedExtraCount}`
    : committedSel.workDir ? folderName(committedSel.workDir) : fallback
  const triggerSub = committedExtraCount > 0
    ? committedExtras.map(folderName).join(', ')
    : committedSel.workDir || null
  const triggerTitle = committedExtraCount > 0
    ? [committedSel.workDir || info?.team || fallback, ...committedExtras].join('\n')
    : (committedSel.workDir || (!group && !team ? info?.team : undefined) || undefined)
  const triggerLabel = project ? t('Open folder') : team ? t('Team workspace: {folder}', { folder: value ?? '' }) : t('Working folder: {folder}', { folder: triggerName })

  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: project ? 'bt-round' : 'bt-model-trigger bt-folder-trigger', 'data-wide': wide || undefined,
      'aria-haspopup': 'menu', 'aria-expanded': isOpen,
      'aria-label': triggerLabel,
      title: project ? triggerLabel : triggerTitle, onClick: toggle, disabled,
    },
    project ? h(FolderIcon) : h(Fragment, null,
      h('span', { className: 'bt-model-copy' },
        h('span', { className: 'bt-model-name' }, triggerName),
        triggerSub ? h('span', { className: 'bt-model-provider' }, triggerSub) : null),
      h(Caret))),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu bt-folder-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`, role: 'menu', 'aria-label': team ? t('Team workspace') : t('Working folder'), style: shownPlace, 'data-leaving': leaving || undefined },
      shownView,
      shownProblem ? h('div', { className: 'bt-folder-error', role: 'alert' }, shownProblem) : null), document.body) : null)
}

// Unified working-folder picker for a Bot or group: a single fixed-height control that
// never pushes surrounding rows up or down, backed atomically by `{ workDir, extraDirs }`
// with optimistic updates and serialized commits.
export function WorkingFolders({
  botId,
  workDir,
  extraDirs = [],
  group = false,
  multiple = true,
  compact = false,
  wide = false,
  actions,
  run,
  onChange,
  disabled = false,
}) {
  const serverSel = normalizeSelection(workDir, extraDirs)
  const serverKey = selectionKey(serverSel)
  const [optimistic, setOptimistic] = useState(null)
  const pendingRef = useRef(0)
  const queueRef = useRef(Promise.resolve())
  const latestServerKeyRef = useRef(serverKey)
  latestServerKeyRef.current = serverKey
  const settleTimerRef = useRef(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => () => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (pendingRef.current === 0 && optimistic !== null) {
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      setOptimistic(null)
    }
  }, [serverKey])

  const shown = optimistic ?? serverSel

  const commit = (rawNext) => {
    const next = normalizeSelection(rawNext.workDir, rawNext.extraDirs)
    const startServerKey = latestServerKeyRef.current
    const nextKey = selectionKey(next)
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
    pendingRef.current += 1
    setOptimistic(next)
    const task = queueRef.current.then(() => onChangeRef.current({ workDir: next.workDir, extraDirs: next.extraDirs }))
    const settled = task.then(
      (res) => {
        pendingRef.current -= 1
        if (pendingRef.current === 0) {
          if (res === false || latestServerKeyRef.current !== startServerKey || latestServerKeyRef.current === nextKey) {
            setOptimistic(null)
          } else {
            // Guard against a host normalization that keeps `serverKey` unchanged: release
            // the optimistic override shortly after the write resolves if no state push arrives.
            settleTimerRef.current = setTimeout(() => {
              settleTimerRef.current = null
              if (pendingRef.current === 0) setOptimistic(null)
            }, 1500)
          }
        }
        return res
      },
      (failure) => {
        pendingRef.current -= 1
        if (pendingRef.current === 0) setOptimistic(null)
        throw failure
      },
    )
    queueRef.current = settled.catch(() => {})
    return settled
  }

  const menuProps = multiple
    ? {
        botId,
        value: shown.workDir || undefined,
        extraDirs: shown.extraDirs,
        group,
        multiple: true,
        wide,
        actions,
        run,
        disabled,
        onCommit: commit,
      }
    : {
        botId,
        value: shown.workDir || undefined,
        group,
        multiple: false,
        wide,
        actions,
        run,
        disabled,
        onPick: path => onChangeRef.current({ workDir: path }),
      }

  if (compact) return h(FolderMenu, menuProps)

  return h('div', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-bs-label' }, t('Folder'))),
    h(FolderMenu, menuProps))
}

export const FOLDER_CSS = `
.bt-folder-trigger:not([data-wide]){min-height:40px}
.bt-folder-view{display:flex;flex-direction:column;gap:2px;animation:bt-veil-in .14s ease-out}
.bt-folder-mode{display:flex;align-items:center;justify-content:space-between;gap:8px;height:28px;padding:0 6px 0 8px;box-sizing:border-box}
.bt-folder-mode-left{display:inline-flex;align-items:center;gap:8px;min-width:0}
.bt-folder-mode-label{font-size:12px;font-weight:500;color:var(--bt-ink-2);user-select:none}
.bt-menu .bt-folder-mode-switch{position:relative;flex:none;width:30px;min-width:30px;height:18px;min-height:18px;padding:0;border:0;border-radius:999px;background:var(--bt-line-2)}
.bt-menu .bt-folder-mode-switch:hover{background:var(--bt-line-2)}
.bt-menu .bt-folder-mode-switch[aria-checked=true],.bt-menu .bt-folder-mode-switch[aria-checked=true]:hover{background:var(--bt-accent)}
.bt-menu .bt-folder-mode-switch .bt-switch-knob{top:2px;left:2px;width:14px;height:14px}
.bt-menu .bt-folder-mode-switch[aria-checked=true] .bt-switch-knob{transform:translateX(12px)}
.bt-menu .bt-folder-mode-switch:active:not(:disabled) .bt-switch-knob{width:18px}
.bt-menu .bt-folder-mode-switch[aria-checked=true]:active:not(:disabled) .bt-switch-knob{transform:translateX(8px)}
.bt-menu .bt-folder-mode-done{flex:none;width:auto;min-height:22px;height:22px;padding:0 8px;border-radius:6px;font-size:12px;font-weight:500;color:var(--bt-accent);justify-content:center}
.bt-menu .bt-folder-mode-done:hover{background:color-mix(in srgb,var(--bt-accent) 12%,transparent)}
.bt-folder-copy{flex:1;display:flex;flex-direction:column;min-width:0}
.bt-folder-copy .bt-menu-label{flex:none}
.bt-folder-path{min-width:0;font-size:11px;line-height:14px;color:var(--bt-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-folder-here{padding:0 8px 4px;white-space:normal;overflow-wrap:anywhere}
.bt-menu .bt-folder-back{color:var(--bt-ink-2);font-weight:500}
.bt-folder-input{height:30px;margin:2px 4px;padding:0 8px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;outline:none;box-sizing:border-box}
.bt-folder-textarea{height:auto;min-height:84px;padding:6px 8px;resize:vertical;line-height:18px}
.bt-folder-input:focus{border-color:var(--bt-accent)}
.bt-folder-input[aria-invalid=true]{border-color:var(--bt-danger)}
.bt-menu button[data-folder-problem] .bt-menu-label,.bt-menu .bt-folder-pick-toggle[data-folder-problem]{color:var(--bt-danger)}
.bt-menu .bt-folder-use{justify-content:center;font-weight:500;color:var(--bt-accent)}
.bt-menu .bt-folder-use:disabled{color:var(--bt-ink-3);cursor:default;background:none}
.bt-menu .bt-folder-done{justify-content:center;color:var(--bt-ink-2);font-weight:500}
.bt-folder-limit{padding:4px 8px 2px;font-size:11px;line-height:15px;color:var(--bt-ink-3)}
.bt-folder-browse-row{display:flex;align-items:center;gap:2px}
.bt-menu .bt-folder-browse-nav{flex:1;min-width:0}
.bt-menu .bt-folder-pick-toggle{flex:none;width:28px;min-width:28px;height:28px;padding:0;justify-content:center;border-radius:6px;color:var(--bt-ink-2)}
.bt-menu .bt-folder-pick-toggle[data-picked]{color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 12%,transparent)}
.bt-menu .bt-folder-pick-toggle:disabled{color:var(--bt-ink-3);background:none;cursor:default}
.bt-folder-browse-foot{display:flex;align-items:center;gap:4px}
.bt-folder-browse-foot>button{flex:1}
.bt-model-trigger:disabled{opacity:.6;cursor:default}
.bt-folder-error{padding:4px 8px;font-size:12px;line-height:16px;color:var(--bt-danger);overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){.bt-folder-view{animation:none}}
`
