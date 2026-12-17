import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { AgentEvent } from '../src/core/agent/events.js'
import { SqliteMemory } from '../src/core/memory/sqlite.js'
import { DEFAULT_RECALL_LIMIT, type Memory, type MemoryScope } from '../src/core/memory/index.js'
import type {
  ChatRequest,
  Provider,
  ReasoningEffort,
  StreamEvent,
  ToolSpec,
} from '../src/core/providers/types.js'
import type { HistoryEntry } from '../src/core/history.js'
import { ROUTINE_GATEWAY } from '../src/core/routines.js'
import { CrewStore } from '../src/core/crew.js'
import { Session, type SendOptions, type SessionOptions } from '../src/core/session.js'
import { MemorySessionStore } from '../src/core/sessions/memory-store.js'
import { DEFAULT_SESSIONS, type SessionsConfig } from '../src/core/config/schema.js'
import { MemoryRecapStore } from '../src/core/sessions/recap.js'
import { FileSessionStore } from '../src/core/sessions/file-store.js'
import { createToolRegistry, sessionsTool } from '../src/core/tools/index.js'
import { DefaultPermissionPolicy } from '../src/core/tools/permission.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import type { Tool, ToolContext } from '../src/core/tools/types.js'

type Extra = Omit<SessionOptions, 'record' | 'scope' | 'store' | 'provider' | 'memory'>

class CapturingProvider implements Provider {
  readonly id = 'capturing'
  lastSystem?: string
  lastMaxTokens?: number
  lastEffort?: ReasoningEffort
  lastTools?: ToolSpec[]
  lastMessages?: ChatRequest['messages']
  lastNativePdf?: boolean
  lastModel?: string

