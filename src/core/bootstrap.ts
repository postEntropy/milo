import { DEFAULT_SYSTEM_PROMPT } from './agent/system.js'
import { CrewStore } from './crew.js'
import { BackgroundTaskStore } from './background-tasks.js'
import { TriggerStore, testTriggerSource } from './triggers/index.js'
import { BrowserSession } from './browser/index.js'
import { ComputerManager, CuaDriverAdapter } from './computer/index.js'
import { chatGptModels } from './chatgpt/models.js'
import { browserProfileDir, embedEngineDir, historyDir, memoryDir, recapsDir, sessionsDir, scratchDir, skillsDir } from './config/paths.js'
import { readAuth, readConfig, resolveClassifierKey, resolveProvider, resolveSearchKey, type LoadedConfig, type ResolvedProvider } from './config/load.js'
import { findPreset } from './config/presets.js'
import { fileHistory } from './history.js'
import { tokenSource } from './google/access.js'
import { googleState } from './google/state.js'
import { JobManager } from './jobs/index.js'
import { createMcpServers } from './mcp/servers.js'
import { createMemory, embeddingKey, installMemory, INSTALL_SCOPE, TurnIndex } from './memory/index.js'
import { engineOnDemand } from './memory/provision.js'
import {
  addRoutine,
  readRoutines,
  removeRoutineWithRuns,
  updateRoutine,
} from './routines.js'
import { createProvider } from './providers/create.js'
import type { Provider } from './providers/types.js'
import { placeProject } from './projects.js'
import { readOwnInstructions, readProjectInstructions } from './agent/instructions.js'
import { fileTraces, TracedProvider, type TraceWriter } from './traces.js'
import { lookupModelProfile, rememberOutputCap } from './providers/profile.js'
import { listModels } from './providers/models.js'
import { AgentRuntime } from './runtime.js'
import { FileRecapStore, FileSessionStore, pruneSessions } from './sessions/index.js'
import { createSearchProvider } from './search/index.js'
import { ensureSkillsDir, SkillLibrary } from './skills/index.js'
import { createClassifier, dangerousReviewer, type Classifier } from './classifier/index.js'
import { OLLAYA_DEFAULT_MODEL, OLLAYA_URL, OPENAI_DECISIONS_MODEL, OPENAI_DECISIONS_URL, OPENROUTER_DECISIONS_MODEL, OPENROUTER_URL, type Auth } from './config/schema.js'
import { resolveToolPath } from './tools/walk.js'
import { loadRules } from './tools/rule-file.js'
import { verifyProject } from './verification.js'
import {
  DefaultPermissionPolicy,
  createToolRegistry,
  type RoutineStore,
} from './tools/index.js'
import { errorMessage } from '../util/errors.js'
import { ensurePrivateDir } from '../util/fs.js'
import { logDebug, logWarn } from '../util/log.js'

