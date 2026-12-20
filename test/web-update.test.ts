import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeUpdatePercent,
  createInitialSteps,
  formatCheckIntervalLabel,
  formatUpdateCount,
  formatUpdateDuration,
  isRecentSuccessfulUpdate,
  isUpdateCheckIntervalMinutes,
  parseCommitLine,
  parseCommitList,
  shouldCollapseUpdateProgress,
  UPDATE_SUCCESS_DISPLAY_MS,
  updateOutcomeLabel,
} from '../src/core/update.js'
import {
  MISSING_PID_GRACE_MS,
  readUpdateStatus,
  UpdateStatusReporter,
  updateStatusFilePath,
  writeJsonAtomic,
} from '../src/bin/update-status.js'
import { runUpdate } from '../src/bin/update.js'
import { WebUpdateSettings, type UpdateSpawnRequest } from '../src/gateways/web/settings/update.js'

describe('update core helpers', () => {
  it('parses conventional and plain git commit lines', () => {
    expect(parseCommitLine('3429a10 settings: offer browser extension updates')).toEqual({
      hash: '3429a10',
      area: 'settings',
      subject: 'offer browser extension updates',
    })
    expect(parseCommitLine('abcdef1 initial commit')).toEqual({
      hash: 'abcdef1',
      subject: 'initial commit',
    })
    expect(parseCommitLine('deadbeef')).toEqual({
      hash: 'deadbeef',
      subject: '',
    })
    expect(parseCommitLine('   ')).toBeNull()
  })

  it('caps parsed commit lists to the requested limit', () => {
    const raw = [
      'aaa1111 ui: first',
      'bbb2222 api: second',
      'ccc3333 core: third',
    ].join('\n')
    const commits = parseCommitList(raw, 2)
    expect(commits).toHaveLength(2)
    expect(commits[0]?.hash).toBe('aaa1111')
    expect(commits[1]?.area).toBe('api')
  })

  it('computes smooth completion percentages including skipped steps', () => {
    const steps = createInitialSteps('update')
    expect(computeUpdatePercent('update', steps, 'running')).toBe(2)

    steps[0]!.status = 'done' // fetch (8)
    const afterFetch = computeUpdatePercent('update', steps, 'running')
    expect(afterFetch).toBeGreaterThan(2)

    for (const step of steps) {
      step.status = step.id === 'build-web' ? 'skipped' : 'done'
    }
    expect(computeUpdatePercent('update', steps, 'running')).toBe(99)
    expect(computeUpdatePercent('update', steps, 'succeeded')).toBe(100)
  })

  it('formats durations, counts, interval labels, and outcome labels concisely', () => {
    expect(formatUpdateDuration(4200)).toBe('4.2s')
    expect(formatUpdateDuration(65_000)).toBe('1m 05s')
    expect(formatUpdateDuration(undefined)).toBe('')
    expect(formatUpdateCount(0)).toBe('')
    expect(formatUpdateCount(4)).toBe('4')
    expect(formatUpdateCount(99)).toBe('99')
    expect(formatUpdateCount(142)).toBe('99+')
    expect(formatCheckIntervalLabel(0)).toBe('Off')
    expect(formatCheckIntervalLabel(15)).toBe('Every 15 min')
    expect(formatCheckIntervalLabel(60)).toBe('Every hour')
    expect(isUpdateCheckIntervalMinutes(30)).toBe(true)
    expect(isUpdateCheckIntervalMinutes(7)).toBe(false)
    expect(updateOutcomeLabel('updated')).toBe('Updated')
    expect(updateOutcomeLabel('rolled-back')).toBe('Rolled back')
    expect(updateOutcomeLabel('up-to-date')).toBe('Up to date')
  })
})

