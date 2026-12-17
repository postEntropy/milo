import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { findInstallRoot, formatInstallVersion, readInstallVersion } from '../core/version.js'
import { errorMessage } from '../util/errors.js'
import { installShellCompletions } from './completions.js'
import { restartInstalledServiceIfActive } from './service.js'

function shouldColorize(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== 'dumb'
}

export function formatUpdateCommitLine(line: string, color = shouldColorize()): string {
  const trimmed = line.trim()
  if (!color || !trimmed) return `  ${trimmed}`
  const space = trimmed.indexOf(' ')
  if (space === -1) return `  \x1b[33m${trimmed}\x1b[0m`
  const hash = trimmed.slice(0, space)
  const rest = trimmed.slice(space + 1)
  const colon = rest.indexOf(': ')
  if (colon > 0 && colon <= 24 && !rest.slice(0, colon).includes(' ')) {
    const area = rest.slice(0, colon + 1)
    const subject = rest.slice(colon + 1)
    return `  \x1b[33m${hash}\x1b[0m \x1b[36m${area}\x1b[0m${subject}`
  }
  return `  \x1b[33m${hash}\x1b[0m ${rest}`
}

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

export interface UpdateDeps {
  installRoot?: string
  run?: (
    command: string,
    args: string[],
    options: RunCommandOptions,
  ) => Promise<CommandOutcome>
}

const USAGE = [
  'Usage:',
  '  milo update                 Pull the latest commits from GitHub and rebuild',
  '  milo update --check         Check for new commits without modifying anything',
  '  milo update --branch <ref>  Switch to and pull a specific branch',
  '  milo update --to <ref>      Check out and build a specific commit SHA or tag',
  '  milo update --force         Rebuild even when already at the target commit',
  '  milo update --no-web        Skip building the web UI',
].join('\n')

interface ParsedUpdateArgs {
  check: boolean
  force: boolean
  noWeb: boolean
  help: boolean
  branch?: string
  to?: string
  error?: string
}

function parseUpdateArgs(argv: string[]): ParsedUpdateArgs {
  const args = argv[0] === 'update' ? argv.slice(1) : argv
  const parsed: ParsedUpdateArgs = { check: false, force: false, noWeb: false, help: false }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--check') {
      parsed.check = true
    } else if (arg === '--force') {
      parsed.force = true
    } else if (arg === '--no-web') {
      parsed.noWeb = true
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
        error: `Unknown option "${arg}". Valid options: --check, --branch <ref>, --to <ref>, --force, --no-web, --help (-h).`,
      }
    }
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

