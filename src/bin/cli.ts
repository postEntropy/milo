#!/usr/bin/env node
import process from 'node:process'
import { statSync } from 'node:fs'
import type { LoadedConfig } from '../core/config/load.js'
import { formatInstallVersion, readInstallVersion } from '../core/version.js'
import { errorMessage } from '../util/errors.js'
import type { PermissionMode } from '../core/tools/permission.js'
import { authFile, configFile, DEFAULT_WORKING_DIRECTORY, sessionsDir } from '../core/config/paths.js'

import { parseArgs, type Args } from './args.js'
import { isResourceCommand, resolveCommand, resolveInitialMode, SERVE_USAGE, validateArgs } from './dispatch.js'

function installVersionLine(): string {
  return formatInstallVersion(readInstallVersion())
}

function printHelp(): void {
  const color = process.stdout.isTTY && process.env.TERM !== 'dumb' && process.env.NO_COLOR === undefined
  const heading = (title: string) => color ? `\x1b[1m${title}\x1b[0m` : title
  const width = process.stdout.columns || 80
  const lines = [`  ${heading('Milo')}  ·  ${installVersionLine()}`]
  function group(title: string, entries: [string, string][]) {
    lines.push('', `  ${heading(title)}`)
    for (const [command, description] of entries) {
      const prefix = `    milo${command ? ` ${command}` : ''}`
      const inline = prefix.padEnd(31)
      lines.push(inline.length + description.length <= width && prefix.length < inline.length
        ? inline + description
        : `${prefix}\n      ${description}`)
    }
  }

  group('Sessions', [
    ['', 'Start a Session in the terminal'],
    ['--continue', 'Continue the last Session'],
    ['--resume <id>', 'Open a Session by ID'],
    ['--cwd <folder>', 'Work in a folder'],
    ['--project <ref>', 'Use a project by ID, name or path'],
    ['run "prompt"', 'Print one answer or stream events with --json'],
    ['run --project <ref> "prompt"', 'Run once in a project folder'],
  ])
  group('Models and permissions', [
    ['setup', 'Configure Milo'],
    ['model', 'Choose a provider and model'],
    ['--provider <id>', 'Use a configured provider'],
    ['--model <id>', 'Override the model for this Session'],
    ['--mode <mode>', 'Set permissions to ask, auto or yolo'],
    ['--yolo', 'Allow unrestricted actions'],
  ])
  group('Tools and connections', [
    ['skills', 'List, find, install or remove skills'],
    ['routines', 'Schedule prompts and manage runs'],
    ['projects', 'Manage registered folders'],
    ['mcp', 'Check, enable or disable tool servers'],
    ['google', 'Manage a Google account connection'],
    ['chatgpt', 'Sign in with a ChatGPT subscription'],
    ['accounts', 'Manage saved accounts across providers'],
    ['pair', 'Generate a one-time pairing code'],
    ['devices', 'List or revoke paired devices'],
  ])
  group('Apps and services', [
    ['web', 'Open the web app'],
    ['spotlight', 'Open the desktop popup'],
    ['serve', 'Run enabled gateways and the web app'],
    ['serve --no-web', 'Run gateways without the web app'],
    ['serve --web-port <n>', 'Set the web port (default 7717)'],
    ['service', 'Manage the background service'],
  ])
  group('Maintenance', [
    ['update', 'Update Milo or roll back with --rollback'],
    ['version', 'Show the installed version and Git commit'],
    ['history', 'Inspect or trim Session history'],
    ['log', 'Read, follow or trim the execution log'],
    ['export [path]', 'Back up this installation to a .tar.gz file'],
    ['import <archive>', 'Restore a backup or preview with --dry-run'],
    ['completions', 'Set up Bash, Zsh or PowerShell completion'],
  ])
  lines.push('', '  Use /help in a Session to explore commands.', '')
  lines.push(`  Config    ${configFile()}`, `  Sessions  ${sessionsDir()}`, `  Keys      ${authFile()} or environment variables`)
  console.log(lines.join('\n'))
}

