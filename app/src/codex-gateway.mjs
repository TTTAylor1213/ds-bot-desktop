import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { parse, stringify } from 'smol-toml'

const GENERATED = '# Managed by DS Bot from the active Codex API configuration.\n'
const INHERITED = 'dsbot_inherited'
const MODEL_KEYS = ['model', 'model_reasoning_effort', 'model_context_window', 'model_auto_compact_token_limit']
const PROVIDER_KEYS = ['query_params', 'http_headers', 'env_http_headers', 'supports_websockets',
  'request_max_retries', 'stream_max_retries', 'stream_idle_timeout_ms']

/** Read an optional Codex file. Other read errors leave the current configuration intact. */
function readOptional(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

/** Resolve only the active Responses API provider and its model settings. */
function gatewayConfig(source, sourceHome, env) {
  const active = source.model_provider ?? 'openai'
  const provider = source.model_providers?.[active] ?? {}
  const baseUrl = active === 'openai' ? source.openai_base_url : provider.base_url
  if (typeof baseUrl !== 'string' || !/^https?:\/\//iu.test(baseUrl)) return undefined
  if (provider.auth !== undefined || (provider.wire_api !== undefined && provider.wire_api !== 'responses')) return undefined

  const gateway = { name: provider.name ?? active, base_url: baseUrl, wire_api: 'responses', requires_openai_auth: false }
  for (const key of PROVIDER_KEYS) {
    if (provider[key] !== undefined) gateway[key] = provider[key]
  }

  // The isolated CLI uses the API credential only. ChatGPT OAuth state stays in the source home.
  let token = provider.experimental_bearer_token ?? env[provider.env_key ?? 'OPENAI_API_KEY']
  if (!token && (provider.env_key === undefined || provider.env_key === 'OPENAI_API_KEY')) {
    const auth = readOptional(join(sourceHome, 'auth.json'))
    if (auth !== undefined) token = JSON.parse(auth).OPENAI_API_KEY
  }
  if (typeof token === 'string' && token.trim() !== '') gateway.experimental_bearer_token = token
  else if (provider.env_key !== undefined) gateway.env_key = provider.env_key

  const config = { model_provider: INHERITED }
  for (const key of MODEL_KEYS) {
    if (source[key] !== undefined) config[key] = source[key]
  }
  if (typeof source.model_catalog_json === 'string' && source.model_catalog_json !== '') {
    const catalog = source.model_catalog_json
    config.model_catalog_json = isAbsolute(catalog) ? catalog : resolve(sourceHome, catalog)
  }
  config.model_providers = { [INHERITED]: gateway }
  return config
}

/** Refresh DS Bot's generated Codex config without changing personal or manually configured homes. */
export function inheritCodexGateway(targetHome, { sourceHome = join(homedir(), '.codex'), env = process.env } = {}) {
  const sourceText = readOptional(join(sourceHome, 'config.toml'))
  mkdirSync(targetHome, { recursive: true })
  const sourcePath = sourceText === undefined ? '' : realpathSync(sourceHome)
  const targetPath = realpathSync(targetHome)
  if (sourcePath.toLowerCase() === targetPath.toLowerCase()) return false

  const file = join(targetPath, 'config.toml')
  const current = readOptional(file)
  if (current !== undefined && !current.startsWith(GENERATED)) return false

  const config = sourceText === undefined ? undefined : gatewayConfig(parse(sourceText), sourcePath, env)
  if (config === undefined) {
    if (current !== undefined) rmSync(file)
    return false
  }
  const next = GENERATED + stringify(config)
  if (next !== current) {
    const temporary = join(targetPath, `.codex-gateway-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' })
      renameSync(temporary, file)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  return true
}
