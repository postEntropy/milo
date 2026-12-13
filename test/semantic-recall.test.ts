import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { Embedder } from '../src/core/memory/embed.js'
import { InputRefusedError } from '../src/core/memory/embed.js'
import { createMemory, installMemory, TurnIndex } from '../src/core/memory/index.js'
import { SqliteMemory } from '../src/core/memory/sqlite.js'
import { writeFileSync, mkdirSync } from 'node:fs'

let open: Server | null = null

afterEach(() => {
  open?.close()
  open = null
})

/**
 * A stand-in for an embedding model: it puts a text on the axis of the subject
 * the text is about. "codar" and "editor" land on the same axis while sharing no
 * letter, which is what a keyword store cannot do — and what makes the
 * zero-overlap case below observable rather than merely asserted.
 */
const SUBJECTS: Record<string, string[]> = {
  editing: ['editor', 'neovim', 'codar', 'edito', 'arquivos', 'codigo', 'vim'],
  release: ['tag', 'release', 'versao'],
  weather: ['tempo', 'chuva', 'sol'],
}

function vectorFor(text: string): Float32Array {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  return Float32Array.from(
    Object.values(SUBJECTS).map((terms) => (terms.some((term) => words.includes(term)) ? 1 : 0)),
  )
}

function fakeEmbedder(model = 'fake-1'): Embedder & { calls: string[][] } {
  const calls: string[][] = []
  return {
    model,
    calls,
    async embed(texts) {
      calls.push([...texts])
      return texts.map(vectorFor)
    },
  }
}

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'milo-semantic-'))
const scope = { gateway: 'cli', chatId: 'semantic' }

