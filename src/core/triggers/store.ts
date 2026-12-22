import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import lockfile from 'proper-lockfile'
import { z } from 'zod'
import { errorMessage } from '../../util/errors.js'
import { ensurePrivateDir, writePrivateFile } from '../../util/fs.js'
import { logWarn } from '../../util/log.js'
import { processIdentity, processIsGone } from '../../util/process-identity.js'
import { triggersFile } from '../config/paths.js'
import type { BotMemoryMode } from '../crew.js'
import { nextRunAt } from '../routines.js'
import { generateNickname } from '../sessions/nickname.js'
import {
  botTriggerSchema,
  MAX_SEEN_KEYS,
  MAX_TRIGGER_RUNS,
  MAX_TRIGGERS,
  triggerTargetSchema,
  triggerWhenSchema,
  type BotTrigger,
  type NewTriggerInput,
  type NewTriggerSource,
  type TriggerPatch,
  type TriggerRun,
  type TriggerSource,
} from './types.js'

const PROCESS_INSTANCE_ID = randomUUID()
const PROCESS_IDENTITY = processIdentity(process.pid)

function isDeadRunPid(
  pid: number | undefined,
  instanceId: string | undefined,
  identity: string | undefined,
  forStartupRecover: boolean,
): boolean {
  if (pid === undefined) return false
  if (forStartupRecover && instanceId && pid === process.pid && instanceId !== PROCESS_INSTANCE_ID) {
    return true
  }
  return processIsGone(pid, identity)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function mintWebhookSecret(): { secret: string; secretHash: string } {
  const secret = randomBytes(24).toString('base64url')
  return { secret, secretHash: sha256Hex(secret) }
}

function normalizeTriggerSource(
  input: NewTriggerSource,
): { source: TriggerSource; webhookSecret?: string } {
  if (input.kind === 'webhook') {
    const { secret, secretHash } = mintWebhookSecret()
    return {
      source: {
        kind: 'webhook',
        secretHash,
        ...(input.keyPath?.trim() ? { keyPath: input.keyPath.trim() } : {}),
        ...(input.summaryPath?.trim() ? { summaryPath: input.summaryPath.trim() } : {}),
      },
      webhookSecret: secret,
    }
  }
  if (input.kind === 'schedule') {
    return { source: { kind: 'schedule', when: triggerWhenSchema.parse(input.when) } }
  }
  if (input.kind === 'mail') {
    const account = input.account?.trim()
    return {
      source: {
        kind: 'mail',
        query: input.query.trim(),
        everyMinutes: input.everyMinutes,
        ...(account ? { account } : {}),
      },
    }
  }
  if (input.kind === 'mcp') {
    return {
      source: {
        kind: 'mcp',
        server: input.server.trim(),
        tool: input.tool.trim(),
        ...(input.args && Object.keys(input.args).length > 0 ? { args: input.args } : {}),
        ...(input.itemsPath?.trim() ? { itemsPath: input.itemsPath.trim() } : {}),
        ...(input.keyField?.trim() ? { keyField: input.keyField.trim() } : {}),
        ...(input.summaryField?.trim() ? { summaryField: input.summaryField.trim() } : {}),
        everyMinutes: input.everyMinutes,
      },
    }
  }
  return {
    source: {
      kind: 'command',
      command: input.command.trim(),
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      everyMinutes: input.everyMinutes,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    },
  }
}

export function computeNextCheckAt(source: TriggerSource, fromMs: number): number | undefined {
  if (source.kind === 'webhook') return undefined
  if (source.kind === 'schedule') return nextRunAt(source.when, new Date(fromMs)).getTime()
  return fromMs + source.everyMinutes * 60_000
}

function appendSeenKeys(existing: readonly string[], additions: readonly string[]): string[] {
  if (additions.length === 0) return [...existing]
  const seen = new Set(existing)
  const next = [...existing]
  for (const key of additions) {
    if (!key || seen.has(key)) continue
    seen.add(key)
    next.push(key)
  }
  return next.length > MAX_SEEN_KEYS ? next.slice(-MAX_SEEN_KEYS) : next
}

function markDeadRuns(triggers: BotTrigger[], now: number, forStartupRecover = false): boolean {
  let changed = false
  for (const trigger of triggers) {
    for (const run of trigger.runs) {
      if (run.result !== 'running') continue
      if (!isDeadRunPid(run.processId, run.instanceId, run.processIdentity, forStartupRecover)) continue
      run.result = 'interrupted'
      run.finishedAt = now
      run.failure = 'The process running this trigger stopped before it finished.'
      changed = true
    }
  }
  return changed
}

/** Shared lockfile-protected store of Bot Triggers (`~/.milo/triggers.json`). */
export class TriggerStore {
  private tail: Promise<void> = Promise.resolve()
  private cached: { mtimeMs: number; size: number; data: BotTrigger[] } | null = null

  constructor(private readonly file = triggersFile()) {}

  private readAll(bypassCache = false): BotTrigger[] {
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
    if (!raw.trim()) {
      this.cached = { mtimeMs: stat.mtimeMs, size: stat.size, data: [] }
      return []
    }
    try {
      const parsed = z.array(botTriggerSchema).parse(JSON.parse(raw))
      this.cached = { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed }
      return structuredClone(parsed)
    } catch (error) {
      throw new Error(`Could not read triggers: ${errorMessage(error)}`)
    }
  }

  list(options?: { botId?: string }): BotTrigger[] {
    const items = this.readAll()
    markDeadRuns(items, Date.now())
    const filtered = options?.botId ? items.filter((item) => item.botId === options.botId) : items
    return filtered.sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): BotTrigger | undefined {
    const trimmed = id.trim()
    if (!trimmed) return undefined
    return this.list().find((item) => item.id === trimmed)
  }

  private async change<T>(fn: (items: BotTrigger[]) => { result: T; write?: boolean }): Promise<T> {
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
        onCompromised: (error) => logWarn(`lost the lock on triggers: ${errorMessage(error)}`),
      })
      const items = this.readAll(true)
      markDeadRuns(items, Date.now())
      const outcome = fn(items)
      if (outcome.write !== false) {
        this.cached = null
        await writePrivateFile(this.file, `${JSON.stringify(items, null, 2)}\n`)
      }
      return outcome.result
    } finally {
      try {
        await release?.()
      } finally {
        unlock()
      }
    }
  }

  async create(
    input: NewTriggerInput,
    now = Date.now(),
  ): Promise<{ trigger: BotTrigger; webhookSecret?: string }> {
    return this.change((items) => {
      if (items.length >= MAX_TRIGGERS) {
        throw new Error(`At most ${MAX_TRIGGERS} triggers — remove one first.`)
      }
      const allow = (input.allow ?? []).filter((tool) => tool.trim().length > 0)
      if (allow.includes('gmail_send')) {
        throw new Error('Sending mail needs approval for each message and cannot be granted to unattended triggers.')
      }
      const { source, webhookSecret } = normalizeTriggerSource(input.source)
      const id = generateNickname((candidate) => items.some((item) => item.id === candidate))
      const enabled = input.enabled !== false
      const nextCheckAt = enabled ? computeNextCheckAt(source, now) : undefined
      const trigger = botTriggerSchema.parse({
        id,
        botId: input.botId.trim(),
        name: input.name.replace(/[\r\n]+/g, ' ').trim(),
        enabled,
        source,
        ...(input.prompt?.trim() ? { prompt: input.prompt.trim() } : {}),
        mode: input.mode ?? 'per-item',
        ...(input.silent === true ? { silent: true } : {}),
        target: triggerTargetSchema.parse(input.target),
        allow,
        ...(input.project?.trim() ? { project: input.project.trim() } : {}),
        ...(input.maxEventsPerTick !== undefined ? { maxEventsPerTick: input.maxEventsPerTick } : {}),
        createdAt: now,
        state: {
          watermark: now,
          seenKeys: [],
          ...(nextCheckAt !== undefined ? { nextCheckAt } : {}),
          consecutiveErrors: 0,
        },
        runs: [],
      })
      items.push(trigger)
      return { result: { trigger, ...(webhookSecret ? { webhookSecret } : {}) }, write: true }
    })
  }

  async update(
    id: string,
    patch: TriggerPatch,
    now = Date.now(),
  ): Promise<{ trigger: BotTrigger; webhookSecret?: string }> {
    return this.change((items) => {
      const trigger = items.find((item) => item.id === id)
      if (!trigger) throw new Error('No trigger has that id.')
      if (trigger.runs.some((run) => run.result === 'running')) {
        throw new Error('Wait for the current trigger run to finish before editing it.')
      }
      if (patch.allow !== undefined) {
        const allow = patch.allow.filter((tool) => tool.trim().length > 0)
        if (allow.includes('gmail_send')) {
          throw new Error('Sending mail needs approval for each message and cannot be granted to unattended triggers.')
        }
        trigger.allow = allow
      }
      if (patch.name !== undefined) {
        const clean = patch.name.replace(/[\r\n]+/g, ' ').trim()
        if (!clean || /[\r\n]/.test(clean)) throw new Error('Trigger name must fit on one line.')
        trigger.name = clean
      }
      if (patch.prompt !== undefined) {
        if (patch.prompt === null || !patch.prompt.trim()) delete trigger.prompt
        else trigger.prompt = patch.prompt.trim()
      }
      if (patch.mode !== undefined) trigger.mode = patch.mode
      if (patch.silent !== undefined) {
        if (patch.silent) trigger.silent = true
        else delete trigger.silent
      }
      if (patch.target !== undefined) trigger.target = triggerTargetSchema.parse(patch.target)
      if (patch.project !== undefined) {
        if (patch.project === null || !patch.project.trim()) delete trigger.project
        else trigger.project = patch.project.trim()
      }
      if (patch.maxEventsPerTick !== undefined) {
        if (patch.maxEventsPerTick === null) delete trigger.maxEventsPerTick
        else trigger.maxEventsPerTick = patch.maxEventsPerTick
      }
      let webhookSecret: string | undefined
      const wasEnabled = trigger.enabled
      if (patch.enabled !== undefined) trigger.enabled = patch.enabled

      if (patch.source !== undefined) {
        const normalized = normalizeTriggerSource(patch.source)
        trigger.source = normalized.source
        webhookSecret = normalized.webhookSecret
        trigger.state.watermark = now
        trigger.state.seenKeys = []
        trigger.state.consecutiveErrors = 0
        delete trigger.state.lastError
        delete trigger.state.autoPausedReason
        delete trigger.state.errorNotifiedAt
        if (trigger.enabled) {
          const next = computeNextCheckAt(trigger.source, now)
          if (next !== undefined) trigger.state.nextCheckAt = next
          else delete trigger.state.nextCheckAt
        } else {
          delete trigger.state.nextCheckAt
        }
      } else if (patch.enabled !== undefined) {
        if (!trigger.enabled) {
          delete trigger.state.nextCheckAt
        } else if (!wasEnabled || trigger.state.nextCheckAt === undefined) {
          trigger.state.consecutiveErrors = 0
          delete trigger.state.lastError
          delete trigger.state.autoPausedReason
          delete trigger.state.errorNotifiedAt
          const next = computeNextCheckAt(trigger.source, now)
          if (next !== undefined) trigger.state.nextCheckAt = next
          else delete trigger.state.nextCheckAt
        }
      }

      const validated = botTriggerSchema.parse(trigger)
      const index = items.indexOf(trigger)
      items[index] = validated
      return { result: { trigger: validated, ...(webhookSecret ? { webhookSecret } : {}) }, write: true }
    })
  }

  async setEnabled(id: string, enabled: boolean, now = Date.now()): Promise<BotTrigger> {
    const { trigger } = await this.update(id, { enabled }, now)
    return trigger
  }

  async rotateWebhookSecret(id: string): Promise<{ trigger: BotTrigger; webhookSecret: string }> {
    return this.change((items) => {
      const trigger = items.find((item) => item.id === id)
      if (!trigger) throw new Error('No trigger has that id.')
      if (trigger.source.kind !== 'webhook') throw new Error('Only webhook triggers have a secret.')
      const { secret, secretHash } = mintWebhookSecret()
      trigger.source.secretHash = secretHash
      return { result: { trigger, webhookSecret: secret }, write: true }
    })
  }

  verifyWebhookSecret(id: string, presented: string): BotTrigger | null {
    if (!presented) return null
    const trigger = this.get(id)
    if (!trigger) return null
    if (trigger.source.kind !== 'webhook') return null
    const left = createHash('sha256').update(presented).digest()
    const right = Buffer.from(trigger.source.secretHash, 'hex')
    if (left.length !== right.length || !timingSafeEqual(left, right)) return null
    return trigger
  }

  async remove(id: string): Promise<BotTrigger> {
    return this.change((items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index === -1) throw new Error('No trigger has that id.')
      const trigger = items[index]!
      if (trigger.runs.some((run) => run.result === 'running')) {
        throw new Error('This trigger is currently running — wait for it to finish or pause it first.')
      }
      items.splice(index, 1)
      return { result: trigger, write: true }
    })
  }

  async removeForBot(botId: string): Promise<number> {
    const existing = this.list({ botId })
    if (existing.length === 0) return 0
    return this.change((items) => {
      const kept = items.filter((item) => item.botId !== botId)
      const removed = items.length - kept.length
      if (removed === 0) return { result: 0, write: false }
      items.splice(0, items.length, ...kept)
      return { result: removed, write: true }
    })
  }

  async recordPollResult(
    id: string,
    update: {
      checkedAt: number
      nextCheckAt?: number
      seenKeysToAdd?: string[]
      watermark?: number
      error?: string
      autoPausedReason?: string
      errorNotifiedAt?: number
    },
  ): Promise<BotTrigger | null> {
    return this.change((items) => {
      const trigger = items.find((item) => item.id === id)
      if (!trigger) return { result: null, write: false }
      trigger.state.lastCheckedAt = update.checkedAt
      if (update.nextCheckAt !== undefined) trigger.state.nextCheckAt = update.nextCheckAt
      else if (trigger.source.kind === 'webhook') delete trigger.state.nextCheckAt
      if (update.watermark !== undefined && update.watermark > trigger.state.watermark) {
        trigger.state.watermark = update.watermark
      }
      if (update.seenKeysToAdd?.length) {
        trigger.state.seenKeys = appendSeenKeys(trigger.state.seenKeys, update.seenKeysToAdd)
      }
      if (update.error !== undefined) {
        trigger.state.consecutiveErrors += 1
        trigger.state.lastError = update.error
        if (update.errorNotifiedAt !== undefined) trigger.state.errorNotifiedAt = update.errorNotifiedAt
        if (update.autoPausedReason) {
          trigger.state.autoPausedReason = update.autoPausedReason
          trigger.enabled = false
          delete trigger.state.nextCheckAt
        }
      } else {
        trigger.state.consecutiveErrors = 0
        delete trigger.state.lastError
        delete trigger.state.autoPausedReason
        delete trigger.state.errorNotifiedAt
      }
      return { result: trigger, write: true }
    })
  }

  async claimRun(
    id: string,
    input: {
      eventKey: string
      eventSummary: string
      eventCount?: number
      seenKeysToAdd?: string[]
      now: number
      deduplicate?: boolean
      requireEnabled?: boolean
    },
  ): Promise<{ trigger: BotTrigger; run: TriggerRun } | { duplicate: true } | null> {
    return this.change<{ trigger: BotTrigger; run: TriggerRun } | { duplicate: true } | null>((items) => {
      const trigger = items.find((item) => item.id === id)
      if (!trigger) return { result: null, write: false }
      if (input.requireEnabled !== false && !trigger.enabled) return { result: null, write: false }
      if (trigger.runs.some((entry) => entry.result === 'running')) return { result: null, write: false }

      const keysToMark = input.seenKeysToAdd?.length ? input.seenKeysToAdd : [input.eventKey]
      if (input.deduplicate !== false) {
        const seen = new Set(trigger.state.seenKeys)
        if (keysToMark.every((key) => seen.has(key))) {
          return { result: { duplicate: true as const }, write: false }
        }
        trigger.state.seenKeys = appendSeenKeys(trigger.state.seenKeys, keysToMark)
      }

      const run: TriggerRun = {
        id: randomUUID(),
        startedAt: input.now,
        eventKey: input.eventKey,
        eventSummary: input.eventSummary,
        ...(input.eventCount !== undefined && input.eventCount > 1 ? { eventCount: input.eventCount } : {}),
        result: 'running',
        processId: process.pid,
        instanceId: PROCESS_INSTANCE_ID,
        processIdentity: PROCESS_IDENTITY,
      }
      trigger.runs.push(run)
      if (trigger.runs.length > MAX_TRIGGER_RUNS) {
        const running = trigger.runs.filter((entry) => entry.result === 'running')
        const finished = trigger.runs.filter((entry) => entry.result !== 'running')
        trigger.runs = [...finished.slice(-(MAX_TRIGGER_RUNS - running.length)), ...running]
      }
      trigger.state.lastFiredAt = input.now
      return { result: { trigger, run }, write: true }
    })
  }

  async finishRun(
    id: string,
    runId: string,
    outcome: {
      sessionId?: string
      result: 'completed' | 'silent' | 'failed' | 'interrupted' | 'cancelled'
      report?: string
      failure?: string
      memoryMode?: BotMemoryMode
      memoryOwnerId?: string
      now: number
    },
  ): Promise<BotTrigger> {
    return this.change((items) => {
      const trigger = items.find((item) => item.id === id)
      const run = trigger?.runs.find((entry) => entry.id === runId)
      if (!trigger || !run || run.result !== 'running') {
        throw new Error('The running trigger execution was not found.')
      }
      run.finishedAt = outcome.now
      if (outcome.sessionId) run.sessionId = outcome.sessionId
      if (outcome.report !== undefined && outcome.report !== '') run.report = outcome.report
      if (outcome.failure) run.failure = outcome.failure
      if (outcome.memoryMode) run.memoryMode = outcome.memoryMode
      if (outcome.memoryOwnerId) run.memoryOwnerId = outcome.memoryOwnerId
      run.result = outcome.result
      return { result: trigger, write: true }
    })
  }

  async deliveryFailed(id: string, runId: string, error: string): Promise<void> {
    await this.change((items) => {
      const run = items.find((item) => item.id === id)?.runs.find((entry) => entry.id === runId)
      if (!run) throw new Error('The trigger run was not found.')
      run.deliveryError = error
      return { result: undefined, write: true }
    })
  }

  async recover(now: number): Promise<void> {
    const existing = this.readAll(true)
    if (existing.length === 0) return
    await this.change((items) => {
      let changed = markDeadRuns(items, now, true)
      for (const trigger of items) {
        if (
          trigger.enabled &&
          trigger.source.kind === 'schedule' &&
          (trigger.state.nextCheckAt ?? now) < now
        ) {
          trigger.state.nextCheckAt = nextRunAt(trigger.source.when, new Date(now)).getTime()
          changed = true
        }
      }
      return { result: undefined, write: changed }
    })
  }
}
