import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  buildBotExecutionContext,
  findToolsExcludedByBot,
  prepareBotEnvironmentUpdate,
  resolveBotEnvironment,
  resolveEffectiveBrowserProfile,
  validateBotEnvironmentAgainstOptions,
  validateTriggerForBot,
} from '../src/core/bot-environment.js'
import { BackgroundTaskStore, BackgroundTaskRunner } from '../src/core/background-tasks.js'
import { BrowserProfiles } from '../src/core/browser-profiles.js'
import { CrewStore } from '../src/core/crew.js'
import type { McpFacts } from '../src/core/mcp/servers.js'
import type { Memory } from '../src/core/memory/index.js'
import type { ProjectLookup } from '../src/core/projects.js'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import { AgentRuntime } from '../src/core/runtime.js'
import { SkillLibrary } from '../src/core/skills/index.js'
import { MemorySessionStore } from '../src/core/sessions/index.js'
import { botTriggerTool } from '../src/core/tools/bot-trigger.js'
import { crewTool } from '../src/core/tools/crew.js'
import { DefaultPermissionPolicy, withPlan } from '../src/core/tools/permission.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import { taskTool } from '../src/core/tools/task.js'
import type { Tool } from '../src/core/tools/types.js'
import { TriggerStore } from '../src/core/triggers/store.js'
import { TriggerRunner } from '../src/core/triggers/runner.js'
import { crewCommandHandlers, browserProfileCommand } from '../src/gateways/commands.js'
import { WebHub } from '../src/gateways/web/hub.js'
import { WebSettings } from '../src/gateways/web/settings.js'
import { WebTriggerSettings } from '../src/gateways/web/settings/triggers.js'

const dirs: string[] = []
function tempDir(prefix = 'milo-bot-env-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeMemory(): Memory {
  return {
    remember: async () => undefined,
    recall: async () => [],
    list: async () => [],
    update: async () => ({ ok: true as const }),
    forget: async () => false,
    prune: async () => ({ dropped: 0, folded: 0 }),
  }
}

function makeProvider(
  id: string,
  handler: (req: ChatRequest) => AsyncIterable<StreamEvent> | StreamEvent[],
): Provider {
  return {
    id,
    async *stream(req) {
      const out = handler(req)
      if (Symbol.asyncIterator in out) yield* out
      else for (const ev of out) yield ev
    },
  }
}

function textEvents(text: string): StreamEvent[] {
  return [
    { type: 'text', delta: text },
    { type: 'done', finishReason: 'stop' },
  ]
}

function makeTool(
  name: string,
  opts?: { mcpServer?: string; readOnly?: boolean; run?: (args: Record<string, unknown>, ctx: { cwd: string; confineTo?: string }) => Promise<string> },
): Tool<Record<string, unknown>> {
  return {
    name,
    description: `Tool ${name}`,
    schema: z.object({}).passthrough(),
    readOnly: opts?.readOnly ?? true,
    ...(opts?.mcpServer ? { mcpServer: opts.mcpServer } : {}),
    async execute(args, ctx) {
      const content = opts?.run ? await opts.run(args, ctx) : `ran:${name}`
      return { content }
    },
  }
}

