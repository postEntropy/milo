import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import {
  computeUpdatePercent,
  createInitialUpdateSnapshot,
  DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  isUpdateCheckIntervalMinutes,
  type UpdateCheckIntervalMinutes,
  type UpdateCheckResult,
  type UpdateCommit,
  type UpdateMode,
  type UpdateOutcome,
  type UpdateProgressSnapshot,
  type UpdateStepId,
} from '../core/update.js'

export const UPDATE_STATUS_FILE_ENV = 'MILO_UPDATE_STATUS_FILE'
export const UPDATE_RUN_ID_ENV = 'MILO_UPDATE_RUN_ID'

const MAX_LOG_LINES = 160
const MAX_LINE_LENGTH = 400
const LOG_FLUSH_INTERVAL_MS = 120
/** Grace period allowing a freshly launched transient worker to record its PID. */
export const MISSING_PID_GRACE_MS = 15_000

export function updateStatusFilePath(stateDir: string): string {
  return path.join(stateDir, 'status.json')
}

export function updateCheckCachePath(stateDir: string): string {
  return path.join(stateDir, 'check-cache.json')
}

export function updatePrefsPath(stateDir: string): string {
  return path.join(stateDir, 'prefs.json')
}

export interface UpdatePrefs {
  checkIntervalMinutes: UpdateCheckIntervalMinutes
}

export function readUpdatePrefs(stateDir: string): UpdatePrefs {
  const saved = readJsonIfPresent<{ checkIntervalMinutes?: unknown }>(updatePrefsPath(stateDir))
  const checkIntervalMinutes = isUpdateCheckIntervalMinutes(saved?.checkIntervalMinutes)
    ? saved.checkIntervalMinutes
    : DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES
  return { checkIntervalMinutes }
}

export function writeUpdatePrefs(stateDir: string, prefs: UpdatePrefs): void {
  writeJsonAtomic(updatePrefsPath(stateDir), prefs)
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
  renameSync(tmp, filePath)
}

export function readJsonIfPresent<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

export function isProcessAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'EPERM'
  }
}

function isWithinMissingPidGrace(startedAt: unknown, now: number): boolean {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0) return false
  return Math.abs(now - startedAt) < MISSING_PID_GRACE_MS
}

/** Shared activity predicate used by both snapshot normalization and server status checks. */
export function isUpdateRunActive(snapshot: UpdateProgressSnapshot | null, now = Date.now()): boolean {
  if (!snapshot) return false
  if (snapshot.phase !== 'running' && snapshot.phase !== 'restarting') return false
  if (snapshot.workerStale) return false
  if (snapshot.pid) return isProcessAlive(snapshot.pid)
  return isWithinMissingPidGrace(snapshot.startedAt, now)
}

/**
 * Reads the last update snapshot and detects a worker that exited abruptly
 * without writing a terminal phase (e.g. SIGKILL or power loss) or never
 * booted before the PID grace window expired.
 */
export function readUpdateStatus(filePath: string, now = Date.now()): UpdateProgressSnapshot | null {
  const snapshot = readJsonIfPresent<UpdateProgressSnapshot>(filePath)
  if (!snapshot) return null
  if (snapshot.phase === 'running' || snapshot.phase === 'restarting') {
    const durationMs = typeof snapshot.startedAt === 'number' && Number.isFinite(snapshot.startedAt)
      ? Math.max(0, now - snapshot.startedAt)
      : 0
    if (snapshot.pid && !isProcessAlive(snapshot.pid)) {
      return {
        ...snapshot,
        phase: 'failed',
        workerStale: true,
        finishedAt: now,
        durationMs,
        error: snapshot.error ?? 'The update process exited unexpectedly before reporting completion. Check the update log or run `milo update --rollback`.',
      }
    }
    if (!snapshot.pid && !isWithinMissingPidGrace(snapshot.startedAt, now)) {
      return {
        ...snapshot,
        phase: 'failed',
        workerStale: true,
        finishedAt: now,
        durationMs,
        error: snapshot.error ?? 'The update worker did not report a running process before timing out. Check the update log or run `milo update --rollback`.',
      }
    }
  }
  return snapshot
}

export function readUpdateCheckCache(stateDir: string): UpdateCheckResult | null {
  return readJsonIfPresent<UpdateCheckResult>(updateCheckCachePath(stateDir))
}

export function writeUpdateCheckCache(stateDir: string, result: UpdateCheckResult): void {
  writeJsonAtomic(updateCheckCachePath(stateDir), result)
}

/**
 * Structured progress writer used by `runUpdate` when launched from the web
 * app or iOS app. Writes atomically so a restarted `milo serve` process always
 * sees a complete snapshot.
 */
export class UpdateStatusReporter {
  private readonly snapshot: UpdateProgressSnapshot
  private flushTimer?: NodeJS.Timeout
  private dirty = false

  constructor(
    private readonly filePath: string,
    id: string,
    mode: UpdateMode,
    pid = process.pid,
  ) {
    this.snapshot = createInitialUpdateSnapshot(id, mode)
    this.snapshot.pid = pid
    this.flushNow()
  }

  private recomputePercent(): void {
    this.snapshot.percent = computeUpdatePercent(
      this.snapshot.mode,
      this.snapshot.steps,
      this.snapshot.phase,
    )
  }

  private step(id: UpdateStepId, label?: string) {
    let found = this.snapshot.steps.find((entry) => entry.id === id)
    if (!found) {
      found = { id, label: label ?? id, status: 'pending' }
      if (id === 'recover') this.snapshot.steps.unshift(found)
      else this.snapshot.steps.push(found)
    }
    return found
  }

