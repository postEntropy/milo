import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { UPDATE_FLAGS } from './args.js'
const TOP_COMMANDS = [
  'setup',
  'model',
  'skills',
  'history',
  'log',
  'routines',
  'projects',
  'google',
  'chatgpt',
  'accounts',
  'pair',
  'devices',
  'mcp',
  'version',
  'update',
  'export',
  'import',
  'serve',
  'service',
  'web',
  'spotlight',
  'run',
  'completions',
]

const SUBCOMMANDS: Record<string, readonly string[]> = {
  skills: ['list', 'available', 'find', 'add', 'remove'],
  history: ['status', 'trim'],
  log: ['status', 'tail', 'follow', 'trim'],
  routines: ['list', 'add', 'remove', 'enable', 'run'],
  projects: ['list', 'add', 'rename', 'move', 'remove'],
  google: ['connect', 'status', 'forget'],
  chatgpt: ['login', 'status', 'use', 'switch', 'logout'],
  accounts: ['list', 'add', 'use', 'switch', 'remove'],
  devices: ['list', 'revoke'],
  mcp: ['list', 'check', 'enable', 'disable'],
  service: ['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs'],
  completions: ['bash', 'zsh', 'powershell', 'install'],
}

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  accounts: ['--key', '--no-activate'],
  chatgpt: ['--device', '--new', '--all'],
  export: ['--include-browser', '--include-embed', '--include-caches', '--all', '--no-secrets'],
  google: ['--access', '--client-id', '--client-secret', '--credentials'],
  history: ['--older-than', '--before', '--yes', '-y'],
  import: ['--dry-run', '--yes', '-y', '--no-backup'],
  log: ['-f', '--follow', '--full', '--older-than', '--before', '--yes', '-y'],
  projects: ['--name', '--icon'],
  routines: [
    '--every',
    '--at',
    '--days',
    '--day-of-month',
    '--month',
    '--gateway',
    '--to',
    '--chat',
    '--limit',
    '--silent',
    '--name',
    '--yes',
  ],
  serve: ['--no-web', '--web-port'],
  service: ['--system', '--no-web', '--web-port', '-f', '--follow', '-n', '--lines'],
  skills: ['--skill', '-s', '--yes', '-y'],
  update: UPDATE_FLAGS,
  web: ['--no-open', '--host', '--port'],
  run: ['--project', '--cwd', '--model', '-m', '--provider', '--mode', '--yolo', '--json', '--allow'],
}

const GLOBAL_FLAGS = [
  '--help',
  '-h',
  '--version',
  '-v',
  '--continue',
  '-c',
  '--resume',
  '--project',
  '--cwd',
  '--model',
  '-m',
  '--provider',
  '--mode',
  '--yolo',
  '--web-port',
]

/** Render a bash-completion script for `milo`. */
export function renderBashCompletion(): string {
  const subcommandCases = Object.entries(SUBCOMMANDS)
    .map(([cmd, subs]) => {
      const flags = COMMAND_FLAGS[cmd] ?? []
      const words = [...subs, ...flags].join(' ')
      return `    ${cmd})\n      COMPREPLY=( $(compgen -W "${words}" -- "$cur") )\n      return 0\n      ;;`
    })
    .join('\n')

  const flagOnlyCases = Object.entries(COMMAND_FLAGS)
    .filter(([cmd]) => !(cmd in SUBCOMMANDS))
    .map(([cmd, flags]) => {
      return `    ${cmd})\n      COMPREPLY=( $(compgen -W "${flags.join(' ')}" -- "$cur") )\n      return 0\n      ;;`
    })
    .join('\n')

  return `# bash completion for milo
_milo_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  case "$prev" in
    --mode)
      COMPREPLY=( $(compgen -W "ask auto yolo" -- "$cur") )
      return 0
      ;;
    --cwd)
      COMPREPLY=( $(compgen -d -- "$cur") )
      return 0
      ;;
  esac

  cmd=""
  local i=1
  while [[ $i -lt $COMP_CWORD ]]; do
    local w="\${COMP_WORDS[$i]}"
    case "$w" in
      --mode|--provider|--model|-m|--resume|--project|--cwd|--session|--web-port|--allow)
        i=$((i + 2))
        continue
        ;;
      -*)
        i=$((i + 1))
        continue
        ;;
      *)
        cmd="$w"
        break
        ;;
    esac
  done

  if [[ -z "$cmd" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "${GLOBAL_FLAGS.join(' ')}" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "${TOP_COMMANDS.join(' ')}" -- "$cur") )
    fi
    return 0
  fi

  case "$cmd" in
${subcommandCases}
${flagOnlyCases}
  esac
}

complete -F _milo_completions milo
`
}