describe('recall by meaning', () => {
  it('finds a note that shares no word with the question', async () => {
    const dir = tempDir()
    // The same note in two stores: one with an engine, one without.
    const withVectors = new SqliteMemory({ dir: path.join(dir, 'with'), embedder: fakeEmbedder() })
    const wordsOnly = new SqliteMemory({ dir: path.join(dir, 'without') })
    const text = 'Meu editor e o Neovim.'
    await withVectors.remember(scope, [{ text }])
    await wordsOnly.remember(scope, [{ text }])

    // The case that made embeddings necessary: not a worse ranking, no ranking.
    expect(await wordsOnly.recall(scope, 'o que eu uso pra codar?')).toEqual([])

    const hits = await withVectors.recall(scope, 'o que eu uso pra codar?')
    expect(hits.some((hit) => hit.text.includes('Neovim'))).toBe(true)

    withVectors.close()
    wordsOnly.close()
  })

  it('tries meaning after trimming a full list of partial keyword matches', async () => {
    const embedder = fakeEmbedder()
    const memory = new SqliteMemory({ dir: tempDir(), embedder })
    try {
      await memory.remember(scope, [
        { text: 'Meu editor e o Neovim.' },
        { text: 'A tag de release e a v0.1.0.' },
        { text: 'O codigo da release passou na revisao.' },
      ])
      await memory.whenEmbedded()
      embedder.calls.length = 0
      const hits = await memory.recall(scope, 'qual tag de release uso pra codar?', { limit: 2 })
      expect(hits.map((hit) => hit.text)).toEqual([
        'A tag de release e a v0.1.0.',
        'Meu editor e o Neovim.',
      ])
      expect(embedder.calls).toEqual([['qual tag de release uso pra codar?']])
    } finally {
      memory.close()
    }
  })

  it('does not let lexical duplicates consume the semantic candidate window', async () => {
    const embedder: Embedder = {
      model: 'candidate-window',
      async embed(texts) {
        return texts.map((text) => Float32Array.from(
          text.includes('Neovim') ? [0.8, 0.6] : text.includes('Emacs') ? [0.6, 0.8] : [1, 0],
        ))
      },
    }
    const memory = new SqliteMemory({ dir: tempDir(), embedder })
    try {
      await memory.remember(scope, [
        { text: 'A tag de release sai na sexta.' },
        { text: 'O teste da release passou.' },
        { text: 'Meu editor e o Neovim.' },
        { text: 'Minha IDE e o Emacs.' },
      ])
      await memory.whenEmbedded()
      expect((await memory.recall(scope, 'tag release codar', { limit: 3 })).map((hit) => hit.text)).toEqual([
        'A tag de release sai na sexta.',
        'Meu editor e o Neovim.',
        'Minha IDE e o Emacs.',
      ])
    } finally {
      memory.close()
    }
  })

  it('skips the embedding request when retained keyword matches fill the reply', async () => {
    const embedder = fakeEmbedder()
    const memory = new SqliteMemory({ dir: tempDir(), embedder })
    try {
      await memory.remember(scope, [{ text: 'Meu editor e o Neovim.' }])
      await memory.whenEmbedded()
      embedder.calls.length = 0
      expect((await memory.recall(scope, 'qual editor?', { limit: 1 }))[0]?.text).toContain('Neovim')
      expect(embedder.calls).toEqual([])
    } finally {
      memory.close()
    }
  })

  it('keeps the words working on their own', async () => {
    const memory = new SqliteMemory({ dir: tempDir(), embedder: fakeEmbedder() })
    await memory.remember(scope, [{ text: 'A tag de release e a v0.1.0.' }])

    // Found by keyword and by vector both; either one would be enough.
    const hits = await memory.recall(scope, 'qual a tag de release?')
    expect(hits[0]!.text).toContain('release')
    memory.close()
  })

  it('falls back to words when the engine is not there', async () => {
    const broken: Embedder = {
      model: 'broken',
      embed: async () => {
        throw new Error('connection refused')
      },
    }
    const memory = new SqliteMemory({ dir: tempDir(), embedder: broken })
    await memory.remember(scope, [{ text: 'Meu editor e o Neovim.' }])

    // The note was written even though it could not be embedded, and the question
    // is answered by the words that are there.
    const hits = await memory.recall(scope, 'qual editor voce usa?')
    expect(hits.some((hit) => hit.text.includes('Neovim'))).toBe(true)
    memory.close()
  })

  it('re-embeds everything when the model changes', async () => {
    const dir = tempDir()
    const memory = new SqliteMemory({ dir, embedder: fakeEmbedder('fake-1') })
    await memory.remember(scope, [{ text: 'Meu editor e o Neovim.' }])
    memory.close()

    // A different model is a different space: the old vectors are not comparable
    // with the new ones, so they are thrown away and written again.
    const second = fakeEmbedder('fake-2')
    const reopened = new SqliteMemory({ dir, embedder: second })
    await reopened.whenEmbedded()

    expect(second.calls.flat()).toContain('Meu editor e o Neovim.')
    expect((await reopened.recall(scope, 'o que eu uso pra codar?')).length).toBeGreaterThan(0)
    reopened.close()
  })

  it('tries the fill-in again when the engine was not listening yet', async () => {
    const dir = tempDir()
    const first = new SqliteMemory({ dir, embedder: fakeEmbedder('fake-1') })
    await first.remember(scope, [{ text: 'Meu editor e o Neovim.' }])
    first.close()

    // A different model name makes the store rewrite every vector on open, and
    // the first attempt fails the way a starting engine does. Giving up there
    // would leave the whole store without vectors until the next run.
    let calls = 0
    const starting: Embedder = {
      model: 'fake-2',
      async embed(texts) {
        calls += 1
        if (calls === 1) throw new Error('connection refused')
        return texts.map(vectorFor)
      },
    }

    const reopened = new SqliteMemory({ dir, embedder: starting })
    await reopened.whenEmbedded()

    expect(calls).toBeGreaterThan(1)
    expect((await reopened.recall(scope, 'o que eu uso pra codar?')).length).toBeGreaterThan(0)
    reopened.close()
  })

  it('builds the hosted embedder out of the config, key and all', async () => {    const keys: (string | undefined)[] = []
    const server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk: Buffer) => {
        raw += chunk.toString()
      })
      request.on('end', () => {
        keys.push(request.headers.authorization)
        const body = JSON.parse(raw || '{}') as { input?: string[] }
        const data = (body.input ?? []).map((text) => ({ embedding: [...vectorFor(text)] }))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data }))
      })
    })
    open = server
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0

    // The whole path a person takes: a config naming the provider, and the key
    // that is already there for chat.
    const memory = createMemory(
      {
        derive: false,
        prune: false,
        embedding: {
          provider: 'openrouter',
          model: 'liquid/lfm-2.5-embedding-350m:free',
          url: `http://127.0.0.1:${port}`,
        },
      },
      tempDir(),
      { apiKey: 'sk-or-test' },
    )

    await memory.remember(scope, [{ text: 'Meu editor e o Neovim.' }])
    const hits = await memory.recall(scope, 'o que eu uso pra codar?')

    expect(hits.some((hit) => hit.text.includes('Neovim'))).toBe(true)
    expect(keys).toContain('Bearer sk-or-test')
  })

  it('discards a semantic result with zero similarity', async () => {
    const memory = new SqliteMemory({ dir: tempDir(), embedder: fakeEmbedder() })
    await memory.remember(scope, [{ text: 'Meu editor e o Neovim.' }])

    // A question about something else entirely, sharing no word and no subject.
    expect(await memory.recall(scope, 'como esta o tempo hoje?')).toEqual([])
    memory.close()
  })

  it('sends the head of a long note, not the whole thing', async () => {
    const seen: string[] = []
    const watching: Embedder = {
      model: 'watching',
      async embed(texts) {
        seen.push(...texts)
        return texts.map(vectorFor)
      },
    }
    const memory = new SqliteMemory({ dir: tempDir(), embedder: watching })

    // A pasted log for a turn: the smallest models refuse the whole request over
    // it — measured live, 1,803 tokens against a model that takes 512.
    await memory.remember(scope, [{ text: 'x'.repeat(5_000) }])

    expect(seen[0]!.length).toBeLessThanOrEqual(900)
    memory.close()
  })

  it('does not let one note the model refuses cost the others', async () => {
    const picky: Embedder = {
      model: 'picky',
      async embed(texts) {
        // What a provider says when the input itself is the problem.
        if (texts.some((text) => text.includes('POISON'))) {
          throw new InputRefusedError('400: too many tokens')
        }
        return texts.map(vectorFor)
      },
    }
    const memory = new SqliteMemory({ dir: tempDir(), embedder: picky })

    // One request, two notes, one of which the model will not take.
    await memory.remember(scope, [
      { text: 'POISON o que eu uso pra codar' },
      { text: 'Meu editor e o Neovim.' },
    ])
    await memory.whenEmbedded()

    // The one it would take went in, and the one it refused is left behind rather
    // than offered again on every run — which would block the whole store.
    expect(
      (await memory.recall(scope, 'o que eu uso pra codar?')).some((hit) =>
        hit.text.includes('Neovim'),
      ),
    ).toBe(true)
    memory.close()
  })

  it('marks zero-norm vectors unusable instead of looping forever in background backfill', async () => {
    const dir = tempDir()
    const writer = new SqliteMemory({ dir })
    await writer.remember(scope, [{ text: 'Noise note without meaningful dimensions.' }])
    writer.close()

    let embedCalls = 0
    const silentEmbedder: Embedder = {
      model: 'zero-model',
      async embed(texts) {
        embedCalls += 1
        return texts.map(() => new Float32Array([0, 0, 0]))
      },
    }
    const reader = new SqliteMemory({ dir, embedder: silentEmbedder })
    await reader.whenEmbedded()
    expect(embedCalls).toBe(1)
    reader.close()
  })
})

