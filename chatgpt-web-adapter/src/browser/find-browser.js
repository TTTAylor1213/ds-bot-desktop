// Finding a Chromium-based browser and starting it with its own profile.
// The adapter drives a browser it launched itself: no extension permissions, no
// dependency on the user's daytime Chrome window, and a profile cookie jar that
// only this process touches.

import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

const WINDOWS = [
  ['Google/Chrome/Application/chrome.exe', ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']],
  ['Microsoft/Edge/Application/msedge.exe', ['ProgramFiles(x86)', 'ProgramFiles', 'ProgramW6432']],
  ['Chromium/Application/chrome.exe', ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']],
  ['BraveSoftware/Brave-Browser/Application/brave.exe', ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']],
]

const MAC = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
]

export const PATH_NAMES = Object.freeze({
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'],
})

/** Absolute candidates first, in a stable order; PATH lookup is the fallback. */
export function browserCandidates({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const out = []
    for (const [relative, roots] of WINDOWS) {
      for (const root of roots) {
        const base = env[root]
        if (typeof base === 'string' && base !== '') out.push(join(base, relative))
      }
    }
    return out
  }
  if (platform === 'darwin') return [...MAC]
  return []
}

/** First executable name found on PATH, as an absolute path, or undefined. */
export function findOnPath(names, { pathEnv = process.env.PATH ?? '', platform = process.platform, exists = existsSync } = {}) {
  const extensions = platform === 'win32' ? ['', '.exe', '.cmd'] : ['']
  for (const dir of String(pathEnv).split(platform === 'win32' ? ';' : delimiter)) {
    if (dir === '') continue
    for (const name of names) {
      for (const extension of extensions) {
        const candidate = join(dir, `${name}${extension}`)
        if (exists(candidate)) return candidate
      }
    }
  }
  return undefined
}

export function pickBrowser({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  for (const candidate of browserCandidates({ platform, env })) {
    if (exists(candidate)) return candidate
  }
  const names = platform === 'linux' ? PATH_NAMES.linux : platform === 'win32' ? ['chrome', 'msedge'] : []
  return names.length === 0 ? undefined : findOnPath(names, { pathEnv: env.PATH ?? '', platform, exists })
}

export function devToolsActivePortPath(profileDir) {
  return join(profileDir, 'DevToolsActivePort')
}

/** The file holds the debugging port on line 1 and the browser path on line 2. */
export function parseDevToolsActivePort(raw) {
  const [first, second] = String(raw ?? '').split(/\r?\n/)
  const port = Number.parseInt(first ?? '', 10)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`DevToolsActivePort has no usable port: ${JSON.stringify(String(raw ?? '').slice(0, 40))}`)
  }
  const path = typeof second === 'string' && second.startsWith('/') ? second : undefined
  return { port, path }
}

export function launchArgs({ profileDir, initialUrl = 'https://chatgpt.com/', headless = false }) {
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--disable-background-mode',
    '--window-size=1280,900',
    '--disable-session-crashed-bubble',
    initialUrl,
  ]
  if (headless) args.splice(6, 0, '--headless=new')
  return args
}
