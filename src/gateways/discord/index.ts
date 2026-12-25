import type { ActionRowBuilder, ButtonBuilder, Client, Message } from 'discord.js'
import type { MemoryScope } from '../../core/memory/index.js'
import type { AgentRuntime } from '../../core/runtime.js'
import type { PermissionRequest, PermissionResult } from '../../core/tools/permission.js'
import { errorMessage } from '../../util/errors.js'
import { logWarn } from '../../util/log.js'
import { deriveFollowUps, extractLastExchange } from '../../core/follow-ups.js'
import { deliveryText, type OutgoingFile, type OutgoingMessage } from '../../core/outgoing.js'
import { readDisplay } from '../../core/config/load.js'
import { denialMessage, isAllowed } from '../access.js'
import {
  buildCommandContext,
  handleCommand,
  handleCrewChatAction,
  handleTurnControl,
  isImmediateCrewCommand,
  parseTurnControl,
  sessionLockMessage,
  turnOf,
} from '../commands.js'
import { FOLLOW_UP_ACTION, FollowUpButtonStore } from '../follow-ups.js'
import { runTurns } from '../runner.js'
import { chunk } from '../chunk.js'
import { TurnQueue } from '../turns.js'
import type { ChatSurface } from '../surface.js'
import type { Gateway } from '../types.js'
import { MAX_INCOMING_TOTAL_BYTES, readIncomingResponse, type IncomingFile } from '../../core/media.js'
import type { ImagePart } from '../../core/providers/types.js'
import {
  ActionRouter,
  buildSessionsList,
  toDiscordComponents,
  type ActionContext,
  type DiscordBuilders,
} from '../actions.js'
import { projectNames } from '../../core/projects.js'
import { toolApprovalTitle } from '../tool-line.js'

export interface DiscordGatewayOptions {
  runtime: AgentRuntime
  token: string
  /** Empty/undefined means anyone may talk to the bot. */
  allowlist?: string[]
}

const ASK_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Resolves when the turn is stopped — or never, when it is never stopped, which
 * is what makes it usable as the other side of a race. A prompt has no signal of
 * its own in discord.js, so this is how a stop reaches it.
 */
function untilStopped(signal: AbortSignal | undefined): Promise<null> {
  return new Promise<null>((resolve) => {
    if (signal?.aborted) {
      resolve(null)
      return
    }
    signal?.addEventListener('abort', () => resolve(null), { once: true })
  })
}

const MAX_LENGTH = 1900
/** Discord takes at most ten files in one message; the rest go in a following one. */
const FILES_PER_MESSAGE = 10

/**
 * Asks one channel for a permission decision. The signal is the turn's own: a
 * stopped turn takes its prompt down with it rather than leaving it standing.
 */
type ChannelAsk = (
  target: Message,
  request: PermissionRequest,
  signal?: AbortSignal,
) => Promise<PermissionResult>

/**
 * Discord's typing indicator lasts about ten seconds, so it is refreshed just
 * inside that window for as long as a turn runs.
 */
const TYPING_REFRESH_MS = 8_000

export class DiscordGateway implements Gateway {
  readonly id = 'discord' as const
  private client: Client | undefined
  private builders: DiscordBuilders | undefined
  private readonly turns = new TurnQueue()
  private readonly followUps = new FollowUpButtonStore()
  private readonly followUpWork = new Map<string, AbortController>()
  private readonly lastUserMessage = new Map<string, Message>()

  constructor(private readonly options: DiscordGatewayOptions) {}

