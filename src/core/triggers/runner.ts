import { errorMessage } from '../../util/errors.js'
import { validateTriggerForBot, validateTriggerSensorForBot } from '../bot-environment.js'
import { filterPriorReports, formatPriorReports, type BotMemoryMode, type CrewBot } from '../crew.js'
import { resolveMailTokenSource, type TokenSource } from '../google/access.js'
import type { McpServers } from '../mcp/servers.js'
import type { OutgoingMessage } from '../outgoing.js'
import { runRoutineOnce, type Routine, type RoutineRunResult } from '../routines.js'
import type { AgentRuntime } from '../runtime.js'
import { formatTriggerPrompt } from './format.js'
import {
  normalizeWebhookEvent,
  probeCommand,
  probeMail,
  probeMcp,
  testTriggerSource as runSourceProbe,
  type SensorOutcome,
} from './sensors.js'
import { computeNextCheckAt, type TriggerStore } from './store.js'
import {
  TRIGGER_CIRCUIT_BREAKER_THRESHOLD,
  type BotTrigger,
  type NewTriggerSource,
  type TriggerEvent,
  type TriggerRun,
  type TriggerSource,
} from './types.js'

export type WebhookResult =
  | { ok: true; accepted: true; duplicate: false; runId: string }
  | { ok: true; accepted: false; duplicate: true }
  | { ok: false; status: number; error: string }

export interface TriggerRunnerOptions {
  store: TriggerStore
  runtime: AgentRuntime
  cwd: string
  getGoogleTokens?: TokenSource
  getGoogleTokensFor?: (account?: string) => TokenSource | undefined
  mcp?: Pick<McpServers, 'isReadOnlyTool' | 'callReadOnlyTool'> | null
  deliver: (trigger: BotTrigger, bot: CrewBot | undefined, message: OutgoingMessage) => Promise<void>
  onChanged?: () => void
  log: (message: string) => void
  now?: () => number
  pollIntervalMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 5_000
const DEFAULT_MAX_EVENTS = 10

export class TriggerRunner {
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly running = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private ticking = false
  private tickPromise: Promise<void> | undefined
  private stopped = true

