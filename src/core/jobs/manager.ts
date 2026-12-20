import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { errorMessage } from '../../util/errors.js'
import { logWarn } from '../../util/log.js'
import { ensurePrivateDir, PRIVATE_FILE_MODE, writePrivateFile } from '../../util/fs.js'
import { jobDir, jobLogFile, jobMetaFile, jobsDir } from '../config/paths.js'
import { readScope } from '../memory/types.js'
import { windowsShellSpec } from '../tools/shell.js'
import { spawnPty, stripAnsi, type PtyProcess } from './pty.js'
import type {
  JobFacts,
  JobInfo,
  JobMeta,
  JobNotify,
  JobStartInput,
  JobStartResult,
  JobState,
} from './types.js'

/** The output kept in memory for a status read; the full log is on disk. */
const MAX_LINES = 120
const MAX_LINE_LENGTH = 400
/** How many finished jobs stay in memory for `/jobs`; older ones are on disk only. */
const KEEP_FINISHED = 50
/** How much of a log is read back from disk on startup, to restore a job's tail. */
const TAIL_BYTES = 64 * 1024

/** A job as the manager holds it: the stored meta plus what only this process knows. */
interface JobRecord extends JobMeta {
  logPath: string
  /** The tail of the output, oldest first. */
  lines: string[]
  /** A line still arriving, before its newline. */
  partial: string
  child: ChildProcess | null
  ptyChild: PtyProcess | null
  /** Resolves once the child has exited or failed; `close()` waits on it. */
  exited: Promise<void>
  /** A kill was asked for, so the exit is `killed` and not an error. */
  killing: boolean
  /** The process actually started; a spawn that threw synchronously did not. */
  spawned: boolean
  /** Detached non-PTY jobs write directly to `logPath` so closing Milo never triggers SIGPIPE. */
  fileBackedLog: boolean
  /** Byte offset already read from `logPath` into `lines` for file-backed jobs. */
  logOffset: number
}

/**
 * The background jobs of one Milo process.
 *
 * A job is a shell command left running behind a conversation: `shell_command`
 * with `background: true` hands it here and returns at once, so the turn is not
 * frozen waiting on a download. The manager owns the child processes, keeps the
 * tail of each one's output in memory and its full log on disk, and tells its
 * listeners when a job's state moves — the surface's indicator on every change,
 * the notifier on the settled one.
 *
 * A job lives as long as this process, like the browser and the embedding engine:
 * `close()` stops what is running on the way out. What it wrote stays under
 * `~/.milo/jobs/<id>/`, and a job a dead process left saying `running` is read
 * back as `interrupted` on the next start rather than pretended alive.
 */
