import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  buildBotExecutionContext,
  clampMemoryMode,
  prepareBotEnvironmentUpdate,
  resolveBotEnvironment,
} from '../src/core/bot-environment.js'
import { BackgroundTaskRunner, BackgroundTaskStore } from '../src/core/background-tasks.js'
import { BrowserProfiles } from '../src/core/browser-profiles.js'
import { CrewStore, filterPriorReports } from '../src/core/crew.js'
import { searchHistory, type HistoryEntry } from '../src/core/history.js'
import {
  INSTALL_SCOPE,
  SqliteMemory,
  TurnIndex,
  installMemory,
  type MemoryScope,
} from '../src/core/memory/index.js'
import type { ProjectLookup } from '../src/core/projects.js'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import { AgentRuntime } from '../src/core/runtime.js'
import { MemorySessionStore } from '../src/core/sessions/index.js'
import { rememberTool } from '../src/core/tools/remember.js'
import { memoriesTool } from '../src/core/tools/memories.js'
import { recallTool } from '../src/core/tools/recall.js'
import { sessionsTool } from '../src/core/tools/sessions.js'
import { crewTool } from '../src/core/tools/crew.js'
import { botTriggerTool } from '../src/core/tools/bot-trigger.js'
import { searchHistoryTool } from '../src/core/tools/search-history.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import { taskTool } from '../src/core/tools/task.js'
import type { Tool } from '../src/core/tools/types.js'
import { TriggerStore } from '../src/core/triggers/store.js'
import { crewCommandHandlers, handleCommand } from '../src/gateways/commands.js'

const dirs: string[] = []
function tempDir(prefix = 'milo-bot-memory-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const originalHome = process.env.MILO_HOME
afterEach(() => {
  if (originalHome === undefined) delete process.env.MILO_HOME
  else process.env.MILO_HOME = originalHome
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeProvider(
  id: string,
  handler: (req: ChatRequest) => AsyncIterable<StreamEvent> | StreamEvent[],
): Provider {
  return {
    id,
    async *stream(req) {
      const out = handler(req)
      if (Symbol.asyncIterator in out) yield* out
      else for (const ev of out) yield ev
    },
  }
}

function textEvents(text: string): StreamEvent[] {
  return [
    { type: 'text', delta: text },
    { type: 'done', finishReason: 'stop' },
  ]
}

function toolCallEvents(name: string, args: unknown, id = 'call-1'): StreamEvent[] {
  return [
    { type: 'tool-call', id, name, args },
    { type: 'done', finishReason: 'tool_calls' },
  ]
}

function makeDummyTool(name: string): Tool<Record<string, unknown>> {
  return {
    name,
    description: `${name} tool`,
    schema: z.object({}).passthrough(),
    readOnly: true,
    execute: async () => ({ content: `ran ${name}` }),
  }
}

function makeFullRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register(rememberTool)
  registry.register(memoriesTool)
  registry.register(recallTool)
  registry.register(searchHistoryTool)
  registry.register(makeDummyTool('instructions'))
  registry.register(sessionsTool)
  registry.register(makeDummyTool('routine'))
  registry.register(taskTool)
  return registry
}

async function drain<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of iter) out.push(item)
  return out
}

function createHarness(options?: {
  derive?: boolean
  provider?: Provider
  projectLookup?: ProjectLookup
}) {
  const dir = tempDir()
  process.env.MILO_HOME = dir
  const historyDir = join(dir, 'history')
  mkdirSync(historyDir, { recursive: true })
  const rawMemory = new SqliteMemory({ dir: join(dir, 'memory') })
  const turns = new TurnIndex({ dir: historyDir })
  const memory = installMemory(rawMemory, turns)
  const memoryForScope = (scope: MemoryScope, opts?: { includeTurns?: boolean }) =>
    installMemory(rawMemory, opts?.includeTurns === false ? undefined : turns, scope)
  const deleteMemoryScope = (scope: MemoryScope) => rawMemory.deleteScope(scope)
  const crew = new CrewStore(join(dir, 'crew.json'))
  const triggers = new TriggerStore(join(dir, 'triggers.json'))
  const backgroundTasks = new BackgroundTaskStore(join(dir, 'bg-tasks.json'))
  const recordedHistory: HistoryEntry[] = []
  const history = {
    append(entries: HistoryEntry[]) {
      recordedHistory.push(...entries)
      const day = new Date().toISOString().slice(0, 10)
      const file = join(historyDir, `${day}.jsonl`)
      const lines = entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')
      writeFileSync(file, lines, { flag: 'a' })
    },
  }
  const provider =
    options?.provider ??
    makeProvider('mock', () => textEvents('ok'))

  const store = new MemorySessionStore()
  const runtime = new AgentRuntime({
    provider,
    model: 'mock-model',
    system: 'Test system prompt.',
    registry: makeFullRegistry(),
    memory,
    memoryForScope,
    deleteMemoryScope,
    cwd: dir,
    project: options?.projectLookup,
    browserProfiles: new BrowserProfiles(
      { chromePath: '/bin/false', profileDir: join(dir, 'browser', 'default'), headless: true, cdpUrl: null },
      join(dir, 'browser', 'accounts'),
    ),
    derive: options?.derive ?? false,
    store,
    history,
    crew,
    triggers,
    backgroundTasks,
  })

  return {
    dir,
    historyDir,
    rawMemory,
    turns,
    memory,
    memoryForScope,
    crew,
    triggers,
    backgroundTasks,
    recordedHistory,
    store,
    runtime,
  }
}

