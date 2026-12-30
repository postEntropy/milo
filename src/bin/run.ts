import { statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentEvent } from '../core/agent/events.js'
import { createRuntime } from '../core/bootstrap.js'
import { DEFAULT_WORKING_DIRECTORY } from '../core/config/paths.js'
import { configExists, loadConfig, type LoadedConfig } from '../core/config/load.js'
import { placeProject, resolveProjectRef } from '../core/projects.js'
import type { PermissionMode } from '../core/tools/permission.js'
import { resolveToolPath } from '../core/tools/walk.js'
import { errorMessage } from '../util/errors.js'
import { parseArgs } from './args.js'
import { resolveInitialMode, validateArgs } from './dispatch.js'
import { applyOverrides } from './overrides.js'

/**
 * `milo run`: one turn, no terminal UI. It is what a script or a cron job calls
 * when it wants the agent rather than a conversation — the prompt goes in, the
 * answer comes out, and the exit code says whether the turn finished.
 *
 * Everything it does with a project is the same as the chat's: the session runs
 * in the project's folder, reads its rules and uses the same tools. The one thing
 * it cannot do is ask, so a tool that needs confirmation fails rather than
 * waiting for an answer nobody is there to give. `--allow` and `--mode` are the
 * two ways to say what it may do unattended.
 */

/** What a one-shot run needs from a session: its name and its turn. */
export interface RunSession {
  id: string
  send(input: string, opts?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent>
}

/** The part of a runtime `milo run` uses. Narrow, so a test can answer without one. */
export interface RunRuntime {
  newSession(
    scope: { gateway: string; chatId: string },
    title?: string,
    options?: { project?: string },
  ): Promise<RunSession>
  resumeSession(
    scope: { gateway: string; chatId: string },
    id: string,
  ): Promise<RunSession | null>
  getSession(scope: { gateway: string; chatId: string }): Promise<RunSession>
  permissions?: { update(options: { mode?: PermissionMode; allow?: string[] }): void }
  close(): Promise<void>
}

export interface RunIo {
  out(text: string): void
  err(text: string): void
}

export interface RunDeps {
  /** The config already read, for a test; absent reads the install's. */
  loaded?: LoadedConfig
  /** A runtime to talk through, for a test; absent builds one. */
  runtime?: RunRuntime
  /** Swapped in tests, so nothing waits on a terminal that will never type. */
  readStdin?: () => Promise<string>
  /** Swapped in tests, so `--stdio` can read requests without replacing `process.stdin`. */
  input?: NodeJS.ReadableStream
  /** Swapped in tests, so a project need not be registered on this machine. */
  resolveProject?: (ref: string) => { id: string; name: string; path: string } | undefined
}

/** The terminal's own scope, so `--continue` reaches the session it last used. */
const RUN_SCOPE = { gateway: 'cli', chatId: 'main' }

const defaultIo: RunIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
}

/** The prompt from the command line, or all of stdin when it was piped in. */
async function readPrompt(args: ReturnType<typeof parseArgs>, deps: RunDeps): Promise<string> {
  if (args.prompt?.trim()) return args.prompt.trim()
  if (deps.readStdin) return (await deps.readStdin()).trim()
  // A terminal with nobody to type into would wait forever; stdin is only read
  // when it is not one.
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').trim()
}

const RUN_USAGE = [
  'Usage:',
  '  milo run "prompt"                   One turn, no UI: answer on stdout',
  '  milo run --json "prompt"            One JSON object per event',
  '  milo run --json --emit-session "prompt"    Start the stream with the Session id',
  '  milo run --stdio                    Persistent NDJSON loop on stdin/stdout',
  '  milo run --session <id> "prompt"    Continue a specific session (--resume also accepted)',
  '  milo run --continue "prompt"        Continue the last terminal session',
  '  milo run --project <ref> "prompt"   Work in a registered project folder',
  '  milo run --cwd <folder> "prompt"    Work in a folder as it is',
  '  milo run --allow <tools> "prompt"   Grant tools for this unattended run',
  '  milo run --mode <mode> "prompt"     Permission mode: ask | auto | yolo',
].join('\n')

