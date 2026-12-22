import type { AgentRuntime } from '../core/runtime.js'
import type { Session } from '../core/session.js'
import type { MemoryScope } from '../core/memory/index.js'
import { listProviderModels, listProviders, readDisplay, setDisplay, setPermissionMode, setProvider, setReasoningEffort } from '../core/config/load.js'
import { describeExport, writeSessionExport, type ExportFormat } from '../core/export.js'
import { describeCompaction, formatStats } from '../core/sessions/index.js'
import { formatWhen } from '../core/time.js'
import type { CompactResult, SessionStats, SessionSummary } from '../core/sessions/index.js'
import { formatSkillList, type SkillSummary } from '../core/skills/index.js'
import { jobSummary, type JobInfo } from '../core/jobs/index.js'
import { BOT_MEMORY_MODES, formatBotAvatarBadge, resolveBotAvatar, type BotEnvironmentPatch, type BotMemoryMode, type CrewAvatar, type CrewBot, type RemoveCrewBotResult } from '../core/crew.js'
import { prepareBotEnvironmentUpdate, validateTriggerForBot, validateTriggerSensorForBot } from '../core/bot-environment.js'
import { toTriggerView, type SensorOutcome, type TriggerView } from '../core/triggers/index.js'
import { DEFAULT_DISPLAY, type DisplayConfig } from '../core/config/schema.js'
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from '../core/providers/types.js'
import type { ModelInfo } from '../core/providers/models.js'
import type { PermissionMode, PermissionPolicy } from '../core/tools/permission.js'
import { MEMORY_ID_CHARS, noteAnnotations, shortId, type MemoryItem } from '../core/memory/index.js'
import {
  computerSetupHelp,
  computerSetupUnavailableReply,
  probeComputerStatus,
  type ComputerCapabilityStatus,
} from '../core/computer/index.js'
import type { TurnQueue } from './turns.js'
import { buildSessionsList, type ActionContext, type ActionRow, type SessionCardItem } from './actions.js'
import { memoryProjectNames, projectNames } from '../core/projects.js'
import { normalize } from './access.js'
import { errorMessage } from '../util/errors.js'
import { COMMAND_CATALOG } from './command-catalog.js'

export interface CommandContext {
  browserProfile?: (argument: string) => Promise<string>
  policy?: PermissionPolicy
  resetSession?: () => void | Promise<void>
  status?: string
  /** Writes the new mode to disk, so it survives a restart. */
  persistMode?: (mode: PermissionMode) => void
  /** Set when this surface is not allowed to change the mode; used as the reply. */
  modeLocked?: string
  /** How much of a tool call this surface is showing right now. */
  display?: DisplayConfig
  /** Applies a display change to the running surface and writes it down. */
  persistDisplay?: (patch: Partial<DisplayConfig>) => void
  /** Set when this surface may not change the display settings; used as the reply. */
  displayLocked?: string
  /** How hard the model thinks right now. */
  effort?: ReasoningEffort
  /** Applies a reasoning-effort change to the running session and writes it down. */
  persistEffort?: (effort: ReasoningEffort) => void
  /** Set when this surface may not change how hard the model thinks; used as the reply. */
  effortLocked?: string
  /** The providers this install can talk through, for `/provider`. */
  providers?: { id: string; name: string }[]
  /** The provider in use, so `/provider` can mark it. */
  currentProvider?: string
  /** Switches the provider live and writes it down; returns what it landed on. */
  persistProvider?: (id: string) => { provider: string; name: string; model: string }
  /** Set when this surface may not change the provider; used as the reply. */
  providerLocked?: string
  /** The current provider's models, for `/model`. */
  models?: () => Promise<ModelInfo[]>
  /** The model in use, so `/model` can mark it. */
  currentModel?: string
  /** Switches the model live and writes it down; returns what it landed on. */
  persistModel?: (id: string) => { model: string }
  /** Set when this surface may not change the model; used as the reply. */
  modelLocked?: string
  /** Starts a fresh session and binds it to this conversation. */
  newSession?: (title?: string, options?: { botId?: string }) => Promise<{ id: string }>
  /** Binds this conversation to an existing session. */
  resumeSession?: (id: string) => Promise<boolean>
  /** Forks the current session or a named one into a new session. */
  forkSession?: (id?: string, options?: { upToTurn?: number }) => Promise<{ id: string } | null>
  /** Current working folder path for this session, or null when using the default directory. */
  sessionFolder?: () => string | null
  /** Chooses or clears the working folder for this session; returns the resolved path or null. */
  setSessionFolder?: (folder: string | null) => Promise<string | null>
  listSessions?: () => Promise<SessionSummary[]>
  sessionStats?: () => SessionStats | Promise<SessionStats>
  /** Folds the oldest turns into the summary now, rather than when the budget forces it. */
  compactSession?: () => Promise<CompactResult>
  /** The skills installed on this machine, for `/skills`. */
  skills?: () => SkillSummary[]
  /** What this install remembers, for `/memory`. */
  memories?: (limit?: number, query?: string, offset?: number) => Promise<MemoryItem[]>
  updateMemory?: (id: string, text: string) => Promise<{ ok: true } | { ok: false; error: string }>
  /** Drops one remembered note, by id or the front of one. */
  forgetMemory?: (id: string) => Promise<boolean>
  /** Set when this surface may not read or drop memories; used as the reply. */
  memoryLocked?: string
  /** Set when this surface may not create or switch sessions; used as the reply. */
  sessionLocked?: string
  /** The background jobs, newest first, for `/jobs`. */
  jobs?: () => JobInfo[]
  /** Stops a running job by id, for `/jobs kill <id>`. */
  killJob?: (id: string) => boolean
  crew?: (options?: { includeArchived?: boolean }) => CrewBot[]
  createCrewBot?: (input: { name: string; handle?: string; instructions?: string }) => Promise<CrewBot>
  updateCrewProfile?: (id: string, patch: { name?: string; handle?: string; instructions?: string | null; environment?: BotEnvironmentPatch | null }) => Promise<CrewBot>
  renameCrewBot?: (id: string, name: string) => Promise<CrewBot>
  updateCrewAvatar?: (id: string, patch: Partial<CrewAvatar> | 'shuffle') => Promise<CrewBot>
  stopCrewBot?: (id: string) => Promise<void>
  guideCrewBot?: (id: string, text: string) => Promise<void>
  keepCrewBot?: (id: string) => Promise<CrewBot>
  removeCrewBot?: (id: string) => Promise<RemoveCrewBotResult>
  listTriggers?: (botId?: string) => TriggerView[]
  controlTrigger?: (id: string, action: 'pause' | 'resume') => Promise<TriggerView>
  testTrigger?: (id: string) => Promise<SensorOutcome>
  removeTrigger?: (id: string) => Promise<TriggerView>
  /** Probes host Computer Use capabilities for `/computer setup`. */
  probeComputer?: () => Promise<ComputerCapabilityStatus>
}

export interface CommandResult {
  handled: boolean
  reply?: string
  /** Optional prompt to dispatch immediately on the newly opened session. */
  prompt?: string
  /** The same reply with Markdown, for surfaces that render it. */
  markdown?: string
  /** Optional interactive action buttons for surfaces that support them. */
  actions?: ActionRow[]
  /** Optional rich session cards for surfaces that support rich cards (e.g. web). */
  cards?: SessionCardItem[]
  /** Optional pagination info, e.g. for surfaces that render navigation buttons. */
  pagination?: {
    page: number
    totalPages: number
    totalItems: number
    pageSize: number
  }
}

const HELP = [
  'Commands:',
  ...COMMAND_CATALOG.map((command) => `/${command.name}${command.usage ?? ''} — ${command.hint}`),
  'A plain message sent while Milo is working is a correction: it joins that turn at its next step instead of starting a second one. /queue is how you ask for it to be said afterwards.',
  'Adding a provider or a key: run `milo setup` in a terminal.',
].join('\n')

const TOOL_LEVELS = ['full', 'name', 'off'] as const

function describeDisplay(display: DisplayConfig | undefined): string {
  const settings = display ?? DEFAULT_DISPLAY
  return `Tools: ${settings.tools} · thinking display: ${settings.thinking}`
}

/** The providers available, the one in use marked — what `/provider` answers with. */
function describeProviders(providers: { id: string; name: string }[], current: string | undefined): string {
  if (providers.length === 0) {
    return 'No provider with a key is configured. Add one in `milo setup` → Provider & model, on the terminal.'
  }
  return [
    `Providers available (${providers.length}):`,
    ...providers.map((item) => `  ${item.id} — ${item.name}${item.id === current ? ' (current)' : ''}`),
    '',
    'Switch with /provider <id>.',
  ].join('\n')
}

