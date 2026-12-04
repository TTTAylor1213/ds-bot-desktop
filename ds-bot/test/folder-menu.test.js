import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import ReactDOM from 'react-dom'
import { loadClientBundle } from './stateful-react.js'

const requireHarness = createRequire(join(process.env.DSH_HARNESS ?? fileURLToPath(new URL('../dev/harness', import.meta.url)), 'package.json'))
const { JSDOM } = requireHarness('jsdom')
const bundle = await loadClientBundle("export { FolderMenu } from './src/client/folder-menu.js'")

test('folder menu blocks a protected selection before saving and lets the user choose a child', async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  const { document } = window
  const globals = { window, document, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]))
  Object.assign(globalThis, globals)
  window.matchMedia = () => ({ matches: true })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('#root'))
  t.after(() => {
    act(() => root.unmount())
    Object.assign(globalThis, previous)
    window.close()
  })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', bundle)(module, module.exports,
    name => name === 'react' ? React : name === 'react-dom' ? ReactDOM : {})
  const { FolderMenu } = module.exports
  const saves = []
  const path = '/workspace/repo'
  const child = `${path}/src`
  const folder = { path, title: 'Repo' }
  let picker = 'native'
  const actions = {
    folders: async () => ({ team: '/team', picker, folders: [folder] }),
    folderCheck: async (paths, options) => ({
      results: paths.map(entry => entry === path
        ? { path: entry, ok: false, reason: 'contains-data', suggestion: options.suggest ? child : undefined }
        : { path: entry, ok: true, reason: 'ok' }),
    }),
    folderPick: async () => path,
    folderList: async (current) => ({
      path: current === '/team' ? '/workspace' : current,
      entries: current === path ? [{ path: child, name: 'src' }] : [{ path, name: 'Repo' }],
    }),
  }
  const button = text => [...document.querySelectorAll('button')].find(node => node.textContent.startsWith(text))
  const click = async text => act(async () => button(text).click())
  const warning = () => document.querySelector('[role=alert]')?.textContent
  await act(async () => root.render(React.createElement(FolderMenu, { actions, onPick: value => saves.push(value), run: task => task })))
  await act(async () => document.querySelector('.bt-folder-trigger').click())
  assert.equal(button('Repo').disabled, true)
  assert.match(button('Repo').title, /Choose a project subfolder/)
  await click('Choose a folder')
  assert.match(warning(), /\/workspace\/repo\/src/)
  assert.deepEqual(saves, [])

  await click('Enter a path')
  const input = document.querySelector('input')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  const enter = () => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  const type = async value => act(async () => {
    setValue.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await type(path)
  await act(async () => enter())
  await act(async () => delay(270))
  assert.equal(button('Use this folder').disabled, true)
  assert.match(warning(), /\/workspace\/repo\/src/)
  await act(async () => enter())
  assert.deepEqual(saves, [])
  await type(child)
  await act(async () => delay(270))
  assert.equal(warning(), undefined)
  assert.equal(button('Use this folder').disabled, false)
  await click('Use this folder')
  assert.deepEqual(saves, [child])

  picker = 'browse'
  await act(async () => document.querySelector('.bt-folder-trigger').click())
  await click('Browse folders')
  await click('Repo')
  assert.equal(button('Use this folder').disabled, true)
  assert.match(warning(), /\/workspace\/repo\/src/)
  await click('src')
  await click('Use this folder')
  assert.deepEqual(saves, [child, child])
})
