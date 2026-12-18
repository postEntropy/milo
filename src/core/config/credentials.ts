/**
 * Credential readiness for every configured capability, said once.
 *
 * Read by startup logs, the system prompt, CLI setup, the web panel and the
 * iPhone so none of them can disagree about which active feature is missing a
 * key, token or account grant.
 */
import { googleState } from '../google/state.js'
import { embeddingKey } from '../memory/index.js'
import { searchState } from '../search/state.js'
import {
  CLASSIFIER_KEY_ENV,
  GATEWAY_ENV,
  PROVIDER_ENV,
  resolveClassifierKey,
  resolveGatewayToken,
  resolveProvider,
  type ResolvedProvider,
} from './load.js'
import {
  OLLAYA_DEFAULT_MODEL,
  OLLAYA_URL,
  OPENAI_DECISIONS_MODEL,
  OPENAI_DECISIONS_URL,
  OPENROUTER_DECISIONS_MODEL,
  OPENROUTER_URL,
  type Auth,
  type ClassifierBackend,
  type Config,
} from './schema.js'

export type CredentialArea =
  | 'provider'
  | 'search'
  | 'google'
  | 'embedding'
  | 'classifier'
  | 'gateway'

export interface CredentialStatus {
  /** Stable id: `provider`, `search`, `google`, `embedding`, `classifier`, or `gateway:<id>`. */
  id: string
  area: CredentialArea
  label: string
  provider?: string
  env?: string
  state: 'ready' | 'missing'
  reason?: string
  fix?: string
}

export interface ClassifierSpec {
  baseURL: string
  apiKey?: string
  headers?: Record<string, string>
  model?: string
  wire?: 'openai' | 'typesafe'
  backend: ClassifierBackend
  timeoutMs: number
}

export type ClassifierResolution =
  | { ok: true; spec: ClassifierSpec; status: CredentialStatus }
  | { ok: false; status: CredentialStatus }

function gatewayLabel(id: string): string {
  if (id === 'telegram') return 'Telegram'
  if (id === 'discord') return 'Discord'
  return id
}

/**
 * Single resolver shared by `buildClassifier` (runtime) and `credentialStatuses`
 * (settings & prompt), so classifier readiness and actual construction cannot drift.
 */
