import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { errorMessage } from '../util/errors.js'
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, tightenPrivateFile } from '../util/fs.js'
import { logWarn } from '../util/log.js'
import { historyDir } from './config/paths.js'
import { redactSecrets, redactSecretsInValue } from './secrets.js'

/**
 * One line of the log. Everything a reader needs, so a search never has to join
 * two entries to answer a question.
 */
export interface HistoryEntry {
  /** ISO timestamp of the event itself, not of the turn it belongs to. */
  at: string
  /** The session's name (`calm-otter-7`), and the address it came from. */
  session: string
  projectId?: string
  /** True when the entry belongs to a bot running with `private` or `off` memory. */
  privateMemory?: boolean
  scope: string
  kind: 'user' | 'assistant' | 'tool'
  text?: string
  reasoning?: string
  tool?: { name: string; args: unknown; result?: string; isError?: boolean }
}

export interface HistoryWriter {
  append(entries: HistoryEntry[]): void
}

const FILE_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const DEFAULT_DAYS = 30
const DEFAULT_LIMIT = 20

function sanitizeHistoryEntry(entry: HistoryEntry): HistoryEntry {
  return {
    ...entry,
    ...(entry.text !== undefined ? { text: redactSecrets(entry.text).text } : {}),
    ...(entry.reasoning !== undefined ? { reasoning: redactSecrets(entry.reasoning).text } : {}),
    ...(entry.tool
      ? {
          tool: {
            ...entry.tool,
            args: redactSecretsInValue(entry.tool.args),
            ...(entry.tool.result !== undefined ? { result: redactSecrets(entry.tool.result).text } : {}),
          },
        }
      : {}),
  }
}

/**
 * The long-term record: one JSONL file per day under `~/.milo/history`. Sessions
 * are the working state — they get cleared, compacted and deleted — and this is
 * what survives them, for a person reading back and for the model searching.
 */
export const fileHistory: HistoryWriter = {
  append(entries: HistoryEntry[]): void {
    if (entries.length === 0) return
    try {
      const dir = historyDir()
      mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
      const file = path.join(dir, `${dayOf(new Date())}.jsonl`)
      appendFileSync(file, entries.map((entry) => `${JSON.stringify(sanitizeHistoryEntry(entry))}\n`).join(''), {
        mode: PRIVATE_FILE_MODE,
      })
      tightenPrivateFile(file)
    } catch (error) {
      // A log that cannot be written must never take a turn down with it.
      logWarn(`could not write the history: ${errorMessage(error)}`)
    }
  },
}

export interface HistorySearchOptions {
  /** How many of the most recent day-files to read. */
  days?: number
  /** Most entries to return. */
  limit?: number
  /** Only entries from this session (`calm-otter-7`). */
  session?: string
  /** Where the log lives; the app's data directory by default. */
  dir?: string
}

/** Entries mentioning every term, newest first. */
export function searchHistory(query: string, options: HistorySearchOptions = {}): HistoryEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []

  const limit = options.limit ?? DEFAULT_LIMIT
  const hits: HistoryEntry[] = []
  const asciiTerms = terms.filter(isPlainAsciiTerm)
  const sessionNeedle = options.session ? JSON.stringify(options.session) : undefined

  for (const file of historyFiles(options.dir ?? historyDir(), options.days ?? DEFAULT_DAYS)) {
    const lines = readRawLines(file)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!
      if (line.trim() === '') continue
      if (sessionNeedle && !line.includes(sessionNeedle)) continue
      if (asciiTerms.length > 0) {
        const lower = line.toLowerCase()
        if (!asciiTerms.every((term) => lower.includes(term))) continue
      }
      let entry: HistoryEntry
      try {
        entry = JSON.parse(line) as HistoryEntry
      } catch {
        continue
      }
      if (options.session && entry.session !== options.session) continue
      if (entry.privateMemory === true) continue
      if (!matches(entry, terms)) continue
      hits.push(entry)
      if (hits.length >= limit) return hits
    }
  }

  return hits
}

/**
 * Every entry of one session, oldest first, across however many days it spans.
 *
 * All of them, not the last 30 days `searchHistory` reads: an export is about
 * the whole conversation, and a session picked up again after a month is still
 * one conversation. Nothing is sorted here — the log is appended in the order
 * things happened, and that order is the truthful one.
 */
export function readSession(id: string, options: { dir?: string } = {}): HistoryEntry[] {
  const dir = options.dir ?? historyDir()
  const files = historyFiles(dir, Number.POSITIVE_INFINITY).reverse()
  const entries: HistoryEntry[] = []
  const needle = JSON.stringify(id)
  for (const file of files) {
    for (const line of readRawLines(file)) {
      if (line.trim() === '' || !line.includes(needle)) continue
      try {
        const entry = JSON.parse(line) as HistoryEntry
        if (entry.session === id) entries.push(entry)
      } catch {
        // A torn last line — the process died mid-append — is not worth failing over.
      }
    }
  }
  return entries
}

