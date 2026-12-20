import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import lockfile from 'proper-lockfile'
import { detectInstalledServiceAsync } from '../../../bin/service.js'
import type { Activation } from '../../../bin/update-activation.js'
import {
  isUpdateRunActive,
  readJsonIfPresent,
  readUpdateCheckCache,
  readUpdatePrefs,
  readUpdateStatus,
  UPDATE_RUN_ID_ENV,
  UPDATE_STATUS_FILE_ENV,
  updateStatusFilePath,
  writeJsonAtomic,
  writeUpdateCheckCache,
  writeUpdatePrefs,
} from '../../../bin/update-status.js'
import {
  createInitialUpdateSnapshot,
  DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES,
  isUpdateCheckIntervalMinutes,
  parseCommitList,
  UPDATE_CHECK_INTERVAL_OPTIONS,
  type UpdateBadgeSummary,
  type UpdateCheckIntervalMinutes,
  type UpdateCheckResult,
  type UpdateMode,
  type UpdateOverview,
  type UpdateProgressSnapshot,
  type UpdateReleaseSummary,
  type UpdateServiceInfo,
} from '../../../core/update.js'
import { findInstallRoot, readInstallVersion, readInstallVersionAsync, type InstallVersionInfo } from '../../../core/version.js'
import { errorMessage } from '../../../util/errors.js'

const execFileAsync = promisify(execFile)

const GIT_TIMEOUT_MS = 30_000
const LOCK_STALE_MS = 120_000
const AUTO_CHECK_INITIAL_DELAY_MS = 10_000
const INFO_CACHE_TTL_MS = 10_000

export interface UpdateSpawnRequest {
  installRoot: string
  stateDir: string
  statusFile: string
  runId: string
  mode: UpdateMode
  force: boolean
  service: UpdateServiceInfo
}

export interface WebUpdateDeps {
  installRoot?: string
  detectService?: () => UpdateServiceInfo
  detectServiceAsync?: () => Promise<UpdateServiceInfo>
  runGit?: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
  spawnWorker?: (request: UpdateSpawnRequest) => Promise<number | undefined>
  onBadgeChanged?: (summary: UpdateBadgeSummary) => void
  autoCheckInitialDelayMs?: number
}

async function defaultRunGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const code = typeof failed.code === 'number' ? failed.code : 1
    return {
      code,
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr: typeof failed.stderr === 'string' ? failed.stderr : failed.message ?? String(error),
    }
  }
}

function resolveCliCommand(root: string): string[] {
  const built = path.join(root, 'dist', 'bin', 'cli.js')
  if (existsSync(built)) return [process.execPath, built]
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const source = path.join(root, 'src', 'bin', 'cli.ts')
  if (existsSync(tsxCli) && existsSync(source)) return [process.execPath, tsxCli, source]
  return [process.execPath, built]
}

const FORWARDED_ENV_KEYS = [
  'HOME',
  'PATH',
  'MILO_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'GIT_SSH_COMMAND',
  'SSH_AUTH_SOCK',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
] as const

