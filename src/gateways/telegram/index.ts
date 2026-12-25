import { randomUUID } from 'node:crypto'
import type { Bot, Context } from 'grammy'
import type { MemoryScope } from '../../core/memory/index.js'
import type { AgentRuntime } from '../../core/runtime.js'
import type { PermissionRequest, PermissionResult } from '../../core/tools/permission.js'
import { errorMessage } from '../../util/errors.js'
import { logWarn } from '../../util/log.js'
import { deriveFollowUps, extractLastExchange } from '../../core/follow-ups.js'
import { deliveryText, isTelegramPhoto, type OutgoingFile, type OutgoingMessage } from '../../core/outgoing.js'
import { readDisplay } from '../../core/config/load.js'
import { denialMessage, isAllowed } from '../access.js'
import { chunk } from '../chunk.js'
import {
  buildCommandContext,
  decodePermission,
  encodePermission,
  handleCommand,
  handleCrewChatAction,
  handleTurnControl,
  isImmediateCrewCommand,
  parseTurnControl,
  sessionLockMessage,
  turnOf,
  type CommandResult,
} from '../commands.js'
import { FOLLOW_UP_ACTION, FollowUpButtonStore } from '../follow-ups.js'
import { PendingDecisions } from '../pending.js'
import { runTurns } from '../runner.js'
import { TurnQueue } from '../turns.js'
import type { ChatSurface } from '../surface.js'
import type { Gateway } from '../types.js'
import { readIncomingResponse, type IncomingFile } from '../../core/media.js'
import type { ImagePart } from '../../core/providers/types.js'
import { TelegramMessenger, isHtmlRejected, isNotModified } from './messenger.js'
import { commandReplyParts } from './reply.js'
import { toHtml, toPlain } from './html.js'
import { COMMAND_CATALOG } from '../command-catalog.js'
import {
  ActionRouter,
  DISABLED_CALLBACK,
  buildSessionsList,
  toTelegramKeyboard,
  type ActionContext,
} from '../actions.js'
import { projectNames } from '../../core/projects.js'
import { toolApprovalTitle } from '../tool-line.js'

export interface TelegramGatewayOptions {
  runtime: AgentRuntime
  token: string
  /** Empty/undefined means anyone may talk to the bot. */
  allowlist?: string[]
}

const ASK_TIMEOUT_MS = 5 * 60 * 1000
const MAX_LENGTH = 4000
/** Telegram caps a file's caption at 1024 characters; longer text goes as its own messages. */
const CAPTION_MAX = 1024

/**
 * Telegram's chat action expires after about five seconds and nothing renews it,
 * so the indicator is refreshed just inside that window while a turn runs.
 */
const TYPING_REFRESH_MS = 4_000
const MAX_RETRY_AFTER_SECONDS = 30

function normalizeTelegramText(raw: string, botUsername?: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/') || !botUsername) return trimmed
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return trimmed.replace(new RegExp(`^/([^\\s@]+)@${escaped}(?=\\s|$)`, 'i'), '/$1')
}

function retryAfterMs(error: unknown): number | null {
  const err = error as { error_code?: number; parameters?: { retry_after?: number } } | null
  if (err?.error_code !== 429) return null
  const seconds = err.parameters?.retry_after
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000
}

async function withRetryAfter<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const delayMs = attempt < 2 ? retryAfterMs(error) : null
      if (delayMs === null || signal?.aborted) throw error
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, delayMs)
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      if (signal?.aborted) throw error
    }
  }
}

export class TelegramGateway implements Gateway {
  readonly id = 'telegram' as const
  private bot: Bot | undefined
  private readonly pending = new PendingDecisions()
  private readonly turns = new TurnQueue()
  private readonly followUps = new FollowUpButtonStore()
  private readonly followUpWork = new Map<string, AbortController>()

  constructor(private readonly options: TelegramGatewayOptions) {}

