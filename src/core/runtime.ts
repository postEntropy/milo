import { existsSync } from 'node:fs'
import path from 'node:path'
import { resolveToolPath } from './tools/walk.js'
import type { MediaModelsConfig, SessionsConfig } from './config/schema.js'
import { BrowserExtensionBridge, type BrowserSession } from './browser/index.js'
import type { BrowserProfiles } from './browser-profiles.js'
import type { ComputerManager } from './computer/index.js'
import type { JobManager } from './jobs/index.js'
import type { Classifier } from './classifier/index.js'
import type { GoogleAccount } from './config/schema.js'
import { listNamedGoogleAccounts, resolveGoogleAccount } from './google/accounts.js'
import { isGoogleEnabled, type GoogleState } from './google/state.js'
import type { SearchState } from './search/state.js'
import type { CredentialStatus } from './config/credentials.js'
import { resolveBotEnvironment, type CrewEnvironmentOptions, type Outcome, type ResolvedBotEnvironment } from './bot-environment.js'
import { mcpFacts, type McpServers } from './mcp/servers.js'
import type { HistoryWriter } from './history.js'
import type { TraceWriter } from './traces.js'
import type { Memory, MemoryScope } from './memory/index.js'
import { scopeKey } from './memory/index.js'
import { DEFAULT_REASONING_EFFORT, REASONING_EFFORTS, type Provider, type ReasoningEffort } from './providers/types.js'
import type { ModelProfile } from './providers/profile.js'
import type { Skill, SkillLibrary } from './skills/index.js'
import type { PermissionPolicy } from './tools/index.js'
import type { RoutineStore, ToolRegistry } from './tools/index.js'
import { type BotMemoryMode, type CrewBot, type CrewStore, type RemoveCrewBotResult, toBotAuthor } from './crew.js'
import { BOT_MEMORY_MODES } from './crew.js'
import type { BackgroundTaskStore } from './background-tasks.js'
import {
  testTriggerSource as probeTriggerSource,
  type NewTriggerSource,
  type SensorOutcome,
  type TriggerSource,
  type TriggerStore,
} from './triggers/index.js'
import { ROUTINE_GATEWAY } from './routines.js'
import { addProject, placeProject, projectViews, withProjectPlacement as lockProjectPlacement, type Project, type ProjectLookup, type ProjectPlacement } from './projects.js'
import type { VerificationResult } from './verification.js'
import type { ProjectInstructions } from './agent/instructions.js'
import { Session } from './session.js'
import {
  contextBudget,
  FileSessionSeen,
  MemoryRecapStore,
  MemorySessionStore,
  type RecapStore,
  type SessionRecord,
  type SessionSeen,
  type SessionStore,
  type SessionSummary,
  type SessionSurface,
  sessionRowLabel,
  withRecaps,
} from './sessions/index.js'
import { errorMessage } from '../util/errors.js'
import { logWarn } from '../util/log.js'
import { browserDir, browserExtensionStateFile } from './config/paths.js'
import { findPreset } from './config/presets.js'
import { listProviders, readAuth, setProvider as persistProvider } from './config/load.js'

