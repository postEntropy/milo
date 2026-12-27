import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { LoadedConfig } from '../src/core/config/load.js'
import type { ClassifierConfig } from '../src/core/config/schema.js'
import { DEFAULT_SESSIONS } from '../src/core/config/schema.js'
import type { Tool } from '../src/core/tools/types.js'

// Point the app at a throwaway home *before* the config modules load.
const home = mkdtempSync(path.join(tmpdir(), 'milo-bootstrap-'))
process.env.MILO_HOME = home

const { createRuntime } = await import('../src/core/bootstrap.js')

const writeTool = {
  name: 'shell_command',
  description: '',
  schema: z.object({ command: z.string() }),
  async execute() {
    return { content: '' }
  },
} satisfies Tool<{ command: string }>

/** One config, varying only where the provider lives and whether it has a key. */
const loadedConfig = (
  baseURL: string,
  apiKey: string | false = 'k',
  browser = false,
  classifier: ClassifierConfig = { backend: 'commandcode' },
): LoadedConfig => ({
  config: {
    provider: 'test',
    model: 'test-model',
    providers: { test: { baseURL, wire: 'openai' } },
    models: {},
    memory: { derive: false, prune: false },
    sessions: DEFAULT_SESSIONS,
    history: { windowDays: 365 },
    traces: { enabled: true },
    display: { tools: 'full', thinking: 'expanded' },
    palette: { sync: false, palette: 'peach' },
    reasoningEffort: 'medium',
    google: { enabled: false },
    gateways: {},
    web: { enabled: true, host: '127.0.0.1', port: 7717 },
    permissions: { mode: 'auto', allow: [], deny: [], jevThreshold: 0.35, jevTimeoutMs: 1500 },
    classifier,
    browser: {
      enabled: browser,
      engine: 'chromium',
      chromePath: null,
      headless: true,
      profileDir: null,
      cdpUrl: null,
      keepSnapshots: 2,
    },
    computer: { enabled: false },
    jobs: { max: 8 },
    sandbox: 'off',
    verification: { enabled: false, timeoutMs: 120_000 },
  },
  provider: { id: 'test', baseURL, apiKey, wire: 'openai' },
  model: 'test-model',
})

