import { execFile, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { readConfig } from '../core/config/load.js'
import { findInstallRoot } from '../core/version.js'
import { errorMessage } from '../util/errors.js'

const execFileAsync = promisify(execFile)

export interface ServiceIo {
  out(line: string): void
  err(line: string): void
}

export interface ServiceCommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface ServiceDeps {
  platform?: NodeJS.Platform
  isRoot?: boolean
  uid?: number
  homeDir?: string
  xdgConfigHome?: string
  programData?: string
  userId?: string
  installRoot?: string
  nodePath?: string
  envPath?: string
  miloHome?: string
  webConfig?: { enabled: boolean; host: string; port: number } | null
  isPidRunning?: (pid: number) => boolean
  run?: (command: string, args: string[], inheritStdio?: boolean) => ServiceCommandResult
}

type ServiceAction = 'install' | 'uninstall' | 'start' | 'stop' | 'restart' | 'status' | 'logs'

interface ParsedServiceArgs {
  action?: ServiceAction
  system: boolean
  noWeb: boolean
  webPort?: number
  follow: boolean
  lines: number
  help: boolean
  error?: string
}

const VALID_ACTIONS: readonly ServiceAction[] = [
  'install',
  'uninstall',
  'start',
  'stop',
  'restart',
  'status',
  'logs',
]

const SYSTEMD_UNIT_NAME = 'milo.service'
const LAUNCHD_LABEL = 'com.milo.serve'
const WINDOWS_TASK_NAME = 'Milo'

const USAGE = [
  'Usage:',
  '  milo service install [--system] [--no-web] [--web-port <port>]',
  '                                 Install and start Milo as a background service',
  '  milo service uninstall [--system]',
  '                                 Stop, disable, and remove the background service',
  '  milo service start [--system]    Start the installed service',
  '  milo service stop [--system]     Stop the installed service',
  '  milo service restart [--system]  Restart the installed service',
  '  milo service status [--system]   Show whether the service is installed and running',
  '  milo service logs [--system] [-f|--follow] [-n <lines>]',
  '                                 Show service logs',
].join('\n')

function parseServiceArgs(argv: string[]): ParsedServiceArgs {
  const args = argv[0] === 'service' ? argv.slice(1) : argv
  const parsed: ParsedServiceArgs = {
    system: false,
    noWeb: false,
    follow: false,
    lines: 50,
    help: false,
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--help' || arg === '-h' || arg === 'help') {
      parsed.help = true
    } else if (arg === '--system') {
      parsed.system = true
    } else if (arg === '--no-web') {
      parsed.noWeb = true
    } else if (arg === '-f' || arg === '--follow') {
      parsed.follow = true
    } else if (arg === '--web-port') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) {
        return { ...parsed, error: 'Missing value for "--web-port".' }
      }
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ...parsed, error: `Invalid --web-port "${value}". Expected a port between 1 and 65535.` }
      }
      parsed.webPort = port
      i += 1
    } else if (arg === '-n' || arg === '--lines') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) {
        return { ...parsed, error: `Missing value for "${arg}".` }
      }
      const lines = Number(value)
      if (!Number.isInteger(lines) || lines < 1) {
        return { ...parsed, error: `Invalid ${arg} "${value}". Expected a positive integer.` }
      }
      parsed.lines = lines
      i += 1
    } else if (arg.startsWith('-')) {
      return {
        ...parsed,
        error: `Unknown option "${arg}". Valid options: --system, --no-web, --web-port <port>, -f (--follow), -n <lines>, --help (-h).`,
      }
    } else if (!parsed.action) {
      if (!VALID_ACTIONS.includes(arg as ServiceAction)) {
        return {
          ...parsed,
          error: `Unknown service command "${arg}". Valid commands: ${VALID_ACTIONS.join(', ')}.`,
        }
      }
      parsed.action = arg as ServiceAction
    } else {
      return {
        ...parsed,
        error: `Unexpected argument "${arg}".`,
      }
    }
  }

  return parsed
}

function defaultRun(command: string, args: string[], inheritStdio = false): ServiceCommandResult {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return {
    code: result.status ?? (result.error ? 1 : 0),
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: result.error ? errorMessage(result.error) : (typeof result.stderr === 'string' ? result.stderr : ''),
  }
}

