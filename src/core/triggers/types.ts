import { z } from 'zod'
import { botMemoryModeSchema } from '../crew.js'
import { isGoogleAccountName } from '../google/accounts.js'
import type { RoutineTarget, RoutineWhen } from '../routines.js'

export const MAX_TRIGGERS = 100
export const MAX_SEEN_KEYS = 500
export const MAX_TRIGGER_RUNS = 50
export const TRIGGER_CIRCUIT_BREAKER_THRESHOLD = 5

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function calendarFits(dayOfMonth?: number[], month?: number[]): boolean {
  if (!dayOfMonth?.length) return true
  const months = month?.length ? month : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  return months.some((entry) => dayOfMonth.some((day) => day <= DAYS_IN_MONTH[entry - 1]!))
}

export const triggerWhenSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('every'), minutes: z.number().positive().finite() }),
  z
    .object({
      kind: z.literal('at'),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      days: z.array(z.number().int().min(0).max(6)).min(1).optional(),
      dayOfMonth: z.array(z.number().int().min(1).max(31)).min(1).optional(),
      month: z.array(z.number().int().min(1).max(12)).min(1).optional(),
    })
    .refine((when) => !when.days || !when.dayOfMonth, 'Choose weekdays or dates, not both.')
    .refine((when) => calendarFits(when.dayOfMonth, when.month), 'That day does not exist in the chosen month.'),
])

export const triggerTargetSchema = z.union([
  z.object({ gateway: z.enum(['telegram', 'discord', 'web']), chatId: z.string().min(1) }),
  z.object({ gateway: z.literal('none') }),
])

const scheduleSourceSchema = z.object({
  kind: z.literal('schedule'),
  when: triggerWhenSchema,
})

const mailSourceSchema = z.object({
  kind: z.literal('mail'),
  query: z.string().trim().min(1).max(500),
  everyMinutes: z.number().finite().min(1).max(1440),
  account: z
    .string()
    .trim()
    .min(1)
    .refine(isGoogleAccountName, 'Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").')
    .optional(),
})

const commandSourceSchema = z.object({
  kind: z.literal('command'),
  command: z.string().trim().min(1).max(2000),
  cwd: z.string().trim().min(1).max(500).optional(),
  everyMinutes: z.number().finite().min(1).max(1440),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
})

const mcpSourceSchema = z.object({
  kind: z.literal('mcp'),
  server: z.string().trim().min(1).max(100),
  tool: z.string().trim().min(1).max(120),
  args: z.record(z.string(), z.unknown()).optional(),
  itemsPath: z.string().trim().min(1).max(200).optional(),
  keyField: z.string().trim().min(1).max(200).optional(),
  summaryField: z.string().trim().min(1).max(200).optional(),
  everyMinutes: z.number().finite().min(1).max(1440),
})

const webhookStoredSourceSchema = z.object({
  kind: z.literal('webhook'),
  secretHash: z.string().regex(/^[a-f0-9]{64}$/i),
  keyPath: z.string().trim().min(1).max(200).optional(),
  summaryPath: z.string().trim().min(1).max(200).optional(),
})

export const triggerSourceSchema = z.discriminatedUnion('kind', [
  scheduleSourceSchema,
  mailSourceSchema,
  commandSourceSchema,
  mcpSourceSchema,
  webhookStoredSourceSchema,
])

export const triggerModeSchema = z.enum(['per-item', 'digest'])

export const triggerRunSchema = z.object({
  id: z.string(),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  sessionId: z.string().optional(),
  eventKey: z.string(),
  eventSummary: z.string(),
  eventCount: z.number().int().positive().optional(),
  result: z.enum(['running', 'completed', 'silent', 'failed', 'interrupted', 'cancelled']),
  report: z.string().optional(),
  failure: z.string().optional(),
  deliveryError: z.string().optional(),
  processId: z.number().int().positive().optional(),
  instanceId: z.string().optional(),
  processIdentity: z.string().optional(),
  memoryMode: botMemoryModeSchema.optional(),
  memoryOwnerId: z.string().optional(),
})

export const triggerStateSchema = z.object({
  watermark: z.number(),
  seenKeys: z.array(z.string()),
  lastCheckedAt: z.number().optional(),
  lastFiredAt: z.number().optional(),
  nextCheckAt: z.number().optional(),
  consecutiveErrors: z.number().int().min(0),
  lastError: z.string().optional(),
  errorNotifiedAt: z.number().optional(),
  autoPausedReason: z.string().optional(),
})

export const botTriggerSchema = z.object({
  id: z.string(),
  botId: z.string().min(1),
  name: z.string().trim().min(1).max(120).refine((value) => !/[\r\n]/.test(value), 'Trigger name must fit on one line.'),
  enabled: z.boolean(),
  source: triggerSourceSchema,
  prompt: z.string().max(8000).optional(),
  mode: triggerModeSchema,
  silent: z.boolean().optional(),
  target: triggerTargetSchema,
  allow: z.array(z.string()),
  project: z.string().optional(),
  maxEventsPerTick: z.number().int().min(1).max(50).optional(),
  createdAt: z.number(),
  state: triggerStateSchema,
  runs: z.array(triggerRunSchema),
})

export type TriggerSource = z.infer<typeof triggerSourceSchema>
export type TriggerMode = z.infer<typeof triggerModeSchema>
export type TriggerRun = z.infer<typeof triggerRunSchema>
export type TriggerState = z.infer<typeof triggerStateSchema>
export type BotTrigger = z.infer<typeof botTriggerSchema>

export interface TriggerEvent {
  key: string
  occurredAt: number
  summary: string
  payload: unknown
}

export type NewTriggerSource =
  | { kind: 'schedule'; when: RoutineWhen }
  | { kind: 'mail'; query: string; everyMinutes: number; account?: string }
  | { kind: 'command'; command: string; cwd?: string; everyMinutes: number; timeoutMs?: number }
  | {
      kind: 'mcp'
      server: string
      tool: string
      args?: Record<string, unknown>
      itemsPath?: string
      keyField?: string
      summaryField?: string
      everyMinutes: number
    }
  | { kind: 'webhook'; keyPath?: string; summaryPath?: string }

export interface NewTriggerInput {
  botId: string
  name: string
  source: NewTriggerSource
  prompt?: string
  mode?: TriggerMode
  silent?: boolean
  target: RoutineTarget
  allow?: string[]
  project?: string
  maxEventsPerTick?: number
  enabled?: boolean
}

export interface TriggerPatch {
  name?: string
  source?: NewTriggerSource
  prompt?: string | null
  mode?: TriggerMode
  silent?: boolean
  target?: RoutineTarget
  allow?: string[]
  project?: string | null
  maxEventsPerTick?: number | null
  enabled?: boolean
}

export type PublicTriggerSource =
  | { kind: 'schedule'; when: RoutineWhen }
  | { kind: 'mail'; query: string; everyMinutes: number; account?: string }
  | { kind: 'command'; command: string; cwd?: string; everyMinutes: number; timeoutMs?: number }
  | {
      kind: 'mcp'
      server: string
      tool: string
      args?: Record<string, unknown>
      itemsPath?: string
      keyField?: string
      summaryField?: string
      everyMinutes: number
    }
  | { kind: 'webhook'; keyPath?: string; summaryPath?: string; path: string }

export type TriggerStatus = 'running' | 'error' | 'paused' | 'active'

export interface TriggerView extends Omit<BotTrigger, 'source'> {
  source: PublicTriggerSource
  sourceLabel: string
  targetLabel: string
  status: TriggerStatus
}
