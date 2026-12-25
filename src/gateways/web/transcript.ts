import { posix as pathPosix } from 'node:path'
import { thoughtLabel } from '../../core/sessions/format.js'
import type { FileChange } from '../../core/change.js'
import type { OutgoingFile } from '../../core/outgoing.js'
import { FollowUpFence } from '../../core/follow-ups.js'
import { genUiFromArgs } from '../../core/genui.js'
import { GenUiFence } from '../../core/genui-fence.js'
import type { PanelRequest } from '../../core/panel.js'
import type { BotAuthor, ImageRef, Message } from '../../core/providers/types.js'
import { sourcesOfTurn } from '../../core/sources.js'
import { todosFromArgs } from '../../core/todos.js'
import { rawTurn } from '../raw.js'
import { drawsToolFailure, toolDraw, toolResult, toolText, toolInput, type ToolLevel } from '../tool-line.js'
import type { FrameAttachment, ToolState, TranscriptMessage, TranscriptPart } from './protocol.js'

/** Notes a file a transcript drew and describes it for the browser. */
export type RegisterFile = (file: OutgoingFile) => FrameAttachment

const IMAGE_EXTENSION: Record<ImageRef['mimeType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
}

function toolImageName(
  toolName: string,
  args: unknown,
  image: ImageRef,
  index: number,
  total: number,
): string {
  if (toolName === 'view_image' && args && typeof args === 'object' && !Array.isArray(args)) {
    const rawPath = (args as Record<string, unknown>).path
    if (typeof rawPath === 'string' && rawPath.trim()) {
      const name = pathPosix.basename(rawPath.trim().replaceAll('\\', '/'))
      if (name && name !== '.' && name !== '..') {
        if (total <= 1) return name
        const ext = pathPosix.extname(name)
        const stem = ext ? name.slice(0, -ext.length) : name
        return `${stem}-${index + 1}${ext}`
      }
    }
  }
  if (toolName === 'browser_snapshot') {
    const suffix = total > 1 ? `-${index + 1}` : ''
    return `browser-snapshot${suffix}.${IMAGE_EXTENSION[image.mimeType]}`
  }
  const base = pathPosix.basename(image.path.replaceAll('\\', '/'))
  return base && base !== '.' && base !== '..'
    ? base
    : `image-${index + 1}.${IMAGE_EXTENSION[image.mimeType]}`
}

/** Registers persisted tool-result images so Web and iOS can load them via `/attachment/<id>`. */
export function registerToolImages(
  toolName: string,
  args: unknown,
  images: ImageRef[] | undefined,
  register: RegisterFile,
): FrameAttachment[] {
  if (!images || images.length === 0) return []
  const persisted = images.filter((image) => Boolean(image.path))
  return persisted.map((image, index) =>
    register({
      path: image.path,
      name: toolImageName(toolName, args, image, index, persisted.length),
      mimeType: image.mimeType,
    }),
  )
}

/** The incoming files shown with a user message, in live turns and history. */
export function incomingAttachments(content: Message['content'], register: RegisterFile): FrameAttachment[] {
  return content.flatMap((part) =>
    (part.type === 'image' && !part.derivedFromDocument) || part.type === 'document' || part.type === 'audio'
      ? [register({ path: part.path, name: part.name, mimeType: part.mimeType })]
      : [])
}

type ToolOutcome = { failed: boolean; result: string; change?: FileChange[]; images?: ImageRef[] }

function outcomesAfter(messages: Message[], assistantIndex: number): Map<string, ToolOutcome> {
  const outcomes = new Map<string, ToolOutcome>()
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const next = messages[index]!
    if (next.internal) continue
    if (next.role !== 'tool') break
    for (const part of next.content) {
      if (part.type === 'tool-result') {
        outcomes.set(part.id, {
          failed: part.isError === true,
          result: part.content,
          ...(part.change && part.change.length > 0 ? { change: part.change } : {}),
          ...(part.images && part.images.length > 0 ? { images: part.images } : {}),
        })
      }
    }
  }
  return outcomes
}

/**
 * A session's history as the page renders it. The one place a transcript is
 * turned into frames, shared by the live socket and by the read-only view of a
 * past routine run — so the two cannot draw the same turn differently.
 *
 * Reading a file re-registers it, so a delivered picture is served again after a
 * reload without anything being kept in memory across restarts.
 *
 * Prose, thinking, tool lines and the plan keep the order they happened in: the
 * page draws a turn step by step, the way every other surface does.
 *
 * The turn's raw copy rides on the same group: the assistant and `tool` messages it was
 * drawn from are kept aside and rendered whole once the group closes, so a surface can
 * copy the arguments and the results the drawn parts leave out.
 *
 * `level` is the display setting's, applied here by the same function the live turn
 * applies it with — a session read back is not allowed to draw more of a call than
 * the turn that made it did.
 */