  startStep(id: UpdateStepId, label?: string, detail?: string): void {
    const now = Date.now()
    const target = this.step(id, label)
    if (label) target.label = label
    if (detail !== undefined) target.detail = detail
    target.status = 'running'
    target.startedAt = now
    target.finishedAt = undefined
    target.durationMs = undefined
    this.snapshot.currentStep = id
    this.snapshot.label = `${target.label}…`
    if (id === 'restart' || id === 'verify') {
      this.snapshot.phase = 'restarting'
    }
    this.recomputePercent()
    this.flushNow()
  }

  finishStep(id: UpdateStepId, label?: string, detail?: string): void {
    const now = Date.now()
    const target = this.step(id, label)
    if (label) target.label = label
    if (detail !== undefined) target.detail = detail
    target.status = 'done'
    target.finishedAt = now
    target.durationMs = target.startedAt !== undefined ? Math.max(0, now - target.startedAt) : undefined
    this.recomputePercent()
    this.flushNow()
  }

  skipStep(id: UpdateStepId, detail?: string): void {
    const target = this.step(id)
    target.status = 'skipped'
    if (detail !== undefined) target.detail = detail
    this.recomputePercent()
    this.flushNow()
  }

  failStep(id: UpdateStepId, detail?: string): void {
    const now = Date.now()
    const target = this.step(id)
    target.status = 'failed'
    if (detail !== undefined) target.detail = detail
    target.finishedAt = now
    target.durationMs = target.startedAt !== undefined ? Math.max(0, now - target.startedAt) : undefined
    this.recomputePercent()
    this.flushNow()
  }

  failCurrentStep(detail?: string): void {
    if (!this.snapshot.currentStep) return
    const target = this.snapshot.steps.find((entry) => entry.id === this.snapshot.currentStep)
    if (target?.status === 'running') {
      this.failStep(target.id, detail)
    }
  }

  setTarget(info: {
    fromCommit?: string
    toCommit?: string
    branch?: string
    incoming?: number
    commits?: UpdateCommit[]
  }): void {
    if (info.fromCommit !== undefined) this.snapshot.fromCommit = info.fromCommit
    if (info.toCommit !== undefined) this.snapshot.toCommit = info.toCommit
    if (info.branch !== undefined) this.snapshot.branch = info.branch
    if (info.incoming !== undefined) this.snapshot.incoming = info.incoming
    if (info.commits !== undefined) this.snapshot.commits = info.commits
    this.flushNow()
  }

  setLogFile(logFile: string): void {
    this.snapshot.logFile = logFile
    this.flushNow()
  }

  addNote(message: string): void {
    const clean = stripVTControlCharacters(message).trim()
    if (!clean) return
    if (this.snapshot.notes[this.snapshot.notes.length - 1] !== clean) {
      this.snapshot.notes.push(clean)
      if (this.snapshot.notes.length > 20) this.snapshot.notes.splice(0, this.snapshot.notes.length - 20)
    }
    this.flushNow()
  }

  appendLog(line: string): void {
    const clean = stripVTControlCharacters(line).trimEnd()
    if (!clean) return
    const capped = clean.length > MAX_LINE_LENGTH ? `${clean.slice(0, MAX_LINE_LENGTH)}…` : clean
    this.snapshot.logs.push(capped)
    if (this.snapshot.logs.length > MAX_LOG_LINES) {
      this.snapshot.logs.splice(0, this.snapshot.logs.length - MAX_LOG_LINES)
    }
    this.scheduleFlush()
  }

  succeed(outcome: UpdateOutcome, options: { serviceRestarted?: boolean; restartRequired?: boolean } = {}): void {
    const now = Date.now()
    this.snapshot.phase = 'succeeded'
    this.snapshot.outcome = outcome
    this.snapshot.finishedAt = now
    this.snapshot.durationMs = Math.max(0, now - this.snapshot.startedAt)
    this.snapshot.percent = 100
    this.snapshot.currentStep = undefined
    this.snapshot.label = outcome === 'up-to-date'
      ? 'Already up to date'
      : outcome === 'rolled-back'
        ? 'Rolled back successfully'
        : 'Update complete'
    if (options.serviceRestarted !== undefined) this.snapshot.serviceRestarted = options.serviceRestarted
    if (options.restartRequired !== undefined) this.snapshot.restartRequired = options.restartRequired
    this.flushNow()
  }

  fail(message: string): void {
    const now = Date.now()
    this.failCurrentStep()
    this.snapshot.phase = 'failed'
    this.snapshot.error = stripVTControlCharacters(message).trim() || 'Update failed.'
    this.snapshot.finishedAt = now
    this.snapshot.durationMs = Math.max(0, now - this.snapshot.startedAt)
    this.snapshot.label = this.snapshot.mode === 'rollback' ? 'Rollback failed' : 'Update failed'
    this.recomputePercent()
    this.flushNow()
  }

  private scheduleFlush(): void {
    this.dirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      if (this.dirty) this.flushNow()
    }, LOG_FLUSH_INTERVAL_MS)
    this.flushTimer.unref()
  }

  private flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.dirty = false
    try {
      writeJsonAtomic(this.filePath, this.snapshot)
    } catch {
      // Never abort the update transaction if writing progress fails transiently.
    }
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (this.dirty) this.flushNow()
  }
}
