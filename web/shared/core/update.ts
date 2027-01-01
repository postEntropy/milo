import type { InstallVersionInfo } from './version.js'

export type UpdateMode = 'update' | 'rollback'

export type UpdatePhase = 'idle' | 'running' | 'restarting' | 'succeeded' | 'failed'

export type UpdateStepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed'

export type UpdateStepId =
  | 'recover'
  | 'fetch'
  | 'prepare'
  | 'deps'
  | 'build-cli'
  | 'build-web'
  | 'stage'
  | 'activate'
  | 'restart'
  | 'verify'
  | 'save'
  | 'restore'

export type UpdateOutcome = 'updated' | 'switched' | 'rebuilt' | 'rolled-back' | 'up-to-date'

export interface UpdateStep {
  id: UpdateStepId
  label: string
  status: UpdateStepStatus
  detail?: string
  startedAt?: number
  finishedAt?: number
  durationMs?: number
}

export interface UpdateCommit {
  hash: string
  area?: string
  subject: string
}

export interface UpdateProgressSnapshot {
  id: string
  mode: UpdateMode
  phase: UpdatePhase
  startedAt: number
  finishedAt?: number
  durationMs?: number
  percent: number
  currentStep?: UpdateStepId
  label?: string
  fromCommit?: string
  toCommit?: string
  branch?: string
  incoming?: number
  commits: UpdateCommit[]
  steps: UpdateStep[]
  notes: string[]
  logs: string[]
  error?: string
  logFile?: string
  pid?: number
  restartRequired?: boolean
  serviceRestarted?: boolean
  outcome?: UpdateOutcome
  workerStale?: boolean
}

export interface UpdateReleaseSummary {
  fromCommit: string
  toCommit: string
  fromBranch: string | null
  toBranch: string | null
  release: string
}

export interface UpdateServiceInfo {
  kind: 'systemd' | 'launchd' | 'windows' | 'none'
  installed: boolean
  running: boolean
  system: boolean
}

export interface UpdateCheckResult {
  checkedAt: number
  branch: string | null
  currentCommit: string
  remoteCommit: string
  incoming: number
  upToDate: boolean
  diverged: boolean
  dirty: boolean
  detached: boolean
  commits: UpdateCommit[]
  canUpdate: boolean
  disabledReason?: string
}

export const UPDATE_CHECK_INTERVAL_OPTIONS = [0, 15, 30, 60, 360] as const
export type UpdateCheckIntervalMinutes = (typeof UPDATE_CHECK_INTERVAL_OPTIONS)[number]
export const DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES: UpdateCheckIntervalMinutes = 15

export function isUpdateCheckIntervalMinutes(value: unknown): value is UpdateCheckIntervalMinutes {
  return typeof value === 'number' && (UPDATE_CHECK_INTERVAL_OPTIONS as readonly number[]).includes(value)
}

export interface UpdateOverview {
  installed: InstallVersionInfo
  service: UpdateServiceInfo
  canUpdate: boolean
  disabledReason?: string
  canRollback: boolean
  rollbackTarget: UpdateReleaseSummary | null
  active: boolean
  run: UpdateProgressSnapshot | null
  lastCheck: UpdateCheckResult | null
  checkIntervalMinutes: UpdateCheckIntervalMinutes
}

/** Compact summary returned inside Settings `overview`, `update-summary`, and live broadcasts. */
export interface UpdateBadgeSummary {
  version: string
  commit?: string
  branch?: string
  active: boolean
  hasUpdate: boolean
  incoming: number
  canRollback: boolean
  checkIntervalMinutes?: UpdateCheckIntervalMinutes
}

interface StepBlueprint {
  id: UpdateStepId
  label: string
  weight: number
}

const UPDATE_STEP_PLAN: ReadonlyArray<StepBlueprint> = [
  { id: 'fetch', label: 'Fetch changes', weight: 8 },
  { id: 'prepare', label: 'Prepare worktree', weight: 7 },
  { id: 'deps', label: 'Dependencies', weight: 18 },
  { id: 'build-cli', label: 'Build server & CLI', weight: 25 },
  { id: 'build-web', label: 'Build web UI', weight: 20 },
  { id: 'stage', label: 'Stage release', weight: 5 },
  { id: 'activate', label: 'Activate release', weight: 5 },
  { id: 'restart', label: 'Restart service', weight: 5 },
  { id: 'verify', label: 'Verify health', weight: 5 },
  { id: 'save', label: 'Save release state', weight: 2 },
]

const ROLLBACK_STEP_PLAN: ReadonlyArray<StepBlueprint> = [
  { id: 'activate', label: 'Restore release', weight: 45 },
  { id: 'restart', label: 'Restart service', weight: 25 },
  { id: 'verify', label: 'Verify health', weight: 25 },
  { id: 'save', label: 'Save release state', weight: 5 },
]

export function createInitialSteps(mode: UpdateMode): UpdateStep[] {
  const plan = mode === 'rollback' ? ROLLBACK_STEP_PLAN : UPDATE_STEP_PLAN
  return plan.map(({ id, label }) => ({ id, label, status: 'pending' }))
}