type SystemdScopeMode = 'with-expand-no' | 'plain' | 'unavailable'

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>()
  private seq = 0
  private readonly max: number
  private readonly probeScope: () => SystemdScopeMode
  private cachedScopeMode: SystemdScopeMode | null = null
  private closing = false
  private readonly changeListeners = new Set<() => void>()
  private readonly settledListeners = new Set<(job: JobInfo) => void>()
  /** Internal settlement listeners that always fire immediately (for `job_wait` and turn continuation). */
  private readonly waitListeners = new Set<(job: JobInfo) => void>()
  /** Output listeners keyed by job id (for `waitForOutput`). */
  private readonly outputListeners = new Map<string, Set<() => void>>()
  /** Active turns (`turnId -> sessionId`) so out-of-band announcements wait until the turn finishes or is bypassed if consumed. */
  private readonly activeTurns = new Map<string, string | undefined>()
  /** Count of active turns per session, preventing premature announcements across turns of the same session. */
  private readonly activeSessionCounts = new Map<string, number>()
  /** Settled jobs whose out-of-band announcement was deferred while their turn or session was active. */
  private readonly deferredByTurn = new Map<string, JobRecord[]>()
  private readonly deferredBySession = new Map<string, JobRecord[]>()
  /** Jobs whose final result was already delivered to a turn in-band (no duplicate post-turn notice). */
  private readonly consumedJobs = new Set<string>()
  /** State writes still in flight, so `close()` can drain them before exiting. */
  private readonly pendingMeta = new Set<Promise<void>>()

  constructor(options: { max?: number; probeSystemdScope?: () => SystemdScopeMode } = {}) {
    this.max = Math.max(1, options.max ?? 8)
    this.probeScope = options.probeSystemdScope ?? probeSystemdUserScope
    this.load()
  }

  private resolveScopeMode(): SystemdScopeMode {
    if (this.cachedScopeMode === null) {
      this.cachedScopeMode = this.probeScope()
    }
    return this.cachedScopeMode
  }

  /** How many jobs may run at once. */
  get limit(): number {
    return this.max
  }

  /**
   * Starts a command in the background. Refused when the cap is reached or the
   * process could not be spawned — a caller gets a reason rather than a job id
   * that leads nowhere.
   */
  start(input: JobStartInput): JobStartResult {
    if (this.runningCount() >= this.max) {
      return { ok: false, error: `Already running ${this.max} background job(s); stop one with job_kill first.` }
    }
    this.seq += 1
    const id = `job_${this.seq}`
    ensurePrivateDir(jobDir(id))
    const job: JobRecord = {
      id,
      command: input.command,
      cwd: input.cwd,
      notify: input.notify ?? 'auto',
      origin: input.origin,
      sessionId: input.sessionId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      ...(input.detached ? { detached: true } : {}),
      ...(input.pty ? { pty: true } : {}),
      state: 'running',
      startedAt: Date.now(),
      logPath: jobLogFile(id),
      lines: [],
      partial: '',
      child: null,
      ptyChild: null,
      exited: Promise.resolve(),
      killing: false,
      spawned: false,
      fileBackedLog: Boolean(input.detached && !input.pty),
      logOffset: 0,
    }
    this.jobs.set(id, job)

    const baseSpec = jobSpawnSpec(input.command)
    // Resolved when the child is gone, so `close()` can wait for it rather than
    // let a state write race the process shutting down.
    let markExited: () => void = () => undefined
    job.exited = new Promise<void>((resolve) => {
      markExited = resolve
    })

    if (input.pty) {
      const ptyResult = spawnPty({
        file: baseSpec.file,
        args: baseSpec.args,
        cwd: input.cwd,
      })
      if (!ptyResult.ok) {
        this.jobs.delete(id)
        return { ok: false, error: ptyResult.error }
      }
      const ptyChild = ptyResult.pty
      job.ptyChild = ptyChild
      job.spawned = true
      this.trackMeta(job)
      ptyChild.onData((data) => this.capture(job, data))
      ptyChild.onExit(({ exitCode }) => {
        const state: JobState = job.killing ? 'killed' : exitCode === 0 ? 'done' : 'error'
        this.settle(job, state, exitCode)
        markExited()
      })

      this.prune()
      this.emitChange()
      return { ok: true, job: this.info(job) }
    }

    const spec = input.detached ? scopeDetachedJobSpec(id, baseSpec, this.resolveScopeMode()) : baseSpec
    const usedScope = spec !== baseSpec
    const fileBacked = job.fileBackedLog

    const spawnProcess = (target: { file: string; args: string[]; detached: boolean }): ChildProcess => {
      if (!fileBacked) {
        return spawn(target.file, target.args, {
          cwd: input.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          // A job is a command, not just its shell. Give it a process group so
          // stopping the job also stops the tools it started (npm, servers, etc.).
          detached: target.detached,
          windowsHide: true,
        })
      }
      const logFd = openSync(job.logPath, 'a', PRIVATE_FILE_MODE)
      try {
        return spawn(target.file, target.args, {
          cwd: input.cwd,
          stdio: ['ignore', logFd, logFd],
          detached: target.detached,
          windowsHide: true,
        })
      } finally {
        closeSync(logFd)
      }
    }

    const attachChild = (child: ChildProcess, allowFallback: boolean): void => {
      let fellBack = false
      job.child = child
      job.spawned = true
      this.trackMeta(job)
      child.stdout?.on('data', (chunk: Buffer) => this.capture(job, chunk))
      child.stderr?.on('data', (chunk: Buffer) => this.capture(job, chunk))
      child.on('error', (error) => {
        if (allowFallback && !fellBack && !job.killing && !this.closing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          fellBack = true
          try {
            attachChild(spawnProcess(baseSpec), false)
            return
          } catch (fallbackError) {
            this.pushLine(job, `could not run: ${errorMessage(fallbackError)}`)
            this.settle(job, 'error', undefined)
            markExited()
            return
          }
        }
        if (fellBack) return
        this.pushLine(job, `could not run: ${errorMessage(error)}`)
        this.settle(job, 'error', undefined)
        markExited()
      })
      child.on('exit', (code) => {
        if (fellBack) return
        const state: JobState = job.killing ? 'killed' : code === 0 ? 'done' : 'error'
        this.settle(job, state, code ?? undefined)
        markExited()
      })
    }

    let child: ChildProcess
    let spawnFallback = usedScope
    try {
      child = spawnProcess(spec)
    } catch (error) {
      if (usedScope) {
        try {
          child = spawnProcess(baseSpec)
          spawnFallback = false
        } catch (fallbackError) {
          this.jobs.delete(id)
          return { ok: false, error: `Could not start the job: ${errorMessage(fallbackError)}` }
        }
      } else {
        this.jobs.delete(id)
        return { ok: false, error: `Could not start the job: ${errorMessage(error)}` }
      }
    }

    attachChild(child, spawnFallback)

    this.prune()
    this.emitChange()
    return { ok: true, job: this.info(job) }
  }

  /**
   * Every job this process knows, newest first. With a `sessionId`, only the ones
   * that session started — a job belongs to the conversation that ran it, and a
   * surface drawing another session's work would be saying something false.
   */
  list(sessionId?: string): JobInfo[] {
    return [...this.jobs.values()]
      .filter((job) => sessionId === undefined || job.sessionId === sessionId)
      .map((job) => this.info(job))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  /** Live state for the system prompt: the jobs still running in this session. */
  facts(sessionId?: string): JobFacts {
    return { jobs: this.list(sessionId) }
  }

  get(id: string): JobInfo | null {
    const job = this.jobs.get(id)
    return job ? this.info(job) : null
  }

  /**
   * Stops a running job. False when there is no such job, it already ended, or it
   * belongs to another session — a client may only stop the work its own session
   * started, the same rule its permission prompts follow.
   */
  kill(id: string, sessionId?: string): boolean {
    const job = this.jobs.get(id)
    if (job?.state !== 'running') return false
    if (sessionId !== undefined && job.sessionId !== sessionId) return false
    job.killing = true
    this.terminate(job)
    return true
  }

  /**
   * Sends input to a running interactive PTY job. Refuses non-PTY jobs, settled
   * jobs, or jobs belonging to another session.
   */
  write(id: string, data: string, sessionId?: string): { ok: true } | { ok: false; error: string } {
    const job = this.jobs.get(id)
    if (!job || (sessionId !== undefined && job.sessionId !== sessionId)) {
      return { ok: false, error: `No job "${id}".` }
    }
    if (job.state !== 'running') {
      return { ok: false, error: `Job ${id} is already ${job.state}.` }
    }
    if (!job.pty || !job.ptyChild) {
      return { ok: false, error: `Job ${id} is not an interactive PTY job.` }
    }
    try {
      job.ptyChild.write(data)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: `Could not send input to job ${id}: ${errorMessage(error)}` }
    }
  }

  /**
   * Waits briefly for a job to produce output and go idle, or to settle. Used
   * after starting a PTY job or sending `job_input` so interactive prompts are
   * returned immediately without a separate `sleep` + `job_status` roundtrip.
   */
  waitForOutput(
    id: string,
    options: { idleMs?: number; timeoutMs?: number } = {},
  ): Promise<void> {
    const job = this.jobs.get(id)
    if (job?.state !== 'running') return Promise.resolve()

    const timeoutMs = Math.max(0, options.timeoutMs ?? 3000)
    const idleMs = Math.max(0, options.idleMs ?? 350)
    if (timeoutMs === 0) return Promise.resolve()

    return new Promise<void>((resolve) => {
      let done = false
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let maxTimer: ReturnType<typeof setTimeout> | undefined

      const finish = () => {
        if (done) return
        done = true
        if (idleTimer) clearTimeout(idleTimer)
        if (maxTimer) clearTimeout(maxTimer)
        unlistenOutput()
        unlistenSettle()
        resolve()
      }

      const scheduleIdle = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(finish, idleMs)
        idleTimer.unref?.()
      }

      const listeners = this.outputListeners.get(id) ?? new Set<() => void>()
      this.outputListeners.set(id, listeners)
      listeners.add(scheduleIdle)
      const unlistenOutput = () => {
        listeners.delete(scheduleIdle)
        if (listeners.size === 0) this.outputListeners.delete(id)
      }

      const unlistenSettle = this.onAnySettled((settled) => {
        if (settled.id === id) finish()
      })

      maxTimer = setTimeout(finish, timeoutMs)
      maxTimer.unref?.()

      if (job.state !== 'running') finish()
    })
  }

  /** Called when a job's state moves — for a surface's indicator. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  /** Called once when a job ends — for the completion notification. */
  onSettled(listener: (job: JobInfo) => void): () => void {
    this.settledListeners.add(listener)
    return () => this.settledListeners.delete(listener)
  }

  /** Called immediately when any job settles, even while a turn is active. */
  onAnySettled(listener: (job: JobInfo) => void): () => void {
    this.waitListeners.add(listener)
    return () => this.waitListeners.delete(listener)
  }

  /** Registers an active turn so job completions are coordinated with it rather than racing it. */
  beginTurn(turnId: string, sessionId?: string): void {
    if (this.activeTurns.has(turnId)) return
    this.activeTurns.set(turnId, sessionId)
    if (sessionId) {
      this.activeSessionCounts.set(sessionId, (this.activeSessionCounts.get(sessionId) ?? 0) + 1)
    }
  }

  /** Marks a settled job as already delivered to a turn, suppressing duplicate post-turn announcements. */
  consume(id: string): boolean {
    if (this.consumedJobs.has(id)) return false
    this.consumedJobs.add(id)
    if (this.consumedJobs.size > 500) {
      for (const known of this.consumedJobs) {
        if (!this.jobs.has(known)) this.consumedJobs.delete(known)
      }
    }
    return true
  }

  /** Whether a job's completion was already delivered inside a turn. */
  isConsumed(id: string): boolean {
    return this.consumedJobs.has(id)
  }

  /** Running jobs started in `turnId` (excluding detached jobs by default). */
  runningForTurn(turnId: string, options: { includeDetached?: boolean } = {}): JobInfo[] {
    const includeDetached = options.includeDetached ?? false
    return [...this.jobs.values()]
      .filter((job) => job.turnId === turnId && job.state === 'running' && (includeDetached || !job.detached))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((job) => this.info(job))
  }

  /** Settled jobs started in `turnId` whose outcome has not yet been delivered to the turn. */
  unconsumedSettledForTurn(turnId: string, options: { includeDetached?: boolean } = {}): JobInfo[] {
    const includeDetached = options.includeDetached ?? false
    return [...this.jobs.values()]
      .filter(
        (job) =>
          job.turnId === turnId &&
          job.state !== 'running' &&
          !this.consumedJobs.has(job.id) &&
          (includeDetached || !job.detached),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((job) => this.info(job))
  }

  /**
   * Ends an active turn. On abort, kills any still-running non-detached jobs
   * belonging to the turn and suppresses their post-turn announcements; otherwise
   * flushes any deferred unconsumed announcements once the session is free.
   */
  endTurn(turnId: string, options: { aborted?: boolean } = {}): void {
    if (!this.activeTurns.has(turnId)) return
    const sessionId = this.activeTurns.get(turnId)
    this.activeTurns.delete(turnId)
    if (sessionId) {
      const remaining = (this.activeSessionCounts.get(sessionId) ?? 1) - 1
      if (remaining > 0) this.activeSessionCounts.set(sessionId, remaining)
      else this.activeSessionCounts.delete(sessionId)
    }

    if (options.aborted) {
      for (const job of this.jobs.values()) {
        if (job.turnId === turnId && !job.detached && job.state === 'running') {
          this.consume(job.id)
          this.kill(job.id)
        }
      }
    }

    const turnDeferred = this.deferredByTurn.get(turnId) ?? []
    this.deferredByTurn.delete(turnId)
    for (const job of turnDeferred) {
      if (this.consumedJobs.has(job.id)) continue
      if (options.aborted && !job.detached) continue
      this.dispatchOrDeferSession(job)
    }

    if (sessionId && (this.activeSessionCounts.get(sessionId) ?? 0) === 0) {
      const sessionDeferred = this.deferredBySession.get(sessionId) ?? []
      this.deferredBySession.delete(sessionId)
      for (const job of sessionDeferred) {
        if (this.consumedJobs.has(job.id)) continue
        if (job.spawned) this.notify(job)
      }
    }
  }

  /**
   * Stops running jobs and drains state writes. When `keepDetached` is set (the
   * normal daemon/CLI shutdown path), independent non-PTY detached jobs are
   * released instead of signalled so launched desktop apps survive restarts.
   */
  async close(options: { keepDetached?: boolean } = {}): Promise<void> {
    this.closing = true
    const running = [...this.jobs.values()].filter((job) => job.state === 'running')
    const toStop: JobRecord[] = []
    for (const job of running) {
      if (options.keepDetached && job.detached && !job.pty) {
        const child = job.child
        if (child) {
          child.removeAllListeners('error')
          child.removeAllListeners('exit')
          child.on('error', () => undefined)
          child.unref()
        }
        continue
      }
      job.killing = true
      this.terminate(job)
      toStop.push(job)
    }
    // Wait for the children we stopped to actually go, then for the state writes
    // they triggered — otherwise the last write can race the process out.
    await Promise.allSettled(toStop.map((job) => job.exited))
    await Promise.allSettled([...this.pendingMeta])
  }

  private runningCount(): number {
    let count = 0
    for (const job of this.jobs.values()) if (job.state === 'running') count += 1
    return count
  }

  private ingestOutput(job: JobRecord, raw: string): void {
    const text = job.pty ? stripAnsi(raw) : raw
    // A progress bar updates with `\r` and never a newline; both end a line for
    // the readout, so the tail shows progress instead of one endless line.
    job.partial += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    let index = job.partial.indexOf('\n')
    while (index >= 0) {
      this.pushLine(job, job.partial.slice(0, index))
      job.partial = job.partial.slice(index + 1)
      index = job.partial.indexOf('\n')
    }
    if (job.partial.length >= MAX_LINE_LENGTH) {
      this.pushLine(job, job.partial)
      job.partial = ''
    }
  }

  private capture(job: JobRecord, chunk: Buffer | string): void {
    const raw = typeof chunk === 'string' ? chunk : chunk.toString()
    try {
      appendFileSync(job.logPath, raw)
    } catch (error) {
      logWarn(`could not write the log of ${job.id}: ${errorMessage(error)}`)
    }
    this.ingestOutput(job, raw)
    const listeners = this.outputListeners.get(job.id)
    if (listeners) {
      for (const listener of [...listeners]) listener()
    }
    this.emitChange()
  }

  private syncFileBackedLog(job: JobRecord): void {
    if (!job.fileBackedLog) return
    let fd: number
    try {
      fd = openSync(job.logPath, 'r')
    } catch {
      return
    }
    try {
      const size = fstatSync(fd).size
      if (size <= job.logOffset) return
      const start = size - job.logOffset > TAIL_BYTES ? size - TAIL_BYTES : job.logOffset
      const length = size - start
      const buffer = Buffer.alloc(length)
      const bytesRead = readSync(fd, buffer, 0, length, start)
      if (bytesRead > 0) {
        job.logOffset = start + bytesRead
        this.ingestOutput(job, buffer.subarray(0, bytesRead).toString('utf8'))
      }
    } catch {
      // Log vanished or shrank mid-read; leave previously captured lines intact.
    } finally {
      closeSync(fd)
    }
  }

  private pushLine(job: JobRecord, raw: string): void {
    const line = raw.length > MAX_LINE_LENGTH ? raw.slice(0, MAX_LINE_LENGTH) : raw
    if (line.trim().length === 0) return
    job.lines.push(line)
    if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES)
  }

  private settle(job: JobRecord, state: JobState, exitCode?: number): void {
    if (job.state !== 'running') return
    this.syncFileBackedLog(job)
    if (job.partial.trim().length > 0) {
      this.pushLine(job, job.partial)
      job.partial = ''
    }
    job.state = state
    job.exitCode = exitCode
    job.endedAt = Date.now()
    job.child = null
    job.ptyChild = null
    this.trackMeta(job)
    this.emitChange()
    this.emitWaitSettled(job)
    if (job.spawned && !this.closing && !this.consumedJobs.has(job.id)) {
      if (job.turnId && this.activeTurns.has(job.turnId)) {
        const list = this.deferredByTurn.get(job.turnId) ?? []
        list.push(job)
        this.deferredByTurn.set(job.turnId, list)
      } else {
        this.dispatchOrDeferSession(job)
      }
    }
  }

  private dispatchOrDeferSession(job: JobRecord): void {
    if (this.closing || !job.spawned || this.consumedJobs.has(job.id)) return
    if (job.sessionId && (this.activeSessionCounts.get(job.sessionId) ?? 0) > 0) {
      const list = this.deferredBySession.get(job.sessionId) ?? []
      list.push(job)
      this.deferredBySession.set(job.sessionId, list)
      return
    }
    this.notify(job)
  }

  private emitWaitSettled(job: JobRecord): void {
    const info = this.info(job)
    for (const listener of this.waitListeners) {
      try {
        listener(info)
      } catch (error) {
        logWarn(`job wait listener failed: ${errorMessage(error)}`)
      }
    }
  }

  private terminate(job: JobRecord): void {
    const ptyChild = job.ptyChild
    if (ptyChild) {
      try {
        ptyChild.kill()
      } catch {
        // Process already exited.
      }
      const force = setTimeout(() => {
        if (!job.killing || job.state !== 'running') return
        try {
          ptyChild.kill('SIGKILL')
        } catch {
          // Process already exited.
        }
      }, 5_000)
      force.unref?.()
      return
    }
    const child = job.child
    if (!child) {
      this.settle(job, 'killed', undefined)
      return
    }
    this.signalGroup(child, 'SIGTERM')
    const force = setTimeout(() => {
      if (job.killing) this.signalGroup(child, 'SIGKILL')
    }, 5_000)
    force.unref?.()
  }

  private signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return
    if (process.platform === 'win32') {
      // Windows has no Unix process groups; `taskkill /T` stops the whole tree.
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
        if (!error) return
        try {
          child.kill()
        } catch {
          // Process already exited.
        }
      })
      return
    }
    try {
      // `detached` makes the child's pid its process group id on the supported
      // Unix hosts. A negative pid signals the whole group, not only /bin/sh.
      process.kill(-child.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        logWarn(`could not send ${signal} to job process group ${child.pid}: ${errorMessage(error)}`)
      }
    }
  }

  private notify(job: JobRecord): void {
    if (this.closing) return
    const info = this.info(job)
    for (const listener of this.settledListeners) {
      try {
        listener(info)
      } catch (error) {
        logWarn(`job listener failed: ${errorMessage(error)}`)
      }
    }
  }

  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener()
      } catch (error) {
        logWarn(`job listener failed: ${errorMessage(error)}`)
      }
    }
  }

  private info(job: JobRecord): JobInfo {
    if (job.fileBackedLog && job.state === 'running') {
      this.syncFileBackedLog(job)
    }
    return {
      id: job.id,
      command: job.command,
      cwd: job.cwd,
      notify: job.notify,
      origin: job.origin,
      sessionId: job.sessionId,
      ...(job.turnId !== undefined ? { turnId: job.turnId } : {}),
      ...(job.detached !== undefined ? { detached: job.detached } : {}),
      ...(job.pty !== undefined ? { pty: job.pty } : {}),
      state: job.state,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      logPath: job.logPath,
      lines: [...job.lines],
      ...(job.state === 'running' && job.partial.trim().length > 0 ? { partial: job.partial } : {}),
    }
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((job) => job.state !== 'running')
    if (finished.length <= KEEP_FINISHED) return
    finished.sort((a, b) => a.startedAt - b.startedAt)
    for (const job of finished.slice(0, finished.length - KEEP_FINISHED)) {
      this.jobs.delete(job.id)
    }
  }

  private meta(job: JobMeta): JobMeta {
    return {
      id: job.id,
      command: job.command,
      cwd: job.cwd,
      notify: job.notify,
      origin: job.origin,
      sessionId: job.sessionId,
      ...(job.turnId !== undefined ? { turnId: job.turnId } : {}),
      ...(job.detached !== undefined ? { detached: job.detached } : {}),
      ...(job.pty !== undefined ? { pty: job.pty } : {}),
      state: job.state,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
    }
  }

  private async writeMeta(job: JobMeta): Promise<void> {
    await writePrivateFile(jobMetaFile(job.id), JSON.stringify(this.meta(job)))
  }

  /** Writes a job's state, tracking the write so `close()` can wait for it. */
  private trackMeta(job: JobMeta): void {
    const pending = this.writeMeta(job)
      .catch((error) => logWarn(`could not write the state of ${job.id}: ${errorMessage(error)}`))
      .finally(() => this.pendingMeta.delete(pending))
    this.pendingMeta.add(pending)
  }

  /**
   * Reads back what earlier runs left. Every job a dead process left `running` is
   * marked `interrupted` — the child is gone, and saying otherwise would leave a
   * job that never ends.
   */
  private load(): void {
    let names: string[]
    try {
      ensurePrivateDir(jobsDir())
      names = readdirSync(jobsDir())
    } catch {
      return
    }
    for (const name of names) {
      if (!/^job_\d+$/.test(name)) continue
      this.seq = Math.max(this.seq, Number(name.slice('job_'.length)))
      const meta = this.readMeta(name)
      if (!meta) continue
      const state: JobState = meta.state === 'running' ? 'interrupted' : meta.state
      const record: JobRecord = {
        ...meta,
        state,
        ...(state !== meta.state ? { endedAt: Date.now() } : {}),
        logPath: jobLogFile(name),
        lines: this.readTail(jobLogFile(name)),
        partial: '',
        child: null,
        ptyChild: null,
        exited: Promise.resolve(),
        killing: false,
        spawned: false,
        fileBackedLog: false,
        logOffset: 0,
      }
      this.jobs.set(name, record)
      if (state !== meta.state) this.trackMeta(record)
    }
  }

  private readMeta(id: string): JobMeta | null {
    try {
      const raw = readFileSync(jobMetaFile(id), 'utf8')
      const parsed = JSON.parse(raw) as Partial<JobMeta>
      if (typeof parsed.id !== 'string' || typeof parsed.command !== 'string') return null
      return {
        id: parsed.id,
        command: parsed.command,
        cwd: typeof parsed.cwd === 'string' ? parsed.cwd : '',
        notify: (parsed.notify as JobNotify) ?? 'auto',
        origin: readScope(parsed.origin) ?? { gateway: 'local', chatId: 'install' },
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined,
        ...(typeof parsed.turnId === 'string' ? { turnId: parsed.turnId } : {}),
        ...(typeof parsed.detached === 'boolean' ? { detached: parsed.detached } : {}),
        ...(typeof parsed.pty === 'boolean' ? { pty: parsed.pty } : {}),
        state: (parsed.state as JobState) ?? 'error',
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
        endedAt: typeof parsed.endedAt === 'number' ? parsed.endedAt : undefined,
        exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : undefined,
      }
    } catch {
      return null
    }
  }

  private readTail(file: string): string[] {
    try {
      const size = statSync(file).size
      const length = Math.min(size, TAIL_BYTES)
      if (length === 0) return []
      const fd = openSync(file, 'r')
      try {
        const buffer = Buffer.alloc(length)
        readSync(fd, buffer, 0, length, size - length)
        return buffer
          .toString('utf8')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .slice(-MAX_LINES)
          .map((line) => line.slice(0, MAX_LINE_LENGTH))
      } finally {
        closeSync(fd)
      }
    } catch {
      return []
    }
  }
}