/**
 * How many models a chat names before it stops and the id takes over: a list is
 * read on a phone, and a provider's catalog can run to hundreds.
 */
const MODEL_LIST_LIMIT = 20

/** The models the provider serves, the one in use first and marked — what `/model` answers with. */
function describeModels(provider: string, models: ModelInfo[], current: string | undefined): string {
  if (models.length === 0) {
    return `No models listed for ${provider}. Name one with /model <id>, or check the provider in \`milo setup\`.`
  }
  const ids = models.map((model) => model.id)
  // The one in use leads, so a catalog longer than a chat will show is not the
  // reason the model this install is running is the one missing from the list.
  const ordered = current && ids.includes(current) ? [current, ...ids.filter((id) => id !== current)] : ids
  const shown = ordered.slice(0, MODEL_LIST_LIMIT)
  const rest = ordered.length - shown.length
  return [
    `Models for ${provider} (${ordered.length}):`,
    ...shown.map((id) => `  ${id}${id === current ? ' (current)' : ''}`),
    ...(rest > 0 ? [`  … and ${rest} more — /model <id> takes the exact id.`] : []),
    '',
    'Switch with /model <id>.',
  ].join('\n')
}

/**
 * Who is asking, and what this surface answers: the two facts the lock needs.
 */
export interface LockOptions {
  /**
   * The ids this bot accepts, or absent on a surface that has no allowlist at all
   * — the web chat, whose token is the whole of the authorization.
   */
  allowlist?: string[]
  /** The sender's own id, when the surface has one. */
  userId?: string
}

/**
 * Whether this caller may change an install-wide setting from the chat, and what
 * to say when they may not.
 *
 * Only a bot that answers **exactly one person** may — and the entry has to be
 * that person's own id. A list of one that names a room is still a room: everyone
 * in it passes `isAllowed`, so one member could turn off confirmations or read
 * the others' sessions. A bot that answers anyone is the most exposed case of all,
 * and a surface with no allowlist is not a bot and is never locked this way.
 */
function lockedTo(command: string, where: string, options: LockOptions): string | undefined {
  if (!options.allowlist) return undefined
  const allowed = normalize(options.allowlist)
  if (options.userId !== undefined && allowed.size === 1 && allowed.has(options.userId)) {
    return undefined
  }
  const answers =
    allowed.size === 0
      ? 'this bot answers anyone'
      : allowed.size === 1
        ? 'this bot answers a room rather than one person'
        : `this bot answers ${allowed.size} ids`
  return `🔒 ${command} is locked while ${answers}. ${where}`
}

/** One policy for every surface; only the person the bot answers may change it from a chat. */
export function modeLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/mode',
    'Set the mode in `milo setup` on the terminal, or allow only your own id under Gateways.',
    options,
  )
}

/** Display settings are one value for the whole install, so one person would change what the others see. */
export function displayLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/tools and /thinking',
    'Set them in `milo setup` → Display, or allow only your own id under Gateways.',
    options,
  )
}

/** Effort is what an answer costs — a bill one person raises for everybody. */
export function effortLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/effort',
    'Set it in `milo setup` → Display on the terminal, or allow only your own id under Gateways.',
    options,
  )
}

/** The provider is where every answer is sent and billed. */
export function providerLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/provider',
    'Set the provider in `milo setup` on the terminal, or allow only your own id under Gateways.',
    options,
  )
}

/** The model decides which provider serves the answer and what it costs. */
export function modelLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/model',
    'Set the model in `milo setup` on the terminal, or allow only your own id under Gateways.',
    options,
  )
}

/** Sessions are per-person: one member listing or switching them would expose the others'. */
export function sessionLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/new, /sessions, /resume, /fork, /folder, /clear, /crew and /computer',
    'Manage sessions from the terminal, or allow only your own id under Gateways.',
    options,
  )
}

/** Memory is one store for the whole install: one member could read — or delete — what the owner told Milo. */
export function memoryLockMessage(options: LockOptions): string | undefined {
  return lockedTo(
    '/memory',
    'Run it in the terminal, or allow only your own id under Gateways.',
    options,
  )
}

export interface BuildCommandContextOptions {
  runtime: AgentRuntime
  scope: MemoryScope
  session: Session
  allowlist?: string[]
  /** The sender, when the surface knows them: what the single-person lock is decided on. */
  userId?: string
  signal?: AbortSignal
}

/** Shared Crew and bot trigger handlers reused by gateway and CLI command contexts. */
export function crewCommandHandlers(
  runtime: Pick<AgentRuntime, 'crew'> &
    Partial<Pick<AgentRuntime, 'removeCrewBot' | 'triggers' | 'testTriggerSource' | 'resolveProjectPath' | 'resolveGoogleAccount' | 'crewEnvironmentOptions' | 'registry'>>,
): Pick<
  CommandContext,
  | 'crew'
  | 'createCrewBot'
  | 'updateCrewProfile'
  | 'renameCrewBot'
  | 'updateCrewAvatar'
  | 'stopCrewBot'
  | 'guideCrewBot'
  | 'keepCrewBot'
  | 'removeCrewBot'
  | 'listTriggers'
  | 'controlTrigger'
  | 'testTrigger'
  | 'removeTrigger'
> {
  return {
    crew: runtime.crew ? (options) => runtime.crew!.list(options) : undefined,
    createCrewBot: runtime.crew ? (input) => runtime.crew!.create(input) : undefined,
    updateCrewProfile: runtime.crew
      ? async (id, patch) => {
          if (patch.environment !== undefined && runtime.crewEnvironmentOptions) {
            const existing = runtime.crew!.get(id)
            if (!existing) throw new Error('No bot has that id.')
            const prepared = prepareBotEnvironmentUpdate(
              existing.environment,
              patch.environment,
              runtime.crewEnvironmentOptions(),
            )
            if (!prepared.ok) throw new Error(prepared.error)
            return runtime.crew!.updateProfile(id, {
              ...patch,
              environment: patch.environment === null || prepared.value === null ? null : patch.environment,
            })
          }
          return runtime.crew!.updateProfile(id, patch)
        }
      : undefined,
    renameCrewBot: runtime.crew ? (id, name) => runtime.crew!.rename(id, name) : undefined,
    updateCrewAvatar: runtime.crew ? (id, patch) => runtime.crew!.updateAvatar(id, patch) : undefined,
    stopCrewBot: runtime.crew ? (id) => runtime.crew!.stop(id) : undefined,
    guideCrewBot: runtime.crew ? (id, text) => runtime.crew!.guide(id, text) : undefined,
    keepCrewBot: runtime.crew ? (id) => runtime.crew!.keep(id) : undefined,
    removeCrewBot: runtime.removeCrewBot ? (id) => runtime.removeCrewBot!(id) : undefined,
    listTriggers: runtime.triggers
      ? (botId) => runtime.triggers!.list(botId ? { botId } : undefined).map(toTriggerView)
      : undefined,
    controlTrigger: runtime.triggers
      ? async (id, action) => {
          if (action === 'resume') {
            const existing = runtime.triggers!.get(id)
            if (existing) {
              const bot = runtime.crew?.get(existing.botId)
              if (runtime.crew && !bot) {
                throw new Error('The Crew bot owning this trigger no longer exists.')
              }
              const botCheck = validateTriggerForBot(
                bot,
                { source: existing.source, allow: existing.allow, project: existing.project },
                {
                  registry: runtime.registry,
                  resolveProjectPath: runtime.resolveProjectPath ? (projectId) => runtime.resolveProjectPath!(projectId) : undefined,
                  resolveGoogleAccount: runtime.resolveGoogleAccount ? (name) => runtime.resolveGoogleAccount!(name) : undefined,
                },
              )
              if (!botCheck.ok) throw new Error(botCheck.error)
            }
          }
          return toTriggerView(await runtime.triggers!.setEnabled(id, action === 'resume'))
        }
      : undefined,
    testTrigger:
      runtime.triggers && runtime.testTriggerSource
        ? async (id) => {
            const trigger = runtime.triggers!.get(id)
            if (!trigger) throw new Error(`No trigger has the id "${id}".`)
            const bot = runtime.crew?.get(trigger.botId)
            if (runtime.crew && !bot) {
              return { ok: false, error: 'The Crew bot owning this trigger no longer exists.' }
            }
            const sensorCheck = validateTriggerSensorForBot(bot, trigger.source, {
              project: trigger.project,
              resolveProjectPath: runtime.resolveProjectPath ? (projectId) => runtime.resolveProjectPath!(projectId) : undefined,
              registry: runtime.registry,
              resolveGoogleAccount: runtime.resolveGoogleAccount ? (name) => runtime.resolveGoogleAccount!(name) : undefined,
            })
            if (!sensorCheck.ok) return { ok: false, error: sensorCheck.error }
            const testSource = trigger.source.kind === 'command' && sensorCheck.value.cwd
              ? { ...trigger.source, cwd: sensorCheck.value.cwd }
              : trigger.source
            return runtime.testTriggerSource!(testSource, {
              cwd: sensorCheck.value.cwd,
              account: sensorCheck.value.googleAccount,
              maxEvents: 5,
            })
          }
        : undefined,
    removeTrigger: runtime.triggers
      ? async (id) => toTriggerView(await runtime.triggers!.remove(id))
      : undefined,
  }
}