export interface RuntimeOptions {
  provider: Provider
  /**
   * How a provider is built for a model. `auto` picks its wire from the model
   * id, so a runtime given this builds the provider again when `setModel` moves
   * it, rather than carrying the first one into turns it was never resolved
   * for. Absent on a runtime holding a fixed provider: a test, a script.
   */
  providerFor?: (model: string) => Provider
  providerForBot?: (provider: string, model: string) => Provider | undefined
  /**
   * The install's providers, so the runtime can move between them live. `use`
   * makes `id` the one later models resolve against (resolved from disk at that
   * moment, so one added since startup is found) and reports whether it exists;
   * `name` is what a surface calls it. Absent on a runtime holding a fixed
   * provider: a test, a script.
   */
  providerSwitch?: { use(id: string): boolean; name(id: string): string | undefined }
  model: string
  mediaModels?: MediaModelsConfig
  system: string
  registry: ToolRegistry
  memory: Memory
  /** Builds a scoped memory wrapper (with or without global turn history). */
  memoryForScope?: (scope: MemoryScope, options?: { includeTurns?: boolean }) => Memory
  /** Deletes all notes stored under a scope (used when removing a Crew bot). */
  deleteMemoryScope?: (scope: MemoryScope) => Promise<number>
  cwd: string
  /**
   * How a session's project is found: the folder it works in, or why it cannot be
   * worked in. Injected the way the stores are, so a runtime in a test needs no
   * projects file on disk, and a session with no project — most of them — never
   * calls it.
   */
  project?: ProjectLookup
  /**
   * How a session's project's own rules are read: the `AGENTS.md` of the folder it
   * works in, or why there are none to carry. Injected like `project`, so a runtime
   * in a test needs no folder on disk, and a session with no project never calls it.
   */
  instructions?: (placement: ProjectPlacement | undefined) => ProjectInstructions
  /**
   * The rules of this install itself (`~/.milo/AGENTS.md`), read live like the
   * project's so an edit lands on the next turn. Above every project's.
   */
  ownInstructions?: () => ProjectInstructions
  /** How the shell is contained; from `sandbox` in the config. */
  sandbox?: 'off' | 'workspace'
  /**
   * The project's own checks after a turn that wrote. Absent when the gate is
   * off, which is the default.
   */
  verify?: (project: Project) => Promise<VerificationResult>
  /** The skills directory, read live, so the index in every prompt stays current. */
  skills?: SkillLibrary
  maxSteps?: number
  maxTokens?: number
  temperature?: number
  recallLimit?: number
  /** Whether each finished turn is read for facts worth keeping. */
  derive?: boolean
  /** Whether finished turns derive dynamic quick-reply / follow-up suggestions. */
  followUps?: boolean
  permissionPolicy?: PermissionPolicy
  /**
   * The decision model's client, for a surface that asks it a question of its own —
   * the inbox sorting mail into labels, say. The permission layer is handed the same
   * instance through its own reviewer, so the two cannot disagree about the backend.
   * Absent when no classifier is configured.
   */
  classifier?: Classifier | null
  /** Defaults to an in-memory store, which keeps tests off the disk. */
  store?: SessionStore
  /** Where a session's recap is kept, out of its transcript. In-memory by default. */
  recaps?: RecapStore
  /**
   * Where the moment each session was last looked at is kept — what the unread
   * mark counts from. The install's own file by default; a runtime in a test can
   * hold it in memory.
   */
  seen?: SessionSeen
  sessions?: SessionsConfig
  /** Where turns are logged for later recall; absent means nothing is logged. */
  history?: HistoryWriter
  /** Where each request, tool and turn is timed and written down; absent means nothing is. */
  traces?: TraceWriter
  /**
   * The install's routine list, for the model to read and change. Absent on a
   * runtime that cannot touch routines, in which case the `routine` tool fails
   * cleanly.
   */
  routine?: RoutineStore
  crew?: CrewStore
  triggers?: TriggerStore
  testTriggerSource?: (
    source: TriggerSource | NewTriggerSource,
    options?: { cwd?: string; maxEvents?: number; signal?: AbortSignal; account?: string },
  ) => Promise<SensorOutcome>
  fireTriggerNow?: (
    id: string,
  ) => Promise<{ ok: true; runId: string; sessionId?: string; answer: string } | { ok: false; error: string }>
  backgroundTasks?: BackgroundTaskStore
  /**
   * What is known about a model — its window, output ceiling and reasoning mode —
   * for the compaction ceiling and the request's own limits.
   */
  modelProfile?: (model: string, providerId?: string) => Promise<ModelProfile | undefined>
  /** How hard the model should think; `medium` unless the config was changed. */
  reasoningEffort?: ReasoningEffort
  /**
   * The browser Milo drives, when one is configured. It is a process and a
   * socket with a lifetime, so it is closed on the way out rather than left for
   * the machine to reap.
   */
  browser?: BrowserSession | null
  browserProfiles?: BrowserProfiles | null
  /** Native desktop Computer Use manager, when enabled. */
  computer?: ComputerManager | null
  /** Optional faster/lighter model id for `computer_run` inner loops. */
  computerFastModel?: string
  /**
   * The external tool servers. They are processes with lifetimes, like the
   * browser, so they are let go on the way out instead of being left for the
   * machine to reap.
   */
  mcp?: McpServers | null
  /**
   * The background jobs: commands left running behind a conversation. Owned here
   * and closed on the way out, like the browser — a job lives as long as the
   * process that started it.
   */
  jobs?: JobManager | null
  /**
   * The Google grant as this run sees it. A value, not a getter: connecting an
   * account needs a restart for the tools to appear, so the line that describes
   * them is fixed for the life of the process with it.
   */
  /**
   * Web search configuration state as this run sees it. A value, not a getter:
   * adding a key or changing the provider needs a restart for `web_search` to appear.
   */
  search?: SearchState | null
  google?: GoogleState | null
  /** Resolves the default or a named Google account from current auth. */
  resolveGoogleAccount?: (name?: string) => GoogleAccount | null
  /** Credential readiness for all configured capabilities as this run sees it. */
  credentials?: readonly CredentialStatus[] | null
  /** How many page snapshots a request may carry; from the browser's config. */
  keepSnapshots?: number
  /** Maximum number of idle sessions kept in memory before older ones are evicted. */
  maxCachedSessions?: number
}

const DEFAULT_MAX_CACHED_SESSIONS = 16


/** What a caller may pin on a fresh session, beyond the scope it talks to. */
export interface NewSessionOptions {
  browserProfile?: string
  /** Optional named Google account pinned for this Session. */
  googleAccount?: string
  /** Tools the run may use with nobody to ask — a routine's standing grants. */
  grantedTools?: string[]
  strictGrants?: boolean
  /** Optional capability ceiling persisted by a parent caller (e.g. background task). */
  allowedTools?: string[]
  /** Optional skill ceiling persisted by a parent caller (e.g. background task). */
  allowedSkills?: string[]
  /** Optional memory privacy ceiling persisted by a parent caller (e.g. background task). */
  maxMemoryMode?: BotMemoryMode
  /** Optional folder confinement boundary persisted by a parent caller (e.g. background task). */
  confineTo?: string
  /** Fails opening a session when its requested project folder is missing or invalid. */
  strictProject?: boolean
  /** The chat its turns may send files to — a routine's own target. */
  deliverTo?: { gateway: string; chatId: string }
  /**
   * The project this session works in, by id. Absent is the install's own
   * directory — what every session before this one used.
   */
  project?: string
  /** The surface asking for it, when it is not the one that owns the scope. */
  surface?: SessionSurface
  /** Crew bot id to bind to a direct bot conversation Session. */
  botId?: string
  /** Optional model id override for this Session. */
  model?: string
  /** Optional provider id override for this Session (paired with `model`). */
  provider?: string
}

/**
 * The transport-agnostic core. Gateways ask it for a Session; the transport
 * address is only a pointer to the session currently bound to it, so the same
 * conversation can be picked up from another gateway.
 */
export class AgentRuntime {
  private readonly cache = new Map<string, Session>()
  private readonly store: SessionStore
  private readonly recaps: RecapStore
  private readonly seen: SessionSeen
  private readonly options: RuntimeOptions
  /** Recaps and work still owned by a Session leaving the cache. */
  private readonly pendingWrites = new Set<Promise<void>>()
  /** Scopes this process has opened a session for; see `sessionFor`. */
  private readonly opened = new Set<string>()
  /** Told when a session here began or ended a turn; see `onSessionsChanged`. */
  private readonly turnListeners = new Set<() => void>()
  /** Told when a turn here may have changed what is on disk; see `onWorkChanged`. */
  private readonly workListeners = new Set<() => void>()
  /** Told when a session's working folder changed; see `onSessionFolderChanged`. */
  private readonly folderListeners = new Set<(sessionId: string, project?: ProjectPlacement) => void>()
  /** Local WebExtension bridge for a single user-lent browser tab. */
  readonly browserExtension = new BrowserExtensionBridge({ stateFile: browserExtensionStateFile() })
  private fireTriggerHandler?: RuntimeOptions['fireTriggerNow']
  private kickBackgroundTasksHandler?: () => void

