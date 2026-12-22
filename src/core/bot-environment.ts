import { createBrowserTools } from './browser/tools.js'
import { isBrowserProfileName, type BrowserProfiles } from './browser-profiles.js'
import type { Classifier } from './classifier/index.js'
import type { GoogleAccount } from './config/schema.js'
import {
  BOT_MEMORY_MODES,
  botEnvironmentPatchSchema,
  botEnvironmentSchema,
  type BotEnvironment,
  type BotMemoryMode,
  type BotSkillsPolicy,
  type BotToolsPolicy,
  type CrewBot,
} from './crew.js'
import { isGoogleAccountName, type NamedGoogleAccountSummary } from './google/accounts.js'
import type { McpFacts } from './mcp/servers.js'
import type { ProjectLookup, ProjectPlacement } from './projects.js'
import { REASONING_EFFORTS, type Provider, type ReasoningEffort, type ToolSpec } from './providers/types.js'
import type { Skill, SkillLibrary } from './skills/index.js'
import { createDriveTools } from './tools/drive.js'
import { createGmailTools } from './tools/gmail.js'
import { createGmailWriteTools } from './tools/mail-actions.js'
import { createMailLabelTools } from './tools/mail-labels.js'
import { createReadSkillTool } from './tools/read-skill.js'
import { ToolRegistry } from './tools/registry.js'
import type { Tool } from './tools/types.js'
import { resolveScopedPath } from './tools/walk.js'
import type { NewTriggerSource, TriggerSource } from './triggers/types.js'

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string }

export interface ResolvedBotEnvironment {
  provider: Provider
  model: string
  reasoningEffort?: ReasoningEffort
  browserProfile?: string
  browserExtensionAllowed: boolean
  googleAccount?: string
  googleAccountDetails?: GoogleAccount
  cwd: string
  project?: ProjectPlacement
  confineTo?: string
  tools: BotToolsPolicy
  mcpServers?: string[]
  skills: BotSkillsPolicy
  memory: BotMemoryMode
}

const MEMORY_MODE_RANK: Record<BotMemoryMode, number> = {
  off: 0,
  private: 1,
  shared: 2,
}

export function clampMemoryMode(requested: BotMemoryMode, ceiling?: BotMemoryMode): BotMemoryMode {
  if (!ceiling) return requested
  return MEMORY_MODE_RANK[requested] <= MEMORY_MODE_RANK[ceiling] ? requested : ceiling
}

const PRIVATE_MEMORY_EXCLUDED_TOOLS = new Set(['search_history', 'instructions', 'recall', 'sessions', 'routine'])
const OFF_MEMORY_EXCLUDED_TOOLS = new Set(['remember', 'memories', 'recall', 'sessions', 'routine', 'search_history', 'instructions'])

export interface ResolveBotEnvironmentInput {
  bot?: CrewBot
  overrides?: {
    provider?: string
    model?: string
    reasoningEffort?: ReasoningEffort
    browserProfile?: string
    googleAccount?: string
    project?: string
  }
  session?: {
    provider?: string
    model?: string
    hasExplicitProvider?: boolean
    hasExplicitModel?: boolean
    browserProfile?: string
    googleAccount?: string
    project?: ProjectPlacement
    cwd: string
    confineTo?: string
  }
  runtime: {
    provider: Provider
    model: string
    cwd: string
    reasoningEffort?: ReasoningEffort
    providerFor?: (model: string) => Provider
    providerForBot?: (provider: string, model: string) => Provider | undefined
    browserProfiles?: BrowserProfiles | null
    googleEnabled?: boolean
    resolveGoogleAccount?: (name?: string) => GoogleAccount | null
    project?: ProjectLookup
  }
  ceilings?: {
    browserExtensionAllowed?: boolean
    allowedMcpServers?: ReadonlySet<string>
    allowedSkillNames?: ReadonlySet<string>
    maxMemoryMode?: BotMemoryMode
  }
}

