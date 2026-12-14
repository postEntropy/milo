import { exec, execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { Tool, ToolResult } from './types.js'
import { describeJob } from '../jobs/index.js'
import { clipMiddle } from './output.js'
import { resolveScopedPath } from './walk.js'

export type WindowsShell = 'powershell' | 'cmd'

const schema = z.object({
  command: z
    .string()
    .describe(
      process.platform === 'win32'
        ? 'Shell command to run (executed with PowerShell by default).'
        : 'Shell command to run (executed with /bin/sh).',
    ),
  shell: z
    .enum(['powershell', 'cmd'])
    .optional()
    .describe('Windows only: choose "powershell" (default) or "cmd". Ignored on Linux/macOS.'),
  elevate: z
    .boolean()
    .optional()
    .describe(
      'Windows only: run the command elevated via a UAC Administrator prompt and wait for it to finish.',
    ),
  cwd: z.string().optional().describe('Working directory, relative to the working directory.'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Timeout in ms (default 30000, max 120000). Ignored when `background` is set.'),
  background: z
    .boolean()
    .optional()
    .describe(
      'Run in the background and return a job id instead of waiting. For a long command; no timeout.',
    ),
  pty: z
    .boolean()
    .optional()
    .describe(
      'Run in an interactive pseudo-terminal (PTY) so prompts and TTY checks work. Implies `background: true` and `detach: true` so you can read prompts, reply with `job_input`, or ask the user across turns.',
    ),
  detach: z
    .boolean()
    .optional()
    .describe(
      'Whether the background job is independent of this turn. Leave false (default) when the command is needed for the current task so Milo waits for its result and continues in the same turn without a separate duplicate notice; set true only for an independent command, server, or watcher the user asked to leave running after this turn.',
    ),
  notify: z
    .enum(['auto', 'always', 'never'])
    .optional()
    .describe(
      'For an independent (`detach: true`) background job: controls the separate post-turn completion notification (`auto` default lets Milo decide, `always` notifies on completion, `never` suppresses success notifications while still reporting failures). Does not detach the job from the turn — to run an independent silent job, pass `detach: true` together with `notify: "never"`.',
    ),
})

export type ShellArgs = z.infer<typeof schema>

const DEFAULT_TIMEOUT = 30_000
const MAX_TIMEOUT = 120_000
const MAX_OUTPUT = 20_000
const MAX_BUFFER = 10 * 1024 * 1024

/** The scope tag a routine's own run carries; a background job does not belong there. */
const ROUTINE_GATEWAY = 'routine'

/**
 * The `bwrap` arguments that put one command in a box: the machine read-only, the
 * workspace writable over it, no network, and the process dying with Milo rather
 * than outliving it.
 *
 * A pure function so what the sandbox promises can be read and tested without
 * running a command — the arguments are the policy.
 */
export function sandboxArgs(command: string, cwd: string, workspace: string): string[] {
  const home = path.resolve(homedir())
  // Hide sibling user folders too; in a normal Linux layout that is /home.
  // For /root, masking the parent would cover the whole filesystem, so mask only it.
  const homeRoot = path.dirname(home) === path.parse(home).root ? home : path.dirname(home)
  const runtime = path.dirname(process.execPath)
  const hostStateRoots = ['/var', '/run'].filter((directory) => existsSync(directory))
  const maskedRoots = [homeRoot, ...hostStateRoots].filter(
    (directory) => path.resolve(directory) !== path.resolve(workspace) && path.resolve(directory) !== path.resolve(runtime),
  )
  const projectHiddenRoot = maskedRoots.find((root) => strictlyInside(workspace, root))
  const runtimeHiddenRoot = maskedRoots.find((root) => strictlyInside(runtime, root))
  const projectIsHidden = projectHiddenRoot !== undefined
  const runtimeIsHidden = runtimeHiddenRoot !== undefined && !inside(runtime, workspace)
  const projectMount = '/tmp/milo-sandbox/project'
  const runtimeMount = '/tmp/milo-sandbox/runtime'
  const args = [
    '--ro-bind', '/', '/',
    '--tmpfs', '/tmp',
    '--chmod', '1777', '/tmp',
    '--dir', '/tmp/milo-sandbox',
  ]
  if (projectIsHidden) {
    args.push('--dir', projectMount, '--bind', workspace, projectMount)
  } else {
    args.push('--bind', workspace, workspace)
  }
  if (runtimeIsHidden) {
    args.push('--dir', runtimeMount, '--ro-bind', runtime, runtimeMount)
  }
  // These contain host state or service sockets, not build inputs. A project
  // command gets private scratch space instead of the machine's databases.
  for (const directory of maskedRoots) args.push('--tmpfs', directory)
  if (maskedRoots.some((directory) => path.resolve(directory) === '/var')) {
    args.push('--dir', '/var/tmp', '--chmod', '1777', '/var/tmp')
  }
  // Keep ordinary runtime configuration available under /etc, but hide common
  // credential and private-key stores even when they are readable by this user.
  for (const directory of [
    '/etc/ssh',
    '/etc/NetworkManager/system-connections',
    '/etc/docker',
    '/etc/kubernetes',
    '/etc/wireguard',
    '/etc/letsencrypt',
    '/etc/ssl/private',
    '/etc/credstore',
    '/etc/credstore.encrypted',
  ]) {
    if (existsSync(directory)) args.push('--tmpfs', directory)
  }
  if (projectIsHidden) {
    addMaskedParents(args, projectHiddenRoot!, workspace)
    args.push('--symlink', projectMount, workspace)
  }
  if (path.resolve(workspace) === home) {
    for (const secretDir of ['.ssh', '.gnupg', '.aws', '.milo', '.docker', '.kube']) {
      const target = path.join(home, secretDir)
      if (existsSync(target)) args.push('--tmpfs', target)
    }
  }
  if (runtimeIsHidden) {
    addMaskedParents(args, runtimeHiddenRoot!, runtime)
    args.push('--symlink', runtimeMount, runtime)
  }
  args.push(
    '--dev', '/dev',
    '--proc', '/proc',
    '--unshare-pid',
    '--unshare-net',
    '--die-with-parent',
    '--chdir', cwd,
    '--', '/bin/sh', '-c', command,
  )
  return args
}

/** Creates destinations hidden by the home tmpfs before binding an allowed path back. */
function addMaskedParents(args: string[], root: string, target: string): void {
  const absolute = path.resolve(target)
  const relative = path.relative(root, absolute)
  if (relative === '' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return
  let current = root
  for (const part of path.dirname(relative).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    args.push('--dir', current)
  }
}

function strictlyInside(target: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function inside(target: string, root: string): boolean {
  return path.resolve(target) === path.resolve(root) || strictlyInside(target, root)
}

function sandboxPath(workspace: string): string {
  return [
    path.join(workspace, 'node_modules', '.bin'),
    path.dirname(process.execPath),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter((entry) => existsSync(entry)).join(path.delimiter)
}

/**
 * Encodes a PowerShell command with UTF-8 console output so Windows codepages
 * (e.g. CP850/CP1252) do not garble localized errors or output, and `-EncodedCommand`
 * avoids `cmd.exe` quote-escaping bugs.
 */
export function encodePowerShell(command: string): string {
  const script = `[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function windowsShellSpec(
  command: string,
  shell: WindowsShell = 'powershell',
): { file: string; args: string[] } {
  if (shell === 'cmd') {
    return {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', `chcp 65001 >nul && ${command}`],
    }
  }
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(command)],
  }
}

function psSingleQuote(value: string): string {
  return value.replace(/'/g, "''")
}

export function windowsElevateWrapperScript(options: {
  command: string
  shell?: WindowsShell
  cwd: string
  logFile: string
  exitFile: string
}): string {
  const inner =
    options.shell === 'cmd'
      ? `$spec = @('/d', '/s', '/c', 'chcp 65001 >nul && ${psSingleQuote(options.command)}'); & cmd.exe @spec`
      : options.command
  return [
    "$ErrorActionPreference = 'Continue'",
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    `$__miloLog = '${psSingleQuote(options.logFile)}'`,
    `$__miloExit = '${psSingleQuote(options.exitFile)}'`,
    '$__miloCode = 0',
    'try {',
    `  Set-Location -LiteralPath '${psSingleQuote(options.cwd)}'`,
    '  $global:LASTEXITCODE = 0',
    `  $__miloOut = & { ${inner} } *>&1 | Out-String`,
    '  if ($null -ne $__miloOut) { [System.IO.File]::WriteAllText($__miloLog, $__miloOut, [System.Text.UTF8Encoding]::new($false)) }',
    '  if (-not $?) { $__miloCode = if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 } }',
    '  elseif ($LASTEXITCODE) { $__miloCode = $LASTEXITCODE }',
    '} catch {',
    '  [System.IO.File]::WriteAllText($__miloLog, ($_ | Out-String), [System.Text.UTF8Encoding]::new($false))',
    '  $__miloCode = 1',
    '}',
    '[System.IO.File]::WriteAllText($__miloExit, [string]$__miloCode, [System.Text.UTF8Encoding]::new($false))',
    'exit $__miloCode',
    '',
  ].join('\n')
}

export function windowsElevateLauncherCommand(scriptPath: string): string {
  return `Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', '${psSingleQuote(scriptPath)}')`
}

export const shellTool: Tool<ShellArgs> = {
  name: 'shell_command',
  description:
    'Run a shell command and return its combined stdout/stderr and exit code. Requires user confirmation. ' +
    (process.platform === 'win32'
      ? 'A command that walks a large tree can outlast the default and be killed at the timeout — bound it, raise `timeoutMs`, or set `background: true` for a long command (no timeout). '
      : 'A command that walks a large tree (`du`, `find` over a whole disk) can outlast the default and be killed at the timeout — bound it with `timeout`, raise `timeoutMs`, or set `background: true` for a long command (no timeout). ') +
    'By default (`detach` false/omitted), a background job belongs to this turn: Milo waits for its result with `job_wait` (or before finishing the turn) and continues in the same turn without a separate duplicate notice. ' +
    'Set `detach: true` only for an independent server or background job the person asked to leave running after the turn; `notify` (`auto`, `always`, `never`) applies only to that separate post-turn notice (use `detach: true` with `notify: "never"` for a silent independent job; failures are still reported).',
  schema,
  readOnly: false,
  async execute(args, ctx): Promise<ToolResult> {
    let cwd = ctx.cwd
    if (args.cwd?.trim()) {
      const scoped = resolveScopedPath(ctx.cwd, args.cwd, ctx.confineTo)
      if (!scoped.ok) return { content: scoped.error, isError: true }
      cwd = scoped.path
    }

    const canBackground = Boolean(ctx.jobs) && ctx.origin?.gateway !== ROUTINE_GATEWAY
    const sandboxed = ctx.sandbox === 'workspace'
    const wantsPty = Boolean(args.pty)
    const wantsBackground = Boolean(args.background) || wantsPty
    if (args.elevate) {
      if (process.platform !== 'win32') {
        return {
          content: '`elevate` is only supported on Windows. Use `sudo` on Linux/macOS if needed.',
          isError: true,
        }
      }
      if (sandboxed) {
        return {
          content: 'Cannot run an elevated command while the shell sandbox is on.',
          isError: true,
        }
      }
      if (wantsBackground) {
        return {
          content: 'Elevated commands cannot run as background/PTY jobs; omit `background` and `pty`.',
          isError: true,
        }
      }
      return runElevatedWindows(args, cwd, ctx.signal)
    }
    // A job is started by the manager from a command string, so there is no place
    // to put the box around it. Saying so is better than starting something the
    // person believed was contained.
    if (wantsBackground && canBackground && sandboxed) {
      return {
        content:
          'The shell sandbox is on (sandbox: workspace), and a background or PTY job would run outside it. ' +
          'Run the command in the foreground, or turn the sandbox off.',
        isError: true,
      }
    }
    if (wantsBackground && canBackground) {
      const detached = wantsPty ? true : Boolean(args.detach)
      const started = ctx.jobs!.start({
        command: args.command,
        cwd,
        origin: ctx.origin ?? { gateway: 'local', chatId: 'install' },
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        notify: args.notify,
        detached,
        pty: wantsPty,
      })
      if (!started.ok) return { content: started.error, isError: true }
      if (wantsPty) {
        await ctx.jobs!.waitForOutput(started.job.id, { idleMs: 350, timeoutMs: 3000 })
        const latest = ctx.jobs!.get(started.job.id) ?? started.job
        if (latest.state !== 'running') {
          ctx.jobs!.consume(latest.id)
          return { content: describeJob(latest, 40).trimEnd() }
        }
        return {
          content:
            `${describeJob(latest, 40).trimEnd()}\n\n` +
            'Interactive PTY job is running — send input with `job_input`, check output with `job_status`, or stop it with `job_kill`.',
        }
      }
      return {
        content: detached
          ? `Started independent background job ${started.job.id}: ${args.command}\n` +
            'It runs in the background — the person sees it in the job indicator. ' +
            'Check on it with job_status, stop it with job_kill. You will be told when it ends.'
          : `Started job ${started.job.id}: ${args.command}\n` +
            'It runs in the background — the person sees it in the job indicator. ' +
            'Call job_wait when you need its result to continue, or do independent work first; this turn will stay active until it finishes.',
      }
    }

    const note = wantsBackground
      ? ctx.jobs
        ? 'Background/PTY is not available inside a routine, so the command ran in the foreground.\n'
        : 'Background/PTY jobs are not available here, so the command ran in the foreground.\n'
      : ''

    const timeout = Math.min(args.timeoutMs ?? DEFAULT_TIMEOUT, MAX_TIMEOUT)
    const done = (
      resolve: (result: ToolResult) => void,
      error: (Error & { code?: string | number | null; killed?: boolean }) | null,
      stdout: string,
      stderr: string,
    ) => {
      const combined = `${stdout}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim()
      const body = clipMiddle(combined || '(no output)', MAX_OUTPUT)

      if (sandboxed && error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({
          content:
            'The shell sandbox is on (sandbox: workspace), but bwrap is not installed. ' +
            'Install bubblewrap, or set `sandbox: off` in the config.',
          isError: true,
        })
        return
      }
      if (error?.killed) {
        resolve({ content: `${note}Command timed out after ${timeout}ms.\n${body}`, isError: true })
        return
      }
      if (error && typeof error.code !== 'number') {
        resolve({ content: `${note}Failed to run command: ${error.message}`, isError: true })
        return
      }

      const exitCode = error && typeof error.code === 'number' ? error.code : 0
      resolve({ content: `${note}exit ${exitCode}\n${body}` })
    }

    return new Promise<ToolResult>((resolve) => {
      if (sandboxed) {
        if (process.platform === 'win32') {
          resolve({
            content:
              'The shell sandbox (sandbox: workspace) relies on bubblewrap (bwrap) and is only supported on Linux. ' +
              'Set `sandbox: off` in the config on Windows.',
            isError: true,
          })
          return
        }
        // The workspace is the project's folder; a turn with no project works in
        // its own cwd, so that is the only thing it may write to.
        const workspace = ctx.confineTo ?? ctx.cwd
        execFile(
          'bwrap',
          sandboxArgs(args.command, cwd, workspace),
          {
            cwd,
            timeout,
            maxBuffer: MAX_BUFFER,
            signal: ctx.signal,
            env: {
              PATH: sandboxPath(workspace),
              HOME: '/tmp',
              TMPDIR: '/tmp',
              LANG: process.env.LANG ?? 'C.UTF-8',
              TERM: process.env.TERM ?? 'dumb',
            },
          },
          (error, stdout, stderr) => done(resolve, error, stdout, stderr),
        )
        return
      }
      if (process.platform === 'win32') {
        const spec = windowsShellSpec(args.command, args.shell)
        execFile(
          spec.file,
          spec.args,
          { cwd, timeout, maxBuffer: MAX_BUFFER, signal: ctx.signal, windowsHide: true },
          (error, stdout, stderr) => done(resolve, error, stdout, stderr),
        )
        return
      }
      exec(
        args.command,
        { cwd, timeout, maxBuffer: MAX_BUFFER, signal: ctx.signal },
        (error, stdout, stderr) => done(resolve, error, stdout, stderr),
      )
    })
  },
}

async function runElevatedWindows(
  args: ShellArgs,
  cwd: string,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-uac-'))
  const scriptPath = path.join(dir, 'run.ps1')
  const logFile = path.join(dir, 'output.log')
  const exitFile = path.join(dir, 'exit.code')
  const timeout = Math.min(args.timeoutMs ?? MAX_TIMEOUT, MAX_TIMEOUT)

  try {
    writeFileSync(
      scriptPath,
      windowsElevateWrapperScript({
        command: args.command,
        shell: args.shell,
        cwd,
        logFile,
        exitFile,
      }),
      'utf8',
    )

    const spec = windowsShellSpec(windowsElevateLauncherCommand(scriptPath), 'powershell')
    return await new Promise<ToolResult>((resolve) => {
      execFile(
        spec.file,
        spec.args,
        { cwd, timeout, maxBuffer: MAX_BUFFER, signal, windowsHide: true },
        (error, stdout, stderr) => {
          if (error?.killed) {
            resolve({
              content: `Elevated command timed out after ${timeout}ms (the Windows UAC prompt may still be waiting for approval).`,
              isError: true,
            })
            return
          }
          if (error || !existsSync(exitFile)) {
            const detail = `${stdout}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim()
            resolve({
              content:
                'The Windows UAC elevation prompt was canceled or failed to run.' +
                (detail ? `\n${clipMiddle(detail, MAX_OUTPUT)}` : ''),
              isError: true,
            })
            return
          }
          const rawCode = readFileSync(exitFile, 'utf8').trim()
          const exitCode = Number.parseInt(rawCode, 10)
          const code = Number.isNaN(exitCode) ? 1 : exitCode
          const output = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim() : ''
          resolve({ content: `exit ${code}\n${clipMiddle(output || '(no output)', MAX_OUTPUT)}` })
        },
      )
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