async function defaultRunAsync(command: string, args: string[]): Promise<ServiceCommandResult> {
  try {
    const result = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    })
    return {
      code: 0,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const code = typeof failed.code === 'number' ? failed.code : 1
    return {
      code,
      stdout: typeof failed.stdout === 'string' ? failed.stdout : '',
      stderr: typeof failed.stderr === 'string' ? failed.stderr : (failed.message ?? errorMessage(error)),
    }
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function buildServeArgs(parsed: Pick<ParsedServiceArgs, 'noWeb' | 'webPort'>): string[] {
  const args: string[] = []
  if (parsed.noWeb) args.push('--no-web')
  if (parsed.webPort !== undefined) args.push('--web-port', String(parsed.webPort))
  return args
}

function systemdQuote(value: string): string {
  if (!/[\s"'\\]/.test(value)) return value
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function renderSystemdUnit(options: {
  nodePath: string
  serveScript: string
  serveArgs: string[]
  workingDirectory: string
  homeDir: string
  envPath: string
  miloHome?: string
  system: boolean
}): string {
  const execParts = [options.nodePath, options.serveScript, ...options.serveArgs].map(systemdQuote)
  const envLines = [
    `Environment=${systemdQuote(`HOME=${options.homeDir}`)}`,
    `Environment=${systemdQuote(`PATH=${options.envPath}`)}`,
  ]
  if (options.miloHome) {
    envLines.push(`Environment=${systemdQuote(`MILO_HOME=${options.miloHome}`)}`)
  }
  const wantedBy = options.system ? 'multi-user.target' : 'default.target'
  const afterLine = options.system
    ? 'After=network-online.target'
    : 'After=network-online.target graphical-session.target'
  const passEnvLine = options.system
    ? []
    : [
        'PassEnvironment=WAYLAND_DISPLAY DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE HYPRLAND_INSTANCE_SIGNATURE DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR',
      ]

  return [
    '[Unit]',
    'Description=Milo agent server',
    afterLine,
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execParts.join(' ')}`,
    `WorkingDirectory=${systemdQuote(options.workingDirectory)}`,
    ...envLines,
    ...passEnvLine,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    `WantedBy=${wantedBy}`,
    '',
  ].join('\n')
}

export function renderLaunchdPlist(options: {
  nodePath: string
  serveScript: string
  serveArgs: string[]
  workingDirectory: string
  homeDir: string
  envPath: string
  miloHome?: string
  stdoutLog: string
  stderrLog: string
}): string {
  const programArgs = [options.nodePath, options.serveScript, ...options.serveArgs]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join('\n')

  const envEntries = [
    ['HOME', options.homeDir],
    ['PATH', options.envPath],
    ...(options.miloHome ? [['MILO_HOME', options.miloHome]] : []),
  ]
    .map(
      ([k, v]) => `    <key>${escapeXml(k!)}</key>\n    <string>${escapeXml(v!)}</string>`,
    )
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    programArgs,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(options.workingDirectory)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envEntries,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(options.stdoutLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(options.stderrLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

function cmdBatchEscape(value: string): string {
  return value.replaceAll('%', '%%').replaceAll('"', '')
}

export function renderWindowsRunCmd(options: {
  nodePath: string
  serveScript: string
  serveArgs: string[]
  workingDirectory: string
  homeDir: string
  envPath: string
  miloHome?: string
  pidFile: string
  stdoutLog: string
  stderrLog: string
}): string {
  const args = options.serveArgs.map((arg) => `"${cmdBatchEscape(arg)}"`).join(' ')
  const argSuffix = args ? ` ${args}` : ''
  const lines = [
    '@echo off',
    `set "HOME=${cmdBatchEscape(options.homeDir)}"`,
    `set "USERPROFILE=${cmdBatchEscape(options.homeDir)}"`,
    `set "PATH=${cmdBatchEscape(options.envPath)}"`,
    ...(options.miloHome ? [`set "MILO_HOME=${cmdBatchEscape(options.miloHome)}"`] : []),
    `set "MILO_PID_FILE=${cmdBatchEscape(options.pidFile)}"`,
    `cd /d "${cmdBatchEscape(options.workingDirectory)}"`,
    `"${cmdBatchEscape(options.nodePath)}" "${cmdBatchEscape(options.serveScript)}"${argSuffix} >> "${cmdBatchEscape(options.stdoutLog)}" 2>> "${cmdBatchEscape(options.stderrLog)}"`,
  ]
  return `${lines.join('\r\n')}\r\n`
}

export function renderWindowsLauncherVbs(runCmdPath: string): string {
  const vbsEscaped = runCmdPath.replaceAll('"', '""')
  return `Set shell = CreateObject("WScript.Shell")\r\nshell.Run """${vbsEscaped}""", 0, True\r\n`
}

export function renderScheduledTaskXml(options: {
  launcherVbs: string
  workingDirectory: string
  userId?: string
  system: boolean
}): string {
  const principalXml = options.system
    ? [
        '    <Principal id="Author">',
        '      <UserId>S-1-5-18</UserId>',
        '      <RunLevel>HighestAvailable</RunLevel>',
        '    </Principal>',
      ]
    : [
        '    <Principal id="Author">',
        ...(options.userId ? [`      <UserId>${escapeXml(options.userId)}</UserId>`] : []),
        '      <LogonType>InteractiveToken</LogonType>',
        '      <RunLevel>LeastPrivilege</RunLevel>',
        '    </Principal>',
      ]

  const triggerXml = options.system
    ? [
        '    <BootTrigger>',
        '      <Enabled>true</Enabled>',
        '    </BootTrigger>',
      ]
    : [
        '    <LogonTrigger>',
        '      <Enabled>true</Enabled>',
        ...(options.userId ? [`      <UserId>${escapeXml(options.userId)}</UserId>`] : []),
        '    </LogonTrigger>',
      ]

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Milo agent server</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    ...triggerXml,
    '  </Triggers>',
    '  <Principals>',
    ...principalXml,
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>wscript.exe</Command>',
    `      <Arguments>//B //NoLogo "${escapeXml(options.launcherVbs)}"</Arguments>`,
    `      <WorkingDirectory>${escapeXml(options.workingDirectory)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n')
}

function resolveServicePaths(deps: ServiceDeps, systemFlag: boolean) {
  const platform = deps.platform ?? process.platform
  const isRoot = deps.isRoot ?? (typeof process.getuid === 'function' ? process.getuid() === 0 : false)
  const system = systemFlag || isRoot
  const homeDir = deps.homeDir ?? os.homedir()
  const xdgConfigHome = deps.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config')
  const programData = deps.programData ?? process.env.PROGRAMDATA ?? 'C:\\ProgramData'
  const miloHome = deps.miloHome ?? (process.env.MILO_HOME?.trim() || path.join(homeDir, '.milo'))

  const systemdFile = system
    ? path.join('/etc/systemd/system', SYSTEMD_UNIT_NAME)
    : path.join(xdgConfigHome, 'systemd', 'user', SYSTEMD_UNIT_NAME)

  const launchdFile = system
    ? path.join('/Library/LaunchDaemons', `${LAUNCHD_LABEL}.plist`)
    : path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)

  const logDir = system
    ? platform === 'win32'
      ? path.join(programData, 'milo', 'logs')
      : '/var/log/milo'
    : path.join(miloHome, 'logs')

  return {
    platform,
    system,
    homeDir,
    uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0),
    systemdFile,
    launchdFile,
    stdoutLog: path.join(logDir, 'service.stdout.log'),
    stderrLog: path.join(logDir, 'service.stderr.log'),
    windowsTaskName: WINDOWS_TASK_NAME,
    windowsRunCmd: path.join(logDir, 'service-run.cmd'),
    windowsLauncherVbs: path.join(logDir, 'service-launch.vbs'),
    windowsTaskXml: path.join(logDir, 'service-task.xml'),
    windowsPidFile: path.join(logDir, 'service.pid'),
  }
}

function systemctlArgs(system: boolean, args: string[]): string[] {
  return system ? args : ['--user', ...args]
}

function launchdDomain(system: boolean, uid: number): string {
  return system ? 'system' : `gui/${uid}`
}

function launchdTarget(system: boolean, uid: number): string {
  return `${launchdDomain(system, uid)}/${LAUNCHD_LABEL}`
}

function buildEnvPath(nodePath: string, currentPath?: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const delimiter = platform === 'win32' ? ';' : ':'
  const fallback = platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/local/bin:/usr/bin:/bin'
  const nodeDir = pathImpl.dirname(nodePath)
  const parts = (currentPath ?? fallback).split(delimiter).filter(Boolean)
  if (!parts.includes(nodeDir)) parts.unshift(nodeDir)
  return parts.join(delimiter)
}

function defaultIsPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return code === 'EPERM'
  }
}

function readServicePid(pidFile: string): number | null {
  try {
    const raw = readFileSync(pidFile, 'utf8').trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function isWindowsTaskRunningOutput(stdout: string): boolean {
  return /Status:\s*(Running|Executando|En cours|Wird ausgeführt|En ejecución)/i.test(stdout)
}

function stopWindowsService(
  paths: ReturnType<typeof resolveServicePaths>,
  run: NonNullable<ServiceDeps['run']>,
  isPidRunning: (pid: number) => boolean,
): void {
  run('schtasks', ['/End', '/TN', paths.windowsTaskName])
  const pid = readServicePid(paths.windowsPidFile)
  if (pid !== null && isPidRunning(pid)) {
    const killed = run('taskkill', ['/PID', String(pid), '/T', '/F'])
    if (killed.code !== 0) {
      try {
        process.kill(pid)
      } catch {
        // Process already exited.
      }
    }
  }
  rmSync(paths.windowsPidFile, { force: true })
}

export interface RestartOutcome {
  installed: boolean
  restarted: boolean
  error?: string
  retry?: () => Promise<RestartOutcome>
}

// A manager can accept a restart before the gateways have even loaded. Only
// accept the startup line from this invocation, including for bot-only installs.
function logReadiness(file: string): () => boolean {
  const previous = existsSync(file) ? statSync(file) : undefined
  return () => {
    if (!existsSync(file)) return false
    const current = statSync(file)
    const offset = previous && previous.ino === current.ino && previous.size <= current.size ? previous.size : 0
    const length = Math.min(current.size - offset, 64 * 1024)
    if (!length) return false
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(length)
      const count = readSync(fd, buf, 0, length, current.size - length)
      return /^Milo serving: /m.test(buf.toString('utf8', 0, count))
    } finally {
      closeSync(fd)
    }
  }
}

export type RestartProgress = (phase: 'restart' | 'verify') => void

export function detectInstalledService(deps: ServiceDeps = {}): {
  kind: 'systemd' | 'launchd' | 'windows' | 'none'
  installed: boolean
  running: boolean
  system: boolean
} {
  const run = deps.run ?? defaultRun
  const isPidRunning = deps.isPidRunning ?? defaultIsPidRunning
  for (const system of [false, true]) {
    const paths = resolveServicePaths(deps, system)
    if (paths.platform === 'linux' && existsSync(paths.systemdFile)) {
      const active = run('systemctl', systemctlArgs(paths.system, ['is-active', '--quiet', SYSTEMD_UNIT_NAME]))
      return { kind: 'systemd', installed: true, running: active.code === 0, system: paths.system }
    }
    if (paths.platform === 'darwin' && existsSync(paths.launchdFile)) {
      const target = launchdTarget(paths.system, paths.uid)
      const status = run('launchctl', ['print', target])
      return {
        kind: 'launchd',
        installed: true,
        running: status.code === 0 && /state = running/.test(status.stdout),
        system: paths.system,
      }
    }
    if (paths.platform === 'win32' && existsSync(paths.windowsTaskXml)) {
      const query = run('schtasks', ['/Query', '/TN', paths.windowsTaskName, '/FO', 'LIST'])
      const pid = readServicePid(paths.windowsPidFile)
      const running = (pid !== null && isPidRunning(pid)) || (query.code === 0 && isWindowsTaskRunningOutput(query.stdout))
      return { kind: 'windows', installed: true, running, system: paths.system }
    }
    if (paths.system) break
  }
  return { kind: 'none', installed: false, running: false, system: false }
}

/**
 * Async variant of `detectInstalledService` for server request handlers so
 * checking service status never blocks the event loop.
 */
export async function detectInstalledServiceAsync(deps: ServiceDeps = {}): Promise<{
  kind: 'systemd' | 'launchd' | 'windows' | 'none'
  installed: boolean
  running: boolean
  system: boolean
}> {
  const run = deps.run
    ? async (command: string, args: string[]) => deps.run!(command, args)
    : defaultRunAsync
  const isPidRunning = deps.isPidRunning ?? defaultIsPidRunning
  for (const system of [false, true]) {
    const paths = resolveServicePaths(deps, system)
    if (paths.platform === 'linux' && existsSync(paths.systemdFile)) {
      const active = await run('systemctl', systemctlArgs(paths.system, ['is-active', '--quiet', SYSTEMD_UNIT_NAME]))
      return { kind: 'systemd', installed: true, running: active.code === 0, system: paths.system }
    }
    if (paths.platform === 'darwin' && existsSync(paths.launchdFile)) {
      const target = launchdTarget(paths.system, paths.uid)
      const status = await run('launchctl', ['print', target])
      return {
        kind: 'launchd',
        installed: true,
        running: status.code === 0 && /state = running/.test(status.stdout),
        system: paths.system,
      }
    }
    if (paths.platform === 'win32' && existsSync(paths.windowsTaskXml)) {
      const query = await run('schtasks', ['/Query', '/TN', paths.windowsTaskName, '/FO', 'LIST'])
      const pid = readServicePid(paths.windowsPidFile)
      const running = (pid !== null && isPidRunning(pid)) || (query.code === 0 && isWindowsTaskRunningOutput(query.stdout))
      return { kind: 'windows', installed: true, running, system: paths.system }
    }
    if (paths.system) break
  }
  return { kind: 'none', installed: false, running: false, system: false }
}

export async function restartInstalledServiceIfActive(
  deps: ServiceDeps = {},
  progress?: RestartProgress,
): Promise<RestartOutcome> {
  const run = deps.run ?? defaultRun
  const isPidRunning = deps.isPidRunning ?? defaultIsPidRunning
  const stopped = { installed: true, restarted: false }

  // Retry the same unit even if a failed build left it inactive.
  async function restart(start: () => () => boolean): Promise<RestartOutcome> {
    try {
      progress?.('restart')
      const ready = start()
      progress?.('verify')
      const deadline = Date.now() + 30_000
      do {
        if (ready()) return { installed: true, restarted: true }
        await delay(500)
      } while (Date.now() < deadline)
      throw new Error('Milo did not report readiness within 30 seconds. Check `milo service logs`.')
    } catch (error) {
      return { ...stopped, error: errorMessage(error), retry: () => restart(start) }
    }
  }

  function checked(command: string, args: string[]): string {
    const result = run(command, args)
    if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} ${args.join(' ')} exited with code ${result.code}`)
    return result.stdout.trim()
  }

  for (const system of [false, true]) {
    const paths = resolveServicePaths(deps, system)
    if (paths.platform === 'linux' && existsSync(paths.systemdFile)) {
      const unit = (args: string[]) => systemctlArgs(paths.system, [...args, SYSTEMD_UNIT_NAME])
      const active = run('systemctl', unit(['is-active', '--quiet']))
      if (active.code === 3) return stopped
      if (active.code !== 0) throw new Error(active.stderr.trim() || 'Cannot determine systemd service status.')
      return restart(() => {
        checked('systemctl', unit(['restart']))
        const invocation = checked('systemctl', unit(['show', '--property=InvocationID', '--value']))
        if (!invocation) throw new Error('No systemd invocation ID after restart.')
        return () => {
          checked('systemctl', unit(['is-active', '--quiet']))
          const lines = checked('journalctl', [
            '-b', '--no-pager', '-o', 'cat', '-n', '100', `_SYSTEMD_INVOCATION_ID=${invocation}`,
          ])
          return /^Milo serving: /m.test(lines)
        }
      })
    }

    if (paths.platform === 'darwin' && existsSync(paths.launchdFile)) {
      const target = launchdTarget(paths.system, paths.uid)
      const status = run('launchctl', ['print', target])
      if (status.code !== 0 || !/state = running/.test(status.stdout)) return stopped
      return restart(() => {
        const ready = logReadiness(paths.stderrLog)
        checked('launchctl', ['kickstart', '-k', target])
        return () => ready() && /state = running/.test(checked('launchctl', ['print', target]))
      })
    }

    if (paths.platform === 'win32' && existsSync(paths.windowsTaskXml)) {
      const task = paths.windowsTaskName
      const query = checked('schtasks', ['/Query', '/TN', task, '/FO', 'LIST'])
      const running = () => {
        const pid = readServicePid(paths.windowsPidFile)
        return pid !== null && isPidRunning(pid)
      }
      if (!running() && !isWindowsTaskRunningOutput(query)) return stopped
      return restart(() => {
        const ready = logReadiness(paths.stderrLog)
        stopWindowsService(paths, run, isPidRunning)
        checked('schtasks', ['/Run', '/TN', task])
        return () => ready() && running()
      })
    }
    if (paths.system) break
  }
  return { installed: false, restarted: false }
}

/**
 * `milo service`: manages the Milo background service (`systemd` on Linux,
 * `launchd` on macOS, Task Scheduler on Windows).
 */
export async function runService(
  argv: string[],
  io: ServiceIo = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  },
  deps: ServiceDeps = {},
): Promise<number> {
  const parsed = parseServiceArgs(argv)
  if (parsed.help) {
    io.out(USAGE)
    return 0
  }
  if (parsed.error) {
    io.err(parsed.error)
    return 1
  }
  if (!parsed.action) {
    io.out(USAGE)
    return 0
  }

  const run = deps.run ?? defaultRun
  const paths = resolveServicePaths(deps, parsed.system)

  if (paths.platform !== 'linux' && paths.platform !== 'darwin' && paths.platform !== 'win32') {
    io.err(
      `Unsupported platform "${paths.platform}". Background service management supports Linux (systemd), macOS (launchd), and Windows (Task Scheduler).`,
    )
    return 1
  }

  if (paths.platform === 'linux') {
    return runSystemdAction(parsed, paths, deps, run, io)
  }
  if (paths.platform === 'darwin') {
    return runLaunchdAction(parsed, paths, deps, run, io)
  }
  return runWindowsAction(parsed, paths, deps, run, io)
}

function runSystemdAction(
  parsed: ParsedServiceArgs,
  paths: ReturnType<typeof resolveServicePaths>,
  deps: ServiceDeps,
  run: NonNullable<ServiceDeps['run']>,
  io: ServiceIo,
): number {
  const sys = (args: string[], inheritStdio = false) =>
    run('systemctl', systemctlArgs(paths.system, args), inheritStdio)

  switch (parsed.action!) {
    case 'install': {
      const installRoot = deps.installRoot ?? findInstallRoot()
      const serveScript = path.join(installRoot, 'dist', 'bin', 'serve.js')
      if (!existsSync(serveScript)) {
        io.err(`Cannot find ${serveScript}. Run "npm run build" first.`)
        return 1
      }
      const nodePath = deps.nodePath ?? process.execPath
      const unit = renderSystemdUnit({
        nodePath,
        serveScript,
        serveArgs: buildServeArgs(parsed),
        workingDirectory: paths.homeDir,
        homeDir: paths.homeDir,
        envPath: buildEnvPath(nodePath, deps.envPath ?? process.env.PATH),
        miloHome: deps.miloHome ?? process.env.MILO_HOME,
        system: paths.system,
      })
      mkdirSync(path.dirname(paths.systemdFile), { recursive: true })
      writeFileSync(paths.systemdFile, unit, 'utf8')

      const reload = sys(['daemon-reload'])
      if (reload.code !== 0) {
        io.err(reload.stderr.trim() || `systemctl daemon-reload failed (exit ${reload.code}).`)
        return 1
      }
      const enable = sys(['enable', '--now', SYSTEMD_UNIT_NAME])
      if (enable.code !== 0) {
        io.err(enable.stderr.trim() || `systemctl enable --now ${SYSTEMD_UNIT_NAME} failed (exit ${enable.code}).`)
        return 1
      }

      io.out(`Installed and started ${SYSTEMD_UNIT_NAME} (${paths.systemdFile}).`)
      if (!paths.system) {
        const user = process.env.USER ?? os.userInfo().username
        io.out(`Tip: to keep user services running after logout, run: sudo loginctl enable-linger ${user}`)
      }
      return 0
    }
    case 'uninstall': {
      if (existsSync(paths.systemdFile)) {
        sys(['disable', '--now', SYSTEMD_UNIT_NAME])
        rmSync(paths.systemdFile, { force: true })
        sys(['daemon-reload'])
        io.out(`Removed ${SYSTEMD_UNIT_NAME} (${paths.systemdFile}).`)
      } else {
        io.out(`${SYSTEMD_UNIT_NAME} is not installed at ${paths.systemdFile}.`)
      }
      return 0
    }
    case 'start':
    case 'stop':
    case 'restart': {
      const res = sys([parsed.action!, SYSTEMD_UNIT_NAME])
      if (res.code !== 0) {
        io.err(res.stderr.trim() || `systemctl ${parsed.action} ${SYSTEMD_UNIT_NAME} failed (exit ${res.code}).`)
        return 1
      }
      io.out(`Service ${SYSTEMD_UNIT_NAME}: ${parsed.action} ok.`)
      return 0
    }
    case 'status': {
      if (!existsSync(paths.systemdFile)) {
        io.out(`Not installed (expected ${paths.systemdFile}).`)
        return 1
      }
      const res = sys(['status', '--no-pager', SYSTEMD_UNIT_NAME], true)
      return res.code
    }
    case 'logs': {
      const args = [
        ...(paths.system ? [] : ['--user']),
        '-u',
        SYSTEMD_UNIT_NAME,
        '-n',
        String(parsed.lines),
        ...(parsed.follow ? ['-f'] : ['--no-pager']),
      ]
      const res = run('journalctl', args, true)
      return res.code
    }
  }
}

function runLaunchdAction(
  parsed: ParsedServiceArgs,
  paths: ReturnType<typeof resolveServicePaths>,
  deps: ServiceDeps,
  run: NonNullable<ServiceDeps['run']>,
  io: ServiceIo,
): number {
  const domain = launchdDomain(paths.system, paths.uid)
  const target = launchdTarget(paths.system, paths.uid)

  switch (parsed.action!) {
    case 'install': {
      const installRoot = deps.installRoot ?? findInstallRoot()
      const serveScript = path.join(installRoot, 'dist', 'bin', 'serve.js')
      if (!existsSync(serveScript)) {
        io.err(`Cannot find ${serveScript}. Run "npm run build" first.`)
        return 1
      }
      const nodePath = deps.nodePath ?? process.execPath
      const plist = renderLaunchdPlist({
        nodePath,
        serveScript,
        serveArgs: buildServeArgs(parsed),
        workingDirectory: paths.homeDir,
        homeDir: paths.homeDir,
        envPath: buildEnvPath(nodePath, deps.envPath ?? process.env.PATH),
        miloHome: deps.miloHome ?? process.env.MILO_HOME,
        stdoutLog: paths.stdoutLog,
        stderrLog: paths.stderrLog,
      })

      mkdirSync(path.dirname(paths.launchdFile), { recursive: true })
      mkdirSync(path.dirname(paths.stdoutLog), { recursive: true })
      writeFileSync(paths.launchdFile, plist, 'utf8')

      // Bootout any previous registration before bootstrapping the updated plist.
      run('launchctl', ['bootout', target])
      const boot = run('launchctl', ['bootstrap', domain, paths.launchdFile])
      if (boot.code !== 0) {
        io.err(boot.stderr.trim() || `launchctl bootstrap failed (exit ${boot.code}).`)
        return 1
      }
      io.out(`Installed and started ${LAUNCHD_LABEL} (${paths.launchdFile}).`)
      return 0
    }
    case 'uninstall': {
      if (existsSync(paths.launchdFile)) {
        run('launchctl', ['bootout', target])
        rmSync(paths.launchdFile, { force: true })
        io.out(`Removed ${LAUNCHD_LABEL} (${paths.launchdFile}).`)
      } else {
        io.out(`${LAUNCHD_LABEL} is not installed at ${paths.launchdFile}.`)
      }
      return 0
    }
    case 'start': {
      const res = run('launchctl', ['kickstart', target])
      if (res.code !== 0) {
        io.err(res.stderr.trim() || `launchctl kickstart failed (exit ${res.code}).`)
        return 1
      }
      io.out(`Service ${LAUNCHD_LABEL}: start ok.`)
      return 0
    }
    case 'stop': {
      const res = run('launchctl', ['kill', 'SIGTERM', target])
      if (res.code !== 0) {
        io.err(res.stderr.trim() || `launchctl kill failed (exit ${res.code}).`)
        return 1
      }
      io.out(`Service ${LAUNCHD_LABEL}: stop ok.`)
      return 0
    }
    case 'restart': {
      const res = run('launchctl', ['kickstart', '-k', target])
      if (res.code !== 0) {
        io.err(res.stderr.trim() || `launchctl kickstart -k failed (exit ${res.code}).`)
        return 1
      }
      io.out(`Service ${LAUNCHD_LABEL}: restart ok.`)
      return 0
    }
    case 'status': {
      if (!existsSync(paths.launchdFile)) {
        io.out(`Not installed (expected ${paths.launchdFile}).`)
        return 1
      }
      const res = run('launchctl', ['print', target], true)
      return res.code
    }
    case 'logs': {
      const logFile = existsSync(paths.stderrLog) ? paths.stderrLog : paths.stdoutLog
      if (!existsSync(logFile)) {
        io.out(`No service logs yet at ${path.dirname(paths.stdoutLog)}.`)
        return 0
      }
      if (parsed.follow) {
        const res = run('tail', ['-n', String(parsed.lines), '-f', paths.stdoutLog, paths.stderrLog], true)
        return res.code
      }
      const content = readFileSync(logFile, 'utf8')
      const lines = content.replace(/\r?\n$/, '').split(/\r?\n/)
      io.out(lines.slice(-parsed.lines).join('\n'))
      return 0
    }
  }
}

function resolveWindowsUserId(deps: ServiceDeps): string | undefined {
  if (deps.userId) return deps.userId
  const username = process.env.USERNAME?.trim() || os.userInfo().username
  if (!username) return undefined
  const domain = process.env.USERDOMAIN?.trim()
  return domain ? `${domain}\\${username}` : username
}

async function followLogFiles(files: string[], initialLines: number, io: ServiceIo): Promise<number> {
  const existing = files.filter((file) => existsSync(file))
  const initialTarget = existing.find((file) => file.endsWith('stderr.log')) ?? existing[0]
  const offsets = new Map<string, number>()

  for (const file of files) {
    try {
      offsets.set(file, existsSync(file) ? statSync(file).size : 0)
    } catch {
      offsets.set(file, 0)
    }
  }

  if (initialTarget) {
    try {
      const content = readFileSync(initialTarget, 'utf8')
      const lines = content.replace(/\r?\n$/, '').split(/\r?\n/)
      const slice = lines.slice(-initialLines).join('\n')
      if (slice) io.out(slice)
    } catch {
      // Ignore read errors on initial backlog.
    }
  }

  await new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined
    const stop = () => {
      if (timer) clearInterval(timer)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
      resolve()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)

    timer = setInterval(() => {
      for (const file of files) {
        if (!existsSync(file)) continue
        try {
          const size = statSync(file).size
          const prev = offsets.get(file) ?? 0
          if (size < prev) {
            offsets.set(file, 0)
          }
          const start = offsets.get(file) ?? 0
          if (size <= start) continue
          const fd = openSync(file, 'r')
          try {
            const length = size - start
            const buf = Buffer.alloc(length)
            readSync(fd, buf, 0, length, start)
            offsets.set(file, size)
            const text = buf.toString('utf8').replace(/\r?\n$/, '')
            if (text) io.out(text)
          } finally {
            closeSync(fd)
          }
        } catch {
          // Ignore transient file read errors while logs rotate.
        }
      }
    }, 250)
  })

  return 0
}