export function isToolAllowedByBot(
  toolName: string,
  env: Pick<BotEnvironment, 'tools' | 'mcpServers'> | undefined,
  mcpServer?: string,
): boolean {
  if (!env) return true
  if (mcpServer !== undefined && env.mcpServers !== undefined) {
    if (!env.mcpServers.includes(mcpServer)) return false
  }
  const policy = env.tools
  if (!policy || policy.mode === 'all') return true
  if (policy.mode === 'allow') return policy.names.includes(toolName)
  return !policy.names.includes(toolName)
}

function parseMcpToolServer(toolName: string): string | undefined {
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  if (sep <= 0) return undefined
  const server = rest.slice(0, sep).trim()
  return server || undefined
}

export function findToolsExcludedByBot(
  toolNames: readonly string[],
  bot: Pick<CrewBot, 'environment'> | undefined,
  registry?: Pick<ToolRegistry, 'get'>,
): string[] {
  if (!bot?.environment) return []
  const excluded: string[] = []
  for (const name of toolNames) {
    const tool = registry?.get(name)
    const mcpServer = tool?.mcpServer ?? parseMcpToolServer(name)
    if (!isToolAllowedByBot(name, bot.environment, mcpServer)) {
      excluded.push(name)
    }
  }
  return excluded
}

function sanitizedMcpToolBase(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
}

export function resolveRegisteredMcpToolName(
  server: string,
  tool: string,
  registry?: Pick<ToolRegistry, 'list'>,
): string | undefined {
  if (!registry) return undefined
  return registry.list().find((entry) => entry.mcpServer === server && entry.mcpTool === tool)?.name
}

export function validateTriggerSensorForBot(
  bot: Pick<CrewBot, 'name' | 'environment'> | undefined,
  source: TriggerSource | NewTriggerSource,
  options?: {
    project?: string
    resolveProjectPath?: (id: string) => string | undefined
    registry?: Pick<ToolRegistry, 'list'>
    resolveMcpToolName?: (server: string, tool: string) => string | undefined
    googleEnabled?: boolean
    resolveGoogleAccount?: (name?: string) => GoogleAccount | null
  },
): Outcome<{ cwd?: string; googleAccount?: string }> {
  if (source.kind === 'mail') {
    if (!isToolAllowedByBot('gmail_search', bot?.environment)) {
      return {
        ok: false,
        error: `Mail trigger requires gmail_search, which is excluded by bot "${bot?.name ?? 'bot'}".`,
      }
    }
    if (!isToolAllowedByBot('gmail_read', bot?.environment)) {
      return {
        ok: false,
        error: `Mail trigger requires gmail_read, which is excluded by bot "${bot?.name ?? 'bot'}".`,
      }
    }
    if (options?.googleEnabled === false) {
      return {
        ok: false,
        error: 'Mail trigger requires Google, but Google is disabled in config. Enable Google and restart Milo.',
      }
    }
    if (source.account && bot?.environment?.googleAccount && source.account !== bot.environment.googleAccount) {
      return {
        ok: false,
        error: `Mail trigger account "${source.account}" conflicts with bot "${bot.name}" pinned Google account "${bot.environment.googleAccount}".`,
      }
    }
    const effectiveAccount = source.account ?? bot?.environment?.googleAccount
    if (effectiveAccount !== undefined && !isGoogleAccountName(effectiveAccount)) {
      return {
        ok: false,
        error: `Invalid Google account "${effectiveAccount}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default" or reserved names).`,
      }
    }
    if (options?.resolveGoogleAccount) {
      const account = options.resolveGoogleAccount(effectiveAccount)
      if (!account?.refreshToken) {
        return {
          ok: false,
          error: effectiveAccount
            ? `Google account "${effectiveAccount}" is not connected. Run \`milo google connect --account ${effectiveAccount}\`.`
            : 'Google is not connected. Run `milo google connect`.',
        }
      }
    }
    return {
      ok: true,
      value: effectiveAccount !== undefined ? { googleAccount: effectiveAccount } : {},
    }
  }

  if (source.kind === 'command') {
    if (!isToolAllowedByBot('shell_command', bot?.environment)) {
      return {
        ok: false,
        error: `Command trigger requires shell_command, which is excluded by bot "${bot?.name ?? 'bot'}".`,
      }
    }
    const effectiveProjectId = options?.project ?? bot?.environment?.project
    if (!effectiveProjectId) {
      return { ok: true, value: {} }
    }
    if (!options?.resolveProjectPath) {
      return {
        ok: false,
        error: `Cannot resolve project "${effectiveProjectId}" for command trigger.`,
      }
    }
    const projectPath = options.resolveProjectPath(effectiveProjectId)
    if (!projectPath) {
      return {
        ok: false,
        error: `Project "${effectiveProjectId}" is unavailable for command trigger.`,
      }
    }
    if (source.cwd?.trim()) {
      const scoped = resolveScopedPath(projectPath, source.cwd.trim(), projectPath)
      if (!scoped.ok) {
        return {
          ok: false,
          error: `Command trigger cwd "${source.cwd.trim()}" escapes project "${effectiveProjectId}": ${scoped.error}`,
        }
      }
      return { ok: true, value: { cwd: scoped.path } }
    }
    return { ok: true, value: { cwd: projectPath } }
  }

  if (source.kind === 'mcp') {
    if (bot?.environment?.mcpServers !== undefined && !bot.environment.mcpServers.includes(source.server)) {
      return {
        ok: false,
        error: `MCP trigger server "${source.server}" is excluded by bot "${bot?.name ?? 'bot'}".`,
      }
    }
    const registered =
      options?.resolveMcpToolName?.(source.server, source.tool) ??
      resolveRegisteredMcpToolName(source.server, source.tool, options?.registry)
    const rawName = `mcp__${source.server}__${source.tool}`
    const sanitizedName = sanitizedMcpToolBase(source.server, source.tool)
    const candidates = registered
      ? [registered]
      : sanitizedName === rawName
        ? [rawName]
        : [sanitizedName, rawName]
    for (const candidate of candidates) {
      if (!isToolAllowedByBot(candidate, bot?.environment, source.server)) {
        return {
          ok: false,
          error: `MCP trigger tool "${candidate}" is excluded by bot "${bot?.name ?? 'bot'}".`,
        }
      }
    }
  }

  return { ok: true, value: {} }
}

