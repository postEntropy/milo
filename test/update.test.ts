import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { maybeSwitchToBlood, runUpdate, type UpdateDeps } from '../src/bin/update.js'

describe('milo update', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function temp(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-update-test-'))
    dirs.push(dir)
    return dir
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }

  function write(root: string, file: string, content: string): void {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  function read(root: string, file: string): string {
    return readFileSync(path.join(root, file), 'utf8')
  }

  function fixture() {
    const parent = temp()
    const origin = path.join(parent, 'origin')
    const root = path.join(parent, 'install')
    mkdirSync(origin)
    git(origin, 'init', '-b', 'main')
    git(origin, 'config', 'user.email', 'test@example.com')
    git(origin, 'config', 'user.name', 'Milo Tests')
    write(origin, '.gitignore', 'dist\nnode_modules\n.env\n')
    write(origin, 'package.json', '{"name":"milo"}')
    write(origin, 'package-lock.json', '{}')
    write(origin, 'web/package.json', '{"name":"milo-web"}')
    write(origin, 'web/package-lock.json', '{}')
    write(origin, 'web/src/App.tsx', "import { shared } from '../../src/shared.js'\nexport { shared }")
    write(origin, 'src/shared.ts', 'export const shared = 1')
    write(origin, 'src/server.ts', 'export const server = 1')
    git(origin, 'add', '.')
    git(origin, 'commit', '-m', 'initial')
    const before = git(origin, 'rev-parse', 'HEAD')
    git(parent, 'clone', origin, root)
    write(root, 'node_modules/marker', 'old-cli-deps')
    write(root, 'web/node_modules/marker', 'old-web-deps')
    write(root, 'dist/bin/cli.js', 'old-cli')
    write(root, 'web/dist/index.html', 'old-web')
    write(root, '.env', 'A=unchanged')
    const next = (files: Record<string, string>, message = 'release: prepare candidate') => {
      for (const [file, data] of Object.entries(files)) write(origin, file, data)
      git(origin, 'add', '.')
      git(origin, 'commit', '-m', message)
      return git(origin, 'rev-parse', 'HEAD')
    }
    return { root, origin, before, next }
  }

  function updater(root: string, options: {
    failBuild?: 'cli' | 'web'
    restart?: UpdateDeps['restart']
    onBuild?: () => void | Promise<void>
  } = {}) {
    const out: string[] = []
    const err: string[] = []
    const npm: Array<{ directory: string; args: string[] }> = []
    const commands: string[][] = []
    const deps: UpdateDeps = {
      installRoot: root,
      refreshCompletions: () => {},
      restart: options.restart ?? (() => ({ installed: false, restarted: false })),
      run: async (command, args, runOptions) => {
        const { cwd, env, onOutput } = runOptions
        commands.push([command, ...args])
        if (command === 'git' || command === process.execPath) {
          try {
            const stdout = execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
            for (const line of stdout.trim().split('\n').filter(Boolean)) onOutput?.(line, 'stdout')
            return { code: 0, stdout, stderr: '' }
          } catch (error) {
            const result = error as { status?: number; stdout?: string; stderr?: string }
            return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr || String(error) }
          }
        }
        expect(command).toMatch(/^npm(?:\.cmd)?$/)
        expect(env.NODE_ENV).toBe('development')
        expect(path.relative(root, cwd)).toMatch(/milo-update[\\/]stage-/)
        expect(existsSync(path.join(cwd, '.env'))).toBe(false)
        const web = path.basename(cwd) === 'web'
        npm.push({ directory: web ? 'web' : 'cli', args })
        if (args[0] === 'run') {
          await options.onBuild?.()
          const log = web ? 'vite: building web' : 'tsup: building CLI'
          onOutput?.(log, 'stdout')
          if (options.failBuild === (web ? 'web' : 'cli')) {
            return { code: 1, stdout: log, stderr: 'build process ran out of memory' }
          }
          expect(existsSync(path.join(cwd, 'node_modules', 'marker'))).toBe(true)
          if (web) write(cwd, 'dist/index.html', 'new-web')
          else write(cwd, 'dist/bin/cli.js', 'console.log("new-cli")')
          return { code: 0, stdout: log, stderr: '' }
        }
        write(cwd, 'node_modules/marker', web ? 'new-web-deps' : 'new-cli-deps')
        return { code: 0, stdout: '', stderr: '' }
      },
    }
    return {
      run: (...args: string[]) => runUpdate(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, deps),
      out, err, npm, commands,
    }
  }

  it('shows only the title and current revision when already up to date', async () => {
    const { root } = fixture()
    for (const args of [[], ['--check']]) {
      const update = updater(root)
      expect(await update.run(...args)).toBe(0)
      expect(update.out.join('\n')).toBe(`  Milo update\n\n  ✓ Already up to date  ·  ${git(root, 'rev-parse', '--short', 'HEAD')}`)
      expect(update.npm).toEqual([])
    }
  })

  it('reports failed service verification and a failed retry without claiming readiness', async () => {
    const { root, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    const update = updater(root, {
      restart: (_, phase) => {
        phase('restart')
        phase('verify')
        return { installed: true, restarted: false, error: 'no startup message' }
      },
    })
    expect(await update.run()).toBe(1)
    const output = update.out.join('\n')
    expect(output.match(/✗ Failed to verify service health/g)).toHaveLength(2)
    expect(output).not.toMatch(/Still running|Verified service health|Updated in/)
    expect(update.err.join('\n')).toContain('background service did not restart')
  })

  it('refuses a non-Git install and reports valid options', async () => {
    const update = updater(temp())
    expect(await update.run()).toBe(1)
    expect(update.err.join('\n')).toContain('not a git checkout')
    expect(await update.run('--banana')).toBe(1)
    expect(update.err.join('\n')).toContain('--rollback, --verbose')
    expect(await update.run('--branch', 'main', '--to', 'abc1234')).toBe(1)
    expect(update.err.join('\n')).toContain('Use either --branch or --to')
  })

  it('lists incoming commits without changing the active checkout or build', async () => {
    const { root, before, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' }, 'server: update the gateway')
    next({ 'src/server.ts': 'export const server = 3' }, 'server: fix an edge case')
    write(root, 'local.txt', 'keep')
    const update = updater(root)
    expect(await update.run('--check')).toBe(0)
    expect(update.out.join('\n')).toContain('2 commits')
    expect(update.out.join('\n')).toContain('server: fix an edge case')
    expect(update.npm).toEqual([])
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
    expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
    expect(read(root, 'local.txt')).toBe('keep')
  })

  it('keeps the working CLI if the previous checkout had no build', async () => {
    const { root, next } = fixture()
    rmSync(path.join(root, 'dist'), { recursive: true })
    const after = next({ 'src/server.ts': 'export const server = 2' })
    const update = updater(root)
    expect(await update.run()).toBe(0)
    expect(await update.run('--rollback')).toBe(1)
    expect(update.err.join('\n')).toContain('no complete CLI build')
    expect(update.out.join('\n')).toContain('✗ Failed to restore previous release')
    expect(update.out.join('\n')).not.toContain('Rolled back in')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(after)
    expect(read(root, 'dist/bin/cli.js')).toContain('new-cli')
  })

  it('keeps the active release intact during staging and rolls back both builds and dependencies later', async () => {
    const { root, before, next } = fixture()
    const after = next({ 'package-lock.json': '{"new":true}', 'web/package-lock.json': '{"new":true}' })
    const update = updater(root, {
      onBuild: () => {
        expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
        expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
        expect(read(root, 'node_modules/marker')).toBe('old-cli-deps')
        expect(read(root, 'web/node_modules/marker')).toBe('old-web-deps')
      },
    })
    expect(await update.run()).toBe(0)
    expect(update.err).toEqual([])
    expect(update.out.join('\n')).not.toContain('tsup: building CLI')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(after)
    expect(git(root, 'branch', '--show-current')).toBe('main')
    expect(read(root, 'node_modules/marker')).toBe('new-cli-deps')
    expect(read(root, 'web/node_modules/marker')).toBe('new-web-deps')
    expect(read(root, 'web/dist/index.html')).toBe('new-web')
    expect(update.npm.map(({ directory, args }) => [directory, args[0]])).toEqual([
      ['cli', 'ci'], ['cli', 'run'], ['web', 'ci'], ['web', 'run'],
    ])

    expect(update.out.join('\n')).toMatch(/✓ Fetched changes.*\n.*✓ Prepared release.*\n.*✓ Installed dependencies/)
    expect(update.out.join('\n')).toMatch(/✓ Built web UI.*\n.*✓ Activated release/)
    expect(update.out.join('\n')).toMatch(/Updated in \d+\.\ds/)
    const rollback = updater(root, {
      restart: (_, phase) => {
        phase('restart')
        phase('verify')
        return { installed: true, restarted: true }
      },
    })
    expect(await rollback.run('--rollback')).toBe(0)
    expect(rollback.out.join('\n')).toMatch(/Milo rollback.*?✓ Restored previous release.*?✓ Restarted service.*?✓ Verified service health.*?Rolled back in/s)
    expect(rollback.err).toEqual([])
    expect(rollback.npm).toEqual([])
    expect(git(root, 'rev-parse', 'refs/heads/main')).toBe(before)
    expect(git(root, 'branch', '--show-current')).toBe('main')
    expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
    expect(read(root, 'web/dist/index.html')).toBe('old-web')
    expect(read(root, 'node_modules/marker')).toBe('old-cli-deps')
    expect(read(root, 'web/node_modules/marker')).toBe('old-web-deps')
    expect(read(root, '.env')).toBe('A=unchanged')
    expect(git(root, 'status', '--porcelain')).toBe('')
  })

  it('keeps the live build intact and saves build logs when staging fails', async () => {
    const { root, before, next } = fixture()
    next({ 'package-lock.json': '{"new":true}', 'web/package-lock.json': '{"new":true}' })
    const update = updater(root, { failBuild: 'web' })
    expect(await update.run()).toBe(1)
    expect(update.err.join('\n')).toContain('build process ran out of memory')
    expect(update.out.join('\n')).toContain('✗ Failed to build web UI')
    expect(update.out.join('\n')).not.toMatch(/✓ Built web UI|Restored previous|Still running/)
    const log = update.err.find((line) => line.startsWith('  Log  '))?.slice('  Log  '.length)
    expect(log).toBeTruthy()
    expect(readFileSync(log!, 'utf8')).toContain('tsup: building CLI')
    expect(readFileSync(log!, 'utf8')).toContain('build process ran out of memory')
    expect(read(root, 'node_modules/marker')).toBe('old-cli-deps')
    expect(read(root, 'web/node_modules/marker')).toBe('old-web-deps')
    expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
    expect(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  })

  it('restarts the previous installation when the candidate fails service verification', async () => {
    const { root, before, next } = fixture()
    const after = next({ 'package-lock.json': '{"new":true}' })
    const retry = vi.fn(async () => {
      expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
      expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
      expect(read(root, 'node_modules/marker')).toBe('old-cli-deps')
      return { installed: true, restarted: true }
    })
    const restart = vi.fn(() => {
      expect(git(root, 'rev-parse', 'HEAD')).toBe(after)
      expect(read(root, 'node_modules/marker')).toBe('new-cli-deps')
      return { installed: true, restarted: false, error: 'service exited', retry }
    })
    const update = updater(root, { restart })
    expect(await update.run()).toBe(1)
    expect(update.err.join('\n')).toContain('service exited')
    expect(restart).toHaveBeenCalledOnce()
    expect(retry).toHaveBeenCalledOnce()
    expect(update.out.join('\n')).toContain(`Still running ${before.slice(0, 7)}`)
    expect(update.out.join('\n')).toContain('Restored previous installation')
    expect(git(root, 'rev-parse', 'refs/heads/main')).toBe(before)
    expect(git(root, 'branch', '--show-current')).toBe('main')
    expect(update.commands.some((args) => args.includes('--hard'))).toBe(false)
  })

  it('keeps the recovery journal and reports a failed restore when a saved artifact is missing', async () => {
    const { root, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    const state = path.join(root, '.git', 'milo-update')
    const pending = path.join(state, 'pending.json')
    const update = updater(root, {
      restart: () => {
        const { release } = JSON.parse(readFileSync(pending, 'utf8')) as { release: string }
        renameSync(path.join(state, release, 'previous', 'cli'), path.join(state, 'missing-cli'))
        return { installed: true, restarted: false, error: 'service exited' }
      },
    })
    expect(await update.run()).toBe(1)
    expect(existsSync(pending)).toBe(true)
    expect(update.out.join('\n')).toContain('✗ Failed to restore previous installation')
    expect(update.out.join('\n')).not.toMatch(/✓ Restored|Still running|Verified service health/)
    expect(update.err.join('\n')).toContain('milo update --rollback')
  })

  it('skips the web build on server-only changes and displays command output in verbose mode', async () => {
    const { root, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    const update = updater(root)
    expect(await update.run('--verbose')).toBe(0)
    expect(update.npm.map(({ directory, args }) => [directory, args[0]])).toEqual([['cli', 'run']])
    expect(update.out.join('\n')).toContain('tsup: building CLI')
    expect(update.out.join('\n')).toContain('Skipped web UI build (no web or shared UI changes)')
    expect(read(root, 'web/dist/index.html')).toBe('old-web')
  })

  it('rebuilds the web UI on shared source changes and preserves its installed dependencies', async () => {
    const { root, next } = fixture()
    next({ 'src/shared.ts': 'export const shared = 2' })
    const update = updater(root)
    expect(await update.run()).toBe(0)
    expect(update.npm.map(({ directory, args }) => [directory, args[0]])).toEqual([['cli', 'run'], ['web', 'run']])
    expect(read(root, 'web/dist/index.html')).toBe('new-web')
    expect(read(root, 'web/node_modules/marker')).toBe('old-web-deps')
  })

  it('preserves the web output and dependencies with --no-web and rebuilds both targets with --force', async () => {
    const { root, next } = fixture()
    next({ 'web/package-lock.json': '{"new":true}' })
    const skip = updater(root)
    expect(await skip.run('--no-web')).toBe(0)
    expect(skip.npm.map(({ directory, args }) => [directory, args[0]])).toEqual([['cli', 'run']])
    expect(skip.out.join('\n')).toContain('Skipped web UI build (--no-web; web files changed')
    expect(read(root, 'web/dist/index.html')).toBe('old-web')
    expect(read(root, 'web/node_modules/marker')).toBe('old-web-deps')

    const rebuild = updater(root)
    expect(await rebuild.run('--force')).toBe(0)
    expect(rebuild.npm.map(({ directory, args }) => [directory, args[0]])).toEqual([
      ['cli', 'ci'], ['cli', 'run'], ['web', 'ci'], ['web', 'run'],
    ])
  })

  it('switches branches with no incoming commits and restores the original branch on rollback', async () => {
    const { root, origin, before } = fixture()
    git(origin, 'branch', 'stable')
    const update = updater(root)
    expect(await update.run('--branch', 'stable')).toBe(0)
    expect(update.out.join('\n')).toContain('Switched')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
    expect(git(root, 'branch', '--show-current')).toBe('stable')
    expect(await updater(root).run('--rollback')).toBe(0)
    expect(git(root, 'branch', '--show-current')).toBe('main')
    expect(git(root, 'branch', '--list', 'stable')).toBe('')
  })

  it('builds a specific tag from a detached checkout and restores the prior branch on rollback', async () => {
    const { root, origin, before, next } = fixture()
    const after = next({ 'src/server.ts': 'export const server = 2' })
    git(origin, 'tag', 'v1')
    const update = updater(root)
    expect(await update.run('--to', 'v1')).toBe(0)
    expect(git(root, 'rev-parse', 'HEAD')).toBe(after)
    expect(git(root, 'branch', '--show-current')).toBe('')
    expect(git(root, 'rev-parse', 'refs/heads/main')).toBe(before)
    expect(await updater(root).run('--rollback')).toBe(0)
    expect(git(root, 'branch', '--show-current')).toBe('main')
  })

  it('rejects concurrent updates while a candidate is building', async () => {
    const { root, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    let entered!: () => void
    const building = new Promise<void>((resolve) => { entered = resolve })
    let finish!: () => void
    const pause = new Promise<void>((resolve) => { finish = resolve })
    const update = updater(root, { onBuild: () => { entered(); return pause } })
    const first = update.run()
    await building
    try {
      const second = updater(root)
      expect(await second.run()).toBe(1)
      expect(second.err.join('\n')).toContain('Another Milo update is in progress')
    } finally {
      finish()
      expect(await first).toBe(0)
    }
  })

  it('preserves edits made while the candidate builds', async () => {
    const { root, before, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    const update = updater(root, { onBuild: () => write(root, 'src/server.ts', '// local edits') })
    expect(await update.run()).toBe(1)
    expect(update.err.join('\n')).toContain('uncommitted changes')
    expect(read(root, 'src/server.ts')).toBe('// local edits')
    expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
  })

  it('recovers the previous release after interruption between artifact renames', async () => {
    const { root, before, next } = fixture()
    next({ 'package-lock.json': '{"new":true}' })
    const update = updater(root)
    expect(await update.run()).toBe(0)
    const state = path.join(root, '.git', 'milo-update')
    const current = path.join(state, 'current.json')
    const saved = JSON.parse(readFileSync(current, 'utf8')) as { release: string }
    // Leave the journal and files as they would be after moving the old dist out,
    // with the candidate dist still waiting in the staging slot.
    renameSync(current, path.join(state, 'pending.json'))
    renameSync(path.join(root, 'dist'), path.join(state, saved.release, 'candidate', 'cli'))

    const recovery = updater(root)
    expect(await recovery.run('--rollback')).toBe(0)
    expect(recovery.err).toEqual([])
    expect(recovery.out.join('\n')).toContain('Restored interrupted update')
    expect(recovery.npm).toEqual([])
    expect(git(root, 'rev-parse', 'HEAD')).toBe(before)
    expect(read(root, 'dist/bin/cli.js')).toBe('old-cli')
    expect(read(root, 'node_modules/marker')).toBe('old-cli-deps')
  })

  it('refuses to overwrite a branch with diverging local history', async () => {
    const { root, next } = fixture()
    next({ 'src/server.ts': 'export const server = 2' })
    git(root, 'config', 'user.email', 'test@example.com')
    git(root, 'config', 'user.name', 'Milo Tests')
    write(root, 'local.txt', 'local commit')
    git(root, 'add', 'local.txt')
    git(root, 'commit', '-m', 'local history')
    const head = git(root, 'rev-parse', 'HEAD')
    const update = updater(root)
    expect(await update.run()).toBe(1)
    expect(update.err.join('\n')).toContain('have diverged')
    expect(update.npm).toEqual([])
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head)
    expect(read(root, 'local.txt')).toBe('local commit')
  })

  it('builds milo-blood and switches the launcher while preserving milo-node', async () => {
    const root = temp()
    const home = temp()
    const out: string[] = []
    const err: string[] = []
    write(root, 'cli-blood/package.blood', 'Package { name: "milo_blood" }\n')
    const stubBlood = path.join(root, '.tools', 'blood', 'bin', 'blood')
    write(root, '.tools/blood/bin/blood', '#!/usr/bin/env sh\necho "db=$BLOOD_DB toolchain=$BLOOD_TOOLCHAIN" > "$BLOOD_DB/seen.txt"\ncp "$0" milo-blood\n')
    chmodSync(stubBlood, 0o755)
    const nodeLauncher = path.join(home, '.local', 'bin', 'milo')
    write(home, '.local/bin/milo', '#!/usr/bin/env sh\necho node\n')
    chmodSync(nodeLauncher, 0o755)

    let seenDb: string | undefined
    const result = await maybeSwitchToBlood(root, {
      homeDir: home,
      pathEnv: '',
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      run: async (command, args, runOptions) => {
        expect(command).toBe(stubBlood)
        expect(args).toEqual(['build', '--release', '-o', 'milo-blood'])
        expect(runOptions.env.BLOOD_TOOLCHAIN).toBe('local')
        expect(runOptions.env.BLOOD_DB).toBeTruthy()
        seenDb = runOptions.env.BLOOD_DB
        expect(existsSync(seenDb!)).toBe(true)
        write(runOptions.cwd, 'milo-blood', 'binary')
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    expect(result.switched).toBe(true)
    expect(err).toEqual([])
    expect(out).toContain('Switched milo to native Blood runtime (Node backup kept at milo-node).')
    expect(existsSync(seenDb!)).toBe(false)
    expect(read(home, '.local/bin/milo-node')).toContain('echo node')
    expect(lstatSync(nodeLauncher).isSymbolicLink()).toBe(true)
    expect(readlinkSync(nodeLauncher)).toBe(path.join(root, 'cli-blood', 'milo-blood'))
  })

  it('does nothing when the blood compiler is absent', async () => {
    const root = temp()
    const home = temp()
    write(root, 'cli-blood/package.blood', 'Package { name: "milo_blood" }\n')
    write(home, '.local/bin/milo', '#!/usr/bin/env sh\necho node\n')
    const out: string[] = []
    const err: string[] = []

    const result = await maybeSwitchToBlood(root, {
      homeDir: home,
      pathEnv: '',
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    })

    expect(result).toEqual({ switched: false, reason: 'blood compiler not installed' })
    expect(out).toEqual([])
    expect(err).toEqual([])
    expect(existsSync(path.join(home, '.local', 'bin', 'milo-node'))).toBe(false)
    expect(lstatSync(path.join(home, '.local', 'bin', 'milo')).isSymbolicLink()).toBe(false)
  })

  it('switches an existing linux systemd milo.service to milo-blood.service', async () => {
    if (process.platform !== 'linux') return
    const root = temp()
    const home = temp()
    const xdg = path.join(home, '.config')
    write(root, 'cli-blood/package.blood', 'Package { name: "milo_blood" }\n')
    const stubBlood = path.join(root, '.tools', 'blood', 'bin', 'blood')
    write(root, '.tools/blood/bin/blood', '#!/usr/bin/env sh\nexit 0\n')
    chmodSync(stubBlood, 0o755)
    write(home, '.local/bin/milo', '#!/usr/bin/env sh\necho node\n')
    write(home, '.config/systemd/user/milo.service', '[Unit]\nDescription=Milo\n')
    write(home, '.milo/auth.json', JSON.stringify({ gateways: { web: 'secret-tok' } }))

    const calls: string[][] = []
    const out: string[] = []
    const err: string[] = []
    const result = await maybeSwitchToBlood(root, {
      homeDir: home,
      xdgConfigHome: xdg,
      pathEnv: '',
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      run: async (command, args, runOptions) => {
        if (command === stubBlood) {
          write(runOptions.cwd, 'milo-blood', 'binary')
          return { code: 0, stdout: '', stderr: '' }
        }
        calls.push([command, ...args])
        return { code: 0, stdout: '', stderr: '' }
      },
    })

    expect(result.switched).toBe(true)
    if (result.switched) expect(result.serviceSwitched).toBe(true)
    expect(err).toEqual([])
    const unit = read(home, '.config/systemd/user/milo-blood.service')
    expect(unit).toContain('--allow-lan --port 7717')
    expect(unit).toContain('Environment=MILO_NATIVE_TOOLS=all')
    expect(calls).toEqual([
      ['systemctl', '--user', 'disable', '--now', 'milo.service'],
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', 'milo-blood.service'],
    ])
    expect(out).toContain('Switched systemd user service from milo.service to milo-blood.service.')
  })
})