/**
 * Builds the standard CommandContext for a gateway turn, unifying permission,
 * session, display, and memory command handlers across Telegram, Discord, and Web.
 */
export function buildCommandContext(options: BuildCommandContextOptions): CommandContext {
  const { runtime, scope, session, allowlist, userId, signal } = options
  const lock: LockOptions = { allowlist, userId }
  return {
    policy: runtime.permissions,
    resetSession: () => session.clear(),
    persistMode: (mode) => {
      runtime.permissions?.setMode(mode)
      setPermissionMode(mode)
    },
    modeLocked: modeLockMessage(lock),
    sessionLocked: sessionLockMessage(lock),
    display: readDisplay(),
    persistDisplay: setDisplay,
    displayLocked: displayLockMessage(lock),
    effort: runtime.reasoningEffort,
    persistEffort: (effort) => {
      runtime.setReasoningEffort(effort)
      setReasoningEffort(effort)
    },
    effortLocked: effortLockMessage(lock),
    providers: listProviders(),
    currentProvider: runtime.provider.id,
    persistProvider: (id) => {
      runtime.setProvider(id)
      setProvider(runtime.provider.id, runtime.model)
      return { provider: runtime.provider.id, name: runtime.providerName, model: runtime.model }
    },
    providerLocked: providerLockMessage(lock),
    models: () => listProviderModels(runtime.provider.id),
    currentModel: runtime.model,
    persistModel: (id) => {
      runtime.setModel(id)
      // The model resolved its own provider on the line above; the pair is
      // written together, from that resolution.
      setProvider(runtime.provider.id, runtime.model)
      return { model: runtime.model }
    },
    modelLocked: modelLockMessage(lock),
    newSession: (title, opts) => runtime.newSession(scope, title, opts),
    resumeSession: async (id) => (await runtime.resumeSession(scope, id)) !== null,
    forkSession: async (targetId, opts) => {
      const id = targetId ?? (await runtime.getSession(scope)).id
      const forked = await runtime.forkSession(scope, id, opts)
      return forked ? { id: forked.id } : null
    },
    sessionFolder: () => (session.project?.ok ? session.project.project.path : null),
    setSessionFolder: async (folder) => {
      await runtime.setSessionFolder(session.id, folder)
      return session.project?.ok ? session.project.project.path : null
    },
    listSessions: () => runtime.listSessions(),
    skills: () => runtime.skills,
    sessionStats: () => session.stats(),
    // This session's own work: `/jobs` in one chat shows what that chat left running,
    // not what another conversation is doing.
    jobs: () => runtime.jobs?.list(session.id) ?? [],
    killJob: (id) => runtime.jobs?.kill(id, session.id) ?? false,
    ...crewCommandHandlers(runtime),
    compactSession: () => session.compact(signal),
    memories: (limit, query, offset) => session.memories(limit, query, offset),
    updateMemory: (id, text) => session.updateMemory(id, text),
    forgetMemory: (id) => session.forget(id),
    memoryLocked: memoryLockMessage(lock),
    browserProfile: browserProfileCommand(runtime, session),
    probeComputer: () => probeComputerStatus(runtime.computer, signal, { fresh: true }),
  }
}

/** Profiles are chosen by the person, never by page content or a model tool argument. */
export function browserProfileCommand(runtime: AgentRuntime, session: Session) {
  return async (argument: string): Promise<string> => {
    const profiles = runtime.browserProfiles
    const usage = 'Use /browser profile [name|default] or /browser routine <id> [name|default].'
    const words = argument.trim().split(/\s+/)
    const [action, id] = words
    const routine = action === 'routine'
    if ((routine && (!id || words.length > 3)) || (!routine && ((action && action !== 'profile') || words.length > 2))) return usage
    const value = words[routine ? 2 : 1]
    const name = value === 'default' ? undefined : value
    if (!profiles && value !== 'default') return 'Enable Browser in Settings → Tools, save and restart Milo to use profiles.'
    if (routine) {
      const store = runtime.routineStore
      if (!store) return 'Routines are not available on this surface.'
      if (!id) return usage
      const current = store.list().find(item => item.id === id)
      if (!current) return `No routine has the id "${id}".`
      if (name) profiles?.get(name)
      const selected = value ? await store.update(id, { browserProfile: name }) : current
      if (!selected) return `No routine has the id "${id}".`
      return `Routine ${selected.name} · Isolated browser profile: ${selected.browserProfile ?? 'default'}.`
    }
    const boundBot = session.botId ? runtime.crew?.get(session.botId) : undefined
    const botPinnedProfile = boundBot?.environment?.browserProfile
    if (value) {
      if (botPinnedProfile && name !== botPinnedProfile) {
        return `This Session's bot "${boundBot!.name}" pins browser profile "${botPinnedProfile}". Change it with /crew env ${boundBot!.id} browser=<profile|none>.`
      }
      await session.setBrowserProfile(name)
    }
    const effective = session.effectiveBrowserProfile ?? 'default'
    const sourceNote = botPinnedProfile ? ` (pinned by ${boundBot!.name})` : ''
    const lines = [`Session · Isolated browser profile: ${effective}${sourceNote}.`]
    if (runtime.browserExtension.isAvailable()) lines.push('Browser Bridge is active. Choose Pause in the extension to use this isolated profile.')
    if (!value && profiles) {
      lines.push(`Profiles: ${['default', ...profiles.names()].join(', ')}.`)
      lines.push(usage, 'A new name creates a separate sign-in on first use. Sessions using the same profile share its browser.')
    }
    return lines.join('\n')
  }
}

export async function handleCrewChatAction(options: {
  runtime: AgentRuntime
  allowlist?: string[]
  gateway: 'telegram' | 'discord'
  payload: string
  context: ActionContext
}): Promise<void> {
  const { runtime, allowlist, gateway, payload, context } = options
  const locked = sessionLockMessage({ allowlist, userId: context.userId })
  if (locked) {
    await context.answer(locked)
    return
  }
  const bot = runtime.crew?.get(payload)
  if (!bot) {
    await context.answer('That bot no longer exists.')
    return
  }
  const session = await runtime.newSession(
    { gateway, chatId: context.chatId },
    undefined,
    { botId: bot.id },
  )
  await context.answer(`Started chat with ${bot.name}`)
  const message = `Started a direct chat session with ${bot.name}: ${session.id}.\nSend a message here to chat with ${bot.name}, or use /resume ${session.id} later.`
  await context.edit({ text: message, markdown: message, actions: [] })
}

/** One note per line: what `/memory` shows on every surface. */
export function formatMemoryList(notes: MemoryItem[], projects?: ReadonlyMap<string, string>): string {
  if (notes.length === 0) {
    return 'Nothing is remembered yet. Say something worth keeping, or ask me to remember it.'
  }
  return [
    `What Milo keeps (${notes.length}${notes.length === 1 ? ' note' : ' notes'}):`,
    // When, not just what: a note is something said at a moment, and without the
    // moment there is no telling a stale one from one from this morning. It is
    // when the note was last said, which is also what recall orders by.
    ...notes.map((note) => {
      const annotations = noteAnnotations(note, {
        projectName: note.projectId ? projects?.get(note.projectId) : undefined,
        when: formatWhen,
      })
      const meta = annotations.length ? ` [${annotations.join(' · ')}]` : ''
      return `${shortId(note.id)}  ${formatWhen(note.createdAt)}  ${note.text}${meta}\n  ${note.source ? `Source: “${note.source.quote}” · Session ${note.source.session}` : 'Source unavailable'}`
    }),
    '',
    `Edit: /memory edit <id> <text> · Forget: /memory forget <id> — the first ${MEMORY_ID_CHARS} characters are enough.`,
  ].join('\n')
}

