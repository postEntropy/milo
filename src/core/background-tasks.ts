import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { errorMessage } from '../util/errors.js'
import { ensurePrivateDir, writePrivateFile } from '../util/fs.js'
import { logWarn } from '../util/log.js'
import { processIdentity, processIsGone } from '../util/process-identity.js'
import { backgroundTasksFile } from './config/paths.js'
import { validateTriggerForBot } from './bot-environment.js'
import { botMemoryModeSchema, filterPriorReports, formatPriorReports, type BotMemoryMode } from './crew.js'
import type { OutgoingMessage } from './outgoing.js'
import { runRoutineOnce, type Routine, type RoutineRunResult, type RoutineTarget } from './routines.js'
import type { AgentRuntime } from './runtime.js'

const PROCESS_INSTANCE_ID = randomUUID()
const PROCESS_IDENTITY = processIdentity(process.pid)
const MAX_BACKGROUND_TASKS = 100

function isDeadTaskPid(
  pid: number,
  instanceId: string | undefined,
  identity: string | undefined,
  forStartupRecover: boolean,
): boolean {
  if (forStartupRecover && instanceId && pid === process.pid && instanceId !== PROCESS_INSTANCE_ID) {
    return true
  }
  return processIsGone(pid, identity)
}

const targetSchema = z.union([
  z.object({ gateway: z.enum(['telegram', 'discord', 'web']), chatId: z.string().min(1) }),
  z.object({ gateway: z.literal('none') }),
])

const backgroundTaskSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1),
  prompt: z.string().trim().min(1),
  botId: z.string().optional(),
  googleAccount: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  allow: z.array(z.string()),
  allowedTools: z.array(z.string()).optional(),
  allowedSkills: z.array(z.string()).optional(),
  maxMemoryMode: botMemoryModeSchema.optional(),
  confineTo: z.string().optional(),
  target: targetSchema,
  project: z.string().optional(),
  originSessionId: z.string(),
  createdAt: z.number(),
  state: z.enum(['queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled']),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  sessionId: z.string().optional(),
  crewBotId: z.string().optional(),
  crewAssignmentId: z.string().optional(),
  report: z.string().optional(),
  failure: z.string().optional(),
  deliveryError: z.string().optional(),
  processId: z.number().int().positive().optional(),
  instanceId: z.string().optional(),
  processIdentity: z.string().optional(),
})

export type BackgroundTask = z.infer<typeof backgroundTaskSchema>

export interface NewBackgroundTask {
  name: string
  description: string
  prompt: string
  botId?: string
  googleAccount?: string
  model?: string
  provider?: string
  allow: string[]
  allowedTools?: string[]
  allowedSkills?: string[]
  maxMemoryMode?: BotMemoryMode
  confineTo?: string
  target: RoutineTarget
  project?: string
  originSessionId: string
  now?: number
}

/** Persistent queue and run log for one-off `task` invocations with `background: true`. */
export class BackgroundTaskStore {
  private tail: Promise<void> = Promise.resolve()
  private cached: { mtimeMs: number; size: number; data: BackgroundTask[] } | null = null

  constructor(private readonly file = backgroundTasksFile()) {}