async function runTui(
  startScreen: 'chat' | 'model' | 'settings',
  standalone: boolean,
  args: Args,
  initialMode?: PermissionMode,
  project?: string,
): Promise<void> {
  const [
    { createElement },
    { render },
    { configExists, loadConfig },
    { applyOverrides },
    { enterBracketedPaste, enterMouseTracking, enterTui, exitTui },
    { mouseStdin },
    { Shell },
    { resolveToolPath },
  ] = await Promise.all([
    import('react'),
    import('ink'),
    import('../core/config/load.js'),
    import('./overrides.js'),
    import('../gateways/cli/ansi.js'),
    import('../gateways/cli/mouse.js'),
    import('../gateways/cli/index.js'),
    import('../core/tools/walk.js'),
  ])

  let loaded: LoadedConfig | null = null
  if (configExists()) {
    loaded = loadConfig()
    if (loaded) applyOverrides(loaded, args)
  }

  const missingKey = loaded !== null && loaded.provider.apiKey === undefined
  const screen = missingKey ? 'model' : startScreen

  enterTui()
  enterMouseTracking()
  enterBracketedPaste()
  try {
    const app = render(
      createElement(Shell, {
        initial: loaded,
        cwd: args.cwd ? resolveToolPath(process.cwd(), args.cwd) : DEFAULT_WORKING_DIRECTORY,
        startScreen: screen,
        standalone,
        initialMode,
        project,
        resumeId: args.resume ?? args.session,
        continueSession: args.continueSession,
      }),
      {
        exitOnCtrlC: false,
        // Without this, Ctrl+Enter arrives as a plain Enter and a message typed
        // mid-turn can only be queued behind it — never steered into it.
        //
        // `enabled`, not `auto`: auto mode asks the terminal with `CSI ? u`, but
        // Ink sends that query from its constructor, while the tty is still in
        // canonical mode — so the reply cannot be read. The detection times out
        // having heard nothing, and the answer then sits in the tty buffer until
        // the first `useInput` turns raw mode on, at which point it reaches the
        // input pipeline and is typed into the composer as `[?0u`. Enabling the
        // protocol outright asks nothing, so there is nothing to leak; a
        // terminal that does not know the sequence ignores it, and Alt+Enter
        // steers there anyway.
        kittyKeyboard: { mode: 'enabled' },
        // The mouse arrives on the same terminal Ink reads, and the wheel is
        // turned into a key there rather than reaching the composer as text.
        stdin: mouseStdin(),
      },
    )
    await app.waitUntilExit()
  } finally {
    exitTui()
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const args = parseArgs(argv)
  const command = resolveCommand(args.command)

  if (command === null) {
    console.error(`Unknown command: ${args.command}\n`)
    printHelp()
    process.exitCode = 1
    return
  }

  // Resource commands and `run` own their own flags, help text, and validation.
  if (isResourceCommand(command)) {
    switch (command) {
      case 'web': {
        const { runWeb } = await import('../gateways/web/command.js')
        await runWeb(argv)
        return
      }
      case 'spotlight': {
        const { runSpotlight } = await import('./spotlight.js')
        await runSpotlight(argv)
        return
      }
      case 'skills': {
        const { runSkills } = await import('./skills.js')
        process.exitCode = await runSkills(argv)
        return
      }
      case 'history': {
        const { runHistory } = await import('./history.js')
        process.exitCode = await runHistory(argv)
        return
      }
      case 'log': {
        const { runLog } = await import('./log.js')
        process.exitCode = await runLog(argv)
        return
      }
      case 'routines': {
        const { runRoutines } = await import('./routines.js')
        process.exitCode = await runRoutines(argv)
        return
      }
      case 'projects': {
        const { runProjects } = await import('./projects.js')
        process.exitCode = await runProjects(argv)
        return
      }
      case 'mcp': {
        const { runMcp } = await import('./mcp.js')
        process.exitCode = await runMcp(argv)
        return
      }
      case 'google': {
        const { runGoogle } = await import('./google.js')
        process.exitCode = await runGoogle(argv)
        return
      }
      case 'chatgpt': {
        const { runChatGpt } = await import('./chatgpt.js')
        process.exitCode = await runChatGpt(argv)
        return
      }
      case 'accounts': {
        const { runAccounts } = await import('./accounts.js')
        process.exitCode = await runAccounts(argv)
        return
      }
      case 'pair': {
        const { runPair } = await import('./pair.js')
        process.exitCode = await runPair(argv)
        return
      }
      case 'devices': {
        const { runDevices } = await import('./devices.js')
        process.exitCode = await runDevices(argv)
        return
      }
      case 'version': {
        const extra = argv.slice(1)
        if (extra.length === 1 && (extra[0] === '--help' || extra[0] === '-h' || extra[0] === 'help')) {
          console.log('Usage:\n  milo version   Print the installed version and git commit')
          return
        }
        if (extra.length > 0) {
          console.error(`Unknown option "${extra[0]}". Valid options: --help (-h).`)
          process.exitCode = 1
          return
        }
        console.log(installVersionLine())
        return
      }
      case 'update': {
        const { runUpdate } = await import('./update.js')
        process.exitCode = await runUpdate(argv)
        return
      }
      case 'service': {
        const { runService } = await import('./service.js')
        process.exitCode = await runService(argv)
        return
      }
      case 'completions': {
        const { runCompletions } = await import('./completions.js')
        process.exitCode = runCompletions(argv)
        return
      }
      case 'export': {
        const { runExport } = await import('./export.js')
        process.exitCode = await runExport(argv)
        return
      }
      case 'import': {
        const { runImport } = await import('./import.js')
        process.exitCode = await runImport(argv)
        return
      }
    }
  }

  if (command === 'run') {
    const { runCommand } = await import('./run.js')
    process.exitCode = await runCommand(argv)
    return
  }

  if (args.version) {
    console.log(installVersionLine())
    return
  }
  if (args.help) {
    if (command === 'serve') console.log(SERVE_USAGE)
    else printHelp()
    return
  }

  const problem = validateArgs(args)
  if (problem) {
    console.error(problem)
    process.exitCode = 1
    return
  }
  const initialMode = resolveInitialMode(args)

  // `milo run` resolves its own project after loading the config; the terminal
  // surfaces need only the id, and a bad reference is said here rather than after
  // the TUI has taken the screen.
  let project: string | undefined
  if (args.project) {
    const { resolveProjectRef } = await import('../core/projects.js')
    const found = resolveProjectRef(args.project)
    if (!found) {
      console.error(`No project "${args.project}" is registered. See \`milo projects list\`.`)
      process.exitCode = 1
      return
    }
    project = found.id
  }
  if (args.cwd) {
    const { resolveToolPath } = await import('../core/tools/walk.js')
    const folder = resolveToolPath(process.cwd(), args.cwd)
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      console.error(`--cwd "${args.cwd}" is not a folder.`)
      process.exitCode = 1
      return
    }
  }

  switch (command) {
    case 'serve': {
      const { runServe } = await import('../gateways/serve.js')
      await runServe({ noWeb: args.noWeb, webPort: args.webPort })
      return
    }
    case 'model':
      await runTui('model', true, args, initialMode)
      return
    case 'setup':
      await runTui('settings', true, args, initialMode)
      return
    case 'chat':
      await runTui('chat', false, args, initialMode, project)
      return
  }
}

main().catch((error) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