/**
 * The `/jobs` reply: the list, or stopping one. Shared so the terminal and the
 * chats read the same words, and so an argument it does not know answers with the
 * valid ones rather than falling back to the listing.
 */
export function jobsReply(
  argument: string,
  context: { jobs?: () => JobInfo[]; killJob?: (id: string) => boolean },
): string {
  const asked = argument.trim()
  if (asked !== '') {
    const [verb, id] = asked.split(/\s+/)
    if (verb === 'kill' || verb === 'stop') {
      if (!id) return 'Usage: /jobs kill <id>. The ids come from /jobs.'
      return context.killJob?.(id ?? '')
        ? `Stopped ${id}.`
        : `No running job "${id}".`
    }
    return 'Use /jobs to list them, or /jobs kill <id> to stop one.'
  }
  return formatJobList(context.jobs?.() ?? [])
}

/** Applies a mode change to the running policy and to disk. */
function applyMode(context: CommandContext, mode: PermissionMode): void {
  context.policy?.setMode(mode)
  context.persistMode?.(mode)
}

/**
 * The background jobs, one per line — what `/jobs` answers on every surface, so
 * the terminal and the chats cannot describe the same jobs differently.
 */
export function formatJobList(jobs: JobInfo[]): string {
  if (jobs.length === 0) return 'No background jobs.'
  return [
    `Background jobs (${jobs.length}):`,
    // One line each, plus the last thing it printed: enough to tell a stalled
    // download from one that is moving. Finished jobs are shown too — the strip
    // above the composer holds only what is still running.
    ...jobs.map((job) => {
      const last = job.lines.at(-1)
      return last ? `${jobSummary(job)}\n  ${last}` : jobSummary(job)
    }),
  ].join('\n')
}

/** Splits `/command the rest` into the command and everything after it. */
function parse(raw: string): { command: string; argument: string } {
  const trimmed = raw.slice(1).trim()
  const spaceIndex = trimmed.search(/\s/)
  if (spaceIndex === -1) return { command: trimmed, argument: '' }
  return {
    command: trimmed.slice(0, spaceIndex),
    argument: trimmed.slice(spaceIndex + 1).trim(),
  }
}

/**
 * A `/fork` argument: an optional session id and an optional turn, in either
 * order. Parsed here, beside the command that documents the rule, so the terminal
 * and the chat gateways cannot come to read the same words differently.
 */
export function parseForkArgument(argument: string): { targetId?: string; upToTurn?: number } {
  const parts = argument.split(/\s+/).filter(Boolean)
  const targetId = parts[0] && !/^\d+$/.test(parts[0]) ? parts[0] : undefined
  const turnStr = parts[0] && /^\d+$/.test(parts[0]) ? parts[0] : parts[1]
  const upToTurn = turnStr && /^\d+$/.test(turnStr) ? Number.parseInt(turnStr, 10) : undefined
  return { targetId, upToTurn }
}