export function validateTriggerForBot(
  bot: Pick<CrewBot, 'id' | 'name' | 'environment'> | undefined,
  trigger: {
    source?: TriggerSource | NewTriggerSource
    allow?: readonly string[]
    project?: string
  },
  options?: {
    registry?: Pick<ToolRegistry, 'get' | 'list'>
    resolveProjectPath?: (id: string) => string | undefined
    resolveMcpToolName?: (server: string, tool: string) => string | undefined
    googleEnabled?: boolean
    resolveGoogleAccount?: (name?: string) => GoogleAccount | null
  },
): Outcome<{ cwd?: string; googleAccount?: string }> {
  const allow = trigger.allow ?? []
  if (allow.includes('gmail_send')) {
    return {
      ok: false,
      error: 'Sending mail needs approval for each message and cannot be granted to unattended triggers.',
    }
  }
  if (allow.length > 0 && bot?.environment) {
    for (const name of allow) {
      const tool = options?.registry?.get(name)
      if (!tool && name.startsWith('mcp__') && !parseMcpToolServer(name)) {
        return {
          ok: false,
          error: `Cannot verify MCP tool "${name}" against bot "${bot.name}" policy.`,
        }
      }
    }
    const excluded = findToolsExcludedByBot(allow, bot, options?.registry)
    if (excluded.length > 0) {
      return {
        ok: false,
        error: `Bot "${bot.name}" excludes granted tools: ${excluded.join(', ')}. Update the bot's environment or the trigger's allow list.`,
      }
    }
  }
  if (trigger.source) {
    return validateTriggerSensorForBot(bot, trigger.source, {
      project: trigger.project,
      resolveProjectPath: options?.resolveProjectPath,
      registry: options?.registry,
      resolveMcpToolName: options?.resolveMcpToolName,
      googleEnabled: options?.googleEnabled,
      resolveGoogleAccount: options?.resolveGoogleAccount,
    })
  }
  return { ok: true, value: {} }
}

