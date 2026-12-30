import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../src/core/config/schema.js'
import type { LoadedConfig } from '../src/core/config/load.js'
import type { AgentEvent } from '../src/core/agent/events.js'
import type { PermissionMode } from '../src/core/tools/permission.js'
import { runCommand, type RunRuntime, type RunSession } from '../src/bin/run.js'

/** A session that answers with the events the test gave it, and keeps what it was told. */
class FakeSession implements RunSession {
  readonly sent: string[] = []

  constructor(
    readonly id: string,
    private readonly events: AgentEvent[],
  ) {}

  async *send(input: string, opts?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent> {
    this.sent.push(input)
    for (const event of this.events) {
      if (opts?.signal?.aborted) return
      yield event
    }
  }
}

interface Opened {
  project?: string
}

class FakeRuntime implements RunRuntime {
  readonly opened: Opened[] = []
  readonly resumed: string[] = []
  readonly permissionUpdates: { mode?: PermissionMode; allow?: string[] }[] = []
  continued = false
  closed = false

  permissions = {
    update: (options: { mode?: PermissionMode; allow?: string[] }) => {
      this.permissionUpdates.push(options)
    },
  }

  constructor(private readonly session: RunSession | null) {}

  async newSession(
    _scope: { gateway: string; chatId: string },
    _title?: string,
    options?: Opened,
  ): Promise<RunSession> {
    this.opened.push(options ?? {})
    return this.session!
  }

  async resumeSession(
    _scope: { gateway: string; chatId: string },
    id: string,
  ): Promise<RunSession | null> {
    this.resumed.push(id)
    return this.session
  }

  async getSession(): Promise<RunSession> {
    this.continued = true
    return this.session!
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

function loaded(): LoadedConfig {
  const config = ConfigSchema.parse({
    provider: 'test',
    model: 'test-model',
    providers: { test: { baseURL: 'http://127.0.0.1:1/v1', wire: 'openai' } },
  })
  return {
    config,
    provider: { id: 'test', baseURL: 'http://127.0.0.1:1/v1', wire: 'openai', apiKey: false },
    model: 'test-model',
  }
}

function collector(): {
  out(text: string): void
  err(text: string): void
  text(): string
  errors(): string
} {
  const out: string[] = []
  const err: string[] = []
  return {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    text: () => out.join(''),
    errors: () => err.join(''),
  }
}

const answer: AgentEvent[] = [
  { type: 'text-delta', delta: 'Hello' },
  { type: 'text-delta', delta: ' there' },
]

describe('milo run', () => {
  it('prints the answer and exits zero', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    const code = await runCommand(['run', 'say hi'], io, { loaded: loaded(), runtime })

    expect(code).toBe(0)
    expect(io.text()).toBe('Hello there\n')
    expect(runtime.closed).toBe(true)
  })

  it('identifies the opened Session before streaming only on request', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('calm-otter-7', answer))
    const deps = { loaded: loaded(), runtime }
    expect(await runCommand(['run', '--emit-session', 'hi'], io, deps)).toBe(1)
    expect(io.errors()).toContain('requires --json')
    expect(await runCommand(['run', '--json', '--emit-session', 'hi'], io, deps)).toBe(0)
    expect(io.text().trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { type: 'session', id: 'calm-otter-7' },
      ...answer,
    ])
  })

