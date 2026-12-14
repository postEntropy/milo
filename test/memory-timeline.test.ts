import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { INSTALL_SCOPE, installMemory, SqliteMemory, TurnIndex, type Category } from '../src/core/memory/index.js'
import { sqliteMemoryFile, sqliteMemoryStatus } from '../src/core/memory/sqlite.js'
import { reviewRememberDuplicates } from '../src/core/memory/derive.js'
import type { Provider, StreamEvent } from '../src/core/providers/types.js'
import { Session } from '../src/core/session.js'
import { MemorySessionStore } from '../src/core/sessions/memory-store.js'
import { createToolRegistry } from '../src/core/tools/index.js'

const scope = INSTALL_SCOPE
function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-timeline-'))
  const db = new SqliteMemory({ dir })
  const turns = new TurnIndex({ dir })
  const memory = installMemory(db, turns)
  return { db, memory, dir, close() {
    turns.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  } }
}

afterEach(() => { vi.useRealTimers() })

it('recalls current and historical choices across six months and over two hundred Sessions', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { db, memory, dir, close } = setup()
  const store = new MemorySessionStore()
  const registry = createToolRegistry()
  let count = 0
  let largestReview = 0

  // Control the two model decisions. The answering stub sees only the actual
  // prompt of a fresh Session. It has no access to the expected answer.
  async function turn(input: string, category?: Category, previous?: string, projectId?: string) {
    const provider: Provider = {
      id: 'timeline',
      async *stream(request): AsyncGenerator<StreamEvent> {
        const system = [request.system, request.systemDynamic].filter(Boolean).join('\n\n')
        let delta = 'Recorded.'
        if (system.startsWith('You read one exchange')) {
          delta = category ? `${input}\t${input}` : 'NONE'
        } else if (system.startsWith('Review candidate')) {
          const part = request.messages[0]?.content[0]
          if (part?.type !== 'text') throw new Error('Missing review input')
          const { existing } = JSON.parse(part.text) as { existing: string[] }
          largestReview = Math.max(largestReview, existing.length)
          delta = `KEEP 1 ${category}${previous ? ` REPLACES ${existing.indexOf(previous) + 1}` : ''}`
        } else if (!category) {
          delta = system.match(/<memories>\n- [^ ]+ {2}(.+?) \[/)?.[1] ?? 'Unknown'
        }
        yield { type: 'text', delta }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const session = new Session({
      provider, model: 'timeline', registry, store, memory, derive: Boolean(category),
      system: 'BASE', cwd: dir, record: await store.create(),
      project: projectId ? { ok: true, project: { id: projectId, name: projectId, path: dir, createdAt: 1 } } : undefined,
      scope: { gateway: ['cli', 'telegram', 'discord', 'web'][count++ % 4]!, chatId: 'test' },
      history: { append(entries) {
        for (const entry of entries) appendFileSync(path.join(dir, `${entry.at.slice(0, 10)}.jsonl`), `${JSON.stringify(entry)}\n`)
      } },
    })
    let answer = ''
    for await (const event of session.send(input)) {
      if (event.type === 'text-delta') answer += event.delta
    }
    await session.settle()
    return answer
  }

  try {
    const choices = ['Vim', 'Emacs', 'Helix', 'Zed', 'Nano', 'Vim'].map(name => `My editor is ${name}.`)
    for (const [month, choice] of choices.entries()) {
      vi.setSystemTime(new Date(2026, month, 1, 12))
      await turn(choice, 'preference', choices[month - 1])
      for (let i = 0; i < 32; i++) {
        vi.setSystemTime(new Date(2026, month, 2 + Math.floor(i / 2), 8 + i % 2))
        await turn(`The reading club selected volume ${month * 32 + i}.`, 'episodic')
      }
      expect(await turn('Qual editor eu uso?')).toBe(choice)
      expect(await turn('What is my editor?')).toBe(choice)
    }
    expect(largestReview).toBeLessThanOrEqual(16)
    expect((await db.list(scope, { limit: 300 }))).toHaveLength(198)
    expect(await turn('Qual editor eu usava em março de 2026?')).toBe(choices[2])
    expect(await turn('Which editor did I use in February 2026?')).toBe(choices[1])
    expect(await turn('Which editor did I use on 2026-04-14?')).toBe(choices[3])
    const versions = await memory.recall(scope, 'How did my editor change?', { limit: 10 })
    expect(versions.filter(note => note.category === 'preference')).toHaveLength(6)
    await turn('The package manager is pnpm.', 'procedural', undefined, 'alpha')
    await turn('The package manager is yarn.', 'procedural', undefined, 'beta')
    expect(await turn('Which package manager?', undefined, undefined, 'alpha')).toBe('The package manager is pnpm.')
    expect(await turn('Which package manager?', undefined, undefined, 'beta')).toBe('The package manager is yarn.')
    expect(await turn('Which package manager?')).toBe('Unknown')
    await turn('My colleague Luca lives in Milan.', 'semantic')
    for (const question of ['What is Luca’s salary?', 'Qual o telefone do Luca?', 'What is Luca’s postcode?']) {
      expect(await turn(question)).toBe('Unknown')
    }
    expect(count).toBeGreaterThan(200)
  } finally {
    close()
  }
}, 30000)

it('rejects cross-project, stale and malformed replacements without retiring a current note', async () => {
  const { db, close } = setup()
  try {
    await db.remember(scope, [{ text: 'Package manager is yarn.', category: 'procedural', projectId: 'a' }])
    const existing = await db.list(scope)
    const items = [{ text: 'Package manager is npm.' }]
    async function review(reply: string, projectId = 'a') {
      const provider: Provider = { id: 'test', async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: 'text', delta: reply }
      } }
      return reviewRememberDuplicates({ provider, projectId, model: 'test', person: items[0]!.text, messages: [] }, items, existing)
    }
    expect(await review('KEEP 1 procedural REPLACES 2')).toBeNull()
    expect(await review('KEEP 1 procedural REPLACES 1', 'b')).toBeNull()
    const change = await review('KEEP 1 procedural REPLACES 1')
    expect(change?.[0]?.supersedes).toBe(existing[0]!.id)
    await db.update(scope, existing[0]!.id, 'Package manager is pnpm.')
    await expect(db.remember(scope, change!)).rejects.toThrow(/no longer current/)
    expect(await db.recall(scope, 'package manager', { projectId: 'a' })).toMatchObject([{ text: 'Package manager is pnpm.' }])
    expect(await db.list(scope, { projectId: 'b' })).toEqual([])
  } finally {
    close()
  }
})

