import { followUpsOf } from '../core/follow-ups.js'
import type { Session } from '../core/session.js'
import { initialTurnWaitState, reduceTurnWaitState } from '../core/agent/turn-state.js'
import { DEFAULT_DISPLAY, type DisplayConfig } from '../core/config/schema.js'
import { formatTodos } from '../core/todos.js'
import { describeRebase } from '../core/sessions/index.js'
import { errorMessage } from '../util/errors.js'
import type { ChatSurface } from './surface.js'
import type { AudioPart, DocumentPart, ImagePart } from '../core/providers/types.js'
import type { IncomingFile } from '../core/media.js'
import { formatBotAvatarBadge, resolveBotAvatar } from '../core/crew.js'
import { formatSourcesFooter, sourcesOfTurn } from '../core/sources.js'
import { prepareTurnMedia } from './media.js'
import { compactReply } from './commands.js'
import { changeCounts, shellCommand, showsToolCall, toolLabel, toolLine } from './tool-line.js'

export interface RunTurnOptions {
  session: Session
  chatId: string
  text: string
  images?: ImagePart[]
  audio?: AudioPart[]
  files?: IncomingFile[]
  surface: ChatSurface
  maxLength: number
  /** How much of the turn to show. Defaults to showing everything. */
  display?: DisplayConfig
  flushMs?: number
  signal?: AbortSignal
  /**
   * Where a message sent while this turn is running is handed in. Taken up at
   * the next step boundary; whatever is left when the turn ends was never seen,
   * and the caller runs it as its own turn.
   */
  steering?: string[]
  /**
   * Whether this surface may manage the install's sessions. False on a bot that
   * answers several people, where the `/sessions` command is locked too and the
   * agent must be held to the same rule. Absent: allowed.
   */
  sessionsAllowed?: boolean
  /** Gateway handles (without `@`) to ignore during Crew mention routing. */
  ignoreMentions?: string[]
  /** Called once a turn sequence finishes cleanly with the final assistant message id and any inline follow-ups. */
  onTurnComplete?: (info: { lastMessageId: string; followUps: string[] }) => void
}

const DEFAULT_FLUSH_MS = 900

/** Enough of a thought to say what it is about, not the whole thing. */
const REASONING_LIMIT = 200

/**
 * Runs a turn, and then whatever arrived too late to be read inside it: a
 * correction the model never saw becomes the next turn rather than being dropped.
 *
 * After a stop there is nothing left to take up — the stop was the answer to
 * everything sent by then — so the leftovers go with it. A stop is not a failure
 * either, and is not returned; a turn that died of anything else is, for the
 * surface to report in its own words and in its own place.
 */
export async function runTurns(options: RunTurnOptions): Promise<string | null> {
  const { steering, signal, onTurnComplete, ...turn } = options
  let pending = turn.text
  let pendingFiles = turn.files
  let pendingImages = turn.images
  let pendingAudio = turn.audio
  let lastMessageId: string | undefined
  try {
    do {
      await runTurn({
        ...turn,
        text: pending,
        files: pendingFiles,
        images: pendingImages,
        audio: pendingAudio,
        steering,
        signal,
        onTurnComplete: ({ lastMessageId: id }) => {
          lastMessageId = id
        },
      })
      pendingFiles = undefined
      pendingImages = undefined
      pendingAudio = undefined
      pending = signal?.aborted ? '' : (steering?.splice(0).join('\n\n') ?? '')
    } while (pending)
  } catch (error) {
    return signal?.aborted ? null : errorMessage(error)
  }
  if (!signal?.aborted && lastMessageId) {
    onTurnComplete?.({ lastMessageId, followUps: followUpsOf(turn.session.messages) })
  }
  return null
}

/**
 * Runs one turn against a chat surface: posts a placeholder, streams the answer
 * by editing it (throttled), surfaces tool activity on its own lines, and routes
 * permission requests to the surface's inline prompt.
 */
