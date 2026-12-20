import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { JobInfo } from '../src/core/jobs/index.js'
import type { AgentRuntime } from '../src/core/runtime.js'
import type { Session } from '../src/core/session.js'
import type { OutgoingFile } from '../src/core/outgoing.js'
import type { ToolContext } from '../src/core/tools/types.js'

// Point the app at a throwaway home *before* the modules that read it load.
const home = mkdtempSync(path.join(tmpdir(), 'milo-jobs-'))
process.env.MILO_HOME = home

const { JobManager, announceJob, attachJobNotifier, describeJob, jobPrompt, jobSpawnSpec } = await import('../src/core/jobs/index.js')
const { stripAnsi } = await import('../src/core/jobs/pty.js')
const { SILENT } = await import('../src/core/silent.js')
const { buildSystemPrompt } = await import('../src/core/agent/system.js')
const { createJobStatusTool, createJobWaitTool, createJobInputTool, createJobKillTool } = await import('../src/core/tools/jobs.js')
const { approvalKey } = await import('../src/core/tools/permission.js')
const { shellTool } = await import('../src/core/tools/shell.js')
const { jobDir, jobMetaFile, jobsDir } = await import('../src/core/config/paths.js')

const origin = { gateway: 'cli', chatId: 'main' }
const signal = new AbortController().signal
const ctx = (jobs: InstanceType<typeof JobManager>): ToolContext => ({
  cwd: process.cwd(),
  signal,
  jobs,
  origin,
})

const settle = (jobs: InstanceType<typeof JobManager>): Promise<JobInfo> =>
  new Promise((resolve) => jobs.onSettled(resolve))

beforeEach(() => {
  rmSync(jobsDir(), { recursive: true, force: true })
})

