import type { FileChange } from '../change.js'
import type { CrewAvatar } from '../crew-avatars.js'
import type { RoutineDelivery } from '../outgoing.js'

export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface TextPart {
  type: 'text'
  text: string
}

/** An image attached to an incoming user message. Bytes stay outside session files. */
export interface ImagePart {
  type: 'image'
  /** A vision model described this image for a model whose support is unknown. */
  analysisOnly?: boolean
  /** Kept in the transcript but excluded from automatic history replay. */
  contextOmitted?: boolean
  /** Rendered from a document for the model, not a separate user attachment. */
  derivedFromDocument?: boolean
  mimeType: ImageMime
  path: string
  name: string
}

/** An incoming document kept outside the session so it can be opened again. */
export interface DocumentPart {
  type: 'document'
  /** False when local checks show that this PDF exceeds native limits. */
  nativeEligible?: boolean
  mimeType: string
  path: string
  name: string
}

/** An audio attachment kept beside the transcript and sent inline to capable models. */
export interface AudioPart {
  type: 'audio'
  mimeType: string
  path: string
  name: string
}

/**
 * What the model thought before answering. It is kept with the transcript so a
 * session read back later still shows how the answer was reached, and it is not
 * part of the conversation the model is sent back — with one exception: the
 * Anthropic wire signs its thinking blocks and requires them echoed with every
 * follow-up request once thinking is on, so a part carrying a `signature` is
 * replayed as one, and any part without a signature is dropped on the way out.
 */
export interface ReasoningPart {
  type: 'reasoning'
  text: string
  /**
   * The provider's signature over this thought, when it gave one. Only the
   * Anthropic wire has one, and a thinking block is only replayable with it.
   */
  signature?: string
}

export interface ToolCallPart {
  type: 'tool-call'
  id: string
  name: string
  args: unknown
}

/** What every provider here accepts inline; anything else has to be converted first. */
export type ImageMime = 'image/png' | 'image/jpeg'

/**
 * A picture kept beside the transcript instead of inside it: the bytes live in
 * `~/.milo/images/` and the part carries the path. A screenshot is megabytes of
 * base64, and the session file is rewritten on every turn — inlining it would
 * make saving a session cost more than the model call that produced it.
 */
export interface ImageRef {
  mimeType: ImageMime
  path: string
  /** In-memory base64 image for active-turn-only tool results (never written to disk). */
  inlineData?: string
}

export interface ToolResultPart {
  type: 'tool-result'
  id: string
  name: string
  content: string
  isError?: boolean
  /** Pictures to show the model with this result. The wires inline them from disk or memory. */
  images?: ImageRef[]
  /**
   * Short summary that replaces `content` (and strips `images`) once the active turn ends,
   * keeping raw desktop screenshots and accessibility trees out of persisted transcripts.
   */
  persistedContent?: string
  /**
   * What the call changed in the files. Kept with the result so a session read
   * back from disk draws the same change the live turn did; the wires send
   * `content` to the model and ignore this.
   */
  change?: FileChange[]
  /**
   * Page title of a fetched resource, kept with the tool result so Sources
   * still shows the page title when a session is read back from disk.
   */
  title?: string
}

/**
 * A file delivered to this conversation out of band — a routine's picture or
 * document, kept so a chat read back later still shows it. It is not sent to the
 * model: the wires here build their blocks from the known part types and skip
 * this one, so what the person received is on the transcript without costing a
 * token on every request that follows.
 */
export interface FilePart {
  type: 'file'
  path: string
  name: string
  mimeType: string
}

export type AttachmentPart = ImagePart | DocumentPart

export type ContentPart = TextPart | ImagePart | DocumentPart | AudioPart | ReasoningPart | ToolCallPart | ToolResultPart | FilePart

export function isAttachmentPart(part: ContentPart): part is AttachmentPart {
  return part.type === 'document' || (part.type === 'image' && !part.derivedFromDocument)
}

/** Crew bot authorship carried on assistant messages across Sessions and surfaces. */
export interface BotAuthor {
  id: string
  name: string
  handle?: string
  avatar?: CrewAvatar
}