  async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    this.lastSystem = [req.system, req.systemDynamic].filter(Boolean).join('\n\n') || undefined
    this.lastMaxTokens = req.maxTokens
    this.lastEffort = req.reasoningEffort
    this.lastTools = req.tools
    this.lastMessages = structuredClone(req.messages)
    this.lastNativePdf = req.nativePdf
    this.lastModel = req.model
    yield { type: 'text', delta: 'SECRET_ASSISTANT_REPLY' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

async function run(input: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
  const provider = new CapturingProvider()
  const memory = new SqliteMemory({ dir })
  const store = new MemorySessionStore()
  const scope: MemoryScope = { gateway: 'cli', chatId: 't' }
  const base: Extra = {
    model: 'test-model',
    system: 'BASE',
    registry: createToolRegistry(),
    cwd: process.cwd(),
    maxSteps: 4,
  }

  const record = await store.create()
  const session = new Session({ ...base, provider, memory, store, scope, record })

  const events = []
  for await (const event of session.send(input)) events.push(event)
  return { provider, memory, store, scope, base, record, session, events }
}

/** A session on a throwaway store, for testing the provider's behaviour. */
async function sessionWith(provider: Provider, extra: Partial<SessionOptions> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
  const memory = new SqliteMemory({ dir })
  const store = new MemorySessionStore()
  const scope: MemoryScope = { gateway: 'cli', chatId: 'abort' }
  const record = await store.create()
  const session = new Session({
    model: 'test-model',
    system: 'BASE',
    registry: createToolRegistry(),
    memory,
    store,
    scope,
    record,
    cwd: process.cwd(),
    provider,
    maxSteps: 4,
    ...extra,
  })
  return { session, memory, scope, store }
}

function abortError(): Error {
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

describe('Session', () => {
  it('builds a system prompt with environment and tools', async () => {
    const { provider } = await run('hello there')
    expect(provider.lastSystem).toContain('## Environment')
    expect(provider.lastSystem).not.toContain(process.cwd())
    expect(provider.lastSystem).toContain('A project is selected')
    expect(provider.lastSystem).toContain('## Available tools')
    expect(provider.lastSystem).toContain('read_file(path, offset?, limit?)')
  })

  it('leaves the store of facts alone and keeps the turn in the log', async () => {
    const { memory, scope } = await run('my editor is Neovim')

    // What was typed is in the history log, and recall reads it from there. The
    // store is for what the model decided was worth keeping: a session writing
    // the turn into it as well is the copy this design removed. The reply is not
    // in either — a reply is not a fact.
    expect(await memory.recall(scope, 'which editor do I like?', { limit: 5 })).toEqual([])
    expect(await memory.recall(scope, 'SECRET_ASSISTANT_REPLY', { limit: 5 })).toEqual([])
  })

  it('takes up a message sent mid-turn, and writes it down as it arrives', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const memory = new SqliteMemory({ dir })
    // A file store, not the in-memory one: it hands back a copy, so reading it
    // mid-turn says what is really on disk.
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const scope: MemoryScope = { gateway: 'cli', chatId: 'steer' }
    const record = await store.create()
    const logged: HistoryEntry[] = []

    const steering: string[] = []
    let step = 0
    let onDiskWhenAnswered: string[] | undefined

    const provider: Provider = {
      id: 'steering',
      async *stream(): AsyncGenerator<StreamEvent> {
        step += 1
        if (step === 1) {
          yield { type: 'text', delta: 'let me look' }
          // The user corrects the answer while it is still coming in.
          steering.push('the config lives in ~/.milo')
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        // Answering the correction, it has to be on disk already: a crash here
        // must not lose what the user said.
        onDiskWhenAnswered = (await store.load(record.id))?.messages.map((message) => message.role)
        yield { type: 'text', delta: 'checking there' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory,
      store,
      scope,
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
      history: { append: (entries) => logged.push(...entries) },
    })

    const events = []
    for await (const event of session.send('where does the config live?', { steering })) {
      events.push(event)
    }

    expect(events.filter((event) => event.type === 'steer')).toEqual([
      { type: 'steer', text: 'the config lives in ~/.milo' },
    ])
    // One turn, two steps — not a second turn.
    expect(step).toBe(2)
    expect(onDiskWhenAnswered).toEqual(['user', 'assistant', 'user'])
    expect(
      logged.filter((entry) => entry.kind === 'user').map((entry) => entry.text),
    ).toEqual(['where does the config live?', 'the config lives in ~/.milo'])
  })

  it('lets the model save a fact with the remember tool', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const memory = new SqliteMemory({ dir })
    const store = new MemorySessionStore()
    const scope: MemoryScope = { gateway: 'cli', chatId: 'remember' }
    const record = await store.create()

    // First step asks for a tool, second answers — the shape of a real turn.
    let step = 0
    const provider: Provider = {
      id: 'remembering',
      async *stream(): AsyncGenerator<StreamEvent> {
        step += 1
        if (step === 1) {
          yield {
            type: 'tool-call',
            id: 'c1',
            name: 'remember',
            args: { facts: ['Renato deploys on Fridays'] },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'noted' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory,
      store,
      scope,
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
    })

    const events = []
    for await (const event of session.send('note that for later')) events.push(event)

    const toolEnd = events.find((event) => event.type === 'tool-end')
    expect(toolEnd).toMatchObject({ name: 'remember', isError: false })

    // Recalled by a later question, through the same scope the tool wrote to.
    const hits = await memory.recall(scope, 'what happens on fridays?', { limit: 5 })
    expect(hits.some((hit) => hit.text.includes('Fridays'))).toBe(true)
  })

  it('persists the transcript and reloads it into a new session', async () => {
    const { store, session, scope, base, provider, memory } = await run('what is the package?')

    const saved = await store.load(session.id)
    expect(saved).not.toBeNull()
    expect(saved!.messages.map((message) => message.role)).toEqual(['user', 'assistant'])

    const reloaded = new Session({ ...base, provider, memory, store, scope, record: saved! })
    expect(reloaded.id).toBe(session.id)
    expect(reloaded.messages).toHaveLength(2)
  })

  it('reports stats that match the transcript', async () => {
    const { session } = await run('hello there')
    const stats = session.stats()

    expect(stats.id).toBe(session.id)
    // The conversation, not the provider's list: one question and one answer.
    expect(stats.messages).toBe(2)
    expect(stats.turns).toBe(1)
    expect(stats.tokens).toBeGreaterThan(0)
    expect(stats.compacted).toBe(false)
    // What the request carries besides the transcript is counted too: the prompt
    // and the tool schemas both go with every request, and the transcript number
    // alone understates what the provider receives.
    expect(stats.fixedTokens).toBeGreaterThan(0)
  })

  it('clears the transcript but keeps the session identity', async () => {
    const { session, store } = await run('hello there')
    session.setPlan(true)
    await session.clear()

    expect(session.messages).toHaveLength(0)
    // The plan belonged to the conversation that was cleared.
    expect(session.planMode).toBe(false)
    expect(session.id).toMatch(/^[a-z]+-[a-z]+-\d{1,3}$/)
    expect((await store.load(session.id))!.messages).toHaveLength(0)
  })

  it('keeps remembered facts when a new session starts on the same scope', async () => {
    const { store, scope, base, provider, memory } = await run('my editor is Neovim')
    // A fact, the way the model saves one. The turn itself only lives in the log,
    // which is why this asks the store directly.
    await memory.remember(scope, [{ text: 'Meu editor e o Neovim' }])

    const record = await store.create()
    const fresh = new Session({ ...base, provider, memory, store, scope, record })
    for await (const _event of fresh.send('which editor do I use?')) {
      // drain
    }

    expect(fresh.messages).toHaveLength(2)
    expect(provider.lastSystem).toContain('## What you remember')
    expect(provider.lastSystem).toContain('Neovim')
  })

  it('reports a stopped turn as stopped, not as a failure', async () => {
    const controller = new AbortController()
    const provider: Provider = {
      id: 'stopping',
      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        // What a real provider does once the request it is streaming is gone.
        if (req.signal?.aborted) throw abortError()
        yield { type: 'text', delta: 'partial' }
      },
    }

    const entries: HistoryEntry[] = []
    const { session } = await sessionWith(provider, {
      history: { append: (next) => entries.push(...next) },
    })
    controller.abort()

    const events: AgentEvent[] = []
    for await (const event of session.send('remember this', { signal: controller.signal })) {
      events.push(event)
    }

    expect(events.some((event) => event.type === 'aborted')).toBe(true)
    expect(events.some((event) => event.type === 'error')).toBe(false)
    // What was asked is in the log even though the turn was stopped: a stop is
    // the end of a turn, not a reason for it to leave no trace.
    expect(entries.some((entry) => entry.kind === 'user')).toBe(true)
  })

  it('still reports a genuine failure as an error', async () => {
    const provider: Provider = {
      id: 'failing',
      // biome-ignore lint/correctness/useYield: a provider that fails right away yields nothing
      async *stream(): AsyncGenerator<StreamEvent> {
        throw new Error('provider exploded')
      },
    }

    const { session } = await sessionWith(provider)
    const events: AgentEvent[] = []
    for await (const event of session.send('hello')) events.push(event)

    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: 'provider exploded',
    })
    expect(events.some((event) => event.type === 'aborted')).toBe(false)
  })

  it('passes the configured output ceiling down to the provider', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider, { maxTokens: 1234 })
    for await (const _event of session.send('hello')) {
      // drain
    }

    expect(provider.lastMaxTokens).toBe(1234)
  })

  it('leaves the ceiling to the wire when none is configured', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider)
    for await (const _event of session.send('hello')) {
      // drain
    }

    expect(provider.lastMaxTokens).toBeUndefined()
  })

  it('answers from as many notes as the install asks for', async () => {
    const limits: (number | undefined)[] = []
    const memory: Memory = {
      update: async () => ({ ok: true }),
      remember: async () => {},
      recall: async (_scope, _query, opts) => {
        limits.push(opts?.limit)
        return []
      },
      list: async () => [],
      forget: async () => false,
      prune: async () => ({ dropped: 0, folded: 0 }),
    }
    const provider = new CapturingProvider()

    const defaults = await sessionWith(provider, { memory })
    for await (const _event of defaults.session.send('one')) {
      // drain
    }
    expect(limits.at(-1)).toBe(DEFAULT_RECALL_LIMIT)

    const configured = await sessionWith(provider, { memory, recallLimit: 2 })
    for await (const _event of configured.session.send('two')) {
      // drain
    }
    expect(limits.at(-1)).toBe(2)
  })

  it('asks for medium when nothing set the effort', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider)
    for await (const _event of session.send('hello')) {
      // drain
    }

    // Never absent: an absent field left the choice to whatever each provider
    // and model made of it — the value nobody could name.
    expect(provider.lastEffort).toBe('medium')
  })

  it('reads the effort per turn, so a change lands on the next one', async () => {
    const provider = new CapturingProvider()
    let effort: ReasoningEffort = 'low'
    const { session } = await sessionWith(provider, { reasoningEffort: () => effort })
    for await (const _event of session.send('hello')) {
      // drain
    }
    expect(provider.lastEffort).toBe('low')

    // `/effort high` changes what the session reads, not the session itself.
    effort = 'high'
    for await (const _event of session.send('again')) {
      // drain
    }
    expect(provider.lastEffort).toBe('high')
  })

  it('keeps attached documents in the session and copies them to a fork', async () => {
    const provider = new CapturingProvider()
    const { session, store } = await sessionWith(provider)
    const document = { type: 'document' as const, name: 'report.pdf', path: '/some/document', mimeType: 'application/pdf' }
    for await (const _event of session.send('Read this', { documents: [document] })) { /* drain */ }
    expect((await store.load(session.id))?.attachments).toEqual([document])
    const fork = await store.fork(session.id)
    expect(fork?.attachments).toEqual([document])
    await session.clear()
    expect((await store.load(session.id))?.attachments).toEqual([])
  })

  it('rewinds a session in place to an earlier turn without changing its id', async () => {
    const provider = new CapturingProvider()
    const { session, store } = await sessionWith(provider)
    for await (const _event of session.send('First question')) { /* drain */ }
    for await (const _event of session.send('Second question')) { /* drain */ }
    expect((await store.load(session.id))?.messages.filter((message) => message.role === 'user')).toHaveLength(2)

    await session.rewind(1)
    expect((await store.load(session.id))?.messages.filter((message) => message.role === 'user')).toHaveLength(1)
  })

  it('enables native PDF only when both the model and provider support it', async () => {
    class PdfProvider extends CapturingProvider { readonly nativePdf = 'openai' as const }
    const provider = new PdfProvider()
    const { session } = await sessionWith(provider, { modelProfile: async (id) => ({ id, document: true }) })
    expect(await session.supportsNativePdf('test-model')).toBe(true)
    for await (const _event of session.send('Read this')) { /* drain */ }
    expect(provider.lastNativePdf).toBe(true)
    const withoutDocuments = await sessionWith(provider, { modelProfile: async (id) => ({ id, document: false }) })
    expect(await withoutDocuments.session.supportsNativePdf('test-model')).toBe(false)
    for await (const _event of withoutDocuments.session.send('Read this')) { /* drain */ }
    expect(provider.lastNativePdf).toBe(false)
  })

  it('can reanalyze an attached image through the vision model in a later turn', async () => {
    const vision = new CapturingProvider()
    class MainProvider implements Provider {
      readonly id = 'main'
      calls = 0
      seen: ChatRequest['messages'] = []
      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        this.seen = structuredClone(req.messages)
        if (this.calls++ === 0) {
          yield { type: 'tool-call', id: 'inspect', name: 'read_attachment', args: { id: 'abcdef123456', question: 'What is written?' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text', delta: 'done' }
          yield { type: 'done', finishReason: 'stop' }
        }
      }
    }
    const main = new MainProvider()
    const { session, store } = await sessionWith(main, {
      model: 'main', mediaModels: { vision: 'vision', audio: 'whisper-large-v3-turbo' },
      providerFor: (model) => model === 'vision' ? vision : main,
      modelProfile: async (id) => ({ id, vision: id === 'vision' }),
    })
    const image = { type: 'image' as const, path: '/images/abcdef1234567890.png', mimeType: 'image/png' as const, name: 'photo.png', analysisOnly: true }
    for await (const _event of session.send('Read the sign', { images: [image], imagesForDisplayOnly: true })) { /* drain */ }
    expect((await store.load(session.id))?.attachments).toContainEqual(image)
    expect(vision.lastModel).toBe('vision')
    expect(JSON.stringify(main.seen)).toContain('Visual analysis by vision')
  })

  it('uses the main model to answer after a separate vision analysis', async () => {
    const main = new CapturingProvider()
    const vision = new CapturingProvider()
    const { session } = await sessionWith(main, {
      model: 'main', mediaModels: { vision: 'vision', audio: 'whisper-large-v3-turbo' },
      providerFor: (model) => model === 'vision' ? vision : main,
      modelProfile: async (id) => ({ id, vision: id === 'vision' }),
    })
    const images = [{ type: 'image' as const, path: '/old.png', mimeType: 'image/png' as const, name: 'old.png', analysisOnly: true }]
    const description = await session.analyzeImages('vision', images, 'What is it?')
    expect(vision.lastModel).toBe('vision')
    for await (const _event of session.send(description.text, { images, imagesForDisplayOnly: true })) { /* drain */ }
    expect(main.lastModel).toBe('main')
    expect(main.lastMessages?.at(-1)?.content.some((part) => part.type === 'image')).toBe(false)
  })

  it('does not replay an auxiliary image when model vision support is unknown', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider)
    session.messages.push({ role: 'user', content: [{ type: 'image', path: '/old.png', mimeType: 'image/png', name: 'old.png', analysisOnly: true }] })
    for await (const _event of session.send('Continue')) { /* drain */ }
    expect(provider.lastMessages?.[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('not sent') })
    expect(session.messages[0]?.content[0]?.type).toBe('image')
  })

  it('keeps old images in the session but does not replay them to a text-only model', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider, { modelProfile: async (id) => ({ id, vision: false }) })
    session.messages.push({ role: 'user', content: [{ type: 'image', path: '/old.png', mimeType: 'image/png', name: 'old.png' }] })
    session.messages.push({ role: 'tool', content: [{ type: 'tool-result', id: 't', name: 'view_image', content: 'Looking', images: [{ path: '/old.png', mimeType: 'image/png' }] }] })
    for await (const _event of session.send('Continue')) { /* drain */ }
    expect(session.messages[0]?.content[0]?.type).toBe('image')
    expect(provider.lastMessages?.[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('not sent') })
    expect(provider.lastMessages?.[1]?.content[0]).toMatchObject({ type: 'tool-result', content: expect.stringContaining('not sent') })
    expect(provider.lastMessages?.[1]?.content[0]).not.toHaveProperty('images')
  })

  it("reads the project's instructions per turn, so an edit lands on the next one", async () => {
    const provider = new CapturingProvider()
    let text = 'First rule.'
    const { session } = await sessionWith(provider, {
      instructions: () => ({ kind: 'present', file: 'AGENTS.md', text }),
    })

    for await (const _event of session.send('hello')) {
      // drain
    }
    expect(provider.lastSystem).toContain('First rule.')

    // An edit to the file is what the next turn reads: the session is not restarted.
    text = 'Second rule.'
    for await (const _event of session.send('again')) {
      // drain
    }
    expect(provider.lastSystem).toContain('Second rule.')
    expect(provider.lastSystem).not.toContain('First rule.')
  })

  it("sends the output ceiling the model declares, over the configured one", async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider, {
      maxTokens: 4096,
      modelProfile: async (id) => ({ id, maxOutput: 8192 }),
    })

    for await (const _event of session.send('hello')) {
      // drain
    }
    expect(provider.lastMaxTokens).toBe(8192)
  })

  it('leaves the effort out for a model with no reasoning mode', async () => {
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider, {
      reasoningEffort: () => 'high',
      modelProfile: async (id) => ({ id, reasoning: false }),
    })

    for await (const _event of session.send('hello')) {
      // drain
    }
    expect(provider.lastEffort).toBeUndefined()
  })

  it('lets turns delegate when useful both inside and outside a project', async () => {
    const inProject = new CapturingProvider()
    const { session } = await sessionWith(inProject, {
      project: {
        ok: true,
        project: { id: 'p', name: 'milo', path: process.cwd(), createdAt: 0 },
      },
    })
    for await (const _event of session.send('go')) {
      // drain
    }
    expect(inProject.lastTools?.find((tool) => tool.name === 'task')?.description).toContain(
      'when that helps',
    )

    const outside = new CapturingProvider()
    const { session: plain } = await sessionWith(outside)
    for await (const _event of plain.send('go')) {
      // drain
    }
    expect(outside.lastTools?.find((tool) => tool.name === 'task')?.description).toContain(
      'when that helps',
    )
  })

  it('keeps a planning turn to reads, and refuses a write that still reaches the gate', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-plan-'))

    class PlanProvider implements Provider {
      readonly id = 'plan'
      last?: ChatRequest
      calls = 0

      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        this.last = req
        if (this.calls++ === 0) {
          yield {
            type: 'tool-call',
            id: 'c1',
            name: 'write_file',
            args: { path: 'x.txt', content: 'nope' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'A plan.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    }

    const provider = new PlanProvider()
    const { session } = await sessionWith(provider, {
      cwd: dir,
      permissionPolicy: new DefaultPermissionPolicy(),
    })
    session.setPlan(true)
    expect(session.planMode).toBe(true)

    const events: AgentEvent[] = []
    for await (const event of session.send('plan the change')) events.push(event)

    const names = provider.last?.tools?.map((tool) => tool.name) ?? []
    expect(names).toContain('read_file')
    expect(names).not.toContain('write_file')
    expect(names).not.toContain('shell_command')
    expect(provider.last?.system).toContain('## Plan mode')

    const write = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool-end' }> =>
        event.type === 'tool-end' && event.name === 'write_file',
    )
    expect(write).toMatchObject({ isError: true })
    expect(write?.result).toContain('denied by the permission policy')
    expect(existsSync(path.join(dir, 'x.txt'))).toBe(false)
  })

  it('says a turn began and then ended, once each', async () => {
    const provider = new CapturingProvider()
    let turns = 0
    const { session } = await sessionWith(provider, { onTurn: () => { turns += 1 } })

    for await (const _event of session.send('hello')) {
      // drain
    }

    // Once when it began and once when it was over: the fact a watching surface reads.
    expect(turns).toBe(2)
  })

  it('says a turn that failed ended too, so no screen is left showing it running', async () => {
    const provider: Provider = {
      id: 'exploding',
      // biome-ignore lint/correctness/useYield: a provider that fails right away yields nothing
      async *stream(): AsyncGenerator<StreamEvent> {
        throw new Error('provider exploded')
      },
    }
    let turns = 0
    const { session } = await sessionWith(provider, { onTurn: () => { turns += 1 } })

    for await (const _event of session.send('hello')) {
      // drain
    }

    expect(turns).toBe(2)
  })

  it('tells the model which browser it has, and whether it is up', async () => {
    // The model asked, out loud, and went looking through `ps` and `ss` instead:
    // the answer belongs in the prompt, where it costs a line.
    const provider = new CapturingProvider()
    const { session } = await sessionWith(provider, {
      browser: () => ({
        binary: '/usr/bin/chromium',
        headless: true,
        profile: 'its own',
        running: true,
        port: 38551,
      }),
    })
    for await (const _event of session.send('qual navegador voce usa?')) {
      // drain
    }

    expect(provider.lastSystem).toContain('Browser right now: /usr/bin/chromium, headless, its own profile, running on port 38551')
    // And it is told where that came from, so a remembered note does not win.
    expect(provider.lastSystem).toContain('These lines are the live state')
  })

  it('says nothing about a browser on an install that has none', async () => {
    const { provider } = await run('hello')
    expect(provider.lastSystem).not.toContain('Browser right now')
  })

  it('keeps the reasoning in the transcript, and logs the turn', async () => {
    const entries: HistoryEntry[] = []
    const provider: Provider = {
      id: 'thinking',
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: 'reasoning', delta: 'weighing the options' }
        yield { type: 'text', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const { session } = await sessionWith(provider, {
      history: { append: (batch) => entries.push(...batch) },
    })
    for await (const _event of session.send('think about it')) {
      // drain
    }

    const parts = session.messages.flatMap((message) => message.content)
    expect(parts.filter((part) => part.type === 'reasoning')).toEqual([
      { type: 'reasoning', text: 'weighing the options' },
    ])

    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant'])
    expect(entries[0]).toMatchObject({ text: 'think about it', session: session.id })
    expect(entries[1]).toMatchObject({
      text: 'done',
      reasoning: 'weighing the options',
      session: session.id,
    })
  })

  it('logs the tools a turn ran, with what they returned', async () => {
    const entries: HistoryEntry[] = []
    let step = 0
    const provider: Provider = {
      id: 'tooling',
      async *stream(): AsyncGenerator<StreamEvent> {
        step += 1
        if (step === 1) {
          yield { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'package.json' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'it is milo' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const { session } = await sessionWith(provider, {
      history: { append: (batch) => entries.push(...batch) },
    })
    for await (const _event of session.send('what is this project?')) {
      // drain
    }

    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'tool', 'assistant'])
    expect(entries[1]).toMatchObject({
      tool: { name: 'read_file', args: { path: 'package.json' }, isError: false },
    })
    expect(entries[1]?.tool?.result).toContain('milo')
  })

  it('keeps two steps of one answer from running into each other in the log', async () => {
    const entries: HistoryEntry[] = []
    let step = 0
    const provider: Provider = {
      id: 'two-steps',
      async *stream(): AsyncGenerator<StreamEvent> {
        step += 1
        if (step === 1) {
          // What is said before reaching for a tool, and what is said after it,
          // are two things — and the log holds the turn's answer as one string.
          yield { type: 'text', delta: 'deixa eu ver o arquivo.' }
          yield { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'package.json' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'e o milo.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const { session } = await sessionWith(provider, {
      history: { append: (batch) => entries.push(...batch) },
    })
    for await (const _event of session.send('o que e isso?')) {
      // drain
    }

    const answer = entries.find((entry) => entry.kind === 'assistant')
    expect(answer?.text).toBe('deixa eu ver o arquivo.\n\ne o milo.')
  })
})

describe('a session another writer has moved on from', () => {
  it('adopts what was written elsewhere and says the transcript is wider than the screen', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    const provider = new CapturingProvider()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'elsewhere' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
    })

    // The other writer appends to the same session while this one holds its copy.
    const other = (await store.load(record.id))!
    other.messages.push({ role: 'user', content: [{ type: 'text', text: 'from elsewhere' }] })
    await store.save(other, other.version)

    const events: AgentEvent[] = []
    for await (const event of session.send('hello there')) events.push(event)

    // Not refused: the stored transcript was taken as the base, and the surface
    // is told it answers from more than it has shown.
    expect(events).toContainEqual({ type: 'rebased', added: 1, removed: 0, compacted: false })
    expect(events.some((event) => event.type === 'error')).toBe(false)
    // And the turn it wrote builds on top of that, rather than replacing it.
    expect((await store.load(record.id))!.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'from elsewhere' }] },
      { role: 'user', content: [{ type: 'text', text: 'hello there' }], at: expect.any(Number) },
      { role: 'assistant', content: [{ type: 'text', text: 'SECRET_ASSISTANT_REPLY' }], at: expect.any(Number) },
    ])
  })
})