  constructor(options: RuntimeOptions) {
    this.options = options
    this.store = options.store ?? new MemorySessionStore()
    this.recaps = options.recaps ?? new MemoryRecapStore()
    this.seen = options.seen ?? new FileSessionSeen()
  }

  /** The session bound to `scope`, creating and binding one on first use. */
  async getSession(scope: MemoryScope): Promise<Session> {
    const key = scopeKey(scope)
    const bound = await this.store.getBinding(key)
    if (bound) {
      const cached = this.cache.get(bound)
      if (cached) {
        cached.scope = scope
        return this.touch(bound, cached)
      }
      const record = await this.store.load(bound)
      // A binding whose record is gone falls through to a fresh session.
      if (record) return this.adopt(record, scope)
    }
    return this.createSession(scope)
  }

  /**
   * Starts a fresh session and rebinds `scope` to it. `grantedTools` is a
   * routine's standing grants — tools it may use with nobody to ask — and
   * `deliverTo` is the chat its turns may send files to.
   */
  async newSession(
    scope: MemoryScope,
    title?: string,
    options?: NewSessionOptions,
  ): Promise<Session> {
    if (options?.botId) {
      if (!this.options.crew?.get(options.botId)) {
        throw new Error(`No Crew bot has the id "${options.botId}".`)
      }
    }
    return this.createSession(scope, title, options)
  }

  /**
   * The session for a conversation, opened fresh the first time this process
   * sees it and reused after that.
   *
   * This is what a surface talks to. "Opening the CLI or restarting the daemon
   * begins a new conversation" is a rule about a *run*, not about a scope, so it
   * lives here rather than in each gateway — no caller can get it wrong, and the
   * ones that mean "the conversation I am already in" keep using `getSession`.
   *
   * Nothing is lost by it: the session left behind stays on disk, is still
   * listed by `/sessions` and is still `/resume`-able.
   */
  async sessionFor(scope: MemoryScope, options?: NewSessionOptions): Promise<Session> {
    const key = scopeKey(scope)
    if (this.opened.has(key)) return this.getSession(scope)
    this.opened.add(key)
    return this.newSession(scope, undefined, options)
  }

  /**
   * Rebinds `scope` to an existing session; null when the id is unknown. The
   * scope counts as opened: a resume is this run choosing the session for it, so
   * a surface that then opens the scope — the web, whose socket reconnects after
   * the id is minted — must be handed that session rather than a fresh one.
   */
  async resumeSession(scope: MemoryScope, id: string): Promise<Session | null> {
    const cached = this.cache.get(id)
    if (cached) {
      await this.detach(scope, id)
      cached.scope = scope
      await this.store.setBinding(scopeKey(scope), id)
      this.opened.add(scopeKey(scope))
      this.seen.mark(id)
      return this.touch(id, cached)
    }
    const record = await this.store.load(id)
    if (!record) return null
    this.seen.mark(id)
    await this.detach(scope, id)
    const session = this.adopt(record, scope)
    await this.store.setBinding(scopeKey(scope), id)
    this.opened.add(scopeKey(scope))
    return session
  }

  /**
   * Forks an existing session into a new one and rebinds `scope` to it.
   * Returns the new Session, or null if `sourceId` was not found.
   */
  async forkSession(
    scope: MemoryScope,
    sourceId: string,
    options?: { upToTurn?: number; title?: string },
  ): Promise<Session | null> {
    const cached = this.cache.get(sourceId)
    if (cached) {
      await cached.settle()
    }
    await this.detach(scope)
    const record = await this.store.fork(sourceId, { ...options, scope })
    if (!record) return null
    await this.store.setBinding(scopeKey(scope), record.id)
    this.opened.add(scopeKey(scope))
    return this.adopt(record, scope)
  }

  /**
   * Rewinds an existing session in place up to `upToTurn` and keeps `scope`
   * bound to it. Returns null when `sourceId` was not found.
   */
  async rewindSession(
    scope: MemoryScope,
    sourceId: string,
    upToTurn: number,
  ): Promise<Session | null> {
    const session = await this.resumeSession(scope, sourceId)
    if (!session) return null
    await session.rewind(upToTurn)
    return session
  }

  /**
   * Told when a session in this install began or ended a turn — the news the web's
   * `sessions-changed` frame carries, from the one place every turn goes through. A
   * turn nobody's screen asked for, a gateway's or a routine's, is announced the same
   * way, which is what keeps a surface that is only watching from going stale. The
   * detach returned stops it; a surface takes one when it closes.
   */
  onSessionsChanged(listener: () => void): () => void {
    this.turnListeners.add(listener)
    return () => this.turnListeners.delete(listener)
  }

  /** The turn a session just began or ended, said to whoever is listening. */
  private announceTurn(): void {
    for (const listener of this.turnListeners) listener()
  }

  /**
   * Told when a step of a turn in this install may have changed what is on disk — a file
   * written, a command run. A different piece of news from `onSessionsChanged`: that one
   * says which session is running, this one says the folder a session works in is not what
   * it was. A surface drawing that folder re-reads it on this, so a long turn is followed
   * as it happens instead of only once it is over. The detach returned stops it.
   */
  onWorkChanged(listener: () => void): () => void {
    this.workListeners.add(listener)
    return () => this.workListeners.delete(listener)
  }

  /** The step that may have changed something, said to whoever is listening. */
  private announceWork(): void {
    for (const listener of this.workListeners) listener()
  }