describe('JobManager', () => {
  it('starts a command, returns at once, and settles when it ends', async () => {
    const jobs = new JobManager()
    const done = settle(jobs)
    const started = jobs.start({ command: 'echo hello', cwd: process.cwd(), origin })
    expect(started.ok).toBe(true)
    const job = await done
    expect(job.state).toBe('done')
    expect(job.exitCode).toBe(0)
    expect(job.lines.join('\n')).toContain('hello')
    await jobs.close()
  })

  it('uses PowerShell without Unix process-group detachment on Windows', () => {
    const win = jobSpawnSpec('Get-Process', 'win32')
    expect(win.file).toBe('powershell.exe')
    expect(win.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(win.detached).toBe(false)

    const nix = jobSpawnSpec('sleep 1', 'linux')
    expect(nix).toEqual({ file: '/bin/sh', args: ['-c', 'sleep 1'], detached: true })
  })

  it('runs detached jobs cleanly with or without systemd user scoping and preserves literal shell variables', async () => {
    const unscoped = new JobManager({ probeSystemdScope: () => 'unavailable' })
    const unscopedDone = settle(unscoped)
    const unscopedStart = unscoped.start({
      command: 'FOO=bar; printf "%s:%s" "${FOO}" "$$"',
      cwd: process.cwd(),
      origin,
      detached: true,
    })
    expect(unscopedStart.ok).toBe(true)
    const unscopedJob = await unscopedDone
    expect(unscopedJob.state).toBe('done')
    expect(unscopedJob.lines.join('')).toMatch(/^bar:\d+$/)
    await unscoped.close()

    const scoped = new JobManager()
    const scopedDone = settle(scoped)
    const scopedStart = scoped.start({
      command: 'FOO=baz; printf "%s:%s" "${FOO}" "$$"',
      cwd: process.cwd(),
      origin,
      detached: true,
    })
    expect(scopedStart.ok).toBe(true)
    const scopedJob = await scopedDone
    expect(scopedJob.state).toBe('done')
    expect(scopedJob.lines.join('')).toMatch(/^baz:\d+$/)
    await scoped.close()
  })

  it('keeps detached non-PTY jobs alive on close({ keepDetached: true }) while still killing attached jobs', async () => {
    const pidFile = path.join(home, 'detached-pid.txt')
    rmSync(pidFile, { force: true })
    const jobs = new JobManager({ probeSystemdScope: () => 'unavailable' })
    const detached = jobs.start({
      command: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
      cwd: process.cwd(),
      origin,
      detached: true,
    })
    const attached = jobs.start({
      command: 'sleep 30',
      cwd: process.cwd(),
      origin,
      detached: false,
    })
    expect(detached.ok && attached.ok).toBe(true)
    if (!detached.ok || !attached.ok) return

    let childPid = 0
    for (let i = 0; i < 100; i += 1) {
      try {
        const raw = Number(await import('node:fs').then((fs) => fs.readFileSync(pidFile, 'utf8').trim()))
        if (Number.isInteger(raw) && raw > 0) {
          childPid = raw
          break
        }
      } catch {
        // Wait for the child to write its PID.
      }
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    expect(childPid).toBeGreaterThan(0)

    try {
      await jobs.close({ keepDetached: true })
      expect(jobs.get(attached.job.id)?.state).toBe('killed')
      // Detached process must still be alive after graceful shutdown.
      expect(() => process.kill(childPid, 0)).not.toThrow()
    } finally {
      try {
        process.kill(-childPid, 'SIGKILL')
      } catch {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          // Already exited.
        }
      }
      rmSync(pidFile, { force: true })
    }
  })

  it('lets a detached job keep writing to stdout after the parent process exits without SIGPIPE', async () => {
    const { spawnSync } = await import('node:child_process')
    const { existsSync, readFileSync } = await import('node:fs')
    const markerFile = path.join(home, 'survived-after-parent-exit.txt')
    const parentHome = mkdtempSync(path.join(tmpdir(), 'milo-detached-parent-'))
    rmSync(markerFile, { force: true })

    // Run a short-lived parent process that launches a detached job writing to stdout
    // AFTER the parent calls close({ keepDetached: true }) and exits.
    const parentScript = `
      process.env.MILO_HOME = ${JSON.stringify(parentHome)};
      const { JobManager } = await import(${JSON.stringify(path.resolve(process.cwd(), 'src/core/jobs/index.ts'))});
      const jobs = new JobManager({ probeSystemdScope: () => 'unavailable' });
      const res = jobs.start({
        command: 'sleep 0.25; echo after-parent-exit-1; echo after-parent-exit-2; echo survived > ' + ${JSON.stringify(JSON.stringify(markerFile))},
        cwd: process.cwd(),
        origin: { gateway: 'cli', chatId: 'main' },
        detached: true,
      });
      if (!res.ok) process.exit(2);
      await jobs.close({ keepDetached: true });
      process.exit(0);
    `
    const tsxCli = path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs')
    const parentRun = spawnSync(process.execPath, [tsxCli, '--input-type=module', '-e', parentScript], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(parentRun.status).toBe(0)

    try {
      let survived = false
      for (let i = 0; i < 60; i += 1) {
        if (existsSync(markerFile)) {
          survived = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(survived).toBe(true)
      expect(readFileSync(markerFile, 'utf8').trim()).toBe('survived')
      const logContent = readFileSync(path.join(parentHome, 'jobs', 'job_1', 'output.log'), 'utf8')
      expect(logContent).toContain('after-parent-exit-1')
      expect(logContent).toContain('after-parent-exit-2')
    } finally {
      rmSync(markerFile, { force: true })
      rmSync(parentHome, { recursive: true, force: true })
    }
  })

  it('keeps the exit code of a command that failed', async () => {
    const jobs = new JobManager()
    const done = settle(jobs)
    jobs.start({ command: 'echo boom >&2; exit 3', cwd: process.cwd(), origin })
    const job = await done
    expect(job.state).toBe('error')
    expect(job.exitCode).toBe(3)
    expect(job.lines.join('\n')).toContain('boom')
    await jobs.close()
  })

  it('stops a running job, and says it was killed rather than failed', async () => {
    const jobs = new JobManager()
    const done = settle(jobs)
    const started = jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    expect(jobs.kill(started.job.id)).toBe(true)
    const job = await done
    expect(job.state).toBe('killed')
    await jobs.close()
  })

  it('refuses to start more than the cap allows', async () => {
    const jobs = new JobManager({ max: 1 })
    expect(jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin }).ok).toBe(true)
    const refused = jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error).toMatch(/Already running/)
    await jobs.close()
  })

  it('reads the chat a job named before the field was renamed', () => {
    const id = 'job_1'
    mkdirSync(jobDir(id), { recursive: true })
    writeFileSync(
      jobMetaFile(id),
      JSON.stringify({
        id,
        command: 'echo hi',
        cwd: '/',
        notify: 'auto',
        origin: { gateway: 'telegram', conversationId: '123' },
        state: 'done',
        startedAt: Date.now(),
      }),
    )
    const jobs = new JobManager()
    // An old job still knows where its end is announced.
    expect(jobs.get(id)?.origin).toEqual({ gateway: 'telegram', chatId: '123' })
  })

  it('reads a job a dead process left running back as interrupted', () => {
    const id = 'job_1'
    mkdirSync(jobDir(id), { recursive: true })
    writeFileSync(
      jobMetaFile(id),
      JSON.stringify({
        id,
        command: 'sleep 999',
        cwd: '/',
        notify: 'auto',
        origin,
        state: 'running',
        startedAt: Date.now(),
      }),
    )
    const jobs = new JobManager()
    expect(jobs.get(id)?.state).toBe('interrupted')
  })
})

describe('the job tools', () => {
  it('job_status reports a finished job and its tail', async () => {
    const jobs = new JobManager()
    const done = settle(jobs)
    jobs.start({ command: 'echo first; echo second', cwd: process.cwd(), origin })
    const job = await done
    const status = createJobStatusTool(jobs)
    const result = await status.execute({ id: job.id }, ctx(jobs))
    expect(result.content).toContain('done')
    expect(result.content).toContain('second')
    await jobs.close()
  })

  it('job_kill stops a running job', async () => {
    const jobs = new JobManager()
    const started = jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const kill = createJobKillTool(jobs)
    const result = await kill.execute({ id: started.job.id }, ctx(jobs))
    expect(result.content).toContain(`Stopped job ${started.job.id}`)
    await jobs.close()
  })
})

describe('shell_command background', () => {
  it('returns a job id at once and leaves the command running', async () => {
    const jobs = new JobManager()
    const result = await shellTool.execute({ command: 'echo hi', background: true }, ctx(jobs))
    expect(result.content).toMatch(/Started job job_\d+/)
    await jobs.close()
  })

  it('runs in the foreground inside a routine, and says so', async () => {
    const jobs = new JobManager()
    const result = await shellTool.execute(
      { command: 'echo inline', background: true },
      { ...ctx(jobs), origin: { gateway: 'routine', chatId: 'r1' } },
    )
    expect(result.content).toContain('ran in the foreground')
    expect(result.content).toContain('inline')
    await jobs.close()
  })
})

describe('the jobs line in the system prompt', () => {
  const running = (): JobInfo => ({
    id: 'job_1',
    command: 'yt-dlp https://example.com/v',
    cwd: '/',
    notify: 'auto',
    origin,
    state: 'running',
    startedAt: Date.now() - 65_000,
    logPath: '/l',
    lines: [],
  })
  const prompt = (jobs: JobInfo[]) =>
    buildSystemPrompt({ base: 'x', cwd: '/tmp', provider: 'p', model: 'm', tools: [], memories: [], jobs: { jobs } })

  it('names the running jobs', () => {
    const text = prompt([running()])
    expect(text).toContain('Background jobs right now')
    expect(text).toContain('job_1')
    expect(text).toContain('1m 5s')
  })

  it('says nothing when no job is running', () => {
    const text = prompt([{ ...running(), state: 'done', endedAt: Date.now(), exitCode: 0 }])
    expect(text).not.toContain('Background jobs right now')
  })
})

describe('the announcement', () => {
  const job = (over: Partial<JobInfo> = {}): JobInfo => ({
    id: 'job_1',
    command: 'yt-dlp https://example.com/v',
    cwd: '/',
    notify: 'auto',
    origin,
    state: 'done',
    startedAt: Date.now() - 5_000,
    endedAt: Date.now(),
    exitCode: 0,
    logPath: '/l',
    lines: ['line one', 'line two'],
    ...over,
  })

  const fakeSession = (reply: string, files: OutgoingFile[] = []): Session =>
    ({
      notify: async function* () {
        yield { type: 'text-delta', delta: reply }
      },
      takeOutgoing: () => files,
    }) as unknown as Session

  it('names the job, its outcome and the tail in the instruction', () => {
    const text = jobPrompt(job())
    expect(text).toContain('job_1')
    expect(text).toContain('finished')
    expect(text).toContain('yt-dlp')
    expect(text).toContain('line two')
  })

  it('offers silence only for a success that was not asked to be told', () => {
    expect(jobPrompt(job({ notify: 'auto' }))).toContain(SILENT)
    expect(jobPrompt(job({ notify: 'always' }))).not.toContain(SILENT)
    expect(jobPrompt(job({ state: 'error', exitCode: 1, notify: 'auto' }))).not.toContain(SILENT)
  })

  it('announces what the turn said', async () => {
    const message = await announceJob(fakeSession('it downloaded'), job())
    expect(message?.text).toBe('it downloaded')
  })

  it('stays silent for an auto success that Milo judged unnecessary', async () => {
    expect(await announceJob(fakeSession(SILENT), job())).toBeNull()
  })

  it('still says something when it should have spoken', async () => {
    const message = await announceJob(fakeSession(SILENT), job({ notify: 'always' }))
    expect(message?.text).toContain('job_1')
  })

  it('never tells when the person asked not to — for a success', async () => {
    const jobs = new JobManager()
    let delivered = false
    const runtime = { jobs, getSession: async () => fakeSession('x') } as unknown as AgentRuntime
    attachJobNotifier(runtime, () => {
      delivered = true
    })
    const settled = new Promise<void>((resolve) => jobs.onSettled(() => resolve()))
    jobs.start({ command: 'echo done', cwd: process.cwd(), origin, notify: 'never' })
    await settled
    await new Promise((resolve) => setImmediate(resolve))
    expect(delivered).toBe(false)
    await jobs.close()
  })

  it('tells anyway when a quiet job fails — nothing fails in silence', async () => {
    const jobs = new JobManager()
    const runtime = { jobs, getSession: async () => fakeSession('it broke') } as unknown as AgentRuntime
    const announced = new Promise<string>((resolve) => {
      attachJobNotifier(runtime, (_job, message) => resolve(message.text))
    })
    jobs.start({ command: 'exit 1', cwd: process.cwd(), origin, notify: 'never' })
    expect(await announced).toBe('it broke')
    await jobs.close()
  })
})

describe('a job belongs to the session that started it', () => {
  it('is listed and stopped only by that session', async () => {
    const jobs = new JobManager()
    const started = jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin, sessionId: 'sess-a' })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    // Another session neither sees it nor may stop it.
    expect(jobs.list('sess-b')).toEqual([])
    expect(jobs.list('sess-a').map((job) => job.id)).toEqual([started.job.id])
    expect(jobs.kill(started.job.id, 'sess-b')).toBe(false)
    expect(jobs.get(started.job.id)?.state).toBe('running')

    // Its own session stops it.
    expect(jobs.kill(started.job.id, 'sess-a')).toBe(true)
    await jobs.close()
  })

  it('is hidden from another session by the tools', async () => {
    const jobs = new JobManager()
    const started = jobs.start({ command: 'sleep 30', cwd: process.cwd(), origin, sessionId: 'sess-a' })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const other = { ...ctx(jobs), sessionId: 'sess-b' }
    const status = await createJobStatusTool(jobs).execute({ id: started.job.id }, other)
    expect(status.content).toBe(`No job "${started.job.id}".`)
    const kill = await createJobKillTool(jobs).execute({ id: started.job.id }, other)
    expect(kill.content).toBe(`No job "${started.job.id}".`)

    // The session that made it still sees it.
    const mine = { ...ctx(jobs), sessionId: 'sess-a' }
    expect((await createJobStatusTool(jobs).execute({ id: started.job.id }, mine)).content).toContain('running')
    await jobs.close()
  })
})