/** Handles the non-interactive slash commands shared by the gateways. */
export async function handleCommand(
  raw: string,
  context: CommandContext,
): Promise<CommandResult> {
  if (!raw.startsWith('/')) return { handled: false }

  const { command, argument } = parse(raw)

  switch (command.toLowerCase()) {
    case 'start':
    case 'help':
      return { handled: true, reply: HELP }

    case 'mode':
      if (context.modeLocked) return { handled: true, reply: context.modeLocked }
      if (argument === 'ask' || argument === 'auto' || argument === 'yolo') {
        applyMode(context, argument)
        return { handled: true, reply: `Permission mode: ${argument} — saved` }
      }
      return {
        handled: true,
        reply: `Permission mode: ${context.policy?.mode ?? 'ask'}. Use /mode ask|auto|yolo`,
      }

    case 'yolo': {
      if (context.modeLocked) return { handled: true, reply: context.modeLocked }
      const next: PermissionMode = context.policy?.mode === 'yolo' ? 'ask' : 'yolo'
      applyMode(context, next)
      return {
        handled: true,
        reply:
          next === 'yolo'
            ? '⚠ yolo mode ON — side-effecting tools run without confirmation. Saved for every surface.'
            : 'yolo mode off — back to asking. Saved for every surface.',
      }
    }

    case 'tools': {
      if (context.displayLocked) return { handled: true, reply: context.displayLocked }
      if (!context.persistDisplay) {
        return { handled: true, reply: 'Display settings are not available on this surface.' }
      }
      const level = argument.trim().toLowerCase()
      if (!(TOOL_LEVELS as readonly string[]).includes(level)) {
        return { handled: true, reply: `${describeDisplay(context.display)}. Use /tools full|name|off` }
      }
      const tools = level as DisplayConfig['tools']
      context.persistDisplay({ tools })
      return {
        handled: true,
        reply: `Tools: ${tools} — saved for every surface.${
          tools === 'off' ? ' A tool that fails is still reported.' : ''
        }`,
      }
    }

    case 'thinking': {
      if (context.displayLocked) return { handled: true, reply: context.displayLocked }
      if (!context.persistDisplay) {
        return { handled: true, reply: 'Display settings are not available on this surface.' }
      }
      const asked = argument.trim().toLowerCase()
      const current = context.display?.thinking ?? 'expanded'
      // `on`/`brief`/`full` and `true` are what this command used to take for an
      // open thought, `off`/`false` for a folded one: all of them mean the same two.
      const level =
        asked === 'collapsed' || asked === 'off' || asked === 'false'
          ? 'collapsed'
          : asked === 'expanded' || asked === 'on' || asked === 'true' || asked === 'brief' || asked === 'full'
            ? 'expanded'
            : undefined
      if (!level) {
        return {
          handled: true,
          reply:
            `Thinking display: ${current}. This is how the reasoning is drawn — expanded opens it ` +
            `under the question, collapsed keeps it folded there, a click away — the model thinks ` +
            `either way, and /effort is what changes that. Use /thinking expanded|collapsed`,
        }
      }
      context.persistDisplay({ thinking: level })
      return {
        handled: true,
        reply:
          level === 'collapsed'
            ? 'Thinking display: collapsed — the reasoning stays folded under the question, and opens on a click. Saved for every surface. The model still thinks.'
            : 'Thinking display: expanded — the reasoning opens under the question. Saved for every surface.',
      }
    }

    case 'effort': {
      if (context.effortLocked) return { handled: true, reply: context.effortLocked }
      if (!context.persistEffort) {
        return { handled: true, reply: 'Reasoning effort is not available on this surface.' }
      }
      const asked = argument.trim().toLowerCase()
      const level = (REASONING_EFFORTS as readonly string[]).includes(asked)
        ? (asked as ReasoningEffort)
        : asked === 'default' || asked === 'off'
          ? DEFAULT_REASONING_EFFORT
          : null
      if (level === null) {
        return {
          handled: true,
          reply: `Reasoning effort: ${context.effort ?? DEFAULT_REASONING_EFFORT}. Use /effort low|medium|high`,
        }
      }
      context.persistEffort(level)
      return {
        handled: true,
        reply: `Reasoning effort: ${level} — this one changes how the model answers, and what it costs. Saved for every surface.`,
      }
    }

    case 'provider': {
      if (context.providerLocked) return { handled: true, reply: context.providerLocked }
      const list = context.providers ?? []
      const asked = argument.trim()
      if (!asked) return { handled: true, reply: describeProviders(list, context.currentProvider) }
      // An id it does not know answers with the valid ones, never a silent fall
      // back to the provider already in use.
      if (!list.some((item) => item.id === asked)) {
        return { handled: true, reply: `No provider "${asked}".\n${describeProviders(list, context.currentProvider)}` }
      }
      if (!context.persistProvider) {
        return { handled: true, reply: 'Changing the provider is not available on this surface.' }
      }
      try {
        const landed = context.persistProvider(asked)
        return {
          handled: true,
          reply: `Provider: ${landed.name} — now answering with ${landed.model}. Saved for every surface.`,
        }
      } catch (error) {
        return { handled: true, reply: errorMessage(error) }
      }
    }

    case 'new': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.newSession) {
        return { handled: true, reply: 'Session switching is not available on this surface.' }
      }
      const { id } = await context.newSession(argument || undefined)
      return {
        handled: true,
        reply: `Started a new session: ${id}. /sessions to list, /resume ${id} to come back.`,
      }
    }

    case 'sessions': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.listSessions) {
        return { handled: true, reply: 'Session switching is not available on this surface.' }
      }
      const outcome = buildSessionsList(await context.listSessions(), argument, undefined, {
        // The install's projects, read once per listing, so each session says
        // which project it is working in — on every surface that draws this list.
        projectNames: projectNames(),
      })
      if (!outcome.ok) return { handled: true, reply: outcome.error }
      return { handled: true, ...outcome.result }
    }

    case 'resume': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.resumeSession) {
        return { handled: true, reply: 'Session switching is not available on this surface.' }
      }
      if (!argument) return { handled: true, reply: 'Usage: /resume <id>. See /sessions for the ids.' }
      const switched = await context.resumeSession(argument)
      return {
        handled: true,
        reply: switched
          ? `Switched to session ${argument}.`
          : `No session "${argument}". See /sessions for the ids.`,
      }
    }

    case 'fork': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.forkSession) {
        return { handled: true, reply: 'Session switching is not available on this surface.' }
      }
      const { targetId, upToTurn } = parseForkArgument(argument)
      const result = await context.forkSession(targetId, upToTurn !== undefined ? { upToTurn } : undefined)
      if (!result) {
        return {
          handled: true,
          reply: targetId ? `No session "${targetId}". See /sessions for the ids.` : 'Could not fork session.',
        }
      }
      return {
        handled: true,
        reply: `Branched into new session: ${result.id}. /sessions to list, /resume ${result.id} to come back.`,
      }
    }

    case 'folder': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.setSessionFolder) {
        return { handled: true, reply: 'Session folder selection is not available on this surface.' }
      }
      const asked = argument.trim()
      if (!asked) {
        const current = context.sessionFolder?.() ?? null
        return {
          handled: true,
          reply: `Session folder: ${current ?? 'Default directory'}. Use /folder <path|none>`,
        }
      }
      try {
        const target = asked.toLowerCase() === 'none' ? null : asked
        const landed = await context.setSessionFolder(target)
        return {
          handled: true,
          reply: landed ? `Session folder: ${landed}.` : 'Session folder: Default directory.',
        }
      } catch (error) {
        return { handled: true, reply: errorMessage(error) }
      }
    }

    case 'compact': {
      if (!context.compactSession) {
        return { handled: true, reply: 'Compaction is not available on this surface.' }
      }
      return { handled: true, reply: compactReply(await context.compactSession()) }
    }

    case 'stats': {
      if (!context.sessionStats) {
        return { handled: true, reply: 'Session stats are not available on this surface.' }
      }
      return { handled: true, reply: formatStats(await context.sessionStats()) }
    }

    case 'jobs':
      return { handled: true, reply: jobsReply(argument, context) }

    case 'crew': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.crew) return { handled: true, reply: 'Crew is not available on this surface.' }
      const id = argument.trim()
      const tokens = id.split(/\s+/).filter(Boolean)
      const sub = tokens[0] ?? ''
      let mutating = false
      try {
        if (sub === 'create') {
          mutating = true
          const name = id.slice(sub.length).trim()
          if (!name) return { handled: true, reply: 'Usage: /crew create <name>.' }
          if (/[\r\n]/.test(name)) return { handled: true, reply: 'A bot name must fit on one line.' }
          if (!context.createCrewBot) return { handled: true, reply: 'Creating a bot is not available on this surface.' }
          const bot = await context.createCrewBot({ name })
          return {
            handled: true,
            reply: `Created bot ${bot.name} (@${bot.handle}, id: ${bot.id}).`,
            actions: [[{ id: `crew-chat:${bot.id}`, label: 'Chat with bot', style: 'primary' }]],
          }
        }
        if (sub === 'handle') {
          mutating = true
          if (tokens.length !== 3) return { handled: true, reply: 'Usage: /crew handle <id> <handle>.' }
          if (!context.updateCrewProfile) return { handled: true, reply: 'Updating a bot handle is not available on this surface.' }
          const bot = await context.updateCrewProfile(tokens[1]!, { handle: tokens[2]! })
          return { handled: true, reply: `Updated handle for ${bot.name} to @${bot.handle}.` }
        }
        if (sub === 'instructions') {
          mutating = true
          const match = /^\S+\s+(\S+)\s+([\s\S]+)$/.exec(id)
          if (!match) return { handled: true, reply: 'Usage: /crew instructions <id> <text | none>.' }
          if (!context.updateCrewProfile) return { handled: true, reply: 'Updating bot instructions is not available on this surface.' }
          const rawText = match[2]!.trim()
          const instructions = rawText.toLowerCase() === 'none' ? '' : rawText
          const bot = await context.updateCrewProfile(match[1]!, { instructions })
          return {
            handled: true,
            reply: bot.instructions
              ? `Updated instructions for ${bot.name}.`
              : `Cleared instructions for ${bot.name}.`,
          }
        }
        if (sub === 'chat') {
          mutating = true
          if (tokens.length !== 2) return { handled: true, reply: 'Usage: /crew chat <id>.' }
          if (!context.newSession) return { handled: true, reply: 'Session switching is not available on this surface.' }
          const bots = context.crew()
          const ref = tokens[1]!
          const normalized = ref.replace(/^@+/, '').toLowerCase()
          const bot = bots.find((entry) => entry.id === ref || entry.handle === normalized)
          if (!bot) return { handled: true, reply: `No bot matched "${ref}". Use /crew to list bots.` }
          const { id: sessionId } = await context.newSession(undefined, { botId: bot.id })
          return {
            handled: true,
            reply: `Started a direct chat session with ${bot.name}: ${sessionId}. /sessions to list, /resume ${sessionId} to come back.`,
          }
        }
        if (sub === 'avatar') {
          mutating = true
          const [, botId, ...rest] = tokens
          if (!botId) return { handled: true, reply: 'Usage: /crew avatar <id> [shuffle | shape=<shape> eyes=<eyes> accessory=<accessory> palette=<palette>].' }
          if (!context.updateCrewAvatar) return { handled: true, reply: 'Updating a bot avatar is not available on this surface.' }
          if (rest.length === 0 || (rest.length === 1 && rest[0] === 'shuffle')) {
            const bot = await context.updateCrewAvatar(botId, 'shuffle')
            return { handled: true, reply: `Updated avatar for ${bot.name}: ${formatBotAvatarBadge(resolveBotAvatar(bot))}.` }
          }
          const patch: Partial<CrewAvatar> = {}
          for (const token of rest) {
            const eq = token.indexOf('=')
            const key = eq === -1 ? '' : token.slice(0, eq)
            const val = eq === -1 ? '' : token.slice(eq + 1)
            if (!val || !['shape', 'eyes', 'accessory', 'palette'].includes(key)) {
              return { handled: true, reply: 'Usage: /crew avatar <id> [shuffle | shape=<shape> eyes=<eyes> accessory=<accessory> palette=<palette>].' }
            }
            ;(patch as Record<string, string>)[key] = val
          }
          const bot = await context.updateCrewAvatar(botId, patch)
          return { handled: true, reply: `Updated avatar for ${bot.name}: ${formatBotAvatarBadge(resolveBotAvatar(bot))}.` }
        }
        if (sub === 'env') {
          const botId = tokens[1]
          if (!botId) {
            return {
              handled: true,
              reply: 'Usage: /crew env <id> [clear | provider=<id|none> model=<id|none> effort=<low|medium|high|none> browser=<profile|none> google=<account|none> project=<id|none> memory=<shared|private|off|none> mcp=<a,b|none|all> skills=<all|none|only:a,b> tools=<all|allow:a,b|deny:a,b>].',
            }
          }
          const bots = context.crew()
          const bot = bots.find((entry) => entry.id === botId || entry.handle === botId.replace(/^@+/, '').toLowerCase())
          if (!bot) return { handled: true, reply: `No bot matched "${botId}". Use /crew to list bots.` }
          const rest = tokens.slice(2)
          if (rest.length === 0) {
            const env = bot.environment
            if (!env) return { handled: true, reply: `${bot.name} (${bot.id}) uses the default environment (no overrides).` }
            const lines = [`Environment for ${bot.name} (${bot.id}):`]
            if (env.provider || env.model) lines.push(`- model: ${env.provider ? `${env.provider}/` : ''}${env.model ?? '(default)'}`)
            if (env.reasoningEffort) lines.push(`- effort: ${env.reasoningEffort}`)
            if (env.browserProfile) lines.push(`- browser: ${env.browserProfile}`)
            if (env.googleAccount) lines.push(`- google: ${env.googleAccount}`)
            if (env.project) lines.push(`- project: ${env.project}`)
            if (env.memory) lines.push(`- memory: ${env.memory}`)
            if (env.tools) lines.push(`- tools: ${env.tools.mode}${env.tools.mode === 'all' ? '' : ` (${env.tools.names.join(', ') || 'none'})`}`)
            if (env.mcpServers !== undefined) lines.push(`- mcp: ${env.mcpServers.length ? env.mcpServers.join(', ') : 'none'}`)
            if (env.skills) lines.push(`- skills: ${env.skills.mode}${env.skills.mode === 'only' ? ` (${env.skills.names.join(', ') || 'none'})` : ''}`)
            return { handled: true, reply: lines.join('\n') }
          }
          mutating = true
          if (!context.updateCrewProfile) return { handled: true, reply: 'Updating bot environment is not available on this surface.' }
          if (rest.length === 1 && rest[0] === 'clear') {
            await context.updateCrewProfile(bot.id, { environment: null })
            return { handled: true, reply: `Cleared environment overrides for ${bot.name}.` }
          }
          const validKeys = ['provider', 'model', 'effort', 'browser', 'google', 'project', 'memory', 'mcp', 'skills', 'tools']
          const patch: BotEnvironmentPatch = {}
          for (const token of rest) {
            const eq = token.indexOf('=')
            const key = eq === -1 ? '' : token.slice(0, eq)
            const val = eq === -1 ? '' : token.slice(eq + 1)
            if (!val || !validKeys.includes(key)) {
              return { handled: true, reply: `Unknown environment setting "${token}". Valid keys: ${validKeys.join(', ')}.` }
            }
            if (key === 'provider') patch.provider = val === 'none' ? null : val
            else if (key === 'model') patch.model = val === 'none' ? null : val
            else if (key === 'effort') {
              if (val === 'none') patch.reasoningEffort = null
              else if ((REASONING_EFFORTS as readonly string[]).includes(val)) patch.reasoningEffort = val as ReasoningEffort
              else return { handled: true, reply: `Invalid effort "${val}". Valid values: ${REASONING_EFFORTS.join(', ')}, none.` }
            } else if (key === 'browser') patch.browserProfile = val === 'none' ? null : val
            else if (key === 'google') patch.googleAccount = val === 'none' ? null : val
            else if (key === 'project') patch.project = val === 'none' ? null : val
            else if (key === 'memory') {
              if (val === 'none') patch.memory = null
              else if ((BOT_MEMORY_MODES as readonly string[]).includes(val)) patch.memory = val as BotMemoryMode
              else return { handled: true, reply: `Invalid memory "${val}". Valid values: ${BOT_MEMORY_MODES.join(', ')}, none.` }
            } else if (key === 'mcp') {
              if (val === 'all') patch.mcpServers = null
              else if (val === 'none') patch.mcpServers = []
              else patch.mcpServers = val.split(',').map((s) => s.trim()).filter(Boolean)
            } else if (key === 'skills') {
              if (val === 'all') patch.skills = { mode: 'all' }
              else if (val === 'none') patch.skills = { mode: 'none' }
              else if (val.startsWith('only:')) patch.skills = { mode: 'only', names: val.slice(5).split(',').map((s) => s.trim()).filter(Boolean) }
              else return { handled: true, reply: `Invalid skills value "${val}". Valid values: all, none, only:<a,b>.` }
            } else if (key === 'tools') {
              if (val === 'all') patch.tools = { mode: 'all' }
              else if (val.startsWith('allow:')) patch.tools = { mode: 'allow', names: val.slice(6).split(',').map((s) => s.trim()).filter(Boolean) }
              else if (val.startsWith('deny:')) patch.tools = { mode: 'deny', names: val.slice(5).split(',').map((s) => s.trim()).filter(Boolean) }
              else return { handled: true, reply: `Invalid tools value "${val}". Valid values: all, allow:<a,b>, deny:<a,b>.` }
            }
          }
          const updated = await context.updateCrewProfile(bot.id, { environment: patch })
          return { handled: true, reply: `Updated environment for ${updated.name} (${updated.id}).` }
        }
        if (sub === 'rename') {
          mutating = true
          const match = /^\S+\s+(\S+)\s+([\s\S]+)$/.exec(id)
          if (!match) return { handled: true, reply: 'Usage: /crew rename <id> <name>.' }
          if (/[\r\n]/.test(match[2]!)) return { handled: true, reply: 'A bot name must fit on one line.' }
          if (!context.renameCrewBot) return { handled: true, reply: 'Renaming a bot is not available on this surface.' }
          const bot = await context.renameCrewBot(match[1]!, match[2]!)
          return { handled: true, reply: `Renamed bot ${bot.id} to ${bot.name}.` }
        }
        if (sub === 'guide') {
          mutating = true
          const match = /^\S+\s+(\S+)\s+([\s\S]+)$/.exec(id)
          if (!match) return { handled: true, reply: 'Usage: /crew guide <id> <text>.' }
          if (!context.guideCrewBot) return { handled: true, reply: 'Guiding a bot is not available on this surface.' }
          await context.guideCrewBot(match[1]!, match[2]!)
          return { handled: true, reply: 'Guidance queued for the bot.' }
        }
        if (sub === 'stop') {
          mutating = true
          if (tokens.length !== 2) return { handled: true, reply: 'Usage: /crew stop <id>.' }
          if (!context.stopCrewBot) return { handled: true, reply: 'Stopping a bot is not available on this surface.' }
          await context.stopCrewBot(tokens[1]!)
          return { handled: true, reply: 'Stop requested.' }
        }
        if (sub === 'keep') {
          mutating = true
          if (tokens.length !== 2) return { handled: true, reply: 'Usage: /crew keep <id>.' }
          if (!context.keepCrewBot) return { handled: true, reply: 'Keeping a bot is not available on this surface.' }
          const bot = await context.keepCrewBot(tokens[1]!)
          return { handled: true, reply: `Kept bot ${bot.name} (${bot.id}) in Crew.` }
        }
        if (sub === 'remove') {
          mutating = true
          if (tokens.length !== 2) return { handled: true, reply: 'Usage: /crew remove <id>.' }
          if (!context.removeCrewBot) return { handled: true, reply: 'Removing a bot is not available on this surface.' }
          const { bot, retainedBrowserProfile } = await context.removeCrewBot(tokens[1]!)
          const profileNote = retainedBrowserProfile
            ? ` Browser profile "${retainedBrowserProfile}" was kept on disk.`
            : ''
          return { handled: true, reply: `Removed bot ${bot.name} (${bot.id}).${profileNote}` }
        }
        if (sub === 'triggers') {
          if (tokens.length > 2) return { handled: true, reply: 'Usage: /crew triggers [botId].' }
          if (!context.listTriggers) return { handled: true, reply: 'Triggers are not available on this surface.' }
          let filterBot: CrewBot | undefined
          if (tokens[1]) {
            const bots = context.crew({ includeArchived: true })
            const ref = tokens[1]
            const normalizedRef = ref.replace(/^@+/, '').toLowerCase()
            filterBot = bots.find((entry) => entry.id === ref || entry.handle === normalizedRef)
            if (!filterBot) {
              return { handled: true, reply: `No bot matched "${ref}". Use /crew to list bots.` }
            }
          }
          const triggers = context.listTriggers(filterBot?.id)
          if (!triggers.length) {
            return {
              handled: true,
              reply: filterBot ? `No triggers for ${filterBot.name}.` : 'No bot triggers yet.',
            }
          }
          return {
            handled: true,
            reply: triggers
              .map(
                (trigger) =>
                  `${trigger.name} (${trigger.id}) — ${trigger.status} — ${trigger.sourceLabel}${trigger.state.lastError ? ` · Error: ${trigger.state.lastError}` : ''}`,
              )
              .join('\n'),
          }
        }
        if (sub === 'trigger') {
          const action = tokens[1]
          const triggerId = tokens[2]
          if (
            !action ||
            !['pause', 'resume', 'test', 'remove'].includes(action) ||
            tokens.length !== 3 ||
            !triggerId
          ) {
            return { handled: true, reply: 'Usage: /crew trigger pause|resume|test|remove <id>.' }
          }
          if (action === 'pause' || action === 'resume') {
            mutating = true
            if (!context.controlTrigger) {
              return { handled: true, reply: 'Controlling triggers is not available on this surface.' }
            }
            const trigger = await context.controlTrigger(triggerId, action as 'pause' | 'resume')
            return { handled: true, reply: `${trigger.name} (${trigger.id}) — ${trigger.status}.` }
          }
          if (action === 'test') {
            if (!context.testTrigger) {
              return { handled: true, reply: 'Testing triggers is not available on this surface.' }
            }
            const outcome = await context.testTrigger(triggerId)
            if (!outcome.ok) return { handled: true, reply: `Trigger test failed: ${outcome.error}` }
            if (!outcome.events.length) return { handled: true, reply: 'Trigger test succeeded: 0 matching events.' }
            const preview = outcome.events.slice(0, 5).map((event) => `- ${event.summary}`)
            return {
              handled: true,
              reply: `Trigger test succeeded (${outcome.events.length} ${outcome.events.length === 1 ? 'event' : 'events'}):\n${preview.join('\n')}`,
            }
          }
          mutating = true
          if (!context.removeTrigger) {
            return { handled: true, reply: 'Removing triggers is not available on this surface.' }
          }
          const trigger = await context.removeTrigger(triggerId)
          return { handled: true, reply: `Removed trigger ${trigger.name} (${trigger.id}).` }
        }
        if (tokens.length > 1) return { handled: true, reply: 'Usage: /crew [id | archived | create <name> | rename <id> <name> | handle <id> <handle> | instructions <id> <text|none> | env <id> [...] | chat <id> | avatar <id> [shuffle] | stop <id> | guide <id> <text> | keep <id> | remove <id> | triggers [botId] | trigger pause|resume|test|remove <id>].' }
        const formatBotLine = (bot: CrewBot) => {
          const last = bot.assignments.at(-1)
          const handleTag = bot.handle ? ` @${bot.handle}` : ''
          return `${formatBotAvatarBadge(resolveBotAvatar(bot))} ${bot.name}${handleTag} (${bot.id}) — ${last?.state ?? 'available'}${last ? ` — ${last.mission}` : ''}`
        }
        if (sub === 'archived') {
          const archived = context.crew({ includeArchived: true }).filter((bot) => bot.archivedAt !== undefined)
          return {
            handled: true,
            reply: archived.length
              ? archived.map(formatBotLine).join('\n')
              : 'No archived task bots.',
          }
        }
        if (!tokens.length) {
          const active = context.crew()
          const archivedCount = context.crew({ includeArchived: true }).filter((bot) => bot.archivedAt !== undefined).length
          if (active.length === 0) {
            return {
              handled: true,
              reply: archivedCount > 0
                ? `No active Crew bots. ${archivedCount} archived task ${archivedCount === 1 ? 'bot' : 'bots'} — use /crew archived to view.`
                : 'No Crew bots yet.',
            }
          }
          const lines = active.map(formatBotLine)
          if (archivedCount > 0) {
            lines.push(`Archived task bots: ${archivedCount} (/crew archived)`)
          }
          return { handled: true, reply: lines.join('\n') }
        }
        const bots = context.crew({ includeArchived: true })
        const ref = tokens[0]!
        const normalizedRef = ref.replace(/^@+/, '').toLowerCase()
        const bot = bots.find((entry) => entry.id === ref || entry.handle === normalizedRef)
        if (!bot) return { handled: true, reply: 'No bot has that id. Use /crew to list bots, or /crew stop <id> to stop one.' }
        const handleLine = `${bot.handle ? `Mention: @${bot.handle} · ` : ''}ID: ${bot.id}${bot.archivedAt !== undefined ? ' · archived' : ''}`
        const instructionsLine = bot.instructions ? `Instructions:\n${bot.instructions}` : undefined
        const botTriggers = context.listTriggers?.(bot.id) ?? []
        const triggersLine = botTriggers.length
          ? `Triggers:\n${botTriggers
              .map(
                (trigger) =>
                  `${trigger.name} (${trigger.id}) — ${trigger.status} — ${trigger.sourceLabel}${trigger.state.lastError ? ` · Error: ${trigger.state.lastError}` : ''}`,
              )
              .join('\n')}`
          : undefined
        return {
          handled: true,
          reply: [
            `${formatBotAvatarBadge(resolveBotAvatar(bot))} ${bot.name}\n${handleLine}`,
            ...(instructionsLine ? [instructionsLine] : []),
            ...(triggersLine ? [triggersLine] : []),
            ...[...bot.assignments].reverse().map((item) => {
              const status = item.stopRequestedAt && item.state === 'running' ? `${item.state} (stop requested)` : item.state
              const guidance = (item.guidance ?? []).map((g) => `\n${g.text} — ${g.appliedAt ? 'applied' : item.state === 'running' ? 'queued' : 'not applied'}`).join('')
              return `${status} · ${item.provider ? `${item.provider} · ` : ''}${item.model}\n${item.mission}${guidance}${item.report ? `\n${item.report}` : ''}`
            }),
          ].join('\n\n'),
          actions: [[{ id: `crew-chat:${bot.id}`, label: 'Chat with bot', style: 'primary' }]],
        }
      } catch (error) {
        return { handled: true, reply: `${mutating ? 'Could not manage Crew' : 'Could not read Crew'}: ${errorMessage(error)}` }
      }
    }

    case 'clear':
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      await context.resetSession?.()
      return { handled: true, reply: 'Session cleared.' }

    case 'skills':
      return { handled: true, reply: formatSkillList(context.skills?.() ?? []) }

    case 'memory': {
      if (context.memoryLocked) return { handled: true, reply: context.memoryLocked }
      if (!context.memories) {
        return { handled: true, reply: 'Memory is not available on this surface.' }
      }
      const asked = argument.trim()
      const usage = 'Usage: /memory [search <words> | page <number> | edit <id> <text> | forget <id>].'
      if (/^forget\b/i.test(asked)) {
        const id = asked.replace(/^forget\b/i, '').trim()
        if (!id) return { handled: true, reply: 'Usage: /memory forget <id>. The ids come from /memory.' }
        const removed = (await context.forgetMemory?.(id)) ?? false
        return { handled: true, reply: removed ? `Forgotten: ${id}. Past messages remain in history and may still be recalled.` : `Nothing matches "${id}". Run /memory for the ids.` }
      }
      if (/^edit\b/i.test(asked)) {
        const match = asked.match(/^edit\s+(\S+)\s+([\s\S]+)$/i)
        if (!match) return { handled: true, reply: usage }
        if (!context.updateMemory) return { handled: true, reply: 'Editing memory is not available on this surface.' }
        const result = await context.updateMemory(match[1]!, match[2]!)
        return { handled: true, reply: result.ok ? 'Note updated.' : result.error }
      }
      const search = asked.match(/^search\s+(.+?)(?:\s+--page\s+([1-9]\d*))?$/i)
      const page = asked.match(/^page\s+([1-9]\d*)$/i)
      if (asked && !search && !page) return { handled: true, reply: usage }
      const pageNumber = Number(page?.[1] ?? search?.[2] ?? 1)
      const offset = (pageNumber - 1) * 12
      const notes = await context.memories(13, search?.[1], offset)
      if (notes.length === 0 && search) return { handled: true, reply: 'No notes match your search.' }
      if (notes.length === 0 && offset > 0) return { handled: true, reply: 'No notes on that page.' }
      const next = search ? `/memory search ${search[1]} --page ${pageNumber + 1}` : `/memory page ${pageNumber + 1}`
      return { handled: true, reply: `${formatMemoryList(notes.slice(0, 12), memoryProjectNames())}${notes.length > 12 ? `\nMore notes: ${next}` : ''}` }

    }

    case 'export': {
      // An argument it does not know is answered, not ignored: silently writing
      // Markdown because someone typed `xml` is a command doing something other
      // than what it was asked. Checked first, because it needs no session.
      if (argument && argument !== 'md' && argument !== 'json') {
        return {
          handled: true,
          reply: 'Export as what? `/export` for Markdown, `/export json` for the entries themselves.',
        }
      }
      if (!context.sessionStats) return { handled: true, reply: 'This surface cannot export.' }
      const format: ExportFormat = argument === 'json' ? 'json' : 'md'
      const stats = await context.sessionStats()
      const written = await writeSessionExport({ id: stats.id, title: stats.title, format })
      return {
        handled: true,
        reply: written
          ? describeExport(written)
          : `Nothing to export for ${stats.id}: the log has nothing from it yet. A session is written out as it runs, so a session that has not had a turn has nothing.`,
      }
    }

    case 'status':
      return {
        handled: true,
        reply:
          context.status ??
          `Permission mode: ${context.policy?.mode ?? 'ask'}. ${describeDisplay(context.display)}` +
            ` · effort: ${context.effort ?? DEFAULT_REASONING_EFFORT}`,
      }

    case 'model': {
      if (context.modelLocked) return { handled: true, reply: context.modelLocked }
      const asked = argument.trim()
      if (!asked) {
        if (!context.models) {
          return { handled: true, reply: 'Listing models is not available on this surface.' }
        }
        const name =
          context.providers?.find((item) => item.id === context.currentProvider)?.name ??
          context.currentProvider ??
          'this provider'
        try {
          return { handled: true, reply: describeModels(name, await context.models(), context.currentModel) }
        } catch (error) {
          return { handled: true, reply: errorMessage(error) }
        }
      }
      if (!context.persistModel) {
        return { handled: true, reply: 'Changing the model is not available on this surface.' }
      }
      // The id is not checked against the catalog: the catalog is a network call,
      // an id it does not list can still be served (a custom endpoint, a model
      // added since the cache), and one that is wrong fails loudly on the turn
      // that uses it — never a quiet fall back to a model nobody asked for.
      try {
        const landed = context.persistModel(asked)
        return { handled: true, reply: `Model: ${landed.model} — now answering with it. Saved for every surface.` }
      } catch (error) {
        return { handled: true, reply: errorMessage(error) }
      }
    }

    case 'browser': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      if (!context.browserProfile) return { handled: true, reply: 'Browser profiles are unavailable on this surface.' }
      try {
        return { handled: true, reply: await context.browserProfile(argument) }
      } catch (error) {
        return { handled: true, reply: errorMessage(error) }
      }
    }

    case 'computer': {
      if (context.sessionLocked) return { handled: true, reply: context.sessionLocked }
      const sub = argument.trim().toLowerCase()
      if (sub !== 'setup') {
        return {
          handled: true,
          reply: 'Usage: /computer setup — start a new session to troubleshoot Hyprland Computer Use setup.',
        }
      }
      if (!context.probeComputer) {
        return { handled: true, reply: 'Computer Use diagnostics are not available on this surface.' }
      }
      if (!context.newSession) {
        return { handled: true, reply: 'Session switching is not available on this surface.' }
      }
      try {
        const status = await context.probeComputer()
        const help = computerSetupHelp(status)
        if (!help) {
          return { handled: true, reply: computerSetupUnavailableReply(status) }
        }
        const { id } = await context.newSession()
        return {
          handled: true,
          reply: `Started a new session for Computer Use setup: ${id}.`,
          prompt: help.prompt,
        }
      } catch (error) {
        return { handled: true, reply: `Could not start Computer Use setup: ${errorMessage(error)}` }
      }
    }

    case 'setup':
      return {
        handled: true,
        reply: 'Run `milo setup` in a terminal to change the provider, model and keys.',
      }

    default:
      return { handled: true, reply: `Unknown command: /${command}. Try /help` }
  }
}