  constructor(private readonly options: TriggerRunnerOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async start(): Promise<void> {
    if (!this.stopped) return
    await this.options.store.recover(this.now())
    this.stopped = false
    await this.scheduleTick()
    if (this.stopped) return
    const intervalMs = this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.timer = setInterval(() => {
      void this.scheduleTick()
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const controller of this.controllers.values()) controller.abort()
  }

  async settle(): Promise<void> {
    if (this.tickPromise) await this.tickPromise
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  async testSource(
    source: TriggerSource | NewTriggerSource,
    options?: { cwd?: string; maxEvents?: number; signal?: AbortSignal; account?: string },
  ): Promise<SensorOutcome> {
    return runSourceProbe(source, {
      cwd: options?.cwd || this.options.cwd,
      signal: options?.signal,
      maxEvents: options?.maxEvents,
      account: options?.account,
      getGoogleTokens: this.options.getGoogleTokens,
      getGoogleTokensFor: this.options.getGoogleTokensFor,
      mcp: this.options.mcp,
      now: this.now(),
    })
  }

  async handleWebhook(
    triggerId: string,
    presentedSecret: string,
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookResult> {
    if (this.stopped) return { ok: false, status: 503, error: 'Trigger runner is stopped.' }
    const trigger = this.options.store.get(triggerId)
    if (!trigger) {
      return { ok: false, status: 404, error: 'No webhook trigger has that id.' }
    }
    if (trigger.source.kind !== 'webhook') {
      return { ok: false, status: 404, error: 'No webhook trigger has that id.' }
    }
    if (!this.options.store.verifyWebhookSecret(triggerId, presentedSecret)) {
      return { ok: false, status: 401, error: 'Unauthorized webhook secret.' }
    }
    if (!trigger.enabled) {
      return { ok: false, status: 409, error: 'This trigger is paused.' }
    }
    if (this.running.has(trigger.id)) {
      return { ok: false, status: 409, error: 'This trigger is already running.' }
    }

    const now = this.now()
    const event = normalizeWebhookEvent(trigger.source, body, headers, now)
    const claimed = await this.options.store.claimRun(trigger.id, {
      eventKey: event.key,
      eventSummary: event.summary,
      now,
      deduplicate: true,
      requireEnabled: true,
    })
    if (!claimed) {
      return { ok: false, status: 409, error: 'Trigger could not be claimed right now.' }
    }
    if ('duplicate' in claimed) {
      return { ok: true, accepted: false, duplicate: true }
    }

    this.launchRun(claimed.trigger, claimed.run, [event])
    return { ok: true, accepted: true, duplicate: false, runId: claimed.run.id }
  }

  async fireNow(
    triggerId: string,
    sampleEvent?: { summary?: string; payload?: unknown },
  ): Promise<{ ok: true; runId: string; sessionId?: string; answer: string } | { ok: false; error: string }> {
    const trigger = this.options.store.get(triggerId)
    if (!trigger) return { ok: false, error: 'No trigger has that id.' }
    if (this.running.has(trigger.id)) {
      return { ok: false, error: 'This trigger is already running.' }
    }
    const now = this.now()
    const event: TriggerEvent = {
      key: `manual:${now}`,
      occurredAt: now,
      summary: sampleEvent?.summary?.trim() || `Manual run: ${trigger.name}`,
      payload: sampleEvent?.payload ?? { manual: true, triggeredAt: new Date(now).toISOString() },
    }
    const claimed = await this.options.store.claimRun(trigger.id, {
      eventKey: event.key,
      eventSummary: event.summary,
      now,
      deduplicate: false,
      requireEnabled: false,
    })
    if (!claimed || 'duplicate' in claimed) {
      return { ok: false, error: 'Could not claim trigger run.' }
    }
    const outcome = await this.runAndTrack(claimed.trigger, claimed.run, [event])
    if (outcome.failure) {
      return { ok: false, error: outcome.failure }
    }
    return { ok: true, runId: claimed.run.id, sessionId: outcome.id, answer: outcome.answer }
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
      for (const trigger of this.options.store.list()) {
        if (this.stopped) break
        if (!trigger.enabled || trigger.source.kind === 'webhook') continue
        if (this.running.has(trigger.id)) continue
        if ((trigger.state.nextCheckAt ?? 0) > now) continue
        if (trigger.runs.some((run) => run.result === 'running')) continue

        this.running.add(trigger.id)
        const pending = this.pollAndExecute(trigger, now)
          .catch((error) => {
            this.options.log(`Trigger ${trigger.id} failed: ${errorMessage(error)}`)
          })
          .finally(() => {
            this.running.delete(trigger.id)
            this.options.onChanged?.()
          })
        this.pending.add(pending)
        void pending.finally(() => this.pending.delete(pending))
      }
    } catch (error) {
      this.options.log(`Could not poll bot triggers: ${errorMessage(error)}`)
    } finally {
      this.ticking = false
    }
  }

  private launchRun(trigger: BotTrigger, run: TriggerRun, events: TriggerEvent[]): void {
    this.running.add(trigger.id)
    this.options.onChanged?.()
    const pending = this.executeRun(trigger, run, events)
      .then(() => undefined)
      .catch((error) => {
        this.options.log(`Trigger ${trigger.id} execution failed: ${errorMessage(error)}`)
      })
      .finally(() => {
        this.running.delete(trigger.id)
        this.options.onChanged?.()
      })
    this.pending.add(pending)
    void pending.finally(() => this.pending.delete(pending))
  }

  private async runAndTrack(trigger: BotTrigger, run: TriggerRun, events: TriggerEvent[]): Promise<RoutineRunResult> {
    this.running.add(trigger.id)
    this.options.onChanged?.()
    try {
      return await this.executeRun(trigger, run, events)
    } finally {
      this.running.delete(trigger.id)
      this.options.onChanged?.()
    }
  }

  private async pollAndExecute(trigger: BotTrigger, now: number): Promise<void> {
    const controller = new AbortController()
    this.controllers.set(trigger.id, controller)
    try {
      const nextCheckAt = computeNextCheckAt(trigger.source, now)
      const maxEvents = trigger.maxEventsPerTick ?? DEFAULT_MAX_EVENTS
      const bot = this.options.runtime.crew?.get(trigger.botId)
      if (this.options.runtime.crew && !bot) {
        await this.recordSensorError(trigger, 'The Crew bot owning this trigger no longer exists.', now, nextCheckAt)
        return
      }
      let outcome: SensorOutcome

      if (trigger.source.kind === 'schedule') {
        outcome = {
          ok: true,
          events: [{
            key: `schedule:${now}`,
            occurredAt: now,
            summary: `Scheduled run (${new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
            payload: { scheduledAt: new Date(now).toISOString() },
          }],
        }
      } else if (trigger.source.kind === 'mail') {
        const sensorCheck = validateTriggerSensorForBot(bot, trigger.source, {
          project: trigger.project,
          resolveProjectPath: (id) => this.options.runtime.resolveProjectPath(id),
          registry: this.options.runtime.registry,
          googleEnabled: this.options.runtime.googleEnabled,
          resolveGoogleAccount: (name) => this.options.runtime.resolveGoogleAccount(name),
        })
        if (!sensorCheck.ok) {
          await this.recordSensorError(trigger, sensorCheck.error, now, nextCheckAt)
          return
        }
        const effectiveAccount = sensorCheck.value.googleAccount
        const getTokens = resolveMailTokenSource(effectiveAccount, this.options)
        outcome = await probeMail(
          effectiveAccount !== undefined ? { ...trigger.source, account: effectiveAccount } : trigger.source,
          trigger.state,
          {
            getTokens,
            signal: controller.signal,
            maxEvents,
            now,
          },
        )
      } else if (trigger.source.kind === 'command') {
        const sensorCheck = validateTriggerSensorForBot(bot, trigger.source, {
          project: trigger.project,
          resolveProjectPath: (id) => this.options.runtime.resolveProjectPath(id),
          registry: this.options.runtime.registry,
        })
        if (!sensorCheck.ok) {
          await this.recordSensorError(trigger, sensorCheck.error, now, nextCheckAt)
          return
        }
        const resolvedSource = sensorCheck.value.cwd
          ? { ...trigger.source, cwd: sensorCheck.value.cwd }
          : trigger.source
        outcome = await probeCommand(resolvedSource, {
          cwd: sensorCheck.value.cwd ?? this.options.cwd,
          signal: controller.signal,
          maxEvents,
          now,
        })
      } else if (trigger.source.kind === 'mcp') {
        const sensorCheck = validateTriggerSensorForBot(bot, trigger.source, {
          project: trigger.project,
          resolveProjectPath: (id) => this.options.runtime.resolveProjectPath(id),
          registry: this.options.runtime.registry,
        })
        if (!sensorCheck.ok) {
          await this.recordSensorError(trigger, sensorCheck.error, now, nextCheckAt)
          return
        }
        outcome = await probeMcp(trigger.source, {
          mcp: this.options.mcp,
          signal: controller.signal,
          maxEvents,
          now,
        })
      } else {
        return
      }

      if (this.stopped || controller.signal.aborted) return

      if (!outcome.ok) {
        await this.recordSensorError(trigger, outcome.error, now, nextCheckAt)
        return
      }

      const seen = new Set(trigger.state.seenKeys)
      const unseen = (trigger.source.kind === 'schedule'
        ? outcome.events
        : outcome.events.filter((event) => !seen.has(event.key))).slice(0, maxEvents)

      await this.options.store.recordPollResult(trigger.id, {
        checkedAt: now,
        nextCheckAt,
        ...(outcome.nextWatermark !== undefined ? { watermark: outcome.nextWatermark } : {}),
      })
      this.options.onChanged?.()

      if (unseen.length === 0) return

      if (trigger.mode === 'digest' || unseen.length === 1) {
        const primary = unseen[0]!
        const summary = unseen.length === 1
          ? primary.summary
          : `${unseen.length} events (latest: ${unseen.at(-1)!.summary})`
        const claimed = await this.options.store.claimRun(trigger.id, {
          eventKey: primary.key,
          eventSummary: summary,
          eventCount: unseen.length,
          seenKeysToAdd: unseen.map((event) => event.key),
          now: this.now(),
          deduplicate: trigger.source.kind !== 'schedule',
          requireEnabled: true,
        })
        if (!claimed || 'duplicate' in claimed) return
        this.options.onChanged?.()
        await this.executeRun(claimed.trigger, claimed.run, unseen)
        return
      }

      for (const event of unseen) {
        if (this.stopped || controller.signal.aborted) break
        const latest = this.options.store.get(trigger.id)
        if (!latest?.enabled) break
        const claimed = await this.options.store.claimRun(trigger.id, {
          eventKey: event.key,
          eventSummary: event.summary,
          now: this.now(),
          deduplicate: true,
          requireEnabled: true,
        })
        if (!claimed || 'duplicate' in claimed) continue
        this.options.onChanged?.()
        await this.executeRun(claimed.trigger, claimed.run, [event])
      }
    } finally {
      this.controllers.delete(trigger.id)
    }
  }

  private async recordSensorError(
    trigger: BotTrigger,
    error: string,
    now: number,
    nextCheckAt?: number,
  ): Promise<void> {
    const nextCount = trigger.state.consecutiveErrors + 1
    const pauseReason = nextCount >= TRIGGER_CIRCUIT_BREAKER_THRESHOLD
      ? `Paused automatically after ${nextCount} consecutive errors: ${error}`
      : undefined
    const shouldNotify =
      Boolean(pauseReason) ||
      trigger.state.errorNotifiedAt === undefined ||
      now - trigger.state.errorNotifiedAt >= 60 * 60_000

    await this.options.store.recordPollResult(trigger.id, {
      checkedAt: now,
      ...(pauseReason ? {} : { nextCheckAt }),
      error,
      ...(pauseReason ? { autoPausedReason: pauseReason } : {}),
      ...(shouldNotify ? { errorNotifiedAt: now } : {}),
    })
    this.options.onChanged?.()
    this.options.log(`Trigger ${trigger.name} (${trigger.id}) check failed: ${error}`)

    if (shouldNotify && trigger.target.gateway !== 'none') {
      const bot = this.options.runtime.crew?.get(trigger.botId)
      const label = bot ? `${bot.name} · ${trigger.name}` : trigger.name
      const body = pauseReason ?? error
      await this.options.deliver(trigger, bot, {
        text: body,
        routine: { name: label, at: now, failed: true },
      }).catch((deliverError) => {
        this.options.log(`Could not deliver trigger error for ${trigger.id}: ${errorMessage(deliverError)}`)
      })
    }
  }

  private async executeRun(
    trigger: BotTrigger,
    run: TriggerRun,
    events: TriggerEvent[],
  ): Promise<RoutineRunResult> {
    const bot = this.options.runtime.crew?.get(trigger.botId)
    if (!bot) {
      const failure = 'The Crew bot owning this trigger no longer exists.'
      await this.options.store.finishRun(trigger.id, run.id, {
        result: 'failed',
        failure,
        now: this.now(),
      }).catch(() => undefined)
      await this.options.store.recordPollResult(trigger.id, {
        checkedAt: this.now(),
        error: failure,
        autoPausedReason: failure,
      }).catch(() => undefined)
      if (trigger.target.gateway !== 'none') {
        await this.options.deliver(trigger, undefined, {
          text: failure,
          routine: { name: trigger.name, at: this.now(), failed: true },
        }).catch(() => undefined)
      }
      return { answer: '', failure, files: [] }
    }

    const triggerCheck = validateTriggerForBot(
      bot,
      { source: trigger.source, allow: trigger.allow, project: trigger.project },
      {
        registry: this.options.runtime.registry,
        resolveProjectPath: (id) => this.options.runtime.resolveProjectPath(id),
        googleEnabled: this.options.runtime.googleEnabled,
        resolveGoogleAccount: (name) => this.options.runtime.resolveGoogleAccount(name),
      },
    )
    if (!triggerCheck.ok) {
      const failure = triggerCheck.error
      await this.options.store.finishRun(trigger.id, run.id, {
        result: 'failed',
        failure,
        now: this.now(),
      }).catch(() => undefined)
      await this.options.store.recordPollResult(trigger.id, {
        checkedAt: this.now(),
        error: failure,
        autoPausedReason: failure,
      }).catch(() => undefined)
      if (trigger.target.gateway !== 'none') {
        await this.options.deliver(trigger, bot, {
          text: failure,
          routine: { name: `${bot.name} · ${trigger.name}`, at: this.now(), failed: true },
        }).catch(() => undefined)
      }
      return { answer: '', failure, files: [] }
    }

    const controller = new AbortController()
    this.controllers.set(trigger.id, controller)
    let cancelled = false
    const monitor = setInterval(() => {
      if (this.stopped) {
        controller.abort()
        return
      }
      try {
        const current = this.options.store.get(trigger.id)
        if (!current) {
          cancelled = true
          controller.abort()
        }
      } catch {
        // Ignore transient read error while monitoring.
      }
    }, 500)
    monitor.unref?.()

    const runMemoryMode: BotMemoryMode = bot.environment?.memory ?? 'shared'
    const runMemoryOwnerId = runMemoryMode === 'private' ? bot.id : undefined
    const prior = formatPriorReports(
      filterPriorReports(
        trigger.runs.filter((entry) => entry.id !== run.id && entry.result === 'completed'),
        runMemoryMode,
        runMemoryOwnerId,
      ),
      'Previous reports from this trigger:',
    )
    const prompt = formatTriggerPrompt(trigger, events, prior)
    const routine: Routine = {
      id: trigger.id,
      name: `${bot.name} · ${trigger.name}`,
      prompt,
      when: trigger.source.kind === 'schedule' ? trigger.source.when : { kind: 'every', minutes: 1 },
      target: trigger.target,
      allow: trigger.allow,
      silent: trigger.silent,
      enabled: true,
      createdAt: trigger.createdAt,
    }

    const runGoogleAccount =
      !bot.environment?.googleAccount && trigger.source.kind === 'mail'
        ? trigger.source.account
        : undefined
    let result: RoutineRunResult
    try {
      result = await runRoutineOnce(this.options.runtime, routine, {
        signal: controller.signal,
        project: trigger.project,
        strictGrants: true,
        strictProject: Boolean(trigger.project),
        botId: trigger.botId,
        ...(runGoogleAccount !== undefined ? { googleAccount: runGoogleAccount } : {}),
        scopeChatId: `trigger:${trigger.id}`,
      })
    } catch (error) {
      result = { answer: '', failure: errorMessage(error), files: [] }
    } finally {
      clearInterval(monitor)
      this.controllers.delete(trigger.id)
    }

    const silentResult = Boolean(
      trigger.silent &&
      !result.failure &&
      !result.answer &&
      result.files.length === 0,
    )
    const runStatus = cancelled
      ? 'cancelled'
      : result.failure
        ? 'failed'
        : silentResult
          ? 'silent'
          : 'completed'

    try {
      await this.options.store.finishRun(trigger.id, run.id, {
        sessionId: result.id,
        result: runStatus,
        report: result.answer,
        failure: result.failure ?? undefined,
        memoryMode: runMemoryMode,
        ...(runMemoryOwnerId ? { memoryOwnerId: runMemoryOwnerId } : {}),
        now: this.now(),
      })
    } catch (error) {
      this.options.log(`Could not record trigger run ${trigger.id}: ${errorMessage(error)}`)
      return result
    }

    if (cancelled || trigger.target.gateway === 'none') return result
    const failed = result.failure !== null
    const text = result.failure ?? result.answer
    const files = failed ? [] : result.files
    if (!text && files.length === 0) return result

    try {
      await this.options.deliver(trigger, bot, {
        ...(text ? { text } : {}),
        ...(files.length > 0 ? { files } : {}),
        routine: {
          name: `${bot.name} · ${trigger.name}`,
          at: this.now(),
          ...(failed ? { failed: true } : {}),
        },
      })
    } catch (error) {
      const message = errorMessage(error)
      this.options.log(`Could not deliver trigger ${trigger.id}: ${message}`)
      await this.options.store.deliveryFailed(trigger.id, run.id, message).catch(() => undefined)
    }
    return result
  }
}
