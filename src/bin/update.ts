import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, promises as fs, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import lockfile from 'proper-lockfile'
import { findInstallRoot } from '../core/version.js'
import { errorMessage } from '../util/errors.js'
import { UPDATE_FLAGS } from './args.js'
import { installShellCompletions } from './completions.js'
import { restartInstalledServiceIfActive, type RestartOutcome, type RestartProgress } from './service.js'
import {
  activate,
  checkActivation,
  clearPendingActivation,
  createActivation,
  pathPresent,
  pinActivation,
  pruneReleases,
  readActivation,
  readCheckout,
  recoverActivation,
  requireBranchAvailable,
  requireCleanCheckout,
  reverseActivation,
  UPDATE_ARTIFACTS,
  type Activation,
  type Checkout,
  type ReadRef,
  type UpdateArtifact,
  type UpdateGit,
  writeActivation,
} from './update-activation.js'
import { parseCommitList } from '../core/update.js'
import { UpdateProgress } from './update-progress.js'
import { UPDATE_RUN_ID_ENV, UPDATE_STATUS_FILE_ENV, UpdateStatusReporter } from './update-status.js'

export interface UpdateIo {
  out(line: string): void
  err(line: string): void
}

export interface CommandOutcome {
  code: number
  stdout: string
  stderr: string
}

export interface RunCommandOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  onOutput?: (line: string, stream: 'stdout' | 'stderr') => void
}

export interface SwitchToBloodOptions {
  homeDir?: string
  xdgConfigHome?: string
  pathEnv?: string
  io?: Partial<UpdateIo>
  run?: NonNullable<UpdateDeps['run']>
  verbose?: boolean
}

export type SwitchToBloodResult =
  | { switched: true; binaryPath: string; linkPath: string; backupPath?: string; serviceSwitched?: boolean }
  | { switched: false; reason: string }

export interface UpdateDeps {
  installRoot?: string
  statusFile?: string
  runId?: string
  switchToBlood?: boolean
  refreshCompletions?: () => unknown
  restart?: (installRoot: string, progress: RestartProgress) => RestartOutcome | Promise<RestartOutcome>
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions,
  ) => Promise<CommandOutcome>
}

const USAGE = [
  'Usage:',
  '  milo update                 Pull the latest commits from GitHub and rebuild',
  '  milo update --check         Check for new commits without installing them',
  '  milo update --branch <ref>  Switch to and pull a specific branch',
  '  milo update --to <ref>      Check out and build a specific commit SHA or tag',
  '  milo update --force         Rebuild even when already at the target commit',
  '  milo update --no-web        Skip building the web UI',
  '  milo update --rollback      Restore the previous installed build',
  '  milo update --verbose       Show Git and build output',
].join('\n')

interface ParsedUpdateArgs {
  check: boolean
  force: boolean
  noWeb: boolean
  rollback: boolean
  verbose: boolean
  help: boolean
  branch?: string
  to?: string
  error?: string
}

function parseUpdateArgs(argv: string[]): ParsedUpdateArgs {
  const args = argv[0] === 'update' ? argv.slice(1) : argv
  const parsed: ParsedUpdateArgs = { check: false, force: false, noWeb: false, rollback: false, verbose: false, help: false }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--check') {
      parsed.check = true
    } else if (arg === '--force') {
      parsed.force = true
    } else if (arg === '--no-web') {
      parsed.noWeb = true
    } else if (arg === '--rollback') {
      parsed.rollback = true
    } else if (arg === '--verbose') {
      parsed.verbose = true
    } else if (arg === '--help' || arg === '-h' || arg === 'help') {
      parsed.help = true
    } else if (arg === '--branch') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) {
        return { ...parsed, error: 'Missing value for "--branch".' }
      }
      parsed.branch = value
      i += 1
    } else if (arg === '--to') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) {
        return { ...parsed, error: 'Missing value for "--to".' }
      }
      parsed.to = value
      i += 1
    } else {
      return {
        ...parsed,
        error: `Unknown option "${arg}". Valid options: ${UPDATE_FLAGS.join(', ')}, --help (-h).`,
      }
    }
  }

  if (parsed.rollback && (parsed.check || parsed.branch || parsed.to || parsed.force || parsed.noWeb)) {
    return { ...parsed, error: 'Use --rollback on its own or with --verbose.' }
  }
  if (parsed.branch && parsed.to) {
    return { ...parsed, error: 'Use either --branch or --to, not both.' }
  }

  return parsed
}

function defaultRun(
  command: string,
  args: string[],
  options: RunCommandOptions,
): Promise<CommandOutcome> {
  return new Promise((resolve, reject) => {
    const useCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const spawnCmd = useCmd ? (process.env.ComSpec || 'cmd.exe') : command
    const spawnArgs = useCmd ? ['/d', '/c', command, ...args] : args
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const emitLines = (stream: 'stdout' | 'stderr') => {
      let pending = ''
      return {
        push(chunk: Buffer) {
          if (!options.onOutput) return
          pending += chunk.toString('utf8')
          const lines = pending.split(/\r?\n/)
          pending = lines.pop() ?? ''
          for (const line of lines) {
            if (line.length > 0) options.onOutput(line, stream)
          }
        },
        flush() {
          if (options.onOutput && pending.length > 0) {
            options.onOutput(pending, stream)
          }
          pending = ''
        },
      }
    }
    const outStream = emitLines('stdout')
    const errStream = emitLines('stderr')
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk)
      outStream.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.push(chunk)
      errStream.push(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      outStream.flush()
      errStream.flush()
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
  })
}