/**
 * The commands that act on the turn rather than on the session. They cannot go
 * through `handleCommand`, which runs *inside* a queued turn: `/stop` waiting
 * behind the turn it is meant to stop is no stop at all, and `/steer` and
 * `/queue` say where a text goes, which is only decidable before it is queued.
 */
export type TurnControl =
  | { action: 'stop' }
  | { action: 'steer' | 'queue'; text: string }

export function parseTurnControl(raw: string): TurnControl | null {
  if (!raw.startsWith('/')) return null
  const { command, argument } = parse(raw)
  switch (command.toLowerCase()) {
    case 'stop':
      return { action: 'stop' }
    case 'steer':
    case 'queue':
      // An empty argument is not "no command": it is the command without its
      // text, and the reply has to say so rather than fall through to "unknown".
      return { action: command.toLowerCase() as 'steer' | 'queue', text: argument }
    default:
      return null
  }
}

/** Whether a slash command inspects or controls bots and must bypass TurnQueue. */
export function isImmediateCrewCommand(raw: string): boolean {
  if (!raw.startsWith('/')) return false
  const cmd = parse(raw).command.toLowerCase()
  return cmd === 'crew'
}

/**
 * What a surface has to be able to do with the turn running now, so that `/stop`,
 * `/steer` and `/queue` mean the same thing in a terminal, on Telegram and on
 * Discord. Each surface binds its own machinery behind this — the bots their
 * `TurnQueue`, the CLI its refs. The vocabulary and the rules are what is shared;
 * only the plumbing is local.
 */