export interface Message {
  role: Role
  content: ContentPart[]
  /** Internal instruction supplied by Milo; sent to the model but hidden in transcripts. */
  internal?: 'verification' | 'job'
  /** The person's own text, without extracted attachment contents. */
  displayText?: string
  /** Media preparation notices shown with this turn. */
  mediaNotices?: string[]
  /**
   * When this message was said. Kept for the surfaces that show it — a session
   * read back from disk still knows when each turn happened — and ignored by the
   * wires, which build their blocks from `role` and `content` alone.
   */
  at?: number
  /**
   * How long the turn took to say anything, when that is worth saying, set on its
   * first message. It is what the line over a thought reports — "Thought for 8.2s" —
   * and it is kept for the same reason `at` is: a session read back from disk says
   * how long it thought, not only a turn the surface happened to watch. Display
   * state, like `at`, so the wires ignore it.
   */
  thoughtMs?: number
  /**
   * What the project's own checks answered after this turn, when the gate ran. Set on
   * the message the turn's answer landed on and kept for the same reason `at` is: the
   * card the live turn drew is drawn again when the session is read back, instead of an
   * opened conversation losing the one thing that said whether the work held. Display
   * state, like `at`, so the wires ignore it.
   */
  verification?: { ok: boolean; text: string }
  /**
   * A delivery a routine made into this conversation, when this message is one. It
   * is what lets a session read back from disk draw the card the live delivery drew
   * — signed with the routine's name and when it landed — instead of a plain answer
   * nobody appears to have asked for. Display state, like `at`, so the wires ignore it.
   */
  routine?: RoutineDelivery
  /** Crew bot that authored this assistant response, when one did. */
  bot?: BotAuthor
  /** Error message when a Crew bot response failed before completing. */
  error?: string
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'error'

/**
 * How hard a model is asked to think before answering. The values are the ones
 * the OpenAI wire names; a provider that does not know the field ignores it, and
 * one that rejects it fails loudly on the turn that asked for it.
 */
export const REASONING_EFFORTS = ['low', 'medium', 'high'] as const

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/**
 * What Milo asks for when the config says nothing. It used to send nothing at
 * all and let each provider and model pick — a value nobody could name, which
 * made "default" a label you could not read. Medium is the one the OpenAI wire
 * itself documents, so it is the one every request carries now.
 */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium'

/**
 * What the execution log should call this request, and where it came from. It is
 * carried on the request and read by `TracedProvider`, never by a provider: the
 * wires build their body from the fields they know and ignore this one.
 */
export interface TraceTag {
  /** Which kind of request this is — `chat`, `task`, `compaction`, `recap`, `derive`. */
  purpose: string
  /** The surface it serves, when one is behind it. Absent on a background call. */
  surface?: string
  /** The session's name (`calm-otter-7`), when the request belongs to one. */
  session?: string
  /** The turn that owns the request, when it was made in a session. */
  turn?: string
}

export interface ChatRequest {
  model: string
  messages: Message[]
  tools?: ToolSpec[]
  system?: string
  /** Per-turn volatile system sections sent after the cached `system` prefix. */
  systemDynamic?: string
  /** Stable session key for provider prompt-cache routing affinity. */
  cacheKey?: string
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
  /** Native PDFs are enabled only after the turn checks model and provider support. */
  nativePdf?: boolean
  /** For the execution log. Ignored by every provider. */
  trace?: TraceTag
  /**
   * Absent means the provider's own default — what every request sent before
   * this existed. A mechanical call (summarizing, recapping) has no reason to
   * think hard, and a reasoning model's default will.
   */
  reasoningEffort?: ReasoningEffort
  /**
   * How many tokens the Anthropic wire may spend thinking before answering.
   * Absent means thinking is off on that wire — a mechanical call leaves it
   * absent, so it pays no reasoning tax. The OpenAI wire ignores this and reads
   * `reasoningEffort` instead.
   */
  thinkingBudget?: number
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning-start' }
  | { type: 'reasoning'; delta: string; replayed?: boolean }
  | { type: 'reasoning-end'; durationMs?: number }
  | { type: 'reasoning-signature'; signature: string }
  | { type: 'tool-call'; id: string; name: string; args: unknown }
  | { type: 'usage'; inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
  | { type: 'done'; finishReason: FinishReason }

export interface Provider {
  readonly id: string
  /** This route implements native PDF input; model support is checked separately. */
  readonly nativePdf?: 'openai' | 'anthropic'
  stream(req: ChatRequest): AsyncIterable<StreamEvent>
}

export function parseToolArgs(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    return { __raw: raw }
  }
}
