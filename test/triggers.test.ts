import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CrewStore } from '../src/core/crew.js'
import { McpServers } from '../src/core/mcp/servers.js'
import type { OutgoingMessage } from '../src/core/outgoing.js'
import type { AgentRuntime } from '../src/core/runtime.js'
import { SILENT } from '../src/core/silent.js'
import { botTriggerTool } from '../src/core/tools/bot-trigger.js'
import { createToolRegistry } from '../src/core/tools/index.js'
import { summarizeToolCall } from '../src/core/tools/permission.js'
import {
  normalizeWebhookEvent,
  probeCommand,
  probeMail,
  probeMcp,
  TRIGGER_CIRCUIT_BREAKER_THRESHOLD,
  TriggerRunner,
  TriggerStore,
} from '../src/core/triggers/index.js'
import { handleCommand } from '../src/gateways/commands.js'
import { startWebServer } from '../src/gateways/web/http.js'

const dirs: string[] = []
const servers: Array<{ stop(): Promise<void> }> = []

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'milo-triggers-'))
  dirs.push(dir)
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'))
  const crew = new CrewStore(path.join(dir, 'crew.json'))
  return { dir, triggers, crew }
}

function fakeTriggerRuntime(options: {
  crew: CrewStore
  triggers: TriggerStore
  answer?: string | ((prompt: string) => string)
  fail?: string
}) {
  const prompts: string[] = []
  const newSessionCalls: Array<{
    scope: unknown
    title?: string
    botId?: string
    grantedTools?: string[]
  }> = []

  const runtime = {
    crew: options.crew,
    triggers: options.triggers,
    resolveProjectPath: () => undefined,
    async listRuns() {
      return []
    },
    async newSession(
      scope: unknown,
      title?: string,
      opts?: { botId?: string; grantedTools?: string[] },
    ) {
      newSessionCalls.push({
        scope,
        title,
        botId: opts?.botId,
        grantedTools: opts?.grantedTools,
      })
      const id = `session-${newSessionCalls.length}`
      return {
        id,
        async *send(prompt: string) {
          prompts.push(prompt)
          if (options.fail) {
            yield { type: 'error' as const, message: options.fail }
            return
          }
          const text = typeof options.answer === 'function' ? options.answer(prompt) : (options.answer ?? 'Handled.')
          yield { type: 'text-delta' as const, delta: text }
        },
        takeOutgoing: () => [],
        appendNotice: async () => undefined,
      }
    },
  }
  return {
    runtime: runtime as unknown as AgentRuntime,
    prompts,
    newSessionCalls,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((server) => server.stop()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('TriggerStore', () => {
  it('creates, updates, pauses, resumes, and removes triggers per bot', async () => {
    const { triggers, crew } = setup()
    const bot = await crew.create({ name: 'Inbox Bot' })
    const secondBot = await crew.create({ name: 'Second Bot' })

    const created = await triggers.create({
      botId: bot.id,
      name: 'Claims watch',
      source: { kind: 'mail', query: 'label:claims', everyMinutes: 5 },
      target: { gateway: 'none' },
    })
    await triggers.create({
      botId: secondBot.id,
      name: 'Hourly check',
      source: { kind: 'schedule', when: { kind: 'every', minutes: 60 } },
      target: { gateway: 'none' },
    })

    expect(triggers.list({ botId: bot.id })).toHaveLength(1)
    expect(created.webhookSecret).toBeUndefined()

    const paused = await triggers.setEnabled(created.trigger.id, false)
    expect(paused.enabled).toBe(false)
    expect(paused.state.nextCheckAt).toBeUndefined()

    const resumed = await triggers.setEnabled(created.trigger.id, true, 10_000)
    expect(resumed.enabled).toBe(true)
    expect(resumed.state.nextCheckAt).toBe(310_000)

    const updated = await triggers.update(created.trigger.id, {
      name: 'Updated claims',
      mode: 'digest',
      allow: ['gmail_search'],
    })
    expect(updated.trigger).toMatchObject({ name: 'Updated claims', mode: 'digest', allow: ['gmail_search'] })

    expect(await triggers.removeForBot(bot.id)).toBe(1)
    expect(triggers.list({ botId: bot.id })).toHaveLength(0)
    expect(triggers.list()).toHaveLength(1)
  })

  it('stores only a sha256 webhook secret hash and supports verification and rotation', async () => {
    const { dir, triggers } = setup()
    const file = path.join(dir, 'triggers.json')
    const created = await triggers.create({
      botId: 'bot-1',
      name: 'Webhook watch',
      source: { kind: 'webhook', keyPath: 'data.id', summaryPath: 'event' },
      target: { gateway: 'none' },
    })

    const secret = created.webhookSecret
    expect(secret).toBeTruthy()
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain(secret!)
    expect(raw).toContain(createHash('sha256').update(secret!).digest('hex'))

    expect(triggers.verifyWebhookSecret(created.trigger.id, secret!)?.id).toBe(created.trigger.id)
    expect(triggers.verifyWebhookSecret(created.trigger.id, 'wrong-secret')).toBeNull()

    const rotated = await triggers.rotateWebhookSecret(created.trigger.id)
    expect(rotated.webhookSecret).not.toBe(secret)
    expect(triggers.verifyWebhookSecret(created.trigger.id, secret!)).toBeNull()
    expect(triggers.verifyWebhookSecret(created.trigger.id, rotated.webhookSecret)?.id).toBe(created.trigger.id)
  })

  it('deduplicates claimed event keys and marks dead running processes interrupted on recover', async () => {
    const { dir, triggers } = setup()
    const file = path.join(dir, 'triggers.json')
    const created = await triggers.create({
      botId: 'bot-1',
      name: 'Command watch',
      source: { kind: 'command', command: 'echo ""', everyMinutes: 1 },
      target: { gateway: 'none' },
    })

    const firstClaim = await triggers.claimRun(created.trigger.id, {
      eventKey: 'evt-1',
      eventSummary: 'First event',
      now: 1000,
    })
    expect(firstClaim && 'run' in firstClaim).toBe(true)
    if (!firstClaim || !('run' in firstClaim)) throw new Error('expected claim')
    await triggers.finishRun(created.trigger.id, firstClaim.run.id, {
      result: 'completed',
      report: 'Handled.',
      now: 1100,
    })

    const duplicate = await triggers.claimRun(created.trigger.id, {
      eventKey: 'evt-1',
      eventSummary: 'First event again',
      now: 1200,
    })
    expect(duplicate).toEqual({ duplicate: true })

    const secondClaim = await triggers.claimRun(created.trigger.id, {
      eventKey: 'evt-2',
      eventSummary: 'Second event',
      now: 1300,
    })
    expect(secondClaim && 'run' in secondClaim).toBe(true)

    const disk = JSON.parse(readFileSync(file, 'utf8'))
    const latestRun = disk[0].runs.at(-1)
    latestRun.processId = 2147483647
    writeFileSync(file, JSON.stringify(disk))

    await triggers.recover(2000)
    const recovered = triggers.get(created.trigger.id)
    expect(recovered?.runs.at(-1)).toMatchObject({ result: 'interrupted' })
  })
})

describe('trigger sensors', () => {
  it('returns zero events when probeCommand prints empty stdout', async () => {
    const controller = new AbortController()
    const outcome = await probeCommand(
      { kind: 'command', command: 'printf ""', everyMinutes: 5 },
      { cwd: process.cwd(), signal: controller.signal, maxEvents: 10 },
    )
    expect(outcome).toEqual({ ok: true, events: [] })
  })

  it('parses structured items and reports errors from probeCommand', async () => {
    const controller = new AbortController()
    const ok = await probeCommand(
      {
        kind: 'command',
        command: `node -e 'process.stdout.write(JSON.stringify({ items: [{ key: "k1", summary: "New claim #1", payload: { total: 42 } }] }))'`,
        everyMinutes: 5,
      },
      { cwd: process.cwd(), signal: controller.signal, maxEvents: 10, now: 5000 },
    )
    expect(ok).toEqual({
      ok: true,
      events: [{ key: 'k1', occurredAt: 5000, summary: 'New claim #1', payload: { total: 42 } }],
    })

    const badJson = await probeCommand(
      { kind: 'command', command: 'printf "not-json"', everyMinutes: 5 },
      { cwd: process.cwd(), signal: controller.signal, maxEvents: 10 },
    )
    expect(badJson.ok).toBe(false)

    const failed = await probeCommand(
      { kind: 'command', command: 'echo boom >&2; exit 2', everyMinutes: 5 },
      { cwd: process.cwd(), signal: controller.signal, maxEvents: 10 },
    )
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toContain('boom')
  })

  it('polls unseen Gmail messages and advances watermark in probeMail', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/batch/')) {
        return new Response('no batch', { status: 404 })
      }
      if (url.includes('/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'msg-1' }, { id: 'msg-2' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/messages/msg-1')) {
        return new Response(
          JSON.stringify({
            id: 'msg-1',
            threadId: 'thr-1',
            internalDate: '1700000001000',
            snippet: 'Old message',
            payload: { headers: [{ name: 'Subject', value: 'Already seen' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          id: 'msg-2',
          threadId: 'thr-2',
          internalDate: '1700000002000',
          snippet: 'Buyer opened a dispute',
          payload: {
            headers: [
              { name: 'Date', value: new Date(1700000002000).toUTCString() },
              { name: 'From', value: 'alerts@example.com' },
              { name: 'Subject', value: 'New claim #991' },
            ],
            body: { data: Buffer.from('Claim body text').toString('base64url') },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await probeMail(
      { kind: 'mail', query: 'from:alerts@example.com', everyMinutes: 5 },
      { watermark: 0, seenKeys: ['msg-1'] },
      {
        getTokens: async () => ({
          ok: true as const,
          value: { accessToken: 'token-123', expiresAt: Date.now() + 60_000 },
        }),
        signal: new AbortController().signal,
        maxEvents: 10,
        now: 1700000002000,
      },
    )

    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.events).toHaveLength(1)
      expect(outcome.events[0]).toMatchObject({
        key: 'msg-2',
        summary: 'New claim #991 — alerts@example.com',
      })
      expect(outcome.nextWatermark).toBe(1700000002000)
    }
  })

  it('extracts webhook paths, strips sensitive headers, and creates deterministic fallback keys', () => {
    const first = normalizeWebhookEvent(
      { kind: 'webhook', secretHash: 'a'.repeat(64), keyPath: 'event.id', summaryPath: 'event.title' },
      { event: { id: 'ord-7', title: 'Order refunded' } },
      {
        'content-type': 'application/json',
        authorization: 'Bearer secret',
        'x-milo-hook-secret': 'secret',
        cookie: 'sid=1',
        'x-signature': 'sig-ok',
      },
      5000,
    )
    expect(first.key).toBe('ord-7')
    expect(first.summary).toBe('Order refunded')
    const headers = (first.payload as { headers: Record<string, string> }).headers
    expect(headers).toEqual({ 'content-type': 'application/json', 'x-signature': 'sig-ok' })

    const unnamedA = normalizeWebhookEvent(
      { kind: 'webhook', secretHash: 'a'.repeat(64) },
      { count: 1 },
      {},
      100,
    )
    const unnamedB = normalizeWebhookEvent(
      { kind: 'webhook', secretHash: 'a'.repeat(64) },
      { count: 1 },
      {},
      200,
    )
    expect(unnamedA.key).toBe(unnamedB.key)
  })
})

describe('TriggerRunner', () => {
  it('runs a bot turn per event in per-item mode and batches in digest mode', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'Triage Bot', instructions: 'Categorize claims.' })
    const { runtime, prompts, newSessionCalls } = fakeTriggerRuntime({
      crew,
      triggers,
      answer: (prompt) => (prompt.includes('Item B') ? 'Summary B' : 'Summary A'),
    })
    const delivered: OutgoingMessage[] = []
    let now = 10_000
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async (_trigger, _bot, msg) => {
        delivered.push(msg)
      },
      log: () => {},
      now: () => now,
      pollIntervalMs: 60_000,
    })

    const cmdScript = `node -e 'process.stdout.write(JSON.stringify({ items: [{ key: "a", summary: "Item A" }, { key: "b", summary: "Item B" }] }))'`
    const perItem = await triggers.create({
      botId: bot.id,
      name: 'Per-item watcher',
      source: { kind: 'command', command: cmdScript, everyMinutes: 1 },
      mode: 'per-item',
      target: { gateway: 'telegram', chatId: 'chat-1' },
      allow: ['read_file'],
    }, now)

    now += 60_000
    await runner.start()
    await runner.settle()

    expect(prompts).toHaveLength(2)
    expect(newSessionCalls[0]).toMatchObject({ botId: bot.id, grantedTools: ['read_file'] })
    expect(delivered).toHaveLength(2)

    await triggers.remove(perItem.trigger.id)

    const digest = await triggers.create({
      botId: bot.id,
      name: 'Digest watcher',
      source: { kind: 'command', command: cmdScript, everyMinutes: 1 },
      mode: 'digest',
      target: { gateway: 'web', chatId: 'main' },
    }, now)
    now += 60_000
    await (runner as unknown as { scheduleTick(): Promise<void> }).scheduleTick()
    await runner.settle()

    expect(prompts).toHaveLength(3)
    expect(prompts[2]).toContain('Item A')
    expect(prompts[2]).toContain('Item B')
    expect(triggers.get(digest.trigger.id)?.runs[0]).toMatchObject({ eventCount: 2, result: 'completed' })
    runner.stop()
  })

  it('suppresses delivery when a silent trigger answers with the silent marker', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'Quiet Bot' })
    const { runtime } = fakeTriggerRuntime({ crew, triggers, answer: SILENT })
    const delivered: OutgoingMessage[] = []
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async (_t, _b, msg) => {
        delivered.push(msg)
      },
      log: () => {},
    })

    const created = await triggers.create({
      botId: bot.id,
      name: 'Silent ping',
      source: { kind: 'schedule', when: { kind: 'every', minutes: 10 } },
      silent: true,
      target: { gateway: 'web', chatId: 'main' },
    })
    const outcome = await runner.fireNow(created.trigger.id)
    expect(outcome.ok).toBe(true)
    expect(delivered).toHaveLength(0)
    expect(triggers.get(created.trigger.id)?.runs[0]).toMatchObject({ result: 'silent' })
  })

  it('auto-pauses after consecutive sensor failures and notifies the target once paused', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'Health Bot' })
    const { runtime } = fakeTriggerRuntime({ crew, triggers })
    const delivered: OutgoingMessage[] = []
    let now = 1_000
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async (_t, _b, msg) => {
        delivered.push(msg)
      },
      log: () => {},
      now: () => now,
      pollIntervalMs: 60_000,
    })

    const created = await triggers.create({
      botId: bot.id,
      name: 'Broken sensor',
      source: { kind: 'command', command: 'echo fail >&2; exit 1', everyMinutes: 1 },
      target: { gateway: 'telegram', chatId: 'chat-9' },
    }, now)

    await runner.start()
    await runner.settle()
    for (let i = 0; i < TRIGGER_CIRCUIT_BREAKER_THRESHOLD; i += 1) {
      now += 60_000
      await (runner as unknown as { scheduleTick(): Promise<void> }).scheduleTick()
      await runner.settle()
    }

    const stored = triggers.get(created.trigger.id)
    expect(stored?.enabled).toBe(false)
    expect(stored?.state.consecutiveErrors).toBe(TRIGGER_CIRCUIT_BREAKER_THRESHOLD)
    expect(stored?.state.autoPausedReason).toContain('Paused automatically')
    expect(delivered.some((msg) => msg.routine?.failed && msg.text?.includes('Paused automatically'))).toBe(true)
    runner.stop()
  })
})