export function resolveEffectiveBrowserProfile(
  sessionBrowserProfile: string | undefined,
  bot: Pick<CrewBot, 'environment'> | undefined,
  overrideBrowserProfile?: string,
): string | undefined {
  return overrideBrowserProfile ?? bot?.environment?.browserProfile ?? sessionBrowserProfile
}

export function resolveBotEnvironment(input: ResolveBotEnvironmentInput): Outcome<ResolvedBotEnvironment> {
  const env = input.bot?.environment
  const overrides = input.overrides
  const session = input.session
  const runtime = input.runtime

  // 1. Model & provider: explicit run override -> explicit session override -> bot -> runtime default.
  const overrideModel = overrides?.model?.trim() || undefined
  const overrideProvider = overrides?.provider?.trim() || undefined
  if (overrideProvider && !overrideModel) {
    return { ok: false, error: 'Choose a model id for the requested provider.' }
  }

  let selectedModel = runtime.model
  let selectedProviderId: string | undefined
  let modelFromExplicitSource = false

  if (overrideModel !== undefined || overrideProvider !== undefined) {
    selectedModel = overrideModel ?? runtime.model
    selectedProviderId = overrideProvider
    modelFromExplicitSource = true
  } else if (session?.hasExplicitModel || session?.hasExplicitProvider) {
    selectedModel = session.model ?? runtime.model
    selectedProviderId = session.hasExplicitProvider ? session.provider : undefined
    modelFromExplicitSource = true
  } else if (env?.model !== undefined || env?.provider !== undefined) {
    if (env.provider && !env.model) {
      return { ok: false, error: `Bot "${input.bot?.name ?? 'bot'}" sets a provider without a model id.` }
    }
    selectedModel = env.model ?? runtime.model
    selectedProviderId = env.provider
    modelFromExplicitSource = true
  }

  let provider: Provider
  if (selectedProviderId) {
    if (!runtime.providerForBot) {
      return { ok: false, error: `Provider "${selectedProviderId}" cannot be resolved in this runtime.` }
    }
    const resolved = runtime.providerForBot(selectedProviderId, selectedModel)
    if (!resolved) {
      return { ok: false, error: `Provider "${selectedProviderId}" is not configured or has no key.` }
    }
    provider = resolved
  } else if (selectedModel !== runtime.model && modelFromExplicitSource) {
    if (!runtime.providerFor) {
      return { ok: false, error: `A different model ("${selectedModel}") is not available in this runtime.` }
    }
    provider = runtime.providerFor(selectedModel)
  } else {
    provider = runtime.provider
  }

  // 2. Reasoning effort.
  const reasoningEffort = overrides?.reasoningEffort ?? env?.reasoningEffort ?? runtime.reasoningEffort
  if (reasoningEffort !== undefined && !(REASONING_EFFORTS as readonly string[]).includes(reasoningEffort)) {
    return {
      ok: false,
      error: `Invalid reasoningEffort "${String(reasoningEffort)}". Valid values: ${REASONING_EFFORTS.join(', ')}.`,
    }
  }

  // 3. Browser profile: explicit run override -> bot -> session -> default.
  const browserProfile = resolveEffectiveBrowserProfile(session?.browserProfile, input.bot, overrides?.browserProfile)
  if (browserProfile !== undefined) {
    if (!isBrowserProfileName(browserProfile)) {
      return { ok: false, error: `Invalid browser profile "${browserProfile}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter.` }
    }
    if (!runtime.browserProfiles) {
      return { ok: false, error: `Browser profile "${browserProfile}" is required, but Browser is disabled or unavailable. Enable Browser and restart Milo.` }
    }
    try {
      runtime.browserProfiles.get(browserProfile)
    } catch (error) {
      return { ok: false, error: `Browser profile "${browserProfile}" is unavailable: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  // Named browser profile forces the Browser Bridge extension off so it cannot hijack the isolated profile.
  const browserExtensionAllowed = browserProfile !== undefined
    ? false
    : (input.ceilings?.browserExtensionAllowed ?? false)

  // 3b. Named Google account: explicit run override -> bot -> session -> default.
  const googleAccount = overrides?.googleAccount ?? env?.googleAccount ?? session?.googleAccount
  let googleAccountDetails: GoogleAccount | undefined
  if (googleAccount !== undefined) {
    if (!isGoogleAccountName(googleAccount)) {
      return {
        ok: false,
        error: `Invalid Google account "${googleAccount}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").`,
      }
    }
    if (runtime.googleEnabled === false) {
      return {
        ok: false,
        error: `Google account "${googleAccount}" is required, but Google is disabled in config. Enable Google and restart Milo.`,
      }
    }
    const resolvedAccount = runtime.resolveGoogleAccount?.(googleAccount) ?? null
    if (!resolvedAccount?.refreshToken) {
      return {
        ok: false,
        error: `Google account "${googleAccount}" is not connected. Run \`milo google connect --account ${googleAccount}\` in a terminal.`,
      }
    }
    googleAccountDetails = { ...resolvedAccount }
  }

  // 4. Folder / project: parent confinement -> explicit run override -> session folder -> bot project -> runtime default.
  let cwd = session?.cwd ?? runtime.cwd
  let project: ProjectPlacement | undefined = session?.project
  let confineTo: string | undefined = session?.confineTo

  if (confineTo !== undefined) {
    // Never widen an existing confinement boundary.
    cwd = session?.cwd ?? confineTo
    project = session?.project
  } else if (overrides?.project !== undefined) {
    const placement = runtime.project?.(overrides.project)
    if (!placement?.ok) {
      return {
        ok: false,
        error: placement ? placement.error : `Project "${overrides.project}" does not exist.`,
      }
    }
    project = placement
    cwd = placement.project.path
    confineTo = placement.project.path
  } else if (session?.project !== undefined) {
    if (!session.project.ok) {
      return { ok: false, error: session.project.error }
    }
    project = session.project
    cwd = session.project.project.path
    confineTo = session.project.project.path
  } else if (env?.project !== undefined) {
    const placement = runtime.project?.(env.project)
    if (!placement?.ok) {
      return {
        ok: false,
        error: placement
          ? `Bot project is unavailable: ${placement.error}`
          : `Bot project "${env.project}" does not exist.`,
      }
    }
    project = placement
    cwd = placement.project.path
    confineTo = placement.project.path
  }

  // 5. Tools, MCP servers, and skills (fail closed).
  const tools: BotToolsPolicy = env?.tools
    ? env.tools.mode === 'all'
      ? { mode: 'all' }
      : { mode: env.tools.mode, names: [...env.tools.names] }
    : { mode: 'all' }

  let mcpServers: string[] | undefined = env?.mcpServers ? [...env.mcpServers] : undefined
  if (input.ceilings?.allowedMcpServers !== undefined) {
    const allowed = input.ceilings.allowedMcpServers
    mcpServers = mcpServers === undefined
      ? [...allowed]
      : mcpServers.filter((name) => allowed.has(name))
  }

  let skills: BotSkillsPolicy = env?.skills
    ? env.skills.mode === 'only'
      ? { mode: 'only', names: [...env.skills.names] }
      : { mode: env.skills.mode }
    : { mode: 'all' }
  if (input.ceilings?.allowedSkillNames !== undefined) {
    const allowed = input.ceilings.allowedSkillNames
    if (skills.mode === 'all') {
      skills = { mode: 'only', names: [...allowed] }
    } else if (skills.mode === 'only') {
      skills = { mode: 'only', names: skills.names.filter((name) => allowed.has(name)) }
    }
  }

  const memory: BotMemoryMode = clampMemoryMode(env?.memory ?? 'shared', input.ceilings?.maxMemoryMode)

  return {
    ok: true,
    value: {
      provider,
      model: selectedModel,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(browserProfile !== undefined ? { browserProfile } : {}),
      browserExtensionAllowed,
      ...(googleAccount !== undefined ? { googleAccount } : {}),
      ...(googleAccountDetails !== undefined ? { googleAccountDetails } : {}),
      cwd,
      ...(project ? { project } : {}),
      ...(confineTo !== undefined ? { confineTo } : {}),
      tools,
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      skills,
      memory,
    },
  }
}

