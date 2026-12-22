import type { Auth, Config, MemoryConfig } from '../config/schema.js'
import {
  DEFAULT_CLOUD_EMBED_MODEL,
  DEFAULT_LOCAL_EMBED_MODEL,
  OLLAMA_URL,
  OPENROUTER_URL,
} from '../config/schema.js'
import { resolveApiKey } from '../config/load.js'
import { logWarn } from '../../util/log.js'
import { errorMessage } from '../../util/errors.js'
import type { TraceWriter } from '../traces.js'
import { currentTraceContext } from '../trace-context.js'
import { redactSecrets } from '../secrets.js'
import { createOllama, createOpenAiEmbeddings, type Embedder } from './embed.js'
import { evidence, temporalQuery } from './evidence.js'
import { sharesWords } from './coverage.js'
import { toMatchQuery } from './sql.js'
import { SqliteMemory, sqliteMemoryFile, sqliteMemoryStatus } from './sqlite.js'
import {
  INSTALL_SCOPE,
  type Memory,
  type MemoryItem,
  type MemoryScope,
  type MemoryStatus,
  type TurnSource,
} from './types.js'

export * from './types.js'
export { DEFAULT_LIST_LIMIT, SqliteMemory } from './sqlite.js'
export { TurnIndex, turnIndexFile } from './turns.js'

/**
 * How many notes a question is answered from when nothing set it. Small on
 * purpose: recall rides every request, and a wide net costs tokens on every turn
 * to add notes the answer rarely turns on.
 */
export const DEFAULT_RECALL_LIMIT = 5

/**
 * The store: one SQLite file per machine holding the facts, recall by BM25 over
 * the notes and by meaning when an embedder is configured. What the person typed
 * is not in here — it is in the history log, indexed by `turns.ts` — so this file
 * holds only what the model decided was worth keeping, and nothing evicts it.
 */
export function createMemory(
  config: MemoryConfig,
  dir: string,
  options: { apiKey?: string; traces?: TraceWriter } = {},
): Memory {
  const rawEmbedder = embedderFor(config.embedding, options.apiKey)
  const embedder = rawEmbedder ? sanitizedEmbedder(rawEmbedder) : undefined
  return new SqliteMemory({
    dir,
    embedder: embedder && options.traces ? tracedEmbedder(embedder, config.embedding?.provider ?? 'unknown', options.traces) : embedder,
  })
}

function sanitizedEmbedder(embedder: Embedder): Embedder {
  return {
    model: embedder.model,
    embed(texts, options) {
      return embedder.embed(texts.map((text) => redactSecrets(text).text), options)
    },
  }
}

function tracedEmbedder(embedder: Embedder, provider: string, traces: TraceWriter): Embedder {
  return {
    model: embedder.model,
    async embed(texts, options) {
      if (!texts.length) return embedder.embed(texts, options)
      const cleanTexts = texts.map((text) => redactSecrets(text).text)
      const started = Date.now()
      const context = currentTraceContext()
      try {
        const output = await embedder.embed(cleanTexts, options)
        traces.record({ at: new Date().toISOString(), startedAt: new Date(started).toISOString(), event: 'embedding.request', ok: true, ms: Date.now() - started, model: embedder.model, provider, purpose: 'memory', input: cleanTexts, output: output.map((vector) => Array.from(vector)), ...context })
        return output
      } catch (error) {
        traces.record({ at: new Date().toISOString(), startedAt: new Date(started).toISOString(), event: 'embedding.request', ok: false, ms: Date.now() - started, model: embedder.model, provider, purpose: 'memory', input: cleanTexts, error: errorMessage(error), ...context })
        throw error
      }
    },
  }
}

/**
 * The embedder the config asks for, or nothing when it cannot have one.
 *
 * `ollama` is a model on this machine — Milo's own engine, or one already running
 * here. `openrouter` is one on theirs: nothing to download and no VRAM, because
 * the text leaves this machine to be turned into a vector.
 *
 * Exported for `scripts/eval-memory.ts`, which measures recall with the embedder
 * the install actually has rather than one of its own imagining — the mapping
 * from config to model lives here and only here.
 */
export function embedderFor(
  embedding: MemoryConfig['embedding'],
  apiKey?: string,
): Embedder | undefined {
  if (!embedding) return undefined

  if (embedding.provider === 'openrouter') {
    if (!apiKey) {
      logWarn(
        'embeddings are set to OpenRouter and no key was found — recall keeps to words. Add one in `milo setup` → API keys',
      )
      return undefined
    }
    return createOpenAiEmbeddings({
      url: embedding.url ?? OPENROUTER_URL,
      model: embedding.model ?? DEFAULT_CLOUD_EMBED_MODEL,
      apiKey,
    })
  }

  return createOllama({
    url: embedding.url ?? OLLAMA_URL,
    model: embedding.model ?? DEFAULT_LOCAL_EMBED_MODEL,
  })
}

/**
 * The key a hosted embedder needs, resolved exactly as a chat provider's is — the
 * same OpenRouter key serves both, so one entry in `auth.json` is enough, and
 * someone who already talks to OpenRouter has nothing new to configure.
 */