const VALID_STDIO_TYPES = 'prompt, cancel, clear, shutdown'

type StdioRequest =
  | { type: 'prompt'; text: string }
  | { type: 'cancel' }
  | { type: 'clear' }
  | { type: 'shutdown' }

function parseStdioRequest(line: string): { ok: true; request: StdioRequest } | { ok: false; error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { ok: false, error: `Invalid JSON request: ${line}` }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `Request must be a JSON object. Valid types: ${VALID_STDIO_TYPES}.` }
  }
  const obj = raw as Record<string, unknown>
  const type = obj.type
  if (typeof type !== 'string' || !type) {
    return { ok: false, error: `Request missing "type" field. Valid types: ${VALID_STDIO_TYPES}.` }
  }
  switch (type) {
    case 'prompt':
      if (typeof obj.text !== 'string' || !obj.text.trim()) {
        return { ok: false, error: 'Prompt request requires a non-empty "text" string.' }
      }
      return { ok: true, request: { type: 'prompt', text: obj.text.trim() } }
    case 'cancel':
      return { ok: true, request: { type: 'cancel' } }
    case 'clear':
      return { ok: true, request: { type: 'clear' } }
    case 'shutdown':
      return { ok: true, request: { type: 'shutdown' } }
    default:
      return { ok: false, error: `Unknown request type "${type}". Valid types: ${VALID_STDIO_TYPES}.` }
  }
}

type StdioEvent = AgentEvent
  | { type: 'session'; id: string }
  | { type: 'turn-end'; ok: boolean; aborted: boolean }

function writeJson(io: RunIo, event: StdioEvent): void {
  io.out(`${JSON.stringify(event)}\n`)
}

function applyRunPermissions(
  runtime: RunRuntime,
  loaded: LoadedConfig,
  args: ReturnType<typeof parseArgs>,
): void {
  const mode = resolveInitialMode(args)
  if (runtime.permissions && (mode || args.allow.length > 0)) {
    runtime.permissions.update({
      ...(mode ? { mode } : {}),
      allow: [...loaded.config.permissions.allow, ...args.allow],
    })
  }
}

async function openInitialSession(
  runtime: RunRuntime,
  args: ReturnType<typeof parseArgs>,
  project: { id: string } | undefined,
): Promise<{ ok: true; session: RunSession } | { ok: false; error: string }> {
  const resumeId = args.session ?? args.resume
  if (resumeId) {
    const session = await runtime.resumeSession(RUN_SCOPE, resumeId)
    if (!session) return { ok: false, error: `No session "${resumeId}".` }
    return { ok: true, session }
  }
  if (args.continueSession) {
    return { ok: true, session: await runtime.getSession(RUN_SCOPE) }
  }
  const session = await runtime.newSession(
    RUN_SCOPE,
    undefined,
    project ? { project: project.id } : undefined,
  )
  return { ok: true, session }
}

