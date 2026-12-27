import { randomBytes } from 'node:crypto'
import { analyticsDetail, analyticsReport, analyticsSeries, analyticsTurns, sessionTraces } from '../../core/analytics.js'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import {
  PROVIDER_WIRES,
  applyConfigPatch,
  mutateConfig,
  removeCustomProvider,
  sanitizeConfig,
  saveCustomProvider,
  saveSecret as coreSaveSecret,
  removeSecret as coreRemoveSecret,
  type SecretGroup,
} from '../../core/settings.js'
import { PRESETS } from '../../core/config/presets.js'
import {
  addProviderKeyAccount,
  listAllProviderAccounts,
  removeProviderAccount,
  switchProviderAccount,
} from '../../core/providers/accounts.js'
import {
  beginChatGptBrowserLogin,
  beginChatGptDeviceLogin,
  chatGptStatus,
  enableChatGptProvider,
  forgetChatGptAccount,
  importCodexLogin,
  switchChatGptAccount,
  type ChatGptDeviceLogin,
  type ChatGptLogin,
} from '../../core/chatgpt/auth.js'
import { googleToolNames, googleWriteToolNames } from '../../core/tools/index.js'
import {
  probeComputerStatus,
  withComputerSetupHelp,
  type ComputerCapabilityStatus,
  type ComputerStatusWithHelp,
} from '../../core/computer/index.js'
import { googleState } from '../../core/google/state.js'
import { searchState } from '../../core/search/state.js'
import { credentialStatuses } from '../../core/config/credentials.js'
import { GOOGLE_TIERS } from '../../core/google/tiers.js'
import {
  listProviders,
  listProviderModels,
  readAuth,
  readConfig,
  resolveGatewayToken,
  resolveProvider,
  setProvider as persistProvider,
  setReasoningEffort,
} from '../../core/config/load.js'
import { browserBloodDir, browserChromeDir, browserProfilesDir, embedEngineDir, memoryDir, skillsDir } from '../../core/config/paths.js'
import { type BotEnvironment, type BotEnvironmentPatch } from '../../core/crew.js'
import { prepareBotEnvironmentUpdate } from '../../core/bot-environment.js'
import { mcpFacts } from '../../core/mcp/servers.js'
import { toolDisplayName } from '../tool-line.js'
import { modelNote, shortModel } from '../model-label.js'
import {
  CLASSIFIER_BACKENDS,
  COLOR_PALETTES,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  SEARCH_PROVIDERS,
  SEARCH_PROVIDER_OPTIONS,
  THINKING_LEVELS,
  TOOL_LEVELS,
  type PaletteState,
} from './protocol.js'
import {
  DEFAULT_LOCAL_EMBED_MODEL,
  type Auth,
  type Config,
  type WireInput,
} from '../../core/config/schema.js'
import { extensionGuide, extensionRelease } from '../../core/browser/extension-guide.js'
import { chromeVersion, copyProfile, findProfiles, listBrowsers, tryInstall, tryInstallBloodBrowser } from '../../core/browser/index.js'
import { INSTALL_SCOPE, memoryStatus } from '../../core/memory/index.js'
import { provisionEmbedding } from '../../core/memory/provision.js'
import { parseSkill, readSkillFolders } from '../../core/skills/index.js'
import { listInstalled, removeSkill, installSkill } from '../../core/skills/install.js'
import { fetchPopular } from '../../core/skills/catalog.js'
import { resolveSource } from '../../core/skills/sources.js'
import { peekSession, readSession, searchHistory } from '../../core/history.js'
import type { AgentRuntime } from '../../core/runtime.js'
import { writeSessionExport } from '../../core/export.js'
import { readTaskLists } from '../../core/task-lists.js'
import { taskListsTool } from '../../core/tools/task-lists.js'
import {
  findProject,
  memoryProjectNames,
  unknownProjectError,
} from '../../core/projects.js'
import { SESSION_SURFACES, type SessionSurface } from '../../core/sessions/types.js'
import { browseFolders } from '../../core/browse.js'
import { JobRegistry } from './jobs.js'
import type { RegisterFile } from './transcript.js'
import { WebEmailSettings } from './settings/email.js'
import { WebWorkSettings } from './settings/work.js'
import { WebRoutineSettings } from './settings/routines.js'
import { WebTriggerSettings } from './settings/triggers.js'
import { WebUpdateSettings } from './settings/update.js'
import { optionalText, sessionId } from './settings/input.js'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export type WebTokenSource = 'saved' | 'env' | 'ephemeral'

export interface WebTokenControl {
  current(): string
  apply(next: string): void
}

export class WebSettings {
  private writeTail: Promise<unknown> = Promise.resolve()
  private readonly jobs = new JobRegistry()
  private readonly email: WebEmailSettings
  private readonly work: WebWorkSettings
  private readonly routines: WebRoutineSettings
  private readonly triggers: WebTriggerSettings
  private readonly updates: WebUpdateSettings

  /** The sign-in waiting for a browser, so a second click shows the same URL instead of a second server. */
  private chatGpt: ChatGptLogin | ChatGptDeviceLogin | null = null
  /** Set after an explicit sign-out so the next sign-in opens a fresh flow instead of re-importing Codex. */
  private skipCodexImport = false

  /**
   * The browser is handed the running server's file registry, so a past run's
   * delivered files are served by the same `/attachment/<id>` a chat message's
   * are. Absent for a caller that serves no attachments — a test reading the
   * settings it builds.
   */
  constructor(
    private readonly runtime: AgentRuntime,
    private readonly cwd: string,
    private readonly files?: {
      register?: RegisterFile
      isLive?: (sessionId: string) => boolean
      paletteChanged?: (state: PaletteState) => void
      sessionsChanged?: () => void
      projectUpdated?: (id?: string) => void
      crewChanged?: () => void
      triggersChanged?: () => void
      updatesChanged?: (summary: import('../../core/update.js').UpdateBadgeSummary) => void
    },
    private readonly webToken?: WebTokenControl,
  ) {
    this.email = new WebEmailSettings(runtime)
    this.work = new WebWorkSettings(runtime, cwd)
    this.routines = new WebRoutineSettings(runtime, files?.register ? { register: files.register.bind(files) } : undefined)
    this.triggers = new WebTriggerSettings(runtime, cwd)
    this.updates = new WebUpdateSettings({
      onBadgeChanged: (summary) => this.files?.updatesChanged?.(summary),
    })
  }

  startUpdateAutoCheck(): void {
    this.updates.startAutoCheck()
  }

  stopUpdateAutoCheck(): void {
    this.updates.stopAutoCheck()
  }