export function embeddingKey(config: Config, auth: Auth): string | undefined {
  const entry = config.providers.openrouter ?? { baseURL: OPENROUTER_URL }
  const key = resolveApiKey('openrouter', entry, auth)
  return typeof key === 'string' ? key : undefined
}

/**
 * What is actually in the store, for the setup screen. Reads it off disk so the
 * screen needs no runtime — the same way it re-reads `auth.json` on navigation —
 * and creates nothing.
 */
export function memoryStatus(dir: string): MemoryStatus {
  return sqliteMemoryStatus(sqliteMemoryFile(dir))
}

/**
 * The memory an install actually gets: the whole machine reading and writing one
 * scope, so a fact saved in one surface is recalled in the others.
 *
 * A `Session` still passes the conversation it is in — that is what binds it to a
 * transcript — and the scope is dropped here, where the policy lives, rather
 * than inside the store. The day an install serves more than one person, this is
 * the function that picks whose memory a turn reads.
 *
 * Recall answers from both halves. Facts come first: they are what the model
 * decided was worth keeping, against turns that are a conversation's own record.
 * Turns fill what the facts leave, which is also what keeps a handful of durable
 * notes from being drowned by the last thing said.
 */
export function installMemory(
  memory: Memory,
  turns?: TurnSource,
  scope: MemoryScope = INSTALL_SCOPE,
): Memory {
  return {
    related: (_, texts, project) => memory.related?.(scope, texts, project) ?? memory.list(scope, { limit: 32, projectId: project ?? null }),
    remember: (_conversation, items) => memory.remember(scope, items),
    recall: async (_conversation, query, opts) => {
      const limit = opts?.limit ?? DEFAULT_RECALL_LIMIT
      const window = { ...temporalQuery(query), ...opts }
      // Keep calendar numbers out of FTS when they are the time filter, unless
      // removing the date leaves nothing searchable.
      const stripped = window.asOf === undefined ? query : query.replace(/\b\d{4}-\d\d-\d\d\b/g, ' ')
      const search = toMatchQuery(stripped) ? stripped : query
      const finish = (items: MemoryItem[]) => {
        const result = evidence(search, items)
        opts?.onEvidence?.(result.status)
        return memory.coverage === false ? items : result.matches
      }
      const facts = await memory.recall(scope, search, window)
      // Only the notes the question's own words reached count as filling the
      // reply. A note that meaning brought in is not evidence that the history
      // has nothing to add — and a question whose answer was *said* rather than
      // saved is exactly what the log is for. Measured: with meaning padding the
      // reply to five, three questions whose answer lives in the log stopped
      // being recalled at all, because this shortcut started firing.
      const matched = facts.filter((item) => sharesWords(query, item.text)).length
      if (!turns || matched >= limit) return finish(facts.slice(0, limit))

      const said = await turns.recall(scope, search, { ...window, limit })
      const usable = said.filter(item => window.asOf === undefined || item.createdAt <= window.asOf)
      return finish(merge(facts, memory.filterTurns?.(scope, usable, window) ?? usable, limit, query))
    },
    list: (_conversation, opts) => memory.list(scope, opts),
    forget: (_conversation, id) => memory.forget(scope, id),
    update: (_conversation, id, text) => memory.update(scope, id, text),
    prune: () => memory.prune(scope),
    ...(memory.deleteScope ? { deleteScope: (target: MemoryScope) => memory.deleteScope!(target) } : {}),
  }
}

/**
 * Both halves in one reply, with the same sentence never twice.
 *
 * A fact and the turn it was extracted from are the same words, and both would
 * otherwise claim a line of the block.
 *
 * Preserve each index's ranking. An event that mentions the subject can
 * take a slot ahead of a semantic suggestion when space is limited.
 */
function merge(
  facts: MemoryItem[],
  turns: MemoryItem[],
  limit: number,
  query: string,
): MemoryItem[] {
  const seen = new Set(facts.map(textKey))
  const history: MemoryItem[] = []

  for (const turn of turns) {
    const key = textKey(turn)
    if (seen.has(key)) continue
    seen.add(key)
    history.push({ ...turn, category: 'episodic' })
  }

  // Keep the fused fact order within each tier: lexical facts stay ahead of
  // lexical history, which stays ahead of semantic-only suggestions.
  const lexicalFacts = facts.filter(item => sharesWords(query, item.text))
  const semanticFacts = facts.filter(item => !sharesWords(query, item.text))
  const ranked = history.length ? [
    ...lexicalFacts, ...history.filter(item => sharesWords(query, item.text)),
    ...semanticFacts, ...history.filter(item => !sharesWords(query, item.text)),
  ] : facts
  return ranked
    .slice(0, limit)
    .map((item, index) => ({ ...item, score: 1 / (1 + index) }))
}

/** What counts as the same sentence: case and spacing are not a difference. */
function textKey(item: MemoryItem): string {
  return item.text.trim().toLowerCase()
}