describe('bot_trigger tool, HTTP webhooks, and /crew trigger commands', () => {
  it('enforces approval rules and executes trigger actions through bot_trigger', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'ML Bot' })
    const ctx = {
      cwd: dir,
      signal: new AbortController().signal,
      crew,
      triggers,
      availableTools: createToolRegistry().list().map((tool) => tool.name),
      origin: { gateway: 'web', chatId: 'main' },
      testTriggerSource: async () => ({
        ok: true as const,
        events: [{ key: 'k1', occurredAt: 1000, summary: 'Sample claim', payload: { id: 1 } }],
      }),
    }

    expect(botTriggerTool.requiresConfirmation?.({ action: 'test', sourceKind: 'command', command: 'ls' })).toBe(true)
    expect(botTriggerTool.requiresConfirmation?.({ action: 'test', id: 't1', __existingSourceKind: 'command' } as never)).toBe(true)
    expect(botTriggerTool.requiresConfirmation?.({ action: 'create', sourceKind: 'schedule', allow: [] })).toBe(false)
    expect(botTriggerTool.requiresConfirmation?.({ action: 'create', sourceKind: 'mail', allow: ['gmail_search'] })).toBe(true)
    expect(botTriggerTool.requiresConfirmation?.({ action: 'remove', id: 't1' })).toBe(true)

    expect(summarizeToolCall({
      action: 'test',
      id: 't1',
      __triggerName: 'Check dir',
      __botName: 'ML Bot',
      __existingSourceKind: 'command',
      __existingCommand: 'ls -la',
    }, 'bot_trigger')).toContain('Command: ls -la')

    const deniedSend = await botTriggerTool.execute({
      action: 'create',
      botId: bot.id,
      name: 'Unsafe',
      sourceKind: 'schedule',
      every: '10m',
      allow: ['gmail_send'],
    }, ctx)
    expect(deniedSend.isError).toBe(true)

    const tested = await botTriggerTool.execute({
      action: 'test',
      sourceKind: 'mail',
      query: 'subject:claim',
    }, ctx)
    expect(tested.isError).toBeFalsy()
    expect(tested.content).toContain('Sample claim')

    const created = await botTriggerTool.execute({
      action: 'create',
      botId: bot.id,
      name: 'Hook',
      sourceKind: 'webhook',
      allow: ['read_file'],
    }, ctx)
    expect(created.content).toContain('/api/hooks/')
    expect(created.content).toContain('Webhook secret (shown once):')
    const triggerId = triggers.list()[0]!.id

    const paused = await botTriggerTool.execute({ action: 'pause', id: triggerId }, ctx)
    expect(paused.content).toContain('Paused')

    const rotated = await botTriggerTool.execute({ action: 'rotate_secret', id: triggerId }, ctx)
    expect(rotated.content).toContain('New webhook secret')

    const removed = await botTriggerTool.execute({ action: 'remove', id: triggerId }, ctx)
    expect(removed.content).toContain('Removed')
    expect(triggers.list()).toHaveLength(0)
  })

  it('serves POST /api/hooks/<id> with auth checks, pause guards, and deduplication', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'Webhook Bot' })
    const created = await triggers.create({
      botId: bot.id,
      name: 'ML Webhook',
      source: { kind: 'webhook', keyPath: 'id', summaryPath: 'topic' },
      target: { gateway: 'none' },
    })
    const { runtime } = fakeTriggerRuntime({ crew, triggers, answer: 'Categorized.' })
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      deliver: async () => {},
      log: () => {},
    })
    await runner.start()

    const mockWebRuntime = {
      onSessionsChanged: () => () => {},
      onWorkChanged: () => () => {},
      onSessionFolderChanged: () => () => {},
      triggers,
    } as never
    const server = await startWebServer({
      runtime: mockWebRuntime,
      cwd: dir,
      host: '127.0.0.1',
      port: 0,
      token: 'web-token',
      onWebhook: (id, secret, body, headers) => runner.handleWebhook(id, secret, body, headers),
    })
    servers.push(server)
    const port = Number(new URL(server.url).port)
    const base = `http://127.0.0.1:${port}`

    const missingAuth = await fetch(`${base}/api/hooks/${created.trigger.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'e1', topic: 'claims' }),
    })
    expect(missingAuth.status).toBe(401)

    const unknown = await fetch(`${base}/api/hooks/missing-id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: '{}',
    })
    expect(unknown.status).toBe(404)

    const accepted = await fetch(`${base}/api/hooks/${created.trigger.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-milo-hook-secret': created.webhookSecret!,
      },
      body: JSON.stringify({ id: 'e1', topic: 'claims' }),
    })
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toMatchObject({ accepted: true, duplicate: false })
    await runner.settle()

    const duplicate = await fetch(`${base}/api/hooks/${created.trigger.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.webhookSecret!}`,
      },
      body: JSON.stringify({ id: 'e1', topic: 'claims' }),
    })
    expect(duplicate.status).toBe(202)
    expect(await duplicate.json()).toEqual({ accepted: false, duplicate: true })

    await triggers.setEnabled(created.trigger.id, false)
    const pausedRes = await fetch(`${base}/api/hooks/${created.trigger.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.webhookSecret!}`,
      },
      body: JSON.stringify({ id: 'e2', topic: 'claims' }),
    })
    expect(pausedRes.status).toBe(409)
    runner.stop()
  })

  it('handles /crew triggers, /crew trigger actions, and single-bot trigger display', async () => {
    const { triggers, crew } = setup()
    const bot = await crew.create({ name: 'Watcher' })
    const created = await triggers.create({
      botId: bot.id,
      name: 'Mail alerts',
      source: { kind: 'mail', query: 'label:alerts', everyMinutes: 5 },
      target: { gateway: 'none' },
    })

    const { toTriggerView } = await import('../src/core/triggers/index.js')
    const ctx = {
      crew: () => crew.list({ includeArchived: true }),
      listTriggers: (botId?: string) => triggers.list(botId ? { botId } : undefined).map(toTriggerView),
      controlTrigger: async (id: string, action: 'pause' | 'resume') =>
        toTriggerView(await triggers.setEnabled(id, action === 'resume')),
      testTrigger: async () => ({
        ok: true as const,
        events: [{ key: '1', occurredAt: 1000, summary: 'Alert #1', payload: {} }],
      }),
      removeTrigger: async (id: string) => toTriggerView(await triggers.remove(id)),
    }

    const listed = await handleCommand('/crew triggers', ctx)
    expect(listed.reply).toContain('Mail alerts')
    expect(listed.reply).toContain('active')

    const botDetail = await handleCommand(`/crew ${bot.id}`, ctx)
    expect(botDetail.reply).toContain('Triggers:')
    expect(botDetail.reply).toContain('Mail alerts')

    const paused = await handleCommand(`/crew trigger pause ${created.trigger.id}`, ctx)
    expect(paused.reply).toContain('paused')

    const tested = await handleCommand(`/crew trigger test ${created.trigger.id}`, ctx)
    expect(tested.reply).toContain('Alert #1')

    const invalid = await handleCommand(`/crew trigger invalid ${created.trigger.id}`, ctx)
    expect(invalid.reply).toContain('Usage: /crew trigger pause|resume|test|remove <id>.')

    const removed = await handleCommand(`/crew trigger remove ${created.trigger.id}`, ctx)
    expect(removed.reply).toContain('Removed trigger')
  })
})

describe('read-only MCP triggers', () => {
  it('allows only configured read-only tools on enabled MCP servers', async () => {
    const mcp = new McpServers({
      config: {
        servers: {
          ml: {
            command: 'node',
            args: ['-e', ''],
            env: {},
            enabled: true,
            readOnly: ['list_claims'],
            timeoutMs: 5000,
          },
          disabled: {
            command: 'node',
            args: ['-e', ''],
            env: {},
            enabled: false,
            readOnly: ['list_claims'],
            timeoutMs: 5000,
          },
        },
      },
      cache: { servers: {} },
      cwd: process.cwd(),
    })

    expect(mcp.isReadOnlyTool('ml', 'list_claims')).toBe(true)
    expect(mcp.isReadOnlyTool('ml', 'close_claim')).toBe(false)
    expect(mcp.isReadOnlyTool('disabled', 'list_claims')).toBe(false)

    await expect(
      mcp.callReadOnlyTool('ml', 'close_claim', {}, new AbortController().signal),
    ).rejects.toThrow('readOnly')

    const denied = await probeMcp(
      { kind: 'mcp', server: 'ml', tool: 'close_claim', everyMinutes: 5 },
      { mcp, signal: new AbortController().signal, maxEvents: 10 },
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error).toContain('readOnly')
  })

  it('extracts JSON items by paths and hashes plain text output in probeMcp', async () => {
    const mockMcp = {
      isReadOnlyTool: () => true,
      callReadOnlyTool: vi
        .fn()
        .mockResolvedValueOnce({
          structuredContent: {
            data: {
              claims: [
                { claimId: 'c-101', title: 'Damaged item' },
                { claimId: 'c-102', title: 'Missing part' },
              ],
            },
          },
        })
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Two open disputes need attention\nDetails below' }],
        })
        .mockResolvedValueOnce({
          isError: true,
          content: [{ type: 'text', text: 'Rate limited' }],
        }),
    }

    const structured = await probeMcp(
      {
        kind: 'mcp',
        server: 'ml',
        tool: 'list_claims',
        itemsPath: 'data.claims',
        keyField: 'claimId',
        summaryField: 'title',
        everyMinutes: 5,
      },
      { mcp: mockMcp, signal: new AbortController().signal, maxEvents: 10, now: 5000 },
    )
    expect(structured).toEqual({
      ok: true,
      events: [
        { key: 'c-101', occurredAt: 5000, summary: 'Damaged item', payload: { claimId: 'c-101', title: 'Damaged item' } },
        { key: 'c-102', occurredAt: 5000, summary: 'Missing part', payload: { claimId: 'c-102', title: 'Missing part' } },
      ],
    })

    const plainText = await probeMcp(
      { kind: 'mcp', server: 'ml', tool: 'status_text', everyMinutes: 5 },
      { mcp: mockMcp, signal: new AbortController().signal, maxEvents: 10, now: 6000 },
    )
    expect(plainText.ok).toBe(true)
    if (plainText.ok) {
      expect(plainText.events).toHaveLength(1)
      expect(plainText.events[0]).toMatchObject({
        summary: 'Two open disputes need attention',
        payload: 'Two open disputes need attention\nDetails below',
      })
      expect(plainText.events[0]!.key).toMatch(/^mcp:[a-f0-9]{24}$/)
    }

    const errored = await probeMcp(
      { kind: 'mcp', server: 'ml', tool: 'list_claims', everyMinutes: 5 },
      { mcp: mockMcp, signal: new AbortController().signal, maxEvents: 10 },
    )
    expect(errored).toEqual({ ok: false, error: 'Rate limited' })
  })

  it('creates and polls an MCP trigger through bot_trigger and TriggerRunner', async () => {
    const { dir, triggers, crew } = setup()
    const bot = await crew.create({ name: 'MCP Triage' })
    const { runtime, prompts } = fakeTriggerRuntime({ crew, triggers, answer: 'Categorized MCP claim.' })
    const mockMcp = {
      isReadOnlyTool: (server: string, tool: string) => server === 'ml' && tool === 'list_claims',
      callReadOnlyTool: vi.fn(async () => ({
        content: [{ type: 'text', text: JSON.stringify([{ id: 'mc-1', summary: 'Wrong color' }]) }],
      })),
    }

    const created = await botTriggerTool.execute(
      {
        action: 'create',
        botId: bot.id,
        name: 'ML MCP claims',
        sourceKind: 'mcp',
        server: 'ml',
        tool: 'list_claims',
        everyMinutes: 1,
      },
      {
        cwd: dir,
        signal: new AbortController().signal,
        crew,
        triggers,
        origin: { gateway: 'web', chatId: 'main' },
      },
    )
    expect(created.isError).toBeFalsy()
    expect(created.content).toContain('MCP ml/list_claims')

    let now = Date.now() + 60_000
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: dir,
      mcp: mockMcp,
      deliver: async () => {},
      log: () => {},
      now: () => now,
      pollIntervalMs: 60_000,
    })
    await runner.start()
    await runner.settle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Wrong color')

    now += 60_000
    await (runner as unknown as { scheduleTick(): Promise<void> }).scheduleTick()
    await runner.settle()
    expect(prompts).toHaveLength(1)
    runner.stop()
  })
})

