import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { errorMessage } from '../../util/errors.js'
import { ensurePrivateDir } from '../../util/fs.js'
import { logWarn } from '../../util/log.js'
import { InputRefusedError, isNoise, type Embedder } from './embed.js'
import { specificMatch } from './evidence.js'
import { keepCovered } from './coverage.js'
import { readLegacyMemory } from './migrate.js'
import { hashOf, loadSqlite, sizeOnDisk, tightenDb, toMatchQuery } from './sql.js'
import { contentWords, tokenize } from './tokenize.js'
import {
  INSTALL_SCOPE,
  scopeKey,
  type NotePage,
  type Category,
  type RecallOptions,
  type Memory,
  type MemoryInput,
  type MemoryItem,
  type MemoryScope,
  type MemoryStatus,
} from './types.js'

const DB_FILE = 'memory.db'
const MIGRATED_KEY = 'migrated_json_v1'
const UNIFIED_KEY = 'unified_scope_v1'
const EMBEDDED_KEY = 'embed_model'

/** How many notes are embedded in one request while filling the store in. */
const EMBED_BATCH = 64
/** Live recall ceiling; background backfill keeps the embedder's own longer timeout. */
const RECALL_EMBED_TIMEOUT_MS = 2_500
/** Consecutive query embedding failures before pausing semantic recall. */
const EMBED_BREAKER_THRESHOLD = 2
/** How long semantic recall stays paused after tripping the breaker. */
const EMBED_BREAKER_COOLDOWN_MS = 2 * 60_000

/**
 * What is sent to be embedded. A note is a sentence; a turn can be a pasted log,
 * and the smallest model around takes 512 tokens and refuses the whole request
 * over it — measured live, 1,803 tokens for a 6,720-character turn, and 729 for a
 * 1,500-character one, because text that reads as noise tokenizes worse than
 * prose. At the worst rate seen, about two characters per token, this stays
 * under that ceiling with room — and it costs the default hosted model nothing,
 * which takes thirty-two thousand. The head is what a question refers to anyway.
 */
const EMBED_CHARS = 900

/** How many notes `/memory` shows when the surface does not ask for a number. */
export const DEFAULT_LIST_LIMIT = 50

/**
 * One database of facts, `id` doubling as the FTS5 rowid. The table is the source
 * of truth; the FTS index is derived from it by trigger, so a second index
 * (embeddings) was added the same way without the rows moving.
 *
 * What the person typed is *not* here. It is in the history log, which is the
 * record of every turn this install ever took, and recall reads it from there
 * (`turns.ts`). Keeping a copy in here as well meant the same sentence in two
 * places, one of them capped and both able to drift.
 */
const SCHEMA = `
create table if not exists memories (
  id         integer primary key,
  uid        text not null unique,
  scope      text not null,
  text       text not null,
  tags       text not null default '[]',
  created_at integer not null,
  hash       text not null,
  -- Unit-length, little-endian float32. Null until the embedder has seen it.
  vector     blob
);
create unique index if not exists memories_scope_hash on memories(scope, hash);
create index if not exists memories_scope_created on memories(scope, created_at desc);

-- \`remove_diacritics 2\` is what makes "voce" find "você", which in Portuguese
-- is most of the difference between a store that works and one that does not.
create virtual table if not exists memories_fts using fts5(
  text,
  content='memories',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

create trigger if not exists memories_ai after insert on memories begin
  insert into memories_fts(rowid, text) values (new.id, new.text);
end;

create trigger if not exists memories_ad after delete on memories begin
  insert into memories_fts(memories_fts, rowid, text) values ('delete', old.id, old.text);
end;

create trigger if not exists memories_au after update on memories begin
  insert into memories_fts(memories_fts, rowid, text) values ('delete', old.id, old.text);
  insert into memories_fts(rowid, text) values (new.id, new.text);
end;

create table if not exists meta (key text primary key, value text not null);
create table if not exists deleted_scopes (scope text primary key, deleted_at integer not null);
`

export const sqliteMemoryFile = (dir: string): string => path.join(dir, DB_FILE)

export interface SqliteMemoryOptions {
  dir: string
  debug?: boolean
  /**
   * Turns text into vectors, so recall can also match by meaning. Absent — the
   * usual case — is a store that works on words alone, exactly as it always has.
   */
  embedder?: Embedder
  /**
   * Whether the reply is trimmed to the notes that carry the question
   * (`coverage.ts`). On by default. Off is the untrimmed ranking it replaced,
   * kept reachable so the two can be measured against each other rather than
   * argued about.
   */
  coverage?: boolean
}

interface Row {
  category: Category
  projectId: string | null
  validFrom: number
  validUntil: number | null
  supersedes: string | null
  conflictsWith: string | null
  uid: string
  text: string
  createdAt: number
  tags: string
  sourceSession?: string | null
  sourceQuote?: string | null
}

interface VectorRow {
  id: number
  vector: Uint8Array | null
}

const fields = `m.uid, m.text, m.created_at as createdAt, m.tags, m.source_session as sourceSession,
  m.source_quote as sourceQuote, m.category, m.project_id as projectId,
  coalesce(m.valid_from,m.created_at) as validFrom, m.valid_until as validUntil, m.supersedes,
  case when m.valid_until is null then coalesce(
    (select other.uid from memories other where other.uid = m.conflicts_with and other.valid_until is null),
    (select other.uid from memories other where other.scope = m.scope and other.conflicts_with = m.uid and other.conflicts_with is not null and other.valid_until is null order by other.created_at desc, other.id desc limit 1)
  ) end as conflictsWith`

function note(row: Row): MemoryItem {
  return {
    id: row.uid, text: row.text, createdAt: row.createdAt, tags: parseTags(row.tags),
    category: row.category, validFrom: row.validFrom,
    ...(row.projectId ? { projectId: row.projectId } : {}),
    ...(row.validUntil !== null ? { validUntil: row.validUntil } : {}),
    ...(row.conflictsWith ? { conflictsWith: row.conflictsWith } : {}),
    ...(row.supersedes ? { supersedes: row.supersedes } : {}),
    ...(row.sourceSession && row.sourceQuote ? { source: { session: row.sourceSession, quote: row.sourceQuote } } : {}),
  }
}