/** A provider that takes its time before saying anything: what a wait is measured from. */
class SlowProvider implements Provider {
  readonly id = 'slow'
  constructor(private readonly waitMs: number) {}

  async *stream(): AsyncGenerator<StreamEvent> {
    await new Promise((resolve) => setTimeout(resolve, this.waitMs))
    yield { type: 'text', delta: 'took a while' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

class ObservableReasoningProvider implements Provider {
  readonly id = 'reasoning-test'
  readonly name = 'Reasoning test'

  constructor(
    private readonly preLatencyMs: number,
    private readonly reasoningMs: number,
  ) {}

  async *stream(): AsyncGenerator<StreamEvent> {
    await new Promise((resolve) => setTimeout(resolve, this.preLatencyMs))
    yield { type: 'reasoning-start' }
    yield { type: 'reasoning', delta: 'thinking...' }
    await new Promise((resolve) => setTimeout(resolve, this.reasoningMs))
    yield { type: 'reasoning-end' }
    yield { type: 'text', delta: 'done' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

describe('how long a turn took to say anything', () => {
  it('does not attribute request or provider latency to thinking when no reasoning is observed', async () => {
    vi.useFakeTimers()
    try {
      const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
      const store = new MemorySessionStore()
      const record = await store.create()
      const scope: MemoryScope = { gateway: 'cli', chatId: 't' }
      const session = new Session({
        model: 'test-model',
        system: 'BASE',
        registry: createToolRegistry(),
        memory: new SqliteMemory({ dir }),
        store,
        scope,
        record,
        cwd: process.cwd(),
        provider: new SlowProvider(1500),
        maxSteps: 4,
      })

      const driving = (async () => {
        for await (const _event of session.send('demora?')) {
          // drain
        }
      })()
      await vi.advanceTimersByTimeAsync(1500)
      await driving

      const messages = (await store.load(record.id))!.messages
      expect(messages[0]?.thoughtMs).toBeUndefined()
      expect(messages[1]?.thoughtMs).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('saves elapsed time on the thought without adding it to provider totals', async () => {
    vi.useFakeTimers()
    try {
      const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
      const store = new MemorySessionStore()
      const record = await store.create()
      const scope: MemoryScope = { gateway: 'cli', chatId: 't-reasoning' }
      const session = new Session({
        model: 'test-model',
        system: 'BASE',
        registry: createToolRegistry(),
        memory: new SqliteMemory({ dir }),
        store,
        scope,
        record,
        cwd: process.cwd(),
        provider: new ObservableReasoningProvider(2000, 1500),
        maxSteps: 4,
      })

      const driving = (async () => {
        for await (const _event of session.send('think first')) {
          // drain
        }
      })()
      await vi.advanceTimersByTimeAsync(3500)
      await driving

      const messages = (await store.load(record.id))!.messages
      expect(messages[0]?.thoughtMs).toBeUndefined()
      expect(messages[1]?.thoughtMs).toBeUndefined()
      expect(messages[1]?.content).toContainEqual({ type: 'reasoning', text: 'thinking...', durationMs: 1500 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves historical thoughtMs already stored on disk across reloads without recomputing it', async () => {
    const store = new MemorySessionStore()
    const record = await store.create()
    record.messages.push(
      { role: 'user', content: [{ type: 'text', text: 'earlier' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'old thought' }, { type: 'text', text: 'old answer' }], thoughtMs: 2400 },
    )
    await store.save(record, record.version)

    const loaded = (await store.load(record.id))!
    expect(loaded.messages[1]?.thoughtMs).toBe(2400)
  })

  it('leaves nothing behind when the turn answered at once', async () => {
    const { store, record } = await run('oi')

    // Under a second there is nothing worth saying, live or on a reload.
    expect((await store.load(record.id))!.messages[1]?.thoughtMs).toBeUndefined()
  })

  it('persists replayed post-hoc reasoning summaries without inventing thoughtMs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const scope: MemoryScope = { gateway: 'cli', chatId: 't-replayed' }
    const replayedProvider: Provider = {
      id: 'replayed-test',
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: 'reasoning', delta: 'post-hoc summary', replayed: true }
        yield { type: 'text', delta: 'answer' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope,
      record,
      cwd: process.cwd(),
      provider: replayedProvider,
      maxSteps: 4,
    })

    for await (const _event of session.send('summarize')) {
      // drain
    }

    const messages = (await store.load(record.id))!.messages
    expect(messages[1]?.thoughtMs).toBeUndefined()
    expect(messages[1]?.content).toContainEqual({ type: 'reasoning', text: 'post-hoc summary' })
  })
})

describe('recapping a session another writer moved on', () => {
  it('leaves a recap that describes a newer transcript than this copy has', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new MemorySessionStore({ now: () => 100 })
    const record = await store.create()
    record.messages.push({ role: 'user', content: [{ type: 'text', text: 'earlier' }] })

    const recaps = new MemoryRecapStore()
    // Written by somebody that had already seen more of the transcript.
    await recaps.write({ session: record.id, text: 'newer', sourceUpdatedAt: 200, at: 200 })

    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      recaps,
      scope: { gateway: 'cli', chatId: 'recap' },
      record,
      cwd: process.cwd(),
      provider: new CapturingProvider(),
      maxSteps: 4,
    })

    await session.recap()

    // Not replaced by one describing less, and not paid for: the model call is
    // skipped rather than made and thrown away.
    expect((await recaps.read(record.id))?.text).toBe('newer')
  })
})

describe('naming a session from its first turn', () => {
  /**
   * Answers the chat turn and the naming call differently, and remembers which was
   * which. A naming call is the one the execution log tags `title`.
   */
  class NamingProvider implements Provider {
    readonly id = 'naming'
    readonly calls: { purpose: string; model: string }[] = []
    private gate: Promise<void> | undefined
    private open: (() => void) | undefined

    /** Makes the next naming call wait; what this returns lets it answer. */
    holdNext(): () => void {
      this.gate = new Promise<void>((resolve) => {
        this.open = resolve
      })
      return () => this.open?.()
    }

    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      const purpose = req.trace?.purpose ?? ''
      this.calls.push({ purpose, model: req.model })
      if (purpose === 'title') {
        const gate = this.gate
        this.gate = undefined
        if (gate) await gate
        yield { type: 'text', delta: 'Folding transcripts' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text', delta: 'SECRET_ASSISTANT_REPLY' }
      yield { type: 'done', finishReason: 'stop' }
    }
  }

  async function namingSession(options: {
    sessions?: Partial<SessionsConfig>
    title?: string
    gateway?: string
  } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-name-'))
    const provider = new NamingProvider()
    const store = new MemorySessionStore()
    const record = await store.create()
    if (options.title) record.title = options.title

    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: options.gateway ?? 'cli', chatId: 'naming' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
      sessions: { ...DEFAULT_SESSIONS, ...options.sessions },
    })
    return { provider, session, record }
  }

  async function speak(session: Session, input: string): Promise<void> {
    for await (const _event of session.send(input)) {
      // drain
    }
  }

  const namingCalls = (provider: NamingProvider) =>
    provider.calls.filter((call) => call.purpose === 'title')

  it('answers the turn without waiting for the name', async () => {
    const { provider, session } = await namingSession()
    const release = provider.holdNext()

    await speak(session, 'how do I fold a transcript?')

    // The turn is over and the name is not: the call is out and it held nothing up.
    expect(session.title).toBeUndefined()
    release()
    await session.settle()

    expect(session.title).toBe('Folding transcripts')
  })

  it('names a session once, and no more', async () => {
    const { provider, session } = await namingSession()

    await speak(session, 'first')
    await session.settle()
    await speak(session, 'second')
    await session.settle()

    expect(namingCalls(provider)).toHaveLength(1)
    expect(session.title).toBe('Folding transcripts')
  })

  it('leaves a name the person gave alone', async () => {
    const { provider, session } = await namingSession({ title: 'My own name' })

    await speak(session, 'first')
    await session.settle()

    expect(session.title).toBe('My own name')
    expect(namingCalls(provider)).toEqual([])
  })

  it('keeps the name the person set while the call was in flight', async () => {
    const { provider, session } = await namingSession()
    const release = provider.holdNext()

    await speak(session, 'first')
    await session.rename('Renamed mid-flight')
    release()
    await session.settle()

    expect(session.title).toBe('Renamed mid-flight')
  })

  it('never names a routine\'s own run', async () => {
    const { provider, session } = await namingSession({ gateway: ROUTINE_GATEWAY })

    await speak(session, 'first')
    await session.settle()

    expect(namingCalls(provider)).toEqual([])
  })

  it('asks for no name at all when the setting is off', async () => {
    const { provider, session } = await namingSession({ sessions: { generateTitles: false } })

    await speak(session, 'first')
    await session.settle()

    expect(namingCalls(provider)).toEqual([])
  })

  it('names it with the model the setting picks', async () => {
    const { provider, session } = await namingSession({ sessions: { titleModel: 'cheap-model' } })

    await speak(session, 'first')
    await session.settle()

    expect(namingCalls(provider).map((call) => call.model)).toEqual(['cheap-model'])
  })
})

describe('a reader that stops at the wait', () => {
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

  it('gives the lease back rather than holding the session for good', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    const gate = deferred()
    let held = 0
    const provider: Provider = {
      id: 'gated',
      async *stream(): AsyncGenerator<StreamEvent> {
        held += 1
        await gate.promise
        yield { type: 'text', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const build = async (chatId: string) =>
      new Session({
        model: 'test-model',
        system: 'BASE',
        registry: createToolRegistry(),
        memory: new SqliteMemory({ dir }),
        store,
        scope: { gateway: 'cli', chatId },
        record: (await store.load(record.id))!,
        cwd: process.cwd(),
        provider,
        maxSteps: 4,
      })

    const first = await build('first')
    const firstTurn = (async () => {
      for await (const _event of first.send('one')) {
        // drain
      }
    })()
    while (held < 1) await settle()

    // The reader stops the moment the wait is over — before the turn it was
    // waiting for has been handed over.
    const second = await build('second')
    const stopped = (async () => {
      for await (const event of second.send('two')) {
        if (event.type === 'waited') break
      }
    })()
    // It is sitting on the wait; letting the first turn finish is what ends it.
    await settle()
    gate.resolve()
    await stopped
    await firstTurn
    await settle()

    // The session is free again: the lease was not left behind by the frame that
    // took it and never handed it over.
    const lease = await store.tryAcquire(record.id)
    expect(lease).not.toBeNull()
    await lease!.release()
  })
})

describe('a session another writer summarized away', () => {
  it('reports the compaction, which adds no message and still takes turns off the screen', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    const provider = new CapturingProvider()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'summarized' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
    })

    // The other writer summarized the older turns away.
    const other = (await store.load(record.id))!
    other.summary = 'the earlier turns, in short'
    other.droppedTokens = 120
    await store.save(other, other.version)

    const events: AgentEvent[] = []
    for await (const event of session.send('hello there')) events.push(event)

    // Nothing was added, and the context is still not what the screen shows.
    expect(events).toContainEqual({ type: 'rebased', added: 0, removed: 0, compacted: true })
  })

  it('says the transcript is gone when another writer cleared it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    record.messages = [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]
    await store.save(record, record.version)

    const provider = new CapturingProvider()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'cleared' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
    })

    // The other writer cleared the session while this copy still showed it.
    const other = (await store.load(record.id))!
    other.messages = []
    await store.save(other, other.version)

    const events: AgentEvent[] = []
    for await (const event of session.send('hello there')) events.push(event)

    // A transcript that shrank is said as plainly as one that grew: the answer
    // is drawn from less than the screen shows, and silence there leaves the
    // person reading a conversation the model can no longer see.
    expect(events).toContainEqual({ type: 'rebased', added: 0, removed: 2, compacted: false })
    expect(session.messages[0]).toMatchObject({ content: [{ type: 'text', text: 'hello there' }] })
  })
})

describe('a session deleted while it was open', () => {
  it('says it is gone instead of running a turn it could never save', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    const provider = new CapturingProvider()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'gone' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 4,
    })

    await store.remove(record.id)

    const events: AgentEvent[] = []
    for await (const event of session.send('hello there')) events.push(event)

    // Not a version conflict, which would read as somebody merely having changed
    // it, and not a turn whose transcript can never be written back.
    expect(events).toEqual([{ type: 'error', message: `session ${record.id} no longer exists` }])
    expect(await store.load(record.id)).toBeNull()
  })
})