export function transcriptOf(
  messages: Message[],
  register: RegisterFile,
  level: ToolLevel = 'full',
  resolveBot?: (bot: BotAuthor) => BotAuthor,
): TranscriptMessage[] {
  const transcript: TranscriptMessage[] = []
  let currentAssistant: TranscriptMessage | null = null
  /** The assistant and `tool` messages behind the group being built, for its raw. */
  let sources: Message[] = []

  /**
   * How a call ended, for the line beside it. Nothing to say where no result came. The
   * result is offered only at `full`: below it the line is the name alone, and a detail
   * under a name the person asked to keep short is the level not being honoured.
   */
  const endingOf = (
    outcomes: Map<string, ToolOutcome>,
    id: string,
    name: string,
    args: unknown,
  ): { state?: ToolState; result?: string; change?: FileChange[]; images?: FrameAttachment[] } => {
    const outcome = outcomes.get(id)
    if (!outcome) return {}
    const result = level === 'full' ? toolResult(outcome.result, name, outcome.failed) : ''
    const change = level === 'full' ? outcome.change : undefined
    const images =
      level === 'full' && outcome.images?.length
        ? registerToolImages(name, args, outcome.images, register)
        : undefined
    return {
      state: outcome.failed ? 'failed' : 'done',
      ...(result ? { result } : {}),
      ...(change ? { change } : {}),
      ...(images && images.length > 0 ? { images } : {}),
    }
  }

  /**
   * Seals the open group: its raw is rendered now that the last of its steps is in, and
   * the copy without the output beside it when that reads any differently — a group with
   * no result to leave out offers one copy, not two.
   */
  const closeAssistant = (): void => {
    if (currentAssistant) {
      const raw = rawTurn(sources)
      if (raw) {
        currentAssistant.raw = raw
        const noOutput = rawTurn(sources, { output: false })
        if (noOutput && noOutput !== raw) currentAssistant.rawNoOutput = noOutput
      }
      const turnSources = sourcesOfTurn(sources)
      if (turnSources.length > 0) currentAssistant.sources = turnSources
    }
    currentAssistant = null
    sources = []
  }

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!
    if (message.internal) continue
    const text = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
    if (message.role === 'user') {
      closeAssistant()
      const shown = message.displayText ?? text
      const attachments = incomingAttachments(message.content, register)
      if (shown || attachments.length) {
        transcript.push({ role: 'user', parts: shown ? [{ kind: 'text', text: shown }] : [], ...(attachments.length ? { attachments } : {}), ...(message.at !== undefined ? { at: message.at } : {}) })
      }
      if (message.mediaNotices?.length) transcript.push({ role: 'assistant', parts: [{ kind: 'text', text: message.mediaNotices.map((notice) => `⚠ ${notice}`).join('\n\n') }] })
      continue
    }
    if (message.role === 'assistant' && message.routine) {
      // A routine's delivery stands on its own: it arrived with no turn behind it, so
      // it is not a step of whatever was said above it, and the card that signs it is
      // built from this message alone — a reload draws what the live frame drew. It
      // has no raw copy either: it is one answer that was handed over, not a turn.
      closeAssistant()
      const parts: TranscriptPart[] = []
      const routineFiles = message.content.flatMap((part) => part.type === 'file'
        ? [register({ path: part.path, name: part.name, mimeType: part.mimeType })]
        : [])
      for (const part of message.content) {
        if (part.type === 'text' && part.text) parts.push(...textParts(part.text))
      }
      const routineSources = sourcesOfTurn([message])
      transcript.push({
        role: 'assistant',
        parts,
        routine: message.routine,
        ...(routineFiles.length > 0 ? { attachments: routineFiles } : {}),
        ...(routineSources.length > 0 ? { sources: routineSources } : {}),
        ...(message.at !== undefined ? { at: message.at } : {}),
      })
      continue
    }
    if (message.role === 'assistant') {
      const resolvedBot = message.bot ? (resolveBot ? resolveBot(message.bot) : message.bot) : undefined
      if (currentAssistant && currentAssistant.bot?.id !== resolvedBot?.id) {
        closeAssistant()
      }
      sources.push(message)
      const stepOutcomes = outcomesAfter(messages, messageIndex)
      const parts: TranscriptPart[] = []
      const attachments = message.content.flatMap((part) => part.type === 'file'
        ? [register({ path: part.path, name: part.name, mimeType: part.mimeType })]
        : [])
      // Walked in order, so a tool line lands between the prose around it. The
      // plan rides on the `todo` call's own arguments, so it survives a reload
      // the way any other part of the transcript does.
      for (const part of message.content) {
        if (part.type === 'reasoning' && part.text) parts.push({ kind: 'reasoning', text: part.text, ...(part.durationMs !== undefined ? { label: thoughtLabel(part.durationMs) } : {}) })
        else if (part.type === 'text' && part.text) parts.push(...textParts(part.text))
        else if (part.type === 'tool-call') {
          // A session stored while a turn could draw by calling a tool still holds
          // the call, so its widget is read back out of the arguments here. Nothing
          // writes one any more — this is how that history keeps drawing instead of
          // losing a widget it showed.
          if (part.name === 'render_ui') {
            const render = genUiFromArgs(part.args)
            if (render) parts.push({ kind: 'ui', render })
          }
          const todos = todosFromArgs(part.args)
          if (todos.length > 0) parts.push({ kind: 'todo', items: todos })
          const mark = toolDraw(part.name, part.args, level)
          if (mark) {
            const input = level === 'full' ? toolInput(part.name, part.args) : ''
            parts.push({ kind: 'tool', tool: { ...mark, ...(input ? { input } : {}), ...endingOf(stepOutcomes, part.id, part.name, part.args) } })
          }
          else if (drawsToolFailure(part.name) && stepOutcomes.get(part.id)?.failed === true) {
            // The call draws nothing of its own — its result is what the person is
            // looking at — but a failure is still said. Nothing goes wrong in silence.
            parts.push({ kind: 'tool', tool: { name: part.name, text: toolText(part.name), state: 'failed' } })
          }
        }
      }

      // What the project's own checks answered after the turn, at the end of the answer
      // they verified — the place the live turn drew it. Read from the message the gate
      // kept it on, so a reopened conversation does not lose the card.
      if (message.verification) {
        parts.push({ kind: 'verification', ok: message.verification.ok, text: message.verification.text })
      }

      if (!currentAssistant) {
        currentAssistant = {
          role: 'assistant',
          parts,
          ...(resolvedBot ? { bot: resolvedBot } : {}),
          ...(message.error ? { error: message.error } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          // The turn's start, not the last step: a turn drawn as one message is
          // said to have happened when it began.
          ...(message.at !== undefined ? { at: message.at } : {}),
          // The message menu reports the provider total for the turn.
          ...(message.thoughtMs !== undefined ? { thoughtMs: message.thoughtMs } : {}),
        }
        transcript.push(currentAssistant)
      } else {
        if (parts.length > 0) currentAssistant.parts.push(...parts)
        if (message.error) currentAssistant.error = message.error
        if (attachments.length > 0) currentAssistant.attachments = [...(currentAssistant.attachments ?? []), ...attachments]
      }
      continue
    }
    // A tool result belongs to the group it answered: it draws nothing of its own — the
    // call beside the prose already names it — but it is half of the raw copy.
    if (message.role === 'tool') sources.push(message)
  }
  closeAssistant()

  return transcript.filter(
    (message) =>
      message.parts.length > 0 ||
      (message.attachments?.length ?? 0) > 0 ||
      Boolean(message.error),
  )
}

