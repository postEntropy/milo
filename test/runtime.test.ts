import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SqliteMemory } from '../src/core/memory/sqlite.js'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import { AgentRuntime, type RuntimeOptions } from '../src/core/runtime.js'
import { FileSessionStore } from '../src/core/sessions/file-store.js'
import { MemorySessionSeen } from '../src/core/sessions/seen.js'
import { createToolRegistry } from '../src/core/tools/index.js'
import { readProjectInstructions } from '../src/core/agent/instructions.js'
import { DEFAULT_SESSIONS } from '../src/core/config/schema.js'

class StubProvider implements Provider {
  readonly id = 'stub'
  calls = 0
  /** What the last request carried, for a test that reads the prompt a turn built. */
  lastSystem = ''
  async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    this.calls += 1
    this.lastSystem = [req.system, req.systemDynamic].filter(Boolean).join('\n\n')
    yield { type: 'text', delta: 'ok' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

function runtimeOptions(dir: string): RuntimeOptions {
  return {
    provider: new StubProvider(),
    model: 'm',
    system: 'BASE',
    registry: createToolRegistry(),
    memory: new SqliteMemory({ dir: mkdtempSync(path.join(tmpdir(), 'milo-mem-')) }),
    cwd: process.cwd(),
    store: new FileSessionStore({ dir }),
    // The unread watermark in memory: a runtime test writes no file of the install's.
    seen: new MemorySessionSeen(),
  }
}

const cli = { gateway: 'cli', chatId: 'main' }

async function drain(promise: AsyncGenerator<unknown>): Promise<void> {
  for await (const _event of promise) {
    // drain
  }
}

describe('AgentRuntime sessions', () => {
  it('binds a conversation to one session and reuses it', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    const again = await runtime.getSession(cli)

    expect(first.id).toBe(again.id)
    expect(runtime.sessionCount).toBe(1)
  })

  it('opens a conversation once per run, and a restart begins a new one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))

    // One run: the first message opens a conversation and the rest stay in it.
    const run = new AgentRuntime(runtimeOptions(dir))
    const opened = await run.sessionFor(cli)
    expect((await run.sessionFor(cli)).id).toBe(opened.id)
    // Spoken in, so it is a session: one that is opened and never used leaves
    // nothing behind to resume.
    await drain(opened.send('hi'))

    // A restart is a second run over the same store: a new conversation, with the
    // one left behind still there to resume.
    const restarted = new AgentRuntime(runtimeOptions(dir))
    const afterRestart = await restarted.sessionFor(cli)
    expect(afterRestart.id).not.toBe(opened.id)
    expect((await restarted.listSessions()).some((entry) => entry.id === opened.id)).toBe(true)
  })

  it('starts a new session without losing the old one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    await drain(first.send('hello'))

    const second = await runtime.newSession(cli, 'my project')
    expect(second.id).not.toBe(first.id)
    expect(second.title).toBe('my project')
    // A session is listed once it has a turn in it; the title rides along.
    await drain(second.send('hello'))

    const list = await runtime.listSessions()
    expect(list.map((entry) => entry.id)).toEqual(expect.arrayContaining([first.id, second.id]))
    expect(list.find((entry) => entry.id === second.id)?.title).toBe('my project')
  })