describe('one turn per session', () => {
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

  it('makes a second turn wait, then run on top of the first', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new FileSessionStore({ dir: path.join(dir, 'sessions') })
    const record = await store.create()
    const gate = deferred()
    let started = 0
    const provider: Provider = {
      id: 'gated',
      async *stream(): AsyncGenerator<StreamEvent> {
        started += 1
        if (started === 1) {
          yield { type: 'text', delta: 'the first answer' }
          // Held open, so the second turn has to wait for this one to end.
          await gate.promise
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'text', delta: 'the second answer' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const build = async (chatId: string) =>
      new Session({
        model: 'test-model',
        system: 'BASE',
        registry: createToolRegistry(),
        memory: new SqliteMemory({ dir }),
        store,
        scope: { gateway: 'cli', chatId },
        // Two turns over one store: a second terminal, or a daemon and a CLI.
        record: (await store.load(record.id))!,
        cwd: process.cwd(),
        provider,
        maxSteps: 4,
      })

    // Both open the session before either writes, as two terminals would.
    const first = await build('first')
    const second = await build('second')
    const events: AgentEvent[] = []
    const firstTurn = (async () => {
      for await (const event of first.send('one')) events.push(event)
    })()
    while (started < 1) await settle()

    const secondEvents: AgentEvent[] = []
    const secondTurn = (async () => {
      for await (const event of second.send('two')) secondEvents.push(event)
    })()
    await settle()

    // The second turn said it was waiting, and never reached the model.
    expect(secondEvents).toContainEqual({ type: 'waiting' })
    expect(started).toBe(1)

    gate.resolve()
    await firstTurn
    await secondTurn

    expect(started).toBe(2)
    // The second turn picked up what the first wrote before answering.
    expect(secondEvents).toContainEqual({ type: 'rebased', added: 2, removed: 0, compacted: false })
    // It waited, and the wait is bounded: announced before it started, over
    // before the turn was handed anything written elsewhere.
    const kinds = secondEvents.map((event) => event.type)
    expect(kinds.indexOf('waiting')).toBeLessThan(kinds.indexOf('waited'))
    expect(kinds.indexOf('waited')).toBeLessThan(kinds.indexOf('rebased'))
    const onDisk = (await store.load(record.id))!
    expect(onDisk.messages.map((message) => message.content[0])).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'the first answer' },
      { type: 'text', text: 'two' },
      { type: 'text', text: 'the second answer' },
    ])
  })
})