describe('update status reporter and stale detection', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function temp(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-update-status-test-'))
    dirs.push(dir)
    return dir
  }

  it('persists step transitions, strips ANSI from logs, and finishes cleanly', () => {
    const dir = temp()
    const file = updateStatusFilePath(dir)
    const reporter = new UpdateStatusReporter(file, 'run-1', 'update', process.pid)

    reporter.startStep('fetch', 'Fetching changes')
    reporter.appendLog('\x1b[32mFetching origin\x1b[0m')
    reporter.finishStep('fetch', 'Fetched changes')
    reporter.skipStep('build-web', 'No web UI changes')
    reporter.setTarget({
      fromCommit: '1111111',
      toCommit: '2222222',
      branch: 'main',
      incoming: 1,
      commits: [{ hash: '2222222', area: 'web', subject: 'add updates screen' }],
    })
    reporter.succeed('updated', { serviceRestarted: true, restartRequired: false })
    reporter.dispose()

    const snapshot = readUpdateStatus(file)
    expect(snapshot?.phase).toBe('succeeded')
    expect(snapshot?.percent).toBe(100)
    expect(snapshot?.outcome).toBe('updated')
    expect(snapshot?.serviceRestarted).toBe(true)
    expect(snapshot?.logs).toEqual(['Fetching origin'])
    expect(snapshot?.steps.find((s) => s.id === 'build-web')?.status).toBe('skipped')
    expect(snapshot?.commits[0]?.area).toBe('web')
  })

  it('marks a running snapshot whose worker PID disappeared as failed and stale', () => {
    const dir = temp()
    const file = updateStatusFilePath(dir)
    writeJsonAtomic(file, {
      id: 'dead-run',
      mode: 'update',
      phase: 'running',
      startedAt: Date.now() - 5_000,
      percent: 42,
      pid: 999_999_991,
      commits: [],
      steps: createInitialSteps('update'),
      notes: [],
      logs: [],
    })

    const snapshot = readUpdateStatus(file)
    expect(snapshot?.phase).toBe('failed')
    expect(snapshot?.workerStale).toBe(true)
    expect(snapshot?.error).toContain('exited unexpectedly')
  })

  it('marks a PID-less running snapshot as failed and stale after the grace period', () => {
    const dir = temp()
    const file = updateStatusFilePath(dir)
    const base = {
      id: 'no-pid-run',
      mode: 'update',
      phase: 'running',
      percent: 5,
      commits: [],
      steps: createInitialSteps('update'),
      notes: [],
      logs: [],
    }

    writeJsonAtomic(file, { ...base, startedAt: Date.now() - 1_000 })
    const fresh = readUpdateStatus(file)
    expect(fresh?.phase).toBe('running')
    expect(fresh?.workerStale).toBeUndefined()

    writeJsonAtomic(file, { ...base, startedAt: Date.now() - MISSING_PID_GRACE_MS - 1_000 })
    const stale = readUpdateStatus(file)
    expect(stale?.phase).toBe('failed')
    expect(stale?.workerStale).toBe(true)
    expect(stale?.error).toContain('did not report a running process')

    // Invalid or wildly future timestamps must not keep a PID-less run active indefinitely.
    writeJsonAtomic(file, { ...base, startedAt: Date.now() + MISSING_PID_GRACE_MS + 10_000 })
    expect(readUpdateStatus(file)?.phase).toBe('failed')
    writeJsonAtomic(file, { ...base, startedAt: 0 })
    expect(readUpdateStatus(file)?.phase).toBe('failed')
  })
})

