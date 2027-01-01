export interface MemoryScope {
  gateway: string
  chatId: string
  userId?: string
}

/**
 * An address read back from disk. The chat field is named `chatId` everywhere now,
 * but records written before the rename say `conversationId`; read as absent, a
 * routine's old run would lose the chat it came from and an old job would forget
 * where to announce its end. The name is translated here, once, and the caller gets
 * the current shape.
 */
export function readScope(value: unknown): MemoryScope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const chatId = typeof raw.chatId === 'string' ? raw.chatId : raw.conversationId
  if (typeof raw.gateway !== 'string' || typeof chatId !== 'string') return undefined
  if (raw.userId !== undefined && typeof raw.userId !== 'string') return undefined
  return {
    gateway: raw.gateway,
    chatId,
    ...(typeof raw.userId === 'string' ? { userId: raw.userId } : {}),
  }
}

export const categories = ['semantic', 'preference', 'episodic', 'procedural'] as const
export type Category = typeof categories[number]

export type EvidenceStatus = 'unknown' | 'partial' | 'supported'

export interface RecallOptions {
  onEvidence?: (status: EvidenceStatus) => void
  limit?: number
  projectId?: string
  asOf?: number
  history?: boolean
}

interface Context {
  source?: { session: string; quote: string }
  category?: Category
  projectId?: string
  supersedes?: string
  conflictsWith?: string
}

export interface MemoryInput extends Context {
  /** Refuse a stale review if a person edited the note before the write. */
  reviewedText?: string
  observedAt?: number
  text: string
  /** The semantic review found a difference; do not fold it by word overlap. */
  preserveDistinct?: boolean
  tags?: string[]
}

export interface MemoryItem extends Context {
  validFrom?: number
  validUntil?: number
  id: string
  text: string
  createdAt: number
  tags?: string[]
  /**
   * 1 is the best match for the query, and it decreases from there. Comparable
   * within one reply, not across queries.
   */
  score?: number
}

/** What is actually in the store, for the setup screen. */
export interface MemoryStatus {
  backend: string
  /** The database file. */
  location: string
  scopes: number
  facts: number
  bytes: number
}

export interface NotePage {
  limit?: number
  offset?: number
  query?: string
  /** Omitted for administrative views across the install. */
  projectId?: string | null
  /** Exclude superseded notes before applying `limit`. */
  activeOnly?: boolean
}

export interface Memory {
  readonly coverage?: boolean
  filterTurns?(scope: MemoryScope, items: MemoryItem[], opts: RecallOptions): MemoryItem[]
  related?(scope: MemoryScope, texts: string[], projectId?: string): Promise<MemoryItem[]>
  remember(scope: MemoryScope, items: MemoryInput[]): Promise<void>
  recall(scope: MemoryScope, query: string, opts?: RecallOptions): Promise<MemoryItem[]>
  /**
   * What is kept, newest first — what `/memory` shows. `offset` skips that many,
   * so a caller can read the store a page at a time rather than all at once.
   */
  list(scope: MemoryScope, opts?: NotePage): Promise<MemoryItem[]>
  /**
   * Drops one note. A full id, or as much of the front of one as stays
   * unambiguous; false when nothing was removed.
   */
  forget(scope: MemoryScope, id: string): Promise<boolean>
  /** Corrects one note, preserving its identity. */
  update(scope: MemoryScope, id: string, text: string): Promise<{ ok: true } | { ok: false; error: string }>
  /**
   * Sweeps one scope: drops the notes the admission gate would refuse today, and
   * folds the notes that are the same fact in another wording. Nothing is dropped
   * for its age.
   */
  prune(scope: MemoryScope): Promise<{ dropped: number; folded: number }>
  /** Deletes all notes stored under a scope (used when removing a Crew bot). */
  deleteScope?(scope: MemoryScope): Promise<number>
}

/**
 * Where recall finds the person's own words.
 *
 * The store holds facts — what the model decided was worth keeping. What was
 * typed is in the history log, once, and this is the seam that lets a question be
 * answered from it without a second copy existing in the store. The log is the
 * long-term record: it outlives every session, `/clear` and compaction, and
 * nothing evicts it.
 */
export interface TurnSource {
  recall(scope: MemoryScope, query: string, opts?: RecallOptions): Promise<MemoryItem[]>
}

export function scopeKey(scope: MemoryScope): string {
  return [scope.gateway, scope.chatId, scope.userId].filter(Boolean).join(':')
}

/**
 * The scope an install's memory lives under.
 *
 * A Milo install belongs to one person, so notes are not filed per
 * conversation: what was said in the terminal is meant to be there in Telegram.
 * The conversation scope still decides which *transcript* a message belongs to —
 * that is the part that stays per chat.
 */
export const INSTALL_SCOPE: MemoryScope = { gateway: 'local', chatId: 'install' }

/**
 * Enough of a note's id to name it without pasting a whole uuid: the prefix a
 * surface shows beside a note, and the one the model is given so it can ask for
 * that exact note to be dropped. One number, so the id a person reads in
 * `/memory` is the id the model is handed.
 */
export const MEMORY_ID_CHARS = 8

/** The front of a note's id, as a surface and the prompt both read it. */
export function shortId(uid: string): string {
  return uid.slice(0, MEMORY_ID_CHARS)
}

export interface NoteAnnotationOptions {
  currentProject?: boolean
  projectName?: string
  when?: (ts: number) => string
}

/**
 * Status, scope and category labels for one stored note, shared across tools,
 * chat commands and Settings so every surface describes a note the same way.
 */
export function noteAnnotations(
  note: Pick<MemoryItem, 'category' | 'projectId' | 'validUntil' | 'conflictsWith'>,
  options?: NoteAnnotationOptions,
): string[] {
  const labels: string[] = []
  if (note.validUntil !== undefined) {
    labels.push(options?.when ? `superseded ${options.when(note.validUntil)}` : 'superseded')
  }
  if (note.conflictsWith) {
    labels.push(`conflicts with ${shortId(note.conflictsWith)}`)
  }
  if (note.projectId) {
    if (options?.currentProject) labels.push('current project')
    else if (options?.projectName) labels.push(`project ${options.projectName}`)
    else labels.push('project')
  }
  if (note.category && note.category !== 'semantic') {
    labels.push(note.category)
  }
  return labels
}