  async start(): Promise<void> {
    const {
      Client,
      GatewayIntentBits,
      Partials,
      Events,
      ActionRowBuilder,
      ButtonBuilder,
      ButtonStyle,
    } = await import('discord.js')

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel],
    })
    client.on(Events.Error, (error) =>
      logWarn(`discord: client error: ${errorMessage(error)}`),
    )

    this.builders = { ActionRowBuilder, ButtonBuilder, ButtonStyle }
    const builders = this.builders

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
        gateway: 'discord',
        payload,
        context,
      }),
    )

    const ask = async (
      target: Message,
      request: PermissionRequest,
      signal?: AbortSignal,
    ): Promise<PermissionResult> => {
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('perm:allow').setLabel('Allow').setStyle(ButtonStyle.Success),
      )
      if (request.approvalScope) row.addComponents(new ButtonBuilder().setCustomId('perm:always').setLabel('Allow for session').setStyle(ButtonStyle.Primary))
      row.addComponents(new ButtonBuilder().setCustomId('perm:deny').setLabel('Deny').setStyle(ButtonStyle.Danger))

      let prompt: Message
      try {
        prompt = await target.reply({
          content: `⚠ ${toolApprovalTitle(request.tool)}?\n\n${request.summary}${request.approvalScope ? `\n\n${request.approvalScope}` : ''}`,
          components: [row],
        })
      } catch {
        return { allowed: false }
      }

      try {
        // Raced against the stop: `awaitMessageComponent` has no signal of its
        // own, and a prompt that outlives the turn it belongs to would keep the
        // turn parked — and honour a later ✅ on a tool the stop was meant to
        // prevent. Its own timeout and its own dismissal are both "no answer".
        const clicked = prompt
          .awaitMessageComponent({
            time: ASK_TIMEOUT_MS,
            filter: (candidate) => candidate.user.id === target.author.id,
          })
          .catch(() => null)
        const interaction = await Promise.race([clicked, untilStopped(signal)])

        if (!interaction) {
          // Fail closed, and take the buttons away with the decision: the prompt
          // is a question a stopped turn no longer has.
          await prompt
            .edit({
              content: signal?.aborted
                ? '🛑 Stopped before this was answered — denied.'
                : '⏱ Timed out — denied.',
              components: [],
            })
            .catch(() => undefined)
          return { allowed: false }
        }

        const allowed = interaction.customId !== 'perm:deny'
        const remember = interaction.customId === 'perm:always'
        await interaction.update({
          content: allowed ? (remember ? '✅ Always allowed' : '✅ Allowed') : '🚫 Denied',
          components: [],
        })
        return { allowed, ...(remember ? { remember: true } : {}) }
      } catch {
        // Timed out — fail closed.
        return { allowed: false }
      }
    }

    client.on(Events.MessageCreate, (message) => {
      if (message.author.bot) return
      const text = message.content.trim()
      if (!text && message.attachments.size === 0) return

      if (
        !isAllowed(this.options.allowlist, [message.author.id, message.channelId, message.guildId])
      ) {
        void message.reply(denialMessage(message.author.id)).catch(() => undefined)
        return
      }

      // `/stop`, `/steer` and `/queue` are about the turn itself, so they are
      // answered here rather than inside one: a `/stop` that waited for the turn
      // it is meant to stop would arrive after it.
      if (parseTurnControl(text)) {
        const result = handleTurnControl(text, {
          turn: turnOf(this.turns, message.channelId),
          start: (pending) => this.startTurn(message, ask, pending),
        })
        void this.replyChunked(message, result.reply ?? '').catch((error) =>
          logWarn(`discord: failed to reply: ${errorMessage(error)}`),
        )
        return
      }

      // `/crew` inspects or steers running bots out-of-band so it
      // cannot deadlock behind a parent turn waiting for a `task` call.
      if (isImmediateCrewCommand(text)) {
        void (async () => {
          const scope: MemoryScope = { gateway: 'discord', chatId: message.channelId }
          const session = await this.options.runtime.sessionFor(scope)
          const command = await handleCommand(
            text,
            buildCommandContext({
              runtime: this.options.runtime,
              scope,
              session,
              allowlist: this.options.allowlist,
              userId: message.author.id,
            }),
          )
          const components = this.builders
            ? toDiscordComponents<ActionRowBuilder<ButtonBuilder>>(command.actions, this.builders)
            : []
          await this.replyChunked(message, command.markdown ?? command.reply ?? '', components)
        })().catch((error) =>
          logWarn(`discord: failed to handle crew command: ${errorMessage(error)}`),
        )
        return
      }

      // A message sent while a turn is running is a correction: it joins that
      // turn at its next step boundary — after the tool call in flight — rather
      // than starting a second turn to race it over the same session. Commands
      // are never steered: they are not something to say to the model.
      if (!text.startsWith('/') && text && this.turns.steer(message.channelId, text)) return

      if (message.attachments.size) {
        void this.receiveDiscordMedia(message, ask, text)
        return
      }

      this.startTurn(message, ask, text)
    })

    client.on(Events.InteractionCreate, async (interaction) => {
      if (!interaction.isButton()) return
      const customId = interaction.customId
      if (customId.startsWith('perm:')) return // Handled by prompt.awaitMessageComponent in ask()

      if (!isAllowed(this.options.allowlist, [interaction.user.id, interaction.channelId, interaction.guildId])) {
        await interaction.reply({ content: denialMessage(interaction.user.id), ephemeral: true }).catch(() => undefined)
        return
      }

      const context: ActionContext = {
        gateway: 'discord',
        chatId: interaction.channelId ?? '',
        userId: interaction.user.id,
        messageId: interaction.message?.id,
        answer: async (text) => {
          if (text) {
            await interaction.reply({ content: text, ephemeral: true }).catch(() => undefined)
          }
        },
        edit: async (content) => {
          const components = toDiscordComponents<ActionRowBuilder<ButtonBuilder>>(content.actions, builders)
          const raw = content.markdown ?? content.text
          const body = raw.length > MAX_LENGTH ? `${raw.slice(0, MAX_LENGTH - 1)}…` : raw
          await interaction.update({
            content: body,
            components,
          }).catch((error) => logWarn(`discord: failed to update interaction: ${errorMessage(error)}`))
        },
      }

      if (customId.startsWith(`${FOLLOW_UP_ACTION}:`)) {
        const token = customId.slice(FOLLOW_UP_ACTION.length + 1)
        const channelId = interaction.channelId ?? ''
        const replyText = this.followUps.take(channelId, token)
        if (!replyText) {
          await interaction
            .reply({ content: 'This button is no longer available.', ephemeral: true })
            .catch(() => undefined)
          return
        }
        await interaction.update({ components: [] }).catch(() => undefined)
        const target = this.lastUserMessage.get(channelId) ?? interaction.message
        this.startTurn(target, ask, replyText)
        return
      }

      const handled = await actionRouter.dispatch(customId, context).catch((error) => {
        logWarn(`discord: action handler failed: ${errorMessage(error)}`)
        return false
      })
      if (handled) return

      // A button no handler knows — an old message, say. Answer it, or Discord shows
      // the person "This interaction failed" for a control it will never resolve.
      await interaction
        .reply({ content: 'This button is no longer available.', ephemeral: true })
        .catch(() => undefined)
    })

    client.once(Events.ClientReady, () => console.error('Discord gateway running'))
    await client.login(this.options.token)
    this.client = client
  }

  /**
   * Puts `text` through the queue as a turn. Not awaited: discord.js dispatches
   * events concurrently, and the queue is what keeps two turns from mutating the
   * same session at once.
   */
  private clearFollowUps(channelId: string): void {
    this.followUpWork.get(channelId)?.abort()
    this.followUpWork.delete(channelId)
    this.followUps.clear(channelId)
  }

  private scheduleFollowUps(
    channelId: string,
    messageId: string,
    postedMessages: Map<string, Message>,
    channel: Message['channel'],
    userText: string,
    assistantText: string,
  ): void {
    this.clearFollowUps(channelId)
    const builders = this.builders
    if (!builders) return
    const controller = new AbortController()
    this.followUpWork.set(channelId, controller)
    void (async () => {
      try {
        const items = await deriveFollowUps({
          provider: this.options.runtime.provider,
          model: this.options.runtime.model,
          userText,
          assistantText,
          signal: controller.signal,
        })
        if (controller.signal.aborted || items.length === 0 || this.turns.busy(channelId)) return
        const rows = this.followUps.register(channelId, items)
        const components = toDiscordComponents<ActionRowBuilder<ButtonBuilder>>(rows, builders)
        if (components.length === 0) return
        const target = postedMessages.get(messageId) ?? (await channel.messages.fetch(messageId))
        await target.edit({ components })
      } catch (error) {
        logWarn(`discord: could not attach follow-up buttons: ${errorMessage(error)}`)
      } finally {
        if (this.followUpWork.get(channelId) === controller) this.followUpWork.delete(channelId)
      }
    })()
  }

  private startTurn(
    message: Message,
    ask: ChannelAsk,
    text: string,
    images: ImagePart[] = [],
    files?: IncomingFile[],
  ): void {
    this.clearFollowUps(message.channelId)
    this.lastUserMessage.set(message.channelId, message)
    this.turns.run(message.channelId, (steering, signal) =>
      this.handleTurn(message, text, ask, steering, signal, images, files),
    )
  }

  private async receiveDiscordMedia(message: Message, ask: ChannelAsk, caption: string): Promise<void> {
    try {
      if ([...message.attachments.values()].reduce((total, item) => total + item.size, 0) > MAX_INCOMING_TOTAL_BYTES) throw new Error('Attachments together are larger than 50 MB.')
      const files = await Promise.all([...message.attachments.values()].map(async (attachment) => {
        const response = await fetch(attachment.url)
        if (!response.ok) throw new Error(`Discord download failed (${response.status}).`)
        return { name: attachment.name ?? 'attachment', mimeType: attachment.contentType ?? 'application/octet-stream', data: await readIncomingResponse(response) }
      }))
      this.startTurn(message, ask, caption || 'Please inspect the attached media.', [], files)
    } catch (error) {
      await message
        .reply(`Could not read that attachment: ${error instanceof Error ? error.message : String(error)}`)
        .catch((replyError) => logWarn(`discord: failed to send attachment error: ${errorMessage(replyError)}`))
    }
  }

  private async handleTurn(
    message: Message,
    text: string,
    ask: ChannelAsk,
    steering: string[],
    signal: AbortSignal,
    images: ImagePart[] = [],
    files?: IncomingFile[],
  ): Promise<void> {
    const scope: MemoryScope = { gateway: 'discord', chatId: message.channelId }
    const session = await this.options.runtime.sessionFor(scope)
    // The same answer that decides whether `/sessions` is locked decides whether the
    // agent sees the `sessions` tool: an allowlist naming this channel is a room, and
    // a room is not one person.
    const sessionsAllowed =
      sessionLockMessage({ allowlist: this.options.allowlist, userId: message.author.id }) ===
      undefined

    // A command is answered before any turn exists, and one of them — `/compact` —
    // buys a summary, which is a model call of seconds. The transport's own working
    // indicator is what says so while it runs: the same one a turn keeps on, and
    // here there is no turn yet to start it. A message that is not a command is left
    // alone: the turn it becomes starts that indicator itself.
    const stopTyping =
      text.startsWith('/') && !files?.length ? this.typing(message.channel) : () => undefined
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
              // Who is asking decides whether the single-person lock opens: an
              // allowlist naming this channel is a room, and a room is not one person.
              userId: message.author.id,
              signal,
            }),
          )
      if (command.handled) {
        // Discord renders Markdown natively, so the richer rendering goes as-is.
        const components = this.builders
          ? toDiscordComponents<ActionRowBuilder<ButtonBuilder>>(command.actions, this.builders)
          : []
        await this.replyChunked(message, command.markdown ?? command.reply ?? '', components)
        if (!command.prompt) return
      }
    } catch (error) {
      // A command that throws must not swallow the message it was answering.
      await this.replyChunked(message, `⚠ ${errorMessage(error)}`).catch((replyError) =>
        logWarn(`discord: failed to send command error: ${errorMessage(replyError)}`),
      )
      return
    } finally {
      stopTyping()
    }

    const postedMessages = new Map<string, Message>()
    const surface: ChatSurface = {
      post: async (_chatId, placeholder) => {
        const posted = await message.reply(placeholder)
        postedMessages.set(posted.id, posted)
        return posted.id
      },
      edit: async (_chatId, messageId, value) => {
        try {
          const target =
            postedMessages.get(messageId) ?? (await message.channel.messages.fetch(messageId))
          await target.edit(value)
        } catch (error) {
          logWarn(`discord: could not edit message ${messageId}: ${errorMessage(error)}`)
        }
      },
      ask: (_chatId, _messageId, request) => ask(message, request, signal),
      files: (_chatId, files) => this.postFiles(message.channelId, files),
      typing: () => this.typing(message.channel),
    }

    const activeSession = command.prompt ? await this.options.runtime.sessionFor(scope) : session
    const turnText = command.prompt ?? text
    const display = readDisplay()
    const ignoreMentions = [
      'everyone',
      'here',
      ...(message.client.user?.username ? [message.client.user.username] : []),
    ]
    const failure = await runTurns({
      session: activeSession,
      chatId: message.channelId,
      text: turnText,
      surface,
      maxLength: MAX_LENGTH,
      display,
      steering,
      signal,
      images,
      files,
      sessionsAllowed,
      ignoreMentions,
      onTurnComplete: ({ lastMessageId }) => {
        if (!this.options.runtime.followUps) return
        const exchange = extractLastExchange(activeSession.messages)
        if (exchange) {
          this.scheduleFollowUps(
            message.channelId,
            lastMessageId,
            postedMessages,
            message.channel,
            exchange.userText,
            exchange.assistantText,
          )
        }
      },
    })
    // A stop is not a failure, and it is already on screen as "🛑 stopped".
    if (failure) {
      await this.replyChunked(message, `[error] ${failure}`)
        .catch((err) => logWarn(`discord: failed to send error reply: ${errorMessage(err)}`))
    }
  }

  private async replyChunked(
    message: Message,
    text: string,
    components: ActionRowBuilder<ButtonBuilder>[] = [],
  ): Promise<void> {
    const parts = chunk(text, MAX_LENGTH)
    if (parts.length === 0) return
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const isLast = i === parts.length - 1
      if (isLast && components.length > 0) {
        await message.reply({ content: part, components })
      } else {
        await message.reply(part)
      }
    }
  }

  /**
   * The channel's typing indicator — "Milo is typing…" — kept alive until the
   * returned function is called. Sent and forgotten: a turn must not fail, or
   * slow down, because a status update did.
   *
   * A channel that cannot type at all (a partial group DM, a stage) simply has
   * none to keep alive.
   */
  private typing(channel: object): () => void {
    if (!('sendTyping' in channel)) return () => undefined
    const send = (channel.sendTyping as () => Promise<unknown>).bind(channel)

    const keepAlive = (): void => {
      void send().catch(() => undefined)
    }
    keepAlive()
    const timer = setInterval(keepAlive, TYPING_REFRESH_MS)
    return () => clearInterval(timer)
  }

  async stop(): Promise<void> {
    for (const controller of this.followUpWork.values()) controller.abort()
    this.followUpWork.clear()
    this.followUps.clearAll()
    this.lastUserMessage.clear()
    this.turns.stopAll()
    await this.client?.destroy()
  }

  /**
   * A routine's answer — its text and any files it delivered — posted as its own
   * messages, with no turn behind it. Discord shows a picture from its file
   * attachments directly, so every file rides as one.
   */
  async deliver(chatId: string, message: OutgoingMessage): Promise<void> {
    const channel = await this.sendable(chatId)
    // The routine's name above its answer, or the failure said plainly — the one
    // reading a text surface has of a delivery, shared with every other one.
    const text = deliveryText(message)
    const files = message.files ?? []

    if (files.length === 0) {
      for (const part of chunk(text, MAX_LENGTH)) await channel.send(part)
      return
    }

    const { AttachmentBuilder } = await import('discord.js')
    const parts = chunk(text, MAX_LENGTH)
    for (let index = 0; index < files.length; index += FILES_PER_MESSAGE) {
      const builders = files
        .slice(index, index + FILES_PER_MESSAGE)
        .map((file) => new AttachmentBuilder(file.path, { name: file.name }))
      // The first chunk rides with the first batch of files; anything left over
      // follows as its own messages, so no answer is dropped for its length.
      const content = index === 0 ? parts.shift() : undefined
      await channel.send(content ? { content, files: builders } : { files: builders })
    }
    for (const part of parts) await channel.send(part)
  }

  /**
   * A live turn's own files, posted once the turn is over. The answer is already
   * in the channel, so the files follow it as their own messages.
   */
  private async postFiles(chatId: string, files: OutgoingFile[]): Promise<void> {
    const channel = await this.sendable(chatId)
    const { AttachmentBuilder } = await import('discord.js')
    for (let index = 0; index < files.length; index += FILES_PER_MESSAGE) {
      const builders = files
        .slice(index, index + FILES_PER_MESSAGE)
        .map((file) => new AttachmentBuilder(file.path, { name: file.name }))
      await channel.send({ files: builders })
    }
  }

  /** The channel a delivery can be sent to, or a throw saying why it cannot. */
  private async sendable(chatId: string) {
    const client = this.client
    if (!client) throw new Error('discord gateway is not running')
    const channel = await client.channels.fetch(chatId)
    if (!channel?.isSendable()) {
      throw new Error(`discord channel ${chatId} cannot receive messages`)
    }
    return channel
  }
}