async function execChecked(
  run: NonNullable<UpdateDeps['run']>,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onOutput?: RunCommandOptions['onOutput'],
): Promise<string> {
  const result = await run(command, args, { cwd, env, onOutput })
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`
    throw new Error(`${command} ${args.join(' ')} failed: ${detail}`)
  }
  return result.stdout.trim()
}

function buildEnv(): NodeJS.ProcessEnv {
  // NODE_ENV=production makes npm ci prune devDependencies (tsup, tsc, vite),
  // breaking the build on VPS setups where NODE_ENV=production is exported globally.
  return {
    ...process.env,
    NODE_ENV: 'development',
  }
}

function backupBuildArtifacts(root: string, rollbackRoot: string): { hasRootDist: boolean; hasWebDist: boolean } {
  const rootDist = path.join(root, 'dist')
  const webDist = path.join(root, 'web', 'dist')
  const hasRootDist = existsSync(rootDist)
  const hasWebDist = existsSync(webDist)
  if (hasRootDist) {
    cpSync(rootDist, path.join(rollbackRoot, 'dist'), { recursive: true })
  }
  if (hasWebDist) {
    cpSync(webDist, path.join(rollbackRoot, 'web-dist'), { recursive: true })
  }
  return { hasRootDist, hasWebDist }
}

function restoreBuildArtifacts(root: string, rollbackRoot: string, saved: { hasRootDist: boolean; hasWebDist: boolean }): void {
  const rootDist = path.join(root, 'dist')
  const webDist = path.join(root, 'web', 'dist')
  if (saved.hasRootDist) {
    rmSync(rootDist, { recursive: true, force: true })
    cpSync(path.join(rollbackRoot, 'dist'), rootDist, { recursive: true })
  }
  if (saved.hasWebDist) {
    rmSync(webDist, { recursive: true, force: true })
    cpSync(path.join(rollbackRoot, 'web-dist'), webDist, { recursive: true })
  }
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

async function listChangedFiles(
  run: NonNullable<UpdateDeps['run']>,
  root: string,
  env: NodeJS.ProcessEnv,
  beforeFull: string,
): Promise<Set<string> | null> {
  if (!beforeFull) return null
  const afterRes = await run('git', ['rev-parse', 'HEAD'], { cwd: root, env })
  if (afterRes.code !== 0) return null
  const afterFull = afterRes.stdout.trim()
  if (!afterFull) return null
  if (beforeFull === afterFull) return new Set()

  const diffRes = await run('git', ['diff', '--name-only', beforeFull, afterFull], { cwd: root, env })
  if (diffRes.code !== 0) return null
  const files = diffRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return new Set(files)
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

/**
 * `milo update`: checks or pulls commits from GitHub and rebuilds the server
 * and web UI in place, with rollback on failure.
 */
export async function runUpdate(
  argv: string[] = [],
  io: Partial<UpdateIo> = {},
  deps: UpdateDeps = {},
): Promise<number> {
  const out = io.out ?? ((line: string) => console.log(line))
  const err = io.err ?? ((line: string) => console.error(line))
  const run = deps.run ?? defaultRun

  const parsed = parseUpdateArgs(argv)
  if (parsed.help) {
    out(USAGE)
    return 0
  }
  if (parsed.error) {
    err(parsed.error)
    err(USAGE)
    return 1
  }

  const root = deps.installRoot ?? findInstallRoot()
  const env = buildEnv()
  const streamBuild: RunCommandOptions['onOutput'] = (line, stream) => {
    if (stream === 'stderr') err(`  ${line}`)
    else out(`  ${line}`)
  }

  let rollbackRoot: string | undefined

  try {
    if (!existsSync(path.join(root, '.git'))) {
      err(`This Milo install (${root}) is not a git checkout. Install via install.sh (Linux/macOS) or install.ps1 (Windows) to update from GitHub.`)
      return 1
    }

    const inside = await execChecked(run, 'git', ['rev-parse', '--is-inside-work-tree'], root, env)
    if (inside !== 'true') {
      err(`This Milo install (${root}) is not a git checkout.`)
      return 1
    }

    const dirty = await execChecked(run, 'git', ['status', '--porcelain'], root, env)
    if (dirty.length > 0 && !parsed.check) {
      err(`Working tree in ${root} has uncommitted changes. Commit or stash them before updating.`)
      return 1
    }

    const currentBranch = await execChecked(run, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'], root, env)
    const beforeCommit = await execChecked(run, 'git', ['rev-parse', '--short', 'HEAD'], root, env)
    const beforeFull = await execChecked(run, 'git', ['rev-parse', 'HEAD'], root, env)

    let targetBranch: string | undefined
    let behind = 0
    let logOut = ''
    let targetCommit: string | undefined

    if (parsed.to) {
      out(`Fetching origin refs for ${parsed.to}…`)
      await execChecked(run, 'git', ['fetch', 'origin', '--tags'], root, env)
      // Best-effort direct ref fetch in case `--to` names an un-fetched branch or SHA.
      await run('git', ['fetch', 'origin', parsed.to], { cwd: root, env })

      targetCommit = await execChecked(run, 'git', ['rev-parse', '--verify', `${parsed.to}^{commit}`], root, env)
      const targetShort = await execChecked(run, 'git', ['rev-parse', '--short', targetCommit], root, env)

      if (parsed.check) {
        if (beforeFull === targetCommit) {
          out(`Already at ${targetShort} (${parsed.to}).`)
        } else {
          out(`Target ${parsed.to} resolves to ${targetShort} (current: ${beforeCommit}).`)
        }
        return 0
      }

      if (beforeFull === targetCommit && !parsed.force) {
        const info = readInstallVersion(root)
        out(`Already at ${formatInstallVersion(info)}.`)
        return 0
      }
    } else {
      targetBranch = parsed.branch ?? (currentBranch !== 'HEAD' ? currentBranch : undefined)
      if (!targetBranch) {
        err('Detached HEAD: specify which branch or commit to use with `milo update --branch <ref>` or `--to <ref>`.')
        return 1
      }

      out(`Fetching origin/${targetBranch}…`)
      await execChecked(run, 'git', ['fetch', 'origin', targetBranch, '--tags'], root, env)

      const remoteRef = `origin/${targetBranch}`
      const behindRaw = await execChecked(run, 'git', ['rev-list', '--count', `HEAD..${remoteRef}`], root, env)
      behind = Number(behindRaw) || 0
      logOut = behind > 0
        ? await execChecked(run, 'git', ['log', '--oneline', '-n', '20', `HEAD..${remoteRef}`], root, env)
        : ''

      if (parsed.check) {
        if (behind === 0 && currentBranch === targetBranch) {
          out(`Up to date (${beforeCommit} on ${targetBranch}).`)
        } else {
          out(`Update available: ${behind} new commit(s) on ${remoteRef} (current: ${beforeCommit} on ${currentBranch}).`)
          if (logOut) {
            for (const line of logOut.split('\n')) out(formatUpdateCommitLine(line))
          }
        }
        return 0
      }

      const switchingBranch = currentBranch !== targetBranch
      if (behind === 0 && !switchingBranch && !parsed.force) {
        const info = readInstallVersion(root)
        out(`Already up to date (${formatInstallVersion(info)}).`)
        return 0
      }

      if (behind > 0) {
        out(`Found ${behind} new commit${behind === 1 ? '' : 's'} on ${remoteRef}.`)
      }
    }

    rollbackRoot = mkdtempSync(path.join(os.tmpdir(), 'milo-update-rollback-'))
    const savedArtifacts = backupBuildArtifacts(root, rollbackRoot)
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const hasRootLock = existsSync(path.join(root, 'package-lock.json'))
    const hasWebLock = existsSync(path.join(root, 'web', 'package-lock.json'))
    const webDir = path.join(root, 'web')
    let rootDepsTouched = false
    let webDepsTouched = false

    try {
      if (parsed.to && targetCommit) {
        if (beforeFull !== targetCommit) {
          await execChecked(run, 'git', ['checkout', '--detach', targetCommit], root, env)
        }
      } else if (targetBranch) {
        const remoteRef = `origin/${targetBranch}`
        const switchingBranch = currentBranch !== targetBranch
        if (switchingBranch) {
          const localExists = await run('git', ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`], { cwd: root, env })
          if (localExists.code === 0) {
            await execChecked(run, 'git', ['checkout', targetBranch], root, env)
          } else {
            await execChecked(run, 'git', ['checkout', '-B', targetBranch, remoteRef], root, env)
          }
        }

        if (behind > 0 || switchingBranch) {
          await execChecked(run, 'git', ['pull', '--ff-only', 'origin', targetBranch], root, env)
        }
      }

      const changedFiles = await listChangedFiles(run, root, env, beforeFull)
      const rootDepsPresent = existsSync(path.join(root, 'node_modules'))
      const needRootDeps = parsed.force
        || !rootDepsPresent
        || changedFiles === null
        || changedFiles.has('package-lock.json')
        || changedFiles.has('package.json')

      if (needRootDeps) {
        out('Installing dependencies and building Milo…')
        rootDepsTouched = true
        await execChecked(run, npmCmd, [hasRootLock ? 'ci' : 'install', '--include=dev'], root, env, streamBuild)
      } else {
        out('Building Milo (dependencies unchanged)…')
      }
      await execChecked(run, npmCmd, ['run', 'build'], root, env, streamBuild)

      const webChanged = changedFiles === null || hasWebRelevantChanges(root, changedFiles)
      if (parsed.noWeb) {
        out(
          webChanged
            ? 'Skipped web UI build (--no-web; web files changed — run `milo update --force` to rebuild later).'
            : 'Skipped web UI build (--no-web).',
        )
      } else {
        const webDistBuilt = existsSync(path.join(webDir, 'dist', 'index.html'))
        const needWebBuild = parsed.force || !webDistBuilt || webChanged
        if (!needWebBuild) {
          out('Skipped web UI build (no web or shared UI changes).')
        } else {
          const webDepsPresent = existsSync(path.join(webDir, 'node_modules'))
          const needWebDeps = parsed.force
            || !webDepsPresent
            || changedFiles === null
            || changedFiles.has('web/package-lock.json')
            || changedFiles.has('web/package.json')
          if (needWebDeps) {
            out('Installing web UI dependencies and building web UI…')
            webDepsTouched = true
            await execChecked(run, npmCmd, [hasWebLock ? 'ci' : 'install', '--include=dev'], webDir, env, streamBuild)
          } else {
            out('Building web UI (dependencies unchanged)…')
          }
          await execChecked(run, npmCmd, ['run', 'build'], webDir, env, streamBuild)
        }
      }
    } catch (buildError) {
      let depsRestored = true
      try {
        if (currentBranch !== 'HEAD') {
          await run('git', ['checkout', currentBranch], { cwd: root, env })
          await run('git', ['reset', '--hard', beforeFull], { cwd: root, env })
        } else {
          await run('git', ['checkout', '--detach', beforeFull], { cwd: root, env })
        }
        restoreBuildArtifacts(root, rollbackRoot, savedArtifacts)
        if (rootDepsTouched) {
          const res = await run(npmCmd, [hasRootLock ? 'ci' : 'install', '--prefer-offline', '--include=dev'], { cwd: root, env })
          if (res.code !== 0) depsRestored = false
        }
        if (webDepsTouched) {
          const res = await run(npmCmd, [hasWebLock ? 'ci' : 'install', '--prefer-offline', '--include=dev'], { cwd: webDir, env })
          if (res.code !== 0) depsRestored = false
        }
      } catch {
        depsRestored = false
      }
      const depsNote = (rootDepsTouched || webDepsTouched) && !depsRestored
        ? ' Run `milo update --force` to resync dependencies.'
        : ''
      err(`${errorMessage(buildError)}\nUpdate failed; restored git state (${beforeCommit}) and previous build.${depsNote}`)
      return 1
    }

    const afterCommit = await execChecked(run, 'git', ['rev-parse', '--short', 'HEAD'], root, env)
    const refLabel = parsed.to ? ` (${parsed.to})` : ` on ${targetBranch}`

    const color = shouldColorize()
    if (beforeCommit === afterCommit) {
      out(color ? `\x1b[32mRebuilt\x1b[0m \x1b[1m${afterCommit}\x1b[0m${refLabel}.` : `Rebuilt ${afterCommit}${refLabel}.`)
    } else if (!parsed.to && behind > 0) {
      out(
        color
          ? `\x1b[32m\x1b[1mUpdated\x1b[0m \x1b[2m${beforeCommit}\x1b[0m -> \x1b[32m\x1b[1m${afterCommit}\x1b[0m${refLabel} \x1b[2m(${behind} commit(s))\x1b[0m.`
          : `Updated ${beforeCommit} -> ${afterCommit}${refLabel} (${behind} commit(s)).`,
      )
      if (logOut) {
        for (const line of logOut.split('\n')) out(formatUpdateCommitLine(line, color))
      }
    } else {
      out(`Switched ${beforeCommit} -> ${afterCommit}${refLabel}.`)
    }
    installShellCompletions()
    const service = await restartInstalledServiceIfActive()
    if (service.restarted) {
      out(color ? '\x1b[32mRestarted the Milo background service.\x1b[0m' : 'Restarted the Milo background service.')
    } else if (service.error) {
      err(`Updated build, but failed to restart the background service: ${service.error}`)
    } else if (service.installed) {
      out('Milo background service is installed but stopped; start it with `milo service start`.')
    } else {
      out('If `milo serve` is running, restart it to load the new build.')
    }
    return 0
  } catch (error) {
    err(errorMessage(error))
    return 1
  } finally {
    if (rollbackRoot) {
      rmSync(rollbackRoot, { recursive: true, force: true })
    }
  }
}