it('keeps ambiguous claims active, reports partial support and preserves their sources through cleanup', async () => {
  const { memory, db, close } = setup()
  try {
    const first = { text: 'My office is in Leeds.', source: { session: 'work', quote: 'office is in Leeds' } }
    await memory.remember(scope, [first])
    const existing = await db.related(scope, ['My office is in York.'])
    const provider: Provider = { id: 'review', async *stream(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', delta: 'KEEP 1 semantic CONFLICTS 1' }
    } }
    const second = { text: 'My office is in York.', source: { session: 'move', quote: 'office is in York' } }
    const reviewed = await reviewRememberDuplicates({ provider, model: 'test', person: second.text, messages: [] }, [second], existing)
    await memory.remember(scope, reviewed!)
    await memory.prune(scope)
    const states: string[] = []
    const onEvidence = (value: string) => states.push(value)
    const notes = await memory.recall(scope, 'My office?', { onEvidence })
    expect(notes.map(note => note.source?.session).sort()).toEqual(['move', 'work'])
    expect(notes.find(note => note.text === second.text)?.conflictsWith).toBe(existing[0]!.id)
    expect(await memory.recall(scope, 'What is my office postcode?', { onEvidence })).toEqual([])
    expect(await memory.recall(scope, 'Where is the marina?', { onEvidence })).toEqual([])
    await memory.forget(scope, existing[0]!.id)
    await memory.recall(scope, 'My office?', { onEvidence })
    expect(states).toEqual(['partial', 'unknown', 'unknown', 'supported'])
  } finally {
    close()
  }
})

