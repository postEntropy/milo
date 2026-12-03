import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  renderLaunchdPlist,
  renderSystemdUnit,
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

  it('restarts an active systemd service during updates and skips inactive ones', () => {
    const home = makeTempDir('milo-svc-restart-')
    const xdgConfig = path.join(home, '.config')
    const unitFile = path.join(xdgConfig, 'systemd', 'user', 'milo.service')
    mkdirSync(path.dirname(unitFile), { recursive: true })
    writeFileSync(unitFile, '[Unit]\nDescription=Milo\n', 'utf8')

    const calls: string[][] = []
    const activeOutcome = restartInstalledServiceIfActive({
      platform: 'linux',
      homeDir: home,
      xdgConfigHome: xdgConfig,
      run: (_cmd, args) => {
        calls.push(args)
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    expect(activeOutcome).toEqual({ installed: true, restarted: true })
    expect(calls).toEqual([
      ['--user', 'is-active', '--quiet', 'milo.service'],
      ['--user', 'restart', 'milo.service'],
    ])

    const inactiveOutcome = restartInstalledServiceIfActive({
      platform: 'linux',
      homeDir: home,
      xdgConfigHome: xdgConfig,
      run: () => ({ code: 3, stdout: '', stderr: '' }),
    })
    expect(inactiveOutcome).toEqual({ installed: true, restarted: false })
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