export async function runTurn(options: RunTurnOptions): Promise<void> {
  const { session, chatId, surface, maxLength } = options
  const flushMs = options.flushMs ?? DEFAULT_FLUSH_MS
  const display = options.display ?? DEFAULT_DISPLAY

  let messageId = await surface.post(chatId, '…')
  // The transport's own working indicator, kept on for as long as the turn runs.
  // The wait before the first token is the longest part of a turn and a bare '…'
  // does not say whether anything is happening. Stopped in the `finally` below,
  // the failing turn included.
  const stopTyping = surface.typing(chatId)
  let text = options.text
  let images = options.images ?? []
  let audio = options.audio ?? []
  let documents: DocumentPart[] = []
  let imagesForDisplayOnly = false
  let displayText: string | undefined
  let mediaNotices: string[] | undefined
  let mediaModel: string | undefined
  let output = ''
  let activePrefix = ''
  let botHandled = false
  let hasOutputMessage = false
  let inBot = false
  let lastFlush = Date.now()
  let waitState = initialTurnWaitState()
  // Whether anything arrived in the answer channel, and how much came through
  // the thinking one: a provider may fill only the second, and then the display
  // decides whether the turn shows anything at all.
  let answered = false
  let reasoningChars = 0
  // Tool/error lines end the current line, so the next text starts on its own.
  // A blank line is what separates blocks in Markdown, where a single newline is
  // a soft break and gets collapsed into the same paragraph.
  let atLineEnd = false
  /** The kind of quote left open, so a run of tool lines can join it. */
  let openQuote: 'tool' | 'quote' | null = null
  let reasoning = ''

  const composedOutput = (): string => {
    if (output !== '') return activePrefix ? `${activePrefix}${output}` : output
    if (waitState.phase === 'thinking') return `${activePrefix}💭 Thinking…`
    return activePrefix
  }

  const flush = async (force = false): Promise<void> => {
    const now = Date.now()
    if (!force && now - lastFlush < flushMs) return
    lastFlush = now
    await surface.edit(chatId, messageId, clamp(composedOutput(), maxLength))
  }

  /**
   * What a line is, and whether it joins the run of tool activity.
   *
   * `tool` lines are one burst of work, so consecutive ones share the same quote
   * — the model reading its own activity wants them together. A plain newline
   * inside a quote is a *soft break* and the engine reflows the lines into one
   * sentence ("… preços web_search OpenAI new model release …"), so the lines
   * inside a shared quote are separated by a hard break instead. `quote` is a
   * quoted line that is not part of that burst — a thought is the model talking,
   * and folding it into the arguments of the call that followed it is how the two
   * get read as one line.
   */
  type LineStyle = 'prose' | 'tool' | 'quote'

  const appendLine = async (line: string, style: LineStyle = 'prose'): Promise<void> => {
    if (style === 'prose') {
      output += output === '' ? line : `\n\n${line}`
    } else if (style === 'tool' && openQuote === 'tool') {
      output += `  \n> ${line}`
    } else {
      output += output === '' ? `> ${line}` : `\n\n> ${line}`
    }
    openQuote = style === 'prose' ? null : style
    atLineEnd = true
    await flush(true)
  }

  /**
   * A shell command as a fenced block, on its own.
   *
   * A command is meant to be read and copied, which is what the 120-character
   * gist every other line is cut to cannot offer — and it carries no label line:
   * the block's own `shell` marker already says what it is, and a name above it
   * only repeats that. It ends the run of tool lines: a fence is a block of its
   * own, and the next call opens a quote of its own rather than pretending to
   * continue this one.
   */
  const appendShell = async (command: string): Promise<void> => {
    const block = `\`\`\`shell\n${command}\n\`\`\``
    output += output === '' ? block : `\n\n${block}`
    openQuote = null
    atLineEnd = true
    await flush(true)
  }

  /**
   * Emits the reasoning gathered so far as one line, then forgets it. Called
   * when the thought is over — before prose or a tool line — and once at the end,
   * so a thought that leads nowhere is still visible.
   */
  const flushReasoning = async (): Promise<void> => {
    const line = firstLine(reasoning)
    reasoning = ''
    // One message, so one line is all the thought can have without crowding out
    // the answer.
    if (display.thinking === 'collapsed' || !line) return
    await appendLine(`💭 ${line}`, 'quote')
  }

  const runFrom = session.messages.length
  try {
    if (options.files?.length) {
      const prepared = await prepareTurnMedia(session, text, options.files, options.signal)
      text = prepared.prompt
      images = [...images, ...prepared.images]
      audio = [...audio, ...prepared.audio]
      documents = prepared.documents
      imagesForDisplayOnly = prepared.imagesForDisplayOnly
      displayText = prepared.displayText
      mediaNotices = prepared.notices
      mediaModel = prepared.model
      for (const notice of prepared.notices) await appendLine(`⚠ ${notice}`)
    }
    for await (const event of session.send(text, {
      signal: options.signal,
      steering: options.steering,
      images,
      audio,
      documents,
      imagesForDisplayOnly,
      displayText,
      mediaNotices,
      ...(mediaModel ? { model: mediaModel } : {}),
      ...(options.sessionsAllowed === false ? { sessionsAllowed: false } : {}),
      ...(options.ignoreMentions?.length ? { ignoreMentions: options.ignoreMentions } : {}),
      ask: (request) => surface.ask(chatId, messageId, request),
    })) {
      waitState = reduceTurnWaitState(waitState, event)
      switch (event.type) {
        case 'bot-start': {
          botHandled = true
          inBot = true
          if (hasOutputMessage || output !== '' || activePrefix !== '') {
            await flushReasoning()
            messageId = await surface.post(chatId, '…')
          }
          hasOutputMessage = true
          const badge = formatBotAvatarBadge(resolveBotAvatar(event.bot))
          activePrefix = `${badge} **${event.bot.name}**${event.bot.handle ? ` (@${event.bot.handle})` : ''}\n\n`
          output = ''
          answered = false
          reasoningChars = 0
          atLineEnd = false
          openQuote = null
          reasoning = ''
          lastFlush = 0
          await flush(true)
          break
        }
        case 'bot-end': {
          inBot = false
          await flushReasoning()
          if (!answered && reasoningChars > 0 && display.thinking === 'collapsed') {
            output += `${output === '' ? '' : '\n\n'}⚠ no answer came back: this model sends everything it says as reasoning, and /thinking collapsed hides it.`
          }
          if (event.status === 'error' && event.error && !output.includes(event.error)) {
            output += `${output === '' ? '' : '\n\n'}[error] ${event.error}`
          }
          const finalBody = `${activePrefix}${output.trim() || '(no response)'}`
          await surface.edit(chatId, messageId, clamp(finalBody, maxLength))
          break
        }
        case 'response-waiting':
          if (output === '') await flush()
          break
        case 'reasoning-start':
          if (output === '') await flush()
          break
        case 'reasoning-delta':
          reasoningChars += event.delta.length
          if (display.thinking !== 'collapsed') reasoning += event.delta
          if (output === '') await flush()
          break
        case 'reasoning-end':
          if (output === '') await flush()
          break
        case 'text-delta':
          // Only text someone can read counts as an answer: a bare newline is not
          // one, and counting it would switch off the note below.
          if (event.delta.trim()) answered = true
          await flushReasoning()
          if (atLineEnd) {
            output += '\n\n'
            atLineEnd = false
          }
          // The answer's own words end the run of tool activity: what follows is
          // prose, and the next tool line starts a quote of its own.
          openQuote = null
          output += event.delta
          await flush()
          break
        case 'tool-start': {
          await flushReasoning()
          if (display.tools === 'off' || !showsToolCall(event.name)) break
          // A shell command gets a fenced block of its own; everything else keeps
          // the shared quote. With `name` there is no command to show, so it falls
          // back to the plain line — which is what that level asks for anyway.
          const command = display.tools === 'name' ? '' : shellCommand(event.args)
          if (command) await appendShell(command)
          else {
            await appendLine(
              toolLine(event.name, display.tools === 'name' ? undefined : event.args, { markdown: true }),
              'tool',
            )
          }
          break
        }
        case 'tool-end': {
          // A failure is always reported: hiding it is worse than the noise.
          if (event.isError) {
            await appendLine(`❌ ${toolLabel(event.name, true)} failed`, 'tool')
            break
          }
          // A chat client has one line per call and no fold to open, so how much moved
          // is said under the line rather than on it: the same counts the browser and
          // the phone wear, at the same level — `name` asked for less than this.
          const counts = display.tools === 'full' && showsToolCall(event.name) ? changeCounts(event.change) : ''
          if (counts) await appendLine(counts, 'tool')
          break
        }
        // The plan, drawn whole each time it changes. It is not a tool line, so
        // the display level does not hide it — the person watching a long turn
        // wants to see it whatever the tool lines are set to.
        case 'todo':
          if (event.items.length > 0) {
            await flushReasoning()
            await appendLine(formatTodos(event.items), 'prose')
          }
          break
        // The project's checks, after a turn that wrote. The words are the
        // core's, so a bot says what the terminal and the browser say.
        case 'verification':
          await flushReasoning()
          await appendLine(event.text, 'prose')
          break
        // The fold is a model call of its own before the turn's, and on a chat it
        // was costing seconds with nothing said about it at all. Named while it
        // runs, then answered with the numbers once it is done.
        case 'compacting':
          await appendLine('🗜 tidying the context — folding the oldest turns into the summary', 'prose')
          break
        case 'compacted':
          await appendLine(compactReply(event), 'prose')
          break
        case 'waiting':
          await appendLine('⏳ another Milo is using this session — waiting for it to finish', 'prose')
          break
        case 'job-waiting':
          await flushReasoning()
          if (output && !output.endsWith('\n')) atLineEnd = true
          openQuote = null
          await flush(true)
          break
        case 'job-waited':
          break
        // Turns taken elsewhere are in the model's context but not on this
        // screen — and turns dropped or summarized there are in neither. Saying
        // which is what keeps the answer from reading as if it knew what nobody
        // here saw.
        case 'rebased':
          await appendLine(`↺ another Milo has used this session: ${describeRebase(event)}`, 'prose')
          break
        case 'done':
          // A capped answer otherwise looks like a complete one.
          if (event.finishReason === 'length') {
            await appendLine('⚠ hit the output limit — the answer was cut off', 'prose')
          }
          break
        case 'aborted':
          await appendLine('🛑 stopped', 'prose')
          break
        case 'error':
          await appendLine(`[error] ${event.message}`)
          break
        default:
          break
      }
    }
  } catch (error) {
    await appendLine(`[error] ${errorMessage(error)}`)
  } finally {
    stopTyping()
  }

  if (!botHandled || inBot) {
    await flushReasoning()
    // Nothing came back in the answer channel while the thinking channel had
    // content, and the display hid it: a chat that says nothing reads as the bot
    // being broken, when it is the provider putting both channels in one field.
    // The CLI says the same thing, for the same reason.
    if (!answered && reasoningChars > 0 && display.thinking === 'collapsed') {
      output += `${output === '' ? '' : '\n\n'}⚠ no answer came back: this model sends everything it says as reasoning, and /thinking collapsed hides it.`
    }
    const sourcesFooter = formatSourcesFooter(sourcesOfTurn(session.messages.slice(runFrom)))
    const body = output.trim() || '(no response)'
    const finalBody = `${activePrefix}${body}${sourcesFooter ? `\n\n${sourcesFooter}` : ''}`
    await surface.edit(chatId, messageId, clamp(finalBody, maxLength))
  }

  // The files the turn asked to send, read once it is over: they follow the
  // answer as their own messages rather than riding as a caption on it. Read
  // here, per turn, so a correction that runs as a second turn cannot overwrite
  // what the first one sent.
  const files = session.takeOutgoing()
  if (files.length > 0) await surface.files(chatId, files)
  options.onTurnComplete?.({ lastMessageId: messageId, followUps: followUpsOf(session.messages) })
}

/** The first non-empty line of a thought, flattened. */
function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const flat = line.replace(/\s+/g, ' ').trim()
    if (flat) {
      return flat.length > REASONING_LIMIT ? `${flat.slice(0, REASONING_LIMIT - 1)}…` : flat
    }
  }
  return ''
}

/**
 * Trims a turn that outgrew the surface's message limit.
 *
 * Keeps the head *and* the tail. The answer comes after the tool log, so
 * trimming only the end is precisely how a limit eats the conclusion and leaves
 * the running commentary — the part nobody needed.
 */
function clamp(text: string, maxLength: number): string {
  if (!text) return '…'
  if (text.length <= maxLength) return text

  const marker = '… (trimmed to fit) …'
  const room = maxLength - marker.length
  if (room <= 20) return `${text.slice(0, maxLength - 1)}…`

  const head = Math.floor(room * 0.4)
  return `${text.slice(0, head)}${marker}${text.slice(text.length - (room - head))}`
}