/** Render a zsh completion script for `milo`. */
export function renderZshCompletion(): string {
  const subcommandCases = Object.entries(SUBCOMMANDS)
    .map(([cmd, subs]) => {
      const flags = COMMAND_FLAGS[cmd] ?? []
      const words = [...subs, ...flags].map((w) => `'${w}'`).join(' ')
      return `    ${cmd})\n      compadd -- ${words}\n      ;;`
    })
    .join('\n')

  const flagOnlyCases = Object.entries(COMMAND_FLAGS)
    .filter(([cmd]) => !(cmd in SUBCOMMANDS))
    .map(([cmd, flags]) => {
      const words = flags.map((w) => `'${w}'`).join(' ')
      return `    ${cmd})\n      compadd -- ${words}\n      ;;`
    })
    .join('\n')

  return `#compdef milo
_milo() {
  local cmd=""
  local i=2
  while (( i < CURRENT )); do
    local w="$words[i]"
    case "$w" in
      --mode|--provider|--model|-m|--resume|--project|--cwd|--session|--web-port|--allow)
        (( i += 2 ))
        continue
        ;;
      -*)
        (( i += 1 ))
        continue
        ;;
      *)
        cmd="$w"
        break
        ;;
    esac
  done

  if [[ -z "$cmd" ]]; then
    if [[ "$words[CURRENT]" == -* ]]; then
      compadd -- ${GLOBAL_FLAGS.map((w) => `'${w}'`).join(' ')}
    else
      compadd -- ${TOP_COMMANDS.map((w) => `'${w}'`).join(' ')}
    fi
    return
  fi

  case "$cmd" in
${subcommandCases}
${flagOnlyCases}
  esac
}

compdef _milo milo
`
}

/** Render a PowerShell completion script for `milo`. */
export function renderPowerShellCompletion(): string {
  const subEntries = new Map<string, string[]>()
  for (const cmd of TOP_COMMANDS) {
    const words = [...(SUBCOMMANDS[cmd] ?? []), ...(COMMAND_FLAGS[cmd] ?? [])]
    if (words.length > 0) subEntries.set(cmd, words)
  }
  const mapLines = [...subEntries.entries()]
    .map(([cmd, words]) => `    '${cmd}' = @(${words.map((w) => `'${w}'`).join(', ')})`)
    .join('\n')

  return `# PowerShell completion for milo
Register-ArgumentCompleter -Native -CommandName @('milo', 'milo.cmd') -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $topCommands = @(${TOP_COMMANDS.map((c) => `'${c}'`).join(', ')})
  $globalFlags = @(${GLOBAL_FLAGS.map((f) => `'${f}'`).join(', ')})
  $subMap = @{
${mapLines}
  }
  $valueFlags = @('--mode', '--provider', '--model', '-m', '--resume', '--project', '--cwd', '--session', '--web-port', '--allow')

  $tokens = @()
  $elements = $commandAst.CommandElements
  for ($i = 1; $i -lt $elements.Count; $i++) {
    $text = $elements[$i].Extent.Text
    if ($i -eq ($elements.Count - 1) -and $wordToComplete) { continue }
    $tokens += $text
  }

  $prev = if ($tokens.Count -gt 0) { $tokens[$tokens.Count - 1] } else { '' }
  if ($prev -eq '--mode') {
    @('ask', 'auto', 'yolo') | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
    return
  }

  $cmd = $null
  for ($i = 0; $i -lt $tokens.Count; $i++) {
    $t = $tokens[$i]
    if ($valueFlags -contains $t) { $i++; continue }
    if ($t -like '-*') { continue }
    $cmd = $t
    break
  }

  $candidates = if (-not $cmd) {
    if ($wordToComplete -like '-*') { $globalFlags } else { $topCommands }
  } elseif ($subMap.ContainsKey($cmd)) {
    $subMap[$cmd]
  } else {
    @()
  }

  $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`
}

