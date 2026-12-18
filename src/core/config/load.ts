import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import lockfile from 'proper-lockfile'
import { writeFileAtomicSync, writePrivateFileSync } from '../../util/fs.js'
import { errorMessage } from '../../util/errors.js'
import { logWarn } from '../../util/log.js'
import { DEFAULT_SEARCH_KEY_ENV } from '../search/types.js'
import { listModels, normalizeModels, type ModelInfo } from '../providers/models.js'
import { chatGptModels } from '../chatgpt/models.js'
import type { ReasoningEffort } from '../providers/types.js'
import type { PermissionMode } from '../tools/permission.js'
import { MILO_HOME, authFile, configFile } from './paths.js'
import { findPreset } from './presets.js'
import type { ProviderOAuth } from './schema.js'
import { applyConfig, readDocument, renderDocument } from './document.js'
import {
  AuthSchema,
  ConfigSchema,
  DEFAULT_DISPLAY,
  DEFAULT_PALETTE,
  emptyAuth,
  type Auth,
  type ClassifierBackend,
  type ClassifierConfig,
  type Config,
  type DisplayConfig,
  type PaletteConfig,
  type ProviderEntry,
} from './schema.js'

export const PROVIDER_ENV: Record<string, string[]> = {
  commandcode: ['COMMANDCODE_API_KEY', 'CMD_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
}

export const GATEWAY_ENV: Record<string, string> = {
  telegram: 'TELEGRAM_BOT_TOKEN',
  discord: 'DISCORD_BOT_TOKEN',
  // Not a chat bot, but the same shape: the string the surface authenticates
  // with. Unlike the two above, its absence is not a misconfiguration — the web
  // server mints a fresh token per run instead.
  web: 'MILO_WEB_TOKEN',
}

export interface ResolvedProvider {
  id: string
  name?: string
  baseURL: string
  apiKey?: string | false
  wire?: 'openai' | 'anthropic' | 'responses' | 'auto'
  nativePdf?: boolean
  headers?: Record<string, string>
  /** A provider reached with a sign-in: the key is absent, and `auth.chatgpt` is the grant. */
  oauth?: ProviderOAuth
}

export interface LoadedConfig {
  config: Config
  provider: ResolvedProvider
  model: string
}

export function configExists(): boolean {
  return existsSync(configFile())
}

export function readConfig(): Config | null {
  if (!existsSync(configFile())) return null
  const doc = readDocument()
  // The same contract `JSON.parse` had: a file that cannot be read is reported
  // rather than half-read, and the defensive readers catch it and keep going.
  if (doc.errors.length > 0) throw doc.errors[0]
  return ConfigSchema.parse(doc.toJS())
}

export function saveConfig(config: Config): void {
  mkdirSync(MILO_HOME, { recursive: true })
  // Read, edit, write — rather than serialize the object over the file — so the
  // comments the file carries, ours and anyone else's, survive the write.
  const doc = readDocument()
  applyConfig(doc, config)
  writeFileAtomicSync(configFile(), renderDocument(doc))
}

export function readAuth(): Auth {
  if (!existsSync(authFile())) return emptyAuth()
  try {
    return AuthSchema.parse(JSON.parse(readFileSync(authFile(), 'utf8')))
  } catch (error) {
    logWarn(`could not read ${authFile()} (starting with no keys): ${errorMessage(error)}`)
    return emptyAuth()
  }
}

/**
 * `auth.json` stays JSON, and stays a whole-file rewrite: it holds secrets, it is
 * written only by Milo, and nobody has a reason to annotate it — which is the
 * entire case for YAML next door.
 */
export function saveAuth(auth: Auth): void {
  mkdirSync(MILO_HOME, { recursive: true })
  writePrivateFileSync(authFile(), `${JSON.stringify(auth, null, 2)}\n`)
}

let authLockTail: Promise<void> = Promise.resolve()

/** Serializes read-modify-write updates to `auth.json` across async callers and processes. */
export async function updateAuth(mutate: (auth: Auth) => void): Promise<void> {
  const previous = authLockTail
  let unlock!: () => void
  authLockTail = new Promise<void>((resolve) => {
    unlock = resolve
  })
  await previous
  const file = authFile()
  let release: (() => Promise<void>) | undefined
  let compromised = false
  try {
    mkdirSync(MILO_HOME, { recursive: true })
    release = await lockfile.lock(file, {
      realpath: false,
      stale: 10_000,
      retries: { retries: 15, factor: 1.5, minTimeout: 20, maxTimeout: 250, randomize: true },
      onCompromised: (error) => {
        compromised = true
        logWarn(`lost the lock on ${file}: ${errorMessage(error)}`)
      },
    })
    const auth = readAuth()
    mutate(auth)
    if (compromised) throw new Error(`lost lock before writing ${file}`)
    saveAuth(auth)
  } finally {
    try {
      if (!compromised) await release?.()
    } catch {
      // Lock may already be released or compromised.
    } finally {
      unlock()
    }
  }
}

/**
 * The config as it is on disk, or null when it is missing or unreadable. The
 * readers that only want one setting use this: a corrupt file should not turn
 * `/mode` or `/tools` into an error in the middle of a conversation.
 */
function readConfigOrNull(): Config | null {
  try {
    return readConfig()
  } catch (error) {
    logWarn(`could not read ${configFile()}: ${errorMessage(error)}`)
    return null
  }
}

/**
 * Writes the permission mode to disk. Without this a `/mode` set from a chat
 * lives only in the running process and dies with it.
 */
export function setPermissionMode(mode: PermissionMode): void {
  const config = readConfigOrNull()
  if (!config) return
  saveConfig({ ...config, permissions: { ...config.permissions, mode } })
}

/** Applies a display change and writes it down, for the same reason as `/mode`. */
export function setDisplay(patch: Partial<DisplayConfig>): void {
  const config = readConfigOrNull()
  if (!config) return
  saveConfig({ ...config, display: { ...config.display, ...patch } })
}

/** Writes down how hard the model should think. */
export function setReasoningEffort(effort: ReasoningEffort): void {
  const config = readConfigOrNull()
  if (!config) return
  saveConfig({ ...config, reasoningEffort: effort })
}

/**
 * Writes down the provider and its model together, so a switch made in a chat
 * outlives the process. The two travel as a pair: a model id belongs to the
 * provider that serves it, so persisting one without the other would leave the
 * file inconsistent — and there is deliberately no model-only writer here.
 */
export function setProvider(id: string, model: string): void {
  const config = readConfigOrNull()
  if (!config) return
  saveConfig({ ...config, provider: id, model })
}

/**
 * The display settings as they are on disk. Read per turn by the bot gateways,
 * so a `/tools` typed in a chat takes effect without restarting `milo serve`.
 * A corrupt file falls back to the defaults rather than failing the turn.
 */
export function readDisplay(): DisplayConfig {
  return readConfigOrNull()?.display ?? DEFAULT_DISPLAY
}

/**
 * The shared accent palette and whether sync is on. Falls back to Peach with
 * sync off when the file does not exist yet or cannot be read.
 */
export function readPalette(): PaletteConfig {
  return readConfigOrNull()?.palette ?? DEFAULT_PALETTE
}

/**
 * A provider's key: what this install stores first, the environment second.
 *
 * The stored key is the person's explicit choice — `milo setup` and the model
 * picker write it — and a variable left in a shell from a key that was since
 * rotated would otherwise win without saying so, leaving every surface failing
 * after the key had been changed. The environment is the fallback for a machine
 * configured entirely that way (CI, a container), where nothing is stored.
 */
export function resolveApiKey(id: string, entry: ProviderEntry, auth: Auth): string | false | undefined {
  const stored = auth.providers[id]
  if (stored?.trim()) return stored.trim()
  const envNames = [entry.keyEnv, ...(PROVIDER_ENV[id] ?? [])].filter(
    (name): name is string => Boolean(name),
  )
  for (const name of envNames) {
    const value = process.env[name]
    if (value?.trim()) return value.trim()
  }
  if (entry.keyless) return false
  return undefined
}

/** A gateway's token: stored first, as a provider's key is. */
export function resolveGatewayToken(id: string, auth: Auth): string | undefined {
  const stored = auth.gateways[id]
  if (stored?.trim()) return stored.trim()
  const envName = GATEWAY_ENV[id]
  if (envName && process.env[envName]?.trim()) return process.env[envName]!.trim()
  return undefined
}

/** A search provider's key: stored first, as a provider's key is. */
export function resolveSearchKey(
  search: { provider: 'tavily' | 'exa' | 'parallel'; keyEnv?: string } | undefined,
  auth: Auth,
): string | undefined {
  if (!search) return undefined
  const stored = auth.search[search.provider]
  if (stored?.trim()) return stored.trim()
  const envName = search.keyEnv ?? DEFAULT_SEARCH_KEY_ENV[search.provider]
  const fromEnv = process.env[envName]
  if (fromEnv?.trim()) return fromEnv.trim()
  return undefined
}

/** The env var each backend falls back to when the config names none. */
export const CLASSIFIER_KEY_ENV: Partial<Record<ClassifierBackend, string>> = {
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
}

/**
 * The key the classifier asks with: the named env var (or the backend's own
 * default one) first, then what the install has stored — the same order a chat
 * provider's key is resolved, so one OpenAI or OpenRouter key serves chat and
 * decisions alike. Ollaya is a local daemon, not a keyed service, and takes none
 * here.
 */
export function resolveClassifierKey(classifier: ClassifierConfig, auth: Auth): string | undefined {
  const envName = classifier.keyEnv ?? CLASSIFIER_KEY_ENV[classifier.backend]
  const fromEnv = envName ? process.env[envName]?.trim() : undefined
  if (fromEnv) return fromEnv
  if (classifier.backend === 'openai') return auth.providers.openai?.trim() || undefined
  if (classifier.backend === 'openrouter') return auth.providers.openrouter?.trim() || undefined
  return undefined
}

/**
 * A provider resolved from what is on disk: the config entry for `id` with the
 * key it needs. The same shape `loadConfig` builds for the active one, so a
 * surface that switches provider at runtime is handed exactly what a fresh start
 * would have given it. Undefined when the id is not configured.
 */
export function resolveProvider(config: Config, auth: Auth, id: string): ResolvedProvider | undefined {
  const entry = config.providers[id]
  if (!entry) return undefined
  const oauth = entry.oauth ?? findPreset(id)?.oauth
  const hasChatGpt = Boolean(auth.chatgpt || (auth.chatgptAccounts && auth.chatgptAccounts.length > 0))
  return {
    id,
    name: entry.name,
    baseURL: entry.baseURL,
    wire: entry.wire,
    nativePdf: entry.nativePdf,
    headers: entry.headers,
    // `false` means "needs no pasted key", which is also true of a signed-in
    // provider: the surface that checks for a missing key must not send a
    // ChatGPT install back to the key screen. Before the sign-in exists it is
    // `undefined`, so the terminal opens the model picker and offers the login.
    apiKey: oauth === 'chatgpt' && !hasChatGpt ? undefined : oauth ? false : resolveApiKey(id, entry, auth),
    ...(oauth ? { oauth } : {}),
  }
}

/**
 * The providers this install can actually talk through: the configured entries
 * whose key resolves, or that need none. Every surface that lets someone switch
 * provider draws its list from here, so they cannot disagree about what is
 * available or what it is called.
 */
export function listProviders(): { id: string; name: string }[] {
  const config = readConfigOrNull()
  if (!config) return []
  const auth = readAuth()
  return Object.entries(config.providers)
    .filter(([id, entry]) => {
      const oauth = entry.oauth ?? findPreset(id)?.oauth
      // A signed-in provider is available for a different reason than a keyed
      // one: the grant, not a string, is what makes it usable.
      if (oauth === 'chatgpt') return Boolean(auth.chatgpt)
      return resolveApiKey(id, entry, auth) !== undefined
    })
    .map(([id, entry]) => ({ id, name: entry.name ?? findPreset(id)?.name ?? id }))
}

/**
 * The models a configured provider serves, for a surface that lets someone pick
 * one: the provider's own catalog when it answers, and the preset's short list
 * when the call fails. Read from disk per call, so a provider configured since
 * startup is found. A catalog URL that is neither HTTPS nor loopback is refused
 * rather than sent the key in the clear.
 */
export async function listProviderModels(id: string): Promise<ModelInfo[]> {
  const config = readConfig()
  if (!config) throw new Error('Milo is not configured.')
  const entry = config.providers[id]
  if (!entry) {
    // The ChatGPT catalog is local (Codex's cache) and does not depend on the
    // entry existing, so browsing the preset before saving still shows models.
    const preset = findPreset(id)
    if (preset?.oauth === 'chatgpt') return chatGptModels()
    throw new Error(`Provider "${id}" is not configured.`)
  }
  const modelUrl = new URL(entry.baseURL)
  if (modelUrl.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(modelUrl.hostname)) {
    throw new Error('Model catalog URLs must use HTTPS unless they point to localhost.')
  }
  const oauth = entry.oauth ?? findPreset(id)?.oauth
  // The ChatGPT backend serves no `/models`; the catalog is the Codex CLI's own
  // cache beside it, or the preset's short list when Codex is not installed.
  if (oauth === 'chatgpt') return chatGptModels()
  const apiKey = resolveApiKey(id, entry, readAuth())
  return listModels({ baseURL: entry.baseURL, wire: entry.wire, headers: entry.headers, apiKey })
    .catch(() => normalizeModels(findPreset(id)?.models ?? []))
}

export function loadConfig(): LoadedConfig | null {
  const config = readConfig()
  if (!config) return null

  const auth = readAuth()
  const provider = resolveProvider(config, auth, config.provider)
  if (!provider) {
    throw new Error(`Provider "${config.provider}" is not configured in ${configFile()}`)
  }

  return { config, model: config.model, provider }
}
