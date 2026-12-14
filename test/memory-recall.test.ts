import { appendFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../src/core/agent/events.js'
import type { HistoryEntry, HistoryWriter } from '../src/core/history.js'
import { installMemory, type MemoryScope } from '../src/core/memory/index.js'
import { SqliteMemory } from '../src/core/memory/sqlite.js'
import { TurnIndex } from '../src/core/memory/turns.js'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import { Session, type SessionOptions } from '../src/core/session.js'
import { MemorySessionStore } from '../src/core/sessions/memory-store.js'
import { createToolRegistry } from '../src/core/tools/index.js'

/**
 * The notes a real model gets to read: the `## What you remember` block exactly
 * as `buildSystemPrompt` writes it. Parsing it here is the whole point — nothing
 * else of the conversation reaches the model, so whatever this returns is all it
 * could answer from.
 */
function remembered(system: string): string[] {
  const block = /<memories>\n([\s\S]*?)\n<\/memories>/.exec(system)
  if (!block?.[1]) return []
  return block[1].split('\n').map((line) => line.replace(/^-\s*/, ''))
}

/**
 * Stands in for the model and answers the way one does: out of the notes in its
 * own system prompt. It is shown no other turn, so an answer that comes back is
 * proof the note travelled all the way into the request — and an empty store is
 * answered with "I do not know", which is what keeps every assertion below
 * falsifiable instead of always true.
 */
class NoteReadingProvider implements Provider {
  readonly id = 'note-reading'
  readonly systems: string[] = []
  private calls = 0

  /** The model's opening move, for a turn where it should reach for a tool. */
  constructor(private readonly script: StreamEvent[] = []) {}

  async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    this.calls += 1
    const fullSystem = [req.system, req.systemDynamic].filter(Boolean).join('\n\n')
    this.systems.push(fullSystem)
    if (this.calls === 1 && this.script.length > 0) {
      for (const event of this.script) yield event
      return
    }
    const note = remembered(fullSystem)[0]
    yield { type: 'text', delta: note ?? 'I do not know' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

/** The log a session writes, in the shape `fileHistory` writes it. */
function logWriter(dir: string): HistoryWriter {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`)
  return {
    append(entries: HistoryEntry[]) {
      appendFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    },
  }
}

function install(scope: MemoryScope, provider: Provider, extra: Partial<SessionOptions> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-recall-'))
  const log = path.join(dir, 'history')

  // Wired the way `bootstrap.ts` wires it: the facts in their own store, the log
  // beside them, and the index recall reads the person's words out of.
  const memory = installMemory(
    new SqliteMemory({ dir: path.join(dir, 'memory') }),
    new TurnIndex({ dir: log }),
  )
  const store = new MemorySessionStore()

  // A fresh session for the same scope, as `/new` makes one: its transcript is
  // empty and the memory behind the scope is the only thing it can draw on.
  const build = async (forScope: MemoryScope = scope) =>
    new Session({
      model: 'test-model',
      system: 'BASE',
      registry: createToolRegistry(),
      memory,
      store,
      scope: forScope,
      record: await store.create(),
      cwd: process.cwd(),
      provider,
      history: logWriter(log),
      maxSteps: 4,
      ...extra,
    })

  return { build, memory, scope }
}

async function ask(session: Session, input: string) {
  const events: AgentEvent[] = []
  for await (const event of session.send(input)) events.push(event)
  const answer = events
    .filter(
      (event): event is Extract<AgentEvent, { type: 'text-delta' }> => event.type === 'text-delta',
    )
    .map((event) => event.delta)
    .join('')
  return { answer, events }
}

describe('a fact said in one message, asked about in the next', () => {
  it('answers from it within the same session', async () => {
    const provider = new NoteReadingProvider()
    const { build } = install({ gateway: 'cli', chatId: 'editor' }, provider)
    const session = await build()

    const before = await ask(session, 'my editor is Neovim')
    // Nothing was said yet, so the model has nothing to answer from.
    expect(before.answer).toBe('I do not know')

    // The turn went to the history log, the index read it back, and the question
    // is answered from the person's own words — no fact had to be saved for this.
    const after = await ask(session, 'which editor do I use?')
    expect(after.answer).toContain('Neovim')
    // And it reached the request itself, where the model reads it.
    expect(provider.systems.at(-1)).toContain('## What you remember')
    expect(provider.systems.at(-1)).toContain('Neovim')
  })

  it('answers from it in a brand-new session whose transcript is empty', async () => {
    const provider = new NoteReadingProvider()
    const { build } = install({ gateway: 'cli', chatId: 'editor-new' }, provider)

    await ask(await build(), 'my editor is Neovim')

    // Same scope, no turns at all: the transcript cannot be the source, so the
    // note can only have come through memory.
    const second = await build()
    expect(second.messages).toHaveLength(0)

    const { answer } = await ask(second, 'which editor do I use?')
    expect(answer).toContain('Neovim')
    expect(second.messages).toHaveLength(2)
  })

  it('answers "I do not know" when nothing was ever stored', async () => {
    const { build } = install(
      { gateway: 'cli', chatId: 'editor-unknown' },
      new NoteReadingProvider(),
    )
    const { answer } = await ask(await build(), 'which editor do I use?')

    // The control: without this, an always-remembering assertion would prove
    // nothing about recall.
    expect(answer).toBe('I do not know')
    expect(answer).not.toContain('Neovim')
  })

  it('fetches a fact the remember tool saved, in a later session', async () => {
    const provider = new NoteReadingProvider([
      {
        type: 'tool-call',
        id: 'c1',
        name: 'remember',
        args: { facts: ['Renato deploys on Fridays'] },
      },
      { type: 'done', finishReason: 'tool_calls' },
    ])
    const { build } = install({ gateway: 'cli', chatId: 'deploy' }, provider)

    const saved = await ask(await build(), 'note that for later')
    expect(saved.events).toContainEqual(
      expect.objectContaining({ type: 'tool-end', name: 'remember', isError: false }),
    )

    const { answer } = await ask(await build(), 'what happens on fridays?')
    expect(answer).toContain('Renato deploys on Fridays')
  })

  it('answers in one surface what was said in another', async () => {
    const provider = new NoteReadingProvider()
    const { build } = install({ gateway: 'cli', chatId: 'unused' }, provider)

    await ask(await build({ gateway: 'cli', chatId: 'main' }), 'my editor is Neovim')

    const { answer } = await ask(
      await build({ gateway: 'telegram', chatId: '8924510981' }),
      'which editor do I use?',
    )
    expect(answer).toContain('Neovim')
  })
})

describe('reading a finished turn for facts', () => {
  it('files them without holding the answer', async () => {
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const provider: Provider = {
      id: 'gated',
      async *stream(): AsyncGenerator<StreamEvent> {
        calls += 1
        if (calls === 1) {
          yield { type: 'text', delta: 'anotado' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        // The extraction answers only when this test lets it, which is what makes
        // "the turn does not wait for it" observable rather than asserted.
        await held
        yield { type: 'text', delta: calls === 2 ? 'O editor do Renato e o Neovim\tmeu editor e o Neovim' : 'KEEP 1' }
      },
    }

    const { build, memory, scope } = install(
      { gateway: 'cli', chatId: 'derive' },
      provider,
      { derive: true },
    )
    const session = await build()

    const { answer } = await ask(session, 'meu editor e o Neovim')
    expect(answer).toBe('anotado')

    release()
    await session.settle()

    const notes = await memory.list(scope)
    expect(notes.some((note) => note.text.includes('Neovim'))).toBe(true)
    // A fact about the person, not the exchange: the transcript is untouched.
    expect(session.messages).toHaveLength(2)
  })

  it('costs nothing extra when the install has it off', async () => {
    let calls = 0
    const provider: Provider = {
      id: 'counting',
      async *stream(): AsyncGenerator<StreamEvent> {
        calls += 1
        yield { type: 'text', delta: 'certo' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const { build } = install({ gateway: 'cli', chatId: 'no-derive' }, provider)
    const session = await build()
    await ask(session, 'oi')
    await session.settle()

    expect(calls).toBe(1)
  })
})

describe('local extraction filter', () => {
  it('skips acknowledgements and notices but keeps short factual answers eligible', async () => {
    const provider = new NoteReadingProvider()
    const { build } = install({ gateway: 'cli', chatId: 'filter' }, provider, { derive: true })
    const session = await build()
    for (const message of ['OK, pode fazer!', '👍🏽', 'Obrigado!', 'Go ahead.', 'Okay, thanks']) {
      await ask(session, message)
    }
    for await (const _event of session.notify('A background job finished.')) { /* drain */ }
    await session.settle()
    expect(provider.systems).toHaveLength(6)
    await ask(session, 'Recife.')
    await session.settle()
    expect(provider.systems.filter(system => system.startsWith('You read one exchange'))).toHaveLength(1)
  })

  it('avoids extracting an explicit save again', async () => {
    const provider = new NoteReadingProvider([
      { type: 'tool-call', id: 'explicit', name: 'remember', args: { facts: ['My dog is called Max.'] } },
      { type: 'done', finishReason: 'tool_calls' },
    ])
    const { build } = install({ gateway: 'cli', chatId: 'save' }, provider, { derive: true })
    const session = await build()
    const { events } = await ask(session, 'Remember that my dog is called Max.')
    await session.settle()
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-end', name: 'remember', isError: false }))
    expect(provider.systems).toHaveLength(2)
  })
})

describe('scheduled memory extraction', () => {
  it('combines ordinary turns after twenty quiet seconds and reviews their sources once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const calls: ChatRequest[] = []
      const provider: Provider = {
        id: 'batched',
        async *stream(request): AsyncGenerator<StreamEvent> {
          calls.push(request)
          const delta = request.system?.startsWith('You read one exchange')
            ? 'I swim in the lake on Sundays.\tAt the lake on Sundays.'
            : request.system?.startsWith('Review candidate') ? 'KEEP 1 semantic' : 'Understood.'
          yield { type: 'text', delta }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      const { build, memory, scope } = install({ gateway: 'cli', chatId: 'idle' }, provider, { derive: true })
      const session = await build()
      await ask(session, 'Swimming is a weekly habit.')
      await vi.advanceTimersByTimeAsync(15_000)
      await ask(session, 'At the lake on Sundays.')
      await vi.advanceTimersByTimeAsync(19_999)
      expect(calls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls[2]?.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
      await session.settle()
      expect(calls).toHaveLength(4)
      expect(await memory.list(scope)).toMatchObject([{
        text: 'I swim in the lake on Sundays.',
        source: { session: session.id, quote: 'At the lake on Sundays.' },
      }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts a batch at four turns without waiting for inactivity and flushes the remainder on shutdown', async () => {
    const provider = new NoteReadingProvider()
    const { build } = install({ gateway: 'cli', chatId: 'limit' }, provider, { derive: true })
    const session = await build()
    const extractions = () => provider.systems.filter(system => system.startsWith('You read one exchange')).length
    for (let i = 0; i < 3; i++) await ask(session, `Look at section ${i}.`)
    expect(extractions()).toBe(0)
    await ask(session, 'Now compare the sections.')
    expect(extractions()).toBe(1)
    await ask(session, 'Check the appendix.')
    await session.settle()
    await session.settle()
    expect(extractions()).toBe(2)
  })

  it.each(['Prefiro chá.', 'Remember my cat is Mio.', 'Na verdade, troquei para Vim.', 'I no longer use it.'])(
    'expedites a durable signal in “%s” and includes pending context',
    async input => {
      const provider = new NoteReadingProvider()
      const { build } = install({ gateway: 'cli', chatId: 'urgent' }, provider, { derive: true })
      const session = await build()
      await ask(session, 'Check the previous choice.')
      await ask(session, input)
      expect(provider.systems[2]).toMatch(/^You read one exchange/)
      await session.settle()
      expect(provider.systems).toHaveLength(3)
    },
  )
})

it('uses two extractions and one review for a twelve-turn editing session', async () => {
  const preference = 'Prefiro respostas curtas.'
  const turns = [
    'Oi!', 'Review the first paragraph.', 'Ok, pode fazer.', 'How would the second paragraph read?',
    'Remove the repeated sentence.', 'Read the introduction again.', 'Obrigado!', 'Is the conclusion clear?',
    'Add a specific example.', 'Compare both drafts.', preference, '👍🏽',
  ]
  const calls: string[] = []
  const provider: Provider = {
    id: 'count',
    async *stream(request): AsyncGenerator<StreamEvent> {
      let delta = 'Here is the result.'
      if (request.trace?.purpose === 'derive') {
        const review = request.system?.startsWith('Review candidate')
        calls.push(review ? 'review' : 'extract')
        delta = review ? 'KEEP 1 preference'
          : JSON.stringify(request.messages).includes(preference) ? `${preference}\t${preference}` : 'NONE'
      }
      yield { type: 'text', delta }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  const { build, memory, scope } = install({ gateway: 'cli', chatId: 'editing' }, provider, { derive: true })
  const session = await build()
  for (const input of turns) await ask(session, input)
  await session.settle()
  expect(calls).toEqual(['extract', 'extract', 'review'])
  expect(await memory.list(scope)).toMatchObject([{ text: preference, category: 'preference' }])
})

it('keeps batches separate across Sessions, gateway rebindings and provider changes', async () => {
  const batches: string[][] = []
  function provider(id: string): Provider {
    return {
      id,
      async *stream(request): AsyncGenerator<StreamEvent> {
        if (request.trace?.purpose === 'derive') {
          batches.push([id, ...request.messages.flatMap(message => message.role === 'user'
            ? message.content.flatMap(part => part.type === 'text' ? [part.text] : []) : [])])
        }
        yield { type: 'text', delta: 'NONE' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
  }
  const { build } = install({ gateway: 'cli', chatId: 'first' }, provider('one'), { derive: true })
  const first = await build()
  const other = await build()
  await ask(first, 'Draft alpha.')
  await ask(other, 'Draft beta.')
  first.scope = { gateway: 'telegram', chatId: 'new' }
  await ask(first, 'Draft gamma.')
  first.setProvider(provider('two'))
  await ask(first, 'Draft delta.')
  await first.settle()
  await other.settle()
  expect(batches).toEqual([
    ['one', 'Draft alpha.'], ['one', 'Draft gamma.'], ['two', 'Draft delta.'], ['one', 'Draft beta.'],
  ])
})

it('flushes a pending idle batch before an explicit remember call runs', async () => {
  const seenReviews: string[] = []
  let turn = 0
  const provider: Provider = {
    id: 'ordered',
    async *stream(request): AsyncGenerator<StreamEvent> {
      if (request.trace?.purpose === 'derive') {
        if (request.system?.startsWith('You read one exchange')) {
          yield { type: 'text', delta: 'Works on project Orion.\tproject Orion' }
        } else {
          seenReviews.push(JSON.stringify(request.messages))
          yield { type: 'text', delta: 'KEEP 1 semantic' }
        }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      turn += 1
      if (turn === 2) {
        yield { type: 'tool-call', id: 'save', name: 'remember', args: { facts: ['My editor is Neovim.'] } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text', delta: 'Noted.' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  const { build, memory, scope } = install({ gateway: 'cli', chatId: 'drain-order' }, provider, { derive: true })
  const session = await build()
  await ask(session, 'I am working on project Orion today.')
  await ask(session, 'Remember my editor is Neovim.')
  await session.settle()
  expect(seenReviews[0]).toContain('project Orion')
  expect(seenReviews[1]).toContain('Works on project Orion.')
  expect((await memory.list(scope)).map((note) => note.text)).toContain('Works on project Orion.')
})

it('unblocks an explicit remember call promptly when the turn is aborted while draining', async () => {
  let markExtractStarted!: () => void
  const extractStarted = new Promise<void>((resolve) => {
    markExtractStarted = resolve
  })
  let releaseExtract!: () => void
  const extractGate = new Promise<void>((resolve) => {
    releaseExtract = resolve
  })
  let turn = 0
  const toolResults: string[] = []
  const provider: Provider = {
    id: 'abort-drain',
    async *stream(request): AsyncGenerator<StreamEvent> {
      if (request.trace?.purpose === 'derive') {
        markExtractStarted()
        await extractGate
        yield { type: 'text', delta: 'NONE' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      turn += 1
      if (turn === 2) {
        yield { type: 'tool-call', id: 'save', name: 'remember', args: { facts: ['My editor is Neovim.'] } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text', delta: 'Noted.' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  const { build } = install({ gateway: 'cli', chatId: 'abort-drain' }, provider, { derive: true })
  const session = await build()
  await ask(session, 'I am working on project Orion today.')

  const controller = new AbortController()
  const runTurn2 = (async () => {
    for await (const event of session.send('Remember my editor is Neovim.', { signal: controller.signal })) {
      if (event.type === 'tool-end' && event.name === 'remember') {
        toolResults.push(event.result)
      }
    }
  })()

  await extractStarted
  controller.abort()
  await runTurn2

  expect(toolResults).toEqual(['Cancelled.'])
  releaseExtract()
  await session.settle()
})
