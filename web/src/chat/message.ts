import type { ActionRow, SessionCardItem, TranscriptMessage, TurnWaitPhase } from '@protocol'

/**
 * One row of a conversation on a screen: what the server sent, plus what the page
 * knows about it while the turn is being drawn.
 *
 * Its own module because it is named by both the renderer and the fold of agent
 * events — and the fold is asked for by tests that have no DOM to give it.
 */
export interface ChatMessage extends TranscriptMessage {
  id: string
  status?: string
  /** What this turn cost the model: tokens in, tokens out. */
  tokens?: { input: number; output: number }
  /** Observed reasoning duration across completed reasoning blocks, in ms. */
  thoughtMs?: number
  /** Active wait/response phase for this message while the turn is running. */
  waitPhase?: TurnWaitPhase
  /** True when reasoning happened without measurable start/end boundaries. */
  hasUnobservedReasoning?: boolean
  /** Already on screen when the session was opened, so it does not settle in again. */
  loaded?: boolean
  actions?: ActionRow[]
  cards?: SessionCardItem[]
  /** A local submission awaiting the server, or one that needs attention. */
  localImages?: File[]
  delivery?: { state: 'sending' | 'queued' | 'failed'; detail?: string }
}
