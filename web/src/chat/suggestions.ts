/** The marks a card may wear; kept a plain union so this file stays pure. */
export type SuggestionIcon = 'history' | 'spark' | 'file' | 'terminal' | 'settings' | 'mail' | 'list-check' | 'repeat'

export interface Suggestion {
  icon: SuggestionIcon
  title: string
  detail: string
  /** Sent as a message when the card is pressed; absent when it acts instead. */
  prompt?: string
  /** An action id to run, e.g. `resume:<session id>`. */
  action?: string
}

export interface SuggestInput {
  /** Saved sessions, newest first, as the sidebar lists them. */
  sessions: { id: string; title?: string; preview: string; messageCount: number; recap?: string }[]
  /** Ideas the model drew from what Milo knows; null until they arrive. */
  ideas?: { title: string; prompt: string; symbol?: string }[] | null
  /** The session on screen, which is never offered back to itself. */
  currentId?: string
}

/** Maps an optional SF Symbol name from `deriveIdeas` to a web suggestion icon. */
function iconForSymbol(symbol?: string): SuggestionIcon {
  if (!symbol) return 'spark'
  const s = symbol.toLowerCase()
  if (s.includes('checklist') || s.includes('checkmark') || s.startsWith('list.')) return 'list-check'
  if (s.includes('envelope') || s.includes('mail') || s.includes('tray')) return 'mail'
  if (s.includes('circlepath') || s.includes('repeat') || s.includes('clockwise')) return 'repeat'
  if (s.includes('terminal') || s.includes('chevron.left.forwardslash') || s.includes('hammer') || s.includes('wrench')) return 'terminal'
  if (s.includes('doc') || s.includes('folder')) return 'file'
  if (s.includes('gear') || s.includes('slider')) return 'settings'
  return 'spark'
}

/**
 * The cards on the welcome screen, drawn from what is actually here: the last
 * conversation, opened again with one press, and the ideas the model drew from
 * what Milo knows. One recent session, not several: the rest of the sidebar is a
 * press away, so the screen spends its slots on what is new — the ideas — instead
 * of listing what is already in front of the person.
 */
export function buildSuggestions({ sessions, ideas, currentId }: SuggestInput): Suggestion[] {
  const cards: Suggestion[] = []

  for (const session of sessions) {
    if (cards.length >= 1) break
    if (session.id === currentId || session.messageCount === 0) continue
    const label = session.title || session.preview || session.recap
    if (!label) continue
    cards.push({ icon: 'history', title: label, detail: 'Pick up where you left off', action: `resume:${session.id}` })
  }

  const generated: Suggestion[] = (ideas ?? []).map((idea) => ({
    icon: iconForSymbol(idea.symbol),
    title: idea.title,
    detail: idea.prompt,
    prompt: idea.prompt,
  }))

  for (const idea of generated) {
    if (cards.length >= 4) break
    if (cards.some((card) => card.title === idea.title)) continue
    cards.push(idea)
  }

  return cards.slice(0, 4)
}