function makeSkills(names: Record<string, string>): SkillLibrary {
  const dir = tempDir('milo-skills-')
  for (const [name, body] of Object.entries(names)) {
    const folder = join(dir, name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: Desc for ${name}\n---\n${body}\n`)
  }
  return new SkillLibrary(dir)
}

function makeProfiles(): BrowserProfiles {
  const root = tempDir('milo-profiles-')
  return new BrowserProfiles({
    profileDir: join(root, 'default'),
    headless: true,
    cdpUrl: null,
  }, join(root, 'accounts'))
}

function makeProjectLookup(projects: Record<string, { path: string; ok?: boolean }>): ProjectLookup {
  return (id) => {
    const entry = projects[id]
    if (!entry) return { ok: false, id, error: `the project ${id} is not in the list any more` }
    if (entry.ok === false) {
      return {
        ok: false,
        id,
        project: { id, name: id, path: entry.path, createdAt: 0 },
        error: `the folder of ${id} is gone (${entry.path})`,
      }
    }
    return { ok: true, project: { id, name: id, path: entry.path, createdAt: 0 } }
  }
}

describe('CrewStore bot environment persistence', () => {
  it('trims, deduplicates, patches with null, and clears bot environment cleanly', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const created = await crew.create({
      name: 'Ops',
      environment: {
        provider: 'anthropic',
        model: 'claude-test',
        reasoningEffort: 'high',
        browserProfile: 'work',
        tools: { mode: 'allow', names: [' read_file ', 'read_file', 'browser_open', ''] },
        mcpServers: [' github ', 'github', ''],
        skills: { mode: 'only', names: [' deploy ', 'deploy'] },
        project: 'proj-1',
      },
    })
    expect(created.environment).toEqual({
      provider: 'anthropic',
      model: 'claude-test',
      reasoningEffort: 'high',
      browserProfile: 'work',
      tools: { mode: 'allow', names: ['read_file', 'browser_open'] },
      mcpServers: ['github'],
      skills: { mode: 'only', names: ['deploy'] },
      project: 'proj-1',
    })

    // Empty allow / mcpServers lists stay distinct from omitted.
    const emptyLists = await crew.updateProfile(created.id, {
      environment: {
        tools: { mode: 'allow', names: [] },
        mcpServers: [],
        browserProfile: null,
      },
    })
    expect(emptyLists.environment?.tools).toEqual({ mode: 'allow', names: [] })
    expect(emptyLists.environment?.mcpServers).toEqual([])
    expect(emptyLists.environment?.browserProfile).toBeUndefined()

    // Reject provider without model.
    await expect(
      crew.updateProfile(created.id, { environment: { model: null } }),
    ).rejects.toThrow(/provider requires setting a model/i)

    // Clear entire environment with null.
    const cleared = await crew.updateProfile(created.id, { environment: null })
    expect(cleared.environment).toBeUndefined()
  })
})

describe('resolveBotEnvironment precedence and validation', () => {
  it('resolves model/provider with explicit override > explicit session > bot > runtime default', () => {
    const runtimeProvider = makeProvider('runtime', () => textEvents('ok'))
    const botProvider = makeProvider('bot-prov', () => textEvents('ok'))
    const sessionProvider = makeProvider('sess-prov', () => textEvents('ok'))
    const overrideProvider = makeProvider('over-prov', () => textEvents('ok'))
    const providers: Record<string, Provider> = {
      'bot-prov': botProvider,
      'sess-prov': sessionProvider,
      'over-prov': overrideProvider,
    }
    const bot = {
      id: 'b1',
      name: 'Researcher',
      createdAt: 0,
      assignments: [],
      environment: { provider: 'bot-prov', model: 'bot-model', reasoningEffort: 'high' as const },
    }
    const runtime = {
      provider: runtimeProvider,
      model: 'runtime-model',
      cwd: '/tmp',
      reasoningEffort: 'low' as const,
      providerForBot: (id: string) => providers[id],
    }

    // Ordinary session with materialized default model does NOT override bot's model.
    const fromBot = resolveBotEnvironment({
      bot,
      session: { provider: 'runtime', model: 'runtime-model', cwd: '/tmp' },
      runtime,
    })
    expect(fromBot.ok).toBe(true)
    if (fromBot.ok) {
      expect(fromBot.value.provider.id).toBe('bot-prov')
      expect(fromBot.value.model).toBe('bot-model')
      expect(fromBot.value.reasoningEffort).toBe('high')
    }

    // Explicit session model/provider overrides bot.
    const fromSession = resolveBotEnvironment({
      bot,
      session: { provider: 'sess-prov', model: 'sess-model', hasExplicitModel: true, hasExplicitProvider: true, cwd: '/tmp' },
      runtime,
    })
    expect(fromSession.ok).toBe(true)
    if (fromSession.ok) {
      expect(fromSession.value.provider.id).toBe('sess-prov')
      expect(fromSession.value.model).toBe('sess-model')
    }

    // Explicit task override wins over explicit session and bot.
    const fromOverride = resolveBotEnvironment({
      bot,
      overrides: { provider: 'over-prov', model: 'over-model' },
      session: { provider: 'sess-prov', model: 'sess-model', hasExplicitModel: true, hasExplicitProvider: true, cwd: '/tmp' },
      runtime,
    })
    expect(fromOverride.ok).toBe(true)
    if (fromOverride.ok) {
      expect(fromOverride.value.provider.id).toBe('over-prov')
      expect(fromOverride.value.model).toBe('over-model')
    }
  })

  it('fails clearly when provider, browser profile, project, or options are unavailable', () => {
    const runtimeProvider = makeProvider('runtime', () => textEvents('ok'))

    // Unavailable provider.
    const badProvider = resolveBotEnvironment({
      bot: { id: 'b', name: 'B', createdAt: 0, assignments: [], environment: { provider: 'missing', model: 'm1' } },
      runtime: { provider: runtimeProvider, model: 'm', cwd: '/tmp', providerForBot: () => undefined },
    })
    expect(badProvider.ok).toBe(false)
    if (!badProvider.ok) expect(badProvider.error).toMatch(/missing/i)

    // Required browser profile while browserProfiles is disabled.
    const noBrowser = resolveBotEnvironment({
      bot: { id: 'b', name: 'B', createdAt: 0, assignments: [], environment: { browserProfile: 'work' } },
      runtime: { provider: runtimeProvider, model: 'm', cwd: '/tmp', browserProfiles: null },
    })
    expect(noBrowser.ok).toBe(false)
    if (!noBrowser.ok) expect(noBrowser.error).toMatch(/disabled or unavailable/i)

    // Missing project folder.
    const badProject = resolveBotEnvironment({
      bot: { id: 'b', name: 'B', createdAt: 0, assignments: [], environment: { project: 'gone-proj' } },
      runtime: { provider: runtimeProvider, model: 'm', cwd: '/tmp', project: makeProjectLookup({}) },
    })
    expect(badProject.ok).toBe(false)
    if (!badProject.ok) expect(badProject.error).toMatch(/gone-proj/i)

    // Unknown skill/tool/mcp option validation.
    const badSkill = validateBotEnvironmentAgainstOptions(
      { skills: { mode: 'only', names: ['nope'] } },
      { skills: ['alpha', 'beta'] },
    )
    expect(badSkill.ok).toBe(false)
    if (!badSkill.ok) expect(badSkill.error).toMatch(/nope/)
  })
})

describe('buildBotExecutionContext enforcement', () => {
  it('blocks denied tools at ToolRegistry dispatch even when invoked by exact name', async () => {
    const baseRegistry = new ToolRegistry([
      makeTool('read_file'),
      makeTool('write_file'),
      makeTool('mcp__gh__issues', { mcpServer: 'github' }),
      makeTool('mcp__slack__post', { mcpServer: 'slack' }),
    ])
    const resolved = resolveBotEnvironment({
      bot: {
        id: 'b',
        name: 'Reviewer',
        createdAt: 0,
        assignments: [],
        environment: {
          tools: { mode: 'deny', names: ['write_file'] },
          mcpServers: ['github'],
        },
      },
      runtime: { provider: makeProvider('p', () => textEvents('ok')), model: 'm', cwd: '/tmp' },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    const mcpFacts: McpFacts = {
      file: '/tmp/mcp.json',
      servers: [
        { name: 'github', command: 'gh', enabled: true, state: 'ready', tools: 1, readOnly: [] },
        { name: 'slack', command: 'sl', enabled: true, state: 'ready', tools: 1, readOnly: [] },
      ],
    }
    const ctx = buildBotExecutionContext({ baseRegistry, resolved: resolved.value, mcpFacts })

    expect(ctx.availableTools).toEqual(['read_file', 'mcp__gh__issues'])
    expect(ctx.mcpFacts?.servers.map((s) => s.name)).toEqual(['github'])

    const signal = new AbortController().signal
    const okRes = await ctx.registry.execute('read_file', {}, { cwd: '/tmp', signal })
    expect(okRes.isError).toBeFalsy()

    const deniedRes = await ctx.registry.execute('write_file', {}, { cwd: '/tmp', signal })
    expect(deniedRes.isError).toBe(true)
    expect(deniedRes.content).toMatch(/Unknown tool: write_file/)

    const deniedMcp = await ctx.registry.execute('mcp__slack__post', {}, { cwd: '/tmp', signal })
    expect(deniedMcp.isError).toBe(true)
    expect(deniedMcp.content).toMatch(/Unknown tool: mcp__slack__post/)
  })

  it('filters SkillLibrary and read_skill without leaking excluded skill names in errors', async () => {
    const skills = makeSkills({
      public_skill: 'Public instructions',
      secret_skill: 'Secret instructions',
    })
    const baseRegistry = new ToolRegistry([makeTool('read_skill')])
    const resolved = resolveBotEnvironment({
      bot: {
        id: 'b',
        name: 'Helper',
        createdAt: 0,
        assignments: [],
        environment: { skills: { mode: 'only', names: ['public_skill'] } },
      },
      runtime: { provider: makeProvider('p', () => textEvents('ok')), model: 'm', cwd: '/tmp' },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    const ctx = buildBotExecutionContext({ baseRegistry, resolved: resolved.value, skills })
    expect(ctx.skills?.map((s) => s.name)).toEqual(['public_skill'])

    const signal = new AbortController().signal
    const allowed = await ctx.registry.execute('read_skill', { name: 'public_skill' }, { cwd: '/tmp', signal })
    expect(allowed.isError).toBeFalsy()
    expect(allowed.content).toContain('Public instructions')

    const denied = await ctx.registry.execute('read_skill', { name: 'secret_skill' }, { cwd: '/tmp', signal })
    expect(denied.isError).toBe(true)
    expect(denied.content).toContain('public_skill')
    expect(denied.content).not.toContain('Secret instructions')
    expect(denied.content.replace(`"${'secret_skill'}"`, '')).not.toContain('secret_skill')
  })
})

describe('Multi-bot @mention execution isolation', () => {
  it('runs two @mentioned bots with different browser profiles while keeping extension disabled and continuing past a broken bot', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const profiles = makeProfiles()
    const seenRequests: Array<{ model: string; system: string; tools: string[] }> = []

    const providerA = makeProvider('prov-a', (req) => {
      seenRequests.push({
        model: req.model,
        system: `${req.system ?? ''}\n${req.systemDynamic ?? ''}`,
        tools: (req.tools ?? []).map((t) => t.name),
      })
      return textEvents('from alpha')
    })
    const providerB = makeProvider('prov-b', (req) => {
      seenRequests.push({
        model: req.model,
        system: `${req.system ?? ''}\n${req.systemDynamic ?? ''}`,
        tools: (req.tools ?? []).map((t) => t.name),
      })
      return textEvents('from beta')
    })
    const defaultProvider = makeProvider('default', () => textEvents('default'))

    const alpha = await crew.create({
      name: 'Alpha',
      handle: 'alpha',
      environment: { provider: 'prov-a', model: 'model-a', browserProfile: 'work' },
    })
    const broken = await crew.create({
      name: 'Broken',
      handle: 'broken',
      environment: { provider: 'does-not-exist', model: 'm-bad' },
    })
    const beta = await crew.create({
      name: 'Beta',
      handle: 'beta',
      environment: { provider: 'prov-b', model: 'model-b', browserProfile: 'personal' },
    })

    const registry = new ToolRegistry([makeTool('read_file'), makeTool('browser_open')])
    const runtime = new AgentRuntime({
      provider: defaultProvider,
      providerForBot: (id) => (id === 'prov-a' ? providerA : id === 'prov-b' ? providerB : undefined),
      model: 'default-model',
      system: 'Base',
      registry,
      memory: makeMemory(),
      cwd: dir,
      crew,
      browserProfiles: profiles,
      browser: profiles.primary,
      store: new MemorySessionStore(),
    })

    // Simulate connected Browser Bridge extension.
    vi.spyOn(runtime.browserExtension, 'isAvailable').mockReturnValue(true)
    vi.spyOn(runtime.browserExtension, 'isLent').mockReturnValue(false)
    vi.spyOn(runtime.browserExtension, 'status').mockReturnValue({ state: 'connected', browser: 'Chrome' } as never)

    const session = await runtime.newSession({ gateway: 'web', chatId: 'general' })
    const events: Array<{ type: string; bot?: { id: string }; error?: string; message?: string }> = []
    for await (const ev of session.send('@alpha @broken @beta hi')) {
      if (ev.type === 'bot-start' || ev.type === 'bot-end' || ev.type === 'error') {
        events.push(ev as never)
      }
    }

    // Parent session stays unaffected.
    expect(session.browserProfile).toBeUndefined()
    expect(session.model).toBe('default-model')

    // Alpha and Beta ran with their own providers/models and without Browser Bridge extension text.
    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[0]!.model).toBe('model-a')
    expect(seenRequests[0]!.system).not.toContain('signed-in browser')
    expect(seenRequests[1]!.model).toBe('model-b')
    expect(seenRequests[1]!.system).not.toContain('signed-in browser')

    // Broken emitted an attributed error while Alpha and Beta completed.
    const alphaEnd = events.find((e) => e.type === 'bot-end' && e.bot?.id === alpha.id)
    const brokenEnd = events.find((e) => e.type === 'bot-end' && e.bot?.id === broken.id)
    const betaEnd = events.find((e) => e.type === 'bot-end' && e.bot?.id === beta.id)
    expect(alphaEnd).toMatchObject({ status: 'done' })
    expect(brokenEnd).toMatchObject({ status: 'error' })
    expect(betaEnd).toMatchObject({ status: 'done' })
  })
})

describe('Parent capability ceiling & confinement across sync and background task', () => {
  it('preserves parent confinement and denied tool ceiling in synchronous task({ botId })', async () => {
    const dir = tempDir()
    const parentProj = join(dir, 'parent')
    const botProj = join(dir, 'bot-proj')
    mkdirSync(parentProj, { recursive: true })
    mkdirSync(botProj, { recursive: true })

    const crew = new CrewStore(join(dir, 'crew.json'))
    const bot = await crew.create({
      name: 'Sub',
      environment: {
        project: 'bot-proj',
        tools: { mode: 'all' },
      },
    })

    let subCallCwd = ''
    let subCallConfineTo: string | undefined
    const seenSubTools: string[][] = []
    let turn = 0
    const provider = makeProvider('p', (req) => {
      turn += 1
      if (turn === 1) {
        return [
          {
            type: 'tool-call',
            id: 'c1',
            name: 'task',
            args: { botId: bot.id, description: 'Check', prompt: 'Run inspect_cwd' },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ]
      }
      if (turn === 2) {
        seenSubTools.push((req.tools ?? []).map((t) => t.name))
        return [
          { type: 'tool-call', id: 'c2', name: 'inspect_cwd', args: {} },
          { type: 'done', finishReason: 'tool_calls' },
        ]
      }
      return textEvents('done')
    })

    const registry = new ToolRegistry([
      taskTool,
      makeTool('inspect_cwd', {
        run: async (_args, ctx) => {
          subCallCwd = ctx.cwd
          subCallConfineTo = ctx.confineTo
          return 'ok'
        },
      }),
      makeTool('write_file'),
    ])

    const runtime = new AgentRuntime({
      provider,
      model: 'm',
      system: 'Base',
      registry,
      memory: makeMemory(),
      cwd: dir,
      crew,
      project: makeProjectLookup({
        'parent-proj': { path: parentProj },
        'bot-proj': { path: botProj },
      }),
      store: new MemorySessionStore(),
    })

    // Parent session is confined to parent-proj and has allowedTools ceiling excluding write_file.
    const session = await runtime.newSession(
      { gateway: 'cli', chatId: 'main' },
      undefined,
      { project: 'parent-proj', allowedTools: ['task', 'inspect_cwd'] },
    )
    for await (const _ of session.send('delegate')) {
      // drain
    }

    expect(subCallCwd).toBe(parentProj)
    expect(subCallConfineTo).toBe(parentProj)
    expect(seenSubTools[0]).toEqual(['inspect_cwd'])
    expect(seenSubTools[0]).not.toContain('write_file')
  })

  it('preserves parent ceiling and confinement in background task({ botId, background: true })', async () => {
    const dir = tempDir()
    const parentProj = join(dir, 'parent')
    const botProj = join(dir, 'bot-proj')
    mkdirSync(parentProj, { recursive: true })
    mkdirSync(botProj, { recursive: true })

    const crew = new CrewStore(join(dir, 'crew.json'))
    const bgStore = new BackgroundTaskStore(join(dir, 'bg.json'))
    const bot = await crew.create({
      name: 'BgBot',
      environment: {
        project: 'bot-proj',
        tools: { mode: 'all' },
      },
    })

    let bgCwd = ''
    let bgConfineTo: string | undefined
    const seenBgTools: string[][] = []
    let turn = 0
    const provider = makeProvider('p', (req) => {
      turn += 1
      if (turn === 1) {
        return [
          {
            type: 'tool-call',
            id: 'c1',
            name: 'task',
            args: { botId: bot.id, description: 'Bg', prompt: 'Do work', background: true },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ]
      }
      if (turn === 2) {
        seenBgTools.push((req.tools ?? []).map((t) => t.name))
        return [
          { type: 'tool-call', id: 'c2', name: 'inspect_cwd', args: {} },
          { type: 'done', finishReason: 'tool_calls' },
        ]
      }
      return textEvents('bg done')
    })

    const registry = new ToolRegistry([
      taskTool,
      makeTool('inspect_cwd', {
        run: async (_args, ctx) => {
          bgCwd = ctx.cwd
          bgConfineTo = ctx.confineTo
          return 'ok'
        },
      }),
      makeTool('write_file'),
    ])

    const runtime = new AgentRuntime({
      provider,
      model: 'm',
      system: 'Base',
      registry,
      memory: makeMemory(),
      cwd: dir,
      crew,
      backgroundTasks: bgStore,
      project: makeProjectLookup({
        'parent-proj': { path: parentProj },
        'bot-proj': { path: botProj },
      }),
      store: new MemorySessionStore(),
    })

    const session = await runtime.newSession(
      { gateway: 'web', chatId: 'bg-origin' },
      undefined,
      { project: 'parent-proj', allowedTools: ['task', 'inspect_cwd'] },
    )
    for await (const _ of session.send('queue bg')) {
      // drain
    }

    const queued = bgStore.list()
    expect(queued).toHaveLength(1)
    expect(queued[0]!.allowedTools).toEqual(['task', 'inspect_cwd'])
    expect(queued[0]!.confineTo).toBe(parentProj)

    const runner = new BackgroundTaskRunner({
      store: bgStore,
      runtime,
      deliver: async () => undefined,
      log: () => undefined,
    })
    await runner.start()
    await runner.settle()
    runner.stop()

    expect(bgCwd).toBe(parentProj)
    expect(bgConfineTo).toBe(parentProj)
    expect(seenBgTools[0]).toEqual(['task', 'inspect_cwd'])
    expect(seenBgTools[0]).not.toContain('write_file')
  })
})

describe('bot_trigger policy enforcement and execution', () => {
  it('rejects allow grants excluded by bot policy on create, update, and resume', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const triggers = new TriggerStore(join(dir, 'triggers.json'))
    const bot = await crew.create({
      name: 'Reader',
      environment: { tools: { mode: 'deny', names: ['shell_command'] } },
    })
    const registry = new ToolRegistry([makeTool('read_file'), makeTool('shell_command')])
    const ctx = {
      cwd: dir,
      signal: new AbortController().signal,
      crew,
      triggers,
      availableTools: ['read_file', 'shell_command'],
      findExcludedBotTools: (botId: string, names: readonly string[]) =>
        findToolsExcludedByBot(names, crew.get(botId), registry),
    }

    const badCreate = await botTriggerTool.execute(
      {
        action: 'create',
        botId: bot.id,
        name: 'T1',
        sourceKind: 'schedule',
        every: '10m',
        allow: ['shell_command'],
        gateway: 'none',
      },
      ctx,
    )
    expect(badCreate.isError).toBe(true)
    expect(badCreate.content).toMatch(/shell_command/)

    const okCreate = await botTriggerTool.execute(
      {
        action: 'create',
        botId: bot.id,
        name: 'T1',
        sourceKind: 'schedule',
        every: '10m',
        allow: ['read_file'],
        gateway: 'none',
      },
      ctx,
    )
    expect(okCreate.isError).toBeFalsy()
    const createdId = triggers.list()[0]!.id

    const badUpdate = await botTriggerTool.execute(
      { action: 'update', id: createdId, allow: ['shell_command'] },
      ctx,
    )
    expect(badUpdate.isError).toBe(true)
    expect(badUpdate.content).toMatch(/shell_command/)

    // Pause, tighten bot policy to deny read_file too, then try resume -> rejected.
    await triggers.setEnabled(createdId, false)
    await crew.updateProfile(bot.id, { environment: { tools: { mode: 'deny', names: ['shell_command', 'read_file'] } } })
    const badResume = await botTriggerTool.execute({ action: 'resume', id: createdId }, ctx)
    expect(badResume.isError).toBe(true)
    expect(badResume.content).toMatch(/read_file/)
  })

  it('applies bot browserProfile, model, project, tools, mcpServers, and skills during trigger execution', async () => {
    const dir = tempDir()
    const botProj = join(dir, 'bot-proj')
    mkdirSync(botProj, { recursive: true })
    const crew = new CrewStore(join(dir, 'crew.json'))
    const triggers = new TriggerStore(join(dir, 'triggers.json'))
    const profiles = makeProfiles()
    const skills = makeSkills({ allowed_skill: 'Allowed body', blocked_skill: 'Blocked body' })

    const bot = await crew.create({
      name: 'AutoBot',
      environment: {
        provider: 'bot-prov',
        model: 'bot-model',
        browserProfile: 'work',
        project: 'bot-proj',
        tools: { mode: 'allow', names: ['read_file', 'read_skill', 'mcp__gh__issues'] },
        mcpServers: ['github'],
        skills: { mode: 'only', names: ['allowed_skill'] },
      },
    })

    let seenReq: { model: string; tools: string[]; system: string } | null = null
    const botProvider = makeProvider('bot-prov', (req) => {
      seenReq = {
        model: req.model,
        tools: (req.tools ?? []).map((t) => t.name),
        system: `${req.system ?? ''}\n${req.systemDynamic ?? ''}`,
      }
      return textEvents('trigger ok')
    })

    const registry = new ToolRegistry([
      makeTool('read_file'),
      makeTool('write_file'),
      makeTool('read_skill'),
      makeTool('mcp__gh__issues', { mcpServer: 'github' }),
      makeTool('mcp__slack__post', { mcpServer: 'slack' }),
    ])
    const runtime = new AgentRuntime({
      provider: makeProvider('default', () => textEvents('wrong')),
      providerForBot: (id) => (id === 'bot-prov' ? botProvider : undefined),
      model: 'default-model',
      system: 'Base',
      registry,
      skills,
      memory: makeMemory(),
      cwd: dir,
      crew,
      triggers,
      browserProfiles: profiles,
      browser: profiles.primary,
      project: makeProjectLookup({ 'bot-proj': { path: botProj } }),
      store: new MemorySessionStore(),
    })

    const { trigger } = await triggers.create({
      botId: bot.id,
      name: 'Daily check',
      source: { kind: 'schedule', when: { kind: 'every', minutes: 10 } },
      target: { gateway: 'none' },
      allow: [],
    })

    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async () => undefined,
      log: () => undefined,
    })
    const res = await runner.fireNow(trigger.id)
    expect(res.ok).toBe(true)
    expect(seenReq).not.toBeNull()
    expect(seenReq!.model).toBe('bot-model')
    expect(seenReq!.tools).toContain('read_file')
    expect(seenReq!.tools).toContain('read_skill')
    expect(seenReq!.tools).toContain('mcp__gh__issues')
    expect(seenReq!.tools).not.toContain('write_file')
    expect(seenReq!.tools).not.toContain('mcp__slack__post')
    expect(seenReq!.system).toContain('allowed_skill')
    expect(seenReq!.system).not.toContain('blocked_skill')
    expect(seenReq!.system).toContain(botProj)
  })
})

describe('WebHub effective browser profile routing', () => {
  it('uses the bound bot browserProfile for panel resolution, watchBrowser, and rejects stale input', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const profiles = makeProfiles()
    const bot = await crew.create({
      name: 'BrowserBot',
      environment: { browserProfile: 'work' },
    })

    const runtime = new AgentRuntime({
      provider: makeProvider('p', () => textEvents('ok')),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry(),
      memory: makeMemory(),
      cwd: dir,
      crew,
      browserProfiles: profiles,
      browser: profiles.primary,
      store: new MemorySessionStore(),
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'bot-chat' }, undefined, { botId: bot.id })
    expect(session.browserProfile).toBeUndefined()
    expect(session.effectiveBrowserProfile).toBe('work')

    const hub = new WebHub(runtime, dir)
    // Register a chat holding a browser tab for this direct bot session.
    const sent: unknown[] = []
    const client = { send: (frame: unknown) => sent.push(frame), close: () => undefined }
    ;(hub as unknown as { chats: Map<string, unknown> }).chats.set('bot-chat', {
      scope: { gateway: 'web', chatId: 'bot-chat' },
      session,
      clients: new Set([client]),
      panel: { requests: [{ browser: true }], active: 0 },
    })

    // Effective profile resolves to 'work' in panel view.
    const view = (hub as unknown as { panelView(chat: unknown): { tabs: Array<{ kind: string; browserProfile?: string }> } | null }).panelView(
      (hub as unknown as { chats: Map<string, unknown> }).chats.get('bot-chat'),
    )
    expect(view?.tabs[0]?.browserProfile).toBe('work')

    // Reject stale panel input sent with undefined profile instead of 'work'.
    hub.handle(
      client as never,
      { type: 'panel-input', browserProfile: undefined, input: { kind: 'click', x: 10, y: 10 } },
      'bot-chat',
    )
    expect(sent).toContainEqual({ type: 'error', message: 'Browser profile changed. Reopen the live view.' })

    // watchBrowser rejects mismatched profile with clear error.
    await expect(hub.watchBrowser(() => undefined, 'other')).rejects.toThrow(/Open this profile/)

    // When bot environment changes its pinned profile, crewChanged broadcasts updated panel view.
    await crew.updateProfile(bot.id, { environment: { browserProfile: 'personal' } })
    sent.length = 0
    hub.crewChanged()
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'panel',
        panel: expect.objectContaining({
          tabs: [expect.objectContaining({ kind: 'browser', browserProfile: 'personal' })],
        }),
      }),
    )
  })
})

describe('Phase 1 review regression tests', () => {
  it('enforces tools, skills, browserProfile, model, and project on direct bot chat and withholds crew/bot_trigger', async () => {
    const dir = tempDir()
    const botProj = join(dir, 'bot-proj')
    mkdirSync(botProj, { recursive: true })
    const skillsDir = join(dir, 'skills')
    mkdirSync(join(skillsDir, 'alpha'), { recursive: true })
    mkdirSync(join(skillsDir, 'beta'), { recursive: true })
    writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body\n')
    writeFileSync(join(skillsDir, 'beta', 'SKILL.md'), '---\nname: beta\ndescription: Beta skill\n---\nBeta body\n')

    const crew = new CrewStore(join(dir, 'crew.json'))
    const bot = await crew.create({
      name: 'DirectBot',
      environment: {
        provider: 'alt',
        model: 'alt-model',
        browserProfile: 'work',
        project: 'bot-proj',
        tools: { mode: 'allow', names: ['read_file', 'read_skill', 'crew', 'bot_trigger'] },
        skills: { mode: 'only', names: ['alpha'] },
      },
    })

    const profiles = makeProfiles()
    const seen: { model?: string; provider?: string; tools?: string[]; system?: string } = {}
    const runtime = new AgentRuntime({
      provider: makeProvider('default', () => textEvents('default')),
      model: 'default-model',
      system: 'Base system',
      registry: new ToolRegistry([
        makeTool('read_file', { readOnly: true }),
        makeTool('write_file'),
        crewTool,
        botTriggerTool,
        makeTool('read_skill', { readOnly: true }),
      ]),
      skills: new SkillLibrary(skillsDir),
      memory: makeMemory(),
      cwd: dir,
      crew,
      triggers: new TriggerStore(join(dir, 'triggers.json')),
      browserProfiles: profiles,
      browser: profiles.primary,
      store: new MemorySessionStore(),
      providerForBot: (providerId) =>
        providerId === 'alt'
          ? makeProvider('alt', (req) => {
              seen.provider = 'alt'
              seen.model = req.model
              seen.tools = req.tools?.map((t) => t.name) ?? []
              seen.system = req.system
              return textEvents('bot ok')
            })
          : undefined,
      project: (id) =>
        id === 'bot-proj'
          ? { ok: true, project: { id: 'bot-proj', name: 'Bot Proj', path: botProj, createdAt: Date.now() } }
          : { ok: false, id, error: `Unknown project ${id}` },
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'direct-bot' }, undefined, { botId: bot.id })
    for await (const _ev of session.send('hello', { ask: async () => ({ allowed: true }) })) {
      // drain
    }
    expect(seen.provider).toBe('alt')
    expect(seen.model).toBe('alt-model')
    expect(seen.tools).toContain('read_file')
    expect(seen.tools).toContain('read_skill')
    expect(seen.tools).not.toContain('write_file')
    expect(seen.tools).not.toContain('crew')
    expect(seen.tools).not.toContain('bot_trigger')
    expect(seen.system).toContain('alpha')
    expect(seen.system).not.toContain('beta')
    expect(seen.system).toContain(botProj)
  })

  it('suppresses browser extension when bot pins a named browserProfile even with a real ask callback', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const bot = await crew.create({
      name: 'IsoBrowserBot',
      environment: { browserProfile: 'isolated' },
    })
    const profiles = makeProfiles()
    let seenExtAllowed: boolean | undefined
    const runtime = new AgentRuntime({
      provider: makeProvider('p', (req) => {
        if (req.messages.length === 1) {
          return [
            { type: 'tool-call', id: 'c1', name: 'probe_ext', args: {} },
            { type: 'done', finishReason: 'tool_calls' },
          ]
        }
        return textEvents('done')
      }),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry([
        {
          name: 'probe_ext',
          description: 'probe',
          schema: z.object({}),
          readOnly: true,
          async execute(_args, ctx) {
            seenExtAllowed = ctx.browserExtensionAllowed
            return { content: 'ok' }
          },
        },
      ]),
      memory: makeMemory(),
      cwd: dir,
      crew,
      browserProfiles: profiles,
      browser: profiles.primary,
      store: new MemorySessionStore(),
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'ext-test' }, undefined, { botId: bot.id })
    for await (const _ev of session.send('check ext', { ask: async () => ({ allowed: true }) })) {
      // drain
    }
    expect(seenExtAllowed).toBe(false)
  })

  it('runs post-turn verification, uses bot cwd for permissions, and persists effective project and allowedSkills on background task', async () => {
    const dir = tempDir()
    const botProj = join(dir, 'bot-proj')
    mkdirSync(botProj, { recursive: true })
    const skillsDir = join(dir, 'skills')
    mkdirSync(join(skillsDir, 'allowed'), { recursive: true })
    mkdirSync(join(skillsDir, 'secret'), { recursive: true })
    writeFileSync(join(skillsDir, 'allowed', 'SKILL.md'), '---\nname: allowed\ndescription: Allowed\n---\nA\n')
    writeFileSync(join(skillsDir, 'secret', 'SKILL.md'), '---\nname: secret\ndescription: Secret\n---\nS\n')

    const crew = new CrewStore(join(dir, 'crew.json'))
    const bot = await crew.create({
      name: 'ProjBot',
      environment: {
        project: 'bot-proj',
        skills: { mode: 'only', names: ['allowed'] },
      },
    })
    const bgStore = new BackgroundTaskStore(join(dir, 'bg.json'))
    const verifiedProjects: string[] = []
    const policyCwds: string[] = []

    const basePolicy = new DefaultPermissionPolicy({ mode: 'ask' })
    const trackingPolicy = {
      ...basePolicy,
      mode: 'ask' as const,
      setMode: basePolicy.setMode.bind(basePolicy),
      update: basePolicy.update.bind(basePolicy),
      decide: (tool: Tool<unknown>, args: unknown, opts?: { cwd?: string }) => {
        if (opts?.cwd) policyCwds.push(opts.cwd)
        return 'allow' as const
      },
    }

    const runtime = new AgentRuntime({
      provider: makeProvider('p', (req) => {
        if (req.messages.length === 1) {
          return [
            { type: 'tool-call', id: 'w1', name: 'write_file', args: { path: 'a.txt' } },
            { type: 'tool-call', id: 't1', name: 'task', args: { description: 'bg', prompt: 'do work', background: true } },
            { type: 'done', finishReason: 'tool_calls' },
          ]
        }
        return textEvents('finished')
      }),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry([makeTool('write_file', { readOnly: false }), taskTool]),
      skills: new SkillLibrary(skillsDir),
      memory: makeMemory(),
      cwd: dir,
      crew,
      backgroundTasks: bgStore,
      permissionPolicy: trackingPolicy,
      verify: async (project) => {
        verifiedProjects.push(project.id)
        return { kind: 'none', reason: 'no checks configured' }
      },
      store: new MemorySessionStore(),
      project: (id) =>
        id === 'bot-proj'
          ? { ok: true, project: { id: 'bot-proj', name: 'Bot Proj', path: botProj, createdAt: Date.now() } }
          : { ok: false, id, error: `Unknown project ${id}` },
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'folderless-parent' }, undefined, { botId: bot.id })
    for await (const _ev of session.send('write and spawn', { ask: async () => ({ allowed: true }) })) {
      // drain
    }

    expect(policyCwds).toContain(botProj)
    expect(verifiedProjects).toEqual(['bot-proj'])
    const tasks = bgStore.list()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.project).toBe('bot-proj')
    expect(tasks[0]?.confineTo).toBe(botProj)
    expect(tasks[0]?.allowedSkills).toEqual(['allowed'])
  })

  it('rejects command trigger without shell, mcp trigger without server, missing project, and ignores @folder in routine payloads', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const triggers = new TriggerStore(join(dir, 'triggers.json'))
    const noShellBot = await crew.create({
      name: 'NoShell',
      environment: { tools: { mode: 'deny', names: ['shell_command'] }, mcpServers: ['gh'] },
    })

    const cmdCheck = validateTriggerForBot(
      noShellBot,
      { source: { kind: 'command', command: 'echo hi', everyMinutes: 5 }, allow: [] },
      { resolveProjectPath: () => dir },
    )
    expect(cmdCheck.ok).toBe(false)

    const mcpCheck = validateTriggerForBot(
      noShellBot,
      { source: { kind: 'mcp', server: 'slack', tool: 'post', everyMinutes: 5 }, allow: [] },
      {},
    )
    expect(mcpCheck.ok).toBe(false)

    const shellBot = await crew.create({ name: 'ShellBot', environment: { tools: { mode: 'all' } } })
    // Projectless command triggers remain allowed when neither trigger nor bot specifies a project.
    const projectlessCheck = validateTriggerForBot(
      shellBot,
      { source: { kind: 'command', command: 'echo hi', everyMinutes: 5 }, allow: [] },
      { resolveProjectPath: () => undefined },
    )
    expect(projectlessCheck.ok).toBe(true)

    // Configured missing project fails explicitly instead of falling back.
    const missingProjectCheck = validateTriggerForBot(
      shellBot,
      { source: { kind: 'command', command: 'echo hi', everyMinutes: 5 }, allow: [], project: 'missing-proj' },
      { resolveProjectPath: () => undefined },
    )
    expect(missingProjectCheck.ok).toBe(false)

    // Relative source.cwd inside a configured project resolves against the project path and rejects escapes.
    const subDir = join(dir, 'sub')
    mkdirSync(subDir, { recursive: true })
    const confinedRelCheck = validateTriggerForBot(
      shellBot,
      { source: { kind: 'command', command: 'pwd', cwd: 'sub', everyMinutes: 5 }, allow: [], project: 'proj' },
      { resolveProjectPath: (id) => (id === 'proj' ? dir : undefined) },
    )
    expect(confinedRelCheck.ok).toBe(true)
    if (confinedRelCheck.ok) expect(confinedRelCheck.value.cwd).toBe(subDir)

    const escapeCheck = validateTriggerForBot(
      shellBot,
      { source: { kind: 'command', command: 'pwd', cwd: '../outside', everyMinutes: 5 }, allow: [], project: 'proj' },
      { resolveProjectPath: (id) => (id === 'proj' ? dir : undefined) },
    )
    expect(escapeCheck.ok).toBe(false)

    // Sanitized / registered MCP wire tool names are caught by deny policy.
    const mcpReg = new ToolRegistry([
      {
        name: 'mcp__gh__list_issues_2',
        description: 'MCP tool',
        mcpServer: 'gh',
        mcpTool: 'list.issues',
        schema: z.object({}),
        readOnly: true,
        async execute() { return { content: 'ok' } },
      },
    ])
    const denySanitizedBot = await crew.create({
      name: 'DenySanitized',
      environment: { tools: { mode: 'deny', names: ['mcp__gh__list_issues_2'] } },
    })
    const sanitizedMcpCheck = validateTriggerForBot(
      denySanitizedBot,
      { source: { kind: 'mcp', server: 'gh', tool: 'list.issues', everyMinutes: 5 }, allow: [] },
      { registry: mcpReg },
    )
    expect(sanitizedMcpCheck.ok).toBe(false)

    // Untrusted @folder mention inside a ROUTINE_GATEWAY turn must not hijack cwd/project.
    const hijackDir = join(dir, 'hijack')
    mkdirSync(hijackDir, { recursive: true })
    let seenSystem = ''
    const runtime = new AgentRuntime({
      provider: makeProvider('p', (req) => {
        seenSystem = req.system ?? ''
        return textEvents('ok')
      }),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry(),
      memory: makeMemory(),
      cwd: dir,
      crew,
      triggers,
      store: new MemorySessionStore(),
    })
    const routineSession = await runtime.newSession({ gateway: 'routine', chatId: 'r1' })
    for await (const _ev of routineSession.send('payload mentions @hijack')) {
      // drain
    }
    expect(seenSystem).not.toContain(hijackDir)
  })

  it('validates triggers in WebTriggerSettings, /crew trigger resume, and rejects tightened policy at runtime', async () => {
    const dir = tempDir()
    const projDir = join(dir, 'proj')
    mkdirSync(projDir, { recursive: true })
    const crew = new CrewStore(join(dir, 'crew.json'))
    const triggers = new TriggerStore(join(dir, 'triggers.json'))
    const bot = await crew.create({
      name: 'TrigBot',
      environment: {
        tools: { mode: 'allow', names: ['read_file', 'write_file', 'shell_command'] },
        project: 'proj',
      },
    })
    const runtime = new AgentRuntime({
      provider: makeProvider('p', () => textEvents('ok')),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry([makeTool('read_file', { readOnly: true }), makeTool('write_file'), makeTool('shell_command')]),
      memory: makeMemory(),
      cwd: dir,
      crew,
      triggers,
      store: new MemorySessionStore(),
      project: (id) =>
        id === 'proj'
          ? { ok: true, project: { id: 'proj', name: 'Proj', path: projDir, createdAt: Date.now() } }
          : { ok: false, id, error: `Unknown ${id}` },
    })

    const webTriggers = new WebTriggerSettings(runtime, dir)
    await expect(
      webTriggers.createTrigger({
        botId: bot.id,
        name: 'BadAllow',
        sourceKind: 'schedule',
        every: '10m',
        allow: ['edit_file'],
      }),
    ).rejects.toThrow(/excludes granted tools/)

    const created = (await webTriggers.createTrigger({
      botId: bot.id,
      name: 'GoodTrig',
      sourceKind: 'schedule',
      every: '10m',
      allow: ['write_file'],
    })) as { trigger: { id: string } }

    // Tighten bot policy after creation.
    await crew.updateProfile(bot.id, { environment: { tools: { mode: 'allow', names: ['read_file'] } } })
    await triggers.setEnabled(created.trigger.id, false)

    await expect(
      webTriggers.controlTrigger({ id: created.trigger.id, action: 'resume' }),
    ).rejects.toThrow(/excludes granted tools/)

    await expect(
      webTriggers.updateTrigger({ id: created.trigger.id, enabled: true }),
    ).rejects.toThrow(/excludes granted tools/)

    const handlers = crewCommandHandlers(runtime)
    await expect(handlers.controlTrigger!(created.trigger.id, 'resume')).rejects.toThrow(/excludes granted tools/)

    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async () => undefined,
      log: () => undefined,
    })
    const res = await runner.fireNow(created.trigger.id)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/excludes granted tools/)
  })

  it('allows brand-new valid browserProfile names, unifies precedence, and rejects malformed patches everywhere', async () => {
    const dir = tempDir()
    const crew = new CrewStore(join(dir, 'crew.json'))
    const runtime = new AgentRuntime({
      provider: makeProvider('p', () => textEvents('ok')),
      model: 'm',
      system: 'Base',
      registry: new ToolRegistry(),
      memory: makeMemory(),
      cwd: dir,
      crew,
      browserProfiles: makeProfiles(),
      store: new MemorySessionStore(),
    })

    // Precedence: override -> bot -> session.
    expect(resolveEffectiveBrowserProfile('session-prof', { environment: { browserProfile: 'bot-prof' } })).toBe('bot-prof')
    expect(resolveEffectiveBrowserProfile('session-prof', { environment: { browserProfile: 'bot-prof' } }, 'override-prof')).toBe('override-prof')

    // Brand-new valid profile name not yet in options.browserProfiles is accepted.
    const opts = runtime.crewEnvironmentOptions()
    expect(validateBotEnvironmentAgainstOptions({ browserProfile: 'brand-new-1' }, opts).ok).toBe(true)

    const web = new WebSettings(runtime, dir)
    const created = (await web.handle('crew-create', {
      name: 'NewProfileBot',
      environment: { browserProfile: 'fresh-profile' },
    })) as { id: string; environment?: { browserProfile?: string } }
    expect(created.environment?.browserProfile).toBe('fresh-profile')

    // Malformed unknown key rejected by prepareBotEnvironmentUpdate, Web API, and crew tool.
    expect(prepareBotEnvironmentUpdate(undefined, { browserProfile: 'ok', bogusKey: 123 }).ok).toBe(false)
    await expect(
      web.handle('crew-update', { id: created.id, environment: { bogusKey: true } }),
    ).rejects.toThrow(/Invalid bot environment/)

    const toolRes = await crewTool.execute(
      { action: 'update', id: created.id, environment: { browserProfile: 'INVALID_UPPER' } },
      { cwd: dir, signal: new AbortController().signal, crew, crewEnvironmentOptions: () => opts },
    )
    expect(toolRes.isError).toBe(true)

    // /crew env accepts a brand-new valid profile name.
    const handlers = crewCommandHandlers(runtime)
    const updated = await handlers.updateCrewProfile!(created.id, { environment: { browserProfile: 'another-new' } })
    expect(updated.environment?.browserProfile).toBe('another-new')

    // /browser rejects overriding a bot-pinned profile.
    const session = await runtime.newSession({ gateway: 'web', chatId: 'pin-chat' }, undefined, { botId: created.id })
    const browserCmd = browserProfileCommand(runtime, session)
    const reply = await browserCmd('profile other-prof')
    expect(reply).toMatch(/pins browser profile "another-new"/)
  })

  it('requires confirmation to mutate bot environment and blocks it in Plan mode', async () => {
    expect(crewTool.asksWhen?.({ action: 'update', id: 'b1', environment: null })).toBe(true)
    expect(crewTool.requiresConfirmation?.({ action: 'update', id: 'b1', environment: null })).toBe(true)
    expect(crewTool.asksWhen?.({ action: 'create', name: 'B', environment: { model: 'x' } })).toBe(true)
    expect(crewTool.asksWhen?.({ action: 'list' })).toBe(false)

    const planPolicy = withPlan(new DefaultPermissionPolicy({ mode: 'yolo' }))
    const decision = await planPolicy.decide(crewTool, { action: 'update', id: 'b1', environment: null })
    expect(decision).toBe('deny')
    const listDecision = await planPolicy.decide(crewTool, { action: 'list' })
    expect(listDecision).toBe('allow')
  })

  it('allows updating unrelated fields when an untouched reference is stale, and rejects unavailable projects', () => {
    const current = {
      project: 'removed-project',
      skills: { mode: 'only' as const, names: ['uninstalled-skill'] },
      provider: 'openai',
      model: 'gpt-5',
    }
    const options = {
      projects: [{ id: 'broken-proj', error: 'folder does not exist' }, { id: 'ok-proj' }],
      skills: ['active-skill'],
      providers: [{ id: 'openai' }],
    }

    // Updating memory ignores stale untouched project/skills.
    const okMemory = prepareBotEnvironmentUpdate(current, { memory: 'private' }, options)
    expect(okMemory.ok).toBe(true)
    if (okMemory.ok) {
      expect(okMemory.value).toEqual({ ...current, memory: 'private' })
    }

    // Updating provider alone still succeeds when current already has a model.
    const okProvider = prepareBotEnvironmentUpdate(current, { provider: 'openai' }, options)
    expect(okProvider.ok).toBe(true)

    // Explicitly setting a project with an error fails with an unavailable message.
    const badProject = prepareBotEnvironmentUpdate(current, { project: 'broken-proj' }, options)
    expect(badProject.ok).toBe(false)
    if (!badProject.ok) {
      expect(badProject.error).toBe('Project "broken-proj" is unavailable: folder does not exist')
    }
  })
})