const visible = `m.scope = ? and (m.project_id is null or m.project_id = ?)
  and (? or (coalesce(m.valid_from,m.created_at) <= ? and (m.valid_until is null or m.valid_until > ?)))`

function bindings(key: string, opts: RecallOptions) {
  const at = opts.asOf ?? Number.MAX_SAFE_INTEGER
  return [key, opts.projectId ?? null, Number(opts.history === true && opts.asOf === undefined), at, at]
}

/**
 * The one query recall runs.
 *
 * `cross join` is load-bearing, not style. With a plain join and no
 * `sqlite_stat1` — which is the state of a store that has only ever been written
 * to — the planner drives from `memories` and probes the virtual table once per
 * row: measured at 53 ms per recall on 500 entries, against 0.6 ms when the FTS
 * index drives and each row is fetched by rowid. Pinning the order is what makes
 * it right without depending on statistics that would have to be refreshed and
 * would be wrong again the week they went stale.
 *
 * Exported because nothing observable tells those two plans apart: there is no
 * behaviour to assert, so the test reads this query's own query plan.
 */
export const RECALL_SQL = `
  select ${fields}
    from memories_fts
    cross join memories m on m.id = memories_fts.rowid
   where memories_fts match ?
     and ${visible}
   order by bm25(memories_fts), m.created_at desc
   limit ?
`

export class SqliteMemory implements Memory {
  private readonly db: DatabaseSync
  private readonly location: string
  private readonly debug: boolean
  private readonly insertStmt: StatementSync
  private readonly selectStmt: StatementSync
  private readonly listStmt: StatementSync
  private readonly forgetStmt: StatementSync
  private readonly factTextStmt: StatementSync
  private readonly touchStmt: StatementSync
  private readonly retextStmt: StatementSync
  private readonly vectorStmt: StatementSync
  private readonly setVectorStmt: StatementSync
  private readonly previousTurnStmt: StatementSync
  private readonly recentStmt: StatementSync
  private readonly conflictCheckStmt: StatementSync
  private readonly supersedeStmt: StatementSync
  private readonly exactStmt: StatementSync
  private readonly retextSourceStmt: StatementSync
  private readonly touchSourceStmt: StatementSync
  private readonly resolveConflictStmt: StatementSync
  private readonly clearConflictStmt: StatementSync
  private readonly embedder?: Embedder
  readonly coverage: boolean
  /** The fill-in, once per process. Nothing waits on it. */
  private filling: Promise<void> | null = null
  private readonly closeAbort = new AbortController()
  private closed = false
  /** One line per process is enough for an engine that is simply not up. */
  private warned = false
  private embedFailures = 0
  private embedRetryAt = 0

