import type { MemoryScope } from '../memory/types.js'

/**
 * Where a job is in its life. `interrupted` is a job a dead Milo left behind:
 * the process that owned it is gone, and saying `running` would be a lie the
 * surface could never resolve.
 */
export type JobState = 'running' | 'done' | 'error' | 'killed' | 'interrupted'

/**
 * Who is told when a job ends, from what the person said when it was started:
 * `always` when they asked to be told, `never` when they asked not to, and
 * `auto` (the default) when they did not say — Milo decides then, with the
 * conversation in front of it.
 */
export type JobNotify = 'auto' | 'always' | 'never'

export interface JobStartInput {
  command: string
  cwd: string
  /** The conversation to tell when it ends. */
  origin: MemoryScope
  /**
   * The session that started it. A job belongs to that session: its strip is drawn
   * only there, and only there may it be stopped. Absent on a job started with no
   * session behind it — the terminal's own bootstrap, a bare test.
   */
  sessionId?: string
  /**
   * The turn that started this job. Non-detached jobs belong to that turn until it
   * finishes or consumes their result, so the turn continues automatically instead
   * of ending while the command is still running or after an early completion race.
   */
  turnId?: string
  /**
   * Whether this job was intentionally detached to run independently after the
   * turn ends (e.g. a server or user-requested background download).
   */
  detached?: boolean
  /** Whether the job runs attached to an interactive pseudo-terminal (PTY). */
  pty?: boolean
  notify?: JobNotify
}

/** What is written to disk about a job, and what survives a restart. */
export interface JobMeta {
  id: string
  command: string
  cwd: string
  notify: JobNotify
  origin: MemoryScope
  /** The session that started it; see `JobStartInput`. Absent on an older record. */
  sessionId?: string
  /** The turn that started it; see `JobStartInput`. Absent on an older record. */
  turnId?: string
  /** Whether the job was started as independent/detached from the turn. */
  detached?: boolean
  /** Whether the job runs attached to an interactive pseudo-terminal (PTY). */
  pty?: boolean
  state: JobState
  startedAt: number
  endedAt?: number
  exitCode?: number
}

/** A job as anything outside the manager reads it — the prompt, a surface, a tool. */
export interface JobInfo extends JobMeta {
  /** Where the full output was written, 0600. */
  logPath: string
  /** The tail of the output, oldest first. */
  lines: string[]
  /** Unterminated current line while running (for example an interactive prompt). */
  partial?: string
}

/** The jobs as the system prompt describes them: the live state of what is running. */
export interface JobFacts {
  jobs: JobInfo[]
}

/** A job that started, or the reason it did not. */
export type JobStartResult = { ok: true; job: JobInfo } | { ok: false; error: string }