async function runStdioLoop(
  runtime: RunRuntime,
  loaded: LoadedConfig,
  args: ReturnType<typeof parseArgs>,
  project: { id: string } | undefined,
  io: RunIo,
  input: NodeJS.ReadableStream,
): Promise<number> {
  applyRunPermissions(runtime, loaded, args)

  let session: RunSession | null = null
  const needsEagerSession = Boolean(args.session ?? args.resume ?? args.continueSession)
  if (needsEagerSession) {
    const opened = await openInitialSession(runtime, args, project)
    if (!opened.ok) {
      writeJson(io, { type: 'error', message: opened.error })
      return 1
    }
    session = opened.session
    writeJson(io, { type: 'session', id: session.id })
  }

  let activeAbort: AbortController | null = null
  let activeTurn: Promise<void> | null = null
  let pendingClear: Promise<boolean> | null = null
  let closing = false

  const ensureSession = async (): Promise<RunSession> => {
    if (!session) {
      session = await runtime.newSession(
        RUN_SCOPE,
        undefined,
        project ? { project: project.id } : undefined,
      )
      writeJson(io, { type: 'session', id: session.id })
    }
    return session
  }

  const startTurn = (text: string): void => {
    const controller = new AbortController()
    activeAbort = controller
    const waitClear = pendingClear
    const turn = (async () => {
      let failed = false
      let aborted = false
      let verified: boolean | undefined
      try {
        if (waitClear && !(await waitClear)) {
          failed = true
          return
        }
        if (controller.signal.aborted) {
          aborted = true
          writeJson(io, { type: 'aborted' })
          return
        }
        const current = await ensureSession()
        if (controller.signal.aborted) {
          aborted = true
          writeJson(io, { type: 'aborted' })
          return
        }
        for await (const event of current.send(text, { signal: controller.signal })) {
          if (event.type === 'error') failed = true
          else if (event.type === 'aborted') aborted = true
          else if (event.type === 'verification') verified = event.ok
          writeJson(io, event)
        }
        if (controller.signal.aborted && !aborted) {
          aborted = true
          writeJson(io, { type: 'aborted' })
        }
      } catch (error) {
        if (controller.signal.aborted) {
          aborted = true
          writeJson(io, { type: 'aborted' })
        } else {
          failed = true
          writeJson(io, { type: 'error', message: errorMessage(error) })
        }
      } finally {
        activeAbort = null
        activeTurn = null
        writeJson(io, {
          type: 'turn-end',
          ok: !failed && !aborted && verified !== false,
          aborted,
        })
      }
    })()
    activeTurn = turn
  }

  const rl = createInterface({ input, crlfDelay: Infinity })
  let finishLoop!: () => void
  const closed = new Promise<void>((resolve) => {
    finishLoop = resolve
  })

  const beginClose = (): void => {
    if (closing) return
    closing = true
    activeAbort?.abort()
    rl.close()
    finishLoop()
  }

  const onSigTerm = (): void => beginClose()
  process.once('SIGTERM', onSigTerm)

  rl.on('line', (rawLine) => {
    if (closing) return
    const line = rawLine.trim()
    if (!line) return
    const parsed = parseStdioRequest(line)
    if (!parsed.ok) {
      writeJson(io, { type: 'error', message: parsed.error })
      return
    }
    const req = parsed.request
    switch (req.type) {
      case 'prompt':
        if (activeTurn) {
          writeJson(io, { type: 'error', message: 'A turn is already running.' })
          return
        }
        startTurn(req.text)
        break
      case 'cancel':
        activeAbort?.abort()
        break
      case 'clear': {
        if (activeTurn || pendingClear) {
          writeJson(io, { type: 'error', message: 'Cannot clear while a turn is running.' })
          return
        }
        // Drop the old binding before awaiting storage. A queued prompt must
        // never fall through to the previous Session if opening a new one fails.
        session = null
        const clearing = ensureSession()
          .then(() => true)
          .catch((error) => {
            if (!closing) writeJson(io, { type: 'error', message: errorMessage(error) })
            return false
          })
          .finally(() => {
            if (pendingClear === clearing) pendingClear = null
          })
        pendingClear = clearing
        break
      }
      case 'shutdown':
        beginClose()
        break
    }
  })

  rl.on('close', () => {
    beginClose()
  })

  try {
    await closed
    if (pendingClear) await pendingClear
    if (activeTurn) await activeTurn
    return 0
  } finally {
    process.removeListener('SIGTERM', onSigTerm)
    // readline.close() only pauses the pipe. A client may keep its end open
    // while waiting for the shutdown request to complete.
    if (input === process.stdin) process.stdin.destroy()
  }
}