export function createInitialUpdateSnapshot(id: string, mode: UpdateMode, now = Date.now()): UpdateProgressSnapshot {
  const steps = createInitialSteps(mode)
  return {
    id,
    mode,
    phase: 'running',
    startedAt: now,
    percent: 2,
    label: mode === 'rollback' ? 'Preparing rollback…' : 'Starting update…',
    commits: [],
    steps,
    notes: [],
    logs: [],
  }
}

/**
 * Computes a smooth 0–100 completion percentage from the step plan.
 * Running steps count as half-complete so the bar visibly advances as each phase starts.
 */
export function computeUpdatePercent(
  mode: UpdateMode,
  steps: ReadonlyArray<UpdateStep>,
  phase: UpdatePhase,
): number {
  if (phase === 'succeeded') return 100
  const plan = mode === 'rollback' ? ROLLBACK_STEP_PLAN : UPDATE_STEP_PLAN
  const weights = new Map<UpdateStepId, number>(plan.map((item) => [item.id, item.weight]))
  let total = 0
  let completed = 0
  for (const step of steps) {
    const weight = weights.get(step.id) ?? 0
    if (weight === 0) continue
    total += weight
    if (step.status === 'done' || step.status === 'skipped') {
      completed += weight
    } else if (step.status === 'running') {
      completed += weight * 0.45
    } else if (step.status === 'failed') {
      completed += weight * 0.25
    }
  }
  if (total === 0) return phase === 'running' ? 5 : 0
  const raw = Math.round((completed / total) * 100)
  return Math.max(2, Math.min(99, raw))
}

/**
 * Parses a single `git log --oneline` entry into its hash, optional conventional
 * `area:` prefix, and subject line.
 */
export function parseCommitLine(line: string): UpdateCommit | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const space = trimmed.indexOf(' ')
  if (space === -1) return { hash: trimmed, subject: '' }
  const hash = trimmed.slice(0, space)
  const rest = trimmed.slice(space + 1).trim()
  const colon = rest.indexOf(': ')
  if (colon > 0 && colon <= 24 && !rest.slice(0, colon).includes(' ')) {
    return {
      hash,
      area: rest.slice(0, colon),
      subject: rest.slice(colon + 2),
    }
  }
  return { hash, subject: rest }
}

/** Parses newline-delimited `git log --oneline` output into structured commits. */
export function parseCommitList(list: string, limit = 20): UpdateCommit[] {
  if (!list.trim()) return []
  return list
    .split(/\r?\n/)
    .map(parseCommitLine)
    .filter((entry): entry is UpdateCommit => entry !== null)
    .slice(0, limit)
}

/** Shared human label for an update outcome, used across web and iOS. */
export function updateOutcomeLabel(outcome: UpdateOutcome | undefined): string {
  switch (outcome) {
    case 'updated': return 'Updated'
    case 'switched': return 'Switched'
    case 'rebuilt': return 'Rebuilt'
    case 'rolled-back': return 'Rolled back'
    case 'up-to-date': return 'Up to date'
    default: return 'Finished'
  }
}

/** Shared concise duration formatter for update steps and totals. */
export function formatUpdateDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const mins = Math.floor(secs / 60)
  const rem = Math.round(secs % 60)
  return `${mins}m ${String(rem).padStart(2, '0')}s`
}

/** Shared numeric badge label for incoming commits (`3`, `12`, `99+`). */
export function formatUpdateCount(count: number | undefined): string {
  if (!count || count <= 0) return ''
  return count > 99 ? '99+' : String(count)
}

/** How long a finished successful run stays highlighted in the hero card before reverting to default status. */
export const UPDATE_SUCCESS_DISPLAY_MS = 15 * 60_000

/** Whether a finished successful run is still recent enough to highlight in the hero card. */
export function isRecentSuccessfulUpdate(
  run: Pick<UpdateProgressSnapshot, 'phase' | 'finishedAt' | 'startedAt'> | null | undefined,
  now: number,
  isRunning: boolean,
): boolean {
  if (!run || isRunning || run.phase !== 'succeeded') return false
  const completedAt = run.finishedAt ?? run.startedAt
  return now - completedAt < UPDATE_SUCCESS_DISPLAY_MS
}

/** Whether a finished update pipeline should collapse into a compact summary disclosure. */
export function shouldCollapseUpdateProgress(
  run: Pick<UpdateProgressSnapshot, 'phase'> | null | undefined,
  isRunning: boolean,
): boolean {
  if (!run || isRunning) return false
  return run.phase === 'succeeded'
}

/** Shared human label for background update check intervals. */
export function formatCheckIntervalLabel(minutes: UpdateCheckIntervalMinutes): string {
  switch (minutes) {
    case 0: return 'Off'
    case 15: return 'Every 15 min'
    case 30: return 'Every 30 min'
    case 60: return 'Every hour'
    case 360: return 'Every 6 hours'
  }
}