const SOURCE_FILE_EXT = /\.(ts|tsx|js|jsx|mts|cts)$/

function toPosixRelative(root: string, filePath: string): string {
  return path.relative(root, filePath).replace(/\\/g, '/')
}

function stripCommentsPreservingStrings(source: string): string {
  return source.replace(
    /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match, quote: string | undefined) => (quote ? match : ' '),
  )
}

function isTypeOnlyClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (/^type(?:\s+|\s*\{)/.test(trimmed)) return true
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return true
    return inner
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .every((part) => /^type\s+/.test(part))
  }
  return false
}

interface ExtractedImport {
  specifier: string
  typeOnly: boolean
}

function extractModuleImports(source: string): ExtractedImport[] {
  const cleaned = stripCommentsPreservingStrings(source)
  const found: ExtractedImport[] = []

  const fromRe = /(?:^|[;\n])\s*(?:import|export)\s+((?:[^\n;{}]|,\s*\n)*?(?:\{[^}]*\}(?:[^\n;{}]|,\s*\n)*)?)\bfrom\s*(['"])([^'"]+)\2/g
  for (const match of cleaned.matchAll(fromRe)) {
    const clause = match[1] ?? ''
    const specifier = match[3]
    if (specifier) found.push({ specifier, typeOnly: isTypeOnlyClause(clause) })
  }

  const sideEffectRe = /(?:^|[;\n])\s*import\s+(['"])([^'"]+)\1/g
  for (const match of cleaned.matchAll(sideEffectRe)) {
    const specifier = match[2]
    if (specifier) found.push({ specifier, typeOnly: false })
  }

  const dynamicRe = /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g
  for (const match of cleaned.matchAll(dynamicRe)) {
    const specifier = match[2]
    if (specifier) found.push({ specifier, typeOnly: false })
  }

  return found
}

type ResolvedImport =
  | { kind: 'external' }
  | { kind: 'file'; filePath: string }
  | { kind: 'missing' }

function resolveWebImport(root: string, fromFile: string, specifier: string): ResolvedImport {
  const aliases: Record<string, string> = {
    '@protocol': path.join(root, 'src', 'gateways', 'web', 'protocol.ts'),
    '@theme': path.join(root, 'src', 'gateways', 'cli', 'theme.ts'),
  }
  let target: string
  if (aliases[specifier]) {
    target = aliases[specifier]
  } else if (specifier.startsWith('.')) {
    target = path.resolve(path.dirname(fromFile), specifier)
  } else {
    return { kind: 'external' }
  }

  const candidates = target.endsWith('.js') || target.endsWith('.jsx')
    ? [
        target,
        target.replace(/\.jsx?$/, '.ts'),
        target.replace(/\.jsx?$/, '.tsx'),
        target.replace(/\.jsx?$/, '.mts'),
        target.replace(/\.jsx?$/, '.cts'),
      ]
    : [
        target,
        `${target}.ts`,
        `${target}.tsx`,
        `${target}.js`,
        `${target}.jsx`,
        `${target}.mts`,
        `${target}.cts`,
        path.join(target, 'index.ts'),
        path.join(target, 'index.tsx'),
        path.join(target, 'index.js'),
      ]

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { kind: 'file', filePath: candidate }
    }
  }
  return { kind: 'missing' }
}

/**
 * Collects repo-relative paths of `src/` files that the web UI depends on:
 * transitive runtime imports plus 1-hop `import type` targets checked by `tsc -b`.
 * Returns `null` if an import cannot be resolved so the caller rebuilds safely.
 */
function collectWebSrcDependencies(root: string): Set<string> | null {
  const queue: string[] = []
  const viteConfig = path.join(root, 'web', 'vite.config.ts')
  if (existsSync(viteConfig)) queue.push(viteConfig)

  const webSrc = path.join(root, 'web', 'src')
  if (existsSync(webSrc)) {
    const dirs = [webSrc]
    while (dirs.length > 0) {
      const dir = dirs.pop()!
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          dirs.push(full)
        } else if (SOURCE_FILE_EXT.test(entry.name)) {
          queue.push(full)
        }
      }
    }
  }

  const visited = new Set<string>()
  const typeTargets = new Set<string>()

  while (queue.length > 0) {
    const filePath = queue.pop()!
    if (visited.has(filePath)) continue
    visited.add(filePath)

    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      return null
    }

    for (const imp of extractModuleImports(text)) {
      const resolved = resolveWebImport(root, filePath, imp.specifier)
      if (resolved.kind === 'external') continue
      if (resolved.kind === 'missing') return null
      if (imp.typeOnly) {
        typeTargets.add(resolved.filePath)
      } else if (!visited.has(resolved.filePath)) {
        queue.push(resolved.filePath)
      }
    }
  }

  const deps = new Set<string>()
  for (const filePath of [...visited, ...typeTargets]) {
    const rel = toPosixRelative(root, filePath)
    if (rel.startsWith('src/')) deps.add(rel)
  }
  return deps
}