async function trySystemdRun(
  command: string[],
  request: UpdateSpawnRequest,
): Promise<boolean> {
  const unitName = `milo-update-${request.runId.slice(0, 8)}-${Date.now().toString(36)}`
  const args = [
    ...(request.service.system ? [] : ['--user']),
    '--no-block',
    '--collect',
    `--unit=${unitName}`,
    `--working-directory=${request.installRoot}`,
    `--setenv=${UPDATE_STATUS_FILE_ENV}=${request.statusFile}`,
    `--setenv=${UPDATE_RUN_ID_ENV}=${request.runId}`,
    '--setenv=NODE_ENV=development',
  ]
  for (const key of FORWARDED_ENV_KEYS) {
    const value = process.env[key]
    if (value) args.push(`--setenv=${key}=${value}`)
  }
  args.push(...command)
  try {
    await execFileAsync('systemd-run', args, {
      cwd: request.installRoot,
      timeout: 5_000,
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

async function defaultSpawnWorker(request: UpdateSpawnRequest): Promise<number | undefined> {
  const base = resolveCliCommand(request.installRoot)
  const cliArgs = ['update']
  if (request.mode === 'rollback') cliArgs.push('--rollback')
  else if (request.force) cliArgs.push('--force')
  const fullCommand = [...base, ...cliArgs]

  // Escape milo.service's cgroup on Linux systemd so `systemctl restart milo.service`
  // does not terminate the updater while it is finalizing the release.
  if (process.platform === 'linux' && request.service.kind === 'systemd' && request.service.running) {
    const launched = await trySystemdRun(fullCommand, request)
    if (launched) return undefined
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    [UPDATE_STATUS_FILE_ENV]: request.statusFile,
    [UPDATE_RUN_ID_ENV]: request.runId,
  }
  const child = spawn(fullCommand[0]!, fullCommand.slice(1), {
    cwd: request.installRoot,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  return child.pid
}

function summarizeRollback(activation: Activation | null): UpdateReleaseSummary | null {
  if (!activation) return null
  return {
    fromCommit: activation.to.commit.slice(0, 7),
    toCommit: activation.from.commit.slice(0, 7),
    fromBranch: activation.to.branch ? activation.to.branch.slice('refs/heads/'.length) : null,
    toBranch: activation.from.branch ? activation.from.branch.slice('refs/heads/'.length) : null,
    release: activation.release,
  }
}

function notGitReason(installRoot: string): string {
  return `This Milo install (${installRoot}) is not a Git checkout. Install via install.sh (Linux/macOS) or install.ps1 (Windows) to update from GitHub.`
}

function dirtyReason(): string {
  return 'The working tree has uncommitted changes. Commit or stash them before updating.'
}

export class WebUpdateSettings {
  private readonly installRoot: string
  private readonly detectServiceAsync: () => Promise<UpdateServiceInfo>
  private readonly runGit: NonNullable<WebUpdateDeps['runGit']>
  private readonly spawnWorker: NonNullable<WebUpdateDeps['spawnWorker']>
  private readonly onBadgeChanged?: (summary: UpdateBadgeSummary) => void
  private readonly autoCheckInitialDelayMs: number
  private checkInFlight: Promise<UpdateCheckResult> | null = null
  private statusInFlight: Promise<UpdateOverview> | null = null
  private badgeInFlight: Promise<UpdateBadgeSummary> | null = null
  private launchInFlight = false
  private installedInFlight: { gen: number; promise: Promise<InstallVersionInfo> } | null = null
  private serviceInFlight: { gen: number; promise: Promise<UpdateServiceInfo> } | null = null
  private infoCacheGen = 0
  private installedCache: { value: InstallVersionInfo; expiresAt: number } | null = null
  private serviceCache: { value: UpdateServiceInfo; expiresAt: number } | null = null
  private lastKnownActive = false
  private autoCheckTimer: NodeJS.Timeout | null = null
  private autoCheckEnabled = false
  private lastBroadcastKey = ''

  constructor(deps: WebUpdateDeps = {}) {
    this.installRoot = deps.installRoot ?? findInstallRoot()
    this.detectServiceAsync = deps.detectServiceAsync
      ?? (deps.detectService
        ? async () => deps.detectService!()
        : () => detectInstalledServiceAsync({ installRoot: this.installRoot }))
    this.runGit = deps.runGit ?? defaultRunGit
    this.spawnWorker = deps.spawnWorker ?? defaultSpawnWorker
    this.onBadgeChanged = deps.onBadgeChanged
    this.autoCheckInitialDelayMs = deps.autoCheckInitialDelayMs ?? AUTO_CHECK_INITIAL_DELAY_MS
  }

  private invalidateInfoCache(): void {
    this.infoCacheGen += 1
    this.installedCache = null
    this.serviceCache = null
    this.installedInFlight = null
    this.serviceInFlight = null
  }

  private async readCachedInstalledAsync(): Promise<InstallVersionInfo> {
    const now = Date.now()
    if (this.installedCache && this.installedCache.expiresAt > now) {
      return this.installedCache.value
    }
    const gen = this.infoCacheGen
    if (this.installedInFlight && this.installedInFlight.gen === gen) {
      return this.installedInFlight.promise
    }
    const promise = readInstallVersionAsync(this.installRoot).then((value) => {
      if (this.infoCacheGen === gen) {
        this.installedCache = { value, expiresAt: Date.now() + INFO_CACHE_TTL_MS }
      }
      return value
    })
    const entry = { gen, promise }
    this.installedInFlight = entry
    try {
      return await promise
    } finally {
      if (this.installedInFlight === entry) {
        this.installedInFlight = null
      }
    }
  }

  private async readCachedServiceAsync(): Promise<UpdateServiceInfo> {
    const now = Date.now()
    if (this.serviceCache && this.serviceCache.expiresAt > now) {
      return this.serviceCache.value
    }
    const gen = this.infoCacheGen
    if (this.serviceInFlight && this.serviceInFlight.gen === gen) {
      return this.serviceInFlight.promise
    }
    const promise = this.detectServiceAsync().then((value) => {
      if (this.infoCacheGen === gen) {
        this.serviceCache = { value, expiresAt: Date.now() + INFO_CACHE_TTL_MS }
      }
      return value
    })
    const entry = { gen, promise }
    this.serviceInFlight = entry
    try {
      return await promise
    } finally {
      if (this.serviceInFlight === entry) {
        this.serviceInFlight = null
      }
    }
  }

  private noteActiveTransition(active: boolean): void {
    if (this.lastKnownActive && !active) {
      this.invalidateInfoCache()
    }
    this.lastKnownActive = active
  }

  private resolveStateDir(): string | null {
    const gitEntry = path.join(this.installRoot, '.git')
    if (!existsSync(gitEntry)) return null
    try {
      const root = realpathSync(this.installRoot)
      const gitDir = path.join(root, '.git')
      // Standard checkout: .git is a directory; worktree checkout: handled by async git rev-parse.
      if (existsSync(path.join(gitDir, 'HEAD'))) {
        return path.join(gitDir, 'milo-update')
      }
      return null
    } catch {
      return null
    }
  }

  private async resolveStateDirAsync(): Promise<{ root: string; stateDir: string } | null> {
    if (!existsSync(path.join(this.installRoot, '.git'))) return null
    const root = realpathSync(this.installRoot)
    const gitDir = await this.runGit(root, ['rev-parse', '--absolute-git-dir'])
    if (gitDir.code !== 0 || !gitDir.stdout.trim()) return null
    return { root, stateDir: path.join(gitDir.stdout.trim(), 'milo-update') }
  }

  private isRunActive(snapshot: UpdateProgressSnapshot | null): boolean {
    return isUpdateRunActive(snapshot)
  }

  private currentIntervalMinutes(stateDir: string | null): UpdateCheckIntervalMinutes {
    return stateDir ? readUpdatePrefs(stateDir).checkIntervalMinutes : DEFAULT_UPDATE_CHECK_INTERVAL_MINUTES
  }

  private buildBadgeSummary(
    installed: InstallVersionInfo,
    stateDir: string | null,
    active: boolean,
  ): UpdateBadgeSummary {
    const current = stateDir ? readJsonIfPresent<Activation>(path.join(stateDir, 'current.json')) : null
    const cache = stateDir ? readUpdateCheckCache(stateDir) : null
    const cacheFresh = cache && installed.commit && cache.currentCommit === installed.commit
    const incoming = cacheFresh && !cache.upToDate ? cache.incoming : 0
    return {
      version: installed.version,
      commit: installed.commit,
      branch: installed.branch && installed.branch !== 'HEAD' ? installed.branch : undefined,
      active,
      hasUpdate: incoming > 0,
      incoming,
      canRollback: Boolean(current),
      checkIntervalMinutes: this.currentIntervalMinutes(stateDir),
    }
  }

  private async notifyBadgeChangedAsync(force = false): Promise<void> {
    if (!this.onBadgeChanged) return
    const summary = await this.badgeSummary()
    const key = `${summary.version}:${summary.commit ?? ''}:${summary.incoming}:${summary.hasUpdate}:${summary.active}:${summary.canRollback}:${summary.checkIntervalMinutes ?? ''}`
    if (!force && key === this.lastBroadcastKey) return
    this.lastBroadcastKey = key
    this.onBadgeChanged(summary)
  }

  /** Starts periodic background `git fetch` checks using the configured interval. */
  startAutoCheck(): void {
    this.autoCheckEnabled = true
    this.scheduleNextAutoCheck(true)
  }

  stopAutoCheck(): void {
    this.autoCheckEnabled = false
    if (this.autoCheckTimer) {
      clearTimeout(this.autoCheckTimer)
      this.autoCheckTimer = null
    }
  }

  private scheduleNextAutoCheck(initial = false): void {
    if (this.autoCheckTimer) {
      clearTimeout(this.autoCheckTimer)
      this.autoCheckTimer = null
    }
    if (!this.autoCheckEnabled) return
    const stateDir = this.resolveStateDir()
    const minutes = this.currentIntervalMinutes(stateDir)
    if (minutes <= 0) return

    const intervalMs = minutes * 60_000
    let delayMs = intervalMs
    if (initial) {
      const installed = readInstallVersion(this.installRoot)
      const cached = stateDir ? readUpdateCheckCache(stateDir) : null
      const cacheFresh = Boolean(
        cached
        && installed.commit
        && cached.currentCommit === installed.commit
        && Date.now() - cached.checkedAt < intervalMs,
      )
      delayMs = cacheFresh && cached
        ? Math.max(this.autoCheckInitialDelayMs, intervalMs - (Date.now() - cached.checkedAt))
        : this.autoCheckInitialDelayMs
    }

    this.autoCheckTimer = setTimeout(() => {
      this.autoCheckTimer = null
      void this.runBackgroundCheck().finally(() => {
        if (this.autoCheckEnabled) this.scheduleNextAutoCheck(false)
      })
    }, delayMs)
    this.autoCheckTimer.unref()
  }

  private async runBackgroundCheck(): Promise<void> {
    try {
      const installed = await readInstallVersionAsync(this.installRoot)
      if (!installed.isGitRepo || installed.branch === 'HEAD') return
      const resolved = await this.resolveStateDirAsync()
      if (!resolved) return
      const run = readUpdateStatus(updateStatusFilePath(resolved.stateDir))
      if (this.isRunActive(run)) return
      await this.check()
    } catch {
      // Background checks stay quiet when offline or temporarily unreachable;
      // the previous cached commit count remains intact until the next tick.
    }
  }

  async setPreferences(body: Record<string, unknown>): Promise<{
    checkIntervalMinutes: UpdateCheckIntervalMinutes
    summary: UpdateBadgeSummary
  }> {
    const minutes = body.checkIntervalMinutes
    if (!isUpdateCheckIntervalMinutes(minutes)) {
      throw new Error(`Invalid check interval. Valid values (minutes): ${UPDATE_CHECK_INTERVAL_OPTIONS.join(', ')}.`)
    }
    const resolved = await this.resolveStateDirAsync()
    if (!resolved) throw new Error(notGitReason(this.installRoot))
    writeUpdatePrefs(resolved.stateDir, { checkIntervalMinutes: minutes })
    this.invalidateInfoCache()
    if (this.autoCheckEnabled) this.scheduleNextAutoCheck(false)
    const summary = await this.badgeSummary()
    await this.notifyBadgeChangedAsync(true)
    return { checkIntervalMinutes: minutes, summary }
  }

  /** Fast local summary for Settings `overview`, `update-summary`, and live broadcasts. Never contacts GitHub. */
  async badgeSummary(): Promise<UpdateBadgeSummary> {
    if (this.badgeInFlight) return this.badgeInFlight
    const task = (async () => {
      const stateDir = this.resolveStateDir()
      const run = stateDir ? readUpdateStatus(updateStatusFilePath(stateDir)) : null
      const active = this.isRunActive(run)
      // Invalidate before reading cached version info so the first summary after an update sees the new commit.
      this.noteActiveTransition(active)
      const installed = await this.readCachedInstalledAsync()
      return this.buildBadgeSummary(installed, stateDir, active)
    })()
    this.badgeInFlight = task
    try {
      return await task
    } finally {
      this.badgeInFlight = null
    }
  }

  async status(): Promise<UpdateOverview> {
    if (this.statusInFlight) return this.statusInFlight
    const task = this.readStatus()
    this.statusInFlight = task
    try {
      return await task
    } finally {
      this.statusInFlight = null
    }
  }

  private async readStatus(): Promise<UpdateOverview> {
    const resolved = await this.resolveStateDirAsync()
    const stateDir = resolved?.stateDir ?? null
    const run = stateDir ? readUpdateStatus(updateStatusFilePath(stateDir)) : null
    const active = this.isRunActive(run)
    this.noteActiveTransition(active)

    const [installed, service] = await Promise.all([
      this.readCachedInstalledAsync(),
      this.readCachedServiceAsync(),
    ])
    const current = stateDir ? readJsonIfPresent<Activation>(path.join(stateDir, 'current.json')) : null
    const rollbackTarget = summarizeRollback(current)
    const cached = stateDir ? readUpdateCheckCache(stateDir) : null
    const lastCheck = cached && installed.commit && cached.currentCommit === installed.commit ? cached : null
    const checkIntervalMinutes = this.currentIntervalMinutes(stateDir)

    let canUpdate = true
    let disabledReason: string | undefined
    if (!installed.isGitRepo) {
      canUpdate = false
      disabledReason = notGitReason(installed.installRoot)
    } else if (installed.dirty) {
      canUpdate = false
      disabledReason = dirtyReason()
    } else if (installed.branch === 'HEAD') {
      canUpdate = false
      disabledReason = 'Detached HEAD. Switch to a branch before updating from this screen.'
    } else if (active) {
      canUpdate = false
      disabledReason = 'An update is already in progress.'
    }

    return {
      installed,
      service,
      canUpdate,
      disabledReason,
      canRollback: Boolean(rollbackTarget) && installed.isGitRepo && !installed.dirty && !active,
      rollbackTarget,
      active,
      run,
      lastCheck,
      checkIntervalMinutes,
    }
  }

  async check(): Promise<UpdateCheckResult> {
    if (this.checkInFlight) return this.checkInFlight
    const task = this.performCheck()
    this.checkInFlight = task
    try {
      return await task
    } finally {
      this.checkInFlight = null
    }
  }

  private async performCheck(): Promise<UpdateCheckResult> {
    this.invalidateInfoCache()
    const installed = await readInstallVersionAsync(this.installRoot)
    const resolved = await this.resolveStateDirAsync()
    if (!installed.isGitRepo || !resolved) {
      throw new Error(notGitReason(this.installRoot))
    }
    const { root, stateDir } = resolved
    const beforeCommit = (await this.runGit(root, ['rev-parse', 'HEAD'])).stdout.trim()
    const beforeShort = (await this.runGit(root, ['rev-parse', '--short', beforeCommit])).stdout.trim()
    const branchRes = await this.runGit(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])
    const symbolic = branchRes.stdout.trim()
    const detached = symbolic === 'HEAD' || !symbolic.startsWith('refs/heads/')
    const branch = detached ? null : symbolic.slice('refs/heads/'.length)
    const dirty = Boolean(installed.dirty)

    if (detached || !branch) {
      const result: UpdateCheckResult = {
        checkedAt: Date.now(),
        branch: null,
        currentCommit: beforeShort,
        remoteCommit: beforeShort,
        incoming: 0,
        upToDate: true,
        diverged: false,
        dirty,
        detached: true,
        commits: [],
        canUpdate: false,
        disabledReason: 'Detached HEAD. Switch to a branch or use `milo update --to <ref>` in a terminal.',
      }
      writeUpdateCheckCache(stateDir, result)
      return result
    }

    const ref = `refs/heads/${branch}`
    const fetchRes = await this.runGit(root, ['fetch', 'origin', '--tags', `+${ref}:refs/remotes/origin/${branch}`])
    if (fetchRes.code !== 0) {
      const detail = fetchRes.stderr.trim() || fetchRes.stdout.trim() || `git fetch exited with code ${fetchRes.code}`
      throw new Error(`Could not check for updates: ${detail}`)
    }

    const remoteRes = await this.runGit(root, ['rev-parse', '--verify', `refs/remotes/origin/${branch}`])
    if (remoteRes.code !== 0) {
      throw new Error(`Branch "origin/${branch}" was not found on the remote.`)
    }
    const remoteCommit = remoteRes.stdout.trim()
    const remoteShort = (await this.runGit(root, ['rev-parse', '--short', remoteCommit])).stdout.trim()
    const range = `${beforeCommit}..${remoteCommit}`
    const countRes = await this.runGit(root, ['rev-list', '--count', range])
    const incoming = countRes.code === 0 ? Number(countRes.stdout.trim()) || 0 : 0
    const logRes = incoming > 0 ? await this.runGit(root, ['log', '--oneline', '-n', '20', range]) : null
    const commits = logRes && logRes.code === 0 ? parseCommitList(logRes.stdout) : []

    let diverged = false
    if (beforeCommit !== remoteCommit) {
      const remoteAhead = (await this.runGit(root, ['merge-base', '--is-ancestor', beforeCommit, remoteCommit])).code === 0
      const localAhead = (await this.runGit(root, ['merge-base', '--is-ancestor', remoteCommit, beforeCommit])).code === 0
      diverged = !remoteAhead && !localAhead
    }

    let canUpdate = true
    let disabledReason: string | undefined
    if (dirty) {
      canUpdate = false
      disabledReason = dirtyReason()
    } else if (diverged) {
      canUpdate = false
      disabledReason = `Branch "${branch}" and origin/${branch} have diverged. Resolve them in a terminal before updating.`
    }

    const result: UpdateCheckResult = {
      checkedAt: Date.now(),
      branch,
      currentCommit: beforeShort,
      remoteCommit: remoteShort,
      incoming,
      upToDate: incoming === 0 && !diverged,
      diverged,
      dirty,
      detached: false,
      commits,
      canUpdate,
      disabledReason,
    }
    writeUpdateCheckCache(stateDir, result)
    this.invalidateInfoCache()
    await this.notifyBadgeChangedAsync()
    return result
  }

  async start(options: { force?: boolean } = {}): Promise<{ id: string; run: UpdateProgressSnapshot }> {
    return this.launch('update', Boolean(options.force))
  }

  async rollback(): Promise<{ id: string; run: UpdateProgressSnapshot }> {
    return this.launch('rollback', false)
  }

  private async launch(mode: UpdateMode, force: boolean): Promise<{ id: string; run: UpdateProgressSnapshot }> {
    if (this.launchInFlight) {
      throw new Error('Another Milo update is in progress. Wait for it to finish before retrying.')
    }
    this.launchInFlight = true
    try {
      return await this.performLaunch(mode, force)
    } finally {
      this.launchInFlight = false
    }
  }

  private async performLaunch(mode: UpdateMode, force: boolean): Promise<{ id: string; run: UpdateProgressSnapshot }> {
    // Always read fresh working-tree state before launching an update or rollback.
    this.invalidateInfoCache()
    const installed = await readInstallVersionAsync(this.installRoot)
    const resolved = await this.resolveStateDirAsync()
    if (!installed.isGitRepo || !resolved) {
      throw new Error(notGitReason(this.installRoot))
    }
    const { root, stateDir } = resolved
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })

    const statusFile = updateStatusFilePath(stateDir)
    const previous = readUpdateStatus(statusFile)
    if (this.isRunActive(previous)) {
      throw new Error('Another Milo update is in progress. Wait for it to finish before retrying.')
    }
    const lockPath = path.join(stateDir, 'lock')
    if (existsSync(lockPath)) {
      const locked = await lockfile.check(stateDir, { lockfilePath: lockPath, stale: LOCK_STALE_MS }).catch(() => false)
      if (locked) {
        throw new Error('Another Milo update is in progress. Wait for it to finish before retrying.')
      }
    }

    if (installed.dirty) {
      throw new Error(dirtyReason())
    }
    if (mode === 'rollback') {
      const current = readJsonIfPresent<Activation>(path.join(stateDir, 'current.json'))
      if (!current) {
        throw new Error('No previous Milo release is available to restore.')
      }
    } else if (installed.branch === 'HEAD') {
      throw new Error('Detached HEAD. Switch to a branch before updating from this screen.')
    }

    const service = await this.detectServiceAsync()
    const id = randomUUID()
    const snapshot = createInitialUpdateSnapshot(id, mode)
    snapshot.fromCommit = installed.commit
    snapshot.branch = installed.branch && installed.branch !== 'HEAD' ? installed.branch : undefined
    writeJsonAtomic(statusFile, snapshot)

    try {
      const pid = await this.spawnWorker({
        installRoot: root,
        stateDir,
        statusFile,
        runId: id,
        mode,
        force,
        service,
      })
      if (pid !== undefined) {
        snapshot.pid = pid
        writeJsonAtomic(statusFile, snapshot)
      }
    } catch (error) {
      snapshot.phase = 'failed'
      snapshot.finishedAt = Date.now()
      snapshot.durationMs = Math.max(0, snapshot.finishedAt - snapshot.startedAt)
      snapshot.error = `Could not start the update worker: ${errorMessage(error)}`
      snapshot.label = mode === 'rollback' ? 'Rollback failed' : 'Update failed'
      writeJsonAtomic(statusFile, snapshot)
      throw new Error(snapshot.error)
    }

    this.invalidateInfoCache()
    await this.notifyBadgeChangedAsync(true)
    return { id, run: snapshot }
  }
}
