import { useCallback, useEffect, useRef, useState } from 'react'
import {
  formatCheckIntervalLabel,
  formatUpdateDuration,
  isRecentSuccessfulUpdate,
  shouldCollapseUpdateProgress,
  UPDATE_CHECK_INTERVAL_OPTIONS,
  updateOutcomeLabel,
  type UpdateBadgeSummary,
  type UpdateCheckIntervalMinutes,
  type UpdateCommit,
  type UpdateOverview,
  type UpdateProgressSnapshot,
  type UpdateServiceInfo,
  type UpdateStep,
} from '../../../src/core/update.ts'
import { api } from '../lib/api.js'
import { useCopy } from '../lib/clipboard.js'
import { message } from '../lib/format.js'
import { confirm } from '../ui/Confirm.js'
import { Icon } from '../ui/Icons.js'
import { MiloMark } from '../ui/MiloMark.js'
import { Select } from '../ui/Select.js'
import { Disclosure, SettingRow, SettingsGroup } from './Controls.js'

const POLL_INTERVAL_MS = 750
const RECONNECT_WINDOW_MS = 90_000

function serviceLabel(service: UpdateServiceInfo): string {
  if (!service.installed) return 'Manual server'
  const kind = service.kind === 'systemd'
    ? 'systemd'
    : service.kind === 'launchd'
      ? 'launchd'
      : service.kind === 'windows'
        ? 'Task Scheduler'
        : 'Service'
  return service.running ? `${kind} · running` : `${kind} · stopped`
}

function relativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 10) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h ago`
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function CopyChip({ value, label, title }: { value: string; label?: string; title?: string }) {
  const { state, copy } = useCopy(value)
  return (
    <button
      type="button"
      className={`upd-chip mono${state === 'copied' ? ' is-copied' : ''}`}
      onClick={copy}
      title={title ?? 'Copy to clipboard'}
    >
      <span>{state === 'copied' ? 'Copied' : label ?? value}</span>
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={12} />
    </button>
  )
}

function StepIcon({ status }: { status: UpdateStep['status'] }) {
  if (status === 'done') {
    return (
      <span className="upd-step-dot is-done" aria-hidden="true">
        <Icon name="check" size={11} />
      </span>
    )
  }
  if (status === 'running') {
    return <span className="upd-step-dot is-running" aria-hidden="true" />
  }
  if (status === 'failed') {
    return (
      <span className="upd-step-dot is-failed" aria-hidden="true">
        <Icon name="x" size={11} />
      </span>
    )
  }
  if (status === 'skipped') {
    return <span className="upd-step-dot is-skipped" aria-hidden="true" />
  }
  return <span className="upd-step-dot is-pending" aria-hidden="true" />
}

function CommitList({
  commits,
  incoming,
  fromCommit,
  toCommit,
  title,
  footer,
}: {
  commits: UpdateCommit[]
  incoming?: number
  fromCommit?: string
  toCommit?: string
  title: string
  footer?: string
}) {
  if (commits.length === 0) return null
  const remaining = typeof incoming === 'number' ? incoming - commits.length : 0
  const range = fromCommit && toCommit && fromCommit !== toCommit
    ? `${fromCommit} → ${toCommit}`
    : toCommit ?? undefined
  return (
    <SettingsGroup
      title={title}
      meta={
        <span className="upd-group-meta">
          {typeof incoming === 'number' && incoming > 0 && (
            <span>{incoming} commit{incoming === 1 ? '' : 's'}</span>
          )}
          {range && <span className="mono">{range}</span>}
        </span>
      }
      footer={footer ?? (remaining > 0 ? `And ${remaining} more commit${remaining === 1 ? '' : 's'}.` : undefined)}
    >
      <div className="upd-commits">
        {commits.map((commit) => (
          <div className="upd-commit-row" key={commit.hash}>
            <code className="upd-commit-hash">{commit.hash}</code>
            {commit.area && <span className="upd-commit-area">{commit.area}</span>}
            <span className="upd-commit-subject">{commit.subject || '(no subject)'}</span>
          </div>
        ))}
      </div>
    </SettingsGroup>
  )
}

export function UpdatesSection({
  active,
  refreshTick = 0,
  onStatusChanged,
  onBadgeChange,
  onNotice,
}: {
  active: boolean
  refreshTick?: number
  onStatusChanged?(): void
  onBadgeChange?(summary: UpdateBadgeSummary): void
  onNotice?(notice: { text: string; error: boolean }): void
}) {
  const [overview, setOverview] = useState<UpdateOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [savingInterval, setSavingInterval] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [reconnectTimedOut, setReconnectTimedOut] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [logOpen, setLogOpen] = useState(false)

  const pollTimer = useRef<number | null>(null)
  const reconnectStartedAt = useRef<number | null>(null)
  const lastPhaseRef = useRef<UpdateProgressSnapshot['phase'] | null>(null)
  const logRef = useRef<HTMLPreElement | null>(null)
  const loadedOnceRef = useRef(false)
  const mountedRef = useRef(true)
  const activeRef = useRef(active)
  activeRef.current = active
  const overviewRef = useRef<UpdateOverview | null>(overview)
  overviewRef.current = overview
  const sessionGenRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const onStatusChangedRef = useRef(onStatusChanged)
  onStatusChangedRef.current = onStatusChanged
  const onBadgeChangeRef = useRef(onBadgeChange)
  onBadgeChangeRef.current = onBadgeChange
  const lastBadgeKeyRef = useRef('')

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      sessionGenRef.current += 1
    }
  }, [])

  const emitBadgeSummary = useCallback((summary: UpdateBadgeSummary) => {
    const callback = onBadgeChangeRef.current
    if (!callback) return
    const key = `${summary.version}:${summary.commit ?? ''}:${summary.branch ?? ''}:${summary.active}:${summary.hasUpdate}:${summary.incoming}:${summary.canRollback}:${summary.checkIntervalMinutes ?? ''}`
    if (key === lastBadgeKeyRef.current) return
    lastBadgeKeyRef.current = key
    callback(summary)
  }, [])

  const emitBadge = useCallback((next: UpdateOverview) => {
    const incoming = next.lastCheck && !next.lastCheck.upToDate ? next.lastCheck.incoming : 0
    emitBadgeSummary({
      version: next.installed.version,
      commit: next.installed.commit,
      branch: next.installed.branch && next.installed.branch !== 'HEAD' ? next.installed.branch : undefined,
      active: next.active,
      hasUpdate: incoming > 0,
      incoming,
      canRollback: Boolean(next.rollbackTarget),
      checkIntervalMinutes: next.checkIntervalMinutes,
    })
  }, [emitBadgeSummary])

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== null) {
      window.clearTimeout(pollTimer.current)
      pollTimer.current = null
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
  }, [])

  const fetchStatus = useCallback(async (fromPoll: boolean, gen: number): Promise<UpdateOverview | null> => {
    if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return null
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
    const controller = new AbortController()
    abortControllerRef.current = controller
    try {
      const next = await api<UpdateOverview>('update-status', {}, controller.signal)
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return null
      reconnectStartedAt.current = null
      setReconnecting(false)
      setReconnectTimedOut(false)
      setError(null)
      setOverview(next)
      emitBadge(next)

      const prevPhase = lastPhaseRef.current
      const nextPhase = next.run?.phase ?? null
      lastPhaseRef.current = nextPhase
      if ((prevPhase === 'running' || prevPhase === 'restarting') && (nextPhase === 'succeeded' || nextPhase === 'failed')) {
        onStatusChangedRef.current?.()
      }
      return next
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return null
      if (fromPoll && (lastPhaseRef.current === 'running' || lastPhaseRef.current === 'restarting')) {
        if (reconnectStartedAt.current === null) reconnectStartedAt.current = Date.now()
        const elapsed = Date.now() - reconnectStartedAt.current
        if (elapsed < RECONNECT_WINDOW_MS) {
          setReconnecting(true)
          return null
        }
        reconnectStartedAt.current = null
        setReconnecting(false)
        setReconnectTimedOut(true)
        setOverview((cur) => cur ? { ...cur, active: false } : cur)
        setError('Milo did not come back online within 90 seconds. Check `milo service logs` on the host.')
        return null
      }
      setError(message(err))
      return null
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
    }
  }, [emitBadge])

  const schedulePoll = useCallback((gen: number) => {
    stopPolling()
    if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
    pollTimer.current = window.setTimeout(async () => {
      pollTimer.current = null
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
      const next = await fetchStatus(true, gen)
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
      const stillActive = next
        ? next.active
        : reconnectStartedAt.current !== null && Date.now() - reconnectStartedAt.current < RECONNECT_WINDOW_MS
      if (stillActive) schedulePoll(gen)
    }, POLL_INTERVAL_MS)
  }, [fetchStatus, stopPolling])

  useEffect(() => {
    void refreshTick
    const gen = ++sessionGenRef.current
    if (!active) {
      stopPolling()
      reconnectStartedAt.current = null
      setReconnecting(false)
      return
    }
    const allowReconnect =
      reconnectStartedAt.current !== null
      || lastPhaseRef.current === 'running'
      || lastPhaseRef.current === 'restarting'
    if (!loadedOnceRef.current) setLoading(true)
    void fetchStatus(allowReconnect, gen).then((next) => {
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
      loadedOnceRef.current = true
      setLoading(false)
      const stillActive = next
        ? next.active
        : reconnectStartedAt.current !== null && Date.now() - reconnectStartedAt.current < RECONNECT_WINDOW_MS
      if (stillActive) {
        schedulePoll(gen)
      }
    })
    return () => {
      sessionGenRef.current += 1
      stopPolling()
    }
  }, [active, refreshTick, fetchStatus, schedulePoll, stopPolling])

  const run = overview?.run ?? null
  const isRunning = Boolean(overview?.active || reconnecting)

  // Tick elapsed counters smoothly while a run is active and visible.
  useEffect(() => {
    if (!active || !isRunning) return
    const timer = window.setInterval(() => setNow(Date.now()), 200)
    return () => window.clearInterval(timer)
  }, [active, isRunning])

  const logCount = run?.logs.length ?? 0
  // Keep the expanded build log pinned to the newest line during active builds.
  useEffect(() => {
    if (!logOpen || logCount === 0 || !logRef.current) return
    logRef.current.scrollTop = logRef.current.scrollHeight
  }, [logOpen, logCount])

  async function handleIntervalChange(nextValue: string): Promise<void> {
    const minutes = Number(nextValue) as UpdateCheckIntervalMinutes
    const gen = sessionGenRef.current
    setSavingInterval(true)
    setError(null)
    try {
      const saved = await api<{ checkIntervalMinutes: UpdateCheckIntervalMinutes; summary: UpdateBadgeSummary }>('update-preferences', {
        checkIntervalMinutes: minutes,
      })
      if (!mountedRef.current || gen !== sessionGenRef.current) return
      setOverview((cur) => cur ? { ...cur, checkIntervalMinutes: saved.checkIntervalMinutes } : cur)
      emitBadgeSummary(saved.summary)
      onNotice?.({
        text: saved.checkIntervalMinutes === 0
          ? 'Automatic update checks turned off.'
          : `Checking for updates ${formatCheckIntervalLabel(saved.checkIntervalMinutes).toLowerCase()}.`,
        error: false,
      })
    } catch (err) {
      if (mountedRef.current && gen === sessionGenRef.current) setError(message(err))
    } finally {
      if (mountedRef.current) setSavingInterval(false)
    }
  }

  async function handleCheck(): Promise<void> {
    const gen = sessionGenRef.current
    setChecking(true)
    setError(null)
    try {
      const result = await api<UpdateOverview['lastCheck']>('update-check')
      if (!mountedRef.current || gen !== sessionGenRef.current) return
      const current = overviewRef.current
      const nextOverview = current ? { ...current, lastCheck: result } : null
      setOverview((cur) => cur ? { ...cur, lastCheck: result } : cur)
      if (nextOverview) emitBadge(nextOverview)
      onStatusChangedRef.current?.()
      if (result?.upToDate) {
        onNotice?.({ text: 'Milo is up to date.', error: false })
      } else if (result && result.incoming > 0) {
        onNotice?.({ text: `${result.incoming} new commit${result.incoming === 1 ? '' : 's'} available.`, error: false })
      }
    } catch (err) {
      if (mountedRef.current && gen === sessionGenRef.current) setError(message(err))
    } finally {
      if (mountedRef.current) setChecking(false)
    }
  }

  async function handleStart(force = false): Promise<void> {
    if (force) {
      const ok = await confirm({
        title: 'Rebuild current commit?',
        message: 'Milo will reinstall dependencies, rebuild both the server and web UI in a staging worktree, and restart the service when finished.',
        confirmLabel: 'Rebuild',
      })
      if (!ok) return
    }
    const gen = sessionGenRef.current
    setLaunching(true)
    setError(null)
    setReconnectTimedOut(false)
    reconnectStartedAt.current = null
    try {
      const started = await api<{ id: string; run: UpdateProgressSnapshot }>('update-start', force ? { force: true } : {})
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
      lastPhaseRef.current = started.run.phase
      setOverview((cur) => cur ? { ...cur, active: true, canUpdate: false, canRollback: false, run: started.run } : cur)
      schedulePoll(gen)
    } catch (err) {
      if (mountedRef.current) setError(message(err))
    } finally {
      if (mountedRef.current) setLaunching(false)
    }
  }

  async function handleRollback(): Promise<void> {
    const target = overview?.rollbackTarget
    if (!target) return
    const ok = await confirm({
      title: 'Roll back Milo?',
      message: `Restore the previous local release (${target.toCommit}${target.toBranch ? ` on ${target.toBranch}` : ''}) and restart the service. Your Sessions, memory, and settings stay untouched.`,
      confirmLabel: 'Roll back',
      tone: 'danger',
    })
    if (!ok) return
    const gen = sessionGenRef.current
    setLaunching(true)
    setError(null)
    setReconnectTimedOut(false)
    reconnectStartedAt.current = null
    try {
      const started = await api<{ id: string; run: UpdateProgressSnapshot }>('update-rollback')
      if (!mountedRef.current || !activeRef.current || gen !== sessionGenRef.current) return
      lastPhaseRef.current = started.run.phase
      setOverview((cur) => cur ? { ...cur, active: true, canUpdate: false, canRollback: false, run: started.run } : cur)
      schedulePoll(gen)
    } catch (err) {
      if (mountedRef.current) setError(message(err))
    } finally {
      if (mountedRef.current) setLaunching(false)
    }
  }

  const installed = overview?.installed
  const lastCheck = overview?.lastCheck ?? null
  const service = overview?.service
  const hasIncoming = Boolean(lastCheck && !lastCheck.upToDate && !lastCheck.diverged && lastCheck.incoming > 0)
  const isUpToDate = Boolean(lastCheck?.upToDate && !lastCheck.diverged)
  const isFinishedSuccess = run?.phase === 'succeeded' && !isRunning
  const isRecentSuccess = isRecentSuccessfulUpdate(run, now, isRunning)
  const isFinishedFailed = run?.phase === 'failed' && !isRunning
  const showUpdatedReload = Boolean(
    isRecentSuccess
    && run
    && run.outcome !== 'up-to-date'
    && !run.restartRequired
    && run.fromCommit !== run.toCommit,
  )

  // Refresh the clock periodically while a recent success is shown so the hero reverts after 15 minutes.
  useEffect(() => {
    if (!active || !isRecentSuccess) return
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [active, isRecentSuccess])

  const progressPercent = isRunning
    ? Math.max(4, run?.percent ?? 4)
    : isFinishedSuccess
      ? 100
      : isFinishedFailed
        ? Math.max(4, run?.percent ?? 8)
        : 0

  const elapsedMs = run
    ? (run.durationMs !== undefined && !isRunning ? run.durationMs : Math.max(0, now - run.startedAt))
    : 0

  let heroTone: 'neutral' | 'ready' | 'running' | 'success' | 'error' | 'warn' = 'neutral'
  let heroTitle = `Milo ${installed?.version ?? ''}`.trim()
  let heroSubtitle = 'Check GitHub for new commits and updates.'

  if (reconnecting) {
    heroTone = 'warn'
    heroTitle = 'Restarting Milo…'
    heroSubtitle = 'Waiting for the updated server to come back online.'
  } else if (isRunning && run) {
    heroTone = 'running'
    heroTitle = run.mode === 'rollback' ? 'Rolling back Milo…' : 'Updating Milo…'
    heroSubtitle = run.label || 'Preparing release…'
  } else if (isFinishedFailed && run) {
    heroTone = 'error'
    heroTitle = run.mode === 'rollback' ? 'Rollback failed' : 'Update failed'
    heroSubtitle = run.error || 'See the build log below for details.'
  } else if (hasIncoming && lastCheck) {
    heroTone = 'ready'
    heroTitle = `${lastCheck.incoming} new commit${lastCheck.incoming === 1 ? '' : 's'} available`
    heroSubtitle = `${lastCheck.currentCommit} → ${lastCheck.remoteCommit}${lastCheck.branch ? ` on ${lastCheck.branch}` : ''}`
  } else if (isRecentSuccess && run) {
    heroTone = 'success'
    const label = updateOutcomeLabel(run.outcome)
    heroTitle = run.outcome === 'up-to-date'
      ? 'Already up to date'
      : `${label}${run.toCommit ? ` to ${run.toCommit}` : ''}`
    heroSubtitle = run.restartRequired
      ? 'Installed on disk. Restart `milo serve` to load the new build.'
      : run.durationMs !== undefined
        ? `Completed in ${formatUpdateDuration(run.durationMs)}.`
        : 'Running the latest installed build.'
  } else if (lastCheck?.diverged) {
    heroTone = 'warn'
    heroTitle = 'Branch has diverged'
    heroSubtitle = lastCheck.disabledReason ?? 'Resolve the branches in a terminal before updating.'
  } else if (isUpToDate && lastCheck) {
    heroTone = 'success'
    heroTitle = 'Up to date'
    heroSubtitle = `Checked ${relativeTime(lastCheck.checkedAt)}${lastCheck.branch ? ` on ${lastCheck.branch}` : ''}`
  } else if (overview && !overview.canUpdate && overview.disabledReason) {
    heroTone = 'warn'
    heroTitle = installed?.dirty ? 'Uncommitted changes' : 'Updates unavailable'
    heroSubtitle = overview.disabledReason
  }

  const logText = run?.logs.join('\n') ?? ''
  const logCopy = useCopy(logText)

  if (loading && !overview) {
    return <p className="settings-loading">Reading installation status…</p>
  }

  return (
    <div className="settings-groups-stack upd-stack">
      {error && !reconnecting && (
        <div className="upd-banner is-error" role="alert">
          <Icon name="alert-circle" size={16} />
          <span>{error}</span>
          <button
            type="button"
            className="upd-banner-dismiss"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      {/* ── Hero status card ─────────────────────────────────────────── */}
      <div className={`upd-hero is-${heroTone}`}>
        {isRunning && (
          <div className="upd-hero-rail" aria-hidden="true">
            <div
              className="upd-hero-rail-fill is-animated"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        )}

        <div className="upd-hero-main">
          <div className="upd-hero-identity">
            <div className={`upd-mark-shell${isRunning ? ' is-pulsing' : ''}`}>
              <MiloMark size={26} />
              {heroTone === 'success' && !isRunning && (
                <span className="upd-mark-badge is-success" aria-hidden="true">
                  <Icon name="check" size={10} />
                </span>
              )}
              {heroTone === 'ready' && !isRunning && (
                <span className="upd-mark-badge is-ready" aria-hidden="true">
                  <Icon name="arrow-down" size={10} />
                </span>
              )}
              {heroTone === 'error' && !isRunning && (
                <span className="upd-mark-badge is-error" aria-hidden="true">
                  <Icon name="x" size={10} />
                </span>
              )}
            </div>

            <div className="upd-hero-copy">
              <div className="upd-hero-title-row">
                <h3 className="upd-hero-title">{heroTitle}</h3>
                {isRunning && (
                  <span className="upd-hero-percent mono">{progressPercent}%</span>
                )}
              </div>
              <p className="upd-hero-subtitle">{heroSubtitle}</p>
            </div>
          </div>

          <div className="upd-hero-actions">
            {showUpdatedReload && (
              <button
                className="button primary settings-btn-sm"
                type="button"
                onClick={() => window.location.reload()}
              >
                <Icon name="refresh" size={14} />
                Reload web app
              </button>
            )}

            {hasIncoming && !isRunning && (
              <button
                className="button primary settings-btn-sm"
                type="button"
                disabled={launching || checking || !overview?.canUpdate || !lastCheck?.canUpdate}
                onClick={() => void handleStart(false)}
              >
                <Icon name="download" size={14} />
                {launching ? 'Starting…' : `Update to ${lastCheck?.remoteCommit}`}
              </button>
            )}

            {isFinishedFailed && !isRunning && overview?.canUpdate && (
              <button
                className="button primary settings-btn-sm"
                type="button"
                disabled={launching}
                onClick={() => void handleStart(false)}
              >
                <Icon name="refresh" size={14} />
                {run?.mode === 'rollback' ? 'Retry rollback' : 'Retry update'}
              </button>
            )}

            {!isRunning && (
              <button
                className={`button settings-btn-sm${!hasIncoming && !isFinishedFailed && !showUpdatedReload ? ' primary' : ''}`}
                type="button"
                disabled={checking || launching || !installed?.isGitRepo}
                onClick={() => void handleCheck()}
              >
                <Icon name="refresh" size={14} className={checking ? 'upd-spin' : undefined} />
                {checking ? 'Checking…' : lastCheck ? 'Check again' : 'Check for updates'}
              </button>
            )}
          </div>
        </div>

        {/* Chips row: version, commit, branch, service mode */}
        <div className="upd-meta-strip">
          {installed && <span className="upd-chip mono">v{installed.version}</span>}
          {installed?.commit && (
            <CopyChip
              value={installed.fullCommit ?? installed.commit}
              label={installed.commit}
              title="Copy full commit SHA"
            />
          )}
          {installed?.branch && installed.branch !== 'HEAD' && (
            <span className="upd-chip">
              <Icon name="branch" size={12} />
              <span>{installed.branch}</span>
            </span>
          )}
          {installed?.commitDate && (
            <span className="upd-chip">{installed.commitDate.slice(0, 10)}</span>
          )}
          {service && (
            <span className={`upd-chip${service.running ? ' is-live' : ''}`}>
              <span className={`upd-live-dot${service.running ? ' is-live' : ''}`} aria-hidden="true" />
              <span>{serviceLabel(service)}</span>
            </span>
          )}
        </div>

        {/* Reconnecting banner while milo serve restarts */}
        {reconnecting && (
          <div className="upd-reconnect-strip" role="status">
            <span className="upd-step-dot is-running" aria-hidden="true" />
            <span>Reconnecting while Milo restarts…</span>
          </div>
        )}

        {/* Restart required callout for manually started servers */}
        {isFinishedSuccess && run?.restartRequired && !reconnecting && (
          <div className="upd-manual-restart" role="status">
            <Icon name="terminal" size={15} />
            <span>Milo is not running as a managed service. Restart <code>milo serve</code> to load the new build.</span>
            <CopyChip value="milo serve" label="Copy" title="Copy restart command" />
          </div>
        )}

        {/* Timed out waiting after restart */}
        {reconnectTimedOut && (
          <div className="upd-manual-restart is-error" role="alert">
            <Icon name="alert-circle" size={15} />
            <span>Could not reconnect after restart. Run <code>milo service logs</code> to inspect startup output.</span>
          </div>
        )}
      </div>

      {/* ── Live / latest run pipeline ───────────────────────────────── */}
      {run && run.steps.length > 0 && (() => {
        const collapseProgress = shouldCollapseUpdateProgress(run, isRunning)
        const rangeLabel = run.fromCommit && run.toCommit
          ? (run.fromCommit === run.toCommit ? run.toCommit : `${run.fromCommit} → ${run.toCommit}`)
          : undefined
        const durationLabel = formatUpdateDuration(elapsedMs)
        const meta = (
          <span className="upd-group-meta">
            {rangeLabel && <span className="mono">{rangeLabel}</span>}
            <span className="mono">{durationLabel}</span>
          </span>
        )
        const lastNote = run.notes.length > 0 ? run.notes[run.notes.length - 1] : undefined
        const pipelineBody = (
          <div className="upd-pipeline">
            <div className="upd-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}>
              <div
                className={`upd-progress-fill is-${heroTone === 'neutral' ? 'running' : heroTone}${isRunning ? ' is-animated' : ''}`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <ol className="upd-steps">
              {run.steps.map((step) => {
                const stepMs = step.durationMs !== undefined
                  ? step.durationMs
                  : step.status === 'running' && step.startedAt !== undefined
                    ? Math.max(0, now - step.startedAt)
                    : undefined
                return (
                  <li className={`upd-step is-${step.status}`} key={step.id}>
                    <div className="upd-step-marker">
                      <StepIcon status={step.status} />
                    </div>
                    <div className="upd-step-body">
                      <span className="upd-step-label">{step.label}</span>
                      {step.detail && <span className="upd-step-detail">{step.detail}</span>}
                    </div>
                    {stepMs !== undefined && (
                      <span className="upd-step-time mono">{formatUpdateDuration(stepMs)}</span>
                    )}
                  </li>
                )
              })}
            </ol>

            {run.logs.length > 0 && (
              <div className="upd-log-wrap">
                <Disclosure
                  label="Build log"
                  meta={`${run.logs.length} line${run.logs.length === 1 ? '' : 's'}`}
                  defaultOpen={isFinishedFailed}
                  onToggle={setLogOpen}
                >
                  <div className="upd-log-box">
                    <div className="upd-log-actions">
                      <button
                        type="button"
                        className="an-copy-btn"
                        onClick={logCopy.copy}
                      >
                        <Icon name={logCopy.state === 'copied' ? 'check' : 'copy'} size={13} />
                        <span>{logCopy.state === 'copied' ? 'Copied' : 'Copy log'}</span>
                      </button>
                    </div>
                    <pre ref={logRef} className="upd-log-pre">{logText}</pre>
                  </div>
                </Disclosure>
              </div>
            )}
          </div>
        )

        if (collapseProgress) {
          return (
            <div className="upd-history-disclosure">
              <Disclosure
                key={run.id}
                label={run.mode === 'rollback' ? 'Last rollback' : 'Last update'}
                meta={meta}
                defaultOpen={false}
              >
                <div className="upd-history-body">
                  {pipelineBody}
                  {lastNote && <p className="settings-group-footer upd-history-note">{lastNote}</p>}
                </div>
              </Disclosure>
            </div>
          )
        }

        return (
          <SettingsGroup
            title={run.mode === 'rollback' ? 'Rollback progress' : 'Update progress'}
            meta={meta}
            footer={lastNote}
          >
            {pipelineBody}
          </SettingsGroup>
        )
      })()}

      {/* ── Incoming commits (before update) ─────────────────────────── */}
      {hasIncoming && lastCheck && !isRunning && (
        <CommitList
          title="Incoming changes"
          commits={lastCheck.commits}
          incoming={lastCheck.incoming}
          fromCommit={lastCheck.currentCommit}
          toCommit={lastCheck.remoteCommit}
        />
      )}

      {/* ── Installed commits (after update) ─────────────────────────── */}
      {!hasIncoming && isRecentSuccess && run && run.commits.length > 0 && (
        <CommitList
          title="Installed changes"
          commits={run.commits}
          incoming={run.incoming}
          fromCommit={run.fromCommit}
          toCommit={run.toCommit}
        />
      )}

      {/* ── Maintenance & rollback ───────────────────────────────────── */}
      <SettingsGroup
        title="Recovery & maintenance"
        footer="Updates build in an isolated Git worktree and keep one previous release locally. Your Sessions, memory, and settings are never modified."
      >
        <SettingRow
          label="Automatic checks"
          description={
            lastCheck
              ? `Last checked ${relativeTime(lastCheck.checkedAt)} — fetches commit counts without touching your files.`
              : 'Fetches commit counts from GitHub without touching your files.'
          }
          htmlFor="update-check-interval"
          disabled={!installed?.isGitRepo}
        >
          <Select
            id="update-check-interval"
            label="Automatic update check interval"
            value={String(overview?.checkIntervalMinutes ?? 15)}
            choices={UPDATE_CHECK_INTERVAL_OPTIONS.map((minutes) => ({
              value: String(minutes),
              label: formatCheckIntervalLabel(minutes),
            }))}
            onChange={(next) => void handleIntervalChange(next)}
            disabled={!installed?.isGitRepo || savingInterval}
            className="upd-interval-select"
          />
        </SettingRow>

        <SettingRow
          label="Previous release"
          description={
            overview?.rollbackTarget
              ? `${overview.rollbackTarget.fromCommit} → ${overview.rollbackTarget.toCommit}${overview.rollbackTarget.toBranch ? ` on ${overview.rollbackTarget.toBranch}` : ''}`
              : 'No previous local release is saved yet.'
          }
          disabled={!overview?.rollbackTarget}
        >
          <button
            className="button settings-btn-sm"
            type="button"
            disabled={!overview?.canRollback || launching || isRunning}
            onClick={() => void handleRollback()}
          >
            Roll back
          </button>
        </SettingRow>

        <SettingRow
          label="Rebuild current commit"
          description="Reinstall dependencies and rebuild the server and web UI without changing commits."
          disabled={!overview?.canUpdate}
        >
          <button
            className="button settings-btn-sm"
            type="button"
            disabled={!overview?.canUpdate || launching || isRunning}
            onClick={() => void handleStart(true)}
          >
            Rebuild
          </button>
        </SettingRow>

        {installed?.installRoot && (
          <SettingRow
            label="Install folder"
            description={<code className="upd-path">{installed.installRoot}</code>}
          >
            <CopyChip value={installed.installRoot} label="Copy path" title="Copy installation directory" />
          </SettingRow>
        )}
      </SettingsGroup>
    </div>
  )
}