export function createRuntime(loaded: LoadedConfig, cwd: string): AgentRuntime {
  const auth = readAuth()
  // The execution log: on unless the config turned it off. One writer for the
  // whole process, so every request, tool call and turn lands in the same file.
  const traces = loaded.config.traces.enabled ? fileTraces : null
  // Every model call goes through the provider, so timing it here is the one
  // place that covers the chat turn, a subtask and the mechanical calls alike.
  const traced = (provider: Provider): Provider =>
    traces ? new TracedProvider(provider, traces) : provider
  // Wanted is not the same as connected: a config that asks for Google gets the
  // tools, and an account that has not been granted yet is a state the tools and
  // the setup screen both speak about.
  const google = loaded.config.google.enabled ? { account: auth.google ?? null } : null
  const search = createSearchProvider(
    loaded.config.search,
    resolveSearchKey(loaded.config.search, auth),
  )
  const permissions = loaded.config.permissions
  // Somewhere to put a skill, made from the first run: the directory is Milo's
  // to create, and nothing else ever would. The index of what it holds rides
  // along with every request — the bodies stay on disk.
  ensureSkillsDir()
  // Where a turn puts a file it makes for itself: in the system temp, so the OS
  // sweeps it, and made `0700` here rather than left to the first write — a
  // plain write to `/tmp` leaves a file another account can read.
  try {
    ensurePrivateDir(scratchDir())
  } catch (error) {
    logWarn(`could not create ${scratchDir()}: ${errorMessage(error)}`)
  }
  // Read through the library, not once: the index it feeds is rebuilt when the
  // directory moves, so a skill installed from a settings screen is served from
  // the next turn on. The bodies stay on disk.
  const skills = new SkillLibrary(skillsDir())

  // Only built when the feature is on: the browser is a process with a lifetime
  // and three tools in the catalog, and neither should exist for an install that
  // never asked for one. Nothing is started here — the first browser call does.
  const browser = loaded.config.browser.enabled
    ? new BrowserSession({
        chromePath: loaded.config.browser.chromePath,
        // Its own unless one was named — and a named one is expanded like every
        // other path Milo takes, so `~/profiles/chrome-copy` means what it says.
        profileDir: loaded.config.browser.profileDir
          ? resolveToolPath(cwd, loaded.config.browser.profileDir)
          : browserProfileDir(),
        headless: loaded.config.browser.headless,
        cdpUrl: loaded.config.browser.cdpUrl,
      })
    : null

  const computer = loaded.config.computer.enabled
    ? new ComputerManager(new CuaDriverAdapter())
    : null
  if (computer) {
    // Probe host Computer Use capabilities on startup without blocking boot so
    // limitations (such as discovery-only Hyprland plugins) are cached and logged early.
    void computer.probe().then((status) => {
      if (!status.available) {
        logWarn(`computer use unavailable at startup: ${status.reason ?? status.summary}`)
      } else if (status.limitations.length > 0) {
        logWarn(`computer use limitations at startup: ${status.limitations.join(' ')}`)
      }
    }).catch((error) => {
      logWarn(`computer use startup probe failed: ${errorMessage(error)}`)
    })
  }

  // The embedding engine is a process with a lifetime, so it is brought up here
  // and taken down with this process. Not waited for: the first turn does not
  // need embeddings to answer, and recall falls back to words until it answers.
  engineOnDemand({ embedding: loaded.config.memory.embedding, dir: embedEngineDir() })

  // What recall reads the person's own words from: an index over the history log
  // beside it. Derived and rebuildable, so it is created rather than checked.
  const turns = new TurnIndex({
    dir: historyDir(),
    windowDays: loaded.config.history.windowDays,
  })

  // The external tool servers. The file and the cache of what they last said are
  // read here, and registering their tools is part of building the registry
  // below — so the catalog is complete before the first turn without a
  // subprocess existing yet. `warm()` is what connects them, and nothing waits.
  const mcp = createMcpServers(cwd)

  const store = new FileSessionStore({ dir: sessionsDir() })
  const recaps = new FileRecapStore({ dir: recapsDir() })
  const backgroundTasks = new BackgroundTaskStore()
  const triggers = new TriggerStore()
  const googleTokens = google ? tokenSource(google.account) : undefined
  // A run leaves a session behind once it is spoken in, so the directory is
  // pruned on the way in — and the empties a run opened but never used are
  // swept with it. Not waited for: the first turn does not need it, and a prune
  // is not a reason to keep someone waiting at the prompt.
  void pruneSessions(store, recaps, loaded.config.sessions.maxSessions, () => [
    ...backgroundTasks.list().flatMap((task) => task.sessionId ? [task.sessionId] : []),
    ...triggers.list().flatMap((trigger) => trigger.runs.flatMap((run) => run.sessionId ? [run.sessionId] : [])),
  ]).catch((error) => {
    logWarn(`could not prune old sessions: ${errorMessage(error)}`)
  })

  // The provider in use, movable at runtime. A surface that switches provider
  // resolves the id from what is on disk at that moment, so one configured since
  // startup is found without rebuilding the runtime — and every later model
  // resolves against whichever is active, not the one the process started on.
  let activeProvider = loaded.provider
  const resolveActive = (id: string): ResolvedProvider | undefined =>
    resolveProvider(readConfig() ?? loaded.config, readAuth(), id)

  // Built once, before the registry: the permission layer asks it P(dangerous), the
  // inbox asks it to sort mail into labels, and the label tool asks it to answer
  // which messages carry one. One instance, so those cannot land on different backends.
  const classifier = buildClassifier(loaded, auth, traces)

  // The background jobs: one manager for the process, so a turn can leave a
  // command running and every surface sees the same thing. Its two tools ride
  // along with it. Nothing is started here; a job starts when one is asked for.
  const jobs = new JobManager({ max: loaded.config.jobs.max })

  const registry = createToolRegistry({
    search,
    skills,
    browser,
    computer,
    google: google ? { account: google.account, classifier } : null,
    mcp,
    jobs,
  })

  // The install's routine list, as the `routine` tool sees it. A removal takes the
  // runs the routine left behind with it — they are reachable only through it —
  // which needs the runtime that owns the session store. `runtime` is assigned on
  // the next statement and the closure reads it when a removal happens, long after.
  let runtime: AgentRuntime
  const routines: RoutineStore = {
    list: readRoutines,
    create: addRoutine,
    update: updateRoutine,
    remove: (id) => removeRoutineWithRuns(runtime, id),
  }

  // The facts store, built once: handed to the runtime below and swept on the way
  // in, beside the sessions. The key is only resolved when it is wanted — a key
  // Milo never needs is a file it does not have to read.
  const memory = installMemory(
    createMemory(loaded.config.memory, memoryDir(), {
      traces: traces ?? undefined,
      apiKey:
        loaded.config.memory.embedding?.provider === 'openrouter'
          ? embeddingKey(loaded.config, auth)
          : undefined,
    }),
    turns,
  )

  // The sweep that keeps the store honest: a note that is not a fact, and a note
  // that is the same fact in another wording, go. Not waited for, like the session
  // prune above — a first turn does not need it, and nothing is dropped for its age.
  if (loaded.config.memory.prune) {
    void memory
      .prune(INSTALL_SCOPE)
      .then(({ dropped, folded }) => {
        if (dropped > 0 || folded > 0) {
          logDebug(`memory: swept ${dropped} note(s) out and folded ${folded} duplicate(s)`)
        }
      })
      .catch((error) => {
        logWarn(`could not sweep memory: ${errorMessage(error)}`)
      })
  }

  // A ceiling a route named in a refusal is written where the profile lookup reads
  // it, so the run after this one asks with that number instead of learning it again.
  const learnOutputCap = (model: string, providerId: string) => (cap: number): Promise<void> =>
    rememberOutputCap(model, cap, { providerId })

  runtime = new AgentRuntime({
    provider: traced(createProvider(loaded.provider, loaded.model, { onOutputCap: learnOutputCap(loaded.model, loaded.provider.id) })),
    // One entry, and the model it is on: `auto` picks its wire from the model
    // id, so a model switched later resolves a provider of its own instead of
    // keeping the wire of the one it replaced.
    providerFor: (model) => traced(createProvider(activeProvider, model, { onOutputCap: learnOutputCap(model, activeProvider.id) })),
    providerForBot: (id, model) => {
      const selected = resolveActive(id)
      return selected && selected.apiKey !== undefined ? traced(createProvider(selected, model, { onOutputCap: learnOutputCap(model, selected.id) })) : undefined
    },
    providerSwitch: {
      use: (id) => {
        const next = resolveActive(id)
        if (!next) return false
        activeProvider = next
        return true
      },
      name: (id) => resolveActive(id)?.name ?? findPreset(id)?.name ?? id,
    },
    model: loaded.model,
    mediaModels: loaded.config.media,
    system: loaded.config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    registry,
    mcp,
    // The grant as this run sees it, from the same function the CLI, the setup
    // screen and the web panel read — so the prompt cannot describe the
    // connection a fourth way. A grant made later needs a restart anyway.
    google: googleState(loaded.config, auth),
    browser,
    computer,
    computerFastModel: loaded.config.computer.fastModel,
    jobs,
    keepSnapshots: loaded.config.browser.keepSnapshots,
    memory,
    recallLimit: loaded.config.memory.recallLimit,
    derive: loaded.config.memory.derive,
    store,
    recaps,
    history: fileHistory,
    traces: traces ?? undefined,
    // The routine list the model reads and changes, backed by the install's file;
    // `milo serve` is what runs it.
    routine: routines,
    crew: new CrewStore(),
    triggers,
    testTriggerSource: (source, opts) =>
      testTriggerSource(source, {
        cwd: opts?.cwd || cwd,
        signal: opts?.signal,
        maxEvents: opts?.maxEvents,
        getGoogleTokens: googleTokens,
        mcp,
      }),
    backgroundTasks,
    skills,
    sessions: loaded.config.sessions,
    // Where a model's shape comes from: its window, output ceiling and reasoning
    // mode are in no request, so they are read from the config and the catalogs
    // once per model and cached.
    modelProfile: (model: string, providerId?: string) => {
      const target = (providerId ? resolveActive(providerId) : undefined) ?? activeProvider
      return lookupModelProfile(model, {
        providerId: target.id,
        override: loaded.config.models[model],
        fetchProvider: () =>
          target.oauth === 'chatgpt'
            ? Promise.resolve(chatGptModels())
            : listModels({
                baseURL: target.baseURL,
                apiKey: target.apiKey,
                wire: target.wire,
                headers: target.headers,
                signal: AbortSignal.timeout(4_000),
              }),
      })
    },
    reasoningEffort: loaded.config.reasoningEffort,
    cwd,
    // Where a session's project is, read from the install's own list — the same
    // one `milo projects` and the Work screen write to.
    project: placeProject,
    // The rules of the folder a session works in, read from it: the project's own
    // `AGENTS.md`, which the prompt carries as instructions for the turn.
    instructions: readProjectInstructions,
    // This install's own rules, read from `~/.milo/AGENTS.md` on every turn and
    // carried above every project's.
    ownInstructions: readOwnInstructions,
    // The shell's box, when the config asks for one. Off is the default and the
    // meaning of an install that never chose.
    sandbox: loaded.config.sandbox,
    // The verification gate is opt-in because it executes project commands.
    // A failed check gets one bounded repair attempt in-session.
    verify: loaded.config.verification.enabled
      ? (project) => verifyProject(project, { timeoutMs: loaded.config.verification.timeoutMs })
      : undefined,
    maxSteps: loaded.config.maxSteps,
    maxTokens: loaded.config.maxTokens,
    permissionPolicy: new DefaultPermissionPolicy({
      mode: permissions.mode,
      allow: permissions.allow,
      deny: permissions.deny,
      threshold: permissions.jevThreshold,
      reviewer: classifier ? dangerousReviewer(classifier) : null,
      cwd,
      // The person's own rules, read from the install and from the project the
      // call is being made in.
      rules: loadRules,
    }),
    classifier,
  })

  // Connecting the servers is not startup work: the first turn already has their
  // tools from the cache, and an `npx` server takes seconds to answer. The warm
  // is started here and never awaited, which is the whole reason a configured MCP
  // server costs nothing at boot.
  void mcp.warm()

  return runtime
}