/** One thing said, as a peek reads it: which side said it, and the words. */
export interface PeekLine {
  /** The side that said it — the person, or Milo. */
  who: 'you' | 'milo'
  /** The words as they were logged, cut to what a card holds. */
  text: string
}

/**
 * How many lines a peek shows, and how long one may be. Three is what a card holds under
 * its own heading, and the cut is the one the history search already makes of a line it
 * draws for a screen.
 */
const PEEK_LINES = 3
const PEEK_CHARS = 240

/**
 * Where a session left off: the last few things said, oldest first.
 *
 * Read from the newest end of the log, and no further than the lines it returns, so a
 * conversation spanning months costs a peek no more than the peek shows. A call is left
 * out — a peek shows what the two sides said to each other, and a tool call is neither —
 * and so is a line with no words in it.
 */
export function peekSession(id: string, options: { dir?: string } = {}): PeekLine[] {
  const dir = options.dir ?? historyDir()
  const lines: PeekLine[] = []
  const needle = JSON.stringify(id)
  for (const file of historyFiles(dir, Number.POSITIVE_INFINITY)) {
    const rawLines = readRawLines(file)
    for (let i = rawLines.length - 1; i >= 0; i -= 1) {
      const line = rawLines[i]!
      if (line.trim() === '' || !line.includes(needle)) continue
      let entry: HistoryEntry
      try {
        entry = JSON.parse(line) as HistoryEntry
      } catch {
        continue
      }
      if (entry.session !== id) continue
      const who = entry.kind === 'user' ? 'you' : entry.kind === 'assistant' ? 'milo' : undefined
      if (who === undefined) continue
      const text = (entry.text ?? '').trim()
      if (text === '') continue
      lines.push({ who, text: text.length > PEEK_CHARS ? `${text.slice(0, PEEK_CHARS - 1)}…` : text })
      if (lines.length >= PEEK_LINES) return lines.reverse()
    }
  }
  return lines.reverse()
}

/** Every day-file on disk, oldest first, as `YYYY-MM-DD`. Nothing when there is none. */
export function historyDays(dir: string = historyDir()): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => FILE_NAME.test(name))
      .sort()
      .map((name) => name.slice(0, 10))
  } catch {
    return []
  }
}

export interface HistoryStatus {
  /** Where the log lives. */
  dir: string
  /** Day-files on disk. */
  files: number
  /** What they cost together, the way `du` would read them. */
  bytes: number
  /** The oldest and newest day-files, when there are any. */
  oldest?: string
  newest?: string
}

/**
 * What the log costs. A readout, not a policy: Milo never trims the log on its
 * own — it is the record — so this is the number a person trims from, by hand.
 */
export function historyStatus(dir: string = historyDir()): HistoryStatus {
  const days = historyDays(dir)
  let bytes = 0
  for (const day of days) {
    try {
      bytes += statSync(path.join(dir, `${day}.jsonl`)).size
    } catch {
      // A file that vanished mid-count is simply not counted.
    }
  }
  return {
    dir,
    files: days.length,
    bytes,
    ...(days.length > 0 ? { oldest: days[0], newest: days[days.length - 1] } : {}),
  }
}

/**
 * Deletes every day-file from before `before` (`YYYY-MM-DD`) and returns the days
 * removed. The deliberate way to shrink the log: nothing calls it but
 * `milo history trim`, which asks first.
 */
export function trimHistory(before: string, dir: string = historyDir()): string[] {
  const removed: string[] = []
  for (const day of historyDays(dir)) {
    if (day >= before) continue
    try {
      rmSync(path.join(dir, `${day}.jsonl`), { force: true })
      removed.push(day)
    } catch {
      // Left in place and left out of the report: it is not gone.
    }
  }
  return removed
}

/** The day-files worth reading, newest first. A missing directory is no history. */
function historyFiles(dir: string, days: number): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => FILE_NAME.test(name))
      .sort()
      .reverse()
      .slice(0, days)
      .map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

/** Raw lines of a JSONL file, oldest first. Empty when unreadable. */
function readRawLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n')
  } catch {
    return []
  }
}

/**
 * Terms that cannot be JSON-escaped differently can pre-filter raw JSONL lines
 * before `JSON.parse`; non-ASCII or quote/backslash terms fall through to parse.
 */
function isPlainAsciiTerm(term: string): boolean {
  return /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(term)
}

function matches(entry: HistoryEntry, terms: string[]): boolean {
  const haystack = searchableText(entry)
  return terms.every((term) => haystack.includes(term))
}

/** Everything about an entry that is worth searching, as one lowercase string. */
function searchableText(entry: HistoryEntry): string {
  return [
    entry.text ?? '',
    entry.reasoning ?? '',
    entry.scope,
    entry.tool?.name ?? '',
    entry.tool ? safeJson(entry.tool.args) : '',
    entry.tool?.result ?? '',
  ]
    .join('\n')
    .toLowerCase()
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/** The local day, so "today's file" is the day the person writing it is in. */
export function dayOf(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
