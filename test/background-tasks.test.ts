import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAgent } from '../src/core/agent/loop.js'
import { BackgroundTaskRunner, BackgroundTaskStore } from '../src/core/background-tasks.js'
import { CrewStore } from '../src/core/crew.js'
import type { Memory } from '../src/core/memory/index.js'
import type { OutgoingMessage } from '../src/core/outgoing.js'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import { ROUTINE_GATEWAY } from '../src/core/routines.js'
import { AgentRuntime } from '../src/core/runtime.js'
import { MemoryRecapStore, MemorySessionStore } from '../src/core/sessions/index.js'
import { createToolRegistry } from '../src/core/tools/index.js'
import {
  actsOnSomething,
  approvalKey,
  DefaultPermissionPolicy,
  summarizeToolCall,
} from '../src/core/tools/permission.js'
import { taskTool } from '../src/core/tools/task.js'

const dirs: string[] = []

function setupDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-bg-tasks-'))
  dirs.push(dir)
  return dir
}

const noopMemory: Memory = {
  async remember() {},
  async recall() { return [] },
  async list() { return [] },
  async forget() { return false },
  async update() { return { ok: true } },
  async prune() { return { dropped: 0, folded: 0 } },
}

function scriptedProvider(steps: Array<(req: ChatRequest) => AsyncIterable<StreamEvent>>): Provider {
  let index = 0
  return {
    id: 'test-provider',
    stream(req) {
      const fn = steps[index++]
      if (!fn) throw new Error(`Unexpected provider call #${index}`)
      return fn(req)
    },
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('BackgroundTaskStore', () => {
  it('enqueues, claims atomically, finishes, cancels, caps retention, and persists across reloads', async () => {
    const dir = setupDir()
    const file = path.join(dir, 'background-tasks.json')
    const store = new BackgroundTaskStore(file)

    const queued = await store.enqueue({
      name: 'Audit logs',
      description: 'Audit logs',
      prompt: 'Inspect recent errors in logs.',
      allow: ['read_file'],
      target: { gateway: 'web', chatId: 'main' },
      originSessionId: 's-1',
      now: 1000,
    })
    expect(queued.state).toBe('queued')

    const firstClaim = await store.claim(queued.id, 1100)
    const secondClaim = await store.claim(queued.id, 1101)
    expect(firstClaim?.state).toBe('running')
    expect(secondClaim).toBeNull()

    const finished = await store.finish(queued.id, {
      sessionId: 'bg-session-1',
      report: 'No critical errors.',
    }, 1200)
    expect(finished.state).toBe('completed')
    expect(finished.sessionId).toBe('bg-session-1')

    await store.deliveryFailed(queued.id, 'gateway offline')
    expect(store.get(queued.id)?.deliveryError).toBe('gateway offline')

    const toCancel = await store.enqueue({
      name: 'Queued task',
      description: 'Queued task',
      prompt: 'Do work',
      allow: [],
      target: { gateway: 'none' },
      originSessionId: 's-1',
      now: 1300,
    })
    const cancelled = await store.cancel(toCancel.id, 1350)
    expect(cancelled.state).toBe('cancelled')
    expect(cancelled.finishedAt).toBe(1350)

    // Retention cap (> 100) keeps active tasks and trims oldest finished ones.
    for (let i = 0; i < 105; i += 1) {
      const item = await store.enqueue({
        name: `Done ${i}`,
        description: `Done ${i}`,
        prompt: 'Check',
        allow: [],
        target: { gateway: 'none' },
        originSessionId: 's-1',
        now: 2000 + i,
      })
      await store.claim(item.id, 2100 + i)
      await store.finish(item.id, { report: 'ok' }, 2200 + i)
    }
    const active = await store.enqueue({
      name: 'Active task',
      description: 'Active task',
      prompt: 'Stay queued',
      allow: [],
      target: { gateway: 'none' },
      originSessionId: 's-1',
      now: 9000,
    })

    const reloaded = new BackgroundTaskStore(file)
    expect(reloaded.list().length).toBe(100)
    expect(reloaded.get(active.id)?.state).toBe('queued')
  })

  it('marks abandoned running tasks from dead processes as interrupted on recover', async () => {
    const dir = setupDir()
    const file = path.join(dir, 'background-tasks.json')
    writeFileSync(file, JSON.stringify([
      {
        id: 'dead-task',
        name: 'Stale run',
        description: 'Stale run',
        prompt: 'Check',
        allow: [],
        target: { gateway: 'none' },
        originSessionId: 's-1',
        createdAt: 100,
        state: 'running',
        startedAt: 110,
        processId: 99999999,
      },
    ]))

    const store = new BackgroundTaskStore(file)
    await store.recover(500)
    const recovered = store.get('dead-task')
    expect(recovered?.state).toBe('interrupted')
    expect(recovered?.finishedAt).toBe(500)
    expect(recovered?.failure).toContain('stopped before it finished')
  })
})

describe('BackgroundTaskRunner', () => {
  it('runs queued tasks with strict grants, records Crew assignment, delivers report, and records delivery failures', async () => {
    const dir = setupDir()
    const store = new BackgroundTaskStore(path.join(dir, 'background-tasks.json'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const bot = await crew.create({ name: 'Analyst', handle: 'analyst' })

    const newSessionCalls: Array<{
      title?: string
      botId?: string
      model?: string
      provider?: string
      grantedTools?: string[]
      strictGrants?: boolean
      project?: string
    }> = []

    const runtime = {
      crew,
      model: 'default-model',
      provider: { id: 'default-provider' },
      resolveProjectPath: () => undefined,
      async listRuns() { return [] },
      async newSession(_scope: unknown, title?: string, opts?: {
        botId?: string
        model?: string
        provider?: string
        grantedTools?: string[]
        strictGrants?: boolean
        project?: string
      }) {
        newSessionCalls.push({
          title,
          botId: opts?.botId,
          model: opts?.model,
          provider: opts?.provider,
          grantedTools: opts?.grantedTools,
          strictGrants: opts?.strictGrants,
          project: opts?.project,
        })
        return {
          id: 'session-bg-1',
          async *send() {
            yield { type: 'text-delta' as const, delta: 'Final background report' }
          },
          takeOutgoing: () => [],
          async appendNotice() {},
        }
      },
    }

    const delivered: Array<{ taskId: string; message: OutgoingMessage }> = []
    const runner = new BackgroundTaskRunner({
      store,
      runtime: runtime as unknown as AgentRuntime,
      deliver: async (task, message) => {
        delivered.push({ taskId: task.id, message })
        if (task.name === 'Fail delivery') {
          throw new Error('telegram unreachable')
        }
      },
      log: () => {},
      now: () => 5000,
    })

    const task1 = await store.enqueue({
      name: 'Review repo',
      description: 'Review repo',
      prompt: 'Summarize recent commits.',
      botId: bot.id,
      model: 'custom-model',
      provider: 'custom-provider',
      allow: ['git'],
      target: { gateway: 'web', chatId: 'main' },
      project: 'proj-1',
      originSessionId: 's-1',
    })

    await runner.start()
    await runner.settle()
    runner.stop()

    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0]).toMatchObject({
      botId: bot.id,
      model: 'custom-model',
      provider: 'custom-provider',
      grantedTools: ['git'],
      strictGrants: true,
      project: 'proj-1',
    })

    const done1 = store.get(task1.id)
    expect(done1?.state).toBe('completed')
    expect(done1?.report).toBe('Final background report')
    expect(done1?.crewBotId).toBe(bot.id)
    expect(crew.get(bot.id)?.assignments.at(-1)?.state).toBe('completed')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.message.text).toBe('Final background report')

    const task2 = await store.enqueue({
      name: 'Fail delivery',
      description: 'Fail delivery',
      prompt: 'Check status',
      allow: [],
      target: { gateway: 'telegram', chatId: '123' },
      originSessionId: 's-1',
    })
    await runner.start()
    await runner.settle()
    runner.stop()

    expect(store.get(task2.id)?.deliveryError).toBe('telegram unreachable')
  })

  it('cancels a running background task when crew.stop sets stopRequestedAt', async () => {
    const dir = setupDir()
    const store = new BackgroundTaskStore(path.join(dir, 'background-tasks.json'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const bot = await crew.create({ name: 'Worker', handle: 'worker' })

    const runtime = {
      crew,
      model: 'm',
      provider: { id: 'p' },
      resolveProjectPath: () => undefined,
      async listRuns() { return [] },
      async newSession() {
        return {
          id: 'session-bg-stop',
          async *send(_prompt: string, opts?: { signal?: AbortSignal }) {
            await new Promise<void>((resolve) => {
              if (opts?.signal?.aborted) { resolve(); return }
              opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
          },
          takeOutgoing: () => [],
          async appendNotice() {},
        }
      },
    }

    const delivered: OutgoingMessage[] = []
    const runner = new BackgroundTaskRunner({
      store,
      runtime: runtime as unknown as AgentRuntime,
      deliver: async (_task, message) => { delivered.push(message) },
      log: () => {},
    })

    const task = await store.enqueue({
      name: 'Long task',
      description: 'Long task',
      prompt: 'Wait for stop',
      botId: bot.id,
      allow: [],
      target: { gateway: 'web', chatId: 'main' },
      originSessionId: 's-1',
    })

    await runner.start()
    // Wait until Crew assignment is running, then stop the bot.
    for (let i = 0; i < 40; i += 1) {
      if (crew.get(bot.id)?.assignments.some((a) => a.state === 'running')) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await crew.stop(bot.id)

    await runner.settle()
    runner.stop()

    expect(store.get(task.id)?.state).toBe('cancelled')
    expect(crew.get(bot.id)?.assignments.at(-1)?.state).toBe('interrupted')
    expect(delivered).toHaveLength(0)
  })
})

describe('taskTool background permissions and validation', () => {
  it('checks actsOnSomething, approvalKey, summarizeToolCall, schema, and runAgent confirmation gating', async () => {
    expect(actsOnSomething(taskTool, { description: 'Read', prompt: 'Inspect' })).toBe(false)
    expect(actsOnSomething(taskTool, { description: 'Read', prompt: 'Inspect', background: true })).toBe(false)
    expect(actsOnSomething(taskTool, {
      description: 'Edit',
      prompt: 'Edit file',
      background: true,
      allow: ['write_file'],
    })).toBe(true)

    expect(approvalKey('task', { background: true, allow: ['write_file'] }, '/tmp')).toBeNull()

    const summary = summarizeToolCall({
      name: 'Repo cleanup',
      description: 'Cleanup',
      prompt: 'Remove unused files',
      background: true,
      allow: ['write_file'],
      __botName: 'Tidy',
      __destination: 'web:main',
      __folder: '/repo',
    }, 'task')
    expect(summary).toContain('Run background subagent: Repo cleanup (bot: Tidy)')
    expect(summary).toContain('Task: Remove unused files')
    expect(summary).toContain('Unattended tools: write_file')
    expect(summary).toContain('Destination: web:main')
    expect(summary).toContain('Folder: /repo')

    expect(taskTool.schema.safeParse({
      description: 'Sync',
      prompt: 'Run',
      allow: ['write_file'],
    }).success).toBe(false)

    const registry = createToolRegistry({})
    const prompts: string[] = []
    let taskCalled = false
    let answer = ''
    for await (const event of runAgent({
      provider: scriptedProvider([
        async function* () {
          yield {
            type: 'tool-call',
            id: 'c1',
            name: 'task',
            args: {
              description: 'Patch code',
              prompt: 'Apply fix',
              background: true,
              allow: ['write_file'],
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
        async function* () {
          yield { type: 'text', delta: 'Queued.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      model: 'm',
      system: 'sys',
      tools: registry.specs(),
      registry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'do it in background' }] }],
      permission: {
        policy: new DefaultPermissionPolicy({ mode: 'ask', cwd: '/tmp' }),
        ask: async (request) => {
          prompts.push(request.summary)
          return { allowed: false }
        },
      },
      context: {
        cwd: '/tmp',
        signal: new AbortController().signal,
        availableTools: registry.specs().map((t) => t.name),
        task: async () => {
          taskCalled = true
          return { content: 'ok' }
        },
      },
    })) {
      if (event.type === 'text-delta') answer += event.delta
    }
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Run background subagent: Patch code')
    expect(taskCalled).toBe(false)
    expect(answer).toBe('Queued.')

    // Unknown tool in allow fails without asking confirmation.
    const noPromptCalls: string[] = []
    let toolOutput = ''
    for await (const _event of runAgent({
      provider: scriptedProvider([
        async function* () {
          yield {
            type: 'tool-call',
            id: 'c2',
            name: 'task',
            args: {
              description: 'Bad allow',
              prompt: 'Run',
              background: true,
              allow: ['nonexistent_tool'],
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
        async function* (req) {
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          toolOutput = toolMsg?.content[0]?.type === 'tool-result' ? toolMsg.content[0].content : ''
          yield { type: 'text', delta: 'Done' }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      model: 'm',
      system: 'sys',
      tools: registry.specs(),
      registry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'bad' }] }],
      permission: {
        policy: new DefaultPermissionPolicy({ mode: 'ask', cwd: '/tmp' }),
        ask: async (request) => {
          noPromptCalls.push(request.summary)
          return { allowed: true }
        },
      },
      context: {
        cwd: '/tmp',
        signal: new AbortController().signal,
        availableTools: registry.specs().map((t) => t.name),
        task: async () => ({ content: 'Unknown tools: nonexistent_tool', isError: true }),
      },
    })) {
      // drain
    }
    expect(noPromptCalls).toHaveLength(0)
    expect(toolOutput).toContain('Unknown tools: nonexistent_tool')
  })
})

describe('Session background task integration', () => {
  it('enqueues background task, triggers kick callback, and rejects in Plan mode or ROUTINE_GATEWAY', async () => {
    const dir = setupDir()
    const backgroundTasks = new BackgroundTaskStore(path.join(dir, 'background-tasks.json'))
    const crew = new CrewStore(path.join(dir, 'crew.json'))
    const registry = createToolRegistry({})
    let kicked = 0

    const runtime = new AgentRuntime({
      provider: scriptedProvider([
        async function* () {
          yield {
            type: 'tool-call',
            id: 'bg-1',
            name: 'task',
            args: {
              name: 'Async scan',
              description: 'Async scan',
              prompt: 'Scan repository',
              background: true,
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
        async function* () {
          yield { type: 'text', delta: 'Started in background.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      model: 'm',
      system: 'sys',
      registry,
      memory: noopMemory,
      cwd: dir,
      store: new MemorySessionStore(),
      recaps: new MemoryRecapStore(),
      crew,
      backgroundTasks,
    })
    runtime.setKickBackgroundTasks(() => { kicked += 1 })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'main' })
    let finalAnswer = ''
    for await (const event of session.send('Run async scan')) {
      if (event.type === 'text-delta') finalAnswer += event.delta
    }

    expect(finalAnswer).toBe('Started in background.')
    expect(kicked).toBe(1)
    const tasks = backgroundTasks.list()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      name: 'Async scan',
      state: 'queued',
      target: { gateway: 'web', chatId: 'main' },
      originSessionId: session.id,
    })

    // Plan mode rejects background tasks.
    const planRuntime = new AgentRuntime({
      provider: scriptedProvider([
        async function* () {
          yield {
            type: 'tool-call',
            id: 'bg-plan',
            name: 'task',
            args: { description: 'Plan bg', prompt: 'Do it', background: true },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
        async function* (req) {
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          const content = toolMsg?.content[0]?.type === 'tool-result' ? toolMsg.content[0].content : ''
          yield { type: 'text', delta: content }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      model: 'm',
      system: 'sys',
      registry,
      memory: noopMemory,
      cwd: dir,
      store: new MemorySessionStore(),
      recaps: new MemoryRecapStore(),
      crew,
      backgroundTasks,
    })
    const planSession = await planRuntime.newSession({ gateway: 'web', chatId: 'plan' })
    planSession.setPlan(true)
    let planAnswer = ''
    for await (const event of planSession.send('Try bg')) {
      if (event.type === 'text-delta') planAnswer += event.delta
    }
    expect(planAnswer).toContain('Plan mode')

    // ROUTINE_GATEWAY rejects background tasks.
    const routineRuntime = new AgentRuntime({
      provider: scriptedProvider([
        async function* () {
          yield {
            type: 'tool-call',
            id: 'bg-routine',
            name: 'task',
            args: { description: 'Nested bg', prompt: 'Do it', background: true },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
        async function* (req) {
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          const content = toolMsg?.content[0]?.type === 'tool-result' ? toolMsg.content[0].content : ''
          yield { type: 'text', delta: content }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      model: 'm',
      system: 'sys',
      registry,
      memory: noopMemory,
      cwd: dir,
      store: new MemorySessionStore(),
      recaps: new MemoryRecapStore(),
      crew,
      backgroundTasks,
    })
    const routineSession = await routineRuntime.newSession({ gateway: ROUTINE_GATEWAY, chatId: 'r-1' })
    let routineAnswer = ''
    for await (const event of routineSession.send('Try nested bg')) {
      if (event.type === 'text-delta') routineAnswer += event.delta
    }
    expect(routineAnswer).toContain('unattended run')
  })
})