  it('switches back to an old session with its transcript intact', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    await drain(first.send('remember this'))
    await runtime.newSession(cli)

    const back = await runtime.resumeSession(cli, first.id)
    expect(back?.id).toBe(first.id)
    expect(back?.messages.length).toBeGreaterThan(0)
  })

  it('keeps the resumed session when the scope is opened again in the same run', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    await drain(first.send('remember this'))
    await runtime.newSession(cli)

    await runtime.resumeSession(cli, first.id)
    // Opening the scope is not a reason to start over: a surface that resumes and
    // then opens it — the web, whose socket connects on the id it just minted —
    // has to land in the session it asked for.
    expect((await runtime.sessionFor(cli)).id).toBe(first.id)
  })

  it('hands back the session it was just asked to start, not a second one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const started = await runtime.newSession(cli, 'work', { project: 'calm-otter-1' })
    // Starting a session and then opening the scope is one move in two steps, and the
    // second must not undo the first: a fresh session here would leave the one the screen
    // asked for silent, working nowhere, while the screen talks to another.
    expect((await runtime.sessionFor(cli)).id).toBe(started.id)
  })

  it('returns null for an unknown session id', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))
    expect(await runtime.resumeSession(cli, 'nope-nope-9')).toBeNull()
  })

  it('continues the same session after a restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))

    const before = new AgentRuntime(runtimeOptions(dir))
    const session = await before.getSession(cli)
    await drain(session.send('first message'))

    // A new process, same on-disk store.
    const after = new AgentRuntime(runtimeOptions(dir))
    const resumed = await after.getSession(cli)

    expect(resumed.id).toBe(session.id)
    expect(resumed.messages).toHaveLength(2)
  })

  it('lets another gateway open the same session', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const telegram = await runtime.getSession({ gateway: 'telegram', chatId: '42' })
    await drain(telegram.send('from telegram'))

    const opened = await runtime.resumeSession(
      { gateway: 'discord', chatId: '99' },
      telegram.id,
    )
    expect(opened?.id).toBe(telegram.id)

    const discord = await runtime.getSession({ gateway: 'discord', chatId: '99' })
    expect(discord.id).toBe(telegram.id)
    expect(discord.messages.length).toBeGreaterThan(0)
  })

  it('evicts idle sessions when cache capacity is exceeded', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), maxCachedSessions: 2 })

    const s1 = await runtime.newSession({ gateway: 'cli', chatId: '1' })
    await runtime.newSession({ gateway: 'cli', chatId: '2' })
    expect(runtime.sessionCount).toBe(2)

    await runtime.newSession({ gateway: 'cli', chatId: '3' })
    expect(runtime.sessionCount).toBe(2)

    // s1 was evicted from memory, but still exists in the store and can be reloaded
    const reloaded = await runtime.resumeSession({ gateway: 'cli', chatId: '1' }, s1.id)
    expect(reloaded?.id).toBe(s1.id)
  })

  it('evicts a routine session immediately when it becomes idle', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const routineSession = await runtime.newSession({ gateway: 'routine', chatId: 'daily' })
    expect(runtime.sessionCount).toBe(1)
    await drain(routineSession.send('run routine'))
    // Once the turn completes and work is idle, it is removed from the in-memory cache
    expect(runtime.sessionCount).toBe(0)
  })
})


