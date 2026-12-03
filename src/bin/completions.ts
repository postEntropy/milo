import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
  chatgpt: ['login', 'status', 'logout'],
  devices: ['list', 'revoke'],
  mcp: ['list', 'check', 'enable', 'disable'],
  service: ['install', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs'],
  completions: ['bash', 'zsh', 'install'],
}

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  chatgpt: ['--device', '--new'],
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
  update: ['--check', '--branch', '--to', '--force'],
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

/**
 * Install bash completion for the current user (or system-wide when running as root).
 * Best-effort: returns the paths written.
 */
export function installShellCompletions(options: {
  homeDir?: string
  xdgDataHome?: string
  root?: boolean
} = {}): string[] {
  const isRoot = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0)
  const homeDir = options.homeDir ?? os.homedir()
  const xdgDataHome = options.xdgDataHome ?? process.env.XDG_DATA_HOME ?? path.join(homeDir, '.local', 'share')
  const bashTarget = isRoot
    ? '/usr/share/bash-completion/completions/milo'
    : path.join(xdgDataHome, 'bash-completion', 'completions', 'milo')

  const written: string[] = []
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
        '  milo completions bash      Print bash completion script',
        '  milo completions zsh       Print zsh completion script',
        '  milo completions install   Install bash completion for the current user',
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
  if (sub === 'install') {
    const written = installShellCompletions()
    if (written.length === 0) {
      io.err('Could not write bash completion file.')
      return 1
    }
    for (const file of written) {
      io.out(`Installed bash completion: ${file}`)
    }
    return 0
  }

  io.err(`Unknown completions target "${sub}". Valid targets: bash, zsh, install.`)
  return 1
}