it('protects the half-open validity window and rolls back a failed batch', async () => {
  const { db, memory, close } = setup()
  try {
    const first = { text: 'I prefer tea.', observedAt: 10, category: 'preference' as const }
    await memory.remember(scope, [first])
    const [original] = await db.list(scope)
    const next = { text: 'I prefer coffee.', observedAt: 20, supersedes: original!.id }
    await expect(memory.remember(scope, [next, next])).rejects.toThrow()
    expect(await db.list(scope)).toHaveLength(1)
    await memory.remember(scope, [next])
    expect(await memory.recall(scope, 'prefer', { asOf: 9 })).toEqual([])
    expect(await memory.recall(scope, 'prefer', { asOf: 19 })).toMatchObject([{ validFrom: 10, validUntil: 20, text: first.text }])
    expect(await memory.recall(scope, 'prefer', { asOf: 20 })).toMatchObject([{ supersedes: original!.id, text: next.text }])
    await db.update(scope, original!.id, 'I prefer green tea.')
    await memory.remember(scope, [{ text: 'I prefer green tea.', observedAt: 30, supersedes: (await db.list(scope)).find(item => !item.validUntil)!.id }])
    expect(await memory.recall(scope, 'prefer')).toMatchObject([{ validFrom: 30, text: 'I prefer green tea.' }])
  } finally {
    close()
  }
})

it('does not transfer contact details from another person who shares an attribute', async () => {
  const { memory, close } = setup()
  try {
    await memory.remember(scope, [{ text: 'My colleague Dina lives in Lisbon.' }, { text: 'Rita has a birthday on May 3.' }])
    expect(await memory.recall(scope, 'When is Dina’s birthday?')).toEqual([])
    expect(await memory.recall(scope, 'When is Rita’s birthday?')).toMatchObject([{ text: 'Rita has a birthday on May 3.' }])
  } finally {
    close()
  }
})

it('surfaces conflicts on both notes and lets a later confirmation settle them', async () => {
  const { memory, db, dir, close } = setup()
  try {
    await memory.remember(scope, [{ text: 'My office is in Leeds.', observedAt: 10 }])
    const [leeds] = await db.list(scope)
    await memory.remember(scope, [{ text: 'My office is in York.', observedAt: 20, conflictsWith: leeds!.id, reviewedText: leeds!.text }])
    const active = await db.list(scope)
    const york = active.find((note) => note.text.includes('York'))!
    expect(active.find((note) => note.id === leeds!.id)?.conflictsWith).toBe(york.id)
    expect(york.conflictsWith).toBe(leeds!.id)

    // Confirming York as the replacement for Leeds resolves the conflict without duplicating York.
    await memory.remember(scope, [{ text: 'My office is in York.', observedAt: 30, supersedes: leeds!.id, reviewedText: leeds!.text }])
    const after = await db.list(scope)
    expect(after.filter((note) => note.validUntil === undefined)).toHaveLength(1)
    expect(after.find((note) => note.id === york.id)?.conflictsWith).toBeUndefined()
    expect(after.find((note) => note.id === york.id)?.supersedes).toBe(leeds!.id)
    expect(sqliteMemoryStatus(sqliteMemoryFile(dir)).facts).toBe(1)
    expect(await db.list(scope, { activeOnly: true })).toHaveLength(1)
  } finally {
    close()
  }
})

it('clears both sides of a conflict when the original note is edited manually', async () => {
  const { db, close } = setup()
  try {
    await db.remember(scope, [{ text: 'My office is in Leeds.', observedAt: 10 }])
    const [leeds] = await db.list(scope)
    await db.remember(scope, [{ text: 'My office is in York.', observedAt: 20, conflictsWith: leeds!.id, reviewedText: leeds!.text }])
    expect(await db.update(scope, leeds!.id, 'My old office was in Leeds.')).toEqual({ ok: true })
    const notes = await db.list(scope)
    expect(notes.every((note) => note.conflictsWith === undefined)).toBe(true)
  } finally {
    close()
  }
})

it('keeps CamelCase entities intact and respects leading names in attribute questions', async () => {
  const { memory, close } = setup()
  try {
    await memory.remember(scope, [
      { text: 'My GitHub password rotates every quarter.' },
      { text: 'My git alias for status is st.' },
      { text: 'Dina lives in Lisbon.' },
      { text: 'Rita was born on May 3.' },
    ])
    expect(await memory.recall(scope, 'What is my GitHub password?')).toMatchObject([
      { text: 'My GitHub password rotates every quarter.' },
    ])
    let status = ''
    expect(await memory.recall(scope, 'Dina’s birthday?', { onEvidence: (value) => { status = value } })).toEqual([])
    expect(status).toBe('unknown')
    expect(await memory.recall(scope, 'When is Rita’s birthday?')).toMatchObject([
      { text: 'Rita was born on May 3.' },
    ])
  } finally {
    close()
  }
})