describe('WebUpdateSettings controller', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }

  function fixture() {
    const parent = mkdtempSync(path.join(tmpdir(), 'milo-web-update-test-'))
    dirs.push(parent)
    const origin = path.join(parent, 'origin')
    const root = path.join(parent, 'install')
    mkdirSync(origin)
    git(origin, 'init', '-b', 'main')
    git(origin, 'config', 'user.email', 'test@example.com')
    git(origin, 'config', 'user.name', 'Milo Tests')
    writeFileSync(path.join(origin, 'package.json'), JSON.stringify({ name: 'milo', version: '0.1.0' }))
    git(origin, 'add', '.')
    git(origin, 'commit', '-m', 'core: initial')
    git(parent, 'clone', origin, root)
    git(root, 'config', 'user.email', 'test@example.com')
    git(root, 'config', 'user.name', 'Milo Tests')
    return {
      origin,
      root,
      pushCommit(message: string, file = 'README.md', content = message) {
        writeFileSync(path.join(origin, file), content)
        git(origin, 'add', '.')
        git(origin, 'commit', '-m', message)
      },
    }
  }

  it('reports up-to-date and incoming commits, caches the result, and updates the badge summary', async () => {
    const f = fixture()
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'systemd', installed: true, running: true, system: false }),
    })

    const initial = await controller.status()
    expect(initial.canUpdate).toBe(true)
    expect(initial.service.running).toBe(true)
    expect(initial.lastCheck).toBeNull()

    const upToDate = await controller.check()
    expect(upToDate.upToDate).toBe(true)
    expect(upToDate.incoming).toBe(0)
    expect((await controller.badgeSummary()).hasUpdate).toBe(false)

    f.pushCommit('settings: add update screen')
    const available = await controller.check()
    expect(available.upToDate).toBe(false)
    expect(available.incoming).toBe(1)
    expect(available.commits[0]).toMatchObject({ area: 'settings', subject: 'add update screen' })

    const badge = await controller.badgeSummary()
    expect(badge.hasUpdate).toBe(true)
    expect(badge.incoming).toBe(1)
    expect((await controller.status()).lastCheck?.incoming).toBe(1)
  })

  it('blocks updates when the checkout has uncommitted changes', async () => {
    const f = fixture()
    writeFileSync(path.join(f.root, 'dirty.txt'), 'uncommitted')
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'none', installed: false, running: false, system: false }),
    })

    const status = await controller.status()
    expect(status.canUpdate).toBe(false)
    expect(status.disabledReason).toContain('uncommitted changes')
    await expect(controller.start()).rejects.toThrow('uncommitted changes')
  })

  it('spawns a worker once and refuses concurrent updates while one is active', async () => {
    const f = fixture()
    const spawned: UpdateSpawnRequest[] = []
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'systemd', installed: true, running: true, system: false }),
      spawnWorker: async (request) => {
        spawned.push(request)
        return process.pid
      },
    })

    const launched = await controller.start({ force: true })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.force).toBe(true)
    expect(spawned[0]?.mode).toBe('update')
    expect(launched.run.phase).toBe('running')

    await expect(controller.start()).rejects.toThrow('in progress')
  })

  it('rejects simultaneous start calls while launch is awaiting async checks', async () => {
    const f = fixture()
    const spawned: UpdateSpawnRequest[] = []
    let releaseDetect: (() => void) | undefined
    const detectEntered = new Promise<void>((resolve) => {
      releaseDetect = resolve
    })
    let allowDetect: (() => void) | undefined
    const detectGate = new Promise<void>((resolve) => {
      allowDetect = resolve
    })
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectServiceAsync: async () => {
        releaseDetect?.()
        await detectGate
        return { kind: 'systemd', installed: true, running: true, system: false }
      },
      spawnWorker: async (request) => {
        spawned.push(request)
        return process.pid
      },
    })

    const first = controller.start({ force: true })
    await detectEntered
    const second = controller.start({ force: true })
    allowDetect?.()

    const results = await Promise.allSettled([first, second])
    expect(results[0]?.status).toBe('fulfilled')
    expect(results[1]?.status).toBe('rejected')
    expect(spawned).toHaveLength(1)
  })

  it('refuses rollback when no previous release is saved', async () => {
    const f = fixture()
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'none', installed: false, running: false, system: false }),
    })

    await expect(controller.rollback()).rejects.toThrow('No previous Milo release')
  })

  it('writes structured status from runUpdate when statusFile is provided', async () => {
    const f = fixture()
    const statusFile = path.join(f.root, '.git', 'milo-update', 'status.json')
    const code = await runUpdate([], { out: () => {}, err: () => {} }, {
      installRoot: f.root,
      statusFile,
      runId: 'cli-test-run',
      refreshCompletions: () => {},
      restart: () => ({ installed: false, restarted: false }),
    })

    expect(code).toBe(0)
    const snapshot = readUpdateStatus(statusFile)
    expect(snapshot?.id).toBe('cli-test-run')
    expect(snapshot?.phase).toBe('succeeded')
    expect(snapshot?.outcome).toBe('up-to-date')
    expect(snapshot?.percent).toBe(100)
  })

  it('persists check interval preferences, rejects invalid values, and broadcasts changes', async () => {
    const f = fixture()
    const broadcasts: number[] = []
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'none', installed: false, running: false, system: false }),
      onBadgeChanged: (summary) => broadcasts.push(summary.checkIntervalMinutes ?? -1),
    })

    expect((await controller.status()).checkIntervalMinutes).toBe(15)
    await expect(controller.setPreferences({ checkIntervalMinutes: 7 })).rejects.toThrow('0, 15, 30, 60, 360')

    const saved = await controller.setPreferences({ checkIntervalMinutes: 60 })
    expect(saved.checkIntervalMinutes).toBe(60)
    expect(broadcasts).toEqual([60])
    expect((await controller.badgeSummary()).checkIntervalMinutes).toBe(60)
  })

  it('checks automatically in the background and broadcasts newly pushed commits', async () => {
    const f = fixture()
    f.pushCommit('feat: first push')
    f.pushCommit('feat: second push', 'NOTES.md', 'two')

    const updates: Array<{ incoming: number; hasUpdate: boolean }> = []
    let resolveDone: (() => void) | undefined
    const seen = new Promise<void>((resolve) => { resolveDone = resolve })
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      autoCheckInitialDelayMs: 25,
      detectService: () => ({ kind: 'none', installed: false, running: false, system: false }),
      onBadgeChanged: (summary) => {
        updates.push({ incoming: summary.incoming, hasUpdate: summary.hasUpdate })
        if (summary.incoming === 2) resolveDone?.()
      },
    })

    controller.startAutoCheck()
    try {
      await seen
    } finally {
      controller.stopAutoCheck()
    }

    expect(updates).toContainEqual({ incoming: 2, hasUpdate: true })
    expect((await controller.badgeSummary()).incoming).toBe(2)
  })

  it('coalesces concurrent status calls and caches informational service lookups until invalidated', async () => {
    const f = fixture()
    let serviceCalls = 0
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectServiceAsync: async () => {
        serviceCalls += 1
        return { kind: 'systemd', installed: true, running: true, system: false }
      },
    })

    const [a, b] = await Promise.all([controller.status(), controller.status()])
    expect(a.installed.commit).toBe(b.installed.commit)
    expect(serviceCalls).toBe(1)

    await controller.status()
    expect(serviceCalls).toBe(1)

    await controller.check()
    await controller.status()
    expect(serviceCalls).toBe(2)
  })

  it('does not let an in-flight status read repopulate the cache after invalidation', async () => {
    const f = fixture()
    let serviceCalls = 0
    let markFirstEntered: (() => void) | undefined
    let releaseFirst: (() => void) | undefined
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve })
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectServiceAsync: async () => {
        serviceCalls += 1
        if (serviceCalls === 1) {
          markFirstEntered?.()
          await new Promise<void>((done) => { releaseFirst = done })
          return { kind: 'systemd', installed: true, running: false, system: false }
        }
        return { kind: 'systemd', installed: true, running: true, system: false }
      },
    })

    const pendingStatus = controller.status()
    await firstEntered
    await controller.check()
    releaseFirst?.()

    const staleRead = await pendingStatus
    expect(staleRead.service.running).toBe(false)

    const freshRead = await controller.status()
    expect(freshRead.service.running).toBe(true)
    expect(serviceCalls).toBe(2)
  })

  it('reads fresh working-tree dirty state on launch even when status is cached', async () => {
    const f = fixture()
    const controller = new WebUpdateSettings({
      installRoot: f.root,
      detectService: () => ({ kind: 'none', installed: false, running: false, system: false }),
    })

    const cached = await controller.status()
    expect(cached.canUpdate).toBe(true)

    writeFileSync(path.join(f.root, 'uncommitted.txt'), 'dirty')
    await expect(controller.start()).rejects.toThrow('uncommitted changes')
  })
})