/**
 * The decision model the install points at, from whichever backend the config names.
 * The hosted jev still rides on the chat provider, so it exists only where that model
 * is; the OpenAI Decisions API, a local Ollaya or a custom endpoint stands on its own,
 * independent of the provider the conversation runs on. Null when none is configured:
 * the permission layer then asks instead of guessing, and the inbox goes unlabelled.
 */
function buildClassifier(loaded: LoadedConfig, auth: Auth, traces: TraceWriter | null): Classifier | null {
  const config = loaded.config.classifier
  // The classifier's own timeout wins; a file that only set the old permission
  // key keeps working, hence the fallback.
  const timeoutMs = config.timeoutMs ?? loaded.config.permissions.jevTimeoutMs

  if (config.backend === 'commandcode') {
    if (!loaded.provider.baseURL.includes('commandcode.ai')) return null
    const apiKey = typeof loaded.provider.apiKey === 'string' ? loaded.provider.apiKey : undefined
    if (!apiKey) return null

    return createClassifier({
      baseURL: loaded.provider.baseURL,
      apiKey,
      headers: loaded.provider.headers,
      model: config.model,
      timeoutMs,
      backend: config.backend,
      traces: traces ?? undefined,
    })
  }

  // openai: the Decisions API, a hosted classifier of its own, on the OpenAI
  // wire. It needs a key even though it does not ride on the chat provider.
  if (config.backend === 'openai') {
    const apiKey = resolveClassifierKey(config, auth)
    if (!apiKey) return null

    return createClassifier({
      baseURL: config.url ?? OPENAI_DECISIONS_URL,
      apiKey,
      model: config.model ?? OPENAI_DECISIONS_MODEL,
      wire: 'openai',
      timeoutMs,
      backend: config.backend,
      traces: traces ?? undefined,
    })
  }

  // openrouter | ollaya | custom: a TypeSafe-compatible endpoint of its own, so
  // the reviewer no longer has to live where the chat does. OpenRouter serves its
  // decision models over the same wire, so it is a preset over this branch.
  const baseURL =
    config.url ??
    (config.backend === 'openrouter'
      ? OPENROUTER_URL
      : config.backend === 'ollaya'
        ? OLLAYA_URL
        : undefined)
  if (!baseURL) return null

  const defaultModel =
    config.backend === 'openrouter'
      ? OPENROUTER_DECISIONS_MODEL
      : config.backend === 'ollaya'
        ? OLLAYA_DEFAULT_MODEL
        : undefined

  return createClassifier({
    baseURL,
    // Ollaya accepts any value; it is a local daemon, not a keyed service.
    apiKey:
      resolveClassifierKey(config, auth) || (config.backend === 'ollaya' ? 'local' : undefined),
    model: config.model ?? defaultModel,
    timeoutMs,
    backend: config.backend,
    traces: traces ?? undefined,
  })
}