function hasWebRelevantChanges(root: string, changedFiles: Set<string>): boolean {
  for (const file of changedFiles) {
    if (file.startsWith('web/')) return true
  }
  const srcDeps = collectWebSrcDependencies(root)
  if (!srcDeps) return true
  for (const dep of srcDeps) {
    if (changedFiles.has(dep)) return true
  }
  return false
}

type RunChecked = (command: string, args: string[], cwd: string, allowed?: number[]) => Promise<CommandOutcome>

function commandRunner(
  run: NonNullable<UpdateDeps['run']>,
  io: UpdateIo,
  verbose: boolean,
  logFile?: string,
  reporter?: UpdateStatusReporter,
): RunChecked {
  // Production mode prunes the build tools from npm ci.
  const env = { ...process.env, NODE_ENV: 'development' }
  let logFailed = false
  async function log(message: string): Promise<void> {
    if (!logFile || logFailed) return
    try {
      await fs.appendFile(logFile, message)
    } catch (error) {
      logFailed = true
      io.err(`Could not write to the update log: ${errorMessage(error)}`)
    }
  }
  return async (command, args, cwd, allowed = [0]) => {
    const heading = `$ ${command} ${args.join(' ')} (in ${cwd})`
    reporter?.appendLog(heading)
    let result: CommandOutcome
    try {
      result = await run(command, args, {
        cwd,
        env,
        onOutput: verbose || reporter
          ? (line, stream) => {
              if (verbose) io[stream === 'stdout' ? 'out' : 'err'](`  ${line}`)
              reporter?.appendLog(line)
            }
          : undefined,
      })
    } catch (error) {
      await log(`${heading}\n${errorMessage(error)}\n\n`)
      reporter?.appendLog(errorMessage(error))
      throw error
    }
    await log(`${heading}\n${result.stdout}${result.stderr}\nExit code: ${result.code}\n\n`)
    if (!allowed.includes(result.code)) {
      const lines = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/)
      const detail = lines.filter(Boolean).slice(-3).join('\n') || `exit code ${result.code}`
      const reason = verbose ? `exit code ${result.code}` : detail
      throw new Error(`${command} ${args.join(' ')} failed: ${reason}`)
    }
    return result
  }
}

interface UpdateTarget {
  checkout: Checkout
  branchChange?: { ref: string; from: string | null; to: string }
  label: string
  commitList: string
  incoming: number
}