/**
 * The stored text of a step, split the way it was split as it arrived.
 *
 * A turn that draws by writing keeps its block in the transcript verbatim — it is
 * the model's own words, and the model reads them back on the next request. So
 * reading a turn back is the same act as streaming it: the same splitter, handed
 * the whole text at once instead of a token at a time. Prose and widgets come out
 * in the order they were written, which is what a reload has to draw, and a block
 * that is no longer drawable comes back as its own text exactly as it did live.
 */
function textParts(text: string): TranscriptPart[] {
  const fence = new GenUiFence()
  const followUpFence = new FollowUpFence()
  const parts: TranscriptPart[] = []
  const pushCleanText = (raw: string): void => {
    for (const piece of followUpFence.push(raw)) {
      if (piece.kind === 'text' && piece.text) parts.push({ kind: 'text', text: piece.text })
    }
  }
  for (const part of [...fence.push(text), ...fence.finish()]) {
    // No drafts are asked of this fence, so a block here is one the model finished.
    if (part.kind === 'ui') {
      for (const piece of followUpFence.finish()) {
        if (piece.kind === 'text' && piece.text) parts.push({ kind: 'text', text: piece.text })
      }
      parts.push({ kind: 'ui', render: part.render })
    } else if (part.kind === 'text' || part.kind === 'refused') {
      pushCleanText(part.text)
    }
  }
  for (const piece of followUpFence.finish()) {
    if (piece.kind === 'text' && piece.text) parts.push({ kind: 'text', text: piece.text })
  }
  return parts
}

/**
 * The panel out of a session's history: every request a `panel` call made, in the
 * order it was made, so a reload replays what was open — the same requests, run
 * through the same rule, that put the tabs up live. Read from the tool-call
 * arguments the way the plan is — a transcript read back from disk is checked,
 * not trusted — and a path is left as written; the caller resolves it against the
 * working directory, which is the only place that knows it.
 */
export function panelsOf(messages: Message[]): PanelRequest[] {
  const requests: PanelRequest[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.name !== 'panel') continue
      const request = panelRequestFromArgs(part.args)
      if (request) requests.push(request)
    }
  }
  return requests
}

function panelRequestFromArgs(args: unknown): PanelRequest | null {
  if (!args || typeof args !== 'object') return null
  const record = args as Record<string, unknown>
  const request: PanelRequest = {}
  if (typeof record.path === 'string' && record.path.trim()) request.path = record.path.trim()
  if (record.browser === true) request.browser = true
  if (typeof record.title === 'string' && record.title.trim()) request.title = record.title.trim()
  if (record.action === 'close') request.close = true
  if (!request.path && !request.browser && !request.close) return null
  return request
}
