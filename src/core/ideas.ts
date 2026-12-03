import { errorMessage } from '../util/errors.js'
import { logWarn } from '../util/log.js'
import type { Provider } from './providers/types.js'

/**
 * How long the home's idea generation may take before it is dropped.
 *
 * Nobody is waiting on this: the welcome screen is drawn from the standing four
 * the moment it appears, and the ideas arrive only to replace them. It is a small
 * request — four short lines — but small is tokens, not wall-clock: a real provider
 * answers even a short call in a dozen seconds or more, and a 10s budget cut almost
 * every one. The budget is set to clear that. A call that still overruns leaves the
 * standing four exactly where they were, and a turn that starts cuts it at once.
 */
const DEFAULT_IDEAS_TIMEOUT_MS = 30_000

/** The most ideas the welcome screen has room for. */
const MAX_IDEAS = 4

/** How many notes are read as grounding. Beyond this the list only adds noise. */
const GROUNDING_NOTES = 40

const IDEAS_SYSTEM = `You suggest what a person might want to do next with their coding assistant, from what is known about them.

Write up to four ideas, one per line, each in the form:
Title | the message the person would send | sf:the-icon-name

All three parts are required on every line (never put the icon name in place of the message). A title is a few words at most — "Investigate the deploy failure", "Tidy the memory list". After the first pipe comes the sentence the assistant will receive: specific and short, in the language of the person's own work. The line ends with "sf:" and the name of an SF Symbol — an Apple system icon such as "envelope", "checklist" or "chart.line.uptrend.xyaxis" — the one you think fits the idea and looks best beside it.

Use the notes and recent sessions as context to propose useful, distinct next steps the person has not already asked for. Do not repeat or rephrase a past request, even if it appears as a session title. A related follow-up is welcome when it adds a genuinely different action; do not assume a past task failed or remains unfinished. Use session summaries when available to understand what has already been done. Never invent a file, a project or a fact that is not there. If no fresh idea is worth offering, answer with exactly NONE. No preamble, no numbering, no blank lines.`

/** One card the welcome screen may draw from a generated idea. */
export interface Idea {
  title: string
  prompt: string
  /**
   * The SF Symbol the card wears, when the model named one. Only the phone draws it —
   * the browser keeps its own fixed set — so the field is optional, and its absence
   * costs nothing.
   */
  symbol?: string
}

export interface IdeaInput {
  provider: Provider
  model: string
  /** What Milo keeps about the person, newest first. */
  notes: string[]
  /** The most recent sessions that spoke, newest first. */
  sessions: { title?: string; preview?: string; recap?: string }[]
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * Up to four ideas for the home, as a model reads them from what Milo knows: []
 * when there is nothing worth offering, and [] on any failure.
 *
 * The one-shot counterpart of `deriveFacts`, and it fails the same quiet way. It
 * runs behind a screen that is already drawn, so a slow, refused or broken call
 * costs the standing four nothing.
 */
export async function deriveIdeas(input: IdeaInput): Promise<Idea[]> {
  const text = await ask(input)
  if (text === null) return []
  const ideas = parseIdeas(text)
  // A model that answered with prose instead of the asked-for lines is a failure
  // worth seeing — the standing four stay, but not without saying why.
  if (ideas.length === 0 && text.trim() && !/^none[.!]?$/i.test(text.trim())) {
    logWarn('the home-ideas answer held no usable lines; the standing four stay')
  }
  return ideas
}

/** Matches an SF Symbol token (e.g. `checklist`, `arrow.triangle.2.circlepath`), never prose. */
const SF_SYMBOL_TOKEN = /^(?:sf:)?[a-z][a-z0-9]*(?:\.[a-z0-9]+)*$/i

/** The model's lines as cards, dropping anything not written in the shape asked for. */
function parseIdeas(text: string): Idea[] {
  const ideas: Idea[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/^\s*[-*•]\s*/, '').trim()
    if (!trimmed || /^none[.!]?$/i.test(trimmed)) continue
    const pipe = trimmed.indexOf('|')
    if (pipe === -1) continue
    const title = trimmed.slice(0, pipe).trim()
    let rest = trimmed.slice(pipe + 1)
    // The line ends with ` | sf:<name>` (or a bare trailing SF Symbol when the model
    // drops `sf:`). What precedes it is the message, which may itself hold a pipe.
    const mark = rest.match(/\|\s*sf:([a-z0-9.]+)\s*$/i)
      ?? rest.match(/\|\s*([a-z][a-z0-9]*(?:\.[a-z0-9]+)+)\s*$/i)
    let symbol: string | undefined
    if (mark?.[1]) {
      symbol = mark[1].toLowerCase()
      rest = rest.slice(0, mark.index ?? rest.length)
    }
    const prompt = rest.trim()
    // Reject lines where the model omitted the prompt and put an SF Symbol (or single
    // icon token) in the second column instead.
    if (!title || !prompt || (!/\s/.test(prompt) && SF_SYMBOL_TOKEN.test(prompt))) continue
    ideas.push(symbol ? { title, prompt, symbol } : { title, prompt })
    if (ideas.length >= MAX_IDEAS) break
  }
  return ideas
}

/**
 * Two attempts, the same way fact extraction does it: asking for `low` effort
 * keeps the call cheap, and a provider that rejects the field still gets asked
 * once without it rather than silently never offering ideas. A call cut off by
 * its own budget is not retried — it would be cut off the same way.
 */
async function ask(input: IdeaInput): Promise<string | null> {
  const hinted = await stream(input, 'low')
  if (hinted.ok) return hinted.text

  if (hinted.aborted) {
    if (hinted.aborted === 'timeout') {
      logWarn(`home ideas took longer than ${input.timeoutMs ?? DEFAULT_IDEAS_TIMEOUT_MS}ms and were dropped`)
    }
    return null
  }

  logWarn(`home ideas failed with the effort hint, asking again without it: ${hinted.error}`)
  const plain = await stream(input, undefined)
  if (plain.ok) return plain.text
  logWarn(`could not derive home ideas: ${plain.error}`)
  return null
}

/**
 * One attempt. `aborted` says the attempt was cut off rather than answered or
 * refused — by its own budget (`timeout`), or because the turn it belongs to was
 * stopped (`stopped`) — and neither is a fact about the request worth a retry.
 */
async function stream(
  input: IdeaInput,
  reasoningEffort: 'low' | undefined,
): Promise<{ ok: true; text: string } | { ok: false; aborted: 'timeout' | 'stopped' | null; error: string }> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, input.timeoutMs ?? DEFAULT_IDEAS_TIMEOUT_MS)
  input.signal?.addEventListener('abort', abort, { once: true })

  let text = ''
  try {
    for await (const event of input.provider.stream({
      model: input.model,
      system: IDEAS_SYSTEM,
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

/** What the model is given to ground the ideas in: the notes, then the sessions. */
function groundingText(input: IdeaInput): string {
  const notes = input.notes.slice(0, GROUNDING_NOTES)
  const lines: string[] = []
  if (notes.length > 0) lines.push('What is known about the person:', ...notes.map((note) => `- ${note}`))
  const sessions = input.sessions.map((session) => {
    const title = (session.title || session.preview || session.recap || '').trim()
    const recap = session.recap?.trim()
    return recap && recap !== title ? `- ${title}\n  Summary: ${recap}` : title ? `- ${title}` : ''
  }).filter(Boolean)
  if (sessions.length > 0) lines.push('', 'Recent sessions (past requests, not suggestions to repeat):', ...sessions)
  return lines.join('\n')
}
