import type { FileChange } from '../change.js'
import type { GenUiRender } from '../genui.js'
import type { PanelRequest } from '../panel.js'
import type { BotAuthor, ImageRef } from '../providers/types.js'
import type { TodoItem } from '../todos.js'
import type { ToolPreviewImage } from '../tools/types.js'
import type { VerificationResult } from '../verification.js'

export interface ReasoningEnd {
  type: 'reasoning-end'
  /** Only provider durations count towards the turn total. */
  ms?: number
  /** Elapsed stream time for the visible block when the provider omits timing. */
  observedMs?: number
}

export type AgentDoneEvent =
  | { type: 'done'; finishReason: string }
  | { type: 'done'; finishReason: 'paused'; message: string; pauseReason?: 'max_steps' | 'stalled' }

export type AgentEvent =
  | { type: 'response-waiting' }
  | { type: 'reasoning-start' }
  | { type: 'reasoning-delta'; delta: string; replayed?: boolean }
  | ReasoningEnd
  | { type: 'text-delta'; delta: string }
  | { type: 'tool-start'; id: string; name: string; args: unknown }
  | {
      type: 'tool-end'
      id: string
      name: string
      result: string
      isError: boolean
      /**
       * What the call changed, when it wrote a file. Display state the tool alone
       * knows — it is turned into the surface's own change and never into the
       * transcript sent back to the model, which gets `result` and nothing else.
       */
      change?: FileChange[]
      /** Live-only preview frame for web/iOS expanded tool rows; never persisted or sent to the model. */
      previewImage?: ToolPreviewImage
      /** Persisted images returned by this call (`view_image`, browser shots). Ephemeral frames are omitted. */
      persistedImages?: ImageRef[]
    }
  /**
   * The plan the turn is keeping changed. A surface draws the whole list from
   * this; it is never part of the transcript sent back to the model, because the
   * model is the one that set it.
   */
  | { type: 'todo'; items: TodoItem[] }
  /**
   * The panel beside the chat changed. Carries the request — a file path or the
   * browser — which the surface resolves its own way; the web gateway turns it
   * into the renderable state and draws it. Like `todo`, it is never part of the
   * transcript sent back to the model.
   */
  | { type: 'panel'; request: PanelRequest }
  /**
   * A generated interface to draw beside the prose — the tree a block held, lifted
   * out of the stream by the loop. Like `todo` and `panel` it is display state: the
   * surfaces draw it and it is never part of the transcript sent back to the model,
   * which already has the block in its own words.
   *
   * A draft is the same widget read while the block is still being written: a prefix
   * of it, drawn because the schema accepted that prefix. A surface replaces the
   * draft with each one that follows, and with the finished `ui` when the block closes.
   */
  | { type: 'ui'; render: GenUiRender; draft?: boolean }
  /**
   * Optional quick-reply / follow-up suggestions lifted from a trailing
   * `suggestions` fence at the end of the assistant's reply.
   */
  | { type: 'follow-ups'; items: string[] }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  /**
   * The oldest turns are being folded into the summary right now. A model call of
   * its own stands between the question and the answer and it costs seconds, so
   * the wait is named before it starts — the same reason `waiting` is said before
   * the queue rather than after it.
   */
  | { type: 'compacting' }
  /**
   * The fold is done, and what it came to: how many turns went, what they were
   * worth in estimated tokens, whether a summary was written in their place, and
   * how long the call took. A session-level event rather than a loop one: it
   * happens first, and without the numbers the wait it added reads as the model
   * thinking.
   */
  | { type: 'compacted'; ms: number; folded: number; tokens: number; summarized: boolean }
  /**
   * This session was not as this copy had it: another Milo used it in between —
   * the same conversation reached from a second terminal, or a daemon — and what
   * it left is now the base of this turn's transcript. `added` counts the
   * messages the screen has not shown, `removed` the ones that were on it and are
   * no longer there (a `/clear` or a fold from elsewhere), and `compacted` says
   * the turns that are gone were summarized away rather than only appended to.
   * Nothing is lost quietly: the answer is drawn from more — or less — than the
   * screen showed, and the surface says which.
   */
  | { type: 'rebased'; added: number; removed: number; compacted: boolean }
  /**
   * Another holder has this session and the turn is waiting for it. Said before
   * the wait, so the quiet is attributed to the wait and not to the model.
   */
  | { type: 'waiting' }
  /**
   * The wait is over, and what it cost. The turn starts here: without this the
   * time between the lease being taken and the model's first token would be
   * charged to the wait, and a slow model would read as a slow queue.
   */
  | { type: 'waited'; ms: number }
  /**
   * A message the user sent while the turn was already running, taken up at a
   * step boundary. The turn carries on with it — a correction, not a new turn.
   */
  | { type: 'steer'; text: string }
  /**
   * The turn is waiting on one or more non-detached background jobs it started
   * before continuing the task in the same turn.
   */
  | { type: 'job-waiting'; ids: string[] }
  /**
   * That job wait ended (because a job settled or user steering arrived) and the
   * turn is resuming.
   */
  | { type: 'job-waited'; ids: string[]; ms: number; reason: 'settled' | 'steered' }
  /**
   * What the project's own checks answered after a turn that wrote. Display
   * state, like the plan: the model is not told, and it is not part of the
   * transcript sent back on the next request.
   */
  | { type: 'verification'; result: VerificationResult; text: string; ok: boolean }
  /** A Crew bot began answering inside this turn. */
  | { type: 'bot-start'; bot: BotAuthor }
  /** That Crew bot finished, failed, or was stopped. */
  | { type: 'bot-end'; bot: BotAuthor; status: 'done' | 'error' | 'stopped'; error?: string }
  | AgentDoneEvent
  /** The turn was stopped (Ctrl+C, shutdown) — not a failure. */
  | { type: 'aborted' }
  | { type: 'error'; message: string }