export function filterSkillsByPolicy(skills: readonly Skill[], policy: BotSkillsPolicy): Skill[] {
  if (policy.mode === 'all') return [...skills]
  if (policy.mode === 'none') return []
  const allowed = new Set(policy.names)
  return skills.filter((skill) => allowed.has(skill.name))
}

export function createFilteredSkillLibrary(
  source: Pick<SkillLibrary, 'list' | 'find'>,
  policy: BotSkillsPolicy,
): Pick<SkillLibrary, 'list' | 'find'> {
  return {
    list: () => filterSkillsByPolicy(source.list(), policy),
    find: (name: string) => {
      if (policy.mode === 'none') return undefined
      if (policy.mode === 'only' && !policy.names.includes(name)) return undefined
      return source.find(name)
    },
  }
}

export function filterMcpFactsByServers(
  facts: McpFacts | null,
  mcpServers: readonly string[] | undefined,
): McpFacts | null {
  if (!facts) return null
  if (mcpServers === undefined) return facts
  const allowed = new Set(mcpServers)
  return {
    ...facts,
    servers: facts.servers.filter((server) => allowed.has(server.name)),
  }
}

export interface BuildBotExecutionContextInput {
  baseRegistry: ToolRegistry
  resolved: ResolvedBotEnvironment
  browserProfiles?: BrowserProfiles | null
  classifier?: Classifier | null
  skills?: Pick<SkillLibrary, 'list' | 'find'>
  mcpFacts?: McpFacts | null
  allowedToolNames?: ReadonlySet<string>
}