  async handle(action: string, body: Record<string, unknown> = {}, context?: { principal?: string }): Promise<unknown> {
    switch (action) {
      case 'overview': return this.overview()
      case 'extension-status':
        return extensionRelease(
          this.runtime.browserExtension?.status() ?? { state: 'disconnected' },
          this.runtime.browserExtension?.lastSeen(),
        )
      case 'update-summary': return this.updates.badgeSummary()
      case 'update-status': return this.updates.status()
      case 'update-check': return this.updates.check()
      case 'update-preferences': return this.updates.setPreferences(body)
      case 'update-start': return this.updates.start({ force: body.force === true })
      case 'update-rollback': return this.updates.rollback()
      case 'web-token': return this.readWebToken()
      case 'save-config': return this.saveConfig(body)
      case 'set-model': return this.setModel(body)
      case 'set-effort': return this.setEffort(body)
      case 'providers': return listProviders()
      case 'set-provider': return this.setProvider(body)
      case 'save-provider': return this.saveProvider(body)
      case 'remove-provider': return this.removeProvider(body)
      case 'save-secret': return this.saveSecret(body, context)
      case 'remove-secret': return this.removeSecret(body, context)
      case 'chatgpt-login': return this.chatGptLogin(body)
      case 'chatgpt-status': return this.chatGptReport()
      case 'chatgpt-switch': return this.chatGptSwitch(body)
      case 'chatgpt-logout': return this.chatGptSignOut(body)
      case 'provider-account-add': return this.providerAccountAdd(body)
      case 'provider-account-switch': return this.providerAccountSwitch(body)
      case 'provider-account-remove': return this.providerAccountRemove(body)
      case 'models': return this.models(body)
      case 'sessions': return this.work.sessionSummaries()
      case 'new-session': return this.newSession(body)
      case 'session-folder': {
        if (body.path !== null && typeof body.path !== 'string') throw new Error('Enter a folder path, or null to clear it.')
        await this.runtime.setSessionFolder(sessionId(body.id), body.path)
        return { changed: true }
      }
      case 'resume-session': return this.resumeSession(body)
      case 'fork-session': return this.forkSession(body)
      case 'rewind-session': return this.rewindSession(body)
      case 'clear-session': return this.clearSession(body)
      case 'session-delete': return this.deleteSession(body)
      case 'session-rename': return this.renameSession(body)
      case 'session-seen': return this.sessionSeen(body)
      case 'transcript': return this.transcript(body)
      case 'session-peek': return this.sessionPeek(body)
      case 'export': return this.export(body)
      case 'skills': return this.skills()
      case 'popular-skills': return fetchPopular(20)
      case 'skill-detail': return this.skillDetail(body)
      case 'install-skill': return this.install(body)
      case 'remove-skill': return this.remove(body)
      case 'context-budget': return { budget: await this.runtime.contextBudget() }
      case 'history-search': return this.historySearch(body)
      case 'memory-notes': return this.memoryNotes(body)
      case 'forget-note': return this.forgetNote(body)
      case 'update-note': return this.updateNote(body)
      case 'analytics': return analyticsReport(analyticsFilters(body))
      case 'analytics-series': return analyticsSeries(analyticsFilters(body))
      case 'analytics-turns': return analyticsTurns(analyticsFilters(body))
      case 'analytics-detail': return analyticsDetail(typeof body.id === 'string' ? body.id : '')
      case 'session-traces': return sessionTraces(typeof body.session === 'string' ? body.session : '')
      case 'routines': return this.routines.listRoutines()
      case 'crew': {
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        return this.runtime.crew.list({ includeArchived: body.includeArchived === true })
      }
      case 'crew-options': {
        return this.runtime.crewEnvironmentOptions()
      }
      case 'crew-create': {
        if (typeof body.name !== 'string' || !body.name.trim()) throw new Error('Enter a bot name.')
        if (/[\r\n]/.test(body.name)) throw new Error('A bot name must fit on one line.')
        if (body.handle !== undefined && typeof body.handle !== 'string') throw new Error('Invalid bot handle.')
        if (body.instructions !== undefined && typeof body.instructions !== 'string') throw new Error('Invalid bot instructions.')
        if (body.avatar !== undefined && (typeof body.avatar !== 'object' || body.avatar === null || Array.isArray(body.avatar))) {
          throw new Error('Invalid bot avatar.')
        }
        let environment: BotEnvironment | undefined
        if (body.environment !== undefined && body.environment !== null) {
          const prepared = prepareBotEnvironmentUpdate(undefined, body.environment, this.runtime.crewEnvironmentOptions())
          if (!prepared.ok) throw new Error(prepared.error)
          environment = prepared.value ?? undefined
        }
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        const bot = await this.runtime.crew.create({
          name: body.name,
          handle: typeof body.handle === 'string' ? body.handle : undefined,
          instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
          ...(body.avatar ? { avatar: body.avatar as Record<string, unknown> } : {}),
          ...(environment ? { environment } : {}),
        })
        this.files?.crewChanged?.()
        return bot
      }
      case 'crew-update': {
        if (typeof body.id !== 'string' || !body.id.trim()) throw new Error('Enter a bot id.')
        if (body.name !== undefined && (typeof body.name !== 'string' || /[\r\n]/.test(body.name))) {
          throw new Error('A bot name must fit on one line.')
        }
        if (body.handle !== undefined && typeof body.handle !== 'string') throw new Error('Invalid bot handle.')
        if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== 'string') throw new Error('Invalid bot instructions.')
        if (body.environment !== undefined && body.environment !== null && (typeof body.environment !== 'object' || Array.isArray(body.environment))) {
          throw new Error('Invalid bot environment.')
        }
        if (body.name === undefined && body.handle === undefined && body.instructions === undefined && body.environment === undefined) {
          throw new Error('Provide name, handle, instructions, or environment to update.')
        }
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        let nextEnvironment: BotEnvironmentPatch | null | undefined
        if (body.environment !== undefined) {
          const existing = this.runtime.crew.get(body.id)
          if (!existing) throw new Error('No bot has that id.')
          const prepared = prepareBotEnvironmentUpdate(existing.environment, body.environment, this.runtime.crewEnvironmentOptions())
          if (!prepared.ok) throw new Error(prepared.error)
          nextEnvironment = body.environment === null || prepared.value === null ? null : (body.environment as BotEnvironmentPatch)
        }
        const bot = await this.runtime.crew.updateProfile(body.id, {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.handle === 'string' ? { handle: body.handle } : {}),
          ...(body.instructions === null ? { instructions: null } : typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
          ...(nextEnvironment !== undefined ? { environment: nextEnvironment } : {}),
        })
        this.files?.crewChanged?.()
        this.files?.sessionsChanged?.()
        return bot
      }
      case 'crew-rename': {
        if (typeof body.id !== 'string' || typeof body.name !== 'string') throw new Error('Enter a bot id and name.')
        if (/[\r\n]/.test(body.name)) throw new Error('A bot name must fit on one line.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        const bot = await this.runtime.crew.rename(body.id, body.name)
        this.files?.crewChanged?.()
        this.files?.sessionsChanged?.()
        return bot
      }
      case 'crew-avatar': {
        if (typeof body.id !== 'string') throw new Error('Enter a bot id.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        if (body.shuffle === true) {
          const bot = await this.runtime.crew.updateAvatar(body.id, 'shuffle')
          this.files?.crewChanged?.()
          this.files?.sessionsChanged?.()
          return bot
        }
        const patch: Record<string, string> = {}
        for (const key of ['shape', 'eyes', 'accessory', 'palette'] as const) {
          if (body[key] === undefined) continue
          if (typeof body[key] !== 'string' || !body[key].trim()) throw new Error(`Invalid avatar ${key}.`)
          patch[key] = body[key]
        }
        if (Object.keys(patch).length === 0) throw new Error('Choose shuffle or at least one avatar trait.')
        const bot = await this.runtime.crew.updateAvatar(body.id, patch)
        this.files?.crewChanged?.()
        this.files?.sessionsChanged?.()
        return bot
      }
      case 'crew-stop': {
        if (typeof body.id !== 'string') throw new Error('Enter a bot id.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        await this.runtime.crew.stop(body.id)
        this.files?.crewChanged?.()
        return { requested: true }
      }
      case 'crew-guide': {
        if (typeof body.id !== 'string' || typeof body.text !== 'string') throw new Error('Enter a bot id and guidance.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        await this.runtime.crew.guide(body.id, body.text)
        this.files?.crewChanged?.()
        return { queued: true }
      }
      case 'crew-keep': {
        if (typeof body.id !== 'string' || !body.id.trim()) throw new Error('Enter a bot id.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        const bot = await this.runtime.crew.keep(body.id)
        this.files?.crewChanged?.()
        this.files?.sessionsChanged?.()
        return bot
      }
      case 'crew-remove': {
        if (typeof body.id !== 'string' || !body.id.trim()) throw new Error('Enter a bot id.')
        if (!this.runtime.crew) throw new Error('Crew is not available.')
        const { deletedMemories, retainedBrowserProfile } = await this.runtime.removeCrewBot(body.id)
        this.files?.crewChanged?.()
        this.files?.triggersChanged?.()
        this.files?.sessionsChanged?.()
        return {
          removed: true,
          deletedMemories,
          ...(retainedBrowserProfile ? { retainedBrowserProfile } : {}),
        }
      }
      case 'bot-triggers': return this.triggers.listTriggers(body)
      case 'bot-trigger-create': {
        const result = await this.triggers.createTrigger(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'bot-trigger-update': {
        const result = await this.triggers.updateTrigger(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'bot-trigger-control': {
        const result = await this.triggers.controlTrigger(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'bot-trigger-test': return this.triggers.testTrigger(body)
      case 'bot-trigger-fire': {
        const result = await this.triggers.fireTrigger(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'bot-trigger-rotate-secret': {
        const result = await this.triggers.rotateSecret(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'bot-trigger-remove': {
        const result = await this.triggers.removeTrigger(body)
        this.files?.triggersChanged?.()
        return result
      }
      case 'task-lists': return readTaskLists()
      case 'task-list-action': return this.taskListAction(body)
      case 'projects': return this.work.projects()
      case 'project-action': {
        const result = await this.work.projectAction(body)
        if (body.action === 'update' || body.action === 'remove') {
          this.files?.projectUpdated?.(typeof body.id === 'string' ? body.id : undefined)
        }
        this.files?.sessionsChanged?.()
        return result
      }
      case 'browse-folders': return browseFolders(optionalText(body.path), { cwd: this.cwd })
      case 'folder-create': return this.work.folderCreate(body)
      case 'project-tree': return this.work.projectTree(body)
      case 'project-folder': return this.work.projectFolder(body)
      case 'project-file': return this.work.projectFile(body)
      case 'project-diff': return this.work.projectDiff(body)
      case 'project-track': return this.work.projectTrack(body)
      case 'project-rules': return this.work.projectRules(body)
      case 'routine-feed': return this.routines.routineFeed()
      case 'routine-add': return this.routines.addRoutine(body)
      case 'routine-remove': return this.routines.removeRoutine(body)
      case 'routine-enable': return this.routines.enableRoutine(body)
      case 'routine-icon': return this.routines.setRoutineIcon(body)
      case 'routine-update': return this.routines.updateRoutine(body)
      case 'routine-run': return this.routines.runRoutine(body)
      case 'routine-runs': return this.routines.routineRuns(body)
      case 'run-transcript': return this.routines.runTranscript(body)
      case 'run-status': return this.routines.runStatus(body)
      case 'browsers': return this.browsers()
      case 'computer-status': return this.probeComputer(true)
      case 'profiles': return this.profiles()
      case 'mcp': return this.mcpReport()
      case 'mcp-reload': return this.mcpReload()
      case 'mcp-toggle': return this.mcpToggle(body)
      case 'job-start': return this.jobStart(body)
      case 'job-status': return this.jobStatus(body)
      case 'email-status':
      case 'email-unread':
      case 'email-seen':
      case 'email-inbox':
      case 'email-sort':
      case 'email-body':
      case 'email-message':
      case 'email-thread':
      case 'email-modify':
      case 'email-draft':
      case 'email-send':
      case 'email-assist':
      case 'email-label-create':
      case 'email-label-delete':
      case 'email-label-assign': return this.email.handle(action, body)
      // The action that arrived is named: a screen calling a route this daemon does not
      // have — because it is running an older build — has to say which one it was.
      default: throw new Error(`Unknown Settings action: "${action}".`)
    }
  }

  /**
   * What the Email screen needs to draw itself: the state of the grant and the
   * levels it could have been made at. The same `googleState` every surface reads.
   */
  private async taskListAction(body: Record<string, unknown>): Promise<unknown> {
    const parsed = taskListsTool.schema.safeParse(body)
    if (!parsed.success) throw new Error('Invalid task list action.')
    const result = await taskListsTool.execute(parsed.data, { cwd: this.cwd, signal: new AbortController().signal })
    if (result.isError) throw new Error(result.content)
    return { result: result.content, lists: readTaskLists() }
  }

  /**
   * The external tool servers as they are right now. Cheap by construction: it
   * reports state the manager already holds, and starts no process — what a
   * server is *doing* is asked for by `mcp-check`, which is a job precisely
   * because it can take seconds.
   */
  private mcpReport(): unknown {
    return mcpFacts(this.runtime.mcp)
  }

  /**
   * Reads `mcp.json` again and connects what is new in it. For an edit made by
   * hand — which is how a server is added — so the tools arrive without a restart.
   */
  private mcpReload(): unknown {
    const mcp = this.runtime.mcp
    if (!mcp) throw new Error('This Milo was built without MCP support.')
    mcp.reload()
    return this.mcpReport()
  }

  /**
   * Turns one server on or off. An immediate write, not a draft: `mcp.json` is
   * the file, this is the same edit made from here, and Save at the bottom of
   * the screen belongs to `config.yml`.
   */
  private async mcpToggle(body: Record<string, unknown>): Promise<unknown> {
    const name = optionalText(body.name) ?? ''
    const enabled = body.enabled === true
    const mcp = this.runtime.mcp
    if (!mcp) throw new Error('This Milo was built without MCP support.')
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error('Invalid server name.')
    await mcp.setEnabled(name, enabled)
    return this.mcpReport()
  }

  private async overview(): Promise<unknown> {
    const config = readConfig()
    if (!config) throw new Error('Milo is not configured. Run `milo` in a terminal first.')
    const auth = readAuth()
    const activeWebToken = this.webToken?.current() ?? resolveGatewayToken('web', auth) ?? ''
    return {
      chatgpt: chatGptStatus(),
      providerAccounts: listAllProviderAccounts(),
      extensionGuide: extensionGuide(
        config.web,
        this.runtime.browserExtension?.status(),
        this.runtime.browserExtension?.lastSeen(),
      ),
      updates: await this.updates.badgeSummary(),
      config: sanitizeConfig(config),
      auth: {
        providers: maskRecord(auth.providers),
        // The Groq transcription key is a provider key filed on its own: the web
        // lists it under Audio, and `media.ts` still reads it from providers.groq.
        audio: maskRecord({ groq: auth.providers.groq ?? '' }),
        search: maskRecord(auth.search),
        gateways: maskRecord(auth.gateways),
      },
      webToken: {
        source: webTokenSource(auth),
        masked: activeWebToken ? '••••••••••••••••' : '',
      },
      presets: PRESETS.map(({ id, name, baseURL, wire, keyless, oauth, models, keyURL }) => ({ id, name, baseURL, wire, keyless, oauth, models, keyURL })),
      skills: this.skills(),
      sessions: await this.work.sessionSummaries(),
      memoryStats: memoryStatus(memoryDir()),
      // Reported with everything else, so a server that failed to start is
      // visible when the screen opens rather than only when it is asked about.
      mcp: this.mcpReport(),
      live: {
        provider: this.runtime.provider.id,
        model: this.runtime.model,
        effort: this.runtime.reasoningEffort,
        permissionMode: this.runtime.permissions?.mode ?? 'ask',
        skills: this.runtime.skills.map(({ name, description }) => ({ name, description })),
        browser: Boolean(this.runtime.browser),
        computer: Boolean(this.runtime.computer),
      },
      computer: await this.probeComputer(),
      // Same single source of truth as the CLI, prompt and iPhone, so an env-var
      // key counts as ready and a missing one is reported everywhere alike.
      search: searchState(config, auth),
      credentials: credentialStatuses(config, auth),
      // The grant, never the secret: the state, and the names of what it bought.
      // `googleState` is the same function `milo google status` and the setup
      // screen read, so the three cannot disagree about it.
      google: {
        ...googleState(config, auth),
        tools: googleToolNames(auth.google ?? null),
        writeTools: googleWriteToolNames(auth.google ?? null),
        tiers: GOOGLE_TIERS.map(({ id, label, description }) => ({ id, label, description })),
      },
      // The values a settings screen may offer, said once here rather than copied
      // into every client: a client draws what the server accepts, so a mode this
      // app has never heard of still reaches the screen.
      options: {
        permissionModes: PERMISSION_MODES,
        toolLevels: TOOL_LEVELS,
        thinkingLevels: THINKING_LEVELS,
        efforts: EFFORT_LEVELS,
        searchProviders: SEARCH_PROVIDERS,
        searchProviderOptions: SEARCH_PROVIDER_OPTIONS,
        classifierBackends: CLASSIFIER_BACKENDS,
        colorPalettes: COLOR_PALETTES,
        wires: PROVIDER_WIRES,
      },
    }
  }

  private async saveConfig(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(async () => {
      const patch = body.config
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected a config object.')
      const patchConfig = patch as Record<string, unknown>
      const applied = applyConfigPatch(patchConfig)
      if (!applied.ok) throw new Error(applied.error)
      const { previous: current, next } = applied.value
      this.runtime.permissions?.update({
        mode: next.permissions.mode,
        allow: next.permissions.allow,
        deny: next.permissions.deny,
        threshold: next.permissions.jevThreshold,
      })
      this.runtime.setReasoningEffort(next.reasoningEffort)
      this.runtime.setMediaModels(next.media)
      this.runtime.setSessions(next.sessions)
      // What the install saves is what the sessions after this one start on — the
      // conversation in progress keeps what it is running, so nothing is hijacked
      // mid-turn. A provider move is resolved from disk and applied live, the same
      // switch the composer and `/provider` reach; no restart.
      if (next.provider !== current.provider) this.runtime.setDefaultProvider(next.provider, next.model)
      else if (next.model !== current.model) this.runtime.setDefaultModel(next.model)
      if (
        next.provider === current.provider &&
        JSON.stringify(next.providers[next.provider]) !== JSON.stringify(current.providers[current.provider]) &&
        this.runtime.canSwitchProvider &&
        resolveProvider(next, readAuth(), next.provider)?.apiKey !== undefined
      ) {
        this.runtime.setDefaultProvider(next.provider, next.model)
      }
      if (
        'palette' in patchConfig ||
        next.palette.sync !== current.palette.sync ||
        next.palette.palette !== current.palette.palette
      ) {
        this.files?.paletteChanged?.(next.palette)
      }
      return { saved: true, palette: next.palette }
    })
  }

  /**
   * Merges a patch into the config on disk and writes it back. Used by the setup
   * jobs — the browser's binary and profile, the embedding engine — which land
   * their result in the config only once the work has actually finished.
   */
  private patchConfig(mutate: (config: Config) => void): Promise<Config> {
    return this.serialize(() => {
      const res = mutateConfig(mutate)
      if (!res.ok) throw new Error(res.error)
      return res.value
    })
  }

  /**
   * Starts a ChatGPT sign-in and returns what the screen needs to show it. The
   * pending server is kept on this instance, so polling can tell when the grant
   * landed and a second click cannot bind the callback port twice.
   */
  private async chatGptLogin(body: Record<string, unknown>): Promise<unknown> {
    const fresh = body.new === true
    const status = chatGptStatus()
    if (status.signedIn && !fresh) {
      enableChatGptProvider()
      return status
    }
    if (this.chatGpt) return chatGptPayload(this.chatGpt)
    // The common case: Codex is already signed in on this machine, and the same
    // grant is what Milo needs. Skip auto-import after an explicit sign-out or
    // when a fresh sign-in is requested so switching or adding accounts opens the login flow.
    if (!fresh && !this.skipCodexImport && !status.signedIn) {
      try {
        if (await importCodexLogin()) {
          enableChatGptProvider()
          return chatGptStatus()
        }
      } catch {
        // The Codex grant could not be refreshed; the browser flow is next.
      }
    }
    const pending =
      body.mode === 'device' ? await beginChatGptDeviceLogin() : await beginChatGptBrowserLogin()
    this.chatGpt = pending
    void pending.wait
      .then(() => {
        this.skipCodexImport = false
        return this.serialize(() => enableChatGptProvider())
      })
      .catch(() => undefined)
      .finally(() => {
        this.chatGpt = null
      })
    return chatGptPayload(pending)
  }

  /**
   * The grant's state, and the one write that belongs with it: a signed-in
   * install should list `chatgpt` as a provider without anyone adding it by
   * hand. Called by the phone and the browser after a poll turns true.
   */
  private chatGptReport(): unknown {
    const status = chatGptStatus()
    if (status.signedIn) enableChatGptProvider()
    return this.chatGpt ? { ...status, loginPending: true } : status
  }

  private reloadRuntimeProviderIfActive(providerId: string): void {
    if (providerId !== this.runtime.provider.id || !this.runtime.canSwitchProvider) return
    const config = readConfig()
    if (config && resolveProvider(config, readAuth(), providerId)?.apiKey !== undefined) {
      this.runtime.setDefaultProvider(providerId, this.runtime.model)
    }
  }

  private chatGptSwitch(body: Record<string, unknown>): unknown {
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
    if (!accountId) throw new Error('Choose a ChatGPT account to switch to.')
    const res = switchChatGptAccount(accountId)
    if (!res.ok) throw new Error(res.error)
    this.skipCodexImport = false
    enableChatGptProvider()
    this.reloadRuntimeProviderIfActive('chatgpt')
    return this.chatGptReport()
  }

  private chatGptSignOut(body: Record<string, unknown>): unknown {
    this.chatGpt?.cancel()
    this.chatGpt = null
    this.skipCodexImport = true
    const accountId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : undefined
    forgetChatGptAccount(accountId, { all: body.all === true })
    this.reloadRuntimeProviderIfActive('chatgpt')
    return this.chatGptReport()
  }

  private async providerAccountAdd(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(() => {
      const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : ''
      const label = typeof body.label === 'string' ? body.label : ''
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
      const activate = typeof body.activate === 'boolean' ? body.activate : true
      const res = addProviderKeyAccount(providerId, { label, apiKey, activate })
      if (!res.ok) throw new Error(res.error)
      if (res.account.active) this.reloadRuntimeProviderIfActive(providerId)
      return { account: res.account, accounts: res.accounts }
    })
  }

  private async providerAccountSwitch(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(() => {
      const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : ''
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const res = switchProviderAccount(providerId, accountId)
      if (!res.ok) throw new Error(res.error)
      if (providerId === 'chatgpt') {
        this.skipCodexImport = false
        enableChatGptProvider()
      }
      this.reloadRuntimeProviderIfActive(providerId)
      return {
        account: res.account,
        accounts: res.accounts,
        ...(providerId === 'chatgpt' ? { chatgpt: this.chatGptReport() } : {}),
      }
    })
  }

  private async providerAccountRemove(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(() => {
      const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : ''
      const accountId = typeof body.accountId === 'string' && body.accountId.trim() ? body.accountId.trim() : undefined
      if (providerId === 'chatgpt') {
        this.chatGpt?.cancel()
        this.chatGpt = null
        this.skipCodexImport = true
      }
      const res = removeProviderAccount(providerId, accountId)
      if (!res.ok) throw new Error(res.error)
      this.reloadRuntimeProviderIfActive(providerId)
      return {
        removedId: res.removedId,
        accounts: res.accounts,
        ...(providerId === 'chatgpt' ? { chatgpt: this.chatGptReport() } : {}),
      }
    })
  }

  private readWebToken(): { token: string; source: WebTokenSource } {
    const auth = readAuth()
    const token = this.webToken?.current() ?? resolveGatewayToken('web', auth) ?? ''
    return { token, source: webTokenSource(auth) }
  }

  private async saveSecret(body: Record<string, unknown>, context?: { principal?: string }): Promise<unknown> {
    return this.serialize(async () => {
      const group = typeof body.group === 'string' ? body.group : ''
      const id = typeof body.id === 'string' ? body.id : ''
      const value = typeof body.value === 'string' ? body.value : ''
      if (group === 'gateways' && id === 'web' && /[\r\n]/.test(value)) {
        throw new Error('Web token must fit on one line.')
      }
      // Audio is the Groq transcription key: it is stored where `media.ts` reads
      // it, under providers, and only the heading it is listed under differs.
      const res = group === 'audio'
        ? coreSaveSecret('providers', 'groq', value)
        : coreSaveSecret(group as SecretGroup, id, value)
      if (!res.ok) throw new Error(res.error)
      if (res.value && group === 'providers' && id === this.runtime.provider.id && this.runtime.canSwitchProvider) {
        const config = readConfig()
        if (config && resolveProvider(config, readAuth(), id)?.apiKey !== undefined) {
          this.runtime.setDefaultProvider(id, this.runtime.model)
        }
      }
      if (res.value && group === 'gateways' && id === 'web' && this.webToken) {
        const applied = value.trim()
        this.webToken.apply(applied)
        return {
          saved: true,
          token: applied,
          source: 'saved' as const,
          applyToClient: context?.principal === 'owner',
        }
      }
      return { saved: res.value }
    })
  }

  private async saveProvider(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(() => {
      const res = saveCustomProvider({
        id: optionalText(body.id),
        name: typeof body.name === 'string' ? body.name : '',
        baseURL: typeof body.baseURL === 'string' ? body.baseURL : '',
        wire: typeof body.wire === 'string' ? (body.wire as WireInput) : undefined,
        keyless: body.keyless === true,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      })
      if (!res.ok) throw new Error(res.error)
      if (res.value.id === this.runtime.provider.id && this.runtime.canSwitchProvider) {
        this.runtime.setProvider(res.value.id, this.runtime.model)
      }
      return res.value
    })
  }

  private async removeProvider(body: Record<string, unknown>): Promise<unknown> {
    return this.serialize(() => {
      const res = removeCustomProvider(typeof body.id === 'string' ? body.id : '')
      if (!res.ok) throw new Error(res.error)
      return { removed: true, id: res.value.id }
    })
  }

  private async removeSecret(body: Record<string, unknown>, context?: { principal?: string }): Promise<unknown> {
    return this.serialize(() => {
      const group = typeof body.group === 'string' ? body.group : ''
      const id = typeof body.id === 'string' ? body.id : ''
      const hadSavedWebToken = group === 'gateways' && id === 'web' && Boolean(readAuth().gateways.web?.trim())
      const res = group === 'audio'
        ? coreRemoveSecret('providers', 'groq')
        : coreRemoveSecret(group as SecretGroup, id)
      if (!res.ok) throw new Error(res.error)
      if (group === 'gateways' && id === 'web' && this.webToken) {
        if (hadSavedWebToken) {
          const envToken = process.env.MILO_WEB_TOKEN?.trim()
          const next = envToken || randomBytes(32).toString('base64url')
          const source: WebTokenSource = envToken ? 'env' : 'ephemeral'
          this.webToken.apply(next)
          return {
            removed: res.value,
            token: next,
            source,
            applyToClient: context?.principal === 'owner',
          }
        }
        return {
          removed: res.value,
          token: this.webToken.current(),
          source: webTokenSource(readAuth()),
          applyToClient: false,
        }
      }
      return { removed: res.value }
    })
  }

  /**
   * Switches the running model and writes the pair down, so the next start
   * builds what this one is running. `runtime.setModel` resolves which provider
   * serves the model, and that provider is written with it: a model id belongs
   * to a provider, so recording one alone would leave the file claiming a
   * provider the model does not come from.
   */
  private setModel(body: Record<string, unknown>): unknown {
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) throw new Error('A model id is required.')
    this.runtime.setModel(model)
    persistProvider(this.runtime.provider.id, model)
    return { model }
  }

  /**
   * Moves the install onto another provider and writes the pair down. The switch
   * is resolved from disk now and applied to the running runtime — the same
   * `setProvider` the composer and `/provider` reach — so it needs no restart.
   */
  private setProvider(body: Record<string, unknown>): unknown {
    const id = typeof body.provider === 'string' ? body.provider.trim() : ''
    if (!id) throw new Error('A provider id is required.')
    if (!listProviders().some((item) => item.id === id)) {
      throw new Error(`Provider "${id}" is not configured or has no key.`)
    }
    this.runtime.setProvider(id)
    persistProvider(this.runtime.provider.id, this.runtime.model)
    return { provider: this.runtime.provider.id, providerName: this.runtime.providerName, model: this.runtime.model }
  }

  /** Switches the reasoning effort and writes it down, so the next turn uses it. */
  private setEffort(body: Record<string, unknown>): unknown {
    const effort = typeof body.effort === 'string' ? body.effort.trim() : ''
    if (!['low', 'medium', 'high'].includes(effort)) throw new Error('Reasoning effort must be low, medium or high.')
    const validated = effort as 'low' | 'medium' | 'high'
    this.runtime.setReasoningEffort(validated)
    setReasoningEffort(validated)
    return { effort: validated }
  }

  private async models(body: Record<string, unknown>): Promise<unknown> {
    const id = typeof body.provider === 'string' ? body.provider : ''
    // The same catalog `/model` reads, so the picker and the chat command cannot
    // come to disagree about what a configured provider serves. The two labels
    // are projected here, from the one shortening every surface shares, so a
    // client that cannot import it — the phone — reads the same words instead of
    // keeping a copy that would drift.
    return (await listProviderModels(id)).map((model) => ({
      ...model,
      label: shortModel(model.id),
      note: modelNote(model),
    }))
  }

  private skills(): unknown {
    return listInstalled(skillsDir())
  }

  /**
   * Reads a skill's full `SKILL.md` body and metadata — from disk for an
   * installed skill, or from its remote/local source for a directory entry.
   */
  private async skillDetail(body: Record<string, unknown>): Promise<unknown> {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const source = typeof body.source === 'string' ? body.source.trim() : ''

    if (!source) {
      if (!name || !SAFE_ID.test(name) || name.includes('..')) {
        throw new Error('Invalid skill name.')
      }
      const dir = skillsDir()
      const found = readSkillFolders(dir).find((entry) => entry.skill.name === name)
      if (!found) throw new Error(`Skill "${name}" is not installed.`)
      const installed = listInstalled(dir).find((entry) => entry.name === name)
      return {
        name: found.skill.name,
        description: found.skill.description,
        body: found.skill.body,
        origin: installed?.origin,
        installedAt: installed?.installedAt,
      }
    }

    const resolved = await resolveSource(source, { cwd: this.cwd, skill: name || undefined })
    const match = (name ? resolved.find((entry) => entry.name === name) : undefined) ?? resolved[0]
    if (!match) throw new Error('Skill could not be found at that source.')
    const parsed = parseSkill(match.markdown, { fallbackName: match.name, path: match.origin })
    return {
      name: parsed?.name ?? match.name,
      description: parsed?.description ?? match.description,
      body: parsed?.body ?? match.markdown,
      origin: match.origin,
    }
  }

  /**
   * Installs a skill. A source that holds several — a repository with more than
   * one `SKILL.md` — is not guessed at: the names come back so the person picks,
   * and the second call names the one they chose.
   */
  private async install(body: Record<string, unknown>): Promise<unknown> {
    const source = body.source
    const explicitSkill = typeof body.skill === 'string' ? body.skill : undefined
    if (typeof source !== 'string' || !source.trim()) throw new Error('Enter a skill source first.')
    const resolved = await resolveSource(source.trim(), { cwd: this.cwd, skill: explicitSkill })
    if (resolved.length === 0) throw new Error('No skill was found at that source.')
    if (resolved.length > 1) return { needChoice: resolved.map((skill) => skill.name) }
    const skill = resolved[0]!
    const written = await this.serialize(() => installSkill({ name: skill.name, markdown: skill.markdown, origin: skill.origin }, skillsDir()))
    return { installed: skill.name, replaced: written.replaced }
  }

  private remove(body: Record<string, unknown>): unknown {
    const name = body.name
    if (typeof name !== 'string' || !SAFE_ID.test(name) || name.includes('..')) throw new Error('Invalid skill name.')
    return removeSkill(name, skillsDir())
  }

  private async newSession(body: Record<string, unknown>): Promise<unknown> {
    const chatId = validChatId(body.chatId)
    const scope = { gateway: 'web', chatId }
    const project = optionalText(body.project)
    if (project && !findProject(project)) throw new Error(unknownProjectError(project))
    const surface = optionalText(body.surface)
    if (surface !== undefined && !(SESSION_SURFACES as readonly string[]).includes(surface)) {
      throw new Error(`Unknown surface "${surface}". Use one of: ${SESSION_SURFACES.join(', ')}.`)
    }
    const botId = optionalText(body.botId)
    const session = await this.runtime.newSession(
      scope,
      typeof body.title === 'string' ? body.title : undefined,
      {
        ...(project ? { project } : {}),
        ...(surface ? { surface: surface as SessionSurface } : {}),
        ...(botId ? { botId } : {}),
      },
    )
    if (body.plan === true) session.setPlan(true)
    return { id: session.id }
  }

  /**
   * The projects, in the one order every surface draws them: the folder worked in
   * most recently first. The views say whether each folder is still there; the
   * sessions say when it was last used.
   */
  private async resumeSession(body: Record<string, unknown>): Promise<unknown> {
    const chatId = validChatId(body.chatId)
    if (typeof body.id !== 'string') throw new Error('Invalid session id.')
    const session = await this.runtime.resumeSession({ gateway: 'web', chatId }, body.id)
    if (!session) throw new Error('Session not found.')
    return { id: session.id }
  }

  private async forkSession(body: Record<string, unknown>): Promise<unknown> {
    const chatId = validChatId(body.chatId)
    const rawId = body.sessionId ?? body.id
    if (typeof rawId !== 'string') throw new Error('Invalid session id.')
    const sourceId = sessionId(rawId)
    const upToTurn = typeof body.upToTurn === 'number' ? body.upToTurn : undefined
    const title = typeof body.title === 'string' ? body.title : undefined
    const session = await this.runtime.forkSession({ gateway: 'web', chatId }, sourceId, { upToTurn, title })
    if (!session) throw new Error('Session not found.')
    return { id: session.id }
  }

  private async rewindSession(body: Record<string, unknown>): Promise<unknown> {
    const chatId = validChatId(body.chatId)
    const rawId = body.sessionId ?? body.id
    if (typeof rawId !== 'string') throw new Error('Invalid session id.')
    const sourceId = sessionId(rawId)
    const upToTurn = typeof body.upToTurn === 'number' ? body.upToTurn : undefined
    if (upToTurn === undefined || !Number.isInteger(upToTurn) || upToTurn < 0) {
      throw new Error('Invalid turn.')
    }
    const session = await this.runtime.rewindSession({ gateway: 'web', chatId }, sourceId, upToTurn)
    if (!session) throw new Error('Session not found.')
    return { id: session.id }
  }

  private async clearSession(body: Record<string, unknown>): Promise<unknown> {
    const chatId = validChatId(body.chatId)
    const session = await this.runtime.getSession({ gateway: 'web', chatId })
    await session.clear()
    return { cleared: true }
  }

  /**
   * Deletes a saved session outright. The one being looked at is refused: it is
   * bound to the conversation, and a conversation bound to a session that is gone
   * would quietly start a new one on the next message.
   */
  private async deleteSession(body: Record<string, unknown>): Promise<unknown> {
    const id = sessionId(body.id)
    if (typeof body.current === 'string' && body.current === id) {
      throw new Error('That is the session you are in — start a new one first.')
    }
    if (this.files?.isLive?.(id)) {
      throw new Error('That session has a turn running — stop it before deleting.')
    }
    if (!(await this.runtime.removeSession(id))) throw new Error('Session not found.')
    return { removed: true }
  }

  /**
   * A session was looked at. A screen calls this when the session is in front of
   * the person — opened, or holding a turn it watched — so the unread mark clears
   * here and on every other surface, which is what the install-wide watermark is
   * for.
   */
  private sessionSeen(body: Record<string, unknown>): unknown {
    this.runtime.markSessionSeen(sessionId(body.id))
    return { seen: true }
  }

  private async renameSession(body: Record<string, unknown>): Promise<unknown> {
    const id = sessionId(body.id)
    const title = typeof body.title === 'string' ? body.title : ''
    const renamed = await this.runtime.renameSession(id, title)
    if (!renamed) throw new Error('Session not found.')
    return { renamed: true, id, title: title.trim() || undefined }
  }

  private transcript(body: Record<string, unknown>): unknown {
    return readSession(sessionId(body.id))
  }

  /**
   * Where a session left off — the last few things said, for the card a long press lifts
   * on the phone. A read and nothing else: a peek at a session is not a visit to it, so
   * this never opens, moves or renames one.
   */
  private sessionPeek(body: Record<string, unknown>): unknown {
    return peekSession(sessionId(body.id))
  }

  private async export(body: Record<string, unknown>): Promise<unknown> {
    const id = sessionId(body.id)
    const summary = (await this.runtime.listSessions()).find((item) => item.id === id)
    const exported = await writeSessionExport({ id, title: summary?.title, format: body.format === 'json' ? 'json' : 'md' })
    if (!exported || body.download !== true) return exported
    return { ...exported, name: path.basename(exported.path), content: await readFile(exported.path, 'utf8') }
  }

  /**
   * What the past turns said about a term, for the search box. The whole log, not
   * the session list: a word that a tidied-up title dropped is still findable here.
   */
  private historySearch(body: Record<string, unknown>): unknown {
    const query = typeof body.query === 'string' ? body.query.trim() : ''
    if (!query) return { hits: [] }
    const limit = typeof body.limit === 'number' && body.limit > 0 ? Math.min(body.limit, 50) : 20
    return {
      hits: searchHistory(query, { limit }).map((entry) => ({
        session: entry.session,
        at: entry.at,
        kind: entry.kind,
        text: (entry.text ?? entry.reasoning ?? (entry.tool ? toolDisplayName(entry.tool.name) : '')).replace(/\s+/g, ' ').trim().slice(0, 240),
      })),
    }
  }

  private async memoryNotes(body: Record<string, unknown>): Promise<unknown> {
    const query = typeof body.query === 'string' ? body.query.trim() : ''
    const offset = typeof body.offset === 'number' && Number.isSafeInteger(body.offset) && body.offset >= 0 ? body.offset : 0
    const page = await this.runtime.memory.list(INSTALL_SCOPE, { limit: 51, offset, query })
    const projects = memoryProjectNames()
    return {
      notes: page.slice(0, 50).map((note) => ({
        ...note,
        ...(note.projectId && projects.has(note.projectId) ? { projectName: projects.get(note.projectId) } : {}),
      })),
      hasMore: page.length > 50,
    }
  }

  private async forgetNote(body: Record<string, unknown>): Promise<unknown> {
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id) throw new Error('A note id is required.')
    if (!await this.runtime.memory.forget(INSTALL_SCOPE, id)) throw new Error('No unique note matches that id.')
    return { removed: true }
  }

  private async updateNote(body: Record<string, unknown>): Promise<unknown> {
    const id = typeof body.id === 'string' ? body.id : ''
    const text = typeof body.text === 'string' ? body.text : ''
    const result = await this.runtime.memory.update(INSTALL_SCOPE, id, text)
    if (!result.ok) throw new Error(result.error)
    return result
  }

  private cachedComputerStatus: ComputerCapabilityStatus | null = null

  private async probeComputer(fresh = false): Promise<ComputerStatusWithHelp> {
    if (this.runtime.computer) {
      return withComputerSetupHelp(await this.runtime.computer.probe(undefined, { fresh }))
    }
    if (!fresh && this.cachedComputerStatus) {
      return withComputerSetupHelp(this.cachedComputerStatus)
    }
    const status = await probeComputerStatus(null)
    this.cachedComputerStatus = status
    return withComputerSetupHelp(status)
  }

  private async browsers(): Promise<unknown> {
    const found = await listBrowsers()
    return Promise.all(found.map(async (browser) => ({ ...browser, version: await chromeVersion(browser.path) })))
  }

  private async profiles(): Promise<unknown> {
    return findProfiles()
  }

  /**
   * Long-running setup work as a job the browser can poll: a Chrome for Testing
   * download, copying a profile out of another browser, and provisioning the
   * local embedding engine. Each writes its result into the config as it lands.
   */
  private jobStart(body: Record<string, unknown>): unknown {
    const kind = optionalText(body.kind) ?? ''

    if (kind === 'browser-install') {
      const engine = optionalText(body.engine) === 'blood' ? 'blood' : 'chromium'
      return { id: this.jobs.start(kind, async (say) => {
        const installed =
          engine === 'blood'
            ? await tryInstallBloodBrowser(browserBloodDir(), say)
            : await tryInstall(browserChromeDir(), say)
        if (!installed) throw new Error('The download did not finish — see the log above.')
        await this.patchConfig((config) => {
          config.browser.chromePath = installed.path
          config.browser.enabled = true
          config.browser.engine = engine
        })
        return { path: installed.path, version: installed.version, engine, restart: true }
      }) }
    }

    if (kind === 'profile-copy') {
      const id = optionalText(body.id) ?? ''
      const dir = optionalText(body.dir) ?? ''
      if (!SAFE_ID.test(id) || id.includes('..')) throw new Error('Invalid browser id.')
      if (!dir) throw new Error('A profile directory is required.')
      return { id: this.jobs.start(kind, async (say) => {
        const target = path.join(browserProfilesDir(), id)
        const result = await copyProfile(dir, target, { onProgress: say, label: id })
        await this.patchConfig((config) => {
          config.browser.profileDir = result.dir
          config.browser.enabled = true
        })
        return { profileDir: result.dir, bytes: result.bytes, parts: result.parts, restart: true }
      }) }
    }

    if (kind === 'mcp-check') {
      const name = optionalText(body.name) ?? ''
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error('Invalid server name.')
      const mcp = this.runtime.mcp
      if (!mcp) throw new Error('This Milo was built without MCP support.')
      return { id: this.jobs.start(kind, async (say) => {
        say(`Connecting to ${name}…`)
        const tools = await mcp.check(name)
        for (const tool of tools) {
          const first = tool.description?.split('\n')[0]?.trim()
          say(`${name}.${tool.name}${first ? ` — ${first}` : ''}`)
        }
        return { tools: tools.length, names: tools.map((tool) => tool.name), checkedAt: Date.now() }
      }) }
    }

    if (kind === 'embed-provision') {
      const model = optionalText(body.model) ?? DEFAULT_LOCAL_EMBED_MODEL
      return { id: this.jobs.start(kind, async (say) => {
        const provisioned = await provisionEmbedding({ dir: embedEngineDir(), model, onProgress: say })
        // Pulled, then released: the engine is started again per serving process,
        // the way `milo setup` leaves it.
        provisioned.stop()
        await this.patchConfig((config) => {
          config.memory.embedding = { provider: 'ollama', model: provisioned.model, url: provisioned.url }
        })
        return { model: provisioned.model, url: provisioned.url, version: provisioned.version, restart: true }
      }) }
    }

    throw new Error(`Unknown job kind: ${kind || '(none)'}`)
  }

  private jobStatus(body: Record<string, unknown>): unknown {
    const id = optionalText(body.id) ?? ''
    const job = this.jobs.view(id)
    if (!job) throw new Error('No such job.')
    return job
  }

  private serialize<T>(work: () => T | Promise<T>): Promise<T> {
    const next = this.writeTail.then(work, work)
    this.writeTail = next.catch(() => undefined)
    return next
  }
}

function chatGptPayload(pending: ChatGptLogin | ChatGptDeviceLogin): Record<string, unknown> {
  if ('userCode' in pending) {
    return { url: pending.verificationUrl, userCode: pending.userCode, device: true }
  }
  return { url: pending.url }
}

function webTokenSource(auth: Auth): WebTokenSource {
  if (auth.gateways.web?.trim()) return 'saved'
  if (process.env.MILO_WEB_TOKEN?.trim()) return 'env'
  return 'ephemeral'
}

function maskRecord(record: Record<string, string>): Record<string, { set: boolean; masked?: string }> {
  return Object.fromEntries(Object.entries(record).map(([id, value]) => [id, { set: Boolean(value), ...(value ? { masked: '••••••••••••••••' } : {}) }]))
}

function analyticsFilters(body: Record<string, unknown>) {
  return {
    query: optionalText(body.query),
    event: optionalText(body.event),
    session: optionalText(body.session),
    days: typeof body.days === 'number' && Number.isFinite(body.days) && body.days > 0 ? body.days : undefined,
    offset: typeof body.offset === 'number' && Number.isFinite(body.offset) ? body.offset : undefined,
  }
}

function validChatId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new Error('Invalid chat id.')
  return value
}
