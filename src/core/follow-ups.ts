import type { Message } from './providers/types.js'

/** Fence language tag the model uses for optional inline quick-reply suggestions. */
export const FOLLOW_UP_FENCE_TAG = 'suggestions'

/** Maximum number of quick-reply suggestions offered after a turn. */
const MAX_FOLLOW_UPS = 3

/** Maximum length of a single suggestion chip. */
const MAX_SUGGESTION_CHARS = 80

const OPEN = `\`\`\`${FOLLOW_UP_FENCE_TAG}`
const OPEN_RE = /^[ \t]{0,3}```suggestions[ \t]*\r?\n/m
const CLOSE_RE = /```/

/**
 * Prompt section teaching the model when and how to emit optional inline
 * quick-reply suggestions in the same response — zero extra requests.
 */
export const FOLLOW_UPS_SECTION = [
  '## Quick-reply suggestions',
  '- By default, end your reply with prose alone. Omit suggestions on closed answers, completed-action confirmations, or casual chat.',
  `- Only when your reply asks a direct question, requests confirmation, offers explicit choices, or has an obvious concrete next step, you may append a \`${FOLLOW_UP_FENCE_TAG}\` fence at the very end with 1 to ${MAX_FOLLOW_UPS} short, tap-friendly replies (one per line, 2–8 words each, in the same language as the conversation):`,
  `\`\`\`${FOLLOW_UP_FENCE_TAG}`,
  'Yes, go ahead',
  'No, keep them',
  '```',
  '- Never suggest generic filler ("Thanks", "OK", "Got it", "Tell me more"). Write nothing after the closing fence.',
].join('\n')

export type FollowUpFencePart =
  | { kind: 'text'; text: string }
  | { kind: 'follow-ups'; items: string[] }

/**
 * Splits an answer's text stream so an optional trailing `suggestions` fence is
 * lifted out as structured quick-reply chips and never leaks into visible prose.
 */
export class FollowUpFence {
  private held = ''
  private inside = false

  push(delta: string): FollowUpFencePart[] {
    this.held += delta
    const parts: FollowUpFencePart[] = []
    for (;;) {
      if (this.inside) {
        const close = CLOSE_RE.exec(this.held)
        if (!close) return parts
        const body = this.held.slice(0, close.index)
        const lineEnd = this.held.indexOf('\n', close.index)
        this.held = lineEnd === -1 ? '' : this.held.slice(lineEnd + 1)
        this.inside = false
        const items = parseFollowUps(body)
        if (items.length > 0) parts.push({ kind: 'follow-ups', items })
        continue
      }

      const open = OPEN_RE.exec(this.held)
      if (open) {
        if (open.index > 0) {
          const before = this.held.slice(0, open.index).replace(/\s+$/, '')
          if (before) parts.push({ kind: 'text', text: before })
        }
        this.held = this.held.slice(open.index + open[0].length)
        this.inside = true
        continue
      }

      const hold = tailThatCouldOpen(this.held)
      const safe = this.held.length - hold
      if (safe > 0) {
        parts.push({ kind: 'text', text: this.held.slice(0, safe) })
        this.held = this.held.slice(safe)
      }
      return parts
    }
  }

  finish(): FollowUpFencePart[] {
    const rest = this.held
    this.held = ''
    if (!rest) return []
    if (this.inside) {
      this.inside = false
      const items = parseFollowUps(rest)
      return items.length > 0 ? [{ kind: 'follow-ups', items }] : []
    }
    return [{ kind: 'text', text: rest }]
  }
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

/** Strips any `suggestions` fence from stored text and returns both the clean prose and items. */
export function stripFollowUps(text: string): { text: string; followUps: string[] } {
  const fence = new FollowUpFence()
  let clean = ''
  let followUps: string[] = []
  for (const part of [...fence.push(text), ...fence.finish()]) {
    if (part.kind === 'text') clean += part.text
    else followUps = part.items
  }
  return { text: clean, followUps }
}

/**
 * Extracts follow-up suggestions from the latest non-routine assistant turn in
 * a persisted session so reloads and reconnects restore the active chips.
 */
export function followUpsOf(messages: readonly Message[]): string[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.internal) continue
    if (message.role === 'user') return []
    if (message.role === 'tool') continue
    if (message.role === 'assistant') {
      if (message.routine) return []
      let found: string[] = []
      for (const part of message.content) {
        if (part.type !== 'text') continue
        const { followUps } = stripFollowUps(part.text)
        if (followUps.length > 0) found = followUps
      }
      return found
    }
  }
  return []
}

/**
 * How many trailing characters of `text` could still become a ` ```suggestions\n `
 * opening fence once the next chunk arrives.
 */
function tailThatCouldOpen(text: string): number {
  const lineStart = text.lastIndexOf('\n') + 1
  const line = text.slice(lineStart)
  const trimmed = line.replace(/^[ \t]{0,3}/, '')
  if (trimmed.length === 0) return line.length
  if (OPEN.startsWith(trimmed)) return line.length
  if (trimmed.startsWith(OPEN) && /^[ \t]*\r?$/.test(trimmed.slice(OPEN.length))) {
    return line.length
  }
  return 0
}