export interface BotExecutionContext {
  registry: ToolRegistry
  specs: ToolSpec[]
  availableTools: string[]
  skills?: Skill[]
  skillLibrary?: Pick<SkillLibrary, 'list' | 'find'>
  mcpFacts: McpFacts | null
}

function shouldIncludeTool(
  tool: Tool<unknown>,
  resolved: ResolvedBotEnvironment,
  allowedToolNames?: ReadonlySet<string>,
): boolean {
  if (allowedToolNames !== undefined && !allowedToolNames.has(tool.name)) return false
  if (resolved.memory === 'off' && OFF_MEMORY_EXCLUDED_TOOLS.has(tool.name)) return false
  if (resolved.memory === 'private' && PRIVATE_MEMORY_EXCLUDED_TOOLS.has(tool.name)) return false
  return isToolAllowedByBot(tool.name, { tools: resolved.tools, mcpServers: resolved.mcpServers }, tool.mcpServer)
}

export function buildBotExecutionContext(input: BuildBotExecutionContextInput): BotExecutionContext {
  const { baseRegistry, resolved, browserProfiles, classifier, skills, mcpFacts, allowedToolNames } = input
  const registry = new ToolRegistry()

  for (const tool of baseRegistry.list()) {
    if (!shouldIncludeTool(tool, resolved, allowedToolNames)) continue
    registry.register(tool)
  }

  // Replace browser tool implementations with the effective named profile when active,
  // only for browser tools that survived the policy filter.
  if (resolved.browserProfile !== undefined && browserProfiles) {
    const profileSession = browserProfiles.get(resolved.browserProfile)
    for (const browserTool of createBrowserTools(profileSession)) {
      if (registry.has(browserTool.name)) {
        registry.register(browserTool)
      }
    }
  }

  // Replace Google tool implementations with the bot's named account when active,
  // only for Google tools that survived the policy filter.
  if (resolved.googleAccount !== undefined && resolved.googleAccountDetails) {
    const accountTools: Tool<unknown>[] = [
      ...createGmailTools(resolved.googleAccountDetails, resolved.googleAccount),
      ...createDriveTools(resolved.googleAccountDetails, resolved.googleAccount),
      ...createMailLabelTools({
        account: resolved.googleAccountDetails,
        accountName: resolved.googleAccount,
        classifier: classifier ?? null,
      }),
      ...createGmailWriteTools(resolved.googleAccountDetails, resolved.googleAccount),
    ]
    for (const googleTool of accountTools) {
      if (registry.has(googleTool.name)) {
        registry.register(googleTool)
      }
    }
  }

  // Wrap SkillLibrary so both the prompt index and read_skill enforce the bot's skill policy.
  let filteredLibrary: Pick<SkillLibrary, 'list' | 'find'> | undefined
  let filteredSkills: Skill[] | undefined
  if (skills) {
    filteredLibrary = createFilteredSkillLibrary(skills, resolved.skills)
    filteredSkills = filteredLibrary.list()
    if (registry.has('read_skill')) {
      registry.register(createReadSkillTool(filteredLibrary))
    }
  }

  const filteredMcpFacts = filterMcpFactsByServers(mcpFacts ?? null, resolved.mcpServers)
  const specs = registry.specs()
  const availableTools = specs.map((spec) => spec.name)

  return {
    registry,
    specs,
    availableTools,
    skills: filteredSkills,
    skillLibrary: filteredLibrary,
    mcpFacts: filteredMcpFacts,
  }
}