export async function runCommand(
  argv: string[],
  io: RunIo = defaultIo,
  deps: RunDeps = {},
): Promise<number> {
  const args = parseArgs(argv)
  if (args.help) {
    io.out(`${RUN_USAGE}\n`)
    return 0
  }
  if (args.stdio && args.emitSession) {
    io.err('--emit-session cannot be combined with --stdio.\n')
    return 1
  }
  if (args.emitSession && !args.json) {
    io.err('--emit-session requires --json.\n')
    return 1
  }
  if (args.stdio && args.prompt?.trim()) {
    io.err('--stdio reads requests from stdin, not a prompt argument.\n')
    return 1
  }
  const problem = validateArgs(args)
  if (problem) {
    io.err(`${problem}\n`)
    return 1
  }

  let loaded = deps.loaded ?? null
  if (!loaded) {
    if (!configExists()) {
      io.err('Milo is not configured yet. Run `milo setup` first.\n')
      return 1
    }
    loaded = loadConfig()
    if (!loaded) {
      io.err('Milo is not configured yet. Run `milo setup` first.\n')
      return 1
    }
  }
  try {
    applyOverrides(loaded, args)
  } catch (error) {
    io.err(`${errorMessage(error)}\n`)
    return 1
  }

  const resolveProject = deps.resolveProject ?? ((ref: string) => resolveProjectRef(ref))
  const project = args.project ? resolveProject(args.project) : undefined
  if (args.project && !project) {
    io.err(`No project "${args.project}" is registered. See \`milo projects list\`, or add one with \`milo projects add\`.\n`)
    return 1
  }
  if (project && !deps.resolveProject) {
    const placement = placeProject(project.id)
    if (!placement.ok) {
      io.err(`${project.name}: ${placement.error}.\n`)
      return 1
    }
  }

  if (args.cwd) {
    const folder = resolveToolPath(process.cwd(), args.cwd)
    if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      io.err(`--cwd "${args.cwd}" is not a folder.\n`)
      return 1
    }
  }

  const cwd = args.cwd ? resolveToolPath(process.cwd(), args.cwd) : DEFAULT_WORKING_DIRECTORY
  if (args.stdio) {
    const runtime: RunRuntime = deps.runtime ?? createRuntime(loaded, cwd)
    try {
      return await runStdioLoop(runtime, loaded, args, project, io, deps.input ?? process.stdin)
    } finally {
      await runtime.close()
    }
  }

  const prompt = await readPrompt(args, deps)
  if (!prompt) {
    io.err('Nothing to do: give a prompt, or pipe one in on stdin.\n')
    return 1
  }

  const runtime: RunRuntime = deps.runtime ?? createRuntime(loaded, cwd)
  try {
    const opened = await openInitialSession(runtime, args, project)
    if (!opened.ok) {
      io.err(`${opened.error}\n`)
      return 1
    }
    const session = opened.session

    applyRunPermissions(runtime, loaded, args)

    if (args.emitSession) io.out(`${JSON.stringify({ type: 'session', id: session.id })}\n`)

    let failed = false
    let aborted = false
    let wrote = false
    /** The gate's verdict, when the install turned it on. */
    let verified: boolean | undefined
    for await (const event of session.send(prompt)) {
      if (event.type === 'error') failed = true
      else if (event.type === 'aborted') aborted = true
      else if (event.type === 'verification') verified = event.ok

      if (args.json) {
        io.out(`${JSON.stringify(event)}\n`)
        continue
      }
      if (event.type === 'text-delta') {
        io.out(event.delta)
        wrote = true
      } else if (event.type === 'error') {
        io.err(`${wrote ? '\n' : ''}${event.message}\n`)
      } else if (event.type === 'verification') {
        // The answer stays on stdout; the verdict goes to stderr, so a pipe
        // reading the answer is not handed the report with it.
        io.err(`${event.text}\n`)
      }
    }
    if (wrote && !args.json) io.out('\n')
    // The exit code is the verdict: a turn whose checks failed is not a run that
    // succeeded, whatever the answer said.
    return failed || aborted || verified === false ? 1 : 0
  } finally {
    await runtime.close()
  }
}
