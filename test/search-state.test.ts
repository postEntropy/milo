import { afterEach, describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/core/agent/system.js'
import type { Auth, Config } from '../src/core/config/schema.js'
import { searchState } from '../src/core/search/state.js'

const config = (search?: Config['search']) => ({ search }) as Config
const auth = (search: Record<string, string> = {}) => ({ search }) as unknown as Auth

describe('the state of web search', () => {
  const originalExa = process.env.EXA_API_KEY
  const originalCustom = process.env.CUSTOM_SEARCH_KEY

  afterEach(() => {
    if (originalExa === undefined) delete process.env.EXA_API_KEY
    else process.env.EXA_API_KEY = originalExa
    if (originalCustom === undefined) delete process.env.CUSTOM_SEARCH_KEY
    else process.env.CUSTOM_SEARCH_KEY = originalCustom
  })

  it('is off when no search provider is configured or config is missing', () => {
    expect(searchState(config(undefined), auth())).toEqual({ kind: 'off' })
    expect(searchState(null, auth({ exa: 'secret' }))).toEqual({ kind: 'off' })
  })

  it('reports missing-key with the default env name when neither auth nor env has a key', () => {
    delete process.env.EXA_API_KEY
    expect(searchState(config({ provider: 'exa' }), auth())).toEqual({
      kind: 'missing-key',
      provider: 'exa',
      env: 'EXA_API_KEY',
    })
  })

  it('reports missing-key with the configured keyEnv override', () => {
    delete process.env.CUSTOM_SEARCH_KEY
    expect(searchState(config({ provider: 'exa', keyEnv: 'CUSTOM_SEARCH_KEY' }), auth())).toEqual({
      kind: 'missing-key',
      provider: 'exa',
      env: 'CUSTOM_SEARCH_KEY',
    })
  })

  it('is ready when the key is stored in auth.json', () => {
    delete process.env.EXA_API_KEY
    expect(searchState(config({ provider: 'exa' }), auth({ exa: 'sk-exa-123' }))).toEqual({
      kind: 'ready',
      provider: 'exa',
    })
  })

  it('is ready when the key comes from the environment', () => {
    process.env.EXA_API_KEY = 'env-exa-123'
    expect(searchState(config({ provider: 'exa' }), auth())).toEqual({
      kind: 'ready',
      provider: 'exa',
    })
  })

  it('tells the agent in the system prompt when web search is missing its API key', () => {
    const prompt = buildSystemPrompt({
      base: 'BASE',
      cwd: '/tmp/x',
      provider: 'chatgpt',
      model: 'm',
      memories: [],
      tools: [],
      search: { kind: 'missing-key', provider: 'exa', env: 'EXA_API_KEY' },
    })
    expect(prompt).toContain('Web search: set to Exa in the config, but no API key is configured')
    expect(prompt).toContain('EXA_API_KEY')
    expect(prompt).toContain('instead of saying web search is turned off')
  })

  it('tells the agent in the system prompt when web search is ready', () => {
    const prompt = buildSystemPrompt({
      base: 'BASE',
      cwd: '/tmp/x',
      provider: 'chatgpt',
      model: 'm',
      memories: [],
      tools: [],
      search: { kind: 'ready', provider: 'exa' },
    })
    expect(prompt).toContain('Web search right now: ready (Exa).')
  })
})