export interface CrewEnvironmentOptions {
  tools: string[]
  mcpServers: string[]
  skills: string[]
  browserProfiles: string[]
  googleAccounts: NamedGoogleAccountSummary[]
  projects: Array<{ id: string; name: string; path: string; error?: string }>
  providers: Array<{ id: string; name: string; configured: boolean; models?: string[] }>
  reasoningEfforts: readonly ReasoningEffort[]
  memoryModes: readonly BotMemoryMode[]
}

export function validateBotEnvironmentAgainstOptions(
  env: Partial<BotEnvironment> | undefined,
  options: {
    tools?: readonly string[]
    mcpServers?: readonly string[]
    skills?: readonly string[]
    browserProfiles?: readonly string[]
    googleAccounts?: readonly { name: string }[]
    projects?: readonly { id: string; error?: string }[]
    providers?: readonly { id: string }[]
  },
): Outcome<void> {
  if (!env) return { ok: true, value: undefined }
  if (env.provider !== undefined && env.model === undefined) {
    return { ok: false, error: 'Setting a provider requires setting a model id too.' }
  }
  if (env.provider !== undefined && options.providers !== undefined) {
    const valid = options.providers.map((p) => p.id)
    if (!valid.includes(env.provider)) {
      return {
        ok: false,
        error: valid.length
          ? `Unknown provider "${env.provider}". Available providers: ${valid.join(', ')}.`
          : `Provider "${env.provider}" is not configured.`,
      }
    }
  }
  if (env.browserProfile !== undefined) {
    if (!isBrowserProfileName(env.browserProfile)) {
      return { ok: false, error: `Invalid browser profile "${env.browserProfile}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter.` }
    }
  }
  if (env.googleAccount !== undefined) {
    if (!isGoogleAccountName(env.googleAccount)) {
      return { ok: false, error: `Invalid Google account "${env.googleAccount}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").` }
    }
    if (options.googleAccounts !== undefined) {
      const valid = options.googleAccounts.map((account) => account.name)
      if (!valid.includes(env.googleAccount)) {
        return {
          ok: false,
          error: valid.length
            ? `Unknown Google account "${env.googleAccount}". Connected named accounts: ${valid.join(', ')}.`
            : `Google account "${env.googleAccount}" is not connected. Run \`milo google connect --account ${env.googleAccount}\`.`,
        }
      }
    }
  }
  if (env.project !== undefined && options.projects !== undefined) {
    const matched = options.projects.find((p) => p.id === env.project)
    if (!matched) {
      const valid = options.projects.map((p) => p.id)
      return {
        ok: false,
        error: valid.length
          ? `Unknown project "${env.project}". Available projects: ${valid.join(', ')}.`
          : `Project "${env.project}" does not exist.`,
      }
    }
    if (matched.error) {
      return {
        ok: false,
        error: `Project "${env.project}" is unavailable: ${matched.error}`,
      }
    }
  }
  if (env.tools && (env.tools.mode === 'allow' || env.tools.mode === 'deny') && options.tools !== undefined) {
    const unknown = env.tools.names.filter((name) => !options.tools!.includes(name))
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `Unknown tools: ${unknown.join(', ')}. Available tools: ${options.tools.join(', ')}.`,
      }
    }
  }
  if (env.mcpServers !== undefined && options.mcpServers !== undefined) {
    const unknown = env.mcpServers.filter((name) => !options.mcpServers!.includes(name))
    if (unknown.length > 0) {
      return {
        ok: false,
        error: options.mcpServers.length
          ? `Unknown MCP servers: ${unknown.join(', ')}. Available servers: ${options.mcpServers.join(', ')}.`
          : `Unknown MCP servers: ${unknown.join(', ')}. No MCP servers are configured.`,
      }
    }
  }
  if (env.skills && env.skills.mode === 'only' && options.skills !== undefined) {
    const unknown = env.skills.names.filter((name) => !options.skills!.includes(name))
    if (unknown.length > 0) {
      return {
        ok: false,
        error: options.skills.length
          ? `Unknown skills: ${unknown.join(', ')}. Available skills: ${options.skills.join(', ')}.`
          : `Unknown skills: ${unknown.join(', ')}. No skills are installed.`,
      }
    }
  }
  if (env.memory !== undefined && !(BOT_MEMORY_MODES as readonly string[]).includes(env.memory)) {
    return {
      ok: false,
      error: `Invalid memory mode "${String(env.memory)}". Valid values: ${BOT_MEMORY_MODES.join(', ')}.`,
    }
  }
  return { ok: true, value: undefined }
}