export function resolveClassifier(
  config: Config,
  auth: Auth,
  activeProvider?: ResolvedProvider,
): ClassifierResolution {
  const classifier = config.classifier
  const timeoutMs = classifier.timeoutMs ?? config.permissions.jevTimeoutMs

  if (classifier.backend === 'commandcode') {
    const entry = config.providers[config.provider]
    const resolved = activeProvider ?? resolveProvider(config, auth, config.provider)
    if (!resolved?.baseURL.includes('commandcode.ai')) {
      return {
        ok: false,
        status: {
          id: 'classifier',
          area: 'classifier',
          label: 'Reviewer model',
          provider: 'commandcode',
          state: 'missing',
          reason: 'Auto-mode reviewer is set to Command Code, which is unavailable for this run — Auto mode falls back to asking.',
          fix: 'Choose another classifier backend under Settings → Permissions (or start Milo on Command Code).',
        },
      }
    }
    if (typeof resolved.apiKey !== 'string' || !resolved.apiKey) {
      return {
        ok: false,
        status: {
          id: 'classifier',
          area: 'classifier',
          label: 'Reviewer model',
          provider: 'commandcode',
          env: entry?.keyEnv ?? PROVIDER_ENV.commandcode?.[0],
          state: 'missing',
          reason: 'Auto-mode reviewer uses Command Code, but no Command Code API key is configured.',
          fix: 'Add the Command Code API key in Settings → API keys (or `milo setup` → API keys).',
        },
      }
    }
    return {
      ok: true,
      spec: {
        baseURL: resolved.baseURL,
        apiKey: resolved.apiKey,
        headers: resolved.headers,
        model: classifier.model,
        timeoutMs,
        backend: classifier.backend,
      },
      status: { id: 'classifier', area: 'classifier', label: 'Reviewer model', provider: 'commandcode', state: 'ready' },
    }
  }

  if (classifier.backend === 'openai') {
    const apiKey = resolveClassifierKey(classifier, auth)
    const env = classifier.keyEnv ?? CLASSIFIER_KEY_ENV.openai
    if (!apiKey) {
      return {
        ok: false,
        status: {
          id: 'classifier',
          area: 'classifier',
          label: 'Reviewer model',
          provider: 'openai',
          ...(env ? { env } : {}),
          state: 'missing',
          reason: `Auto-mode reviewer is set to OpenAI, but no API key is configured${env ? ` (stored or \`${env}\`)` : ''}.`,
          fix: 'Add the OpenAI API key in Settings → API keys (or `milo setup` → API keys) and restart Milo.',
        },
      }
    }
    return {
      ok: true,
      spec: {
        baseURL: classifier.url ?? OPENAI_DECISIONS_URL,
        apiKey,
        model: classifier.model ?? OPENAI_DECISIONS_MODEL,
        wire: 'openai',
        timeoutMs,
        backend: classifier.backend,
      },
      status: { id: 'classifier', area: 'classifier', label: 'Reviewer model', provider: 'openai', state: 'ready' },
    }
  }

  const baseURL =
    classifier.url ??
    (classifier.backend === 'openrouter'
      ? OPENROUTER_URL
      : classifier.backend === 'ollaya'
        ? OLLAYA_URL
        : undefined)
  if (!baseURL) {
    return {
      ok: false,
      status: {
        id: 'classifier',
        area: 'classifier',
        label: 'Reviewer model',
        provider: 'custom',
        state: 'missing',
        reason: 'Auto-mode reviewer is set to custom, but no endpoint URL is configured.',
        fix: 'Set the classifier URL in Settings → Permissions.',
      },
    }
  }

  if (classifier.backend === 'ollaya') {
    return {
      ok: true,
      spec: {
        baseURL,
        apiKey: resolveClassifierKey(classifier, auth) || 'local',
        model: classifier.model ?? OLLAYA_DEFAULT_MODEL,
        timeoutMs,
        backend: classifier.backend,
      },
      status: { id: 'classifier', area: 'classifier', label: 'Reviewer model', provider: 'ollaya', state: 'ready' },
    }
  }

  const apiKey = resolveClassifierKey(classifier, auth)
  const env = classifier.keyEnv ?? CLASSIFIER_KEY_ENV[classifier.backend]

  if (classifier.backend === 'openrouter') {
    if (!apiKey) {
      return {
        ok: false,
        status: {
          id: 'classifier',
          area: 'classifier',
          label: 'Reviewer model',
          provider: 'openrouter',
          ...(env ? { env } : {}),
          state: 'missing',
          reason: `Auto-mode reviewer is set to OpenRouter, but no API key is configured${env ? ` (stored or \`${env}\`)` : ''}.`,
          fix: 'Add the OpenRouter API key in Settings → API keys (or `milo setup` → API keys) and restart Milo.',
        },
      }
    }
    return {
      ok: true,
      spec: {
        baseURL,
        apiKey,
        model: classifier.model ?? OPENROUTER_DECISIONS_MODEL,
        timeoutMs,
        backend: classifier.backend,
      },
      status: { id: 'classifier', area: 'classifier', label: 'Reviewer model', provider: 'openrouter', state: 'ready' },
    }
  }

  // Custom endpoint: keyless is allowed, but an explicit `keyEnv` that fails to
  // resolve is a misconfiguration — report it without pointing at the API keys UI,
  // which cannot store an arbitrary env var name.
  if (classifier.keyEnv && !apiKey) {
    return {
      ok: false,
      status: {
        id: 'classifier',
        area: 'classifier',
        label: 'Reviewer model',
        provider: 'custom',
        env: classifier.keyEnv,
        state: 'missing',
        reason: `Auto-mode reviewer is set to custom with \`keyEnv: ${classifier.keyEnv}\`, but that environment variable is not set.`,
        fix: `Set \`${classifier.keyEnv}\` in the environment and restart Milo.`,
      },
    }
  }

  return {
    ok: true,
    spec: {
      baseURL,
      ...(apiKey ? { apiKey } : {}),
      model: classifier.model,
      timeoutMs,
      backend: classifier.backend,
    },
    status: { id: 'classifier', area: 'classifier', label: 'Reviewer model', provider: 'custom', state: 'ready' },
  }
}

/**
 * Reports credential readiness for every capability currently turned on or
 * explicitly selected in `config.yml`.
 */
export function credentialStatuses(config: Config | null, auth: Auth): CredentialStatus[] {
  if (!config) return []
  const items: CredentialStatus[] = []

  // Active chat provider
  const activeEntry = config.providers[config.provider]
  if (activeEntry) {
    const resolved = resolveProvider(config, auth, config.provider)
    const oauth = resolved?.oauth
    const env = activeEntry.keyEnv ?? PROVIDER_ENV[config.provider]?.[0]
    if (resolved && resolved.apiKey === undefined) {
      items.push({
        id: 'provider',
        area: 'provider',
        label: resolved.name ?? config.provider,
        provider: config.provider,
        ...(oauth ? {} : env ? { env } : {}),
        state: 'missing',
        reason: oauth === 'chatgpt'
          ? 'ChatGPT provider is selected, but no account is signed in.'
          : `Active provider (${resolved.name ?? config.provider}) has no API key configured${env ? ` (stored or \`${env}\`)` : ''}.`,
        fix: oauth === 'chatgpt'
          ? 'Sign in under Settings → Provider & model.'
          : 'Add the API key in Settings → API keys (or `milo setup` → API keys).',
      })
    } else {
      items.push({
        id: 'provider',
        area: 'provider',
        label: resolved?.name ?? config.provider,
        provider: config.provider,
        state: 'ready',
      })
    }
  }

  // Web search
  const search = searchState(config, auth)
  if (search.kind === 'missing-key') {
    items.push({
      id: 'search',
      area: 'search',
      label: 'Web search',
      provider: search.provider,
      env: search.env,
      state: 'missing',
      reason: `Web search is set to ${search.provider}, but no API key is configured (stored or \`${search.env}\`).`,
      fix: 'Add the API key in Settings → API keys (or `milo setup` → API keys) and restart Milo.',
    })
  } else if (search.kind === 'ready') {
    items.push({ id: 'search', area: 'search', label: 'Web search', provider: search.provider, state: 'ready' })
  }

  // Google (Gmail and Drive)
  const google = googleState(config, auth)
  if (google.kind === 'wanted') {
    items.push({
      id: 'google',
      area: 'google',
      label: 'Google',
      state: 'missing',
      reason: 'Google (Gmail and Drive) is enabled, but no account is connected.',
      fix: 'Run `milo google connect` in a terminal and restart Milo.',
    })
  } else if (google.kind === 'connected' && google.enabled) {
    items.push({ id: 'google', area: 'google', label: 'Google', state: 'ready' })
  }

  // Memory embeddings (OpenRouter) — reuses `embeddingKey` so resolution never drifts.
  if (config.memory?.embedding?.provider === 'openrouter') {
    const entry = config.providers.openrouter ?? { baseURL: OPENROUTER_URL }
    const env = entry.keyEnv ?? PROVIDER_ENV.openrouter?.[0] ?? 'OPENROUTER_API_KEY'
    if (!embeddingKey(config, auth)) {
      items.push({
        id: 'embedding',
        area: 'embedding',
        label: 'Memory embeddings',
        provider: 'openrouter',
        env,
        state: 'missing',
        reason: `Memory embeddings are set to OpenRouter, but no API key is configured (stored or \`${env}\`) — recall keeps to words only.`,
        fix: 'Add the OpenRouter API key in Settings → API keys (or `milo setup` → API keys) and restart Milo.',
      })
    } else {
      items.push({ id: 'embedding', area: 'embedding', label: 'Memory embeddings', provider: 'openrouter', state: 'ready' })
    }
  }

  // Auto-mode classifier / reviewer — only checked when auto mode is active or
  // the user chose a non-default backend.
  const classifierActive = config.permissions.mode === 'auto' || config.classifier.backend !== 'commandcode'
  if (classifierActive) {
    items.push(resolveClassifier(config, auth).status)
  }

  // Enabled chat gateways
  for (const [id, entry] of Object.entries(config.gateways ?? {})) {
    if (!entry?.enabled) continue
    const token = resolveGatewayToken(id, auth)
    const env = GATEWAY_ENV[id]
    const label = gatewayLabel(id)
    if (!token) {
      items.push({
        id: `gateway:${id}`,
        area: 'gateway',
        label,
        provider: id,
        ...(env ? { env } : {}),
        state: 'missing',
        reason: `${label} gateway is enabled, but no bot token is configured${env ? ` (stored or \`${env}\`)` : ''}.`,
        fix: `Add the ${label} bot token in Settings → API keys (or \`milo setup\` → API keys) and restart Milo.`,
      })
    } else {
      items.push({ id: `gateway:${id}`, area: 'gateway', label, provider: id, state: 'ready' })
    }
  }

  return items
}

export function credentialFor(statuses: readonly CredentialStatus[], id: string): CredentialStatus | undefined {
  return statuses.find((item) => item.id === id)
}