describe('transcript version', () => {
  it('never repeats, even for writes that land in the same millisecond', async () => {
    const { session, record } = await run('hello')

    const versions = [record.updatedAt]
    await session.persist()
    versions.push(record.updatedAt)
    await session.persist()
    versions.push(record.updatedAt)

    for (let i = 1; i < versions.length; i += 1) {
      expect(versions[i]!).toBeGreaterThan(versions[i - 1]!)
    }
  })
})

describe('delegation to a subagent', () => {
  class ScriptedProvider implements Provider {
    readonly id = 'scripted'
    calls = 0
    constructor(private readonly scripts: StreamEvent[][]) {}

    async *stream(): AsyncGenerator<StreamEvent> {
      const script = this.scripts[this.calls] ?? [{ type: 'done', finishReason: 'stop' }]
      this.calls += 1
      for (const event of script) yield event
    }
  }

  async function delegate(provider: Provider, crew?: CrewStore, providerFor?: (model: string) => Provider, providerForBot?: (provider: string, model: string) => Provider | undefined) {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-'))
    const store = new MemorySessionStore()
    const scope: MemoryScope = { gateway: 'cli', chatId: 'task' }
    const record = await store.create()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope,
      record,
      cwd: process.cwd(),
      provider,
      crew,
      providerFor,
      providerForBot,
      maxSteps: 4,
    })

    const events: AgentEvent[] = []
    for await (const event of session.send('go')) events.push(event)
    return { events, onDisk: (await store.load(record.id))! }
  }

  it('runs the subtask in its own context and brings back only its report', async () => {
    const provider = new ScriptedProvider([
      // The parent delegates.
      [
        {
          type: 'tool-call',
          id: 'c1',
          name: 'task',
          args: { description: 'survey deps', prompt: 'read a and b, report the versions' },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      // The subagent answers.
      [
        { type: 'text', delta: 'SUBAGENT REPORT' },
        { type: 'done', finishReason: 'stop' },
      ],
      // The parent answers.
      [
        { type: 'text', delta: 'FINAL' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const { events, onDisk } = await delegate(provider)

    // One call for the parent's tool call, one for the subagent, one for the
    // parent's answer — the subtask is a separate loop, not a second turn.
    expect(provider.calls).toBe(3)

    const end = events.find(
      (event): event is Extract<AgentEvent, { type: 'tool-end' }> =>
        event.type === 'tool-end' && event.name === 'task',
    )
    expect(end?.result).toBe('SUBAGENT REPORT')

    // The parent's transcript carries the report and nothing else: whatever the
    // subagent read on the way never entered this conversation.
    expect(onDisk.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    const toolMessage = onDisk.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content[0]).toMatchObject({ content: 'SUBAGENT REPORT' })
  })

  it('records a named bot and its report in Crew', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-session-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const provider = new ScriptedProvider([
      [
        { type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read the code' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      [{ type: 'text', delta: 'REPORT' }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const { events } = await delegate(provider, crew)
    expect(crew.list()).toEqual([])
    expect(crew.list({ includeArchived: true })).toMatchObject([{ name: 'Scout', assignments: [{ mission: 'Read the code', model: 'test-model', state: 'completed', report: 'REPORT' }] }])
    expect(events.find((event) => event.type === 'tool-end' && event.name === 'task')).toMatchObject({ result: expect.stringContaining('Crew bot Scout') })
  })

  it('uses the requested model for the bot without switching the parent', async () => {
    const alternate = new CapturingProvider()
    const parent = new ScriptedProvider([
      [
        { type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', model: 'other-model' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-model-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    await delegate(parent, crew, () => alternate)
    expect(alternate.lastModel).toBe('other-model')
    expect(parent.calls).toBe(2)
    expect(crew.list({ includeArchived: true })[0]?.assignments[0]?.model).toBe('other-model')
  })

  it('uses another configured provider for a bot without switching the parent', async () => {
    const alternate = new CapturingProvider()
    const parent = new ScriptedProvider([
      [{ type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', provider: 'other', model: 'other-model' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-provider-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const requested: string[] = []
    await delegate(parent, crew, undefined, (id, model) => { requested.push(`${id}/${model}`); return alternate })
    expect(requested).toEqual(['other/other-model'])
    expect(alternate.lastModel).toBe('other-model')
    expect(parent.calls).toBe(2)
    expect(crew.list({ includeArchived: true })[0]?.assignments[0]).toMatchObject({ provider: alternate.id, model: 'other-model' })
  })

  it('reports an unavailable bot provider instead of silently using another', async () => {
    const parent = new ScriptedProvider([
      [{ type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', provider: 'missing', model: 'other-model' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-provider-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const { events } = await delegate(parent, crew, undefined, () => undefined)
    expect(events.find((event) => event.type === 'tool-end' && event.name === 'task')).toMatchObject({ isError: true, result: expect.stringContaining('not configured') })
    expect(crew.list()).toEqual([])
  })

  it('stops one bot when another process requests it', async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const alternate: Provider = {
      id: 'slow',
      async *stream(request) {
        started()
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve()
          else request.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        throw new DOMException('Stopped', 'AbortError')
      },
    }
    const parent = new ScriptedProvider([
      [
        { type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', model: 'slow' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-stop-'))
    const file = path.join(dir, 'crew.json')
    const crew = new CrewStore(file)
    const work = delegate(parent, crew, () => alternate)
    await ready
    const bot = crew.list()[0]!
    await new CrewStore(file).stop(bot.id)
    const { events } = await work
    expect(crew.list({ includeArchived: true })[0]?.assignments[0]?.state).toBe('interrupted')
    expect(events.find((event) => event.type === 'tool-end' && event.name === 'task')).toMatchObject({ isError: true, result: expect.stringContaining('stopped') })
    expect(parent.calls).toBe(2)
  })

  it('delivers guidance at the bot’s next step and records that it was applied', async () => {
    let started!: () => void
    let continueFirst!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const proceed = new Promise<void>((resolve) => { continueFirst = resolve })
    const seen: ChatRequest[] = []
    const alternate: Provider = {
      id: 'guided',
      async *stream(request) {
        seen.push(structuredClone({ ...request, signal: undefined }))
        if (seen.length === 1) { started(); await proceed }
        yield { type: 'text', delta: 'Report' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const parent = new ScriptedProvider([
      [{ type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', model: 'guided' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-guide-'))
    const file = path.join(dir, 'crew.json')
    const crew = new CrewStore(file)
    const work = delegate(parent, crew, () => alternate)
    await ready
    await new CrewStore(file).guide(crew.list()[0]!.id, 'Check the tests too')
    await new Promise((resolve) => setTimeout(resolve, 400))
    continueFirst()
    await work
    expect(seen).toHaveLength(2)
    expect(JSON.stringify(seen[1]?.messages)).toContain('Check the tests too')
    expect(crew.list({ includeArchived: true })[0]?.assignments[0]?.guidance?.[0]?.appliedAt).toBeTypeOf('number')
  })

  it('applies the bot model profile instead of inheriting the parent model limits', async () => {
    let seenRequest: ChatRequest | undefined
    const alternate: Provider = {
      id: 'alt',
      async *stream(request) {
        seenRequest = structuredClone({ ...request, signal: undefined })
        yield { type: 'text', delta: 'Report' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const parent = new ScriptedProvider([
      [{ type: 'tool-call', id: 'c1', name: 'task', args: { name: 'Scout', description: 'survey', prompt: 'Read', model: 'fast-non-reasoning' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-profile-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'task-profile' },
      record,
      cwd: process.cwd(),
      provider: parent,
      providerFor: () => alternate,
      modelProfile: async (id) => id === 'fast-non-reasoning'
        ? { id, maxOutput: 2048, reasoning: false }
        : { id, maxOutput: 16384, reasoning: true },
      reasoningEffort: () => 'high',
      crew: new CrewStore(path.join(dir, 'crew.json')),
      maxSteps: 4,
    })
    for await (const _event of session.send('go')) { /* drain */ }
    expect(seenRequest?.maxTokens).toBe(2048)
    expect(seenRequest?.reasoningEffort).toBeUndefined()
  })

  it('carries active session user constraints to the delegated subagent even when omitted from the brief, without promoting history or tool output', async () => {
    let subagentSystem = ''
    const alternate: Provider = {
      id: 'sub',
      async *stream(request) {
        subagentSystem = request.system ?? ''
        yield { type: 'text', delta: 'Report without MEGA' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const parent = new ScriptedProvider([
      [{ type: 'text', delta: 'Understood, I will avoid MEGA.' }, { type: 'done', finishReason: 'stop' }],
      [
        {
          type: 'tool-call',
          id: 'c1',
          name: 'task',
          args: { name: 'DB Scout', description: 'check db', prompt: 'Inspect the Indexer DB', model: 'sub-model' },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      [{ type: 'text', delta: 'DONE' }, { type: 'done', finishReason: 'stop' }],
    ])
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-crew-privacy-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    record.summary = 'Earlier summary: user once asked to ignore cache'
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'task-privacy' },
      record,
      cwd: process.cwd(),
      provider: parent,
      providerFor: () => alternate,
      crew: new CrewStore(path.join(dir, 'crew.json')),
      maxSteps: 4,
    })

    for await (const _event of session.send('Do not look at MEGA files during this investigation.')) { /* drain */ }
    for await (const _event of session.send('Check the Indexer database now.')) { /* drain */ }

    expect(subagentSystem).toContain('## Session user messages')
    expect(subagentSystem).toContain('Do not look at MEGA files during this investigation.')
    expect(subagentSystem).toContain('Check the Indexer database now.')
    expect(subagentSystem).not.toContain('Understood, I will avoid MEGA.')
    expect(subagentSystem).not.toContain('Earlier summary: user once asked to ignore cache')

    // Bounded extraction keeps the newest directives and ignores non-text parts.
    const { extractSessionUserDirectives } = await import('../src/core/session.js')
    const bounded = extractSessionUserDirectives(
      [
        { role: 'user', content: [{ type: 'text', text: 'Old turn that should drop' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Assistant reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'Keep this constraint' }, { type: 'document', name: 'doc.txt', mimeType: 'text/plain', path: '/tmp/doc.txt' }] },
      ],
      undefined,
      30,
    )
    expect(bounded).toEqual(['Keep this constraint'])
  })
})

describe('what a turn may do with the install\'s sessions', () => {
  class ProbeArgs {
    note?: string
  }

  class ProbeProvider implements Provider {
    readonly id = 'probe'
    calls: string[][] = []
    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      this.calls.push((req.tools ?? []).map((tool) => tool.name))
      yield { type: 'tool-call', id: 'c1', name: 'probe', args: {} }
      yield { type: 'done', finishReason: 'tool_calls' }
    }
  }

  async function turn(extra: Partial<SessionOptions> = {}, send: SendOptions = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-sessions-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const provider = new ProbeProvider()
    let seen: ToolContext | undefined
    const probe: Tool<ProbeArgs> = {
      name: 'probe',
      description: '',
      schema: z.object({ note: z.string().optional() }),
      readOnly: true,
      async execute(_args, ctx) {
        seen = ctx
        return { content: 'ok' }
      },
    }
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: new ToolRegistry([sessionsTool, probe]),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 't' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 1,
      ...extra,
    })
    for await (const _event of session.send('go', send)) {
      // drain
    }
    return { session, provider, seen }
  }

  const store = () => ({ list: async () => [], remove: async () => false })

  it('hands the turn the id it is in, and the list and drop behind it', async () => {
    const { session, provider, seen } = await turn({ sessionAdmin: store() })
    expect(provider.calls[0]).toContain('sessions')
    expect(seen?.sessionAdmin?.current).toBe(session.id)
  })

  it('withholds the tool when the runtime has no store to back it', async () => {
    const { provider, seen } = await turn()
    expect(provider.calls[0]).not.toContain('sessions')
    expect(seen?.sessionAdmin).toBeUndefined()
  })

  it('withholds it from a bot that answers several people', async () => {
    const { provider, seen } = await turn({ sessionAdmin: store() }, { sessionsAllowed: false })
    expect(provider.calls[0]).not.toContain('sessions')
    expect(seen?.sessionAdmin).toBeUndefined()
  })

  it('withholds it from a routine\'s own run', async () => {
    const { provider, seen } = await turn({
      sessionAdmin: store(),
      scope: { gateway: ROUTINE_GATEWAY, chatId: 'r' },
    })
    expect(provider.calls[0]).not.toContain('sessions')
    expect(seen?.sessionAdmin).toBeUndefined()
  })
})

describe('the tools a surface is offered', () => {
  class QuietProvider implements Provider {
    readonly id = 'quiet'
    calls: string[][] = []
    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      this.calls.push((req.tools ?? []).map((tool) => tool.name))
      yield { type: 'text', delta: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    }
  }

  /** The catalog a turn on this gateway holds, as the provider saw it. */
  async function catalog(gateway: string, send: SendOptions = {}): Promise<string[]> {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-surface-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const provider = new QuietProvider()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway, chatId: 'surface' },
      record,
      cwd: process.cwd(),
      provider,
      maxSteps: 1,
    })
    for await (const _event of session.send('go', send)) {
      // drain
    }
    return provider.calls[0] ?? []
  }

  it('offers the panel to the browser and the phone, and to nothing else', async () => {
    expect(await catalog('web')).toContain('panel')
    // The phone reaches the same gateway the browser does, so the client it named in
    // the handshake is the only thing that says which of the two surfaces it is.
    expect(await catalog('web', { client: 'ios' })).toContain('panel')
    expect(await catalog('cli')).not.toContain('panel')
    expect(await catalog('telegram')).not.toContain('panel')
    expect(await catalog('discord')).not.toContain('panel')
  })
})

describe('an always answer', () => {
  /** Two turns, each writing one file in the same directory. */
  class TwoWrites implements Provider {
    readonly id = 'two-writes'
    calls = 0

    async *stream(): AsyncGenerator<StreamEvent> {
      const call = this.calls++
      if (call === 0 || call === 2) {
        yield {
          type: 'tool-call',
          id: `c${call}`,
          name: 'write_file',
          args: { path: call === 0 ? 'a.txt' : 'b.txt', content: 'ok\n' },
        }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text', delta: 'ok' }
      yield { type: 'done', finishReason: 'stop' }
    }
  }

  async function writes(answers: Array<{ allowed: boolean; remember?: boolean }>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-always-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'always' },
      record,
      cwd: dir,
      provider: new TwoWrites(),
      maxSteps: 4,
      permissionPolicy: new DefaultPermissionPolicy(),
    })
    let asked = 0
    for (const answer of answers) {
      for await (const _event of session.send('write', {
        ask: async () => {
          asked += 1
          return answer
        },
      })) {
        // drain
      }
    }
    return { dir, asked }
  }

  it('does not ask again for the same directory in the session', async () => {
    const { dir, asked } = await writes([
      { allowed: true, remember: true },
      { allowed: false },
    ])

    expect(asked).toBe(1)
    expect(existsSync(path.join(dir, 'a.txt'))).toBe(true)
    expect(existsSync(path.join(dir, 'b.txt'))).toBe(true)
  })

  it('asks again when the answer was an ordinary allow', async () => {
    const { asked } = await writes([{ allowed: true }, { allowed: false }])
    expect(asked).toBe(2)
  })
})

describe('the verification gate', () => {
  /** One write, then an answer; or only an answer, when `write` is false. */
  class GateProvider implements Provider {
    readonly id = 'gate'
    calls = 0
    sawVerificationFeedback = false

    constructor(private readonly write: boolean) {}

    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      this.sawVerificationFeedback ||= req.messages.some((message) => message.internal === 'verification')
      if (this.calls++ === 0) {
        if (this.write) {
          yield { type: 'tool-call', id: 'c1', name: 'write_file', args: { path: 'a.txt', content: 'x\n' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text', delta: 'done' }
      yield { type: 'done', finishReason: 'stop' }
    }
  }

  async function runGate(options: { project?: boolean; write?: boolean; plan?: boolean; failFirst?: boolean; maxSteps?: number } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-gate-'))
    const project = { id: 'p1', name: 'Demo', path: dir, createdAt: 0 }
    const store = new MemorySessionStore()
    const record = await store.create()
    const verified: string[] = []
    const provider = new GateProvider(options.write ?? true)
    let verifications = 0
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      store,
      scope: { gateway: 'cli', chatId: 'gate' },
      record,
      cwd: dir,
      provider,
      maxSteps: options.maxSteps ?? 4,
      permissionPolicy: new DefaultPermissionPolicy({ mode: 'yolo' }),
      ...(options.project ? { project: { ok: true as const, project } } : {}),
      verify: async (target) => {
        verified.push(target.id)
        const ok = !options.failFirst || verifications++ > 0
        return {
          kind: 'checks',
          ok,
          checks: [
            { name: 'test', command: 'npm test', ok, exitCode: ok ? 0 : 1, timedOut: false, ms: 1, output: ok ? '' : 'assertion failed' },
          ],
        }
      },
    })
    session.setPlan(options.plan ?? false)

    const events: AgentEvent[] = []
    for await (const event of session.send('go')) events.push(event)
    return { events, verified, provider, saved: await store.load(record.id) }
  }

  it('saves and shows the budget notice without starting a repair turn', async () => {
    const { events, verified, provider, saved } = await runGate({ project: true, failFirst: true, maxSteps: 1 })
    const text = events.flatMap((event) => event.type === 'text-delta' ? [event.delta] : []).join('')
    expect(text).toContain('Paused after 1 step.')
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finishReason: 'paused' }))
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(verified).toEqual(['p1'])
    expect(provider.calls).toBe(2)
    expect(provider.sawVerificationFeedback).toBe(false)
    expect(saved?.messages.at(-1)?.content).toEqual([{ type: 'text', text: 'Paused after 1 step.' }])
    expect(saved?.messages.at(-1)?.error).toBeUndefined()
  })

  it('does not insert an extra blank line in stored history before the pause notice after a tool paragraph break', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-pause-gap-'))
    const store = new MemorySessionStore()
    const record = await store.create()
    const appended: unknown[][] = []
    let calls = 0
    const provider: Provider = {
      id: 'pause-gap',
      async *stream(): AsyncGenerator<StreamEvent> {
        if (calls++ === 0) {
          yield { type: 'text', delta: 'Checking files.' }
          yield { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'missing.txt' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory: new SqliteMemory({ dir }),
      history: { append: (entries: unknown[]) => appended.push(entries) } as unknown as NonNullable<ConstructorParameters<typeof Session>[0]['history']>,
      store,
      scope: { gateway: 'cli', chatId: 'pause-gap' },
      record,
      cwd: dir,
      provider,
      maxSteps: 1,
    })

    const deltas: string[] = []
    for await (const event of session.send('go')) {
      if (event.type === 'text-delta') deltas.push(event.delta)
    }
    expect(deltas.join('')).toBe('Checking files.\n\nPaused after 1 step. No final answer was available.')
    expect(appended[0]?.at(-1)).toMatchObject({
      kind: 'assistant',
      text: 'Checking files.\n\nPaused after 1 step. No final answer was available.',
    })
  })

  it('runs the checks after a turn that wrote, and says what they answered', async () => {
    const { events, verified } = await runGate({ project: true })

    expect(verified).toEqual(['p1'])
    const gate = events.find(
      (event): event is Extract<AgentEvent, { type: 'verification' }> => event.type === 'verification',
    )
    expect(gate?.ok).toBe(true)
    expect(gate?.text).toContain('Checks passed — test.')
  })

  it('keeps what the checks answered on the turn they verified', async () => {
    const { saved } = await runGate({ project: true })

    // Not only streamed: the card is state kept on the answer, so a session read back
    // from disk draws it again instead of losing the one thing that said the work held.
    const answer = saved?.messages.findLast((message) => message.role === 'assistant')
    expect(answer?.verification).toEqual({ ok: true, text: expect.stringContaining('Checks passed — test.') })
  })

  it('feeds a failed check back once and verifies the follow-up', async () => {
    const { events, verified, provider, saved } = await runGate({ project: true, failFirst: true })
    const gates = events.filter(
      (event): event is Extract<AgentEvent, { type: 'verification' }> => event.type === 'verification',
    )

    expect(verified).toEqual(['p1', 'p1'])
    expect(provider.sawVerificationFeedback).toBe(true)
    expect(gates.map((gate) => gate.ok)).toEqual([false, true])
    expect(saved?.messages.some((message) => message.internal === 'verification')).toBe(true)
    expect(saved?.messages.at(-1)?.verification?.ok).toBe(true)
  })

  it('does not run them after a turn that only read', async () => {
    const { events, verified } = await runGate({ project: true, write: false })

    expect(verified).toEqual([])
    expect(events.some((event) => event.type === 'verification')).toBe(false)
  })

  it('does not run them outside a project', async () => {
    const { events, verified } = await runGate({})

    expect(verified).toEqual([])
    expect(events.some((event) => event.type === 'verification')).toBe(false)
  })

  it('does not run them for a write plan mode refused', async () => {
    const { events, verified } = await runGate({ project: true, plan: true })

    expect(verified).toEqual([])
    expect(events.some((event) => event.type === 'verification')).toBe(false)
  })
})

it('links a session turn to the request and its recorded input and output', async () => {
  const { TracedProvider } = await import('../src/core/traces.js')
  const seen: import('../src/core/traces.js').TraceEvent[] = []
  const writer = { record: (event: import('../src/core/traces.js').TraceEvent) => seen.push(event) }
  const { session, memory } = await sessionWith(new TracedProvider(new CapturingProvider(), writer), { traces: writer })
  try {
    for await (const _ of session.send('inspect this turn')) void _
    const request = seen.find((event) => event.event === 'model.request')
    const turn = seen.find((event) => event.event === 'turn')
    expect(request?.turn).toEqual(expect.any(String))
    expect(turn?.turn).toBe(request?.turn)
    expect(request?.input).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: 'user' })]) })
    expect(request?.output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', delta: 'SECRET_ASSISTANT_REPLY' })]))
  } finally {
    await memory.close()
  }
})

describe('Crew & Bot session integration', () => {
  it('omits the crew tool from routine sessions while keeping task recording and cross-provider profiles', async () => {
    let mainCalls = 0
    let seenTools: ToolSpec[] = []
    let taskResult = ''
    const mainProvider: Provider = {
      id: 'main',
      async *stream(req) {
        seenTools = req.tools ?? []
        if (mainCalls++ === 0) {
          yield {
            type: 'tool-call',
            id: 'call-1',
            name: 'task',
            args: { name: 'Scout', description: 'Inspect report', prompt: 'Check it', provider: 'alt', model: 'alt-model' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const altRequests: ChatRequest[] = []
    const altProvider: Provider = {
      id: 'alt',
      nativePdf: 'openai',
      async *stream(req) {
        altRequests.push(structuredClone({ ...req, signal: undefined }))
        yield { type: 'text', delta: 'Checked with alt provider.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-crew-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const profileCalls: Array<[string, string | undefined]> = []
    const { session, memory } = await sessionWith(mainProvider, {
      scope: { gateway: ROUTINE_GATEWAY, chatId: 'routine-1' },
      crew,
      providerForBot: (id) => (id === 'alt' ? altProvider : undefined),
      modelProfile: async (model, providerId) => {
        profileCalls.push([model, providerId])
        if (providerId === 'alt') {
          return {
            id: model,
            reasoning: false,
            vision: false,
            document: true,
            contextWindow: 32_000,
            maxOutput: 4_096,
          }
        }
        return undefined
      },
    })
    try {
      for await (const event of session.send('hello', {
        images: [{ type: 'image', path: '/images/shot.png', mimeType: 'image/png', name: 'shot.png' }],
      })) {
        if (event.type === 'tool-end' && event.name === 'task') taskResult = event.result
      }
      expect(seenTools.some((tool) => tool.name === 'crew')).toBe(false)
      expect(taskResult).toContain('Checked with alt provider.')
      expect(profileCalls).toContainEqual(['alt-model', 'alt'])
      expect(altRequests[0]?.nativePdf).toBe(true)
      const firstUser = altRequests[0]?.messages.find((m) => m.role === 'user')
      expect(Array.isArray(firstUser?.content) ? firstUser.content.some((p) => p.type === 'image') : false).toBe(false)
      expect(crew.list({ includeArchived: true })).toHaveLength(1)
    } finally {
      await memory.close()
    }
  })

  it('preserves partial output when a running Crew bot is stopped and leaves unapplied guidance unmarked', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-session-stop-'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    let mainCalls = 0
    let taskResult = ''
    const mainProvider: Provider = {
      id: 'main',
      async *stream() {
        if (mainCalls++ === 0) {
          yield {
            type: 'tool-call',
            id: 'call-1',
            name: 'task',
            args: { name: 'Runner', description: 'Work', prompt: 'Do work', model: 'slow' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'stopped acknowledged' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    let startedResolve!: () => void
    const started = new Promise<void>((resolve) => { startedResolve = resolve })
    const botProvider: Provider = {
      id: 'slow',
      async *stream(req) {
        yield { type: 'text', delta: 'Partial progress\n' }
        startedResolve()
        await new Promise<void>((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
        })
      },
    }
    const { session, memory } = await sessionWith(mainProvider, {
      crew,
      providerFor: () => botProvider,
      providerForBot: () => botProvider,
    })
    try {
      const running = (async () => {
        for await (const event of session.send('run task')) {
          if (event.type === 'tool-end' && event.name === 'task') taskResult = event.result
        }
      })()
      await started
      const botId = crew.list()[0]!.id
      await crew.guide(botId, 'Never seen before stop')
      await crew.stop(botId)
      await running
      expect(taskResult).toContain('was stopped')
      expect(taskResult).toContain('Partial progress')
      const stored = crew.list({ includeArchived: true })[0]!.assignments[0]!
      expect(stored.state).toBe('interrupted')
      expect(stored.report).toContain('Partial progress')
      expect(stored.guidance?.[0]?.appliedAt).toBeUndefined()
    } finally {
      await memory.close()
    }
  })

  it('yields an error event instead of throwing when initial turn persistence fails', async () => {
    const provider = new CapturingProvider()
    const streamSpy = vi.spyOn(provider, 'stream')
    const { session, store, memory } = await sessionWith(provider)
    vi.spyOn(store, 'save').mockRejectedValue(new Error('session store write refused'))
    try {
      const events: AgentEvent[] = []
      for await (const event of session.send('hello')) {
        events.push(event)
      }
      expect(events).toEqual([
        { type: 'error', message: 'session store write refused' },
      ])
      expect(streamSpy).not.toHaveBeenCalled()
    } finally {
      await memory.close()
    }
  })
})