/** Strictly parses, merges, normalizes, and validates a bot environment create/update patch. */
export function prepareBotEnvironmentUpdate(
  current: BotEnvironment | undefined,
  patch: unknown,
  options?: {
    tools?: readonly string[]
    mcpServers?: readonly string[]
    skills?: readonly string[]
    browserProfiles?: readonly string[]
    googleAccounts?: readonly { name: string }[]
    projects?: readonly { id: string; error?: string }[]
    providers?: readonly { id: string }[]
  },
): Outcome<BotEnvironment | null | undefined> {
  if (patch === undefined) return { ok: true, value: undefined }
  if (patch === null) return { ok: true, value: null }
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'Invalid bot environment.' }
  }
  const parsedPatch = botEnvironmentPatchSchema.safeParse(patch)
  if (!parsedPatch.success) {
    const issue = parsedPatch.error.issues[0]
    const field = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return { ok: false, error: `Invalid bot environment — ${field}${issue?.message ?? parsedPatch.error.message}` }
  }
  const merged: Record<string, unknown> = { ...(current ?? {}) }
  const changed: Record<string, unknown> = {}
  for (const key of ['provider', 'model', 'reasoningEffort', 'browserProfile', 'googleAccount', 'tools', 'mcpServers', 'skills', 'project', 'memory'] as const) {
    if (!(key in parsedPatch.data)) continue
    const value = parsedPatch.data[key]
    if (value === null) {
      delete merged[key]
    } else if (value !== undefined) {
      merged[key] = value
      changed[key] = value
    }
  }
  if (Object.keys(merged).length === 0) {
    return { ok: true, value: null }
  }
  const parsedEnv = botEnvironmentSchema.safeParse(merged)
  if (!parsedEnv.success) {
    const issue = parsedEnv.error.issues[0]
    const field = issue?.path.length ? `${issue.path.join('.')}: ` : ''
    return { ok: false, error: `Invalid bot environment — ${field}${issue?.message ?? parsedEnv.error.message}` }
  }
  if (options && Object.keys(changed).length > 0) {
    if (changed.provider !== undefined && parsedEnv.data.model !== undefined) {
      changed.model = parsedEnv.data.model
    }
    const check = validateBotEnvironmentAgainstOptions(changed as Partial<BotEnvironment>, options)
    if (!check.ok) return check
  }
  return { ok: true, value: parsedEnv.data }
}
