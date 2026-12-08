// Live smoke test for the CDP path: launch the adapter's own Chromium, attach to it,
// load chatgpt.com, and report what the page says. It never types or clicks, so it
// cannot spend an account message; without a logged-in profile it should report the
// login form, which is exactly what the transport needs to know.
//
//   node chatgpt-web-adapter/dev/cdp-smoke.mjs [profileDir] [--headless] [--headed]

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureBrowser, openChatgptPage } from '../src/browser/launcher.js'
import { pickBrowser } from '../src/browser/find-browser.js'

const args = process.argv.slice(2)
const profileDir = args.find(arg => !arg.startsWith('--')) ?? join(tmpdir(), 'cwa-cdp-smoke')
const headless = !args.includes('--headed')
const log = (level, message, fields = {}) => console.error(JSON.stringify({ level, message, ...fields }))

let browser
let page
try {
  const executable = pickBrowser()
  if (executable === undefined) {
    console.log(JSON.stringify({ ok: false, reason: 'no-browser' }))
    process.exit(2)
  }
  browser = await ensureBrowser({ executable, profileDir, headless, log })
  page = await openChatgptPage({ wsUrl: browser.wsUrl, log })
  await page.navigate('https://chatgpt.com/')

  const deadline = Date.now() + 45_000
  let snapshot
  while (Date.now() < deadline) {
    snapshot = await page.snapshot().catch(error => ({ error: String(error?.message ?? error) }))
    if (snapshot.error !== undefined) {
      await new Promise(resolve => setTimeout(resolve, 500))
      continue
    }
    if (snapshot.hasComposer || snapshot.login || snapshot.limited) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  console.log(JSON.stringify({
    ok: snapshot?.hasComposer === true || snapshot?.login === true,
    executable,
    port: browser.port,
    profileDir,
    url: snapshot?.url,
    title: snapshot?.title,
    composer: snapshot?.hasComposer === true,
    loginForm: snapshot?.login === true,
    rateLimited: snapshot?.limited === true,
    challenge: snapshot?.challenge === true,
  }))
} catch (error) {
  console.log(JSON.stringify({ ok: false, reason: String(error?.code ?? 'ERROR'), message: String(error?.message ?? error) }))
  process.exitCode = 1
} finally {
  page?.close()
  browser?.child?.kill()
}