  it('prints one JSON object per event with --json', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    const code = await runCommand(['run', '--json', 'say hi'], io, { loaded: loaded(), runtime })

    expect(code).toBe(0)
    const lines = io.text().trim().split('\n').map((line) => JSON.parse(line))
    expect(lines).toEqual(answer)
  })

  it('says a failed turn on stderr and exits one', async () => {
    const io = collector()
    const runtime = new FakeRuntime(
      new FakeSession('s1', [{ type: 'error', message: 'the provider refused' }]),
    )

    const code = await runCommand(['run', 'go'], io, { loaded: loaded(), runtime })

    expect(code).toBe(1)
    expect(io.errors()).toContain('the provider refused')
  })

  it('starts the session in the project it was given', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    const code = await runCommand(['run', '--project', 'milo', 'go'], io, {
      loaded: loaded(),
      runtime,
      resolveProject: (ref) =>
        ref === 'milo' ? { id: 'calm-otter-7', name: 'milo', path: '/tmp/milo' } : undefined,
    })

    expect(code).toBe(0)
    expect(runtime.opened).toEqual([{ project: 'calm-otter-7' }])
  })

  it('refuses a project it does not know', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    const code = await runCommand(['run', '--project', 'nope', 'go'], io, {
      loaded: loaded(),
      runtime,
      resolveProject: () => undefined,
    })

    expect(code).toBe(1)
    expect(io.errors()).toContain('No project "nope"')
    expect(runtime.opened).toEqual([])
  })

  it('continues a named session via --session or --resume, and refuses one that is gone', async () => {
    const io = collector()
    const session = new FakeSession('s1', answer)
    const runtime = new FakeRuntime(session)

    expect(await runCommand(['run', '--session', 'calm-otter-7', 'go'], io, { loaded: loaded(), runtime })).toBe(0)
    expect(await runCommand(['run', '--resume', 'calm-otter-7', 'go'], io, { loaded: loaded(), runtime })).toBe(0)
    expect(runtime.resumed).toEqual(['calm-otter-7', 'calm-otter-7'])

    const missing = new FakeRuntime(null)
    expect(await runCommand(['run', '--session', 'calm-otter-7', 'go'], io, { loaded: loaded(), runtime: missing })).toBe(1)
    expect(io.errors()).toContain('No session "calm-otter-7"')
  })

  it('exits one in --json mode when the turn errors or aborts, and prints help cleanly', async () => {
    const helpIo = collector()
    expect(await runCommand(['run', '--help'], helpIo)).toBe(0)
    expect(helpIo.text()).toContain('milo run')

    const errIo = collector()
    const errRuntime = new FakeRuntime(new FakeSession('s1', [{ type: 'error', message: 'boom' }]))
    expect(await runCommand(['run', '--json', 'go'], errIo, { loaded: loaded(), runtime: errRuntime })).toBe(1)
    expect(errIo.text()).toContain('"type":"error"')

    const abortIo = collector()
    const abortRuntime = new FakeRuntime(new FakeSession('s1', [{ type: 'aborted' }]))
    expect(await runCommand(['run', '--json', 'go'], abortIo, { loaded: loaded(), runtime: abortRuntime })).toBe(1)
    expect(abortIo.text()).toContain('"type":"aborted"')
  })

  it('picks up the session this conversation last used with --continue', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    expect(await runCommand(['run', '--continue', 'go'], io, { loaded: loaded(), runtime })).toBe(0)
    expect(runtime.continued).toBe(true)
  })

  it('applies the mode and the tools it may use unattended', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    await runCommand(['run', '--mode', 'auto', '--allow', 'shell_command,write_file', 'go'], io, {
      loaded: loaded(),
      runtime,
    })

    expect(runtime.permissionUpdates).toEqual([
      { mode: 'auto', allow: ['shell_command', 'write_file'] },
    ])
  })

  it('takes the prompt from stdin when none was given', async () => {
    const io = collector()
    const session = new FakeSession('s1', answer)
    const runtime = new FakeRuntime(session)

    const code = await runCommand(['run'], io, {
      loaded: loaded(),
      runtime,
      readStdin: async () => 'from the pipe',
    })

    expect(code).toBe(0)
    expect(session.sent).toEqual(['from the pipe'])
  })

  it('says there is nothing to do when there is no prompt at all', async () => {
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))

    const code = await runCommand(['run'], io, {
      loaded: loaded(),
      runtime,
      readStdin: async () => '',
    })

    expect(code).toBe(1)
    expect(io.errors()).toContain('Nothing to do')
  })
})

describe('milo run and the verification gate', () => {
  it('exits one when the checks failed, and keeps the answer on stdout', async () => {
    const io = collector()
    const runtime = new FakeRuntime(
      new FakeSession('s1', [
        { type: 'text-delta', delta: 'I changed it.' },
        {
          type: 'verification',
          result: {
            kind: 'checks',
            ok: false,
            checks: [
              { name: 'test', command: 'npm test', ok: false, exitCode: 1, timedOut: false, ms: 1, output: 'boom' },
            ],
          },
          text: 'Checks failed — 1 of 1.\ntest (npm test): exit 1\n  boom',
          ok: false,
        },
      ]),
    )

    const code = await runCommand(['run', 'change it'], io, { loaded: loaded(), runtime })

    expect(code).toBe(1)
    expect(io.text()).toBe('I changed it.\n')
    expect(io.errors()).toContain('Checks failed')
  })
})

class SequenceRuntime implements RunRuntime {
  readonly opened: Opened[] = []
  readonly sessions: FakeSession[] = []
  closed = false
  private next = 0

  constructor(private readonly factory: (id: string) => FakeSession) {}

  async newSession(
    _scope: { gateway: string; chatId: string },
    _title?: string,
    options?: Opened,
  ): Promise<RunSession> {
    this.next += 1
    this.opened.push(options ?? {})
    const session = this.factory(`s-${this.next}`)
    this.sessions.push(session)
    return session
  }

  async resumeSession(): Promise<RunSession | null> {
    return null
  }