describe('Phase 2 bot memory isolation', () => {
  it('validates memory mode through prepareBotEnvironmentUpdate and /crew env', async () => {
    const valid = prepareBotEnvironmentUpdate(undefined, { memory: 'private' })
    expect(valid).toEqual({ ok: true, value: { memory: 'private' } })

    const cleared = prepareBotEnvironmentUpdate({ memory: 'private' }, { memory: null })
    expect(cleared).toEqual({ ok: true, value: null })

    const invalid = prepareBotEnvironmentUpdate(undefined, { memory: 'secret' })
    expect(invalid.ok).toBe(false)

    const h = createHarness()
    const bot = await h.crew.create({ name: 'Vault', handle: 'vault' })
    const handlers = crewCommandHandlers(h.runtime)
    const setRes = await handleCommand(`/crew env ${bot.id} memory=private`, handlers)
    expect(setRes.reply).toContain('Updated environment')
    expect(h.crew.get(bot.id)?.environment?.memory).toBe('private')

    const showRes = await handleCommand(`/crew env ${bot.id}`, handlers)
    expect(showRes.reply).toContain('memory: private')

    const badRes = await handleCommand(`/crew env ${bot.id} memory=bogus`, handlers)
    expect(badRes.reply).toContain('Invalid memory')
    expect(badRes.reply).toContain('shared, private, off')

    const clearRes = await handleCommand(`/crew env ${bot.id} memory=none`, handlers)
    expect(clearRes.reply).toContain('Updated environment')
    expect(h.crew.get(bot.id)?.environment?.memory).toBeUndefined()
    h.turns.close()
    h.rawMemory.close()
  })

  it('keeps private bot facts isolated from shared Milo and other private bots', async () => {
    const seenPrompts: string[] = []
    let mode: 'remember' | 'derive' | 'plain' = 'plain'
    let rememberFact = ''
    let derivedFact = ''
    const provider = makeProvider('mock', (req) => {
      if (req.system?.includes('For each accepted item write KEEP')) {
        return textEvents('KEEP 1 semantic')
      }
      if (req.system?.includes('write down what is worth remembering')) {
        return textEvents(
          derivedFact
            ? `${derivedFact}\tI track quarterly revenue metrics every Monday morning.`
            : 'NONE',
        )
      }
      seenPrompts.push([req.system, req.systemDynamic].filter(Boolean).join('\n'))
      const hasToolResult = req.messages.some((m) => m.role === 'tool')
      if (mode === 'remember' && !hasToolResult) {
        return toolCallEvents('remember', { facts: [rememberFact] })
      }
      return textEvents('Acknowledged.')
    })

    const h = createHarness({ derive: true, provider })
    const botA = await h.crew.create({ name: 'Alpha', handle: 'alpha', environment: { memory: 'private' } })
    const botB = await h.crew.create({ name: 'Beta', handle: 'beta', environment: { memory: 'private' } })

    // 1. Alpha saves via remember tool
    mode = 'remember'
    rememberFact = 'Alpha prefers cobalt blue dashboards.'
    const sessionA = await h.runtime.newSession({ gateway: 'web', chatId: 'a' }, 'Alpha', { botId: botA.id })
    await drain(sessionA.send('Remember that Alpha prefers cobalt blue dashboards.'))
    await sessionA.settle()

    // 2. Alpha saves via automatic derivation
    mode = 'plain'
    derivedFact = 'Alpha tracks quarterly revenue metrics on Mondays.'
    await drain(sessionA.send('I track quarterly revenue metrics every Monday morning.'))
    await sessionA.settle()

    const alphaNotes = await h.rawMemory.list({ gateway: 'bot', chatId: botA.id })
    expect(alphaNotes.some((n) => n.text.includes('cobalt blue'))).toBe(true)
    expect(alphaNotes.some((n) => n.text.includes('quarterly revenue'))).toBe(true)

    // 3. Shared Milo and Beta must not see Alpha's notes in recall
    derivedFact = ''
    seenPrompts.length = 0
    const sharedSession = await h.runtime.newSession({ gateway: 'web', chatId: 'shared' })
    await drain(sharedSession.send('What color dashboards and revenue metrics?'))
    expect(seenPrompts.join('\n')).not.toContain('cobalt blue')
    expect(seenPrompts.join('\n')).not.toContain('quarterly revenue')

    seenPrompts.length = 0
    const sessionB = await h.runtime.newSession({ gateway: 'web', chatId: 'b' }, 'Beta', { botId: botB.id })
    await drain(sessionB.send('What color dashboards and revenue metrics?'))
    expect(seenPrompts.join('\n')).not.toContain('cobalt blue')
    expect(seenPrompts.join('\n')).not.toContain('quarterly revenue')

    // 4. Alpha itself recalls its own private notes
    seenPrompts.length = 0
    await drain(sessionA.send('What color dashboards do I prefer?'))
    expect(seenPrompts.join('\n')).toContain('cobalt blue')

    // 5. Private bot prompt does not include global TurnIndex facts
    await drain(sharedSession.send('My secret shared codeword is pine-apple-99.'))
    seenPrompts.length = 0
    await drain(sessionA.send('What is the pine-apple-99 codeword?'))
    expect(seenPrompts.join('\n')).not.toContain('pine-apple-99')

    h.turns.close()
    h.rawMemory.close()
  })

  it('stamps privateMemory on private and off bot turns so TurnIndex and search_history exclude them', async () => {
    const h = createHarness()
    const privateBot = await h.crew.create({ name: 'Private', handle: 'priv', environment: { memory: 'private' } })
    const offBot = await h.crew.create({ name: 'Off', handle: 'offbot', environment: { memory: 'off' } })

    const sPriv = await h.runtime.newSession({ gateway: 'web', chatId: 'p1' }, 'Priv', { botId: privateBot.id })
    await drain(sPriv.send('Top secret zebra-obsidian-42 token note.'))

    const sOff = await h.runtime.newSession({ gateway: 'web', chatId: 'o1' }, 'Off', { botId: offBot.id })
    await drain(sOff.send('Ephemeral quartz-falcon-77 discussion.'))

    // TurnIndex skips privateMemory entries
    const turnHitsPriv = await h.turns.recall(INSTALL_SCOPE, 'zebra-obsidian-42')
    const turnHitsOff = await h.turns.recall(INSTALL_SCOPE, 'quartz-falcon-77')
    expect(turnHitsPriv).toHaveLength(0)
    expect(turnHitsOff).toHaveLength(0)

    // searchHistory (default includePrivate: false) skips them too
    expect(searchHistory('zebra-obsidian-42', { dir: h.historyDir })).toHaveLength(0)
    expect(searchHistory('quartz-falcon-77', { dir: h.historyDir })).toHaveLength(0)

    // search_history tool skips them
    const toolRes = await searchHistoryTool.execute({ query: 'zebra-obsidian-42' }, {
      cwd: h.dir,
      signal: new AbortController().signal,
    })
    expect(toolRes.content).toContain('Nothing in the history matches')

    // All recorded entries for both turns carry privateMemory: true
    expect(h.recordedHistory.some((e) => e.text?.includes('zebra-obsidian-42') && e.privateMemory === true)).toBe(true)
    expect(h.recordedHistory.some((e) => e.text?.includes('quartz-falcon-77') && e.privateMemory === true)).toBe(true)

    h.turns.close()
    h.rawMemory.close()
  })

  it('enforces memory: off by withholding tools, skipping recall, and saving zero derived facts', async () => {
    let deriveCalled = false
    const seenPrompts: string[] = []
    const provider = makeProvider('mock', (req) => {
      if (req.system?.includes('For each accepted item write KEEP') || req.system?.includes('write down what is worth remembering')) {
        deriveCalled = true
        return textEvents('NONE')
      }
      seenPrompts.push([req.system, req.systemDynamic].filter(Boolean).join('\n'))
      return textEvents('No memory here.')
    })

    const h = createHarness({ derive: true, provider })
    await h.rawMemory.remember(INSTALL_SCOPE, [{ text: 'Shared fact about crimson orchids.' }])
    const offBot = await h.crew.create({ name: 'Ghost', handle: 'ghost', environment: { memory: 'off' } })

    const resolved = h.runtime.resolveBotRuntimeEnvironment({ bot: offBot })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    const ctx = buildBotExecutionContext({
      baseRegistry: h.runtime.registry,
      resolved: resolved.value,
    })
    for (const forbidden of ['remember', 'memories', 'recall', 'search_history', 'instructions']) {
      expect(ctx.registry.has(forbidden)).toBe(false)
    }

    const session = await h.runtime.newSession({ gateway: 'web', chatId: 'ghost-chat' }, 'Ghost', { botId: offBot.id })
    await drain(session.send('Tell me about crimson orchids. I live in Reykjavik.'))
    await session.settle()

    expect(seenPrompts.join('\n')).not.toContain('crimson orchids')
    expect(deriveCalled).toBe(false)
    expect(await h.rawMemory.list({ gateway: 'bot', chatId: offBot.id })).toHaveLength(0)

    h.turns.close()
    h.rawMemory.close()
  })

  it('propagates maxMemoryMode privacy ceiling through sync and background task delegation', async () => {
    expect(clampMemoryMode('shared', 'private')).toBe('private')
    expect(clampMemoryMode('shared', 'off')).toBe('off')
    expect(clampMemoryMode('private', 'off')).toBe('off')
    expect(clampMemoryMode('off', 'private')).toBe('off')

    const h = createHarness()
    const sharedChild = await h.crew.create({ name: 'SharedChild', handle: 'sharedchild', environment: { memory: 'shared' } })
    const privateParent = await h.crew.create({ name: 'PrivateParent', handle: 'privparent', environment: { memory: 'private' } })

    // Resolver ceiling prevents widening from private/off to shared
    const resolvedFromPrivate = resolveBotEnvironment({
      bot: sharedChild,
      runtime: { provider: h.runtime.provider, model: 'mock-model', cwd: h.dir },
      ceilings: { maxMemoryMode: 'private' },
    })
    expect(resolvedFromPrivate.ok).toBe(true)
    if (resolvedFromPrivate.ok) expect(resolvedFromPrivate.value.memory).toBe('private')

    const resolvedFromOff = resolveBotEnvironment({
      bot: sharedChild,
      runtime: { provider: h.runtime.provider, model: 'mock-model', cwd: h.dir },
      ceilings: { maxMemoryMode: 'off' },
    })
    expect(resolvedFromOff.ok).toBe(true)
    if (resolvedFromOff.ok) expect(resolvedFromOff.value.memory).toBe('off')

    // Enqueue a background task via a private parent turn and verify maxMemoryMode is persisted
    const queuedTask = await h.backgroundTasks.enqueue({
      name: 'ChildTask',
      description: 'Run child task',
      prompt: 'Save a note.',
      botId: sharedChild.id,
      allow: [],
      maxMemoryMode: 'private',
      target: { gateway: 'none' },
      originSessionId: 'origin-1',
    })
    expect(queuedTask.maxMemoryMode).toBe('private')

    const delivered: string[] = []
    const runner = new BackgroundTaskRunner({
      store: h.backgroundTasks,
      runtime: h.runtime,
      deliver: async (_task, msg) => { delivered.push(msg.text ?? '') },
      log: () => undefined,
    })
    await runner.start()
    await runner.settle()
    runner.stop()

    const finished = h.backgroundTasks.get(queuedTask.id)
    expect(finished?.state).toBe('completed')
    expect(privateParent.environment?.memory).toBe('private')

    h.turns.close()
    h.rawMemory.close()
  })

  it('deletes bot memory on removeCrewBot, keeps browser profile, and discards in-flight extraction after removal', async () => {
    let releaseDerive!: () => void
    const deriveGate = new Promise<void>((resolve) => {
      releaseDerive = resolve
    })
    let deriveStarted!: () => void
    const deriveStartedPromise = new Promise<void>((resolve) => {
      deriveStarted = resolve
    })

    const provider = makeProvider('mock', async function* (req) {
      if (req.system?.includes('write down what is worth remembering')) {
        deriveStarted()
        await deriveGate
        yield {
          type: 'text',
          delta: 'Post-deletion ghost fact.\tTrigger extraction then delete me.',
        }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      if (req.system?.includes('For each accepted item write KEEP')) {
        yield { type: 'text', delta: 'KEEP 1 semantic' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text', delta: 'Done.' }
      yield { type: 'done', finishReason: 'stop' }
    })

    const h = createHarness({ derive: true, provider })
    const profileDir = join(h.dir, 'browser', 'accounts', 'work-profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'marker.txt'), 'keep-me')

    const bot = await h.crew.create({
      name: 'TempBot',
      handle: 'tempbot',
      environment: { memory: 'private', browserProfile: 'work-profile' },
    })
    const botScope: MemoryScope = { gateway: 'bot', chatId: bot.id }
    await h.rawMemory.remember(botScope, [{ text: 'Stored private note to delete.' }])
    await h.triggers.create({
      botId: bot.id,
      name: 'Temp Trigger',
      source: { kind: 'webhook' },
      prompt: 'Check.',
      allow: [],
      target: { gateway: 'none' },
    })

    const session = await h.runtime.newSession({ gateway: 'web', chatId: 'temp-chat' }, 'Temp', { botId: bot.id })
    await drain(session.send('Trigger extraction then delete me.'))
    // Start extraction without waiting for completion
    const settling = session.settle()
    await deriveStartedPromise

    // Remove bot while extraction is in flight
    const removed = await h.runtime.removeCrewBot(bot.id)
    expect(removed.deletedMemories).toBe(1)
    expect(removed.retainedBrowserProfile).toBe('work-profile')
    expect(existsSync(join(profileDir, 'marker.txt'))).toBe(true)
    expect(h.triggers.list({ botId: bot.id })).toHaveLength(0)

    // Let in-flight extraction finish — it must NOT recreate bot:<id> rows
    releaseDerive()
    await settling
    expect(await h.rawMemory.list(botScope)).toHaveLength(0)

    h.turns.close()
    h.rawMemory.close()
  })

  it('uses the bot project incarnation for memory on folderless sessions', async () => {
    const seenPrompts: string[] = []
    const provider = makeProvider('mock', (req) => {
      seenPrompts.push([req.system, req.systemDynamic].filter(Boolean).join('\n'))
      return textEvents('Project noted.')
    })

    const projDir = tempDir('milo-proj-')
    const projectLookup: ProjectLookup = (id) =>
      id === 'proj-alpha'
        ? { ok: true, project: { id: 'proj-alpha', name: 'Alpha', path: projDir, incarnation: 'inc-alpha-1', createdAt: 1 } }
        : { ok: false, id, error: `Unknown project ${id}` }

    const h = createHarness({ provider, projectLookup })
    const bot = await h.crew.create({
      name: 'ProjBot',
      handle: 'projbot',
      environment: { memory: 'private', project: 'proj-alpha' },
    })
    const botScope: MemoryScope = { gateway: 'bot', chatId: bot.id }
    await h.rawMemory.remember(botScope, [
      { text: 'Project alpha deploy tool is systemd.', projectId: 'inc-alpha-1', category: 'procedural' },
      { text: 'Project beta deploy tool is docker.', projectId: 'inc-beta-2', category: 'procedural' },
    ])

    // Folderless session (no project on session) bound to bot with environment.project
    const session = await h.runtime.newSession({ gateway: 'web', chatId: 'folderless' }, 'Proj', { botId: bot.id })
    await drain(session.send('How does this project deploy?'))

    const combined = seenPrompts.join('\n')
    expect(combined).toContain('systemd')
    expect(combined).not.toContain('docker')

    h.turns.close()
    h.rawMemory.close()
  })

  it('never merges bot:* scopes into INSTALL_SCOPE during legacy unification migration', async () => {
    const dir = tempDir('milo-unify-')
    const dbPath = join(dir, 'memory.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      create table memories (
        id integer primary key,
        uid text not null unique,
        scope text not null,
        text text not null,
        tags text not null default '[]',
        created_at integer not null,
        hash text not null
      );
      create unique index memories_scope_hash on memories(scope, hash);
      create virtual table memories_fts using fts5(
        text,
        content='memories',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );
      create trigger memories_ai after insert on memories begin
        insert into memories_fts(rowid, text) values (new.id, new.text);
      end;
      create table meta (key text primary key, value text not null);
    `)
    db.prepare(
      'insert into memories (uid, scope, text, tags, created_at, hash) values (?, ?, ?, ?, ?, ?)',
    ).run('uid-legacy', 'cli:main', 'Legacy shared preference.', '[]', 1000, 'hash-shared')
    db.prepare(
      'insert into memories (uid, scope, text, tags, created_at, hash) values (?, ?, ?, ?, ?, ?)',
    ).run('uid-bot', 'bot:private-bot-1', 'Bot private secret.', '[]', 1001, 'hash-shared')
    db.close()

    const mem = new SqliteMemory({ dir })
    const sharedNotes = await mem.list(INSTALL_SCOPE)
    const botNotes = await mem.list({ gateway: 'bot', chatId: 'private-bot-1' })

    expect(sharedNotes.map((n) => n.text)).toEqual(['Legacy shared preference.'])
    expect(botNotes.map((n) => n.text)).toEqual(['Bot private secret.'])
    mem.close()
  })

  it('closes recall and sessions isolation between shared Milo and private/off bots (C1)', async () => {
    const seenToolNames: Record<string, string[]> = {}
    const provider = makeProvider('mock', (req) => {
      const prompt = req.messages.map((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text).join(' ')).join('\n')
      if (prompt.includes('check-private')) seenToolNames.private = (req.tools ?? []).map((t) => t.name)
      if (prompt.includes('check-off')) seenToolNames.off = (req.tools ?? []).map((t) => t.name)
      if (prompt.includes('check-shared')) seenToolNames.shared = (req.tools ?? []).map((t) => t.name)
      return textEvents('ok')
    })
    const h = createHarness({ provider })
    const privateBot = await h.crew.create({
      name: 'SecretBot',
      handle: 'secretbot',
      environment: { memory: 'private' },
    })
    const offBot = await h.crew.create({
      name: 'EphemeralBot',
      handle: 'ephemeralbot',
      environment: { memory: 'off' },
    })

    const sharedSession = await h.runtime.newSession({ gateway: 'web', chatId: 's1' }, 'SharedAlpha')
    await drain(sharedSession.send('check-shared launch code banana'))

    const privateSession = await h.runtime.newSession({ gateway: 'web', chatId: 'p1' }, 'PrivateBravo', { botId: privateBot.id })
    await drain(privateSession.send('check-private launch code cobalt'))

    const offSession = await h.runtime.newSession({ gateway: 'web', chatId: 'o1' }, 'OffCharlie', { botId: offBot.id })
    await drain(offSession.send('check-off launch code crimson'))

    // Restricted bots do not receive recall, sessions, or routine tools
    expect(seenToolNames.private).not.toContain('recall')
    expect(seenToolNames.private).not.toContain('sessions')
    expect(seenToolNames.private).not.toContain('routine')
    expect(seenToolNames.off).not.toContain('recall')
    expect(seenToolNames.off).not.toContain('sessions')
    expect(seenToolNames.off).not.toContain('routine')

    // Shared Milo keeps recall/sessions/routine tools
    expect(seenToolNames.shared).toContain('recall')
    expect(seenToolNames.shared).toContain('sessions')
    expect(seenToolNames.shared).toContain('routine')

    // Shared Milo recallSessions cannot see private/off bot titles or previews
    const recalled = await sharedSession.recallSessions('launch code', { limit: 10 })
    const recalledIds = recalled.map((s) => s.id)
    expect(recalledIds).toContain(sharedSession.id)
    expect(recalledIds).not.toContain(privateSession.id)
    expect(recalledIds).not.toContain(offSession.id)

    // Model-facing sessionAdmin.list() hides private/off sessions while human listSessions() keeps them
    const humanIds = (await h.runtime.listSessions()).map((s) => s.id)
    expect(humanIds).toContain(privateSession.id)
    expect(humanIds).toContain(offSession.id)

    let modelSessionIds: string[] = []
    let listedToolOutput = ''
    const inspectProvider = makeProvider('mock', (req) => {
      const hasListRequest = req.messages.some((m) =>
        m.role === 'user' && m.content.some((c) => c.type === 'text' && c.text.includes('list sessions')),
      )
      if (!hasListRequest) return textEvents('ok')
      const toolMsg = req.messages.find((m) => m.role === 'tool')
      if (!toolMsg) {
        return toolCallEvents('sessions', { action: 'list' })
      }
      listedToolOutput = toolMsg.content.map((c) => ('content' in c ? String(c.content) : '')).join('\n')
      modelSessionIds = [...listedToolOutput.matchAll(/\b[a-z]+-[a-z]+-\d+\b/g)].map((m) => m[0])
      return textEvents('listed')
    })
    const dir = tempDir('milo-c1-admin-')
    process.env.MILO_HOME = dir
    const h2 = createHarness({ provider: inspectProvider })
    const priv2 = await h2.crew.create({ name: 'Priv', handle: 'priv', environment: { memory: 'private' } })
    const sh2 = await h2.runtime.newSession({ gateway: 'web', chatId: 'sh2' }, 'VisibleShared')
    await drain(sh2.send('visible topic'))
    const ps2 = await h2.runtime.newSession({ gateway: 'web', chatId: 'ps2' }, 'HiddenPrivate', { botId: priv2.id })
    await drain(ps2.send('hidden secret'))
    const sh2Check = await h2.runtime.newSession({ gateway: 'web', chatId: 'sh2b' }, 'CheckAdmin')
    await drain(sh2Check.send('list sessions'))
    expect(modelSessionIds).toContain(sh2.id)
    expect(modelSessionIds).not.toContain(ps2.id)

    h2.turns.close()
    h2.rawMemory.close()
    h.turns.close()
    h.rawMemory.close()
  })

  it('rejects mixed private/off and shared @mentions in one turn (C2)', async () => {
    let calls = 0
    const provider = makeProvider('mock', () => {
      calls += 1
      return textEvents('should not run')
    })
    const h = createHarness({ derive: true, provider })
    await h.crew.create({ name: 'Priv', handle: 'priv', environment: { memory: 'private' } })
    await h.crew.create({ name: 'Shared', handle: 'shared', environment: { memory: 'shared' } })

    const session = await h.runtime.newSession({ gateway: 'web', chatId: 'mixed' }, 'Mixed')
    const events = await drain(session.send('@priv @shared remember my secret key is 42'))
    await session.settle()

    const errorEvent = events.find((e) => e.type === 'error')
    expect(errorEvent).toBeTruthy()
    expect(errorEvent && 'message' in errorEvent ? errorEvent.message : '').toContain('Cannot mix private or memory-off bots')
    expect(calls).toBe(0)
    expect(await h.rawMemory.list(INSTALL_SCOPE)).toHaveLength(0)

    h.turns.close()
    h.rawMemory.close()
  })

  it('scopes prior assignment reports by memory mode so private clamped runs do not leak to shared runs (H2)', async () => {
    const prompts: string[] = []
    let step = 0
    const provider = makeProvider('mock', (req) => {
      step += 1
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
      const text = lastUser?.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') ?? ''
      prompts.push(text)
      if (step === 1) {
        return toolCallEvents('task', { description: 'first', prompt: 'run first', botId: sharedBotId })
      }
      if (step === 2) return textEvents('CLAMPED_PRIVATE_REPORT_SECRET')
      if (step === 3) return textEvents('private done')
      if (step === 4) {
        return toolCallEvents('task', { description: 'second', prompt: 'run second', botId: sharedBotId })
      }
      if (step === 5) return textEvents('SHARED_REPORT')
      return textEvents('shared done')
    })

    const h = createHarness({ provider })
    const sharedBot = await h.crew.create({ name: 'Helper', handle: 'helper', environment: { memory: 'shared' } })
    const sharedBotId = sharedBot.id

    // First session is clamped to private memory
    const privSession = await h.runtime.newSession({ gateway: 'web', chatId: 'h2-priv' }, 'Priv', { maxMemoryMode: 'private' })
    await drain(privSession.send('delegate privately'))

    // Second session is shared — must NOT receive the clamped private report
    const sharedSession = await h.runtime.newSession({ gateway: 'web', chatId: 'h2-shared' }, 'Shared')
    await drain(sharedSession.send('delegate shared'))

    const secondSubPrompt = prompts.find((p) => p.includes('run second')) ?? ''
    expect(secondSubPrompt).not.toContain('CLAMPED_PRIVATE_REPORT_SECRET')

    // Verify off mode injects no prior reports at all
    const offPrompts: string[] = []
    let offStep = 0
    const offProvider = makeProvider('mock', (req) => {
      offStep += 1
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
      offPrompts.push(lastUser?.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') ?? '')
      if (offStep === 1) return toolCallEvents('task', { description: 'offrun', prompt: 'off task', botId: offBotId })
      return textEvents('off done')
    })
    const hOff = createHarness({ provider: offProvider })
    const offBot = await hOff.crew.create({ name: 'OffHelper', handle: 'offhelper', environment: { memory: 'shared' } })
    const offBotId = offBot.id
    const started = await hOff.crew.start({ name: 'OffHelper', mission: 'old', model: 'm', sessionId: 's', botId: offBotId, memoryMode: 'shared' })
    await hOff.crew.finish(offBotId, started.assignment.id, 'completed', 'OLD_SHARED_REPORT')

    const offSession = await hOff.runtime.newSession({ gateway: 'web', chatId: 'h2-off' }, 'Off', { maxMemoryMode: 'off' })
    await drain(offSession.send('delegate off'))
    expect(offPrompts.find((p) => p.includes('off task')) ?? '').not.toContain('OLD_SHARED_REPORT')

    hOff.turns.close()
    hOff.rawMemory.close()
    h.turns.close()
    h.rawMemory.close()
  })

  it('fails explicitly when private bot memory has no memoryForScope factory (H4)', async () => {
    const dir = tempDir('milo-h4-')
    process.env.MILO_HOME = dir
    const rawMemory = new SqliteMemory({ dir: join(dir, 'memory') })
    const crew = new CrewStore(join(dir, 'crew.json'))
    const privBot = await crew.create({ name: 'Priv', handle: 'priv', environment: { memory: 'private' } })
    const runtime = new AgentRuntime({
      provider: makeProvider('mock', () => textEvents('should not fall back')),
      model: 'mock-model',
      system: 'test',
      registry: makeFullRegistry(),
      memory: rawMemory,
      // Deliberately omit memoryForScope
      cwd: dir,
      store: new MemorySessionStore(),
      crew,
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'h4' }, 'NoFactory', { botId: privBot.id })
    const events = await drain(session.send('remember secret'))
    const errorEvent = events.find((e) => e.type === 'error')
    expect(errorEvent).toBeTruthy()
    expect(errorEvent && 'message' in errorEvent ? errorEvent.message : '').toContain('requires scoped memory support')
    expect(await rawMemory.list(INSTALL_SCOPE)).toHaveLength(0)

    rawMemory.close()
  })

  it('enforces SQLite tombstones and retryable removeCrewBot ordering (H5)', async () => {
    const dir = tempDir('milo-h5-')
    const mem = new SqliteMemory({ dir: join(dir, 'memory') })
    const scope: MemoryScope = { gateway: 'bot', chatId: 'tomb-bot' }
    await mem.remember(scope, [{ text: 'Secret note before delete.' }])
    expect(await mem.deleteScope(scope)).toBe(1)

    // Direct write after deleteScope must be blocked by tombstone
    await mem.remember(scope, [{ text: 'Late write after delete.' }])
    expect(await mem.list(scope)).toHaveLength(0)
    mem.close()

    // Retryable removal: if deleteMemoryScope throws, bot stays in Crew so retry finishes cleanly
    let failOnce = true
    const dir2 = tempDir('milo-h5-retry-')
    process.env.MILO_HOME = dir2
    const rawMemory2 = new SqliteMemory({ dir: join(dir2, 'memory') })
    const crew2 = new CrewStore(join(dir2, 'crew.json'))
    const triggers2 = new TriggerStore(join(dir2, 'triggers.json'))
    const bot = await crew2.create({ name: 'RetryBot', handle: 'retrybot', environment: { memory: 'private' } })
    await rawMemory2.remember({ gateway: 'bot', chatId: bot.id }, [{ text: 'Keep until cleanup succeeds.' }])
    const runtime2 = new AgentRuntime({
      provider: makeProvider('mock', () => textEvents('ok')),
      model: 'mock-model',
      system: 'test',
      registry: makeFullRegistry(),
      memory: rawMemory2,
      memoryForScope: (s) => installMemory(rawMemory2, undefined, s),
      deleteMemoryScope: async (s) => {
        if (failOnce) {
          failOnce = false
          throw new Error('disk temporarily busy')
        }
        return rawMemory2.deleteScope(s)
      },
      cwd: dir2,
      store: new MemorySessionStore(),
      crew: crew2,
      triggers: triggers2,
    })

    await expect(runtime2.removeCrewBot(bot.id)).rejects.toThrow('disk temporarily busy')
    expect(crew2.get(bot.id)).toBeDefined()

    const removed = await runtime2.removeCrewBot(bot.id)
    expect(removed.deletedMemories).toBe(1)
    expect(crew2.get(bot.id)).toBeUndefined()
    rawMemory2.close()
  })

  it('scopes ephemeral sync and background task children spawned by a private parent (H5)', async () => {
    let step = 0
    const provider = makeProvider('mock', () => {
      step += 1
      if (step === 1) {
        // Ephemeral anonymous child (no botId)
        return toolCallEvents('task', { description: 'ephem', prompt: 'save child note' }, 'call-e1')
      }
      if (step === 2) {
        return toolCallEvents('remember', { facts: ['Ephemeral child fact.'] }, 'call-e2')
      }
      if (step === 3) {
        return textEvents('child saved')
      }
      if (step === 4) {
        // Background child
        return toolCallEvents('task', { description: 'bg', prompt: 'bg run', background: true }, 'call-bg')
      }
      return textEvents('parent done')
    })

    const h = createHarness({ provider })
    const privBot = await h.crew.create({ name: 'PrivParent', handle: 'privparent', environment: { memory: 'private' } })
    const bgStore = new BackgroundTaskStore(join(h.dir, 'bg-tasks.json'))
    const runtimeWithBg = new AgentRuntime({
      provider,
      model: 'mock-model',
      system: 'test',
      registry: makeFullRegistry(),
      memory: h.memory,
      memoryForScope: h.memoryForScope,
      deleteMemoryScope: (s) => h.rawMemory.deleteScope(s),
      cwd: h.dir,
      store: new MemorySessionStore(),
      crew: h.crew,
      triggers: h.triggers,
      backgroundTasks: bgStore,
      history: { append: () => {} },
    })

    const session = await runtimeWithBg.newSession({ gateway: 'web', chatId: 'h5-parent' }, 'Parent', { botId: privBot.id })
    await drain(session.send('spawn children'))

    // Verify background task inherited private ceiling
    const queued = bgStore.list()
    expect(queued).toHaveLength(1)
    expect(queued[0]!.maxMemoryMode).toBe('private')

    // Verify ephemeral child never wrote to INSTALL_SCOPE
    expect(await h.rawMemory.list(INSTALL_SCOPE)).toHaveLength(0)

    h.turns.close()
    h.rawMemory.close()
  })

  it('scopes /memory operations on direct private bot sessions and refuses crew remove without cleanup (M1/M2)', async () => {
    const h = createHarness()
    const privBot = await h.crew.create({ name: 'MemBot', handle: 'membot', environment: { memory: 'private' } })
    const botScope: MemoryScope = { gateway: 'bot', chatId: privBot.id }
    await h.rawMemory.remember(INSTALL_SCOPE, [{ text: 'Shared note stays untouched.' }])
    await h.rawMemory.remember(botScope, [{ text: 'Bot private note original.' }])

    const sharedNotes = await h.rawMemory.list(INSTALL_SCOPE)
    const botNotes = await h.rawMemory.list(botScope)
    const sharedId = sharedNotes[0]!.id
    const botIdNote = botNotes[0]!.id

    const session = await h.runtime.newSession({ gateway: 'web', chatId: 'm2' }, 'Direct', { botId: privBot.id })
    expect((await session.memories()).map((n) => n.text)).toEqual(['Bot private note original.'])

    // Cannot update or forget shared note from private bot session
    expect((await session.updateMemory(sharedId, 'tampered')).ok).toBe(false)
    expect(await session.forget(sharedId)).toBe(false)
    expect((await h.rawMemory.list(INSTALL_SCOPE)).map((n) => n.text)).toEqual(['Shared note stays untouched.'])

    // Can update and forget own private note
    expect((await session.updateMemory(botIdNote, 'Bot private note updated.')).ok).toBe(true)
    expect((await session.memories()).map((n) => n.text)).toEqual(['Bot private note updated.'])
    expect(await session.forget(botIdNote)).toBe(true)
    expect(await session.memories()).toHaveLength(0)

    // M1: crewTool remove without removeCrewBot fails explicitly without deleting bot
    const res = await crewTool.execute(
      { action: 'remove', id: privBot.id },
      { cwd: h.dir, signal: new AbortController().signal, crew: h.crew },
    )
    expect(res.isError).toBe(true)
    expect(res.content).toContain('not supported')
    expect(h.crew.get(privBot.id)).toBeDefined()

    h.turns.close()
    h.rawMemory.close()
  })

  it('indexes normal shared turns while excluding private/off history entries (positive control)', async () => {
    const h = createHarness()
    const sharedBot = await h.crew.create({ name: 'Pub', handle: 'pub', environment: { memory: 'shared' } })
    const privBot = await h.crew.create({ name: 'Priv', handle: 'priv', environment: { memory: 'private' } })

    const pubSession = await h.runtime.newSession({ gateway: 'web', chatId: 'pub-1' }, 'Public', { botId: sharedBot.id })
    await drain(pubSession.send('searchable public keyword avocado'))

    const privSession = await h.runtime.newSession({ gateway: 'web', chatId: 'priv-1' }, 'Private', { botId: privBot.id })
    await drain(privSession.send('secret private keyword kumquat'))

    expect(searchHistory('avocado', { dir: join(h.dir, 'history') }).length).toBeGreaterThan(0)
    expect(searchHistory('kumquat', { dir: join(h.dir, 'history') })).toHaveLength(0)

    h.turns.close()
    h.rawMemory.close()
  })

  it('redacts private/off reports in crew and bot_trigger tools and isolates cross-mode prior reports both ways', async () => {
    const h = createHarness()
    const privBot = await h.crew.create({ name: 'SecretBot', handle: 'secretbot', environment: { memory: 'private' } })
    const sharedBot = await h.crew.create({ name: 'OpenBot', handle: 'openbot', environment: { memory: 'shared' } })
    const started = await h.crew.start({
      name: privBot.name,
      mission: 'Confidential mission details',
      model: 'm',
      sessionId: 's-1',
      botId: privBot.id,
      memoryMode: 'private',
      memoryOwnerId: privBot.id,
    })
    await h.crew.finish(privBot.id, started.assignment.id, 'completed', 'Top secret report payload')

    const listRes = await crewTool.execute({ action: 'list' }, { cwd: h.dir, signal: new AbortController().signal, crew: h.crew })
    expect(listRes.isError).toBeUndefined()
    expect(listRes.content).not.toContain('Confidential mission details')
    expect(listRes.content).not.toContain('Top secret report payload')

    const showRes = await crewTool.execute({ action: 'show', id: privBot.id }, { cwd: h.dir, signal: new AbortController().signal, crew: h.crew })
    expect(showRes.content).not.toContain('Top secret report payload')

    const triggers = new TriggerStore(join(h.dir, 'triggers.json'))
    const created = await triggers.create({
      botId: privBot.id,
      name: 'Private poll',
      source: { kind: 'schedule', when: { kind: 'every', minutes: 15 } },
      target: { gateway: 'none' },
      allow: [],
    })
    const claimed = await triggers.claimRun(created.trigger.id, {
      eventKey: 'ev-1',
      eventSummary: 'Secret event summary',
      now: 1000,
      deduplicate: false,
      requireEnabled: false,
    })
    if (claimed && !('duplicate' in claimed)) {
      await triggers.finishRun(created.trigger.id, claimed.run.id, {
        result: 'completed',
        report: 'Private trigger findings',
        memoryMode: 'private',
        memoryOwnerId: privBot.id,
        now: 2000,
      })
    }
    const trigList = await botTriggerTool.execute(
      { action: 'list' },
      { cwd: h.dir, signal: new AbortController().signal, crew: h.crew, triggers },
    )
    expect(trigList.content).not.toContain('Secret event summary')
    expect(trigList.content).not.toContain('Private trigger findings')

    // Reverse cross-mode isolation: private mode never inherits shared or ownerless reports.
    const entries = [
      { report: 'Legacy ownerless shared report' },
      { report: 'Explicit shared report', memoryMode: 'shared' as const },
      { report: 'Own private report', memoryMode: 'private' as const, memoryOwnerId: privBot.id },
      { report: 'Other private report', memoryMode: 'private' as const, memoryOwnerId: sharedBot.id },
    ]
    expect(filterPriorReports(entries, 'private', privBot.id)).toEqual(['Own private report'])
    expect(filterPriorReports(entries, 'shared')).toEqual(['Legacy ownerless shared report', 'Explicit shared report'])
    expect(filterPriorReports(entries, 'off', privBot.id)).toEqual([])

    h.turns.close()
    h.rawMemory.close()
  })

  it('preserves privateMemory across stale session rebase and avoids orphaned Crew assignments when scoped memory is missing', async () => {
    const h = createHarness()
    const privBot = await h.crew.create({ name: 'Vault', handle: 'vault', environment: { memory: 'private' } })

    // Rebase test: stale Session instance adopting a newer version with privateMemory: true must retain it.
    const sharedStore = h.store
    const s1 = await h.runtime.newSession({ gateway: 'web', chatId: 'rebase-chat' }, 'Rebase')
    await drain(s1.send('initial turn'))
    const secondRuntime = new AgentRuntime({
      provider: makeProvider('p', () => textEvents('ok')),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry(),
      memory: h.memory,
      memoryForScope: (scope, opts) => installMemory(h.rawMemory, opts?.includeTurns === false ? undefined : h.turns, scope),
      cwd: h.dir,
      crew: h.crew,
      store: sharedStore,
    })
    const s2 = await secondRuntime.resumeSession({ gateway: 'web', chatId: 'rebase-chat' }, s1.id)
    expect(s2).not.toBeNull()
    await drain(s1.send('@vault check vault'))
    expect((await sharedStore.load(s1.id))?.privateMemory).toBe(true)
    await drain(s2!.send('follow-up message'))
    expect((await sharedStore.load(s1.id))?.privateMemory).toBe(true)

    // Missing scoped memory during sync task must fail before starting a running Crew assignment.
    let called = false
    const noScopeRuntime = new AgentRuntime({
      provider: makeProvider('p', () => {
        if (!called) {
          called = true
          return toolCallEvents('task', { botId: privBot.id, description: 'priv', prompt: 'run' })
        }
        return textEvents('handled')
      }),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry([taskTool]),
      memory: h.memory,
      cwd: h.dir,
      crew: h.crew,
      store: new MemorySessionStore(),
    })
    const parent = await noScopeRuntime.newSession({ gateway: 'web', chatId: 'no-scope' }, 'Parent')
    await drain(parent.send('delegate to vault'))
    expect(h.crew.get(privBot.id)?.assignments.some((entry) => entry.state === 'running')).toBe(false)

    h.turns.close()
    h.rawMemory.close()
  })
})