  /** Told when a Session's working folder changes; the detach returned stops it. */
  onSessionFolderChanged(listener: (sessionId: string, project?: ProjectPlacement) => void): () => void {
    this.folderListeners.add(listener)
    return () => this.folderListeners.delete(listener)
  }

  private announceFolder(sessionId: string, project?: ProjectPlacement): void {
    for (const listener of this.folderListeners) listener(sessionId, project)
  }

  /**
   * The conversations a person can open. A routine's own runs are sessions too,
   * but nobody talks in them: they are what a routine produced, read in the
   * Routines surface through `listRuns`. Listing them here too had every surface
   * offer them as resumable conversations, all titled after the routine.
   */
  async listSessions(): Promise<SessionSummary[]> {
    const sessions = (await this.store.list())
      .filter((session) => session.scope?.gateway !== ROUTINE_GATEWAY)
    const withHistory = await withRecaps(sessions, this.recaps)
    // Every session is given a line to move from — the history's own on the first
    // listing, and the birth mark of anything created since. Seeding only the ids
    // that have no mark keeps an install whose first look came before its first
    // listing from leaving the rest of the history without one.
    const looked = this.seen.seed(withHistory)
    // One place says whether a session is running, and whether it moved after the
    // person last looked at it, so every surface reading this list agrees: the
    // lease is the store's own, true for a turn anywhere in the install, and the
    // watermark comes from the one file a look is written to.
    return Promise.all(withHistory.map(async (session) => {
      const lookedAt = looked.get(session.id)
      const unread = lookedAt !== undefined && session.updatedAt > lookedAt
      const running = await this.store.busy(session.id)
      const botRecord = session.botId ? this.options.crew?.get(session.botId) : undefined
      const bot = botRecord ? toBotAuthor(botRecord) : undefined
      return {
        ...session,
        ...(bot ? { bot } : {}),
        // The name a row shows, said again now the recap is here: the store's own summary
        // had none to fall back on. One rule, composed where its inputs are.
        label: sessionRowLabel({
          ...session,
          botName: bot?.name ?? (session.botId ? 'Removed bot' : undefined),
        }),
        ...(running ? { running: true } : {}),
        ...(unread ? { unread: true } : {}),
      }
    }))
  }

  /**
   * Records that the person looked at a session, from whichever surface showed it.
   * The mark is the install's, not the surface's: one look clears it everywhere.
   */
  markSessionSeen(id: string): void {
    this.seen.mark(id)
  }

  /**
   * What a routine has produced, newest first — its own history, not a
   * conversation. Read off the record's scope, which is what survives the next
   * run replacing the binding.
   */
  async listRuns(routineId: string): Promise<SessionSummary[]> {
    return (await this.store.list()).filter(
      (session) =>
        session.scope?.gateway === ROUTINE_GATEWAY &&
        session.scope.chatId === routineId,
    )
  }

  /**
   * A saved session read as it stands. Unlike `resumeSession` this takes no
   * lease and binds nothing, so looking at a past run does not take the
   * conversation over from whoever is in it.
   */
  async loadSession(id: string): Promise<SessionRecord | null> {
    return this.store.load(id)
  }

  /** Folder selection is shared by every surface; registration is automatic. */
  async setSessionFolder(id: string, folder: string | null): Promise<void> {
    const record = await this.store.load(id)
    if (!record) throw new Error(`Session ${id} was not found.`)
    const session = this.cache.get(id) ?? this.adopt(record, record.scope ?? { gateway: 'cli', chatId: id })
    if (session.busy || await this.store.busy(id)) throw new Error('Wait for the Session to finish before changing its folder.')
    if (this.jobs?.list(id).some((job) => job.state === 'running')) throw new Error('Stop this Session’s background jobs before changing its folder.')
    let changed = false
    if (folder === null) {
      changed = await session.setFolder()
    } else {
      if (!folder.trim()) throw new Error('Enter a folder path, or use none to clear it.')
      const remembered = await addProject({ path: resolveToolPath(this.options.cwd, folder) }, { reuseFolder: true })
      if (!remembered.ok) throw new Error(remembered.error)
      changed = await lockProjectPlacement(remembered.project.id, async (placement) => {
        if (!placement.ok) throw new Error(placement.error)
        return session.setFolder(remembered.project.id)
      })
    }
    if (changed) {
      this.announceTurn()
      this.announceFolder(session.id, session.project)
    }
  }

  async removeSession(id: string): Promise<boolean> {
    const record = await this.store.load(id)
    if (!record) return false
    this.releaseSession(id)
    await this.store.remove(id)
    await this.recaps.remove(id)
    this.seen.forget(id)
    return true
  }

  /**
   * Sets or clears a session's title. Writes the update through the store,
   * keeping the cache in sync when the session is currently in memory.
   */
  async renameSession(id: string, title: string): Promise<boolean> {
    const trimmed = title.trim()
    const cached = this.cache.get(id)
    if (cached) {
      await cached.rename(trimmed)
      return true
    }
    const lease = await this.store.acquire(id)
    try {
      const record = lease.latest ?? await this.store.load(id)
      if (!record) return false
      record.title = trimmed || undefined
      await this.store.save(record, record.version)
      return true
    } finally {
      await lease.release()
    }
  }

