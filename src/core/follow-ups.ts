import { errorMessage } from '../util/errors.js'
import { logWarn } from '../util/log.js'
import type { Message, Provider } from './providers/types.js'

/**
 * How long follow-up generation may take before it is dropped.
 *
 * The turn is already finished and on screen: suggestions only appear once they
 * land, and starting the next turn cancels the call immediately.
 */
const DEFAULT_FOLLOW_UPS_TIMEOUT_MS = 15_000

/** Maximum number of quick-reply suggestions offered after a turn. */
const MAX_FOLLOW_UPS = 3

/** Maximum length of a single suggestion chip. */
const MAX_SUGGESTION_CHARS = 80

/** Bounds on the exchange sent to the model so long turns stay cheap and fast. */
const USER_EXCERPT_CHARS = 1_200
const ASSISTANT_EXCERPT_CHARS = 2_400

const FOLLOW_UPS_SYSTEM = `You suggest short, natural quick replies the person might tap to respond to the assistant's last message.

Write up to three suggestions, one per line, plain text only:
- When the assistant asked a confirmation or direct question, offer the clearest direct answers first (e.g. a clear yes and no, or the specific choices it offered).
- When the assistant finished explaining or doing something, offer natural, specific follow-up questions or concrete next steps.
- Always write in the exact same language the conversation uses.
- Keep each suggestion short and tap-friendly (ideally 2 to 8 words, never a paragraph).
- Do not invent files, commands, or facts not mentioned in the exchange.
- If no suggestion would genuinely help, answer with exactly NONE.

No numbering, no bullets, no quotes, no preamble, no blank lines.`

export interface FollowUpInput {
  provider: Provider
  model: string
  userText: string
  assistantText: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface LastExchange {
  userText: string
  assistantText: string
}

/**
 * Pulls the latest user prompt and assistant prose out of a session's messages.
 * Shared across every surface so web, iOS, CLI, Telegram and Discord ground
 * follow-up suggestions on the exact same exchange.
 */
export function extractLastExchange(messages: readonly Message[]): LastExchange | null {
  const assistantChunks: string[] = []
  let userText = ''
  let sawAssistant = false

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.internal) continue
    if (message.role === 'tool') continue
    if (message.role === 'assistant') {
      if (message.routine) {
        if (!sawAssistant) return null
        break
      }
      sawAssistant = true
      const prose = textOf(message)
      if (prose) assistantChunks.unshift(prose)
      continue
    }
    if (message.role === 'user') {
      if (!sawAssistant) return null
      userText = textOf(message)
      break
    }
  }

  const assistantText = assistantChunks.join('\n\n').trim()
  if (!assistantText) return null
  return { userText: userText.trim(), assistantText }
}

/**
 * Up to three dynamic quick-reply or follow-up suggestions for the just-finished
 * turn: [] when nothing is worth offering, and [] on any failure.
 */
export async function deriveFollowUps(input: FollowUpInput): Promise<string[]> {
  if (!input.assistantText.trim()) return []
  const text = await ask(input)
  if (text === null) return []
  const items = parseFollowUps(text)
  if (items.length === 0 && text.trim() && !/^none[.!]?$/i.test(text.trim())) {
    logWarn('the follow-up suggestions answer held no usable lines')
  }
  return items
}

/** Parses one suggestion per line, stripping accidental bullets/quotes and capping length. */
export function parseFollowUps(text: string): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  for (const rawLine of text.split('\n')) {
    const cleaned = rawLine
      .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '')
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned || /^none[.!]?$/i.test(cleaned)) continue
    if (cleaned.length > MAX_SUGGESTION_CHARS) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    items.push(cleaned)
    if (items.length >= MAX_FOLLOW_UPS) break
  }
  return items
}

function textOf(message: Message): string {
  return message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n')
}

function excerpt(text: string, limit: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= limit) return trimmed
  return `…${trimmed.slice(trimmed.length - limit)}`
}

function groundingText(input: FollowUpInput): string {
  const parts: string[] = []
  if (input.userText.trim()) {
    parts.push(`User:\n${excerpt(input.userText, USER_EXCERPT_CHARS)}`)
  }
  parts.push(`Assistant:\n${excerpt(input.assistantText, ASSISTANT_EXCERPT_CHARS)}`)
  return parts.join('\n\n')
}

async function ask(input: FollowUpInput): Promise<string | null> {
  const hinted = await stream(input, 'low')
  if (hinted.ok) return hinted.text

  if (hinted.aborted) {
    if (hinted.aborted === 'timeout') {
      logWarn(`follow-up suggestions took longer than ${input.timeoutMs ?? DEFAULT_FOLLOW_UPS_TIMEOUT_MS}ms and were dropped`)
    }
    return null
  }

  logWarn(`follow-up suggestions failed with the effort hint, asking again without it: ${hinted.error}`)
  const plain = await stream(input, undefined)
  if (plain.ok) return plain.text
  logWarn(`could not derive follow-up suggestions: ${plain.error}`)
  return null
}

async function stream(
  input: FollowUpInput,
  reasoningEffort: 'low' | undefined,
): Promise<{ ok: true; text: string } | { ok: false; aborted: 'timeout' | 'stopped' | null; error: string }> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, input.timeoutMs ?? DEFAULT_FOLLOW_UPS_TIMEOUT_MS)
  input.signal?.addEventListener('abort', abort, { once: true })

  let text = ''
  try {
    for await (const event of input.provider.stream({
      model: input.model,
      system: FOLLOW_UPS_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: groundingText(input) }] }],
      ...(reasoningEffort ? { reasoningEffort } : {}),
      signal: controller.signal,
    })) {
      if (event.type === 'text') text += event.delta
    }
    return { ok: true, text }
  } catch (error) {
    const aborted = !controller.signal.aborted
      ? null
      : input.signal?.aborted
        ? 'stopped'
        : 'timeout'
    return { ok: false, aborted, error: errorMessage(error) }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', abort)
  }
}