it('does not treat everyday phrasing or future months as historical recall windows', async () => {
  const { memory, db, close } = setup()
  try {
    vi.setSystemTime(new Date(2026, 11, 13, 12))
    await memory.remember(scope, [{ text: 'My editor is Vim.', observedAt: Date.UTC(2026, 0, 1) }])
    const [vim] = await db.list(scope)
    await memory.remember(scope, [{ text: 'My editor is Neovim.', observedAt: Date.UTC(2026, 2, 1), supersedes: vim!.id }])
    await memory.remember(scope, [
      { text: 'I review changes in git diff before committing.', observedAt: Date.UTC(2026, 6, 1) },
      { text: 'My conference in May will be in Porto.', observedAt: Date.UTC(2026, 10, 1) },
    ])
    const ordinary = await memory.recall(scope, 'What was my review process for changes before committing?')
    expect(ordinary.some((note) => note.text === 'My editor is Vim.')).toBe(false)
    expect(ordinary.some((note) => note.text.includes('git diff'))).toBe(true)
    const future = await memory.recall(scope, 'Where will my conference in May be?')
    expect(future).toMatchObject([{ text: 'My conference in May will be in Porto.' }])
  } finally {
    close()
  }
})

it('clears conflicts on archived notes when a conflicting note is superseded', async () => {
  const { memory, db, close } = setup()
  try {
    await db.remember(scope, [{ text: 'My office is in Leeds.', observedAt: 10 }])
    const [leeds] = await db.list(scope)
    await db.remember(scope, [{ text: 'My office is in York.', observedAt: 20, conflictsWith: leeds!.id, reviewedText: leeds!.text }])
    const york = (await db.list(scope)).find((note) => note.text.includes('York'))!
    await db.remember(scope, [{ text: 'My office is in Bath.', observedAt: 30, supersedes: york.id, reviewedText: york.text }])

    const all = await db.list(scope)
    expect(all.find((note) => note.id === york.id)?.conflictsWith).toBeUndefined()
    expect(all.find((note) => note.id === leeds!.id)?.conflictsWith).toBeUndefined()

    const history = await memory.recall(scope, 'Where is my office?', { history: true })
    expect(history.find((note) => note.id === york.id)?.conflictsWith).toBeUndefined()
    expect(history.find((note) => note.id === leeds!.id)?.conflictsWith).toBeUndefined()
  } finally {
    close()
  }
})

it('preserves an unrelated conflict when confirming a note as replacement of another', async () => {
  const { db, close } = setup()
  try {
    await db.remember(scope, [
      { text: 'My office is in Leeds.', observedAt: 10 },
      { text: 'My office is in Porto.', observedAt: 15 },
    ])
    const notes = await db.list(scope)
    const leeds = notes.find((note) => note.text.includes('Leeds'))!
    const porto = notes.find((note) => note.text.includes('Porto'))!

    await db.remember(scope, [{ text: 'My office is in York.', observedAt: 20, conflictsWith: porto.id, reviewedText: porto.text }])
    const york = (await db.list(scope)).find((note) => note.text.includes('York'))!

    await db.remember(scope, [{ text: 'My office is in York.', observedAt: 30, supersedes: leeds.id, reviewedText: leeds.text }])
    const after = await db.list(scope)
    expect(after.find((note) => note.id === york.id)?.conflictsWith).toBe(porto.id)
    expect(after.find((note) => note.id === porto.id)?.conflictsWith).toBe(york.id)
    expect(after.find((note) => note.id === leeds.id)?.conflictsWith).toBeUndefined()
  } finally {
    close()
  }
})

it('handles imperative, polite and multi-sentence attribute questions without dropping valid notes', async () => {
  const { memory, close } = setup()
  try {
    await memory.remember(scope, [
      { text: 'My GitHub password rotates every quarter.' },
      { text: 'Dina lives in Lisbon.' },
      { text: 'Rita was born on May 3.' },
      { text: 'Rita phone is 555-0199.' },
    ])
    expect(await memory.recall(scope, 'Tell me Rita’s birthday?')).toMatchObject([{ text: 'Rita was born on May 3.' }])
    expect(await memory.recall(scope, 'Please check my GitHub password?')).toMatchObject([
      { text: 'My GitHub password rotates every quarter.' },
    ])
    expect(await memory.recall(scope, 'Oi! Qual o telefone da Rita?')).toMatchObject([{ text: 'Rita phone is 555-0199.' }])
    expect(await memory.recall(scope, 'Dina’s birthday?')).toEqual([])
  } finally {
    close()
  }
})