describe('job_wait and turn-scoped job coordination', () => {
  it('waits for a running job to finish and marks it consumed', async () => {
    const jobs = new JobManager()
    const started = jobs.start({
      command: 'sleep 0.05 && echo tool-ready',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-wait',
      turnId: 'turn-1',
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const waitTool = createJobWaitTool(jobs)
    const result = await waitTool.execute(
      { id: started.job.id },
      { ...ctx(jobs), sessionId: 'sess-wait', turnId: 'turn-1' },
    )

    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('done')
    expect(result.content).toContain('tool-ready')
    expect(jobs.isConsumed(started.job.id)).toBe(true)
    await jobs.close()
  })

  it('returns immediately when a job settled before job_wait was called', async () => {
    const jobs = new JobManager()
    const done = settle(jobs)
    const started = jobs.start({
      command: 'echo early-done',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-early',
      turnId: 'turn-early',
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await done

    const waitTool = createJobWaitTool(jobs)
    const result = await waitTool.execute(
      { id: started.job.id },
      { ...ctx(jobs), sessionId: 'sess-early', turnId: 'turn-early' },
    )
    expect(result.content).toContain('done')
    expect(result.content).toContain('early-done')
    expect(result.waited).toBeUndefined()
    expect(jobs.isConsumed(started.job.id)).toBe(true)

    const repeated = await waitTool.execute(
      { id: started.job.id },
      { ...ctx(jobs), sessionId: 'sess-early', turnId: 'turn-early' },
    )
    expect(repeated.waited).toBe(false)

    const running = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-early',
      turnId: 'turn-early',
    })
    expect(running.ok).toBe(true)
    if (running.ok) {
      const mixedAny = await waitTool.execute(
        { ids: [started.job.id, running.job.id], mode: 'any' },
        { ...ctx(jobs), sessionId: 'sess-early', turnId: 'turn-early' },
      )
      expect(mixedAny.waited).toBe(false)
    }
    await jobs.close()
  })

  it('wakes job_wait early when user steering arrives', async () => {
    const jobs = new JobManager()
    const started = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-steer',
      turnId: 'turn-steer',
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    let steered = false
    setTimeout(() => {
      steered = true
    }, 30)

    const waitTool = createJobWaitTool(jobs)
    const result = await waitTool.execute(
      { id: started.job.id },
      {
        ...ctx(jobs),
        sessionId: 'sess-steer',
        turnId: 'turn-steer',
        hasSteering: () => steered,
      },
    )

    expect(result.content).toContain('Wait interrupted by a new message from the user')
    expect(jobs.get(started.job.id)?.state).toBe('running')
    expect(jobs.isConsumed(started.job.id)).toBe(false)
    await jobs.close()
  })

  it('aborts job_wait with AbortError when the turn is cancelled', async () => {
    const jobs = new JobManager()
    const started = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-abort',
      turnId: 'turn-abort',
    })
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)

    const waitTool = createJobWaitTool(jobs)
    await expect(
      waitTool.execute(
        { id: started.job.id },
        { ...ctx(jobs), signal: controller.signal, sessionId: 'sess-abort', turnId: 'turn-abort' },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await jobs.close()
  })

  it('defers onSettled while a turn is active, suppresses consumed jobs, and kills only non-detached jobs on abort', async () => {
    const jobs = new JobManager()
    const announced: string[] = []
    jobs.onSettled((job) => announced.push(job.id))

    jobs.beginTurn('turn-a', 'sess-1')
    const attached = jobs.start({
      command: 'echo fast',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-1',
      turnId: 'turn-a',
      detached: false,
    })
    const detached = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-1',
      turnId: 'turn-a',
      detached: true,
    })
    const abortTarget = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 'sess-1',
      turnId: 'turn-a',
      detached: false,
    })
    expect(attached.ok && detached.ok && abortTarget.ok).toBe(true)
    if (!attached.ok || !detached.ok || !abortTarget.ok) return

    // Wait for `attached` to settle while turn-a is still active.
    for (let i = 0; i < 100 && jobs.get(attached.job.id)?.state === 'running'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(jobs.get(attached.job.id)?.state).toBe('done')
    // Must not announce while the turn is active.
    expect(announced).toEqual([])

    // Mark `attached` as consumed in-turn, then abort the turn.
    jobs.consume(attached.job.id)
    jobs.endTurn('turn-a', { aborted: true })

    // Neither the consumed job nor the non-detached job killed on abort is announced.
    expect(announced).toEqual([])
    // The non-detached running job is stopped; the independent detached job stays running.
    for (let i = 0; i < 100 && jobs.get(abortTarget.job.id)?.state === 'running'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(jobs.get(abortTarget.job.id)?.state).toBe('killed')
    expect(jobs.get(detached.job.id)?.state).toBe('running')

    await jobs.close()
  })

  it('marks shell_command background jobs detached only when detach=true, keeping notify=never turn-attached', async () => {
    const jobs = new JobManager()
    const attachedRes = await shellTool.execute(
      { command: 'sleep 10', background: true },
      { ...ctx(jobs), sessionId: 's1', turnId: 't1' },
    )
    const quietAttachedRes = await shellTool.execute(
      { command: 'sleep 10', background: true, notify: 'never' },
      { ...ctx(jobs), sessionId: 's1', turnId: 't1' },
    )
    const detachedRes = await shellTool.execute(
      { command: 'sleep 10', background: true, detach: true },
      { ...ctx(jobs), sessionId: 's1', turnId: 't1' },
    )
    const silentDetachedRes = await shellTool.execute(
      { command: 'sleep 10', background: true, detach: true, notify: 'never' },
      { ...ctx(jobs), sessionId: 's1', turnId: 't1' },
    )
    expect(attachedRes.content).toContain('job_wait')
    expect(quietAttachedRes.content).toContain('job_wait')
    expect(detachedRes.content).toContain('independent background job')
    expect(silentDetachedRes.content).toContain('independent background job')

    const all = jobs.list('s1')
    expect(all.filter((j) => j.detached === undefined)).toHaveLength(2)
    expect(all.filter((j) => j.detached === true)).toHaveLength(2)
    expect(all.filter((j) => j.notify === 'never')).toHaveLength(2)
    expect(all.some((j) => j.detached === undefined && j.notify === 'never')).toBe(true)
    expect(all.some((j) => j.detached === true && j.notify === 'never')).toBe(true)
    await jobs.close()
  })

  it('runs an interactive PTY job, surfaces unterminated prompts, and accepts job_input', async () => {
    const jobs = new JobManager()
    const jobInput = createJobInputTool(jobs)
    const script =
      "process.stdout.write('Code: '); " +
      "process.stdin.setEncoding('utf8'); " +
      "process.stdin.once('data', (d) => { console.log('Got:' + d.trim()); process.exit(0) })"
    const startRes = await shellTool.execute(
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`, pty: true },
      { ...ctx(jobs), sessionId: 's1', turnId: 't1' },
    )
    expect(startRes.isError).toBeUndefined()
    expect(startRes.content).toContain('Code:')
    expect(startRes.content).toContain('job_input')

    const [running] = jobs.list('s1')
    expect(running?.pty).toBe(true)
    expect(running?.detached).toBe(true)
    expect(describeJob(running!)).toContain('Code:')

    const replyRes = await jobInput.execute(
      { id: running!.id, input: '4242' },
      { ...ctx(jobs), sessionId: 's1', turnId: 't2' },
    )
    expect(replyRes.isError).toBeUndefined()
    expect(replyRes.content).toContain('Got:4242')
    expect(jobs.get(running!.id)?.state).toBe('done')

    // Sending input to a settled job fails clearly.
    const afterRes = await jobInput.execute(
      { id: running!.id, input: 'again' },
      { ...ctx(jobs), sessionId: 's1', turnId: 't2' },
    )
    expect(afterRes.isError).toBe(true)
    expect(afterRes.content).toContain('already done')

    await jobs.close()
  })

  it('refuses job_input on non-PTY jobs and jobs from another session', async () => {
    const jobs = new JobManager()
    const jobInput = createJobInputTool(jobs)
    const nonPty = jobs.start({
      command: 'sleep 10',
      cwd: process.cwd(),
      origin,
      sessionId: 's1',
    })
    expect(nonPty.ok).toBe(true)
    if (!nonPty.ok) return

    const wrongKind = await jobInput.execute(
      { id: nonPty.job.id, input: 'hi' },
      { ...ctx(jobs), sessionId: 's1' },
    )
    expect(wrongKind.isError).toBe(true)
    expect(wrongKind.content).toContain('not an interactive PTY job')

    const wrongSession = await jobInput.execute(
      { id: nonPty.job.id, input: 'hi' },
      { ...ctx(jobs), sessionId: 's2' },
    )
    expect(wrongSession.isError).toBe(true)
    expect(wrongSession.content).toContain('No job')

    await jobs.close()
  })

  it('scopes job_input approvals per job id and strips ANSI escape sequences', () => {
    expect(approvalKey('job_input', { id: 'job_3', input: 'y' }, process.cwd())).toBe('job:job_3')
    expect(approvalKey('job_input', { input: 'y' }, process.cwd())).toBeNull()
    expect(stripAnsi('\u001b[32mOK\u001b[0m \u001b]0;title\u0007Code: ')).toBe('OK Code: ')
  })
})