it('lets agreement between meaning and words promote a lower lexical hit', async () => {
  const memory = new SqliteMemory({
    dir: tempDir(),
    embedder: {
      model: 'fusion',
      async embed(texts) {
        return texts.map(text => Float32Array.from(text.includes('furniture') ? [0, 1] : [1, 0]))
      },
    },
  })
  try {
    await memory.remember(scope, [
      { text: 'I use the studio for rehearsals with my band.' },
      { text: 'Studio furniture.' },
    ])
    await memory.whenEmbedded()
    expect((await memory.recall(scope, 'studio', { limit: 1 }))[0]?.text).toBe('Studio furniture.')
    expect((await memory.recall(scope, 'studio music'))[0]?.text).toContain('rehearsals')
  } finally {
    memory.close()
  }
})

it('keeps lexical facts ahead of history even when a semantic-only note outscores a generic-verb fact', async () => {
  const dir = tempDir()
  const historyDir = path.join(dir, 'history')
  mkdirSync(historyDir, { recursive: true })
  const day = new Date().toISOString().slice(0, 10)
  writeFileSync(
    path.join(historyDir, `${day}.jsonl`),
    `${JSON.stringify({ at: new Date().toISOString(), session: 's1', scope: 'cli:main', kind: 'user', text: 'I use zsh with custom prompts.' })}\n`,
  )
  const db = new SqliteMemory({
    dir: path.join(dir, 'memory'),
    embedder: {
      model: 'custom',
      async embed(texts) {
        return texts.map((text) => Float32Array.from(text.includes('Neovim') || text.includes('tool') ? [1, 0] : [0, 1]))
      },
    },
  })
  const turns = new TurnIndex({ dir: historyDir })
  const memory = installMemory(db, turns, scope)
  try {
    await db.remember(scope, [
      { text: 'My editor is Neovim.' },
      { text: 'I use tmux.' },
    ])
    await db.whenEmbedded()
    const results = await memory.recall(scope, 'use tool', { limit: 3 })
    expect(results.map((item) => item.text)).toEqual([
      'I use tmux.',
      'I use zsh with custom prompts.',
      'My editor is Neovim.',
    ])
  } finally {
    turns.close()
    db.close()
  }
})
