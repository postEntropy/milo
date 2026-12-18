import { afterEach, describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/core/agent/system.js'
import { credentialFor, credentialStatuses, resolveClassifier } from '../src/core/config/credentials.js'
import { ConfigSchema, emptyAuth, type Auth, type Config } from '../src/core/config/schema.js'

function makeConfig(overrides: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({
    provider: 'openrouter',
    model: 'test-model',
    providers: {
      openrouter: { name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1' },
      chatgpt: { name: 'ChatGPT (Codex)', baseURL: 'https://chatgpt.com/backend-api/codex', oauth: 'chatgpt' },
    },
    ...overrides,
  })
}

function makeAuth(overrides: Partial<Auth> = {}): Auth {
  return { ...emptyAuth(), ...overrides }
}

const missingOf = (config: Config | null, auth: Auth) =>
  credentialStatuses(config, auth).filter((item) => item.state === 'missing')

describe('credential readiness across configured capabilities', () => {
  const keys = [
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'EXA_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'DISCORD_BOT_TOKEN',
    'CUSTOM_CLASSIFIER_KEY',
  ] as const
  const saved: Record<string, string | undefined> = {}
  for (const key of keys) saved[key] = process.env[key]

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('reports empty when config is missing', () => {
    expect(credentialStatuses(null, makeAuth())).toEqual([])
  })

  it('flags missing provider, search, google, embedding, classifier and gateway credentials together', () => {
    for (const key of keys) delete process.env[key]
    const config = makeConfig({
      search: { provider: 'exa' },
      google: { enabled: true },
      memory: { embedding: { provider: 'openrouter' } },
      classifier: { backend: 'openai' },
      gateways: { telegram: { enabled: true, allowlist: [] } },
    })
    const missing = missingOf(config, makeAuth())
    expect(missing.map((item) => item.id)).toEqual([
      'provider',
      'search',
      'google',
      'embedding',
      'classifier',
      'gateway:telegram',
    ])
    expect(credentialFor(missing, 'embedding')?.env).toBe('OPENROUTER_API_KEY')
    expect(credentialFor(missing, 'classifier')?.env).toBe('OPENAI_API_KEY')
    expect(credentialFor(missing, 'gateway:telegram')?.env).toBe('TELEGRAM_BOT_TOKEN')
  })

  it('treats environment variables as ready across capabilities', () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-test'
    process.env.OPENAI_API_KEY = 'sk-oa-test'
    process.env.EXA_API_KEY = 'exa-test'
    process.env.TELEGRAM_BOT_TOKEN = 'tg-test'
    const config = makeConfig({
      search: { provider: 'exa' },
      memory: { embedding: { provider: 'openrouter' } },
      classifier: { backend: 'openai' },
      gateways: { telegram: { enabled: true, allowlist: [] } },
    })
    expect(missingOf(config, makeAuth())).toEqual([])
  })

  it('ignores the default commandcode classifier outside auto mode', () => {
    delete process.env.OPENROUTER_API_KEY
    const config = makeConfig({
      provider: 'chatgpt',
      permissions: { mode: 'yolo' },
      classifier: { backend: 'commandcode' },
    })
    const statuses = credentialStatuses(
      config,
      makeAuth({
        chatgpt: {
          accessToken: 'a',
          refreshToken: 'r',
          idToken: 'i',
          accountId: 'acct-1',
        },
      }),
    )
    expect(credentialFor(statuses, 'provider')?.state).toBe('ready')
    expect(credentialFor(statuses, 'classifier')).toBeUndefined()
  })

  it('flags the default commandcode classifier in auto mode when the active provider is not commandcode', () => {
    const config = makeConfig({
      provider: 'chatgpt',
      permissions: { mode: 'auto' },
      classifier: { backend: 'commandcode' },
    })
    const statuses = credentialStatuses(
      config,
      makeAuth({
        chatgpt: {
          accessToken: 'a',
          refreshToken: 'r',
          idToken: 'i',
          accountId: 'acct-1',
        },
      }),
    )
    expect(credentialFor(statuses, 'classifier')?.state).toBe('missing')
    expect(credentialFor(statuses, 'classifier')?.reason).toContain('Auto-mode reviewer is set to Command Code, which is unavailable for this run')
  })

  it('allows a keyless custom classifier endpoint but flags an unset explicit keyEnv', () => {
    delete process.env.CUSTOM_CLASSIFIER_KEY
    const keyless = makeConfig({
      classifier: { backend: 'custom', url: 'http://127.0.0.1:9000' },
    })
    const keylessResolved = resolveClassifier(keyless, makeAuth())
    expect(keylessResolved?.ok).toBe(true)
    expect(keylessResolved?.status.state).toBe('ready')

    const keyed = makeConfig({
      classifier: { backend: 'custom', url: 'https://classifier.example', keyEnv: 'CUSTOM_CLASSIFIER_KEY' },
    })
    const missingResolved = resolveClassifier(keyed, makeAuth())
    expect(missingResolved?.ok).toBe(false)
    expect(missingResolved?.status).toMatchObject({
      id: 'classifier',
      provider: 'custom',
      env: 'CUSTOM_CLASSIFIER_KEY',
      state: 'missing',
    })
    expect(missingResolved?.status.fix).not.toContain('Settings → API keys')

    process.env.CUSTOM_CLASSIFIER_KEY = 'secret-value'
    const readyResolved = resolveClassifier(keyed, makeAuth())
    expect(readyResolved?.ok).toBe(true)
    if (readyResolved?.ok) {
      expect(readyResolved.spec.apiKey).toBe('secret-value')
    }
  })

  it('skips disabled gateways and reports no missing line for them', () => {
    delete process.env.DISCORD_BOT_TOKEN
    const config = makeConfig({
      gateways: { discord: { enabled: false, allowlist: [] } },
    })
    const statuses = credentialStatuses(config, makeAuth({ providers: { openrouter: 'sk-or' } }))
    expect(credentialFor(statuses, 'gateway:discord')).toBeUndefined()
    expect(missingOf(config, makeAuth({ providers: { openrouter: 'sk-or' } }))).toEqual([])
  })

  it('excludes search, google, and active provider from generic prompt warnings', () => {
    const prompt = buildSystemPrompt({
      base: 'BASE',
      cwd: '/tmp/x',
      provider: 'chatgpt',
      model: 'm',
      memories: [],
      tools: [],
      search: { kind: 'missing-key', provider: 'exa', env: 'EXA_API_KEY' },
      google: { kind: 'wanted' },
      credentials: [
        {
          id: 'provider',
          area: 'provider',
          label: 'OpenRouter',
          state: 'missing',
          reason: 'PROVIDER_STALE_MARKER',
        },
        {
          id: 'search',
          area: 'search',
          label: 'Web search',
          state: 'missing',
          reason: 'SEARCH_DUP_MARKER',
        },
        {
          id: 'google',
          area: 'google',
          label: 'Google',
          state: 'missing',
          reason: 'GOOGLE_DUP_MARKER',
        },
        {
          id: 'embedding',
          area: 'embedding',
          label: 'Memory embeddings',
          provider: 'openrouter',
          env: 'OPENROUTER_API_KEY',
          state: 'missing',
          reason: 'Memory embeddings are set to OpenRouter, but no API key is configured.',
          fix: 'Add the OpenRouter API key in Settings → API keys.',
        },
      ],
    })
    expect(prompt).not.toContain('PROVIDER_STALE_MARKER')
    expect(prompt).not.toContain('SEARCH_DUP_MARKER')
    expect(prompt).not.toContain('GOOGLE_DUP_MARKER')
    expect(prompt).toContain('Missing credential (Memory embeddings):')
    expect(prompt).toContain('Memory embeddings are set to OpenRouter, but no API key is configured.')
  })

  it('clears a missing warning once the capability is turned off', () => {
    delete process.env.EXA_API_KEY
    const auth = makeAuth({ providers: { openrouter: 'sk-or' } })
    const on = makeConfig({ search: { provider: 'exa' } })
    expect(missingOf(on, auth).map((item) => item.id)).toEqual(['search'])
    const off = makeConfig({ search: undefined })
    expect(missingOf(off, auth)).toEqual([])
  })
})