  private readAll(bypassCache = false): BackgroundTask[] {
    let stat: { mtimeMs: number; size: number }
    try {
      stat = statSync(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cached = null
        return []
      }
      throw error
    }
    if (!bypassCache && this.cached && this.cached.mtimeMs === stat.mtimeMs && this.cached.size === stat.size) {
      return structuredClone(this.cached.data)
    }
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cached = null
        return []
      }
      throw error
    }
    try {
      const parsed = z.array(backgroundTaskSchema).parse(JSON.parse(raw))
      this.cached = { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed }
      return structuredClone(parsed)
    } catch (error) {
      throw new Error(`Could not read background subagents: ${errorMessage(error)}`)
    }
  }

  list(): BackgroundTask[] {
    return this.readAll()
  }

  get(id: string): BackgroundTask | undefined {
    return this.readAll().find((item) => item.id === id)
  }

  private async change<T>(fn: (items: BackgroundTask[]) => T): Promise<T> {
    const previous = this.tail
    let unlock!: () => void
    this.tail = new Promise<void>((resolve) => { unlock = resolve })
    await previous
    let release: (() => Promise<void>) | undefined
    try {
      ensurePrivateDir(dirname(this.file))
      release = await lockfile.lock(this.file, {
        realpath: false,
        stale: 10_000,
        retries: { retries: 15, factor: 1.5, minTimeout: 20, maxTimeout: 250, randomize: true },
        onCompromised: (error) => logWarn(`lost the lock on background tasks: ${errorMessage(error)}`),
      })
      const items = this.readAll(true)
      const result = fn(items)
      this.cached = null
      await writePrivateFile(this.file, `${JSON.stringify(items, null, 2)}\n`)
      return result
    } finally {
      try {
        await release?.()
      } finally {
        unlock()
      }
    }
  }

  async enqueue(input: NewBackgroundTask): Promise<BackgroundTask> {
    return this.change((items) => {
      const task = backgroundTaskSchema.parse({
        id: randomUUID(),
        name: input.name.trim(),
        description: input.description.trim(),
        prompt: input.prompt.trim(),
        ...(input.botId ? { botId: input.botId } : {}),
        ...(input.googleAccount ? { googleAccount: input.googleAccount } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        allow: [...input.allow],
        ...(input.allowedTools ? { allowedTools: [...input.allowedTools] } : {}),
        ...(input.allowedSkills ? { allowedSkills: [...input.allowedSkills] } : {}),
        ...(input.maxMemoryMode ? { maxMemoryMode: input.maxMemoryMode } : {}),
        ...(input.confineTo ? { confineTo: input.confineTo } : {}),
        target: input.target,
        ...(input.project ? { project: input.project } : {}),
        originSessionId: input.originSessionId,
        createdAt: input.now ?? Date.now(),
        state: 'queued',
      })
      items.push(task)
      if (items.length > MAX_BACKGROUND_TASKS) {
        const active = items.filter((entry) => entry.state === 'queued' || entry.state === 'running')
        const finished = items.filter((entry) => entry.state !== 'queued' && entry.state !== 'running')
        const keepFinished = Math.max(0, MAX_BACKGROUND_TASKS - active.length)
        const kept = new Set([...finished.slice(-keepFinished), ...active].map((entry) => entry.id))
        const retained = items.filter((entry) => kept.has(entry.id))
        items.splice(0, items.length, ...retained)
      }
      return structuredClone(task)
    })
  }

  /** Claims a queued background task while holding the cross-process lock. */
  async claim(id: string, now: number): Promise<BackgroundTask | null> {
    return this.change((items) => {
      const task = items.find((item) => item.id === id)
      if (task?.state !== 'queued') return null
      task.state = 'running'
      task.startedAt = now
      task.processId = process.pid
      task.instanceId = PROCESS_INSTANCE_ID
      task.processIdentity = PROCESS_IDENTITY
      return structuredClone(task)
    })
  }

  async attachCrew(id: string, crewBotId: string, crewAssignmentId: string): Promise<void> {
    await this.change((items) => {
      const task = items.find((item) => item.id === id)
      if (!task) return
      task.crewBotId = crewBotId
      task.crewAssignmentId = crewAssignmentId
    })
  }

  async cancel(id: string, now = Date.now()): Promise<BackgroundTask> {
    return this.change((items) => {
      const task = items.find((item) => item.id === id)
      if (!task) throw new Error('No background subagent has that id.')
      if (task.state === 'queued') {
        task.state = 'cancelled'
        task.finishedAt = now
      } else if (task.state === 'running') {
        task.state = 'cancelled'
      }
      return structuredClone(task)
    })
  }

  async finish(
    id: string,
    result: { sessionId?: string; report: string; failure?: string; cancelled?: boolean },
    now: number,
  ): Promise<BackgroundTask> {
    return this.change((items) => {
      const task = items.find((item) => item.id === id)
      if (!task || (task.state !== 'running' && task.state !== 'cancelled')) {
        throw new Error('The running background subagent was not found.')
      }
      task.finishedAt = now
      if (result.sessionId) task.sessionId = result.sessionId
      task.report = result.report
      if (result.failure) task.failure = result.failure
      task.state = result.cancelled || task.state === 'cancelled'
        ? 'cancelled'
        : result.failure
          ? 'failed'
          : 'completed'
      return structuredClone(task)
    })
  }

  async deliveryFailed(id: string, error: string): Promise<void> {
    await this.change((items) => {
      const task = items.find((item) => item.id === id)
      if (!task) throw new Error('The background subagent was not found.')
      task.deliveryError = error
    })
  }

  /** Marks abandoned background subagent runs from dead processes as interrupted. */
  async recover(now: number): Promise<void> {
    await this.change((items) => {
      for (const task of items) {
        if (task.state !== 'running' && !(task.state === 'cancelled' && task.finishedAt === undefined)) continue
        if (task.processId !== undefined && !isDeadTaskPid(task.processId, task.instanceId, task.processIdentity, true)) {
          continue
        }
        task.finishedAt = now
        if (task.state === 'running') {
          task.state = 'interrupted'
          task.failure = 'The process running this background subagent stopped before it finished.'
        }
      }
    })
  }
}