const noul = (probability: number) =>
  vi.fn(
    async (_input: string | URL, _init?: RequestInit) =>
      new Response(JSON.stringify({ answers: { dangerous: { noul: probability } } }), {
        status: 200,
      }),
  )

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createRuntime', () => {
  it('wires sessions, memory and the permission policy together', async () => {
    const runtime = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    const session = await runtime.getSession({ gateway: 'cli', chatId: 't' })

    expect(session.id).toMatch(/^[a-z]+-[a-z]+-\d{1,3}$/)
    expect(runtime.permissions?.mode).toBe('auto')
  })

  it('judges the grey zone with the reviewer on Command Code', async () => {
    const fetchMock = noul(0.1)
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.commandcode.ai/provider/v1'),
      process.cwd(),
    )
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('allow')
    expect(fetchMock).toHaveBeenCalled()
  })

  it('asks instead of reviewing anywhere else', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(loadedConfig('https://api.openai.com/v1'), process.cwd())
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('ask')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reviews with a local Ollaya even when the chat provider is not Command Code', async () => {
    const fetchMock = noul(0.1)
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.openai.com/v1', false, false, { backend: 'ollaya' }),
      process.cwd(),
    )
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('allow')

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:11435/v1/systemone', expect.anything())
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(body.model).toBe('winnow:e4b')
  })

  it('reviews with OpenAI Decisions when its key is set', async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ answers: [{ type: 'predicate', name: 'dangerous', probability: 0.1 }] }),
          { status: 200 },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    process.env.MILO_TEST_DECISIONS_KEY = 'sk-test'
    try {
      const runtime = createRuntime(
        loadedConfig('https://api.openai.com/v1', false, false, {
          backend: 'openai',
          keyEnv: 'MILO_TEST_DECISIONS_KEY',
        }),
        process.cwd(),
      )
      expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('allow')

      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.openai.com/v1/decisions',
        expect.anything(),
      )
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
      expect(body.model).toBe('gpt-6-luna')
      expect(body.questions[0].type).toBe('predicate')
    } finally {
      delete process.env.MILO_TEST_DECISIONS_KEY
    }
  })

  it('has no OpenAI reviewer without a key', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.openai.com/v1', 'k', false, {
        backend: 'openai',
        keyEnv: 'MILO_TEST_NO_SUCH_KEY',
      }),
      process.cwd(),
    )
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('ask')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reviews through OpenRouter on the same TypeSafe wire', async () => {
    const fetchMock = noul(0.1)
    vi.stubGlobal('fetch', fetchMock)
    process.env.MILO_TEST_OPENROUTER_KEY = 'sk-or'
    try {
      const runtime = createRuntime(
        loadedConfig('https://api.openai.com/v1', false, false, {
          backend: 'openrouter',
          keyEnv: 'MILO_TEST_OPENROUTER_KEY',
        }),
        process.cwd(),
      )
      expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('allow')

      expect(fetchMock).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/systemone',
        expect.anything(),
      )
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
      expect(body.model).toBe('typesafe/jev-latest')
    } finally {
      delete process.env.MILO_TEST_OPENROUTER_KEY
    }
  })

  it('honors an explicit custom endpoint and model', async () => {
    const fetchMock = noul(0.2)
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.openai.com/v1', 'k', false, {
        backend: 'custom',
        url: 'http://classifier.test/v1',
        model: 'my-model',
      }),
      process.cwd(),
    )
    await runtime.permissions?.decide(writeTool, { command: 'npm test' })

    expect(fetchMock).toHaveBeenCalledWith('http://classifier.test/v1/systemone', expect.anything())
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))
    expect(body.model).toBe('my-model')
  })

  it('asks when a custom backend names no url', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.openai.com/v1', 'k', false, { backend: 'custom' }),
      process.cwd(),
    )
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('ask')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('has no reviewer without an API key', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const runtime = createRuntime(
      loadedConfig('https://api.commandcode.ai/provider/v1', false),
      process.cwd(),
    )
    expect(await runtime.permissions?.decide(writeTool, { command: 'npm test' })).toBe('ask')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('closes cleanly when nothing was ever used', async () => {
    const runtime = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    const session = await runtime.getSession({ gateway: 'cli', chatId: 'idle' })

    expect(session.id).toMatch(/^[a-z]+-[a-z]+-\d{1,3}$/)
    await expect(runtime.close()).resolves.toBeUndefined()
  })

  it('builds a browser only when the config turned one on', async () => {
    const off = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    expect(off.browser).toBeNull()
    // And closing an install that never started one is not a thing that hangs.
    await expect(off.close()).resolves.toBeUndefined()

    const on = createRuntime(loadedConfig('https://x.test/v1', 'k', true), process.cwd())
    expect(on.browser).not.toBeNull()
    // Nothing is launched until a tool is called, so this costs no process.
    expect(on.browser?.isRunning).toBe(false)
    await expect(on.close()).resolves.toBeUndefined()
  })

  it('begins a new conversation on a new run, and keeps the one it left', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_input: string | URL, _init?: RequestInit) =>
          new Response(
            'data: {"choices":[{"delta":{"content":"hi there"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      ),
    )

    const cli = { gateway: 'cli', chatId: 'restart' }

    const run = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    const opened = await run.sessionFor(cli)
    // The same run keeps talking in the conversation it opened.
    expect((await run.sessionFor(cli)).id).toBe(opened.id)
    // Spoken in, so there is something to keep: a conversation that is opened and
    // never used leaves nothing behind.
    for await (const _event of opened.send('remember me')) {
      // drain
    }

    // A restart is a second run over the same home, and it opens its own.
    await run.close()
    const restarted = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    const afterRestart = await restarted.sessionFor(cli)

    expect(afterRestart.id).not.toBe(opened.id)
    // What the closed run left behind is still on disk, to be resumed.
    const listed = await restarted.listSessions()
    expect(listed.some((entry) => entry.id === opened.id)).toBe(true)
    await restarted.close()
  })

  it('writes a turn to the history log of the home it was built for', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_input: string | URL, _init?: RequestInit) =>
          new Response(
            'data: {"choices":[{"delta":{"content":"hi there"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      ),
    )

    const runtime = createRuntime(loadedConfig('https://x.test/v1'), process.cwd())
    const session = await runtime.getSession({ gateway: 'cli', chatId: 'history' })
    for await (const _event of session.send('write this down')) {
      // drain
    }

    const dir = path.join(home, 'history')
    const [file] = readdirSync(dir).sort()
    // Other tests in this file write to the same day file, so this reads back
    // the lines this turn wrote rather than the whole log.
    const log = readFileSync(path.join(dir, file!), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.session === session.id)

    expect(file).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/)
    expect(log).toHaveLength(2)
    expect(log[0]).toMatchObject({
      kind: 'user',
      text: 'write this down',
      session: session.id,
    })
    expect(log[1]).toMatchObject({ kind: 'assistant', text: 'hi there' })
  })
  it('records full model requests only when tracing is enabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"trace response"}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )))
    const { readTraces } = await import('../src/core/traces.js')
    for (const enabled of [true, false]) {
      const loaded = loadedConfig('https://x.test/v1')
      loaded.config.traces.enabled = enabled
      loaded.config.sessions = { ...loaded.config.sessions, generateTitles: false, compaction: false }
      const runtime = createRuntime(loaded, process.cwd())
      try {
        const session = await runtime.getSession({ gateway: 'cli', chatId: `trace-${enabled}` })
        for await (const _ of session.send('trace input')) void _
        const events = readTraces().filter((event) => event.session === session.id)
        if (!enabled) {
          expect(events).toEqual([])
        } else {
          const request = events.find((event) => event.event === 'model.request')
          const turn = events.find((event) => event.event === 'turn')
          expect(request).toMatchObject({ input: { messages: expect.arrayContaining([expect.objectContaining({ role: 'user' })]) }, output: expect.arrayContaining([{ type: 'text', delta: 'trace response' }]) })
          expect(turn?.turn).toBe(request?.turn)
          expect(turn?.turn).toEqual(expect.any(String))
        }
      } finally {
        await runtime.close()
      }
    }
  })

})
