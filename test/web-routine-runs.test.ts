import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stringify } from 'yaml'
import type { ChatRequest, Provider, StreamEvent } from '../src/core/providers/types.js'
import type { TranscriptMessage } from '../src/gateways/web/protocol.js'

const home = mkdtempSync(path.join(os.tmpdir(), 'milo-web-runs-'))
process.env.MILO_HOME = home

const { WebSettings } = await import('../src/gateways/web/settings.js')
const { AgentRuntime } = await import('../src/core/runtime.js')
const { createToolRegistry } = await import('../src/core/tools/index.js')

const CHAT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
})

function writeConfig(): void {
  writeFileSync(path.join(home, 'config.yml'), stringify({
    provider: 'test',
    model: 'test-model',
    providers: { test: { baseURL: 'https://provider.example/v1' } },
  }))
}

/** Answers one word, so a run has something to read back. */
class AnswerProvider implements Provider {
  readonly id = 'test'
  async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    yield { type: 'text', delta: 'nothing moved' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

/** Answers the silent marker: a run with nothing to report. */
class SilentProvider implements Provider {
  readonly id = 'test'
  async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    yield { type: 'text', delta: 'SILENT' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

/** Calls `send_file` once, then answers: a run whose whole job is a picture. */
class ShotProvider implements Provider {
  readonly id = 'test'
  private calls = 0
  constructor(private readonly file: string) {}
  async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.calls += 1
    if (this.calls === 1) {
      yield { type: 'tool-call', id: 'c1', name: 'send_file', args: { path: this.file, caption: 'the screen' } }
      yield { type: 'done', finishReason: 'tool_calls' }
      return
    }
    yield { type: 'text', delta: 'sent it' }
    yield { type: 'done', finishReason: 'stop' }
  }
}

function build(provider: Provider = new AnswerProvider()): InstanceType<typeof AgentRuntime> {
  return new AgentRuntime({
    provider,
    model: 'test-model',
    system: '',
    registry: createToolRegistry(),
    memory: { remember: async () => undefined, recall: async () => [], list: async () => [], forget: async () => false } as never,
    cwd: home,
  })
}

/** The registry the running server hands in, recording what it was asked to serve. */
function registry(served: string[] = []) {
  return {
    register: (file: { path: string; name: string; mimeType: string }) => {
      served.push(file.name)
      return { id: `id-${file.name}`, name: file.name, mimeType: file.mimeType, size: 0, image: false }
    },
  }
}

describe('web Settings reads a routine’s runs', () => {
  it('lists what a routine produced, and reads one run back as a transcript', async () => {
    writeConfig()
    const settings = new WebSettings(build(), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }

    const { runId } = await settings.handle('routine-run', { id: created.routine.id }) as { runId: string }

    const history = await settings.handle('routine-runs', { id: created.routine.id }) as { total: number; runs: { id: string; at: number }[] }
    expect(history.total).toBe(1)
    expect(history.runs.map((run) => run.id)).toEqual([runId])
    // A page past the end is empty, which is how the list knows to stop asking.
    const past = await settings.handle('routine-runs', { id: created.routine.id, offset: 1, limit: 20 }) as { runs: unknown[] }
    expect(past.runs).toEqual([])

    const transcript = await settings.handle('run-transcript', { id: runId }) as TranscriptMessage[]
    // A run opens on the routine's own prompt, and the routine's page says that
    // prompt above the run — so the run draws the answer, not the ask again.
    expect(transcript.map((entry) => entry.role)).toEqual(['assistant'])
    expect(transcript.at(-1)).toMatchObject({ role: 'assistant', parts: [{ kind: 'text', text: 'nothing moved' }] })
  })

  it('gists each recent output by what the run answered, never by its prompt', async () => {
    writeConfig()
    const settings = new WebSettings(build(), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }
    await settings.handle('routine-run', { id: created.routine.id })

    const feed = await settings.handle('routine-feed') as { answer: string }[]
    // The prompt is the routine's own and its page says it, so the front page's gist
    // is the answer — opening on the ask would hand the person their own words back.
    expect(feed.map((entry) => entry.answer)).toEqual(['nothing moved'])
  })

  it('draws a silent run as what it meant, and says it in the feed', async () => {
    writeConfig()
    const settings = new WebSettings(build(new SilentProvider()), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'check the rate; only tell me if it is above 5.40',
      every: '2h',
      target: { gateway: 'web', chatId: CHAT },
      silent: true,
    }) as { routine: { id: string; silentLabel: string | null } }

    // The daemon says what the mode means, so no surface writes the words itself.
    expect(created.routine.silentLabel).toBe('Stays silent when there is nothing to report')

    const run = await settings.handle('routine-run', { id: created.routine.id }) as { runId: string; answer: string }
    // Nothing was answered to the person, though the run itself is on record.
    expect(run.answer).toBe('')

    const transcript = await settings.handle('run-transcript', { id: run.runId }) as TranscriptMessage[]
    expect(transcript.at(-1)).toMatchObject({
      role: 'assistant',
      parts: [{ kind: 'text', text: 'Nothing to report.' }],
    })
    const feed = await settings.handle('routine-feed') as { answer: string }[]
    expect(feed.map((entry) => entry.answer)).toEqual(['Nothing to report.'])
  })

  it('leaves the marker as words from a routine that was not made silent', async () => {
    writeConfig()
    const settings = new WebSettings(build(new SilentProvider()), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '2h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string; silentLabel: string | null } }
    expect(created.routine.silentLabel).toBeNull()

    const { runId } = await settings.handle('routine-run', { id: created.routine.id }) as { runId: string }
    const transcript = await settings.handle('run-transcript', { id: runId }) as TranscriptMessage[]
    expect(transcript.at(-1)).toMatchObject({ role: 'assistant', parts: [{ kind: 'text', text: 'SILENT' }] })
  })

  it('draws the file a run sent, through the server’s own registry', async () => {
    writeConfig()
    const shot = path.join(home, 'shot.png')
    writeFileSync(shot, 'not really a png')
    const served: string[] = []
    const settings = new WebSettings(build(new ShotProvider(shot)), home, registry(served))
    const created = await settings.handle('routine-add', {
      prompt: 'screenshot the page',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
      allow: ['send_file'],
    }) as { routine: { id: string } }

    const { runId } = await settings.handle('routine-run', { id: created.routine.id }) as { runId: string }
    const transcript = await settings.handle('run-transcript', { id: runId }) as TranscriptMessage[]

    // The run's own record kept the picture, and reading it back registered the
    // file so `/attachment/<id>` can serve it — the same path a chat uses.
    expect(served).toContain('shot.png')
    expect(transcript.flatMap((message) => message.attachments ?? [])).toEqual([
      expect.objectContaining({ name: 'shot.png' }),
    ])
  })

  it('reads a run without taking the conversation over', async () => {
    writeConfig()
    const runtime = build()
    const settings = new WebSettings(runtime, home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }
    const { runId } = await settings.handle('routine-run', { id: created.routine.id }) as { runId: string }

    const before = (await runtime.getSession({ gateway: 'web', chatId: CHAT })).id
    await settings.handle('run-transcript', { id: runId })
    // Read-only: the run is loaded and drawn, never bound — so opening a past run
    // does not move the conversation somebody is sitting in.
    expect((await runtime.getSession({ gateway: 'web', chatId: CHAT })).id).toBe(before)
  })

  it('says so when the run or the routine is not there', async () => {
    writeConfig()
    const settings = new WebSettings(build(), home, registry())
    await expect(settings.handle('run-transcript', { id: 'nope-nope-9' })).rejects.toThrow('No such run')
    await expect(settings.handle('routine-runs', { id: 'no-such-routine' })).rejects.toThrow('No routine')
  })

  it('carries the times a routine will next fire, for a surface that reminds on them', async () => {
    writeConfig()
    const settings = new WebSettings(build(), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }

    type View = { id: string; nextRunAt: number | null; nextRuns: number[] }
    const listed = await settings.handle('routines') as View[]
    const view = listed.find((routine) => routine.id === created.routine.id)
    expect(view?.nextRuns).toHaveLength(5)
    // The first is the routine's own next run, and each one follows the last.
    expect(view?.nextRuns[0]).toBe(view?.nextRunAt)
    expect(view?.nextRuns.every((at, index) => index === 0 || at > (view?.nextRuns[index - 1] ?? 0))).toBe(true)
    expect(view?.nextRuns.every((at) => at > Date.now())).toBe(true)

    // A paused routine fires at nothing, so it carries nothing to schedule.
    await settings.handle('routine-enable', { id: created.routine.id, enabled: false })
    const paused = (await settings.handle('routines') as View[]).find((routine) => routine.id === created.routine.id)
    expect(paused?.nextRuns).toEqual([])
    expect(paused?.nextRunAt).toBeNull()
  })

  it('returns the run id immediately when asked asynchronously and reports its status until finished', async () => {
    writeConfig()
    const settings = new WebSettings(build(), home, registry())
    const created = await settings.handle('routine-add', {
      prompt: 'look at the repo',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }

    const started = await settings.handle('routine-run', { id: created.routine.id, async: true }) as { runId: string; running: boolean }
    expect(started.runId).toBeTruthy()
    expect(started.running).toBe(true)

    let status = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: unknown[] }
    for (let i = 0; i < 40 && status.running; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      status = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: unknown[] }
    }
    expect(status.running).toBe(false)
    expect(status.failure).toBeNull()
    expect(status.messages.length).toBeGreaterThan(0)
  })

  it('registers view_image results in live and reopened routine transcripts, and errors without a file registry', async () => {
    writeConfig()
    const picture = path.join(home, 'routine-check.png')
    writeFileSync(
      picture,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64'),
    )
    let resolveSecondStep!: () => void
    const secondStepGate = new Promise<void>((resolve) => { resolveSecondStep = resolve })
    const viewProvider = (holdSecondStep = false): Provider => {
      let calls = 0
      return {
        id: 'test',
        async *stream(): AsyncGenerator<StreamEvent> {
          calls += 1
          if (calls === 1) {
            yield { type: 'tool-call', id: 'c1', name: 'view_image', args: { path: picture } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (holdSecondStep) {
            await secondStepGate
          }
          yield { type: 'text', delta: 'checked it' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
    }

    const served: string[] = []
    const runtime = build(viewProvider(true))
    const settings = new WebSettings(runtime, home, registry(served))
    const created = await settings.handle('routine-add', {
      prompt: 'inspect the screenshot',
      every: '6h',
      target: { gateway: 'web', chatId: CHAT },
    }) as { routine: { id: string } }

    const started = await settings.handle('routine-run', { id: created.routine.id, async: true }) as { runId: string }
    let liveStatus = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: TranscriptMessage[] }
    for (let i = 0; i < 40 && !liveStatus.messages.flatMap((m) => m.parts).some((p) => p.kind === 'tool' && p.tool.state === 'done'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      liveStatus = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: TranscriptMessage[] }
    }
    expect(liveStatus.running).toBe(true)
    expect(served).toContain('routine-check.png')
    expect(liveStatus.messages.flatMap((m) => m.parts).find((p) => p.kind === 'tool')).toMatchObject({
      kind: 'tool',
      tool: { name: 'view_image', state: 'done', images: [expect.objectContaining({ name: 'routine-check.png' })] },
    })

    resolveSecondStep()
    let settledStatus = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: TranscriptMessage[] }
    for (let i = 0; i < 40 && settledStatus.running; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      settledStatus = await settings.handle('run-status', { id: started.runId }) as { running: boolean; failure: string | null; messages: TranscriptMessage[] }
    }
    expect(settledStatus.running).toBe(false)
    expect(settledStatus.failure).toBeNull()

    const reopened = await settings.handle('run-transcript', { id: started.runId }) as TranscriptMessage[]
    expect(reopened.flatMap((m) => m.parts).find((p) => p.kind === 'tool')).toMatchObject({
      kind: 'tool',
      tool: { name: 'view_image', images: [expect.objectContaining({ name: 'routine-check.png' })] },
    })

    const noRegistrySameStore = new WebSettings(runtime, home)
    await expect(noRegistrySameStore.handle('run-transcript', { id: started.runId })).rejects.toThrow("web server's file registry")

    const noRegistryLiveSettings = new WebSettings(build(viewProvider(false)), home)
    const noRegistryLive = await noRegistryLiveSettings.handle('routine-run', { id: created.routine.id, async: true }) as { runId: string }
    let failedLive = await noRegistryLiveSettings.handle('run-status', { id: noRegistryLive.runId }) as { running: boolean; failure: string | null }
    for (let i = 0; i < 40 && failedLive.running; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      failedLive = await noRegistryLiveSettings.handle('run-status', { id: noRegistryLive.runId }) as { running: boolean; failure: string | null }
    }
    expect(failedLive.running).toBe(false)
    expect(failedLive.failure).toContain("web server's file registry")
  })
})