describe('AgentRuntime recaps', () => {
  it('recaps the session it leaves, so /sessions can say what it was about', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    await drain(first.send('a question worth remembering later'))
    await runtime.newSession(cli)
    await runtime.flush()

    const list = await runtime.listSessions()
    expect(list.find((entry) => entry.id === first.id)?.recap).toBe('ok')
  })

  it('does not hold up the new session while it recaps the old one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    let releaseDigest: () => void = () => {}
    const digestGate = new Promise<void>((resolve) => {
      releaseDigest = resolve
    })
    const provider: Provider = {
      id: 'gated',
      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        // The recap's own call is the one that carries no tool list; hold it open.
        if (!req.tools) await digestGate
        yield { type: 'text', delta: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), provider })

    const first = await runtime.getSession(cli)
    await drain(first.send('hello'))

    // The switch comes back while the recap is still in flight.
    const second = await runtime.newSession(cli)
    expect(second.id).not.toBe(first.id)
    const whileRecapping = await runtime.listSessions()
    expect(whileRecapping.find((entry) => entry.id === first.id)?.recap).toBeUndefined()

    releaseDigest()
    await runtime.flush()

    const after = await runtime.listSessions()
    expect(after.find((entry) => entry.id === first.id)?.recap).toBe('ok')
  })

  it('does not show a recap whose transcript moved on while it was being written', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    let releaseDigest: () => void = () => {}
    const digestGate = new Promise<void>((resolve) => {
      releaseDigest = resolve
    })
    const provider: Provider = {
      id: 'gated',
      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        if (!req.tools) await digestGate
        yield { type: 'text', delta: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), provider })

    const first = await runtime.getSession(cli)
    await drain(first.send('hello'))

    await runtime.newSession(cli) // the recap of `first` is now held at the gate
    const back = await runtime.resumeSession(cli, first.id)
    expect(back).not.toBeNull()
    await drain(back!.send('a second turn')) // the transcript moved on

    releaseDigest()
    await runtime.flush()

    const entry = (await runtime.listSessions()).find((item) => item.id === first.id)
    // The second turn is still there — a recap never touches the transcript —
    // and the recap of the older one is not shown as if it described this one.
    expect(entry?.messageCount).toBe(4)
    expect(entry?.recap).toBeUndefined()
  })

  it('leaves a session that was never used without a recap', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))

    const first = await runtime.getSession(cli)
    await runtime.newSession(cli)
    await runtime.flush()

    const list = await runtime.listSessions()
    expect(list.find((entry) => entry.id === first.id)?.recap).toBeUndefined()
  })

  it('names a session by what the list knows, which is more than the store has', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    // No naming call, so nothing but the list's own rule can name it.
    const runtime = new AgentRuntime({
      ...runtimeOptions(dir),
      sessions: { ...DEFAULT_SESSIONS, generateTitles: false },
    })

    // Opened with a file and no words: no title and no preview, so the recap the install
    // wrote for it is the only thing left to call it by.
    const session = await runtime.getSession(cli)
    await drain(session.send('', {
      images: [{ type: 'image', mimeType: 'image/png', path: '/tmp/shot.png', name: 'shot.png' }],
    }))
    await runtime.newSession(cli)
    await runtime.flush()

    const entry = (await runtime.listSessions()).find((item) => item.id === session.id)
    expect(entry?.preview).toBe('')
    expect(entry?.label).toBe('ok')
  })

  it('does not redo a recap that is still fresh', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const provider = new StubProvider()
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), provider })

    const first = await runtime.getSession(cli)
    await drain(first.send('hello'))
    await runtime.newSession(cli) // leaves `first`: it gets a recap
    await runtime.flush()
    await runtime.resumeSession(cli, first.id) // leaves the empty new session behind
    await runtime.flush()

    // Back on `first`, whose recap is still newer than its last turn.
    provider.calls = 0
    await runtime.newSession(cli)
    await runtime.flush()

    expect(provider.calls).toBe(0)
  })
})

describe('AgentRuntime model switch', () => {
  it('builds the provider again, so a session open across a switch runs on the new one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const used: string[] = []
    const providerFor = (model: string): Provider => ({
      id: model,
      async *stream(): AsyncGenerator<StreamEvent> {
        used.push(model)
        yield { type: 'text', delta: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const runtime = new AgentRuntime({
      ...runtimeOptions(dir),
      provider: providerFor('deepseek/deepseek-v4-flash'),
      providerFor,
    })

    const session = await runtime.getSession(cli)
    await drain(session.send('first'))
    expect(used).toEqual(['deepseek/deepseek-v4-flash'])

    runtime.setModel('claude-sonnet-4-5')
    await drain(session.send('second'))

    // The session was opened before the switch, and `claude` resolves to the
    // other wire: the turn that follows has to run through the provider the new
    // model chose, not the one it was built with.
    expect(used).toEqual(['deepseek/deepseek-v4-flash', 'claude-sonnet-4-5'])
  })

  it('moves only the default, so the conversation in progress keeps its model', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), model: 'first-model' })

    const started = await runtime.getSession(cli)
    runtime.setDefaultModel('second-model')

    expect(started.model).toBe('first-model')
    expect(runtime.model).toBe('second-model')
    // The scope keeps the session it is bound to; a fresh one is what takes the
    // new model, which is the point of moving the default rather than the lot.
    expect((await runtime.getSession(cli)).model).toBe('first-model')
    expect((await runtime.newSession(cli)).model).toBe('second-model')
  })
})

