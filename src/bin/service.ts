import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { findInstallRoot } from '../core/version.js'
import { errorMessage } from '../util/errors.js'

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
  installRoot?: string
  nodePath?: string
  envPath?: string
  miloHome?: string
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
  })
  return {
    code: result.status ?? (result.error ? 1 : 0),
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: result.error ? errorMessage(result.error) : (typeof result.stderr === 'string' ? result.stderr : ''),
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

function resolveServicePaths(deps: ServiceDeps, systemFlag: boolean) {
  const platform = deps.platform ?? process.platform
  const isRoot = deps.isRoot ?? (typeof process.getuid === 'function' ? process.getuid() === 0 : false)
  const system = systemFlag || isRoot
  const homeDir = deps.homeDir ?? os.homedir()
  const xdgConfigHome = deps.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config')

  const systemdFile = system
    ? path.join('/etc/systemd/system', SYSTEMD_UNIT_NAME)
    : path.join(xdgConfigHome, 'systemd', 'user', SYSTEMD_UNIT_NAME)

  const launchdFile = system
    ? path.join('/Library/LaunchDaemons', `${LAUNCHD_LABEL}.plist`)
    : path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)

  const logDir = system ? '/var/log/milo' : path.join(deps.miloHome ?? path.join(homeDir, '.milo'), 'logs')

  return {
    platform,
    system,
    homeDir,
    uid: deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0),
    systemdFile,
    launchdFile,
    stdoutLog: path.join(logDir, 'service.stdout.log'),
    stderrLog: path.join(logDir, 'service.stderr.log'),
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

function buildEnvPath(nodePath: string, currentPath?: string): string {
  const nodeDir = path.dirname(nodePath)
  const parts = (currentPath ?? '/usr/local/bin:/usr/bin:/bin').split(path.delimiter).filter(Boolean)
  if (!parts.includes(nodeDir)) parts.unshift(nodeDir)
  return parts.join(path.delimiter)
}

/**
 * Checks whether a Milo background service unit/plist is installed, and if so,
 * restarts it when it is currently active. Used by `milo update`.
 */
export function restartInstalledServiceIfActive(deps: ServiceDeps = {}): {
  installed: boolean
  restarted: boolean
  error?: string
} {
  const run = deps.run ?? defaultRun
  const paths = resolveServicePaths(deps, false)
  const systemPaths = resolveServicePaths(deps, true)

  if (paths.platform === 'linux') {
    const candidates = [
      { file: paths.systemdFile, system: false },
      { file: systemPaths.systemdFile, system: true },
    ]
    for (const candidate of candidates) {
      if (!existsSync(candidate.file)) continue
      const active = run('systemctl', systemctlArgs(candidate.system, ['is-active', '--quiet', SYSTEMD_UNIT_NAME]))
      if (active.code !== 0) return { installed: true, restarted: false }
      const restart = run('systemctl', systemctlArgs(candidate.system, ['restart', SYSTEMD_UNIT_NAME]))
      if (restart.code !== 0) {
        return {
          installed: true,
          restarted: false,
          error: restart.stderr.trim() || `systemctl restart exited with code ${restart.code}`,
        }
      }
      return { installed: true, restarted: true }
    }
    return { installed: false, restarted: false }
  }

  if (paths.platform === 'darwin') {
    const candidates = [
      { file: paths.launchdFile, system: false },
      { file: systemPaths.launchdFile, system: true },
    ]
    for (const candidate of candidates) {
      if (!existsSync(candidate.file)) continue
      const target = launchdTarget(candidate.system, paths.uid)
      const printRes = run('launchctl', ['print', target])
      if (printRes.code !== 0) return { installed: true, restarted: false }
      const kickstart = run('launchctl', ['kickstart', '-k', target])
      if (kickstart.code !== 0) {
        return {
          installed: true,
          restarted: false,
          error: kickstart.stderr.trim() || `launchctl kickstart exited with code ${kickstart.code}`,
        }
      }
      return { installed: true, restarted: true }
    }
    return { installed: false, restarted: false }
  }

  return { installed: false, restarted: false }
}

/**
 * `milo service`: manages the Milo background service (`systemd` on Linux,
 * `launchd` on macOS).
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

  if (paths.platform !== 'linux' && paths.platform !== 'darwin') {
    io.err(`Unsupported platform "${paths.platform}". Background service management supports Linux (systemd) and macOS (launchd).`)
    return 1
  }

  if (paths.platform === 'linux') {
    return runSystemdAction(parsed, paths, deps, run, io)
  }
  return runLaunchdAction(parsed, paths, deps, run, io)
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
      const lines = content.split(/\r?\n/)
      io.out(lines.slice(-parsed.lines).join('\n'))
      return 0
    }
  }
}