function windowsFirewallRuleName(port: number): string {
  return `Milo (TCP-In ${port})`
}

function isLoopbackHost(host: string): boolean {
  return ['127.0.0.1', '::1', 'localhost'].includes(host.trim().toLowerCase())
}

function resolveServiceWebConfig(deps: ServiceDeps): { enabled: boolean; host: string; port: number } | null {
  if (deps.webConfig !== undefined) return deps.webConfig
  try {
    return readConfig()?.web ?? null
  } catch {
    return null
  }
}

function maybeEnsureWindowsFirewall(
  parsed: ParsedServiceArgs,
  deps: ServiceDeps,
  run: NonNullable<ServiceDeps['run']>,
  io: ServiceIo,
): void {
  if (parsed.noWeb) return
  const web = resolveServiceWebConfig(deps)
  if (!web?.enabled || isLoopbackHost(web.host)) return
  const port = parsed.webPort ?? web.port
  const ruleName = windowsFirewallRuleName(port)

  const existing = run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`])
  if (existing.code === 0) return

  const added = run('netsh', [
    'advfirewall',
    'firewall',
    'add',
    'rule',
    `name=${ruleName}`,
    'dir=in',
    'action=allow',
    'protocol=TCP',
    `localport=${port}`,
    'profile=any',
  ])
  if (added.code === 0) {
    io.out(`Opened Windows Firewall port ${port}/tcp (${ruleName}).`)
    return
  }

  io.out(`Note: Windows Firewall may block incoming connections on port ${port}.`)
  io.out('To allow phone/LAN access, run in an Administrator PowerShell:')
  io.out(`  netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=TCP localport=${port} profile=any`)
}

async function runWindowsAction(
  parsed: ParsedServiceArgs,
  paths: ReturnType<typeof resolveServicePaths>,
  deps: ServiceDeps,
  run: NonNullable<ServiceDeps['run']>,
  io: ServiceIo,
): Promise<number> {
  const isPidRunning = deps.isPidRunning ?? defaultIsPidRunning

  switch (parsed.action!) {
    case 'install': {
      const installRoot = deps.installRoot ?? findInstallRoot()
      const serveScript = path.join(installRoot, 'dist', 'bin', 'serve.js')
      if (!existsSync(serveScript)) {
        io.err(`Cannot find ${serveScript}. Run "npm run build" first.`)
        return 1
      }
      const nodePath = deps.nodePath ?? process.execPath
      const miloHome = deps.miloHome ?? (process.env.MILO_HOME?.trim() || path.join(paths.homeDir, '.milo'))

      stopWindowsService(paths, run, isPidRunning)

      mkdirSync(path.dirname(paths.stdoutLog), { recursive: true })
      const runCmd = renderWindowsRunCmd({
        nodePath,
        serveScript,
        serveArgs: buildServeArgs(parsed),
        workingDirectory: paths.homeDir,
        homeDir: paths.homeDir,
        envPath: buildEnvPath(nodePath, deps.envPath ?? process.env.PATH, 'win32'),
        miloHome,
        pidFile: paths.windowsPidFile,
        stdoutLog: paths.stdoutLog,
        stderrLog: paths.stderrLog,
      })
      const vbs = renderWindowsLauncherVbs(paths.windowsRunCmd)
      const xml = renderScheduledTaskXml({
        launcherVbs: paths.windowsLauncherVbs,
        workingDirectory: paths.homeDir,
        userId: parsed.system ? undefined : resolveWindowsUserId(deps),
        system: paths.system,
      })

      writeFileSync(paths.windowsRunCmd, runCmd, 'utf8')
      writeFileSync(paths.windowsLauncherVbs, vbs, 'utf8')
      const xmlBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')])
      writeFileSync(paths.windowsTaskXml, xmlBytes)

      const create = run('schtasks', ['/Create', '/TN', paths.windowsTaskName, '/XML', paths.windowsTaskXml, '/F'])
      if (create.code !== 0) {
        io.err(create.stderr.trim() || create.stdout.trim() || `schtasks /Create failed (exit ${create.code}).`)
        return 1
      }

      maybeEnsureWindowsFirewall(parsed, deps, run, io)

      const start = run('schtasks', ['/Run', '/TN', paths.windowsTaskName])
      if (start.code !== 0) {
        io.err(start.stderr.trim() || start.stdout.trim() || `schtasks /Run failed (exit ${start.code}).`)
        return 1
      }

      io.out(`Installed and started scheduled task "${paths.windowsTaskName}" (${paths.windowsTaskXml}).`)
      return 0
    }
    case 'uninstall': {
      stopWindowsService(paths, run, isPidRunning)
      const query = run('schtasks', ['/Query', '/TN', paths.windowsTaskName])
      const hadTask = query.code === 0
      if (hadTask) {
        const del = run('schtasks', ['/Delete', '/TN', paths.windowsTaskName, '/F'])
        if (del.code !== 0) {
          io.err(del.stderr.trim() || del.stdout.trim() || `schtasks /Delete failed (exit ${del.code}).`)
          return 1
        }
      }
      const hadFiles =
        existsSync(paths.windowsTaskXml) ||
        existsSync(paths.windowsLauncherVbs) ||
        existsSync(paths.windowsRunCmd)
      rmSync(paths.windowsTaskXml, { force: true })
      rmSync(paths.windowsLauncherVbs, { force: true })
      rmSync(paths.windowsRunCmd, { force: true })
      if (hadTask || hadFiles) {
        io.out(`Removed scheduled task "${paths.windowsTaskName}".`)
      } else {
        io.out(`Scheduled task "${paths.windowsTaskName}" is not installed.`)
      }
      return 0
    }
    case 'start': {
      maybeEnsureWindowsFirewall(parsed, deps, run, io)
      const res = run('schtasks', ['/Run', '/TN', paths.windowsTaskName])
      if (res.code !== 0) {
        io.err(res.stderr.trim() || res.stdout.trim() || `schtasks /Run failed (exit ${res.code}).`)
        return 1
      }
      io.out(`Service ${paths.windowsTaskName}: start ok.`)
      return 0
    }
    case 'stop': {
      const query = run('schtasks', ['/Query', '/TN', paths.windowsTaskName])
      if (query.code !== 0 && !existsSync(paths.windowsPidFile)) {
        io.err(`Scheduled task "${paths.windowsTaskName}" is not installed.`)
        return 1
      }
      stopWindowsService(paths, run, isPidRunning)
      io.out(`Service ${paths.windowsTaskName}: stop ok.`)
      return 0
    }
    case 'restart': {
      const query = run('schtasks', ['/Query', '/TN', paths.windowsTaskName])
      if (query.code !== 0) {
        io.err(query.stderr.trim() || `Scheduled task "${paths.windowsTaskName}" is not installed.`)
        return 1
      }
      stopWindowsService(paths, run, isPidRunning)
      maybeEnsureWindowsFirewall(parsed, deps, run, io)
      const start = run('schtasks', ['/Run', '/TN', paths.windowsTaskName])
      if (start.code !== 0) {
        io.err(start.stderr.trim() || start.stdout.trim() || `schtasks /Run failed (exit ${start.code}).`)
        return 1
      }
      io.out(`Service ${paths.windowsTaskName}: restart ok.`)
      return 0
    }
    case 'status': {
      const query = run('schtasks', ['/Query', '/TN', paths.windowsTaskName, '/FO', 'LIST', '/V'])
      if (query.code !== 0) {
        io.out(`Not installed (scheduled task "${paths.windowsTaskName}" not found).`)
        return 1
      }
      const pid = readServicePid(paths.windowsPidFile)
      const running = (pid !== null && isPidRunning(pid)) || isWindowsTaskRunningOutput(query.stdout)
      io.out(`Task:   ${paths.windowsTaskName} (${running ? 'running' : 'stopped'})`)
      if (pid !== null && isPidRunning(pid)) {
        io.out(`PID:    ${pid}`)
      }
      io.out(`Logs:   ${path.dirname(paths.stdoutLog)}`)
      return running ? 0 : 3
    }
    case 'logs': {
      const logFile = existsSync(paths.stderrLog) ? paths.stderrLog : paths.stdoutLog
      if (!existsSync(logFile) && !existsSync(paths.stdoutLog)) {
        io.out(`No service logs yet at ${path.dirname(paths.stdoutLog)}.`)
        return 0
      }
      if (parsed.follow) {
        return followLogFiles([paths.stdoutLog, paths.stderrLog], parsed.lines, io)
      }
      const content = readFileSync(logFile, 'utf8')
      const lines = content.replace(/\r?\n$/, '').split(/\r?\n/)
      io.out(lines.slice(-parsed.lines).join('\n'))
      return 0
    }
  }
}