describe('AgentRuntime provider switch', () => {
  it('moves the open and future sessions onto the new provider and its model', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const used: string[] = []
    const active = { id: 'first' }
    const providerFor = (model: string): Provider => ({
      id: active.id,
      async *stream(): AsyncGenerator<StreamEvent> {
        used.push(`${active.id}:${model}`)
        yield { type: 'text', delta: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const runtime = new AgentRuntime({
      ...runtimeOptions(dir),
      model: 'first-model',
      provider: providerFor('first-model'),
      providerFor,
      providerSwitch: {
        use: (id) => {
          if (id !== 'second') return false
          active.id = 'second'
          return true
        },
        name: (id) => (id === 'second' ? 'Second' : id),
      },
    })

    const session = await runtime.getSession(cli)
    await drain(session.send('one'))
    expect(used).toEqual(['first:first-model'])

    runtime.setProvider('second', 'second-model')
    expect(runtime.provider.id).toBe('second')
    expect(runtime.providerName).toBe('Second')
    expect(runtime.model).toBe('second-model')

    // The session opened before the switch runs its next turn on the new pair.
    await drain(session.send('two'))
    expect(used).toEqual(['first:first-model', 'second:second-model'])
    expect((await runtime.newSession(cli)).model).toBe('second-model')
  })

  it('leaves the conversation in progress when only the default provider moves', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const active = { id: 'first' }
    const runtime = new AgentRuntime({
      ...runtimeOptions(dir),
      model: 'first-model',
      provider: { id: 'first', stream: async function* () {} },
      providerFor: () => ({ id: active.id, stream: async function* () {} }),
      providerSwitch: { use: (id) => { active.id = id; return true }, name: (id) => id },
    })

    const started = await runtime.getSession(cli)
    runtime.setDefaultProvider('second', 'second-model')

    expect(started.model).toBe('first-model')
    expect(runtime.model).toBe('second-model')
    expect((await runtime.newSession(cli)).model).toBe('second-model')
  })

  it('refuses a provider it cannot resolve', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime({
      ...runtimeOptions(dir),
      providerSwitch: { use: () => false, name: (id) => id },
    })
    expect(() => runtime.setProvider('nope')).toThrow(/not configured/)
  })
})

describe('AgentRuntime close', () => {
  it('waits for the facts of a finished turn before closing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const memory = new SqliteMemory({ dir: mkdtempSync(path.join(tmpdir(), 'milo-mem-')) })
    let release: () => void = () => {}
    const extractionGate = new Promise<void>((resolve) => {
      release = resolve
    })
    let call = 0
    const provider: Provider = {
      id: 'gated',
      async *stream(): AsyncGenerator<StreamEvent> {
        call += 1
        // The turn answers first; the extraction of what to keep from it is the
        // call after, and the one held open here.
        if (call > 1) await extractionGate
        yield { type: 'text', delta: call === 1 ? 'ok' : call === 2 ? 'Meu editor e o Neovim.\teu uso o Neovim' : 'KEEP 1' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const runtime = new AgentRuntime({ ...runtimeOptions(dir), provider, memory, derive: true })
    const session = await runtime.getSession(cli)
    await drain(session.send('eu uso o Neovim, e você?'))

    let closed = false
    const closing = runtime.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    // Parked at the extraction: the way out is still waiting on it, because a
    // fact the turn decided to keep must not die with the process.
    expect(closed).toBe(false)

    release()
    await closing

    const notes = await session.memories()
    expect(notes.map((note) => note.text)).toContain('Meu editor e o Neovim.')
  })
})

describe('the sessions list says which one is running', () => {
  it('marks a session a turn holds, and not one that is free', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-rt-'))
    const runtime = new AgentRuntime(runtimeOptions(dir))
    const session = await runtime.getSession(cli)
    await drain(session.send('hello'))

    expect((await runtime.listSessions()).find((entry) => entry.id === session.id)?.running).toBeUndefined()

    // A lease taken by another store over the same directory — the terminal beside
    // the daemon — is what the list reads, so it is true for a turn no in-memory map
    // of the daemon's could see.
    const other = new FileSessionStore({ dir })
    const lease = await other.tryAcquire(session.id)
    expect((await runtime.listSessions()).find((entry) => entry.id === session.id)?.running).toBe(true)

    await lease?.release()
    expect((await runtime.listSessions()).find((entry) => entry.id === session.id)?.running).toBeUndefined()
  })
})

describe('a session that works in a project', () => {
  const where = mkdtempSync(path.join(tmpdir(), 'milo-project-'))
  const placed = (id: string): { ok: true; project: { id: string; name: string; path: string; createdAt: number } } => ({
    ok: true,
    project: { id, name: 'Milo', path: where, createdAt: 1 },
  })

  it('runs the turn in the project folder, and names it in the prompt', async () => {
    const provider = new StubProvider()
    const runtime = new AgentRuntime({
      ...runtimeOptions(mkdtempSync(path.join(tmpdir(), 'milo-rt-'))),
      provider,
      project: placed,
    })

    const session = await runtime.newSession(cli, 'work', { project: 'calm-otter-1' })
    await drain(session.send('hi'))

    expect(provider.lastSystem).toContain(`- Project: Milo (${where})`)
    expect((await runtime.listSessions())[0]?.project).toBe('calm-otter-1')
  })

  it('says the project is gone rather than working somewhere else in silence', async () => {
    const provider = new StubProvider()
    const runtime = new AgentRuntime({
      ...runtimeOptions(mkdtempSync(path.join(tmpdir(), 'milo-rt-'))),
      provider,
      project: (id) => ({ ok: false, id, error: 'the folder of Milo is gone (/gone)' }),
    })

    const session = await runtime.newSession(cli, 'work', { project: 'calm-otter-1' })
    await drain(session.send('hi'))

    expect(provider.lastSystem).toContain('the folder of Milo is gone (/gone)')
  })

  it('leaves a session with no project on the install folder it always had', async () => {
    const provider = new StubProvider()
    const runtime = new AgentRuntime({
      ...runtimeOptions(mkdtempSync(path.join(tmpdir(), 'milo-rt-'))),
      provider,
      project: placed,
    })

    const session = await runtime.getSession(cli)
    await drain(session.send('hi'))

    expect(provider.lastSystem).not.toContain('Project:')
    expect(provider.lastSystem).toContain(`Today:`)
  })

  it("carries the rules of the folder it works in into the prompt", async () => {
    const provider = new StubProvider()
    const folder = mkdtempSync(path.join(tmpdir(), 'milo-rules-'))
    writeFileSync(path.join(folder, 'AGENTS.md'), 'Run `npm test` before you call it done.\n')
    const runtime = new AgentRuntime({
      ...runtimeOptions(mkdtempSync(path.join(tmpdir(), 'milo-rt-'))),
      provider,
      project: (id) => ({ ok: true, project: { id, name: 'Milo', path: folder, createdAt: 1 } }),
      instructions: readProjectInstructions,
    })

    const session = await runtime.newSession(cli, 'work', { project: 'calm-otter-1' })
    await drain(session.send('hi'))

    expect(provider.lastSystem).toContain("## This project's instructions")
    expect(provider.lastSystem).toContain('Run `npm test` before you call it done.')
  })
})

describe('pending memory at the end of a Session', () => {
  it.each(['close', 'reset', 'eviction', 'removal'])('drains the idle batch exactly once on %s', async boundary => {
    const options = runtimeOptions(mkdtempSync(path.join(tmpdir(), 'milo-pending-')))
    const provider = new StubProvider()
    const runtime = new AgentRuntime({ ...options, provider, maxCachedSessions: 1, derive: true })
    const session = await runtime.getSession(cli)
    await drain(session.send('Look through these sections.'))
    await new Promise(resolve => setImmediate(resolve))
    expect(provider.calls).toBe(1)
    if (boundary === 'reset') runtime.reset()
    if (boundary === 'eviction') await runtime.newSession({ gateway: 'cli', chatId: 'other' })
    if (boundary === 'removal') await runtime.removeSession(session.id)
    await runtime.close()
    expect(provider.calls).toBe(2)
    expect(provider.lastSystem).toMatch(/^You read one exchange/)
    await session.settle()
    expect(provider.calls).toBe(2)
  })
})