  async start(): Promise<void> {
    const { Bot: TelegramBot } = await import('grammy')
    const bot = new TelegramBot(this.options.token)

    await bot.api
      .setMyCommands(
        COMMAND_CATALOG.map((entry) => ({
          command: entry.name,
          description: entry.hint.slice(0, 256),
        })),
      )
      .catch((error) => logWarn(`telegram: failed to register commands: ${errorMessage(error)}`))

    const actionRouter = new ActionRouter()
    actionRouter.on('sessions', async (payload, context) => {
      const locked = sessionLockMessage({ allowlist: this.options.allowlist, userId: context.userId })
      if (locked) {
        await context.answer(locked)
        return
      }
      const outcome = buildSessionsList(await this.options.runtime.listSessions(), payload, undefined, {
        projectNames: projectNames(),
      })
      if (!outcome.ok) {
        await context.edit({ text: outcome.error, markdown: outcome.error, actions: [] })
        return
      }
      await context.edit({
        text: outcome.result.markdown,
        markdown: outcome.result.markdown,
        actions: outcome.result.actions,
      })
    })
    actionRouter.on('crew-chat', (payload, context) =>
      handleCrewChatAction({
        runtime: this.options.runtime,
        allowlist: this.options.allowlist,
        gateway: 'telegram',
        payload,
        context,
      }),
    )

    bot.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery.data
      if (data === DISABLED_CALLBACK) {
        await ctx.answerCallbackQuery().catch(() => undefined)
        return
      }
      const chatId = String(ctx.chat?.id ?? '')
      const messageId = ctx.callbackQuery.message?.message_id

      if (!isAllowed(this.options.allowlist, [ctx.from?.id, ctx.chat?.id])) {
        await ctx.answerCallbackQuery({ text: 'Access denied' }).catch(() => undefined)
        return
      }

      let answered = false
      const context: ActionContext = {
        gateway: 'telegram',
        chatId: chatId,
        userId: String(ctx.from?.id ?? ''),
        messageId: messageId !== undefined ? String(messageId) : undefined,
        answer: async (text) => {
          answered = true
          await ctx.answerCallbackQuery(text ? { text } : undefined).catch(() => undefined)
        },
        edit: async (content) => {
          if (messageId === undefined) return
          const replyMarkup = toTelegramKeyboard(content.actions)
          const html = toHtml(content.markdown ?? content.text)
          await bot.api
            .editMessageText(chatId, messageId, html, {
              parse_mode: 'HTML',
              reply_markup: replyMarkup,
            })
            .catch((error) => {
              if (!isNotModified(error)) logWarn(`telegram: could not edit action message: ${errorMessage(error)}`)
            })
        },
      }

      const handled = await actionRouter.dispatch(data, context).catch((error) => {
        logWarn(`telegram: action handler failed: ${errorMessage(error)}`)
        return false
      })
      if (handled) {
        if (!answered) await context.answer().catch(() => undefined)
        return
      }

      if (data.startsWith(`${FOLLOW_UP_ACTION}:`)) {
        const token = data.slice(FOLLOW_UP_ACTION.length + 1)
        const replyText = this.followUps.take(chatId, token)
        if (!replyText) {
          await ctx.answerCallbackQuery({ text: 'Expired' }).catch(() => undefined)
          return
        }
        await ctx.answerCallbackQuery().catch(() => undefined)
        if (messageId !== undefined) {
          await bot.api
            .editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } })
            .catch(() => undefined)
        }
        this.startTurn(bot, ctx, chatId, replyText)
        return
      }

      const parsed = decodePermission(data)
      if (!parsed) {
        await ctx.answerCallbackQuery().catch(() => undefined)
        return
      }
      const actor = ctx.from?.id === undefined ? undefined : String(ctx.from.id)
      const known = this.pending.resolve(
        parsed.id,
        {
          allowed: parsed.allowed,
          ...(parsed.remember ? { remember: true } : {}),
        },
        actor,
      )
      await ctx
        .answerCallbackQuery({
          text: known ? (parsed.allowed ? (parsed.remember ? 'Always allowed' : 'Allowed') : 'Denied') : 'Expired',
        })
        .catch(() => undefined)
      if (known) {
        await ctx
          .editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } })
          .catch(() => undefined)
      }
    })

    bot.on('message:text', (ctx) => {
      const chatId = String(ctx.chat.id)
      const text = normalizeTelegramText(ctx.msg.text, ctx.me?.username)
      if (!text) return

      if (!isAllowed(this.options.allowlist, [ctx.from?.id, ctx.chat.id])) {
        // Fire and forget: the update loop must not wait on a network call.
        void ctx.reply(denialMessage(ctx.from?.id ?? ctx.chat.id)).catch(() => undefined)
        return
      }

      // `/stop`, `/steer` and `/queue` are about the turn itself, so they are
      // answered here rather than inside one: a `/stop` that waited for the turn
      // it is meant to stop would arrive after it. Not awaited — the reply is one
      // API call, and the turn it starts goes through the queue like any message.
      if (parseTurnControl(text)) {
        const result = handleTurnControl(text, {
          turn: turnOf(this.turns, chatId),
          start: (pending) => this.startTurn(bot, ctx, chatId, pending),
        })
        void this.reply(bot, chatId, result).catch((error) =>
          logWarn(`telegram: failed to reply: ${errorMessage(error)}`),
        )
        return
      }

      // `/crew` inspects or steers active background bots, so queuing
      // behind a parent turn blocked on `task` would deadlock `/crew stop` and `/crew guide`.
      if (isImmediateCrewCommand(text)) {
        const userId = ctx.from?.id === undefined ? undefined : String(ctx.from.id)
        void (async () => {
          const scope: MemoryScope = { gateway: 'telegram', chatId }
          const session = await this.options.runtime.sessionFor(scope)
          const command = await handleCommand(
            text,
            buildCommandContext({ runtime: this.options.runtime, scope, session, allowlist: this.options.allowlist, userId }),
          )
          await this.reply(bot, chatId, command)
        })().catch((error) =>
          logWarn(`telegram: failed to handle crew command: ${errorMessage(error)}`),
        )
        return
      }

      // A message sent while a turn is running is a correction: it joins that
      // turn at its next step boundary — after the tool call in flight — rather
      // than starting a second turn to race it over the same session. Commands
      // are never steered: they are not something to say to the model.
      if (!text.startsWith('/') && this.turns.steer(chatId, text)) return

      this.startTurn(bot, ctx, chatId, text)
    })

    bot.on('message:photo', (ctx) => { void this.receiveTelegramMedia(bot, ctx, ctx.msg.photo.at(-1)?.file_id, 'image/jpeg', 'photo.jpg') })
    bot.on('message:document', (ctx) => { void this.receiveTelegramMedia(bot, ctx, ctx.msg.document.file_id, ctx.msg.document.mime_type ?? 'application/octet-stream', ctx.msg.document.file_name ?? 'document') })
    bot.on('message:audio', (ctx) => { void this.receiveTelegramMedia(bot, ctx, ctx.msg.audio.file_id, ctx.msg.audio.mime_type ?? 'audio/mpeg', ctx.msg.audio.file_name ?? 'audio') })
    bot.on('message:voice', (ctx) => { void this.receiveTelegramMedia(bot, ctx, ctx.msg.voice.file_id, ctx.msg.voice.mime_type ?? 'audio/ogg', 'voice.ogg') })

    this.bot = bot
    bot
      .start({ onStart: () => console.error('Telegram gateway running') })
      .catch((error: unknown) => console.error(`Telegram gateway stopped: ${errorMessage(error)}`))
  }

  /**
   * Puts `text` through the queue as a turn. Deliberately not awaited: the turn
   * blocks on the permission button, and simple long polling handles updates one
   * at a time, so awaiting it here would keep the button press queued behind the
   * very turn waiting for it.
   */
  private clearFollowUps(chatId: string): void {
    this.followUpWork.get(chatId)?.abort()
    this.followUpWork.delete(chatId)
    this.followUps.clear(chatId)
  }

  private scheduleFollowUps(bot: Bot, chatId: string, messageId: string, userText: string, assistantText: string): void {
    this.clearFollowUps(chatId)
    const numericId = Number(messageId)
    if (!Number.isFinite(numericId)) return
    const controller = new AbortController()
    this.followUpWork.set(chatId, controller)
    void (async () => {
      try {
        const items = await deriveFollowUps({
          provider: this.options.runtime.provider,
          model: this.options.runtime.model,
          userText,
          assistantText,
          signal: controller.signal,
        })
        if (controller.signal.aborted || items.length === 0 || this.turns.busy(chatId)) return
        const rows = this.followUps.register(chatId, items)
        const reply_markup = toTelegramKeyboard(rows)
        if (!reply_markup) return
        await bot.api
          .editMessageReplyMarkup(chatId, numericId, { reply_markup })
          .catch((error) => {
            if (!isNotModified(error)) logWarn(`telegram: could not attach follow-up buttons: ${errorMessage(error)}`)
          })
      } catch (error) {
        logWarn(`telegram: follow-up suggestions failed: ${errorMessage(error)}`)
      } finally {
        if (this.followUpWork.get(chatId) === controller) this.followUpWork.delete(chatId)
      }
    })()
  }

  private startTurn(bot: Bot, ctx: Context, chatId: string, text: string): void {
    this.clearFollowUps(chatId)
    this.turns.run(chatId, (steering, signal) =>
      this.handleTurn(bot, ctx, chatId, text, steering, signal),
    )
  }

  private async receiveTelegramMedia(bot: Bot, ctx: Context, fileId: string | undefined, mimeType: string, name: string): Promise<void> {
    const chatId = String(ctx.chat?.id ?? '')
    if (!fileId || !chatId) return
    if (!isAllowed(this.options.allowlist, [ctx.from?.id, ctx.chat?.id])) {
      await ctx.reply(denialMessage(ctx.from?.id ?? ctx.chat?.id ?? 'user'))
      return
    }
    try {
      const file = await bot.api.getFile(fileId)
      if (!file.file_path) throw new Error('Telegram did not return a download path.')
      const response = await fetch(`https://api.telegram.org/file/bot${this.options.token}/${file.file_path}`)
      if (!response.ok) throw new Error(`Telegram download failed (${response.status}).`)
      const incoming: IncomingFile[] = [{ name, mimeType, data: await readIncomingResponse(response) }]
      const caption = ctx.msg && 'caption' in ctx.msg ? String(ctx.msg.caption ?? '') : ''
      this.startMediaTurn(bot, ctx, chatId, caption || 'Please inspect the attached media.', incoming)
    } catch (error) {
      await ctx.reply(`Could not read that attachment: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private startMediaTurn(bot: Bot, ctx: Context, chatId: string, text: string, files: IncomingFile[]): void {
    this.clearFollowUps(chatId)
    this.turns.run(chatId, (steering, signal) => this.handleTurn(bot, ctx, chatId, text, steering, signal, [], files))
  }

  private async handleTurn(
    bot: Bot,
    ctx: Context,
    chatId: string,
    text: string,
    steering: string[],
    signal: AbortSignal,
    images: ImagePart[] = [],
    files?: IncomingFile[],
  ): Promise<void> {
    const scope: MemoryScope = { gateway: 'telegram', chatId: chatId }
    const session = await this.options.runtime.sessionFor(scope)
    // Who is asking decides whether the single-person lock opens: an allowlist
    // naming this chat is a room, and a room is not one person. The same answer
    // gates the agent's `sessions` tool as locks `/sessions`, so the two cannot
    // disagree about a bot that answers several people.
    const userId = ctx.from?.id === undefined ? undefined : String(ctx.from.id)
    const sessionsAllowed =
      sessionLockMessage({ allowlist: this.options.allowlist, userId }) === undefined

    // A command is answered before any turn exists, and one of them — `/compact` —
    // buys a summary, which is a model call of seconds. The transport's own working
    // indicator is what says so while it runs: the same one a turn keeps on, and
    // here there is no turn yet to start it. A message that is not a command is left
    // alone: the turn it becomes starts that indicator itself.
    const stopTyping =
      text.startsWith('/') && !files?.length ? this.typing(bot, chatId) : () => undefined
    let command: Awaited<ReturnType<typeof handleCommand>>
    try {
      command = files?.length
        ? { handled: false }
        : await handleCommand(
            text,
            buildCommandContext({
              runtime: this.options.runtime,
              scope,
              session,
              allowlist: this.options.allowlist,
              userId,
              signal,
            }),
          )
      if (command.handled) {
        await this.reply(bot, chatId, command)
        if (!command.prompt) return
      }
    } catch (error) {
      // A command that throws must not swallow the message it was answering.
      for (const part of chunk(`⚠ ${errorMessage(error)}`, MAX_LENGTH)) {
        await ctx.reply(part).catch((replyError) =>
          logWarn(`telegram: failed to send command error: ${errorMessage(replyError)}`),
        )
      }
      return
    } finally {
      stopTyping()
    }

    const messenger = new TelegramMessenger({
      sendHtml: async (chat, html) =>
        (await withRetryAfter(() => bot.api.sendMessage(chat, html, { parse_mode: 'HTML' }), signal)).message_id,
      sendPlain: async (chat, text) =>
        (await withRetryAfter(() => bot.api.sendMessage(chat, text), signal)).message_id,
      editHtml: async (chat, messageId, html) => {
        try {
          await withRetryAfter(() => bot.api.editMessageText(chat, messageId, html, { parse_mode: 'HTML' }), signal)
        } catch (error) {
          if (!isNotModified(error)) throw error
        }
      },
      editPlain: async (chat, messageId, text) => {
        try {
          await withRetryAfter(() => bot.api.editMessageText(chat, messageId, text), signal)
        } catch (error) {
          if (!isNotModified(error)) throw error
        }
      },
    })

    const surface: ChatSurface = {
      post: async (_chatId, placeholder) =>
        String(await messenger.post(chatId, placeholder)),
      edit: async (_chatId, messageId, value) => {
        await messenger.edit(chatId, Number(messageId), value).catch((error) => {
          logWarn(`telegram: could not edit message ${messageId}: ${errorMessage(error)}`)
        })
      },
      ask: (_chatId, _messageId, request) => this.ask(bot, chatId, request, signal, userId),
      files: (_chatId, files) => this.postFiles(chatId, files),
      typing: () => this.typing(bot, chatId),
    }

    const activeSession = command.prompt ? await this.options.runtime.sessionFor(scope) : session
    const turnText = command.prompt ?? text
    const display = readDisplay()
    const failure = await runTurns({
      session: activeSession,
      chatId: chatId,
      text: turnText,
      surface,
      maxLength: MAX_LENGTH,
      display,
      steering,
      signal,
      images,
      files,
      sessionsAllowed,
      ignoreMentions: ctx.me?.username ? [ctx.me.username] : undefined,
      onTurnComplete: ({ lastMessageId }) => {
        if (!this.options.runtime.followUps) return
        const exchange = extractLastExchange(activeSession.messages)
        if (exchange) {
          this.scheduleFollowUps(bot, chatId, lastMessageId, exchange.userText, exchange.assistantText)
        }
      },
    })
    // A stop is not a failure, and it is already on screen as "🛑 stopped".
    if (failure) {
      for (const part of chunk(`[error] ${failure}`, MAX_LENGTH)) {
        await ctx
          .reply(part)
          .catch((err) => logWarn(`telegram: failed to send error reply: ${errorMessage(err)}`))
      }
    }
  }

  /**
   * Most command replies are plain text. A few — `/sessions` — also come with a
   * Markdown rendering, which goes out as an ordinary message in HTML and falls
   * back to the words alone when the API refuses it. Either way it is split to
   * the message limit, because a command reply can outgrow one message.
   *
   * The fallback resumes at the part that failed. Sending the whole reply again
   * as plain would repeat every part already delivered, which is what the person
   * sees as the same paragraphs arriving twice.
   */
  private async reply(
    bot: Bot,
    chatId: string,
    command: CommandResult,
  ): Promise<void> {
    const { parts, markdown } = commandReplyParts(command, MAX_LENGTH)
    const replyMarkup = toTelegramKeyboard(command.actions)
    let html = markdown
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      const isLast = i === parts.length - 1
      const reply_markup = isLast && replyMarkup ? replyMarkup : undefined
      if (html) {
        try {
          await withRetryAfter(() => bot.api.sendMessage(chatId, toHtml(part), { parse_mode: 'HTML', reply_markup }))
          continue
        } catch (error) {
          if (!isHtmlRejected(error)) throw error
          // The API refused the markup. What already went out stays as it is; the
          // rest of the reply goes as the words alone, never raw Markdown.
          html = false
        }
      }
      const plain = markdown ? toPlain(part) : part
      await withRetryAfter(() => bot.api.sendMessage(chatId, plain, { reply_markup }))
    }
  }

  /**
   * The chat action that says Milo is working, kept alive until the returned
   * function is called. Sent and forgotten: a turn must not fail, or slow down,
   * because a status update did.
   */
  private typing(bot: Bot, chatId: string): () => void {
    const keepAlive = (): void => {
      void bot.api.sendChatAction(chatId, 'typing').catch(() => undefined)
    }
    keepAlive()
    const timer = setInterval(keepAlive, TYPING_REFRESH_MS)
    return () => clearInterval(timer)
  }

  private async ask(
    bot: Bot,
    chatId: string,
    request: PermissionRequest,
    signal?: AbortSignal,
    owner?: string,
  ): Promise<PermissionResult> {
    const id = randomUUID()
    let promptId: number | undefined
    try {
      const prompt = await bot.api.sendMessage(chatId, `⚠ ${toolApprovalTitle(request.tool)}?\n\n${request.summary}${request.approvalScope ? `\n\n${request.approvalScope}` : ''}`, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Allow', callback_data: encodePermission(id, true) },
              ...(request.approvalScope ? [{ text: 'Allow for session', callback_data: encodePermission(id, true, true) }] : []),
              { text: '🚫 Deny', callback_data: encodePermission(id, false) },
            ],
          ],
        },
      })
      promptId = prompt.message_id
    } catch {
      return { allowed: false }
    }

    const result = await this.pending.wait(id, ASK_TIMEOUT_MS, signal, owner)
    if (signal?.aborted && promptId !== undefined) {
      // The id is spent, so a tap answers "Expired" — but the buttons should not
      // be left there inviting a tap that a stopped turn must not honour.
      await bot.api
        .editMessageReplyMarkup(chatId, promptId, { reply_markup: { inline_keyboard: [] } })
        .catch(() => undefined)
    }
    return result
  }

  async stop(): Promise<void> {
    for (const controller of this.followUpWork.values()) controller.abort()
    this.followUpWork.clear()
    this.followUps.clearAll()
    this.turns.stopAll()
    await this.bot?.stop()
  }

  /**
   * A routine's answer — its text and any files it delivered — posted as its own
   * messages, with no turn behind it. A picture goes as a photo so it shows in
   * the chat; anything else goes as a document, which is a download rather than a
   * preview but arrives the same.
   */
  async deliver(chatId: string, message: OutgoingMessage): Promise<void> {
    const bot = this.bot
    if (!bot) throw new Error('telegram gateway is not running')
    // The routine's name above its answer, or the failure said plainly — the one
    // reading a text surface has of a delivery, shared with every other one.
    const text = deliveryText(message)
    const files = message.files ?? []

    if (files.length === 0) {
      for (const part of chunk(text, MAX_LENGTH)) await bot.api.sendMessage(chatId, part)
      return
    }

    // A caption under a file is capped at 1024. A longer answer is not cut to fit
    // under a picture: the files go first, then the answer as its own messages.
    const trimmed = text.trim()
    const caption = trimmed.length > 0 && trimmed.length <= CAPTION_MAX ? trimmed : ''
    for (const [index, file] of files.entries()) {
      const first = index === 0
      await this.sendFile(bot, chatId, file, first ? (file.caption ?? caption) : file.caption)
    }
    if (!caption && trimmed) {
      for (const part of chunk(text, MAX_LENGTH)) await bot.api.sendMessage(chatId, part)
    }
  }

  /**
   * A live turn's own files, posted once the turn is over. The answer is already
   * in the chat, so each file rides with its own caption rather than the reply's
   * text — which the turn has already sent.
   */
  private async postFiles(chatId: string, files: OutgoingFile[]): Promise<void> {
    const bot = this.bot
    if (!bot) throw new Error('telegram gateway is not running')
    for (const file of files) await this.sendFile(bot, chatId, file, file.caption)
  }

  /**
   * One file: a photo when Telegram takes that format, a document otherwise. A
   * picture Telegram refuses still goes as a document, under the same name.
   */
  private async sendFile(
    bot: Bot,
    chatId: string,
    file: OutgoingFile,
    caption?: string,
  ): Promise<void> {
    const { InputFile } = await import('grammy')
    const options = caption ? { caption } : {}
    if (!isTelegramPhoto(file.mimeType)) {
      await bot.api.sendDocument(chatId, new InputFile(file.path, file.name), options)
      return
    }
    try {
      await bot.api.sendPhoto(chatId, new InputFile(file.path, file.name), options)
    } catch {
      // A picture Telegram refuses — an oversized PNG, a format it will not take
      // as a photo — still goes as a document. The first `InputFile` was spent on
      // the refusal, so this one is built afresh.
      await bot.api.sendDocument(chatId, new InputFile(file.path, file.name), options)
    }
  }
}
