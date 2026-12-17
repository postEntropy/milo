import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  renderLaunchdPlist,
  renderScheduledTaskXml,
  renderSystemdUnit,
  renderWindowsLauncherVbs,
  renderWindowsRunCmd,
  restartInstalledServiceIfActive,
  runService,
} from '../src/bin/service.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('milo service', () => {
  it('renders a systemd unit with the node binary, serve script, and flags', () => {
    const unit = renderSystemdUnit({
      nodePath: '/usr/local/bin/node',
      serveScript: '/opt/milo/dist/bin/serve.js',
      serveArgs: ['--no-web', '--web-port', '8080'],
      workingDirectory: '/home/leo',
      homeDir: '/home/leo',
      envPath: '/usr/local/bin:/usr/bin',
      miloHome: '/home/leo/.milo',
      system: false,
    })

    expect(unit).toContain('ExecStart=/usr/local/bin/node /opt/milo/dist/bin/serve.js --no-web --web-port 8080')
    expect(unit).toContain('After=network-online.target graphical-session.target')
    expect(unit).toContain('PassEnvironment=WAYLAND_DISPLAY DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE HYPRLAND_INSTANCE_SIGNATURE DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR')
    expect(unit).toContain('Environment=HOME=/home/leo')
    expect(unit).toContain('Environment=MILO_HOME=/home/leo/.milo')
    expect(unit).toContain('WantedBy=default.target')
    expect(unit).toContain('Restart=on-failure')

    const systemUnit = renderSystemdUnit({
      nodePath: '/usr/local/bin/node',
      serveScript: '/opt/milo/dist/bin/serve.js',
      serveArgs: [],
      workingDirectory: '/root',
      homeDir: '/root',
      envPath: '/usr/local/bin:/usr/bin',
      system: true,
    })
    expect(systemUnit).toContain('After=network-online.target\n')
    expect(systemUnit).not.toContain('PassEnvironment=')
    expect(systemUnit).toContain('WantedBy=multi-user.target')
  })

  it('renders a launchd plist with escaped values and log paths', () => {
    const plist = renderLaunchdPlist({
      nodePath: '/opt/homebrew/bin/node',
      serveScript: '/Users/leo/.local/share/milo/dist/bin/serve.js',
      serveArgs: ['--web-port', '7717'],
      workingDirectory: '/Users/leo',
      homeDir: '/Users/leo',
      envPath: '/opt/homebrew/bin:/usr/bin',
      stdoutLog: '/Users/leo/.milo/logs/service.stdout.log',
      stderrLog: '/Users/leo/.milo/logs/service.stderr.log',
    })

    expect(plist).toContain('<string>com.milo.serve</string>')
    expect(plist).toContain('<string>/opt/homebrew/bin/node</string>')
    expect(plist).toContain('<string>/Users/leo/.local/share/milo/dist/bin/serve.js</string>')
    expect(plist).toContain('<string>--web-port</string>')
    expect(plist).toContain('<string>7717</string>')
    expect(plist).toContain('<string>/Users/leo/.milo/logs/service.stdout.log</string>')
  })

  it('renders Windows batch runner, hidden VBS launcher, and Task Scheduler XML', () => {
    const cmd = renderWindowsRunCmd({
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      serveScript: 'C:\\Users\\leo\\AppData\\Local\\milo\\dist\\bin\\serve.js',
      serveArgs: ['--no-web', '--web-port', '8080'],
      workingDirectory: 'C:\\Users\\leo',
      homeDir: 'C:\\Users\\leo',
      envPath: 'C:\\Program Files\\nodejs;C:\\Windows\\System32',
      miloHome: 'C:\\Users\\leo\\.milo',
      pidFile: 'C:\\Users\\leo\\.milo\\logs\\service.pid',
      stdoutLog: 'C:\\Users\\leo\\.milo\\logs\\service.stdout.log',
      stderrLog: 'C:\\Users\\leo\\.milo\\logs\\service.stderr.log',
    })
    expect(cmd).toContain('set "USERPROFILE=C:\\Users\\leo"')
    expect(cmd).toContain('set "MILO_PID_FILE=C:\\Users\\leo\\.milo\\logs\\service.pid"')
    expect(cmd).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\leo\\AppData\\Local\\milo\\dist\\bin\\serve.js" "--no-web" "--web-port" "8080"')

    const vbs = renderWindowsLauncherVbs('C:\\Users\\leo\\.milo\\logs\\service-run.cmd')
    expect(vbs).toContain('CreateObject("WScript.Shell")')
    expect(vbs).toContain('0, True')

    const userXml = renderScheduledTaskXml({
      launcherVbs: 'C:\\Users\\leo\\.milo\\logs\\service-launch.vbs',
      workingDirectory: 'C:\\Users\\leo',
      userId: 'DESKTOP\\leo',
      system: false,
    })
    expect(userXml).toContain('<LogonTrigger>')
    expect(userXml).toContain('<UserId>DESKTOP\\leo</UserId>')
    expect(userXml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(userXml).toContain('<Hidden>true</Hidden>')
    expect(userXml).toContain('<Command>wscript.exe</Command>')

    const sysXml = renderScheduledTaskXml({
      launcherVbs: 'C:\\ProgramData\\milo\\logs\\service-launch.vbs',
      workingDirectory: 'C:\\Users\\leo',
      system: true,
    })
    expect(sysXml).toContain('<BootTrigger>')
    expect(sysXml).toContain('<UserId>S-1-5-18</UserId>')
  })

  it('installs and uninstalls a user systemd service on Linux', async () => {
    const root = makeTempDir('milo-svc-install-')
    const home = makeTempDir('milo-svc-home-')
    const xdgConfig = path.join(home, '.config')
    mkdirSync(path.join(root, 'dist', 'bin'), { recursive: true })
    writeFileSync(path.join(root, 'dist', 'bin', 'serve.js'), '// serve\n', 'utf8')

    const calls: Array<{ command: string; args: string[] }> = []
    const out: string[] = []
    const err: string[] = []

    const installCode = await runService(
      ['service', 'install'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'linux',
        isRoot: false,
        homeDir: home,
        xdgConfigHome: xdgConfig,
        installRoot: root,
        nodePath: '/usr/bin/node',
        run: (command, args) => {
          calls.push({ command, args })
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )

    expect(installCode).toBe(0)
    expect(err).toEqual([])
    const unitFile = path.join(xdgConfig, 'systemd', 'user', 'milo.service')
    expect(existsSync(unitFile)).toBe(true)
    expect(readFileSync(unitFile, 'utf8')).toContain(path.join(root, 'dist', 'bin', 'serve.js'))
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', '--now', 'milo.service'] },
    ])

    calls.length = 0
    const uninstallCode = await runService(
      ['service', 'uninstall'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'linux',
        isRoot: false,
        homeDir: home,
        xdgConfigHome: xdgConfig,
        run: (command, args) => {
          calls.push({ command, args })
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )

    expect(uninstallCode).toBe(0)
    expect(existsSync(unitFile)).toBe(false)
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'disable', '--now', 'milo.service'] },
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
    ])
  })

  it('installs, checks status, stops, reads logs, and uninstalls on Windows', async () => {
    const root = makeTempDir('milo-win-svc-root-')
    const home = makeTempDir('milo-win-svc-home-')
    const miloHome = path.join(home, '.milo')
    mkdirSync(path.join(root, 'dist', 'bin'), { recursive: true })
    writeFileSync(path.join(root, 'dist', 'bin', 'serve.js'), '// serve\n', 'utf8')

    const calls: Array<{ command: string; args: string[] }> = []
    const out: string[] = []
    const err: string[] = []

    const installCode = await runService(
      ['service', 'install', '--web-port', '8080'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'win32',
        isRoot: false,
        homeDir: home,
        miloHome,
        userId: 'PC\\leo',
        installRoot: root,
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        webConfig: { enabled: true, host: '0.0.0.0', port: 7717 },
        run: (command, args) => {
          calls.push({ command, args })
          if (command === 'netsh' && args[2] === 'show') return { code: 1, stdout: '', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )

    expect(installCode).toBe(0)
    expect(err).toEqual([])
    const logDir = path.join(miloHome, 'logs')
    expect(existsSync(path.join(logDir, 'service-run.cmd'))).toBe(true)
    expect(existsSync(path.join(logDir, 'service-launch.vbs'))).toBe(true)
    expect(existsSync(path.join(logDir, 'service-task.xml'))).toBe(true)
    const rawXml = readFileSync(path.join(logDir, 'service-task.xml'))
    expect(rawXml[0]).toBe(0xff)
    expect(rawXml[1]).toBe(0xfe)
    expect(rawXml.subarray(2).toString('utf16le')).toContain('encoding="UTF-16"')
    expect(calls).toEqual([
      { command: 'schtasks', args: ['/End', '/TN', 'Milo'] },
      { command: 'schtasks', args: ['/Create', '/TN', 'Milo', '/XML', path.join(logDir, 'service-task.xml'), '/F'] },
      { command: 'netsh', args: ['advfirewall', 'firewall', 'show', 'rule', 'name=Milo (TCP-In 8080)'] },
      {
        command: 'netsh',
        args: [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          'name=Milo (TCP-In 8080)',
          'dir=in',
          'action=allow',
          'protocol=TCP',
          'localport=8080',
          'profile=any',
        ],
      },
      { command: 'schtasks', args: ['/Run', '/TN', 'Milo'] },
    ])

    writeFileSync(path.join(logDir, 'service.pid'), '4242\n', 'utf8')
    out.length = 0
    const statusCode = await runService(
      ['service', 'status'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'win32',
        isRoot: false,
        homeDir: home,
        miloHome,
        isPidRunning: (pid) => pid === 4242,
        run: () => ({ code: 0, stdout: 'Status: Executando\n', stderr: '' }),
      },
    )
    expect(statusCode).toBe(0)
    expect(out.join('\n')).toContain('Milo (running)')
    expect(out.join('\n')).toContain('PID:    4242')

    calls.length = 0
    const stopCode = await runService(
      ['service', 'stop'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'win32',
        isRoot: false,
        homeDir: home,
        miloHome,
        isPidRunning: (pid) => pid === 4242,
        run: (command, args) => {
          calls.push({ command, args })
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )
    expect(stopCode).toBe(0)
    expect(calls).toEqual([
      { command: 'schtasks', args: ['/Query', '/TN', 'Milo'] },
      { command: 'schtasks', args: ['/End', '/TN', 'Milo'] },
      { command: 'taskkill', args: ['/PID', '4242', '/T', '/F'] },
    ])
    expect(existsSync(path.join(logDir, 'service.pid'))).toBe(false)

    writeFileSync(path.join(logDir, 'service.stderr.log'), 'line 1\nline 2\nline 3\n', 'utf8')
    out.length = 0
    const logsCode = await runService(
      ['service', 'logs', '-n', '2'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      { platform: 'win32', isRoot: false, homeDir: home, miloHome },
    )
    expect(logsCode).toBe(0)
    expect(out.join('\n')).toContain('line 2')
    expect(out.join('\n')).toContain('line 3')

    calls.length = 0
    const uninstallCode = await runService(
      ['service', 'uninstall'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      {
        platform: 'win32',
        isRoot: false,
        homeDir: home,
        miloHome,
        run: (command, args) => {
          calls.push({ command, args })
          return { code: 0, stdout: '', stderr: '' }
        },
      },
    )
    expect(uninstallCode).toBe(0)
    expect(existsSync(path.join(logDir, 'service-task.xml'))).toBe(false)
    expect(calls).toContainEqual({ command: 'schtasks', args: ['/Delete', '/TN', 'Milo', '/F'] })
  })

  it('restarts an active systemd service during updates and skips inactive ones', async () => {
    const home = makeTempDir('milo-svc-restart-')
    const xdgConfig = path.join(home, '.config')
    const unitFile = path.join(xdgConfig, 'systemd', 'user', 'milo.service')
    mkdirSync(path.dirname(unitFile), { recursive: true })
    writeFileSync(unitFile, '[Unit]\nDescription=Milo\n', 'utf8')

    const calls: string[][] = []
    const activeOutcome = await restartInstalledServiceIfActive({
      platform: 'linux',
      homeDir: home,
      xdgConfigHome: xdgConfig,
      run: (cmd, args) => {
        calls.push(args)
        if (args.includes('show')) return { code: 0, stdout: 'new-id', stderr: '' }
        if (cmd === 'journalctl') return { code: 0, stdout: 'Milo serving: telegram', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    expect(activeOutcome).toEqual({ installed: true, restarted: true })
    expect(calls).toEqual([
      ['--user', 'is-active', '--quiet', 'milo.service'],
      ['--user', 'restart', 'milo.service'],
      ['--user', 'show', '--property=InvocationID', '--value', 'milo.service'],
      ['--user', 'is-active', '--quiet', 'milo.service'],
      ['-b', '--no-pager', '-o', 'cat', '-n', '100', '_SYSTEMD_INVOCATION_ID=new-id'],
    ])

    const inactiveOutcome = await restartInstalledServiceIfActive({
      platform: 'linux',
      homeDir: home,
      xdgConfigHome: xdgConfig,
      run: () => ({ code: 3, stdout: '', stderr: '' }),
    })
    expect(inactiveOutcome).toEqual({ installed: true, restarted: false })
  })

  it('ignores launchd readiness lines from a previous run', async () => {
    const home = makeTempDir('milo-launchd-')
    const agents = path.join(home, 'Library', 'LaunchAgents')
    const logs = path.join(home, '.milo', 'logs')
    mkdirSync(agents, { recursive: true })
    mkdirSync(logs, { recursive: true })
    writeFileSync(path.join(agents, 'com.milo.serve.plist'), '')
    const file = path.join(logs, 'service.stderr.log')
    writeFileSync(file, 'Milo serving: web\n')
    let started = false
    const result = await restartInstalledServiceIfActive({
      platform: 'darwin', homeDir: home, miloHome: path.join(home, '.milo'), isRoot: false,
      run: (_cmd, args) => {
        if (args.includes('kickstart')) {
          setImmediate(() => {
            appendFileSync(file, 'Milo serving: telegram\n')
            started = true
          })
        }
        return { code: 0, stdout: 'state = running', stderr: '' }
      },
    })
    expect(started).toBe(true)
    expect(result.restarted).toBe(true)
  })

  it('restarts an active Windows scheduled task during updates and skips inactive ones', async () => {
    const home = makeTempDir('milo-win-svc-restart-')
    const miloHome = path.join(home, '.milo')
    const logDir = path.join(miloHome, 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(path.join(logDir, 'service-task.xml'), '<Task/>\n', 'utf8')
    writeFileSync(path.join(logDir, 'service.pid'), '9191\n', 'utf8')

    const calls: Array<{ cmd: string; args: string[] }> = []
    const activeOutcome = await restartInstalledServiceIfActive({
      platform: 'win32',
      homeDir: home,
      miloHome,
      isPidRunning: (pid) => pid === 9191,
      run: (cmd, args) => {
        calls.push({ cmd, args })
        if (args.includes('/Run')) {
          writeFileSync(path.join(logDir, 'service.pid'), '9191')
          writeFileSync(path.join(logDir, 'service.stderr.log'), 'Milo serving: web')
        }
        return { code: 0, stdout: 'Status: Ready\n', stderr: '' }
      },
    })
    expect(activeOutcome).toEqual({ installed: true, restarted: true })
    expect(calls).toEqual([
      { cmd: 'schtasks', args: ['/Query', '/TN', 'Milo', '/FO', 'LIST'] },
      { cmd: 'schtasks', args: ['/End', '/TN', 'Milo'] },
      { cmd: 'taskkill', args: ['/PID', '9191', '/T', '/F'] },
      { cmd: 'schtasks', args: ['/Run', '/TN', 'Milo'] },
    ])

    const inactiveOutcome = await restartInstalledServiceIfActive({
      platform: 'win32',
      homeDir: home,
      miloHome,
      isPidRunning: () => false,
      run: () => ({ code: 0, stdout: 'Status: Ready\n', stderr: '' }),
    })
    expect(inactiveOutcome).toEqual({ installed: true, restarted: false })
  })

  it('restarts the restored build even when the failed service is no longer active', async () => {
    const home = makeTempDir('milo-retry-')
    const unit = path.join(home, 'systemd', 'user', 'milo.service')
    mkdirSync(path.dirname(unit), { recursive: true })
    writeFileSync(unit, '')
    let starts = 0
    const result = await restartInstalledServiceIfActive({
      platform: 'linux', isRoot: false, xdgConfigHome: home,
      run: (cmd, args) => {
        if (args.includes('restart')) starts++
        if (args.includes('is-active') && starts === 1) return { code: 3, stdout: '', stderr: 'crashed' }
        return { code: 0, stdout: cmd === 'journalctl' ? 'Milo serving: web' : 'id', stderr: '' }
      },
    })
    expect(result.error).toContain('crashed')
    expect(await result.retry?.()).toEqual({ installed: true, restarted: true })
    expect(starts).toBe(2)
  })

  it('rejects unknown actions and invalid ports with a clear message', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runService(
      ['service', 'frobnicate'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      { platform: 'linux' },
    )
    expect(code).toBe(1)
    expect(err[0]).toContain('Unknown service command "frobnicate"')

    err.length = 0
    const portCode = await runService(
      ['service', 'install', '--web-port', '99999'],
      { out: (l) => out.push(l), err: (l) => err.push(l) },
      { platform: 'linux' },
    )
    expect(portCode).toBe(1)
    expect(err[0]).toContain('Invalid --web-port')
  })
})