  /**
   * Waits for recaps and writes from evicted Sessions. A switch never
   * waits for them, so this is the seam for a caller that is about to exit. A
   * recap that failed is already logged and must not fail this too.
   */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites])
    }
  }

  get sessionCount(): number {
    return this.cache.size
  }

  /**
   * The way out: the recaps still being written, the fact extractions still in
   * flight, and the browser, if one was started. Safe to call more than once,
   * and safe after earlier calls to `flush()`.
   */
  async close(): Promise<void> {
    await this.flush()
    // Extractions write to memory, and a process that exits under them drops a
    // fact the turn decided was worth keeping. Waited for together, and a
    // failure in one is not a reason to leave the rest of the way out undone.
    await Promise.allSettled([...this.cache.values()].map((session) => session.settle()))
    if (this.options.browserProfiles) await this.options.browserProfiles.close()
    else await this.options.browser?.close()
    this.browserExtension.close()
    await this.options.computer?.close()
    await this.options.mcp?.close()
    await this.options.jobs?.close({ keepDetached: true })
  }

  /** The external tool servers, for the surfaces that report them. */
  get mcp(): McpServers | null {
    return this.options.mcp ?? null
  }

  /** The runtime's tool registry, for option listings and validation. */
  get registry(): ToolRegistry {
    return this.options.registry
  }

  /** Canonical environment option listings shared by Crew tool, CLI, and Web/iOS APIs. */
  crewEnvironmentOptions(): CrewEnvironmentOptions {
    const tools = this.options.registry
      .list()
      .map((tool) => tool.name)
      .sort((a, b) => a.localeCompare(b))
    const mcpServers = (this.options.mcp?.status() ?? [])
      .map((server) => server.name)
      .sort((a, b) => a.localeCompare(b))
    const skills = (this.options.skills?.list() ?? [])
      .map((skill) => skill.name)
      .sort((a, b) => a.localeCompare(b))
    const browserProfiles = this.options.browserProfiles?.names() ?? []
    const googleAccounts = listNamedGoogleAccounts(readAuth())
    const projects = projectViews().map(({ id, name, path, error }) => ({
      id,
      name,
      path,
      ...(error ? { error } : {}),
    }))
    const providers = listProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      configured: true,
    }))
    return {
      tools,
      mcpServers,
      skills,
      browserProfiles,
      googleAccounts,
      projects,
      providers,
      reasoningEfforts: REASONING_EFFORTS,
      memoryModes: BOT_MEMORY_MODES,
    }
  }

  /** The browser Milo drives, when one is configured. */
  get routineStore(): RoutineStore | undefined {
    return this.options.routine
  }

  get browserProfiles(): BrowserProfiles | null {
    return this.options.browserProfiles ?? null
  }

  get browser(): BrowserSession | null {
    return this.options.browser ?? null
  }

  /** Native desktop Computer Use manager, when enabled. */
  get computer(): ComputerManager | null {
    return this.options.computer ?? null
  }

  /**
   * The background jobs of this process, for a surface that draws what is running
   * and for the seam that announces a finished one. Null on a runtime built
   * without one — a test that never leaves a command behind.
   */
  get jobs(): JobManager | null {
    return this.options.jobs ?? null
  }

  get crew(): CrewStore | undefined {
    return this.options.crew
  }

  /** Removes a Crew bot, its triggers, and its isolated SQLite memory while keeping browser profiles intact. */
  async removeCrewBot(id: string): Promise<RemoveCrewBotResult> {
    if (!this.options.crew) throw new Error('Crew is not available.')
    const existing = this.options.crew.get(id)
    if (!existing) throw new Error('No bot has that id.')
    if (existing.assignments.some((entry) => entry.state === 'running')) {
      throw new Error('This bot is still working — stop it before removing.')
    }
    await this.options.triggers?.removeForBot(existing.id)
    const botScope: MemoryScope = { gateway: 'bot', chatId: existing.id }
    const deletedMemories = await (
      this.options.deleteMemoryScope
        ? this.options.deleteMemoryScope(botScope)
        : this.options.memory.deleteScope?.(botScope) ?? Promise.resolve(0)
    )
    const bot = await this.options.crew.remove(existing.id)
    const profileName = bot.environment?.browserProfile
    const retainedBrowserProfile =
      profileName &&
      (this.options.browserProfiles?.names().includes(profileName) ||
        existsSync(path.join(browserDir(), 'accounts', profileName)))
        ? profileName
        : undefined
    return {
      bot,
      deletedMemories,
      ...(retainedBrowserProfile ? { retainedBrowserProfile } : {}),
    }
  }

  get triggers(): TriggerStore | undefined {
    return this.options.triggers
  }

  resolveProjectPath(id: string): string | undefined {
    const placement = this.options.project?.(id)
    return placement?.ok ? placement.project.path : undefined
  }

  /** Resolves a Google account by name (or default when omitted) from current auth. */
  resolveGoogleAccount(name?: string): GoogleAccount | null {
    if (this.options.resolveGoogleAccount) return this.options.resolveGoogleAccount(name)
    return resolveGoogleAccount(readAuth(), name)
  }

  /** Whether Google tools are enabled in this runtime. */
  get googleEnabled(): boolean {
    return isGoogleEnabled(this.options.google)
  }

  /** Resolves a bot's effective runtime environment using this runtime's real providers, browser profiles, and projects. */
  resolveBotRuntimeEnvironment(input: {
    bot?: CrewBot
    overrides?: { provider?: string; model?: string; googleAccount?: string; project?: string }
    confineTo?: string
    allowedSkills?: readonly string[]
    maxMemoryMode?: BotMemoryMode
  }): Outcome<ResolvedBotEnvironment> {
    return resolveBotEnvironment({
      bot: input.bot,
      overrides: input.overrides,
      session: {
        cwd: input.confineTo ?? this.options.cwd,
        ...(input.confineTo ? { confineTo: input.confineTo } : {}),
      },
      runtime: {
        provider: this.options.provider,
        model: this.options.model,
        cwd: this.options.cwd,
        reasoningEffort: this.options.reasoningEffort,
        providerFor: this.options.providerFor,
        providerForBot: this.options.providerForBot,
        browserProfiles: this.options.browserProfiles,
        googleEnabled: this.googleEnabled,
        resolveGoogleAccount: (name) => this.resolveGoogleAccount(name),
        project: this.options.project,
      },
      ceilings: {
        browserExtensionAllowed: false,
        ...(input.allowedSkills !== undefined ? { allowedSkillNames: new Set(input.allowedSkills) } : {}),
        ...(input.maxMemoryMode !== undefined ? { maxMemoryMode: input.maxMemoryMode } : {}),
      },
    })
  }

  setFireTriggerNow(handler: RuntimeOptions['fireTriggerNow']): void {
    this.fireTriggerHandler = handler
  }

  async testTriggerSource(
    source: TriggerSource | NewTriggerSource,
    options?: { cwd?: string; maxEvents?: number; signal?: AbortSignal; account?: string },
  ): Promise<SensorOutcome> {
    if (this.options.testTriggerSource) {
      return this.options.testTriggerSource(source, options)
    }
    return probeTriggerSource(source, {
      cwd: options?.cwd || this.options.cwd,
      account: options?.account,
      maxEvents: options?.maxEvents,
      signal: options?.signal,
      mcp: this.options.mcp,
    })
  }

  async fireTriggerNow(
    id: string,
  ): Promise<{ ok: true; runId: string; sessionId?: string; answer: string } | { ok: false; error: string }> {
    const handler = this.fireTriggerHandler ?? this.options.fireTriggerNow
    if (!handler) {
      return { ok: false, error: 'Running a trigger requires `milo serve` to be active.' }
    }
    return handler(id)
  }

  get backgroundTasks(): BackgroundTaskStore | undefined {
    return this.options.backgroundTasks
  }

  setKickBackgroundTasks(handler?: () => void): void {
    this.kickBackgroundTasksHandler = handler
  }

  kickBackgroundTasks(): void {
    this.kickBackgroundTasksHandler?.()
  }

  /** The skills on this install, for `/skills`. */
  get skills(): Skill[] {
    return this.options.skills?.list() ?? []
  }

  /** The install's memory store, for a surface that lists or drops notes. */
  get memory(): Memory {
    return this.options.memory
  }

  /**
   * The provider the next turn runs on, for a caller that makes its own one-shot
   * call — a background reading of the notes, say. It is the running provider, so
   * a model switch is picked up here the same way a session picks it up.
   */
  get provider(): Provider {
    return this.options.provider
  }

  /** What the provider in use is called, for a surface that shows it. */
  get providerName(): string {
    return this.options.providerSwitch?.name(this.options.provider.id) ?? this.options.provider.id
  }

  /** Whether this runtime was wired to switch providers live. */
  get canSwitchProvider(): boolean {
    return Boolean(this.options.providerSwitch)
  }

  get permissions(): PermissionPolicy | undefined {
    return this.options.permissionPolicy
  }

  /**
   * The decision model's client, for a surface that asks it its own questions. Null
   * when none is configured, which a caller reads as "no labels today".
   */
  get classifier(): Classifier | null {
    return this.options.classifier ?? null
  }

  /** The model the next turn runs on, read per turn by every session. */
  get model(): string {
    return this.options.model
  }

  /** Whether finished turns derive dynamic quick-reply / follow-up suggestions. */
  get followUps(): boolean {
    return this.options.followUps === true
  }

  /**
   * The budget a request is measured against, for a surface that draws a context
   * meter: the model's window times `compactAt`, from the same rule the session
   * folds by. The raw window would fill the bar at 100% while the oldest turns
   * were already being summarized at 70% of it — two answers to one question.
   */
  async contextBudget(): Promise<number | undefined> {
    const config = this.options.sessions
    const profile = config?.contextWindow ? undefined : await this.options.modelProfile?.(this.options.model)
    const window = config?.contextWindow ?? profile?.context
    const rules = config && profile?.compactionAt ? { ...config, compactAt: profile.compactionAt } : config
    return contextBudget(rules, window)
  }

  /**
   * Moves the model the sessions after this one start on, leaving the ones
   * already open on the model they are running — work in progress is not
   * hijacked by a change to the install's default. This is what saving the
   * config does, so the next conversation picks the model up with no restart.
   */
  setDefaultModel(model: string): void {
    this.installModel(model)
  }

  setMediaModels(mediaModels: MediaModelsConfig | undefined): void {
    this.options.mediaModels = mediaModels
    for (const session of this.cache.values()) session.setMediaModels(mediaModels)
  }

  /**
   * Moves the sessions settings the sessions after this one start on. The config
   * is read when a session is adopted, so replacing it here is what saving the
   * file does: the next conversation is kept, folded and named by the new rules,
   * and one already open keeps the ones it was built with.
   */
  setSessions(sessions: SessionsConfig): void {
    this.options.sessions = sessions
  }

  /**
   * Switches the model for this install: the open sessions and the ones after.
   * The provider is built again where the runtime knows how — a model can
   * resolve to another wire — and the sessions already open, which hold the
   * previous one, are handed the new.
   */
  setModel(model: string): void {
    const provider = this.installModel(model)
    for (const session of this.cache.values()) {
      session.setModel(model)
      if (provider) session.setProvider(provider)
    }
  }

  /**
   * Moves the install onto another provider, and onto that provider's model —
   * the open sessions and the ones after, the same shape `setModel` has. The
   * provider is resolved from disk at this moment, so one configured since
   * startup is picked up without a restart. A model id belongs to a provider, so
   * when none is named the provider's own default is used.
   */
  setProvider(id: string, model?: string): void {
    this.installProvider(id, model, true)
  }

  /**
   * The same move for the sessions after this one only: a conversation already
   * open keeps what it is answering with. This is the config's own path.
   */
  setDefaultProvider(id: string, model?: string): void {
    this.installProvider(id, model, false)
  }

  /** Puts another provider in place, and the model it landed on. */
  private installProvider(id: string, model: string | undefined, current: boolean): void {
    if (!this.options.providerSwitch?.use(id)) {
      throw new Error(`Provider "${id}" is not configured or has no key.`)
    }
    const chosen = model?.trim() || findPreset(id)?.models[0] || this.options.model
    const provider = this.options.providerFor?.(chosen)
    this.options.model = chosen
    if (provider) this.options.provider = provider
    if (!current || !provider) return
    for (const session of this.cache.values()) {
      session.setModel(chosen)
      session.setProvider(provider)
    }
  }

  /** Puts a model and the provider it resolves to in place, and says which. */
  private installModel(model: string): Provider | undefined {
    this.options.model = model
    const provider = this.options.providerFor?.(model)
    if (provider) this.options.provider = provider
    return provider
  }

  /** How hard the model thinks, from the turn after this one. */
  setReasoningEffort(effort: ReasoningEffort): void {
    this.options.reasoningEffort = effort
  }

  /** The effort that will be sent: never absent, because Milo has a default. */
  get reasoningEffort(): ReasoningEffort {
    return this.options.reasoningEffort ?? DEFAULT_REASONING_EFFORT
  }

  reset(): void {
    for (const id of this.cache.keys()) this.releaseSession(id)
  }

  private async createSession(
    scope: MemoryScope,
    title?: string,
    options?: NewSessionOptions,
  ): Promise<Session> {
    const placement = options?.project
      ? this.options.project?.(options.project)
      : undefined
    if (options?.strictProject && options?.project && !placement?.ok) {
      throw new Error(placement && !placement.ok ? placement.error : `No project with the id ${options.project}.`)
    }
    await this.detach(scope)
    const record = await this.store.create(scope, options?.project, options?.surface, options?.botId)
    if (options?.browserProfile) record.browserProfile = options.browserProfile
    if (title?.trim()) record.title = title.trim()
    this.seen.mark(record.id, record.createdAt)
    await this.store.setBinding(scopeKey(scope), record.id)
    this.opened.add(scopeKey(scope))
    return this.adopt(record, scope, options)
  }

  /**
   * Leaving a session for another one. Its recap is written in the background,
   * so a switch never waits on a model call; `flush()` waits for the ones still
   * in flight. The binding is read here, before the caller rebinds it, so the
   * recap is of the session actually being left.
   */
  private async detach(scope: MemoryScope, keepId?: string): Promise<void> {
    const bound = await this.store.getBinding(scopeKey(scope))
    if (!bound || bound === keepId) return
    const record = await this.store.load(bound)
    if (!record) return
    // `adopt` hands back the session already in use when there is one, so the
    // recap is written from the transcript a running turn is still growing —
    // and, being kept elsewhere on disk, never gets in that turn's way.
    const pending = this.adopt(record, scope)
      .recap()
      .catch((error) => logWarn(`could not recap session ${bound}: ${errorMessage(error)}`))
    this.trackWrite(pending)
  }

  private trackWrite(pending: Promise<void>): void {
    this.pendingWrites.add(pending)
    void pending.finally(() => this.pendingWrites.delete(pending))
  }

  private adopt(record: SessionRecord, scope: MemoryScope, options?: NewSessionOptions): Session {
    const cached = this.cache.get(record.id)
    if (cached) {
      cached.scope = scope
      return this.touch(record.id, cached)
    }
    // Where this session works: its project's folder when it has one that is
    // there, and the install's own directory otherwise. Resolved here because
    // this is where a session's directory is decided — every tool, the subagent
    // and the prompt read it from the session afterwards. A project whose folder
    // has gone is carried as the reason, so the turn says so rather than working
    // somewhere else in silence.
    const placement =
      record.project ? (this.options.project ?? placeProject)(record.project) : undefined
    const sessionModel = options?.model ?? this.options.model
    const sessionProvider = options?.provider
      ? this.options.providerForBot?.(options.provider, sessionModel)
      : sessionModel !== this.options.model && this.options.providerFor
        ? this.options.providerFor(sessionModel)
        : this.options.provider
    if (options?.provider && !sessionProvider) {
      throw new Error(`Provider "${options.provider}" is not configured.`)
    }
    const session = new Session({
      scope,
      provider: sessionProvider ?? this.options.provider,
      providerFor: this.options.providerFor,
      providerForBot: this.options.providerForBot,
      mediaModels: this.options.mediaModels,
      model: sessionModel,
      hasExplicitModel: options?.model !== undefined,
      hasExplicitProvider: options?.provider !== undefined,
      system: this.options.system,
      registry: this.options.registry,
      memory: this.options.memory,
      memoryForScope: this.options.memoryForScope,
      cwd: placement?.ok ? placement.project.path : this.options.cwd,
      project: placement,
      projectLookup: this.options.project ?? placeProject,
      resolveFolder: (id) => {
        const current = id ? (this.options.project ?? placeProject)(id) : undefined
        return {
          cwd: current?.ok ? current.project.path : this.options.cwd,
          project: id ? current ?? { ok: false, id, error: `No folder with id ${id}.` } : undefined,
          instructions: this.options.instructions ? () => this.options.instructions!(current) : undefined,
        }
      },
      // Read per turn, like the skills: the rules of the folder this session works
      // in, so an edit to that file lands on the next turn without a restart.
      instructions: this.options.instructions ? () => this.options.instructions!(placement) : undefined,
      // The install's own rules, independent of the project: the same getter on
      // every session, reading the file again each turn.
      ownInstructions: this.options.ownInstructions,
      // The shell's box, fixed for the life of the process: a config change needs
      // a restart, like the browser's own settings.
      sandbox: this.options.sandbox,
      // The gate's own function, when the install turned it on.
      verify: this.options.verify,
      // A getter, not the list: the system prompt is built per turn, and a skill
      // installed since the last one belongs in it.
      skills: this.options.skills ? () => this.options.skills!.list() : undefined,
      skillLibrary: this.options.skills,
      crewEnvironmentOptions: () => this.crewEnvironmentOptions(),
      maxSteps: this.options.maxSteps,
      maxTokens: this.options.maxTokens,
      temperature: this.options.temperature,
      recallLimit: this.options.recallLimit,
      derive: this.options.derive,
      permissionPolicy: this.options.permissionPolicy,
      grantedTools: options?.grantedTools,
      strictGrants: options?.strictGrants,
      allowedTools: options?.allowedTools,
      allowedSkills: options?.allowedSkills,
      maxMemoryMode: options?.maxMemoryMode,
      confineTo: options?.confineTo,
      deliverTo: options?.deliverTo,
      record,
      store: this.store,
      recaps: this.recaps,
      sessions: this.options.sessions,
      history: this.options.history,
      traces: this.options.traces,
      routine: this.options.routine,
      crew: this.options.crew,
      removeCrewBot: (id) => this.removeCrewBot(id),
      triggers: this.options.triggers,
      testTriggerSource: (source, opts) => this.testTriggerSource(source, opts),
      backgroundTasks: this.options.backgroundTasks,
      onBackgroundTaskQueued: () => this.kickBackgroundTasks(),
      // The same list and drop the `/sessions` surface reads, so the agent's view
      // of the install's sessions cannot drift from the person's: one
      // implementation per behaviour. `listSessions` already hides routine runs,
      // and `removeSession` takes the recap and the cache entry with the record.
      sessionAdmin: {
        list: async () => {
          const all = await this.listSessions()
          return all.filter((entry) => {
            if (entry.privateMemory === true) return false
            if (entry.botId) {
              const bound = this.options.crew?.get(entry.botId)
              if (bound && (bound.environment?.memory ?? 'shared') !== 'shared') return false
            }
            return true
          })
        },
        remove: (id) => this.removeSession(id),
      },
      providerAdmin: {
        use: (id, model) => {
          this.setProvider(id, model)
          persistProvider(this.provider.id, this.model)
          return { provider: this.provider.id, name: this.providerName, model: this.model }
        },
        refreshIfActive: (id) => {
          if (id === this.provider.id && this.canSwitchProvider) {
            this.setProvider(id, this.model)
          }
        },
      },
      settingsAdmin: {
        apply: (previous, next) => {
          this.permissions?.update({
            mode: next.permissions.mode,
            allow: next.permissions.allow,
            deny: next.permissions.deny,
            threshold: next.permissions.jevThreshold,
          })
          this.setReasoningEffort(next.reasoningEffort)
          this.setMediaModels(next.media)
          this.setSessions(next.sessions)
          if (next.model !== previous.model) this.setModel(next.model)
        },
      },
      modelProfile: this.options.modelProfile,
      keepSnapshots: this.options.keepSnapshots,
      // A getter, so the prompt says what the browser is now rather than what it
      // was when the runtime was built.
      browser: () => this.browser?.facts() ?? null,
      browserProfiles: this.browserProfiles,
      browserExtension: this.browserExtension,
      computer: this.computer,
      computerFastModel: this.options.computerFastModel,
      // Likewise the servers, and for the reason the catalog cannot cover: a
      // server toggled, reloaded or reconnected since the runtime was built is in
      // the report, and one that is off or failed is in it too.
      mcp: () => (this.mcp ? mcpFacts(this.mcp) : null),
      // A plain value: the grant does not move under a running process — a new
      // one needs a restart for its tools to appear, and this says the same.
      search: this.options.search ?? null,
      google: this.options.google ?? null,
      googleAccount: options?.googleAccount,
      resolveGoogleAccount: (name) => this.resolveGoogleAccount(name),
      classifier: this.options.classifier ?? null,
      credentials: this.options.credentials ?? null,
      // The manager, not its facts: a session reads the live state per turn, and
      // hands it to `shell_command` so a turn may leave a command running.
      jobs: this.options.jobs ?? null,
      // A getter, not the value: `/effort` changes what the next turn sends
      // without the runtime having to be rebuilt around it.
      reasoningEffort: () => this.reasoningEffort,
      onIdle: (idleSession) => this.onSessionIdle(idleSession),
      // Every session made here announces its turns through the one place, so whatever
      // asked it to run — a socket, a gateway, a routine — the install's watchers hear it.
      // A turn's *start* is the surface asking for it, with the person's own words on
      // screen. Its end is a look only where the answer is handed over whole: a terminal,
      // a chat with a push behind it. The browser and the phone are not that — the answer
      // can land after the person has left the chat, and then it is exactly what the
      // unread mark is for, until a screen still showing the thread says it was read.
      onTurn: (phase) => {
        if (phase === 'start' || scope.gateway !== 'web') this.seen.mark(record.id)
        this.announceTurn()
      },
      // And the steps of those turns that may have changed a folder, so a screen drawing
      // one follows the work as it happens rather than only when the turn is over.
      onSideEffect: () => this.announceWork(),
    })
    this.cacheSession(record.id, session)
    return session
  }

  private touch(id: string, session: Session): Session {
    this.cache.delete(id)
    this.cache.set(id, session)
    return session
  }

  private cacheSession(id: string, session: Session): void {
    this.releaseSession(id)
    this.cache.set(id, session)
    this.pruneCache()
  }

  private releaseSession(id: string): void {
    const session = this.cache.get(id)
    if (!session) return
    this.cache.delete(id)
    // An idle Session can still hold a batch whose timer has not fired.
    // Start it now and keep shutdown responsible for the outstanding write.
    this.trackWrite(session.settle().catch(error => logWarn(`could not settle Session ${id}: ${errorMessage(error)}`)))
  }

  private onSessionIdle(session: Session): void {
    if (this.cache.get(session.id) !== session) return
    // Routine sessions run once and are never resumed interactively.
    if (session.scope.gateway === ROUTINE_GATEWAY) {
      this.cache.delete(session.id)
    } else {
      this.pruneCache()
    }
  }

  private pruneCache(): void {
    const limit = this.options.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS
    if (this.cache.size <= limit) return
    for (const [id, session] of this.cache.entries()) {
      if (this.cache.size <= limit) break
      if (!session.busy) {
        this.releaseSession(id)
      }
    }
  }
}