async function findTarget(
  args: ParsedUpdateArgs,
  before: Checkout,
  git: UpdateGit,
  gitResult: (args: string[], allowed?: number[]) => Promise<CommandOutcome>,
  readRef: ReadRef,
  progress: UpdateProgress,
): Promise<UpdateTarget | null> {
  const beforeShort = await git(['rev-parse', '--short', before.commit])
  if (args.to) {
    await git(['fetch', 'origin', '--tags'])
    // A SHA or a branch outside the usual fetch refspec may need a direct fetch.
    const fetched = await gitResult(['fetch', 'origin', args.to], [0, 1, 128])
    const resolved = await readRef(`${args.to}^{commit}`)
    const commit = resolved ?? (fetched.code === 0 ? await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']) : null)
    if (!commit) throw new Error(`Could not resolve "${args.to}" to a commit.`)
    const short = await git(['rev-parse', '--short', commit])
    if (args.check) {
      progress.stop()
      if (before.commit === commit) progress.current(short)
      else progress.range(beforeShort, short, 0, ` (${args.to})`)
      return null
    }
    const branch = before.commit === commit ? before.branch : null
    return { checkout: { commit, branch }, label: ` (${args.to})`, commitList: '', incoming: 0 }
  }

  const currentBranch = before.branch?.slice('refs/heads/'.length)
  const targetBranch = args.branch ?? currentBranch
  if (!targetBranch) {
    throw new Error('Detached HEAD. Specify a branch or commit with `milo update --branch <ref>` or `--to <ref>`.')
  }
  const ref = `refs/heads/${targetBranch}`
  await git(['check-ref-format', ref])

  await git(['fetch', 'origin', '--tags', `+${ref}:refs/remotes/origin/${targetBranch}`])
  const remote = await git(['rev-parse', '--verify', `refs/remotes/origin/${targetBranch}`])
  const range = `${before.commit}..${remote}`
  const incoming = Number(await git(['rev-list', '--count', range]))
  const commitList = incoming > 0 ? await git(['log', '--oneline', '-n', '20', range]) : ''
  if (args.check) {
    progress.stop()
    if (incoming === 0 && currentBranch === targetBranch) {
      progress.current(beforeShort)
    } else {
      progress.range(beforeShort, await git(['rev-parse', '--short', remote]), incoming, ` on origin/${targetBranch}`)
      progress.commits(commitList, incoming)
    }
    return null
  }

  const local = await readRef(ref)
  let commit = remote
  if (local && local !== remote) {
    if ((await gitResult(['merge-base', '--is-ancestor', remote, local], [0, 1])).code === 0) {
      commit = local
    } else if ((await gitResult(['merge-base', '--is-ancestor', local, remote], [0, 1])).code !== 0) {
      throw new Error(`Branch "${targetBranch}" and origin/${targetBranch} have diverged. Resolve the branches before updating.`)
    }
  }
  return {
    checkout: { commit, branch: ref },
    branchChange: local === commit ? undefined : { ref, from: local, to: commit },
    label: ` on ${targetBranch}`,
    commitList,
    incoming,
  }
}

async function buildCandidate(
  parsed: ParsedUpdateArgs,
  root: string,
  stage: string,
  changed: Set<string>,
  run: RunChecked,
  progress: UpdateProgress,
  reporter?: UpdateStatusReporter,
): Promise<UpdateArtifact[]> {
  const files: UpdateArtifact[] = ['cli']
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const build = async (name: 'Milo' | 'web UI', relative: string, deps: 'cliDeps' | 'webDeps') => {
    const targetDir = path.join(stage, relative)
    const depPath = UPDATE_ARTIFACTS[deps]
    const liveDeps = path.join(root, depPath)
    const stagedDeps = path.join(stage, depPath)
    const lock = path.posix.join(relative, 'package-lock.json')
    const manifest = path.posix.join(relative, 'package.json')
    const install = parsed.force || changed.has(lock) || changed.has(manifest) || !await pathPresent(liveDeps)
    if (install) {
      const label = name === 'Milo' ? 'dependencies' : 'web UI dependencies'
      progress.start(`Installing ${label}`, `Failed to install ${label}`)
      if (name === 'Milo') reporter?.startStep('deps', 'Installing dependencies', 'Running npm ci')
      else reporter?.startStep('build-web', 'Installing web UI dependencies')
      const args = await pathPresent(path.join(stage, lock)) ? ['ci'] : ['install', '--package-lock=false']
      await run(npm, [...args, '--include=dev', '--no-audit', '--no-fund'], targetDir)
      progress.done(`Installed ${label}`)
      if (name === 'Milo') reporter?.finishStep('deps', 'Installed dependencies')
      files.push(deps)
    } else {
      progress.start(`Copying ${name} dependencies`, `Failed to copy ${name} dependencies`)
      if (name === 'Milo') reporter?.startStep('deps', 'Copying dependencies', 'Reusing installed packages')
      else reporter?.startStep('build-web', 'Copying web UI dependencies')
      await fs.cp(liveDeps, stagedDeps, {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
      })
      if (name === 'Milo') reporter?.finishStep('deps', 'Reused dependencies')
    }
    progress.start(`Building ${name}`, `Failed to build ${name}`)
    if (name === 'Milo') reporter?.startStep('build-cli', 'Building server & CLI')
    else reporter?.startStep('build-web', 'Building web UI')
    await run(npm, ['run', 'build'], targetDir)
    if (name === 'Milo') {
      await run(process.execPath, [path.join(stage, 'dist', 'bin', 'cli.js'), '--version'], stage)
      reporter?.finishStep('build-cli', 'Built server & CLI')
    } else if (!await pathPresent(path.join(stage, 'web', 'dist', 'index.html'))) {
      throw new Error('The web UI build did not produce web/dist/index.html.')
    } else {
      reporter?.finishStep('build-web', 'Built web UI')
    }
    progress.done(`Built ${name}`)
  }

  await build('Milo', '', 'cliDeps')
  const webChanged = hasWebRelevantChanges(stage, changed)
  if (parsed.noWeb) {
    const note = webChanged
      ? 'Skipped web UI build (--no-web; web files changed — run `milo update --force` to rebuild later).'
      : 'Skipped web UI build (--no-web).'
    progress.note(note)
    reporter?.skipStep('build-web', 'Skipped (--no-web)')
    reporter?.addNote(note)
  } else if (parsed.force || webChanged || !await pathPresent(path.join(root, 'web', 'dist', 'index.html'))) {
    await build('web UI', 'web', 'webDeps')
    files.push('web')
  } else {
    const note = 'Skipped web UI build (no web or shared UI changes).'
    progress.note(note)
    reporter?.skipStep('build-web', 'No web or shared UI changes')
    reporter?.addNote(note)
  }
  return files
}

async function restartService(
  restart: () => Promise<RestartOutcome>,
  progress: UpdateProgress,
  reporter?: UpdateStatusReporter,
): Promise<RestartOutcome> {
  progress.start('Checking service', 'Failed to check service')
  const service = await restart()
  if (service.error) {
    progress.fail()
    reporter?.failCurrentStep(service.error)
  } else if (service.restarted) {
    progress.done('Verified service health')
    reporter?.finishStep('verify', 'Verified service health')
  } else {
    progress.stop()
    const note = service.installed
      ? 'Service stopped. Start it with `milo service start`.'
      : 'If `milo serve` is running, restart it to load the installed build.'
    progress.note(note)
    reporter?.skipStep('restart', service.installed ? 'Service stopped' : 'Manual restart required')
    reporter?.skipStep('verify', 'Not running as managed service')
    reporter?.addNote(note)
  }
  return service
}

async function applyRelease(
  root: string,
  state: string,
  transaction: Activation,
  git: UpdateGit,
  readRef: ReadRef,
  restart: () => Promise<RestartOutcome>,
  progress: UpdateProgress,
  rollback: boolean,
  reporter?: UpdateStatusReporter,
): Promise<RestartOutcome | undefined> {
  progress.start(rollback ? 'Restoring previous release' : 'Activating release',
    rollback ? 'Failed to restore previous release' : 'Failed to activate release')
  reporter?.startStep('activate', rollback ? 'Restoring release' : 'Activating release')
  await checkActivation(root, state, transaction, git, readRef)
  await writeActivation(state, 'pending', transaction)
  let service: RestartOutcome | undefined
  try {
    await activate(root, state, transaction, git)
    progress.done(rollback ? 'Restored previous release' : 'Activated release')
    reporter?.finishStep('activate', rollback ? 'Restored release' : 'Activated release')
    service = await restartService(restart, progress, reporter)
    if (service.error) throw new Error(`The background service failed to start: ${service.error}`)
    progress.start('Saving release state', 'Failed to save release state')
    reporter?.startStep('save', 'Saving release state')
    await writeActivation(state, 'current', transaction)
    progress.stop()
    reporter?.finishStep('save', 'Saved release state')
  } catch (error) {
    progress.fail()
    reporter?.failCurrentStep(errorMessage(error))
    progress.start('Restoring previous installation', 'Failed to restore previous installation')
    reporter?.startStep('restore', 'Restoring previous installation')
    try {
      await recoverActivation(root, state, transaction, git, readRef)
    } catch (recoveryError) {
      reporter?.failStep('restore', errorMessage(recoveryError))
      throw new Error(`${errorMessage(error)}\nRestoring the previous build failed: ${errorMessage(recoveryError)}\nRun \`milo update --rollback\` to retry recovery.`)
    }
    await clearPendingActivation(state)
    progress.done('Restored previous installation')
    reporter?.finishStep('restore', 'Restored previous installation')
    if (service?.error || service?.restarted) {
      const restored = await restartService(service.retry ?? restart, progress)
      if (restored.error || !restored.restarted) {
        throw new Error(`${errorMessage(error)}\nThe previous build was restored, but the background service did not restart: ${restored.error ?? 'run `milo service start` to start it.'}`)
      }
      const note = `Still running ${transaction.from.commit.slice(0, 7)}`
      progress.note(note)
      reporter?.addNote(note)
    }
    throw error
  }
  try {
    await clearPendingActivation(state)
  } catch (error) {
    progress.io.err(`Could not clear the completed update journal: ${errorMessage(error)}`)
  }
  return service
}

async function prepareRelease(
  root: string,
  state: string,
  args: ParsedUpdateArgs,
  before: Checkout,
  target: UpdateTarget,
  git: UpdateGit,
  run: RunChecked,
  progress: UpdateProgress,
  reporter?: UpdateStatusReporter,
): Promise<Activation> {
  progress.start('Preparing release', 'Failed to prepare release')
  reporter?.startStep('prepare', 'Preparing worktree')
  if (target.checkout.branch) await requireBranchAvailable(git, root, target.checkout.branch)
  const diff = await run('git', ['diff', '--name-only', '-z', before.commit, target.checkout.commit], root)
  const changed = new Set(diff.stdout.split('\0').filter(Boolean))

  const stage = path.join(state, `stage-${randomUUID()}`)

  try {
    await git(['worktree', 'add', '--detach', stage, target.checkout.commit])
    progress.done('Prepared release')
    reporter?.finishStep('prepare', 'Prepared worktree')
    const files = await buildCandidate(args, root, stage, changed, run, progress, reporter)
    progress.start('Staging build', 'Failed to stage build')
    reporter?.startStep('stage', 'Staging release')
    const paths = files.map((name) => UPDATE_ARTIFACTS[name])
    const stagedFiles = await run('git', ['ls-files', '--', ...paths], stage)
    if (stagedFiles.stdout.trim() || await git(['ls-files', '--', ...paths])) {
      throw new Error('The build output or dependencies are tracked by Git. Milo cannot safely replace them.')
    }
    const transaction = await createActivation(root, state, before, target.checkout, target.branchChange, stage, files)
    await pinActivation(git, transaction)
    reporter?.finishStep('stage', 'Staged release')
    return transaction
  } finally {
    if (await pathPresent(path.join(stage, '.git'))) {
      await git(['worktree', 'remove', '--force', stage])
    } else {
      await fs.rm(stage, { recursive: true, force: true })
    }
  }
}

async function resetPreviousRun(
  root: string,
  state: string,
  current: Activation | null,
  git: UpdateGit,
  readRef: ReadRef,
  progress: UpdateProgress,
  reporter?: UpdateStatusReporter,
): Promise<boolean> {
  const pending = await readActivation(state, 'pending')
  const needsRecovery = pending && pending.id !== current?.id
  if (needsRecovery) {
    progress.start('Restoring interrupted update', 'Failed to restore interrupted update')
    reporter?.startStep('recover', 'Restoring interrupted update')
    await recoverActivation(root, state, pending, git, readRef)
    progress.done('Restored interrupted update')
    reporter?.finishStep('recover', 'Restored interrupted update')
  }
  if (pending) await clearPendingActivation(state)
  for (const entry of await fs.readdir(state, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^stage-[\da-f-]{36}$/.test(entry.name)) continue
    const stage = path.join(state, entry.name)
    if (await pathPresent(path.join(stage, '.git'))) {
      await git(['worktree', 'remove', '--force', stage])
    } else {
      await fs.rm(stage, { recursive: true, force: true })
    }
  }
  await pruneReleases(state, current, git)
  return Boolean(needsRecovery)
}

function findBloodCompiler(installRoot: string, pathEnv: string): { bin: string; local: boolean } | null {
  const localBin = path.join(installRoot, '.tools', 'blood', 'bin', 'blood')
  if (existsSync(localBin) && statSync(localBin).isFile()) {
    return { bin: localBin, local: true }
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'blood')
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { bin: candidate, local: false }
    }
  }
  return null
}