describe('update progress disclosure state', () => {
  it('collapses the pipeline only after a finished successful run', () => {
    expect(shouldCollapseUpdateProgress(null, false)).toBe(false)
    expect(shouldCollapseUpdateProgress({ phase: 'running' }, true)).toBe(false)
    expect(shouldCollapseUpdateProgress({ phase: 'restarting' }, true)).toBe(false)
    expect(shouldCollapseUpdateProgress({ phase: 'succeeded' }, true)).toBe(false)
    expect(shouldCollapseUpdateProgress({ phase: 'failed' }, false)).toBe(false)
    expect(shouldCollapseUpdateProgress({ phase: 'succeeded' }, false)).toBe(true)
  })

  it('highlights a finished successful run only within the 15-minute window', () => {
    const base = 1_000_000
    expect(isRecentSuccessfulUpdate(null, base, false)).toBe(false)
    expect(isRecentSuccessfulUpdate({ phase: 'succeeded', startedAt: base, finishedAt: base }, base + 1000, true)).toBe(false)
    expect(isRecentSuccessfulUpdate({ phase: 'failed', startedAt: base, finishedAt: base }, base + 1000, false)).toBe(false)
    expect(isRecentSuccessfulUpdate({ phase: 'succeeded', startedAt: base, finishedAt: base }, base + UPDATE_SUCCESS_DISPLAY_MS - 1, false)).toBe(true)
    expect(isRecentSuccessfulUpdate({ phase: 'succeeded', startedAt: base, finishedAt: base }, base + UPDATE_SUCCESS_DISPLAY_MS, false)).toBe(false)
    expect(isRecentSuccessfulUpdate({ phase: 'succeeded', startedAt: base }, base + UPDATE_SUCCESS_DISPLAY_MS + 1, false)).toBe(false)
  })
})