  constructor(options: SqliteMemoryOptions) {
    const { DatabaseSync } = loadSqlite()

    ensurePrivateDir(options.dir)
    this.location = sqliteMemoryFile(options.dir)
    this.db = new DatabaseSync(this.location)
    this.debug = options.debug ?? process.env.MILO_DEBUG === '1'
    this.embedder = options.embedder
    this.coverage = options.coverage ?? true

    // WAL, because the CLI and `milo serve` are two processes on one store and
    // the default rollback journal would make one of them wait on the other.
    this.db.exec('pragma journal_mode = WAL')
    this.db.exec('pragma synchronous = NORMAL')
    // And a busy timeout on top: two writers still contend, and without this the
    // loser gets `SQLITE_BUSY` instantly, which recall and the memory screen would
    // otherwise read as "nothing here".
    this.db.exec('pragma busy_timeout = 5000')
    this.db.exec(SCHEMA)
    this.addVectorColumn()
    this.transaction(() => {
      const columns = this.db.prepare('pragma table_info(memories)').all() as unknown as { name: string }[]
      if (!columns.some((column) => column.name === 'source_session')) this.db.exec('alter table memories add column source_session text')
      if (!columns.some((column) => column.name === 'source_quote')) this.db.exec('alter table memories add column source_quote text')
      for (const definition of ["category text not null default 'semantic'", 'project_id text', 'valid_from integer', 'valid_until integer', 'supersedes text', 'conflicts_with text', 'reviewed integer not null default 0']) {
        if (!columns.some(column => column.name === definition.split(' ')[0])) {
          this.db.exec(`alter table memories add column ${definition}`)
        }
      }
      if (!columns.some(column => column.name === 'valid_from')) {
        this.db.exec('update memories set valid_from = created_at')
      }
      this.db.exec('create index if not exists memories_previous on memories(scope, source_session) where valid_until is not null')
      this.db.exec('create index if not exists memories_conflicts on memories(scope, conflicts_with) where conflicts_with is not null')
      this.db.exec('create index if not exists memories_conflicts_active on memories(scope, conflicts_with, created_at desc, id desc, uid) where conflicts_with is not null and valid_until is null')
    })
    tightenDb(this.location)

    this.insertStmt = this.db.prepare(`
      insert into memories (uid, scope, text, tags, created_at, hash, valid_from, category,
        project_id, supersedes, conflicts_with, source_session, source_quote, reviewed)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.selectStmt = this.db.prepare(RECALL_SQL)
    this.listStmt = this.db.prepare(`
      select ${fields} from memories m
       where scope = ? and (? or project_id is null or project_id = ?) and (? or valid_until is null)
       order by created_at desc, id desc
       limit ? offset ?
    `)
    this.forgetStmt = this.db.prepare('delete from memories where uid = ? and scope = ?')
    // Compare against the whole scope, including older notes. Exact and lexical
    // duplicates must not reappear just because the store has grown.
    this.factTextStmt = this.db.prepare(
      `select uid, text from memories
        where scope = ? and project_id is ? and valid_until is null and reviewed = 0
        order by created_at desc, id desc`,
    )
    this.touchStmt = this.db.prepare('update memories set created_at = max(created_at, ?) where uid = ? and scope = ?')
    // The same fact said again at more length: the kept row takes the richer
    // text, and its vector is dropped so the embed pass rebuilds it for the new
    // words.
    this.retextStmt = this.db.prepare(
      'update memories set text = ?, hash = ?, created_at = ?, vector = null where uid = ? and scope = ?',
    )
    // Every vector of one layer, for the semantic side of a recall. A full scan
    // is the right shape at this size — measured at 2.5 ms over 5,000 notes of
    // 384 dimensions, against the milliseconds a vector index would add to every
    // write. The day a store is big enough for that to be wrong, this is the one
    // statement that changes.
    this.vectorStmt = this.db.prepare(
      `select m.id, m.vector from memories m where ${visible} and m.vector is not null`,
    )
    this.setVectorStmt = this.db.prepare('update memories set vector = ? where uid = ? and text = ?')
    this.previousTurnStmt = this.db.prepare(`select 1 from memories where scope = ? and source_session = ?
      and valid_until is not null and valid_until <= ? and length(source_quote) > 0
      and instr(?, source_quote) > 0 limit 1`)
    this.recentStmt = this.db.prepare(`select ${fields} from memories m where ${visible}
      order by created_at desc, id desc limit 8`)
    this.conflictCheckStmt = this.db.prepare(`select 1 from memories where uid = ? and scope = ?
      and project_id is ? and valid_until is null and (? is null or text = ?)`)
    this.supersedeStmt = this.db.prepare(`update memories set valid_until = ?, hash = 'archive:' || uid, conflicts_with = null
      where uid = ? and scope = ? and project_id is ? and valid_until is null
      and coalesce(valid_from,created_at) <= ? and (? is null or text = ?)`)
    this.exactStmt = this.db.prepare('select uid from memories where scope = ? and hash = ?')
    this.retextSourceStmt = this.db.prepare('update memories set source_session = ?, source_quote = ? where uid = ?')
    this.touchSourceStmt = this.db.prepare('update memories set source_session = ?, source_quote = ? where uid = ? and scope = ? and text = ?')
    this.resolveConflictStmt = this.db.prepare('update memories set created_at = max(created_at, ?), conflicts_with = case when conflicts_with = ? then null else conflicts_with end, supersedes = coalesce(supersedes, ?) where uid = ? and scope = ?')
    this.clearConflictStmt = this.db.prepare('update memories set conflicts_with = null where scope = ? and conflicts_with = ?')

    this.migrate()
    this.unify()
    // Started here and left: filling the store in is a model call per batch, and
    // the first turn after enabling this must not wait for the whole history.
    void this.ensureVectors()
  }

  async remember(scope: MemoryScope, items: MemoryInput[]): Promise<void> {
    const entries = items
      .map((item) => ({ ...item, text: item.text.trim() }))
      .filter((item) => item.text.length > 0)
    if (entries.length === 0) return

    const key = scopeKey(scope)
    const written = this.transaction(() => {
      if (this.db.prepare('select 1 from deleted_scopes where scope = ?').get(key)) return []
      return this.write(key, entries)
    })

    if (this.debug) console.error(`[memory] remember ${key}: +${entries.length}`)
    // After the write, never inside it: an embedding is a request, and holding
    // the transaction open across one would lock the other process out.
    await this.embedRows(written)
  }

  filterTurns(scope: MemoryScope, items: MemoryItem[], opts: RecallOptions): MemoryItem[] {
    if (!items.length || opts.history) return items
    // A superseded quote in the independent history index must not restore
    // the old value to current recall. The original log stays intact.
    const key = scopeKey(scope)
    const asOf = opts.asOf ?? Number.MAX_SAFE_INTEGER
    return items.filter(item => !item.source || !this.previousTurnStmt.get(key, item.source.session, asOf, item.text))
  }

  async related(scope: MemoryScope, texts: string[], projectId?: string): Promise<MemoryItem[]> {
    const key = scopeKey(scope)
    const found = new Map<string, MemoryItem>()
    const add = (row: Row) => found.set(row.uid, note(row))
    const opts = { projectId }
    for (const text of texts) {
      const match = toMatchQuery(text)
      if (match) {
        const rows = this.selectStmt.all(match, ...bindings(key, opts), 8) as unknown as Row[]
        rows.forEach(add)
      }
    }
    const vector = this.embedder && await this.queryVector(texts.join(' '))
    if (vector) this.nearest(key, vector, 8, opts).forEach(add)
    const recent = this.recentStmt.all(...bindings(key, opts)) as unknown as Row[]
    recent.forEach(add)
    return [...found.values()]
  }

  async recall(
    scope: MemoryScope,
    query: string,
    opts: RecallOptions = {},
  ): Promise<MemoryItem[]> {
    const limit = opts?.limit ?? 5
    const match = toMatchQuery(query)
    const key = scopeKey(scope)

    const items = (await this.rank(key, query, match, limit, opts))
      .slice(0, limit)
      .map((row, index) => ({
        ...note(row),
        score: 1 / (1 + index),
      }))

    if (this.debug) {
      console.error(`[memory] recall ${key} "${query.slice(0, 40)}": ${items.length} hit(s)`)
    }
    return items
  }

  private async rank(
    key: string,
    text: string,
    match: string | null,
    limit: number,
    opts: RecallOptions,
  ): Promise<Row[]> {
    const lexical = match ? this.select(key, match, limit, opts) : []
    const terms = tokenize(text)
    const covered = this.coverage ? keepCovered(lexical, terms) : lexical
    const full = covered.length >= limit && covered.every(({ text }) => {
      const words = tokenize(text)
      return [...terms].every(term => words.has(term))
    })
    if (!this.embedder || full || !terms.size) return covered

    const vector = await this.queryVector(text)
    if (!vector) return covered
    // Rank only retained lexical hits. A weak keyword tail must not re-enter
    // through the second index. Agreement gets the sum of both reciprocal ranks.
    const seen = new Set(lexical.map(row => row.uid))
    const scores = new Map(covered.map((item, index) => {
      const weight = specificMatch(terms, item.text) ? 1 : 0.5
      return [item.uid, { item, score: weight / (61 + index) }]
    }))
    const nearest = this.nearest(key, vector, limit + lexical.length, opts)
    nearest.forEach((item, index) => {
      const previous = scores.get(item.uid)
      if (!previous && seen.has(item.uid)) return
      scores.set(item.uid, { item, score: (previous?.score ?? 0) + 1 / (61 + index) })
    })
    return [...scores.values()].sort((a, b) => b.score - a.score).map(entry => entry.item)
  }

  /** The notes closest to the query, by cosine, best first. */
  private nearest(key: string, query: Float32Array, limit: number, opts: RecallOptions): Row[] {
    if (limit <= 0) return []
    let rows: VectorRow[]
    try {
      rows = this.vectorStmt.all(...bindings(key, opts)) as unknown as VectorRow[]
    } catch (error) {
      logWarn(`Could not rank memory vectors: ${errorMessage(error)}`)
      return []
    }
    const expectedBytes = query.length * 4
    const scratch = new Float32Array(query.length)
    const scratchBytes = new Uint8Array(scratch.buffer)
    const scored: { id: number; score: number }[] = []
    for (const row of rows) {
      const blob = row.vector
      if (!blob || blob.byteLength !== expectedBytes) continue
      // Copied into a reusable aligned buffer: driver bytes belong to SQLite and may be unaligned.
      scratchBytes.set(blob)
      const score = dot(query, scratch)
      if (score > 0) scored.push({ id: row.id, score })
    }
    if (scored.length === 0) return []
    scored.sort((a, b) => b.score - a.score)
    const floor = this.coverage ? scored[0]!.score * 0.5 : 0
    const winners: number[] = []
    for (const entry of scored) {
      if (entry.score < floor) break
      winners.push(entry.id)
      if (winners.length >= limit) break
    }
    if (winners.length === 0) return []
    const placeholders = winners.map(() => '?').join(', ')
    const fetched = this.db
      .prepare(`select m.id, ${fields} from memories m where m.id in (${placeholders})`)
      .all(...winners) as unknown as (Row & { id: number })[]
    const byId = new Map<number, Row>()
    for (const row of fetched) byId.set(row.id, row)
    return winners.flatMap((id) => {
      const row = byId.get(id)
      return row ? [row] : []
    })
  }

  /** The question's own vector, or null with no embedder or no answer from it. */
  private async queryVector(query: string): Promise<Float32Array | null> {
    const embedder = this.embedder
    if (!embedder) return null
    if (Date.now() < this.embedRetryAt) return null
    try {
      const vector = (await embedder.embed([truncate(query)], { timeoutMs: RECALL_EMBED_TIMEOUT_MS }))[0] ?? null
      this.embedFailures = 0
      this.embedRetryAt = 0
      return vector
    } catch (error) {
      this.embedFailures += 1
      if (this.embedFailures >= EMBED_BREAKER_THRESHOLD) {
        this.embedRetryAt = Date.now() + EMBED_BREAKER_COOLDOWN_MS
      }
      this.warnOnce(`could not embed a question: ${errorMessage(error)}`)
      return null
    }
  }

  /** Attaches vectors to rows the write has already put in the store. */
  private async embedRows(rows: { uid: string; text: string }[]): Promise<boolean> {
    const embedder = this.embedder
    if (!embedder || rows.length === 0 || this.closed) return true
    try {
      const vectors = await embedder.embed(rows.map((row) => truncate(row.text)))
      if (this.closed) return true
      this.transaction(() => {
        rows.forEach((row, index) => {
          const vector = vectors[index]
          // Zero-norm noise vectors cannot rank similarity; mark unusable so background
          // backfill advances past them instead of re-selecting them forever.
          if (vector && !isNoise(vector)) this.setVectorStmt.run(toBlob(vector), row.uid, row.text)
          else if (vector) this.markUnusable(row.uid, row.text)
        })
      })
      return true
    } catch (error) {
      if (this.closed) return true
      // The note is written and findable by its words; only its semantic side is
      // missing, and the next process tries again.
      this.warnOnce(`could not embed ${rows.length} note(s): ${errorMessage(error)}`)
      // Only a text the provider itself refuses is written off. A connection that
      // was not up yet, a key that is wrong or a rate limit all may pass next
      // time, and losing a note to one of those is worse than waiting.
      if (!(error instanceof InputRefusedError)) return false
      // A model that refuses one text refuses the whole request, so the batch is
      // tried again one note at a time: what it will not take is marked and left
      // behind rather than blocking the rest of the store on every run.
      if (rows.length === 1) {
        this.markUnusable(rows[0]!.uid, rows[0]!.text)
        return true
      }
      for (const row of rows) await this.embedRows([row])
      return true
    }
  }

  /**
   * Says a note was tried and cannot be embedded. A zero-length vector reads as
   * "no vector" everywhere — the similarity query filters by width — so the
   * fill-in stops offering this note and moves on to the rest of the store.
   */
  private markUnusable(uid: string, text: string): void {
    this.setVectorStmt.run(new Uint8Array(0), uid, text)
  }

  /**
   * Brings the store up to the embedder's model, once per process.
   *
   * A different model means every stored vector is in a space that cannot be
   * compared with the new one, so they are cleared and rewritten rather than
   * quietly measured against the wrong thing.
   */
  private ensureVectors(): Promise<void> {
    const embedder = this.embedder
    if (!embedder) return Promise.resolve()

    this.filling ??= (async () => {
      const stored = this.db.prepare('select value from meta where key = ?').get(EMBEDDED_KEY) as
        | { value?: string }
        | undefined
      if (stored?.value !== embedder.model) {
        this.transaction(() => {
          this.db.exec('update memories set vector = null')
          this.db
            .prepare('insert or replace into meta (key, value) values (?, ?)')
            .run(EMBEDDED_KEY, embedder.model)
        })
        if (this.debug) {
          console.error(`[memory] vectors were of ${stored?.value ?? 'no model'}; re-embedding`)
        }
      }

      const missing = this.db.prepare(
        'select uid, text from memories where vector is null order by created_at desc limit ?',
      )
      // The engine is started in the background on purpose, so the first batch can
      // land before it is listening. A batch that fails is tried again rather than
      // giving up: giving up here would leave every note written so far without a
      // vector until the next process, which is the whole store on the first run.
      let failures = 0
      while (failures < 3 && !this.closed) {
        const rows = missing.all(EMBED_BATCH) as unknown as { uid: string; text: string }[]
        if (rows.length === 0) break
        if (await this.embedRows(rows)) {
          failures = 0
          continue
        }
        failures += 1
        await delay(1_000 * failures, this.closeAbort.signal)
      }
    })().catch((error: unknown) => {
      logWarn(`could not fill in the embeddings: ${errorMessage(error)}`)
    })

    return this.filling
  }

  /** Waits for the fill-in. For tests and shutdown; no turn ever waits on it. */
  async whenEmbedded(): Promise<void> {
    await this.ensureVectors()
  }

  private warnOnce(message: string): void {
    if (this.warned) return
    this.warned = true
    logWarn(`${message} — recall keeps working on words alone`)
  }

  /**
   * Adds the vector column to a store made before there were embeddings. Beside
   * the schema rather than in it, so an older file is brought forward instead of
   * being refused.
   */
  private addVectorColumn(): void {
    const columns = this.db
      .prepare("select name from pragma_table_info('memories')")
      .all() as unknown as { name: string }[]
    if (columns.some((column) => column.name === 'vector')) return
    this.db.exec('alter table memories add column vector blob')
  }

  /**
   * Drops the raw turns a store written before this one kept.
   *
   * They were a copy of what the person typed, held in here so recall could read
   * their words and not only the facts the model chose to save. Recall reads the
   * history log now — every turn this install ever took, no cap — so the copy is
   * dead weight, and dropping it is what keeps this file small. Nothing is lost
   * that was not a copy: the log is where those sentences came from.
   */
  private dropTurns(): void {
    const columns = this.db.prepare("select name from pragma_table_info('memories')").all() as
      | { name: string }[]
    if (!columns.some((column) => column.name === 'kind')) return

    this.transaction(() => {
      this.db.exec("delete from memories where kind = 'said'")
      // The column is indexed; SQLite refuses to drop one that is.
      this.db.exec('drop index if exists memories_scope_kind')
      this.db.exec('alter table memories drop column kind')
    })
    if (this.debug) console.error('[memory] dropped the copied turns; recall reads the history now')
  }

  async list(scope: MemoryScope, opts?: NotePage): Promise<MemoryItem[]> {
    const query = opts?.query?.trim()
    // Browsing is a literal search, not recall: even short words and stopwords
    // are meaningful when the person is looking for a particular note.
    const terms = query?.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []
    const match = terms.map((term) => `"${term}"*`).join(' AND ')
    if (query && !match) return []
    const page = [scopeKey(scope), Number(opts?.projectId === undefined), opts?.projectId ?? null,
      Number(!opts?.activeOnly), opts?.limit ?? DEFAULT_LIST_LIMIT, opts?.offset ?? 0]
    const rows = (match
      ? this.db.prepare(`select ${fields}
          from memories_fts cross join memories m on m.id = memories_fts.rowid
          where memories_fts match ? and m.scope = ? and (? or m.project_id is null or m.project_id = ?) and (? or m.valid_until is null)
          order by m.created_at desc, m.id desc limit ? offset ?`)
          .all(match, ...page)
      : this.listStmt.all(...page)) as unknown as Row[]
    return rows.map(note)
  }

  async update(scope: MemoryScope, id: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const key = scopeKey(scope)
    const wanted = id.trim()
    const corrected = text.trim()
    if (!/^[0-9a-f-]{4,36}$/i.test(wanted)) return { ok: false, error: 'Invalid note id.' }
    if (!corrected) return { ok: false, error: 'A note cannot be empty.' }
    const changed = this.transaction(() => {
      const matches = this.db.prepare('select uid, text, project_id as projectId, valid_until as validUntil from memories where scope = ? and uid like ? limit 2')
        .all(key, `${wanted}%`) as unknown as { uid: string; text: string; projectId: string | null; validUntil: number | null }[]
      if (matches.length !== 1) return { ok: false as const, error: 'No unique note matches that id.' }
      const uid = matches[0]!.uid
      if (matches[0]!.text === corrected) return { ok: true as const, uid, unchanged: true }
      const hash = matches[0]!.validUntil === null ? hashOf(corrected, matches[0]!.projectId) : `archive:${uid}`
      const duplicate = this.db.prepare('select uid from memories where scope = ? and hash = ? and uid != ?')
        .get(key, hash, uid)
      if (duplicate) return { ok: false as const, error: 'Another note already has that text.' }
      this.db.prepare('update memories set text = ?, hash = ?, created_at = ?, vector = null, conflicts_with = null, source_session = null, source_quote = null where uid = ? and scope = ?')
        .run(corrected, hash, Date.now(), uid, key)
      this.clearConflictStmt.run(key, uid)
      return { ok: true as const, uid }
    })
    if (!changed.ok) return changed
    const uid = changed.uid
    if (!changed.unchanged) await this.embedRows([{ uid, text: corrected }])
    return { ok: true }
  }

  /**
   * Drops one note. The id may be only the front of one — a whole uuid is a lot
   * to type into a chat — and is accepted only while it names exactly one note,
   * which is what the two-row limit below is for.
   */
  async forget(scope: MemoryScope, id: string): Promise<boolean> {
    const key = scopeKey(scope)
    const wanted = id.trim()
    // The id goes into a LIKE, so it has to be an id and nothing else.
    if (!/^[0-9a-f-]{4,36}$/i.test(wanted)) return false

    const matches = this.db
      .prepare('select uid from memories where scope = ? and uid like ? limit 2')
      .all(key, `${wanted}%`) as unknown as { uid: string }[]
    if (matches.length !== 1) return false

    const removed = Number(this.forgetStmt.run(matches[0]!.uid, key).changes) > 0
    if (this.debug && removed) console.error(`[memory] forgot ${matches[0]!.uid}`)
    return removed
  }

  /**
   * Sweeps the store: drops every note the admission gate would refuse today, and
   * folds the notes that are the same fact told at two lengths — the junk and the
   * duplicates that accumulated before the gate and the fold existed.
   *
   * Nothing is dropped for its age: what goes is what is not a fact, or is a fact
   * already here in another wording. A real note survives this untouched, however
   * old.
   */
  async prune(scope: MemoryScope): Promise<{ dropped: number; folded: number }> {
    const key = scopeKey(scope)
    const upgraded: { uid: string; text: string }[] = []
    let counts = { dropped: 0, folded: 0 }

    try {
      counts = this.transaction(() => {
        const rows = this.db
          .prepare(
            `select uid, text, created_at as createdAt, source_session as sourceSession, source_quote as sourceQuote
               from memories
              where scope = ? and valid_until is null and project_id is null and supersedes is null and conflicts_with is null and reviewed = 0
              order by created_at asc, id asc`,
          )
          .all(key) as unknown as { uid: string; text: string; createdAt: number; sourceSession: string | null; sourceQuote: string | null }[]

        // What has survived so far, oldest first, so a duplicate folds into the
        // note that was already there rather than the other way round.
        interface KeptEntry {
          index: number
          uid: string
          words: Set<string>
        }
        const kept: KeptEntry[] = []
        const byWord = new Map<string, KeptEntry[]>()
        const indexWords = (entry: KeptEntry, entryWords: Set<string>, previous?: Set<string>) => {
          for (const word of entryWords) {
            if (previous?.has(word)) continue
            let bucket = byWord.get(word)
            if (!bucket) {
              bucket = []
              byWord.set(word, bucket)
            }
            bucket.push(entry)
          }
        }
        let dropped = 0
        let folded = 0
        for (const row of rows) {
          const words = contentWords(row.text)
          if (words.size === 0 || !this.keep(row.text)) {
            this.forgetStmt.run(row.uid, key)
            dropped += 1
            continue
          }

          const candidates = new Set<KeptEntry>()
          for (const word of words) {
            const bucket = byWord.get(word)
            if (!bucket) continue
            for (const entry of bucket) candidates.add(entry)
          }
          const ordered = candidates.size > 1 ? [...candidates].sort((a, b) => a.index - b.index) : [...candidates]
          let match: KeptEntry | undefined
          let fold: 'none' | 'same' | 'keep-existing' | 'upgrade' = 'none'
          for (const held of ordered) {
            const candidateFold = foldOf(held.words, words)
            if (candidateFold !== 'none') {
              match = held
              fold = candidateFold
              break
            }
          }
          if (!match) {
            const entry: KeptEntry = { index: kept.length, uid: row.uid, words }
            kept.push(entry)
            indexWords(entry, words)
            continue
          }

          // The duplicate goes before the survivor takes anything from it: an
          // upgrade writes the arriving row's hash, and the two would collide on
          // the `(scope, hash)` index while both are still there.
          this.forgetStmt.run(row.uid, key)
          if (fold === 'upgrade') {
            // The richer telling wins; the survivor's text is upgraded to it and
            // it is re-embedded below.
            this.retextStmt.run(row.text, hashOf(row.text), row.createdAt, match.uid, key)
            this.db.prepare('update memories set source_session = ?, source_quote = ? where uid = ?')
              .run(row.sourceSession, row.sourceQuote, match.uid)
            indexWords(match, words, match.words)
            match.words = words
            upgraded.push({ uid: match.uid, text: row.text })
          }
          folded += 1
        }
        return { dropped, folded }
      })
    } catch (error) {
      // A sweep that cannot run is a line in the log, never a turn taken down:
      // nothing here is on the path of a question. The transaction rolled back,
      // so nothing was dropped or folded whatever the counters had reached.
      logWarn(`could not prune memory: ${errorMessage(error)}`)
      return { dropped: 0, folded: 0 }
    }

    // After the write, never inside it: an embedding is a request, and holding the
    // transaction open across one would lock the other process out.
    if (upgraded.length > 0) await this.embedRows(upgraded)
    if (this.debug) console.error(`[memory] pruned ${key}: -${counts.dropped}, folded ${counts.folded}`)
    return counts
  }

  async deleteScope(scope: MemoryScope): Promise<number> {
    const key = scopeKey(scope)
    return this.transaction(() => {
      this.db.prepare('insert or replace into deleted_scopes (scope, deleted_at) values (?, ?)').run(key, Date.now())
      const removed = Number(this.db.prepare('delete from memories where scope = ?').run(key).changes ?? 0)
      if (this.debug && removed > 0) console.error(`[memory] deleted scope ${key}: -${removed}`)
      return removed
    })
  }

  /** For tests and shutdown: nothing else needs the handle. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.closeAbort.abort()
    this.db.close()
  }

  private select(scope: string, match: string, limit: number, opts: RecallOptions): Row[] {
    try {
      return this.selectStmt.all(match, ...bindings(scope, opts), limit) as unknown as Row[]
    } catch (error) {
      logWarn(`Could not search memories: ${errorMessage(error)}`)
      // Recall is on the path of every turn, so it is allowed to answer nothing
      // and is never allowed to take the turn down: a store that cannot be read
      // — locked by the other process, or damaged — costs one reply's context.
      return []
    }
  }

  private write(
    scope: string,
    items: (MemoryInput & { createdAt?: number })[],
  ): { uid: string; text: string }[] {
    const written: { uid: string; text: string }[] = []
    for (const item of items) {
      // The one gate: a line that is not a fact about the person never reaches
      // the store, whoever handed it over.
      if (!this.keep(item.text)) continue
      if (item.category === 'procedural' && !item.projectId) throw new Error('A project convention requires a project.')

      const at = item.observedAt ?? item.createdAt ?? Date.now()
      if (item.conflictsWith) {
        const current = this.conflictCheckStmt.get(
          item.conflictsWith, scope, item.projectId ?? null, item.reviewedText ?? null, item.reviewedText ?? null,
        )
        if (!current || item.supersedes) throw new Error('The conflicting note changed during review.')
      }
      if (item.supersedes) {
        const result = this.supersedeStmt.run(
          at, item.supersedes, scope, item.projectId ?? null, at, item.reviewedText ?? null, item.reviewedText ?? null,
        )
        if (!result.changes) throw new Error('The memory being replaced is no longer current in this project.')
        this.clearConflictStmt.run(scope, item.supersedes)
      }
      const hash = hashOf(item.text, item.projectId)
      // A semantic review can recognize a correction the word-set comparison
      // cannot. Respect that decision, while still collapsing exactly equal text.
      const exact = this.exactStmt.get(scope, hash) as { uid: string } | undefined
      if (exact && item.supersedes) {
        // Confirming an already-active note as the replacement of a conflicting
        // note settles the conflict without creating a duplicate row.
        this.resolveConflictStmt.run(at, item.supersedes, item.supersedes, exact.uid, scope)
        if (item.source) this.touchSourceStmt.run(item.source.session, item.source.quote, exact.uid, scope, item.text)
        continue
      }
      const same = exact ? { uid: exact.uid, upgrade: false }
        : item.preserveDistinct || item.supersedes || item.conflictsWith ? null : this.sameFact(scope, item.text, item.projectId)
      if (same) {
        if (same.upgrade) {
          // The new telling is the richer one: the note is upgraded to it, and
          // its vector is dropped so the embed pass rebuilds it for the new text.
          this.retextStmt.run(item.text, hash, at, same.uid, scope)
          this.retextSourceStmt.run(item.source?.session ?? null, item.source?.quote ?? null, same.uid)
          written.push({ uid: same.uid, text: item.text })
        } else {
          // Reinforced: it is the same fact, so recency follows the new telling
          // and the row that stays is the one already held.
          this.touchStmt.run(at, same.uid, scope)
          // Only the exact same note can inherit this source. A shorter
          // repetition may not support the richer text already kept.
          if (item.source) this.touchSourceStmt.run(item.source.session, item.source.quote, same.uid, scope, item.text)
        }
        continue
      }

      const uid = randomUUID()
      this.insertStmt.run(
        uid,
        scope,
        item.text,
        JSON.stringify(item.tags ?? []),
        at,
        hash,
        at,
        item.category ?? 'semantic',
        item.projectId ?? null,
        item.supersedes ?? null,
        item.conflictsWith ?? null,
        item.source?.session ?? null,
        item.source?.quote ?? null,
        Number(Boolean(item.preserveDistinct)),
      )
      written.push({ uid, text: item.text })
    }
    return written
  }

  /**
   * Whether a line is a fact worth admitting at all.
   *
   * The single admission gate — extracted facts and the `remember` tool alike
   * pass through here — so no caller can slip in a line that is not a note about
   * the person: a question the model answered and then filed, a line of the
   * assistant's own voice, or a `NONE`/placeholder the extraction leaked. Kept
   * deliberately narrow: it refuses what is obviously not a fact, never a durable
   * one that merely reads unusually.
   */
  private keep(text: string): boolean {
    const line = text.trim()
    if (line.length === 0) return false
    // A question is the model's, not the person's.
    if (line.endsWith('?')) return false
    // The `NONE` sentinel, and a lone `N` a prompt placeholder can leave glued to
    // a word — both artefacts of the extraction, never something a person said.
    if (NONE_SENTINEL.test(line)) return false
    if (PLACEHOLDER.test(line)) return false
    // The assistant's own voice: an offer, an acknowledgement, a plan of its own.
    if (ASSISTANT_VOICE.test(line)) return false
    return true
  }

  /**
   * The fact already kept that is the same as this one, if any, and whether this
   * telling is the richer of the two.
   *
   * Two notes are the same when they are built from the same words — punctuation,
   * order and filler aside — or when one's words are contained in the other's and
   * the difference is no correction. Containment is what folds a fact repeated at
   * two lengths ("Uso Omarchy." against "Uso Omarchy no Linux."), which equality
   * alone left as two notes; the guard is what keeps a correction out of it, where
   * the word gained or lost is the whole point ("… na segunda" against "… na
   * terça", a plain fact against the same fact negated).
   *
   * Not semantic: it cannot tell that "meu editor" and "o que uso para codar" are
   * about the same thing, and it does not try — that is meaning, not words.
   */
  private sameFact(scope: string, text: string, project?: string): { uid: string; upgrade: boolean } | null {
    const wanted = contentWords(text)
    if (wanted.size === 0) return null

    const rows = this.factTextStmt.all(scope, project ?? null) as unknown as { uid: string; text: string }[]
    for (const row of rows) {
      const fold = foldOf(contentWords(row.text), wanted)
      if (fold === 'upgrade') return { uid: row.uid, upgrade: true }
      if (fold === 'same' || fold === 'keep-existing') return { uid: row.uid, upgrade: false }
    }
    return null
  }

  /**
   * Brings across what the old JSON store left on disk, once per store. Guarded
   * by a row in `meta`, and non-destructive: the JSON files stay where they are,
   * so nothing is lost by the import.
   */
  private migrate(): void {
    this.dropTurns()
    const done = this.db.prepare('select value from meta where key = ?').get(MIGRATED_KEY)
    if (done) return

    const legacy = readLegacyMemory(path.dirname(this.location))

    this.transaction(() => {
      this.write(scopeKey(INSTALL_SCOPE), legacy)
      this.db
        .prepare('insert or replace into meta (key, value) values (?, ?)')
        .run(MIGRATED_KEY, new Date().toISOString())
    })

    if (this.debug && legacy.length > 0) {
      console.error(
        `[memory] migrated ${legacy.length} note(s) from the JSON store; the files are left in place`,
      )
    }
  }

  /**
   * Moves what was filed per conversation into the one scope an install uses,
   * once per store.
   *
   * Memory used to be filed per chat, so a store older than that has its notes
   * under `cli:main`, `telegram:<id>` and so on — and recall reads one scope now,
   * so without this they would never be found again. A store with nothing to
   * move still settles.
   */
  private unify(): void {
    const done = this.db.prepare('select value from meta where key = ?').get(UNIFIED_KEY)
    if (done) return

    const key = scopeKey(INSTALL_SCOPE)
    const moved = this.transaction(() => {
      // A row is unique per note inside a scope, so two conversations that carry
      // the same sentence collide the moment they share one — and the collapse
      // would fail on the unique index rather than lose a note. One row survives
      // each note: the install scope's if it has one already, then the oldest.
      // Bot-private scopes (`bot:*`) are never merged into the install scope.
      this.db
        .prepare(
          `delete from memories
            where scope <> ?
              and scope not like 'bot:%'
              and id in (
                select id from (
                  select id,
                         row_number() over (
                           partition by hash
                           order by (scope = ?) desc, id asc
                         ) as rank
                     from memories
                    where scope not like 'bot:%'
                )
                where rank > 1
              )`,
        )
        .run(key, key)

      const changes = Number(
        this.db.prepare("update memories set scope = ? where scope <> ? and scope not like 'bot:%'").run(key, key).changes,
      )
      this.db
        .prepare('insert or replace into meta (key, value) values (?, ?)')
        .run(UNIFIED_KEY, new Date().toISOString())
      return changes
    })

    if (this.debug && moved > 0) {
      console.error(`[memory] moved ${moved} item(s) into the install scope`)
    }
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('begin immediate')
    try {
      const result = run()
      this.db.exec('commit')
      return result
    } catch (error) {
      try {
        this.db.exec('rollback')
      } catch {
        // SQLite may have already rolled back automatically on constraint/busy errors.
      }
      throw error
    }
  }
}

/** What the setup screen shows: read straight off the file, no instance needed. */
export function sqliteMemoryStatus(location: string): MemoryStatus {
  const empty: MemoryStatus = {
    backend: 'sqlite',
    location,
    scopes: 0,
    facts: 0,
    bytes: 0,
  }
  if (!existsSync(location)) return empty

  let db: DatabaseSync | undefined
  try {
    db = new (loadSqlite().DatabaseSync)(location)
    const columns = db.prepare(`select name from pragma_table_info('memories')`).all() as Array<{ name: string }>
    const hasValidUntil = columns.some((col) => col.name === 'valid_until')
    const counts = db
      .prepare(
        hasValidUntil
          ? `select count(distinct case when valid_until is null then scope end) as scopes,
                    count(case when valid_until is null then 1 end) as facts
               from memories`
          : `select count(distinct scope) as scopes,
                    count(*) as facts
               from memories`,
      )
      .get() as { scopes: number; facts: number | null }
    return {
      ...empty,
      scopes: Number(counts.scopes ?? 0),
      facts: Number(counts.facts ?? 0),
      bytes: sizeOnDisk(location),
    }
  } catch {
    // A file that is not a store of ours is reported as empty rather than
    // throwing inside a settings screen.
    return { ...empty, bytes: sizeOnDisk(location) }
  } finally {
    db?.close()
  }
}

/**
 * The `NONE` sentinel the extraction answers with when it found nothing. A fact a
 * person said never carries it, so a line that does is the sentinel leaked mid-answer.
 */
const NONE_SENTINEL = /NONE/

/** A lone `N` used as a placeholder in a prompt, left glued to a word (`pc-N.png`). */
const PLACEHOLDER = /(^|[^A-Za-z0-9])N(?=[^A-Za-z0-9]|$)/

/**
 * Phrases only the assistant says — an offer, an acknowledgement, a plan of its
 * own. A wordlist, not true detection: it catches the lines a fact extraction
 * most often leaks, and nothing more.
 */
const ASSISTANT_VOICE =
  /\b(quer que eu|posso (ler|fazer|buscar|ajudar)|deixa eu|manda a[ií]|t[ôo] pronto|estou pronto|preciso de mais contexto|nada salvo ainda|fico no aguardo|me avise|posso ajudar|é só dizer)\b/i

/**
 * The words whose presence on one side only is a correction, not a retelling. A
 * fact that gains or loses a negation, or a number, is not the same fact said
 * twice — it is a different one, often the opposite.
 */
const CORRECTING = new Set(['não', 'nao', 'nunca', 'sem', 'never', 'not', 'nenhum', 'nenhuma'])

/** Whether the words one note has and the other does not make it a correction. */
function isCorrection(difference: Set<string>): boolean {
  for (const word of difference) {
    if (CORRECTING.has(word) || /\d/.test(word)) return true
  }
  return false
}

/** Whether every word of `sub` is in `sup`, with `sub` the smaller of the two. */
function isSubset(sub: Set<string>, sup: Set<string>): boolean {
  if (sub.size >= sup.size) return false
  for (const word of sub) if (!sup.has(word)) return false
  return true
}

/** The words in `sup` that `sub` does not have — the difference in a containment. */
function difference(sub: Set<string>, sup: Set<string>): Set<string> {
  const extra = new Set<string>()
  for (const word of sup) if (!sub.has(word)) extra.add(word)
  return extra
}

function sameWords(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const word of a) if (!b.has(word)) return false
  return true
}

/**
 * How a note already kept and a note arriving relate: the same words, one
 * contained in the other when the difference is no correction, or neither.
 *
 * `keep-existing` means the arriving note says nothing the kept one does not
 * already say; `upgrade` means the arriving one is the richer telling.
 */
type Fold = 'same' | 'keep-existing' | 'upgrade' | 'none'

function foldOf(kept: Set<string>, wanted: Set<string>): Fold {
  if (kept.size === 0 || wanted.size === 0) return 'none'
  if (kept.size === wanted.size) return sameWords(kept, wanted) ? 'same' : 'none'
  if (isSubset(wanted, kept)) {
    return isCorrection(difference(wanted, kept)) ? 'none' : 'keep-existing'
  }
  if (isSubset(kept, wanted)) {
    return isCorrection(difference(kept, wanted)) ? 'none' : 'upgrade'
  }
  return 'none'
}

/** Stored vectors are unit length, so closeness is the plain dot product. */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let i = 0; i < a.length; i += 1) sum += a[i]! * b[i]!
  return sum
}

function toBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength))
}

/** The head of a note: what fits, and what a question refers to anyway. */
const truncate = (text: string): string =>
  text.length > EMBED_CHARS ? text.slice(0, EMBED_CHARS) : text

const delay = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseTags(tags: string): string[] {
  try {
    const parsed = JSON.parse(tags)
    return Array.isArray(parsed) ? (parsed as string[]) : []
  } catch {
    return []
  }
}