/** Runs queued background subagent tasks inside `milo serve` and delivers their reports. */
export class BackgroundTaskRunner {
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly running = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private ticking = false
  private tickPromise: Promise<void> | undefined
  private stopped = true

  constructor(private readonly options: {
    store: BackgroundTaskStore
    runtime: AgentRuntime
    deliver: (task: BackgroundTask, message: OutgoingMessage) => Promise<void>
    onChanged?: () => void
    log: (message: string) => void
    now?: () => number
  }) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async start(): Promise<void> {
    if (!this.stopped) return
    await this.options.store.recover(this.now())
    this.stopped = false
    await this.scheduleTick()
    if (this.stopped) return
    this.timer = setInterval(() => {
      void this.scheduleTick()
    }, 1000)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  kick(): void {
    if (!this.stopped) void this.scheduleTick()
  }

  async settle(): Promise<void> {
    if (this.tickPromise) await this.tickPromise
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  private scheduleTick(): Promise<void> {
    if (this.tickPromise) return this.tickPromise
    const pending = this.tick().finally(() => {
      if (this.tickPromise === pending) this.tickPromise = undefined
    })
    this.tickPromise = pending
    return pending
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.ticking) return
    this.ticking = true
    try {
      const now = this.now()
      for (const task of this.options.store.list()) {
        if (this.stopped) break
        if (task.state !== 'queued' || this.running.has(task.id)) continue
        const claimed = await this.options.store.claim(task.id, now)
        if (!claimed) continue
        if (this.stopped) {
          await this.options.store.finish(
            claimed.id,
            { report: '', failure: 'The runner stopped before starting this background subagent.' },
            this.now(),
          ).catch((error) => {
            this.options.log(`Could not record stop failure for background subagent ${claimed.id}: ${errorMessage(error)}`)
          })
          break
        }
        this.running.add(claimed.id)
        this.options.onChanged?.()
        const pending = this.fire(claimed)
          .catch((error) => this.options.log(`Background subagent ${claimed.id} failed: ${errorMessage(error)}`))
          .finally(() => {
            this.running.delete(claimed.id)
            this.options.onChanged?.()
          })
        this.pending.add(pending)
        void pending.finally(() => this.pending.delete(pending))
      }
    } catch (error) {
      this.options.log(`Could not schedule background subagents: ${errorMessage(error)}`)
    } finally {
      this.ticking = false
    }
  }

  private async fire(task: BackgroundTask): Promise<void> {
    if (this.stopped || task.state === 'cancelled') {
      await this.options.store.finish(
        task.id,
        { report: '', failure: 'The background subagent was cancelled before starting.' },
        this.now(),
      ).catch((error) => {
        this.options.log(`Could not record cancellation for background subagent ${task.id}: ${errorMessage(error)}`)
      })
      return
    }

    const crew = this.options.runtime.crew
    const bot = task.botId ? crew?.get(task.botId) : undefined
    const triggerCheck = validateTriggerForBot(
      bot,
      { allow: task.allow, project: task.project },
      {
        registry: this.options.runtime.registry,
        resolveProjectPath: (id) => this.options.runtime.resolveProjectPath(id),
      },
    )
    if (!triggerCheck.ok) {
      const failure = triggerCheck.error
      const completed = await this.options.store.finish(
        task.id,
        { report: '', failure },
        this.now(),
      ).catch((error) => {
        this.options.log(`Could not record validation failure for background subagent ${task.id}: ${errorMessage(error)}`)
        return undefined
      })
      if (completed && completed.state !== 'cancelled' && task.target.gateway !== 'none') {
        await this.options.deliver(completed, {
          text: `${task.name} failed: ${failure}`,
          routine: { name: task.name, at: this.now(), failed: true },
        }).catch((deliverError) => {
          const message = errorMessage(deliverError)
          this.options.log(`Could not deliver background subagent ${task.id}: ${message}`)
          void this.options.store.deliveryFailed(task.id, message).catch((recordError) => {
            this.options.log(`Could not record delivery failure for background subagent ${task.id}: ${errorMessage(recordError)}`)
          })
        })
      }
      return
    }
    let assignmentModel = task.model ?? bot?.environment?.model ?? this.options.runtime.model
    let assignmentProvider = task.provider ?? bot?.environment?.provider ?? this.options.runtime.provider.id
    let assignmentMemoryMode: BotMemoryMode = task.maxMemoryMode ?? bot?.environment?.memory ?? 'shared'
    if (typeof this.options.runtime.resolveBotRuntimeEnvironment === 'function') {
      const resolvedEnv = this.options.runtime.resolveBotRuntimeEnvironment({
        bot,
        overrides: {
          provider: task.provider,
          model: task.model,
          googleAccount: task.googleAccount,
          project: task.project,
        },
        confineTo: task.confineTo,
        allowedSkills: task.allowedSkills,
        maxMemoryMode: task.maxMemoryMode,
      })
      if (!resolvedEnv.ok) {
        const failure = resolvedEnv.error
        const completed = await this.options.store.finish(
          task.id,
          { report: '', failure },
          this.now(),
        ).catch((error) => {
          this.options.log(`Could not record environment failure for background subagent ${task.id}: ${errorMessage(error)}`)
          return undefined
        })
        if (completed && completed.state !== 'cancelled' && task.target.gateway !== 'none') {
          await this.options.deliver(completed, {
            text: `${task.name} failed: ${failure}`,
            routine: { name: task.name, at: this.now(), failed: true },
          }).catch((deliverError) => {
            const message = errorMessage(deliverError)
            this.options.log(`Could not deliver background subagent ${task.id}: ${message}`)
            void this.options.store.deliveryFailed(task.id, message).catch((recordError) => {
              this.options.log(`Could not record delivery failure for background subagent ${task.id}: ${errorMessage(recordError)}`)
            })
          })
        }
        return
      }
      assignmentModel = resolvedEnv.value.model
      assignmentProvider = resolvedEnv.value.provider.id
      assignmentMemoryMode = resolvedEnv.value.memory
    }
    const assignmentMemoryOwnerId = assignmentMemoryMode === 'private' ? task.botId : undefined
    let entry: Awaited<ReturnType<NonNullable<AgentRuntime['crew']>['start']>> | undefined
    if (crew) {
      try {
        entry = await crew.start({
          name: task.name,
          mission: task.prompt,
          model: assignmentModel,
          provider: assignmentProvider,
          sessionId: task.originSessionId,
          botId: task.botId,
          memoryMode: assignmentMemoryMode,
          ...(assignmentMemoryOwnerId ? { memoryOwnerId: assignmentMemoryOwnerId } : {}),
        })
        await this.options.store.attachCrew(task.id, entry.bot.id, entry.assignment.id).catch((error) => {
          this.options.log(`Could not attach Crew assignment for background subagent ${task.id}: ${errorMessage(error)}`)
        })
        this.options.onChanged?.()
      } catch (error) {
        const failure = errorMessage(error)
        const completed = await this.options.store.finish(
          task.id,
          { report: '', failure },
          this.now(),
        ).catch((finishError) => {
          this.options.log(`Could not record Crew start failure for background subagent ${task.id}: ${errorMessage(finishError)}`)
          return undefined
        })
        if (completed && completed.state !== 'cancelled' && task.target.gateway !== 'none') {
          await this.options.deliver(completed, {
            text: `${task.name} failed: ${failure}`,
            routine: { name: task.name, at: this.now(), failed: true },
          }).catch((deliverError) => {
            const message = errorMessage(deliverError)
            this.options.log(`Could not deliver background subagent ${task.id}: ${message}`)
            void this.options.store.deliveryFailed(task.id, message).catch((recordError) => {
              this.options.log(`Could not record delivery failure for background subagent ${task.id}: ${errorMessage(recordError)}`)
            })
          })
        }
        return
      }
    }

    const stop = new AbortController()
    let cancelled = false
    let monitorError: string | undefined
    const monitor = setInterval(() => {
      try {
        if (this.stopped) {
          stop.abort()
          return
        }
        const current = this.options.store.get(task.id)
        if (!current) {
          monitorError = 'The background subagent disappeared.'
          stop.abort()
          return
        }
        if (current.state === 'cancelled') {
          cancelled = true
          stop.abort()
          return
        }
        if (entry && crew) {
          const assignment = crew.get(entry.bot.id)?.assignments.find((item) => item.id === entry.assignment.id)
          if (assignment?.stopRequestedAt) {
            cancelled = true
            stop.abort()
          }
        }
      } catch (error) {
        monitorError = errorMessage(error)
        stop.abort()
      }
    }, 250)
    monitor.unref?.()

    const prior = entry && task.botId
      ? formatPriorReports(
          filterPriorReports(entry.bot.assignments.slice(0, -1), assignmentMemoryMode, assignmentMemoryOwnerId),
          'Previous reports from this bot:',
        )
      : ''
    const routine: Routine = {
      id: task.id,
      name: entry ? `${entry.bot.name} · ${task.description}` : task.name,
      prompt: prior ? `${task.prompt}\n\n${prior}` : task.prompt,
      when: { kind: 'every', minutes: 1 },
      target: task.target,
      allow: task.allow,
      enabled: true,
      createdAt: task.createdAt,
    }

    let result: RoutineRunResult
    try {
      result = await runRoutineOnce(this.options.runtime, routine, {
        signal: stop.signal,
        project: task.project,
        strictGrants: true,
        strictProject: Boolean(task.project),
        allowedTools: task.allowedTools,
        allowedSkills: task.allowedSkills,
        maxMemoryMode: task.maxMemoryMode,
        confineTo: task.confineTo,
        botId: entry?.bot.id,
        googleAccount: task.googleAccount,
        model: task.model,
        provider: task.provider,
        scopeChatId: `bg-task:${task.id}`,
      })
    } catch (error) {
      result = { answer: '', failure: errorMessage(error), files: [] }
    } finally {
      clearInterval(monitor)
    }

    if (monitorError) result.failure = `Could not monitor the background subagent: ${monitorError}`

    if (entry && crew) {
      const crewState = cancelled || stop.signal.aborted
        ? 'interrupted'
        : result.failure
          ? 'failed'
          : 'completed'
      const crewReport = result.failure ?? (result.answer || 'Background subagent completed.')
      await crew.finish(entry.bot.id, entry.assignment.id, crewState, crewReport).catch((error) => {
        this.options.log(`Could not record Crew completion for background subagent ${task.id}: ${errorMessage(error)}`)
      })
      this.options.onChanged?.()
    }

    let completed: BackgroundTask
    try {
      completed = await this.options.store.finish(
        task.id,
        {
          sessionId: result.id,
          report: result.answer,
          failure: cancelled ? undefined : result.failure ?? undefined,
          cancelled,
        },
        this.now(),
      )
    } catch (error) {
      this.options.log(`Could not record background subagent ${task.id}: ${errorMessage(error)}`)
      return
    }

    if (cancelled || completed.state === 'cancelled' || task.target.gateway === 'none') return
    const text = result.failure ? `${task.name} failed: ${result.failure}` : result.answer
    const files = result.failure ? [] : result.files
    if (!text && files.length === 0) return

    try {
      await this.options.deliver(completed, {
        ...(text ? { text } : {}),
        ...(files.length > 0 ? { files } : {}),
        routine: { name: task.name, at: this.now(), ...(result.failure ? { failed: true } : {}) },
      })
    } catch (error) {
      const message = errorMessage(error)
      this.options.log(`Could not deliver background subagent ${task.id}: ${message}`)
      await this.options.store.deliveryFailed(task.id, message).catch((recordError) => {
        this.options.log(`Could not record delivery failure: ${errorMessage(recordError)}`)
      })
    }
  }
}