/**
 * Install shell completion for the current user (bash on Linux/macOS, PowerShell on Windows).
 * Best-effort: returns the paths written.
 */
export function installShellCompletions(options: {
  platform?: NodeJS.Platform
  homeDir?: string
  xdgDataHome?: string
  miloHome?: string
  root?: boolean
} = {}): string[] {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const written: string[] = []

  if (platform === 'win32') {
    const miloHome = options.miloHome ?? (process.env.MILO_HOME?.trim() || path.join(homeDir, '.milo'))
    const psTarget = path.join(miloHome, 'completions', 'milo.ps1')
    try {
      mkdirSync(path.dirname(psTarget), { recursive: true })
      writeFileSync(psTarget, renderPowerShellCompletion(), 'utf8')
      written.push(psTarget)
    } catch {
      // Best-effort: do not fail `milo update` if the completion directory is read-only.
    }
    return written
  }

  const isRoot = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0)
  const xdgDataHome = options.xdgDataHome ?? process.env.XDG_DATA_HOME ?? path.join(homeDir, '.local', 'share')
  const bashTarget = isRoot
    ? '/usr/share/bash-completion/completions/milo'
    : path.join(xdgDataHome, 'bash-completion', 'completions', 'milo')

  try {
    if (!isRoot || existsSync(path.dirname(bashTarget))) {
      mkdirSync(path.dirname(bashTarget), { recursive: true })
      writeFileSync(bashTarget, renderBashCompletion(), 'utf8')
      written.push(bashTarget)
    }
  } catch {
    // Best-effort: do not fail `milo update` if the completion directory is read-only.
  }
  return written
}

export function runCompletions(
  argv: string[],
  io: { out: (line: string) => void; err: (line: string) => void } = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
): number {
  const rest = argv[0] === 'completions' ? argv.slice(1) : argv
  const sub = rest[0]

  if (!sub || sub === '--help' || sub === '-h') {
    io.out(
      [
        'Usage:',
        '  milo completions bash        Print bash completion script',
        '  milo completions zsh         Print zsh completion script',
        '  milo completions powershell  Print PowerShell completion script',
        '  milo completions install     Install completion script for the current platform',
      ].join('\n'),
    )
    return 0
  }

  if (sub === 'bash') {
    process.stdout.write(renderBashCompletion())
    return 0
  }
  if (sub === 'zsh') {
    process.stdout.write(renderZshCompletion())
    return 0
  }
  if (sub === 'powershell') {
    process.stdout.write(renderPowerShellCompletion())
    return 0
  }
  if (sub === 'install') {
    const written = installShellCompletions()
    if (written.length === 0) {
      io.err('Could not write shell completion file.')
      return 1
    }
    for (const file of written) {
      io.out(`Installed shell completion: ${file}`)
      if (file.endsWith('.ps1')) {
        io.out(`Add to your PowerShell $PROFILE: . "${file}"`)
      }
    }
    return 0
  }

  io.err(`Unknown completions target "${sub}". Valid targets: bash, zsh, powershell, install.`)
  return 1
}