export function jobSpawnSpec(
  command: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; detached: boolean } {
  if (platform === 'win32') {
    return { ...windowsShellSpec(command), detached: false }
  }
  return { file: '/bin/sh', args: ['-c', command], detached: true }
}

function hasSystemdUserSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (!runtimeDir) return false
  if (!existsSync(path.join(runtimeDir, 'systemd', 'private'))) return false
  return Boolean(env.DBUS_SESSION_BUS_ADDRESS) || existsSync(path.join(runtimeDir, 'bus'))
}

function probeSystemdUserScope(env: NodeJS.ProcessEnv = process.env): SystemdScopeMode {
  if (process.platform !== 'linux' || !hasSystemdUserSession(env)) return 'unavailable'
  const probe = (args: string[]): boolean => {
    const res = spawnSync('systemd-run', args, {
      stdio: 'ignore',
      timeout: 1_500,
      windowsHide: true,
    })
    return !res.error && res.status === 0
  }
  if (probe(['--user', '--scope', '--quiet', '--collect', '--expand-environment=no', '--', '/bin/true'])) {
    return 'with-expand-no'
  }
  if (probe(['--user', '--scope', '--quiet', '--collect', '--', '/bin/true'])) {
    return 'plain'
  }
  return 'unavailable'
}

/**
 * Wraps a detached Linux job in a transient systemd user scope so apps it
 * launches (e.g. via `gtk-launch`) escape `milo.service`'s cgroup and survive
 * service restarts. Returns the input spec unchanged when scoping is unavailable.
 */
function scopeDetachedJobSpec(
  id: string,
  spec: { file: string; args: string[]; detached: boolean },
  mode: SystemdScopeMode,
): { file: string; args: string[]; detached: boolean } {
  if (mode === 'unavailable') return spec
  const unit = `milo-job-${id}-${Date.now().toString(36)}`
  return {
    file: 'systemd-run',
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      ...(mode === 'with-expand-no' ? ['--expand-environment=no'] : []),
      `--unit=${unit}`,
      '--',
      spec.file,
      ...spec.args,
    ],
    detached: spec.detached,
  }
}