  async getSession(): Promise<RunSession> {
    return this.newSession({ gateway: 'cli', chatId: 'main' })
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

function parseLines(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('milo run --stdio', () => {
  it('reuses one runtime and Session lazily across prompts and opens a fresh Session on clear', async () => {
    const input = new PassThrough()
    const io = collector()
    const runtime = new SequenceRuntime((id) => new FakeSession(id, answer))

    const done = runCommand(['run', '--stdio'], io, { loaded: loaded(), runtime, input })
    // No Session is created before the first prompt.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(runtime.opened).toHaveLength(0)

    input.write(`${JSON.stringify({ type: 'prompt', text: 'first' })}\n`)
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 1)

    input.write(`${JSON.stringify({ type: 'prompt', text: 'second' })}\n`)
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 2)

    expect(runtime.opened).toHaveLength(1)
    expect(runtime.sessions[0]!.sent).toEqual(['first', 'second'])

    // Back-to-back clear + prompt must run sequentially without racing.
    input.write(`${JSON.stringify({ type: 'clear' })}\n${JSON.stringify({ type: 'prompt', text: 'third' })}\n`)
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 3)

    expect(runtime.opened).toHaveLength(2)
    expect(runtime.sessions[1]!.sent).toEqual(['third'])

    input.write(`${JSON.stringify({ type: 'shutdown' })}\n`)
    expect(await done).toBe(0)
    expect(runtime.closed).toBe(true)

    expect(parseLines(io.text())).toEqual([
      { type: 'session', id: 's-1' },
      ...answer,
      { type: 'turn-end', ok: true, aborted: false },
      ...answer,
      { type: 'turn-end', ok: true, aborted: false },
      { type: 'session', id: 's-2' },
      ...answer,
      { type: 'turn-end', ok: true, aborted: false },
    ])
  })

  it('never sends a queued prompt into the old Session when clear fails', async () => {
    const input = new PassThrough()
    const io = collector()
    const runtime = new SequenceRuntime((id) => {
      if (id === 's-2') throw new Error('Storage unavailable')
      return new FakeSession(id, answer)
    })
    const done = runCommand(['run', '--stdio'], io, { loaded: loaded(), runtime, input })
    input.write('{"type":"prompt","text":"first"}\n')
    await waitFor(() => io.text().includes('turn-end'))
    input.write('{"type":"clear"}\n{"type":"prompt","text":"private"}\n')
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 2)
    expect(runtime.sessions[0]!.sent).toEqual(['first'])
    expect(parseLines(io.text()).slice(-2)).toEqual([
      { type: 'error', message: 'Storage unavailable' },
      { type: 'turn-end', ok: false, aborted: false },
    ])
    input.end()
    await done
  })

  it('aborts an in-flight turn on cancel while keeping the Session alive', async () => {
    const input = new PassThrough()
    const io = collector()
    let sawAbort = false
    const session: RunSession = {
      id: 's-cancel',
      async *send(prompt, opts) {
        if (prompt === 'hang') {
          yield { type: 'text-delta', delta: 'working...' }
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) {
              sawAbort = true
              resolve()
              return
            }
            opts?.signal?.addEventListener(
              'abort',
              () => {
                sawAbort = true
                resolve()
              },
              { once: true },
            )
          })
          return
        }
        yield { type: 'text-delta', delta: `after:${prompt}` }
      },
    }
    const runtime = new FakeRuntime(session)

    const done = runCommand(['run', '--stdio'], io, { loaded: loaded(), runtime, input })
    input.write(`${JSON.stringify({ type: 'prompt', text: 'hang' })}\n`)
    await waitFor(() => parseLines(io.text()).some((e) => e.type === 'text-delta'))

    input.write(`${JSON.stringify({ type: 'cancel' })}\n`)
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 1)
    expect(sawAbort).toBe(true)

    input.write(`${JSON.stringify({ type: 'prompt', text: 'ok' })}\n`)
    await waitFor(() => parseLines(io.text()).filter((e) => e.type === 'turn-end').length === 2)

    input.end()
    expect(await done).toBe(0)
    expect(runtime.closed).toBe(true)

    expect(parseLines(io.text())).toEqual([
      { type: 'session', id: 's-cancel' },
      { type: 'text-delta', delta: 'working...' },
      { type: 'aborted' },
      { type: 'turn-end', ok: false, aborted: true },
      { type: 'text-delta', delta: 'after:ok' },
      { type: 'turn-end', ok: true, aborted: false },
    ])
  })

  it('reports invalid requests visibly, rejects bad flag combinations, and exits on stdin EOF', async () => {
    const errIo = collector()
    expect(await runCommand(['run', '--stdio', 'hello'], errIo, { loaded: loaded(), runtime: new FakeRuntime(new FakeSession('s1', answer)) })).toBe(1)
    expect(errIo.errors()).toContain('--stdio reads requests from stdin')
    expect(await runCommand(['run', '--stdio', '--emit-session'], errIo, { loaded: loaded(), runtime: new FakeRuntime(new FakeSession('s1', answer)) })).toBe(1)
    expect(errIo.errors()).toContain('cannot be combined')

    const input = new PassThrough()
    const io = collector()
    const runtime = new FakeRuntime(new FakeSession('s1', answer))
    const done = runCommand(['run', '--stdio'], io, { loaded: loaded(), runtime, input })

    input.write('{not json\n')
    input.write(`${JSON.stringify({ type: 'bogus' })}\n`)
    input.end()
    expect(await done).toBe(0)
    expect(runtime.closed).toBe(true)

    const events = parseLines(io.text())
    expect(events).toHaveLength(2)
    expect(events[0]?.type).toBe('error')
    expect(String(events[0]?.message)).toContain('Invalid JSON request')
    expect(events[1]?.type).toBe('error')
    expect(String(events[1]?.message)).toContain('Valid types')
  })
})