export interface TurnControlTarget {
  /** Hands text to the running turn; false when there is nobody to hand it to. */
  steer(text: string): boolean
  /** True while a turn is running — queued is not running. */
  busy(): boolean
  queued(): number
  stop(): { stopped: boolean; dropped: number }
}

/** One conversation of a `TurnQueue`, as the control commands see it. */
export function turnOf(turns: TurnQueue, key: string): TurnControlTarget {
  return {
    steer: (text) => turns.steer(key, text),
    busy: () => turns.busy(key),
    queued: () => turns.queued(key),
    stop: () => turns.stop(key),
  }
}

export interface TurnControlContext {
  turn: TurnControlTarget
  /**
   * Starts a turn for `text` — the surface's own path, so that a command asking
   * for a turn lands wherever a message asking for one would.
   */
  start: (text: string) => void
}

/** Carries out `/stop`, `/steer` and `/queue` against the turn running now. */
export function handleTurnControl(raw: string, context: TurnControlContext): CommandResult {
  const control = parseTurnControl(raw)
  if (!control) return { handled: false }
  const { turn, start } = context

  switch (control.action) {
    case 'stop': {
      const { stopped, dropped } = turn.stop()
      if (!stopped) return { handled: true, reply: 'Nothing is running to stop.' }
      return {
        handled: true,
        reply:
          dropped === 0
            ? '🛑 Stopped.'
            : `🛑 Stopped — and dropped ${dropped} message${dropped === 1 ? '' : 's'} that ${
                dropped === 1 ? 'was' : 'were'
              } waiting behind it.`,
      }
    }

    case 'steer': {
      if (!control.text) {
        return {
          handled: true,
          reply: 'Usage: /steer <text> — it joins the turn running now, at its next step. Plain text does the same.',
        }
      }
      if (turn.steer(control.text)) {
        return { handled: true, reply: '↳ Handed to the turn running now; it reads it at the next step.' }
      }
      start(control.text)
      return { handled: true, reply: 'Nothing was running, so this is its own turn.' }
    }

    case 'queue': {
      if (!control.text) {
        return {
          handled: true,
          reply: 'Usage: /queue <text> — a turn of its own, after the one running now.',
        }
      }
      const behind = turn.busy()
      start(control.text)
      if (!behind) return { handled: true, reply: 'Nothing was running, so this is running now.' }
      const waiting = turn.queued()
      return {
        handled: true,
        reply: `⏳ Queued behind the turn running now${waiting > 1 ? ` (${waiting} waiting)` : ''}.`,
      }
    }
  }
}

