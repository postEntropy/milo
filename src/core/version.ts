import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface InstallVersionInfo {
  version: string
  installRoot: string
  isGitRepo: boolean
  commit?: string
  fullCommit?: string
  branch?: string
  commitDate?: string
  dirty?: boolean
}

/**
 * Finds the Milo installation root by walking up from `fromDir` until
 * `package.json` for `milo` is found.
 */
export function findInstallRoot(fromDir = path.dirname(fileURLToPath(import.meta.url))): string {
  let current = path.resolve(fromDir)
  for (let depth = 0; depth < 8; depth += 1) {
    const pkgPath = path.join(current, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }
        if (parsed.name === 'milo') return current
      } catch {
        // Keep walking if a stray package.json could not be parsed.
      }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.resolve(fromDir, '../..')
}

function readPackageVersion(root: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function runGit(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
      windowsHide: true,
    }).trim()
  } catch {
    return null
  }
}

async function runGitAsync(root: string, args: string[]): Promise<string | null> {
  try {
    const result = await execFileAsync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    })
    return result.stdout.trim()
  } catch {
    return null
  }
}

const HEAD_FORMAT_ARGS = ['show', '-s', '--format=%h%x00%H%x00%cI', 'HEAD']
const STATUS_BRANCH_ARGS = ['status', '--porcelain=v2', '--branch']

function parseHeadInfo(raw: string | null): { commit: string; fullCommit?: string; commitDate?: string } | null {
  if (!raw) return null
  const [commit, fullCommit, commitDate] = raw.split('\0')
  if (!commit) return null
  return {
    commit,
    fullCommit: fullCommit || undefined,
    commitDate: commitDate || undefined,
  }
}

function parseStatusBranch(raw: string | null): { branch?: string; fullCommit?: string; dirty?: boolean } {
  if (raw === null) return {}
  let branch: string | undefined
  let fullCommit: string | undefined
  let dirty = false
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('# branch.oid ')) {
      const value = line.slice('# branch.oid '.length).trim()
      if (value && value !== '(initial)') fullCommit = value
    } else if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim()
      branch = value === '(detached)' ? 'HEAD' : value || undefined
    } else if (!line.startsWith('#')) {
      dirty = true
    }
  }
  return { branch, fullCommit, dirty }
}

function buildInstallVersionInfo(
  installRoot: string,
  version: string,
  headRaw: string | null,
  statusRaw: string | null,
  fallbackBranch?: string,
): InstallVersionInfo {
  const head = parseHeadInfo(headRaw)
  if (!head) {
    return { version, installRoot, isGitRepo: false }
  }
  const status = parseStatusBranch(statusRaw)
  return {
    version,
    installRoot,
    isGitRepo: true,
    commit: head.commit,
    fullCommit: head.fullCommit ?? status.fullCommit,
    branch: status.branch ?? fallbackBranch,
    commitDate: head.commitDate,
    dirty: status.dirty,
  }
}

/**
 * Reads the package version and, when running from a git checkout, the
 * checked-out commit hash, branch, commit date, and working tree status.
 */
export function readInstallVersion(installRoot = findInstallRoot()): InstallVersionInfo {
  const version = readPackageVersion(installRoot)
  if (!existsSync(path.join(installRoot, '.git'))) {
    return { version, installRoot, isGitRepo: false }
  }
  const headRaw = runGit(installRoot, HEAD_FORMAT_ARGS)
  if (!headRaw) {
    return { version, installRoot, isGitRepo: false }
  }
  const statusRaw = runGit(installRoot, STATUS_BRANCH_ARGS)
  const fallbackBranch = statusRaw === null
    ? (runGit(installRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? undefined)
    : undefined
  return buildInstallVersionInfo(installRoot, version, headRaw, statusRaw, fallbackBranch)
}

/**
 * Async variant of `readInstallVersion` for server request handlers so
 * checking install metadata never blocks the event loop.
 */
export async function readInstallVersionAsync(installRoot = findInstallRoot()): Promise<InstallVersionInfo> {
  const version = readPackageVersion(installRoot)
  if (!existsSync(path.join(installRoot, '.git'))) {
    return { version, installRoot, isGitRepo: false }
  }
  const [headRaw, statusRaw] = await Promise.all([
    runGitAsync(installRoot, HEAD_FORMAT_ARGS),
    runGitAsync(installRoot, STATUS_BRANCH_ARGS),
  ])
  if (!headRaw) {
    return { version, installRoot, isGitRepo: false }
  }
  const fallbackBranch = statusRaw === null
    ? ((await runGitAsync(installRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])) ?? undefined)
    : undefined
  return buildInstallVersionInfo(installRoot, version, headRaw, statusRaw, fallbackBranch)
}

/** Formats install version info into one concise human-readable line. */
export function formatInstallVersion(info: InstallVersionInfo): string {
  if (!info.commit) return info.version
  const details = [
    info.commit,
    info.branch && info.branch !== 'HEAD' ? info.branch : null,
    info.commitDate ? info.commitDate.slice(0, 10) : null,
    info.dirty ? 'modified' : null,
  ].filter((part): part is string => Boolean(part))
  return `${info.version} (${details.join(' · ')})`
}
