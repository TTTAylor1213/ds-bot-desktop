import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'smol-toml'
import { inheritCodexGateway } from '../src/codex-gateway.mjs'

test('adopts only the active API routing, refreshes on switch and preserves manual config', (t) => {
  const source = mkdtempSync(join(tmpdir(), 'dsbot-codex-source-'))
  const target = mkdtempSync(join(tmpdir(), 'dsbot-codex-test-'))
  t.after(() => { for (const dir of [source, target]) rmSync(dir, { recursive: true, force: true }) })
  const src = join(source, 'config.toml')
  const dst = join(target, 'config.toml')
  const auth = join(source, 'auth.json')
  const initial = 'model = "initial"\nopenai_base_url = "http://127.0.0.1:9000/v1"\n[model_providers.unused]\nbase_url = "https://unused.invalid/v1"\n'
  writeFileSync(src, initial)
  writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'gateway-key', tokens: { access_token: 'oauth' } }))
  const options = { sourceHome: source, env: {} }
  assert.equal(inheritCodexGateway(target, options), true)
  const first = parse(readFileSync(dst, 'utf8'))
  assert.equal(first.model, 'initial')
  assert.equal(first.model_providers.dsbot_inherited.base_url, 'http://127.0.0.1:9000/v1')
  assert.equal(first.model_providers.dsbot_inherited.experimental_bearer_token, 'gateway-key')
  assert.equal(Object.keys(first.model_providers).length, 1)
  assert.equal(existsSync(join(target, 'auth.json')), false)
  assert.equal(readFileSync(src, 'utf8'), initial)

  writeFileSync(src, 'model = "new"\nmodel_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.invalid/v1"\nenv_key = "RELAY_KEY"\n')
  assert.equal(inheritCodexGateway(target, { ...options, env: { RELAY_KEY: 'relay-key' } }), true)
  const second = parse(readFileSync(dst, 'utf8'))
  assert.equal(second.model, 'new')
  assert.equal(second.model_providers.dsbot_inherited.experimental_bearer_token, 'relay-key')

  writeFileSync(src, 'model = "official"\n')
  assert.equal(inheritCodexGateway(target, options), false)
  assert.equal(existsSync(dst), false)
  writeFileSync(dst, 'model = "manual"\n')
  writeFileSync(src, initial)
  assert.equal(inheritCodexGateway(target, options), false)
  assert.equal(readFileSync(dst, 'utf8'), 'model = "manual"\n')
})
