import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export type UpdateGit = (args: string[]) => Promise<string>
export type ReadRef = (ref: string) => Promise<string | null>

export interface Checkout {
  commit: string
  branch: string | null
}

export const UPDATE_ARTIFACTS = {
  cli: 'dist',
  cliDeps: 'node_modules',
  web: 'web/dist',
  webDeps: 'web/node_modules',
} as const

export type UpdateArtifact = keyof typeof UPDATE_ARTIFACTS

interface BranchChange {
  ref: string
  from: string | null
  to: string | null
}

interface ArtifactChange {
  name: UpdateArtifact
  from: boolean
  to: boolean
}

export interface Activation {
  id: string
  release: string
  from: Checkout
  to: Checkout
  fromSlot: 'previous' | 'candidate'
  toSlot: 'previous' | 'candidate'
  branch?: BranchChange
  artifacts: ArtifactChange[]
}

export async function pathPresent(file: string): Promise<boolean> {
  try {
    await fs.lstat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function readCheckout(git: UpdateGit): Promise<Checkout> {
  const ref = await git(['rev-parse', '--symbolic-full-name', 'HEAD'])
  const commit = await git(['rev-parse', '--verify', 'HEAD'])
  return { commit, branch: ref === 'HEAD' ? null : ref }
}

function sameCheckout(first: Checkout, second: Checkout): boolean {
  return first.commit === second.commit && first.branch === second.branch
}

export async function requireCleanCheckout(git: UpdateGit, root: string): Promise<void> {
  const dirty = await git(['status', '--porcelain'])
  if (dirty) throw new Error(`Working tree in ${root} has uncommitted changes. Commit or stash them before updating.`)
}

function releaseDirectory(state: string, activation: Activation): string {
  return path.join(state, activation.release)
}

export async function createActivation(
  root: string,
  state: string,
  from: Checkout,
  to: Checkout,
  branch: BranchChange | undefined,
  staged: string,
  names: UpdateArtifact[],
): Promise<Activation> {
  const id = randomUUID()
  const activation: Activation = {
    id,
    release: `release-${id}`,
    from,
    to,
    fromSlot: 'previous',
    toSlot: 'candidate',
    branch,
    artifacts: [],
  }
  const release = releaseDirectory(state, activation)
  await fs.mkdir(path.join(release, 'candidate'), { recursive: true })
  await fs.mkdir(path.join(release, 'previous'))
  for (const name of names) {
    const relative = UPDATE_ARTIFACTS[name]
    const live = path.join(root, relative)
    const built = path.join(staged, relative)
    const fromPresent = await pathPresent(live)
    await fs.rename(built, path.join(release, 'candidate', name))
    activation.artifacts.push({ name, from: fromPresent, to: true })
  }
  return activation
}

export function reverseActivation(activation: Activation): Activation {
  const { from, to, fromSlot, toSlot, branch } = activation
  return {
    ...activation,
    id: randomUUID(),
    from: to,
    to: from,
    fromSlot: toSlot,
    toSlot: fromSlot,
    branch: branch && { ref: branch.ref, from: branch.to, to: branch.from },
    artifacts: activation.artifacts.map(({ name, from, to }) => ({ name, from: to, to: from })),
  }
}

export async function readActivation(state: string, type: 'current' | 'pending'): Promise<Activation | null> {
  const file = path.join(state, `${type}.json`)
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as Activation
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function writeActivation(state: string, type: 'current' | 'pending', data: Activation): Promise<void> {
  const file = path.join(state, `${type}.json`)
  await fs.writeFile(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 })
  await fs.rename(`${file}.tmp`, file)
}

export async function clearPendingActivation(state: string): Promise<void> {
  await fs.rm(path.join(state, 'pending.json'), { force: true })
}

export async function requireBranchAvailable(git: UpdateGit, root: string, ref: string): Promise<void> {
  const branch = ref.slice('refs/heads/'.length)
  const occupied = await git(['branch', '--format=%(worktreepath)', '--list', branch])
  if (occupied && path.resolve(occupied) !== root) {
    throw new Error(`Branch "${branch}" is checked out in ${occupied}.`)
  }
}

export async function checkActivation(
  root: string,
  state: string,
  activation: Activation,
  git: UpdateGit,
  readRef: ReadRef,
): Promise<void> {
  await requireCleanCheckout(git, root)
  // A first build in a source checkout may have had no runnable predecessor.
  // Never remove a working CLI to "restore" an empty slot.
  const cli = artifactPaths(root, state, activation, 'cli')
  const missingDeps = activation.artifacts.some(({ name, to }) => name === 'cliDeps' && !to)
  if (missingDeps || !await pathPresent(path.join(cli.incoming, 'bin', 'cli.js'))) {
    throw new Error('The saved release has no complete CLI build. The active installation was left unchanged.')
  }
  if (!sameCheckout(await readCheckout(git), activation.from)) {
    throw new Error('The checkout changed since the release was prepared. Verify the current checkout and run the update again.')
  }
  if (activation.branch && await readRef(activation.branch.ref) !== activation.branch.from) {
    throw new Error(`The ref ${activation.branch.ref} changed since the release was prepared.`)
  }
  if (activation.to.branch) {
    await requireBranchAvailable(git, root, activation.to.branch)
    if (activation.branch?.ref !== activation.to.branch && await readRef(activation.to.branch) !== activation.to.commit) {
      throw new Error(`The ref ${activation.to.branch} changed since the release was prepared.`)
    }
  }
}

async function changeBranch(git: UpdateGit, branch: BranchChange, recovering: boolean): Promise<void> {
  const from = recovering ? branch.to : branch.from
  const to = recovering ? branch.from : branch.to
  if (from === to) return
  if (to) {
    await git(['update-ref', branch.ref, to, from ?? '0'.repeat(to.length)])
  } else if (from) {
    await git(['update-ref', '-d', branch.ref, from])
  }
}

async function checkOutDetached(git: UpdateGit, commit: string): Promise<void> {
  await git(['checkout', '--no-overwrite-ignore', '--detach', commit])
}

async function checkOutBranch(git: UpdateGit, checkout: Checkout): Promise<void> {
  if (checkout.branch) {
    await git(['checkout', '--no-overwrite-ignore', checkout.branch.slice('refs/heads/'.length)])
  }
}

function artifactPaths(root: string, state: string, a: Activation, name: UpdateArtifact) {
  const release = releaseDirectory(state, a)
  return {
    live: path.join(root, UPDATE_ARTIFACTS[name]),
    saved: path.join(release, a.fromSlot, name),
    incoming: path.join(release, a.toSlot, name),
  }
}

export async function activate(root: string, state: string, a: Activation, git: UpdateGit): Promise<void> {
  if (!sameCheckout(a.from, a.to)) {
    await checkOutDetached(git, a.to.commit)
    if (a.branch) await changeBranch(git, a.branch, false)
    await checkOutBranch(git, a.to)
  }
  for (const artifact of a.artifacts) {
    const { live, saved, incoming } = artifactPaths(root, state, a, artifact.name)
    if (artifact.from !== await pathPresent(live) || await pathPresent(saved) || artifact.to !== await pathPresent(incoming)) {
      throw new Error(`Artifact changed during activation: ${live}`)
    }
    if (artifact.from) await fs.rename(live, saved)
    if (artifact.to) await fs.rename(incoming, live)
  }
}

export async function recoverActivation(
  root: string,
  state: string,
  a: Activation,
  git: UpdateGit,
  readRef: ReadRef,
): Promise<void> {
  const errors: string[] = []
  for (const artifact of [...a.artifacts].reverse()) {
    const { live, saved, incoming } = artifactPaths(root, state, a, artifact.name)
    try {
      // Each rename is atomic. File presence tells us which steps completed, including
      // when the process was interrupted while returning the previous release.
      const hasSaved = await pathPresent(saved)
      if ((!artifact.from || hasSaved) && artifact.to && !await pathPresent(incoming) && await pathPresent(live)) {
        await fs.rename(live, incoming)
      }
      if (hasSaved) {
        if (await pathPresent(live)) throw new Error(`Cannot restore ${live} because there is already a file there.`)
        await fs.rename(saved, live)
      }
      if (artifact.from !== await pathPresent(live) || artifact.to !== await pathPresent(incoming)) {
        throw new Error(`Could not restore artifact ${live}.`)
      }
    } catch (error) {
      errors.push(String(error))
    }
  }
  try {
    const checkedOut = await readCheckout(git)
    const knownCheckout = [a.from, a.to].some((ref) =>
      ref.commit === checkedOut.commit && (ref.branch === checkedOut.branch || checkedOut.branch === null))
    if (!knownCheckout) throw new Error('The checkout changed during the update. Put it back at the update target before retrying recovery.')
    const branch = a.branch
    const currentRef = branch && await readRef(branch.ref)
    if (branch && currentRef !== branch.from && currentRef !== branch.to) {
      throw new Error(`Cannot restore ${branch.ref} because its value has changed.`)
    }
    const restoreBranch = branch && currentRef !== branch.from
    if (!sameCheckout(checkedOut, a.from) || restoreBranch) {
      await requireCleanCheckout(git, root)
      if (a.from.branch) await requireBranchAvailable(git, root, a.from.branch)
      if (branch && restoreBranch) await requireBranchAvailable(git, root, branch.ref)
      await checkOutDetached(git, a.from.commit)
      if (branch && restoreBranch) await changeBranch(git, branch, true)
      if (a.from.branch && await readRef(a.from.branch) !== a.from.commit) {
        throw new Error(`Cannot restore ${a.from.branch} because its value has changed.`)
      }
      await checkOutBranch(git, a.from)
    }
  } catch (error) {
    errors.push(String(error))
  }
  if (errors.length) throw new Error(errors.join('\n'))
}

export async function pruneReleases(state: string, current: Activation | null, git: UpdateGit): Promise<void> {
  for (const entry of await fs.readdir(state, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^release-[\da-f-]{36}$/.test(entry.name) || entry.name === current?.release) continue
    await git(['update-ref', '-d', `refs/milo/update/${entry.name}/from`])
    await git(['update-ref', '-d', `refs/milo/update/${entry.name}/to`])
    await fs.rm(path.join(state, entry.name), { recursive: true, force: true })
  }
}

export async function pinActivation(git: UpdateGit, activation: Activation): Promise<void> {
  const prefix = `refs/milo/update/${activation.release}`
  await git(['update-ref', `${prefix}/from`, activation.from.commit])
  await git(['update-ref', `${prefix}/to`, activation.to.commit])
}