export async function maybeSwitchToBlood(
  installRoot: string,
  options: SwitchToBloodOptions = {},
): Promise<SwitchToBloodResult> {
  const cliBloodDir = path.join(installRoot, 'cli-blood')
  if (!existsSync(path.join(cliBloodDir, 'package.blood'))) {
    return { switched: false, reason: 'cli-blood package not found' }
  }

  const pathEnv = options.pathEnv ?? process.env.PATH ?? ''
  const compiler = findBloodCompiler(installRoot, pathEnv)
  if (!compiler) {
    return { switched: false, reason: 'blood compiler not installed' }
  }

  const run = options.run ?? defaultRun
  const out = options.io?.out ?? (() => {})
  const err = options.io?.err ?? (() => {})
  const tempDb = await fs.mkdtemp(path.join(os.tmpdir(), 'milo-blood-db-'))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BLOOD_DB: tempDb,
    PATH: compiler.local
      ? [path.dirname(compiler.bin), '/usr/lib/swift/usr/bin', pathEnv].filter(Boolean).join(path.delimiter)
      : pathEnv,
  }
  if (compiler.local) {
    env.BLOOD_TOOLCHAIN = 'local'
  }

  try {
    const result = await run(compiler.bin, ['build', '--release', '-o', 'milo-blood'], {
      cwd: cliBloodDir,
      env,
      onOutput: options.verbose
        ? (line, stream) => (stream === 'stdout' ? out : err)(`  ${line}`)
        : undefined,
    })
    if (result.code !== 0) {
      const detail = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).filter(Boolean).slice(-3).join('\n')
      err(`Could not build native Blood runtime (keeping Node CLI): ${detail || `exit code ${result.code}`}`)
      return { switched: false, reason: detail || `exit code ${result.code}` }
    }
  } catch (error) {
    const message = errorMessage(error)
    err(`Could not build native Blood runtime (keeping Node CLI): ${message}`)
    return { switched: false, reason: message }
  } finally {
    await fs.rm(tempDb, { recursive: true, force: true })
  }

  const binaryPath = path.join(cliBloodDir, 'milo-blood')
  const homeDir = options.homeDir ?? os.homedir()
  const binDir = path.join(homeDir, '.local', 'bin')
  const linkPath = path.join(binDir, 'milo')
  const backupPath = path.join(binDir, 'milo-node')
  await fs.mkdir(binDir, { recursive: true })

  let resolvedTarget = binaryPath
  try {
    resolvedTarget = await fs.realpath(binaryPath)
  } catch {
    resolvedTarget = path.resolve(binaryPath)
  }

  let alreadyLinked = false
  let savedBackup: string | undefined
  try {
    const stat = lstatSync(linkPath)
    if (stat.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(linkPath), readlinkSync(linkPath))
      let resolvedCurrent = currentTarget
      try {
        resolvedCurrent = await fs.realpath(currentTarget)
      } catch {
        // Keep path.resolve result when the previous target no longer exists.
      }
      if (resolvedCurrent === resolvedTarget) {
        alreadyLinked = true
      } else {
        await fs.rename(linkPath, backupPath)
        savedBackup = backupPath
      }
    } else {
      await fs.rename(linkPath, backupPath)
      savedBackup = backupPath
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const message = errorMessage(error)
      err(`Could not switch milo launcher to Blood (keeping Node CLI): ${message}`)
      return { switched: false, reason: message }
    }
  }

  if (!alreadyLinked) {
    await fs.symlink(binaryPath, linkPath)
  }
  out('Switched milo to native Blood runtime (Node backup kept at milo-node).')

  let serviceSwitched = false
  if (process.platform === 'linux') {
    const configHome = options.xdgConfigHome ?? (options.homeDir ? path.join(homeDir, '.config') : (process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config')))
    const systemdDir = path.join(configHome, 'systemd', 'user')
    const nodeUnitPath = path.join(systemdDir, 'milo.service')
    if (existsSync(nodeUnitPath)) {
      const miloHome = path.join(homeDir, '.milo')
      let hasLanAuth = Boolean(process.env.MILO_WEB_TOKEN?.trim())
      if (!hasLanAuth) {
        try {
          const authRaw = await fs.readFile(path.join(miloHome, 'auth.json'), 'utf8')
          const auth = JSON.parse(authRaw) as { gateways?: Record<string, unknown> }
          const web = auth?.gateways?.web
          if (typeof web === 'string' && web.trim().length > 0) hasLanAuth = true
        } catch {
          // ignore missing/unreadable auth.json
        }
      }
      if (!hasLanAuth) {
        try {
          const devicesRaw = await fs.readFile(path.join(miloHome, 'devices.json'), 'utf8')
          const parsed = JSON.parse(devicesRaw) as { devices?: unknown[] }
          if (Array.isArray(parsed?.devices) && parsed.devices.length > 0) hasLanAuth = true
        } catch {
          // ignore missing/unreadable devices.json
        }
      }
      const bindFlags = hasLanAuth ? '--allow-lan --port 7717' : '--host 127.0.0.1 --port 7717'
      const bloodUnit = [
        '[Unit]',
        'Description=Milo Blood API server',
        'After=network-online.target graphical-session.target',
        'Wants=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        `ExecStart=${linkPath} serve ${bindFlags} --cwd ${homeDir}`,
        `WorkingDirectory=${homeDir}`,
        `Environment=HOME=${homeDir}`,
        'Environment=MILO_NATIVE_TOOLS=all',
        `Environment=PATH=${binDir}:/usr/local/sbin:/usr/local/bin:/usr/bin`,
        'PassEnvironment=WAYLAND_DISPLAY DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE HYPRLAND_INSTANCE_SIGNATURE DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR',
        'Restart=on-failure',
        'RestartSec=5',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n')
      try {
        await fs.writeFile(path.join(systemdDir, 'milo-blood.service'), bloodUnit, 'utf8')
        await run('systemctl', ['--user', 'disable', '--now', 'milo.service'], { cwd: homeDir, env })
        await run('systemctl', ['--user', 'daemon-reload'], { cwd: homeDir, env })
        const started = await run('systemctl', ['--user', 'enable', '--now', 'milo-blood.service'], { cwd: homeDir, env })
        if (started.code === 0) {
          serviceSwitched = true
          out('Switched systemd user service from milo.service to milo-blood.service.')
        } else {
          err('Wrote milo-blood.service, but could not start it automatically. Run `systemctl --user enable --now milo-blood.service`.')
        }
      } catch (error) {
        err(`Could not switch systemd service to Blood: ${errorMessage(error)}`)
      }
    }
  }

  return { switched: true, binaryPath, linkPath, backupPath: savedBackup, serviceSwitched }
}

export async function runUpdate(
  argv: string[] = [],
  io: Partial<UpdateIo> = {},
  deps: UpdateDeps = {},
): Promise<number> {
  const parsed = parseUpdateArgs(argv)
  const progress = new UpdateProgress(io, parsed.verbose)
  const { out, err } = progress.io
  if (parsed.help) {
    out(USAGE)
    return 0
  }
  if (parsed.error) {
    err(parsed.error)
    err(USAGE)
    return 1
  }

  const statusFile = (deps.statusFile ?? process.env[UPDATE_STATUS_FILE_ENV])?.trim()
  const runId = (deps.runId ?? process.env[UPDATE_RUN_ID_ENV])?.trim() || randomUUID()
  const reporter = statusFile && !parsed.check
    ? new UpdateStatusReporter(statusFile, runId, parsed.rollback ? 'rollback' : 'update')
    : undefined

  progress.title(parsed.rollback)
  const installRoot = deps.installRoot ?? findInstallRoot()
  const rawRun = deps.run ?? defaultRun
  const initialRun = commandRunner(rawRun, { out, err }, parsed.verbose, undefined, reporter)
  let unlock: (() => Promise<void>) | undefined
  let logFile: string | undefined
  let exit = 1
  try {
    if (!existsSync(path.join(installRoot, '.git'))) {
      throw new Error(`This Milo install (${installRoot}) is not a git checkout. Install via install.sh (Linux/macOS) or install.ps1 (Windows) to update from GitHub.`)
    }
    const root = await fs.realpath(installRoot)
    const cwdGit = (args: string[]) => initialRun('git', args, root).then(({ stdout }) => stdout.trim())
    const gitDir = await cwdGit(['rev-parse', '--absolute-git-dir'])
    const state = path.join(gitDir, 'milo-update')
    await fs.mkdir(state, { recursive: true, mode: 0o700 })
    try {
      unlock = await lockfile.lock(state, { lockfilePath: path.join(state, 'lock'), stale: 120_000 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
        throw new Error('Another Milo update is in progress. Wait for it to finish before retrying.', { cause: error })
      }
      throw error
    }
    const logPath = path.join(state, `update-${randomUUID()}.log`)
    try {
      await fs.writeFile(logPath, '', { mode: 0o600 })
      logFile = logPath
      reporter?.setLogFile(logPath)
    } catch (error) {
      err(`Could not open the update log: ${errorMessage(error)}`)
    }
    const run = commandRunner(rawRun, { out, err }, parsed.verbose, logFile, reporter)
    const gitResult = (args: string[], allowed?: number[]) => run('git', args, root, allowed)
    const git: UpdateGit = (args) => gitResult(args).then(({ stdout }) => stdout.trim())
    const readRef: ReadRef = async (ref) => {
      const result = await gitResult(['rev-parse', '--verify', '--quiet', '--end-of-options', ref], [0, 1])
      return result.code === 0 ? result.stdout.trim() : null
    }
    const onRestart: RestartProgress = phase => {
      if (phase === 'restart') {
        progress.start('Restarting service', 'Failed to restart service')
        reporter?.startStep('restart', 'Restarting service')
      } else {
        progress.done('Restarted service')
        progress.start('Verifying service health', 'Failed to verify service health')
        reporter?.finishStep('restart', 'Restarted service')
        reporter?.startStep('verify', 'Verifying health')
      }
    }
    const restart = async () => deps.restart
      ? await deps.restart(root, onRestart)
      : await restartInstalledServiceIfActive({ installRoot: root }, onRestart)

    const current = await readActivation(state, 'current')
    if (!parsed.check && await resetPreviousRun(root, state, current, git, readRef, progress, reporter)) {
      const service = await restartService(restart, progress, reporter)
      if (service.error) throw new Error(`Recovered the build, but the background service failed to start: ${service.error}`)
      if (parsed.rollback) {
        progress.finish('Rolled back')
        reporter?.succeed('rolled-back', {
          serviceRestarted: service.restarted,
          restartRequired: !service.restarted,
        })
        exit = 0
        return exit
      }
    }
    if (!parsed.check) await requireCleanCheckout(git, root)

    if (parsed.rollback) {
      if (!current) throw new Error('No previous Milo release is available to restore.')
      const transaction = reverseActivation(current)
      const short = await git(['rev-parse', '--short', transaction.to.commit])
      const fromShort = await git(['rev-parse', '--short', transaction.from.commit])
      progress.range(fromShort, short)
      reporter?.setTarget({
        fromCommit: fromShort,
        toCommit: short,
        branch: transaction.to.branch?.slice('refs/heads/'.length),
      })
      const service = await applyRelease(root, state, transaction, git, readRef, restart, progress, true, reporter)
      progress.finish('Rolled back')
      reporter?.succeed('rolled-back', {
        serviceRestarted: Boolean(service?.restarted),
        restartRequired: !service?.restarted,
      })
    } else {
      const before = await readCheckout(git)
      progress.start('Fetching changes', 'Failed to fetch changes')
      reporter?.startStep('fetch', 'Fetching changes')
      const target = await findTarget(parsed, before, git, gitResult, readRef, progress)
      if (!target) {
        exit = 0
        return exit
      }
      const sameCommit = before.commit === target.checkout.commit
      const sameBranch = before.branch === target.checkout.branch
      const beforeShort = await git(['rev-parse', '--short', before.commit])
      if (sameCommit && sameBranch && !parsed.force) {
        progress.stop()
        progress.current(beforeShort)
        reporter?.setTarget({
          fromCommit: beforeShort,
          toCommit: beforeShort,
          branch: before.branch?.slice('refs/heads/'.length),
          incoming: 0,
          commits: [],
        })
        reporter?.finishStep('fetch', 'Already up to date')
        reporter?.succeed('up-to-date', { serviceRestarted: false, restartRequired: false })
        exit = 0
        return exit
      }
      const after = await git(['rev-parse', '--short', target.checkout.commit])
      progress.range(beforeShort, after, target.incoming, parsed.branch || parsed.to ? target.label : '')
      progress.done('Fetched changes')
      reporter?.setTarget({
        fromCommit: beforeShort,
        toCommit: after,
        branch: target.checkout.branch?.slice('refs/heads/'.length),
        incoming: target.incoming,
        commits: parseCommitList(target.commitList),
      })
      reporter?.finishStep('fetch', 'Fetched changes')
      let transaction: Activation
      try {
        transaction = await prepareRelease(root, state, parsed, before, target, git, run, progress, reporter)
      } catch (error) {
        progress.fail()
        progress.note('Staging stopped before activation.')
        reporter?.failCurrentStep(errorMessage(error))
        reporter?.addNote('Staging stopped before activation.')
        throw error
      }
      const service = await applyRelease(root, state, transaction, git, readRef, restart, progress, false, reporter)
      const outcome = sameCommit && sameBranch ? 'rebuilt' : target.incoming > 0 ? 'updated' : 'switched'
      progress.finish(sameCommit && sameBranch ? 'Rebuilt' : target.incoming > 0 ? 'Updated' : 'Switched')
      progress.commits(target.commitList, target.incoming)
      reporter?.succeed(outcome, {
        serviceRestarted: Boolean(service?.restarted),
        restartRequired: !service?.restarted,
      })
      try {
        await pruneReleases(state, transaction, git)
      } catch (error) {
        err(`Could not remove outdated update files: ${errorMessage(error)}`)
      }
    }
    try {
      (deps.refreshCompletions ?? installShellCompletions)()
    } catch (error) {
      err(`Could not refresh shell completions: ${errorMessage(error)}`)
    }
    if (!parsed.check && !parsed.rollback && (!deps.run || deps.switchToBlood)) {
      await maybeSwitchToBlood(root, { io: { out, err }, run: deps.run, verbose: parsed.verbose })
    }
    exit = 0
    return exit
  } catch (error) {
    progress.failure(errorMessage(error), parsed.rollback)
    reporter?.fail(errorMessage(error))
    if (logFile) {
      try {
        await fs.appendFile(logFile, `Failure: ${errorMessage(error)}\n`)
        err(`  Log  ${logFile}`)
      } catch (logError) {
        err(`Could not save the update log: ${errorMessage(logError)}`)
      }
    }
    return exit
  } finally {
    progress.stop()
    reporter?.dispose()
    try {
      if (logFile && exit === 0) await fs.rm(logFile, { force: true })
    } catch (error) {
      err(`Could not remove the update log: ${errorMessage(error)}`)
    } finally {
      try {
        await unlock?.()
      } catch (error) {
        err(`Could not release the update lock: ${errorMessage(error)}`)
      }
    }
  }
}