/**
 * What to say about a compaction, in one place: the CLI, the bots, the web and the
 * phone must not disagree about whether "nothing to compact" or "dropped without a
 * summary" is the answer the person gets. The fold itself is worded by
 * `describeCompaction`, which the automatic pass reports through as well — the same
 * numbers, whether the fold was asked for or made on its own.
 */
export function compactReply(result: CompactResult): string {
  // "Nothing to compact" is an answer, not a failure, and it is the common one: a
  // session younger than `keepTurns` turns has nothing worth folding.
  if (result.reason) return `Nothing to compact: ${result.reason}.`
  return `${describeCompaction(result)} /stats for what is left.`
}

/** Inline-button payloads: `perm:<id>:allow|deny|always`. */
export function encodePermission(id: string, allowed: boolean, remember = false): string {
  return `perm:${id}:${allowed ? (remember ? 'always' : 'allow') : 'deny'}`
}

export function decodePermission(data: string): { id: string; allowed: boolean; remember: boolean } | null {
  const parts = data.split(':')
  if (parts.length !== 3 || parts[0] !== 'perm') return null
  const id = parts[1]
  const action = parts[2]
  if (!id || (action !== 'allow' && action !== 'deny' && action !== 'always')) return null
  return { id, allowed: action !== 'deny', remember: action === 'always' }
}
