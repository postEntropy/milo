import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'milo-google-accounts-'))
process.env.MILO_HOME = home

const { AuthSchema, ConfigSchema, emptyAuth } = await import('../src/core/config/schema.js')
const { readAuth, saveAuth, saveConfig, updateAuth } = await import('../src/core/config/load.js')
const {
  isGoogleAccountName,
  listGoogleAccounts,
  listNamedGoogleAccounts,
  resolveGoogleAccount,
} = await import('../src/core/google/accounts.js')
const { GoogleTokenPool, tokenSource } = await import('../src/core/google/access.js')
const { TOKEN_ENDPOINT } = await import('../src/core/google/oauth.js')
const { runGoogle } = await import('../src/bin/google.js')
const {
  buildBotExecutionContext,
  prepareBotEnvironmentUpdate,
  resolveBotEnvironment,
  validateTriggerSensorForBot,
} = await import('../src/core/bot-environment.js')
const { createToolRegistry } = await import('../src/core/tools/index.js')
const { describeTriggerSource } = await import('../src/core/triggers/format.js')
const { testTriggerSource } = await import('../src/core/triggers/sensors.js')
const { TriggerRunner } = await import('../src/core/triggers/runner.js')
const { TriggerStore } = await import('../src/core/triggers/store.js')
const { CrewStore } = await import('../src/core/crew.js')
const { AgentRuntime } = await import('../src/core/runtime.js')
const { createMemory } = await import('../src/core/memory/index.js')
const { MemorySessionStore } = await import('../src/core/sessions/index.js')
const { BackgroundTaskRunner, BackgroundTaskStore } = await import('../src/core/background-tasks.js')
const { WebTriggerSettings } = await import('../src/gateways/web/settings/triggers.js')
const { botTriggerTool } = await import('../src/core/tools/bot-trigger.js')
const { createGmailWriteTools } = await import('../src/core/tools/mail-actions.js')
const { summarizeToolCall } = await import('../src/core/tools/permission.js')
const { isGoogleEnabled } = await import('../src/core/google/state.js')

const realFetch = globalThis.fetch

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const fakeProvider = {
  id: 'fake',
  name: 'Fake',
  async complete() {
    return { text: 'ok', toolCalls: [] }
  },
}

function makeAccount(overrides: Partial<{
  clientId: string
  clientSecret: string
  refreshToken: string
  email: string
  connectedAt: string
  access: 'none' | 'modify' | 'compose' | 'send'
}> = {}) {
  return {
    clientId: overrides.clientId ?? 'cid',
    clientSecret: overrides.clientSecret ?? 'csecret',
    refreshToken: overrides.refreshToken ?? 'rt-default',
    email: overrides.email ?? 'default@example.com',
    connectedAt: overrides.connectedAt ?? '2026-12-01T10:00:00.000Z',
    access: overrides.access ?? 'none',
  }
}

beforeEach(() => {
  rmSync(path.join(home, 'auth.json'), { force: true })
  saveConfig(
    ConfigSchema.parse({
      provider: 'fake',
      model: 'fake-1',
      providers: { fake: { baseURL: 'https://fake.local/v1' } },
      gateways: {},
      google: { enabled: true },
      permissions: { mode: 'ask', allow: [], deny: [], jevThreshold: 0.35, jevTimeoutMs: 1500 },
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('named Google accounts', () => {
  it('validates account slugs and rejects "default" and invalid formats', () => {
    expect(isGoogleAccountName('work')).toBe(true)
    expect(isGoogleAccountName('ml-store-1')).toBe(true)
    expect(isGoogleAccountName('a')).toBe(true)
    expect(isGoogleAccountName('default')).toBe(false)
    expect(isGoogleAccountName('Work')).toBe(false)
    expect(isGoogleAccountName('1work')).toBe(false)
    expect(isGoogleAccountName('work_1')).toBe(false)
    expect(isGoogleAccountName('')).toBe(false)
    expect(isGoogleAccountName('a'.repeat(33))).toBe(false)
  })

  it('resolves named accounts strictly without falling back to default', () => {
    const auth = {
      ...emptyAuth(),
      google: makeAccount({ refreshToken: 'rt-main', email: 'main@example.com' }),
      googleAccounts: {
        work: makeAccount({ refreshToken: 'rt-work', email: 'work@example.com', access: 'modify' }),
      },
    }

    expect(resolveGoogleAccount(auth)?.refreshToken).toBe('rt-main')
    expect(resolveGoogleAccount(auth, 'work')?.refreshToken).toBe('rt-work')
    expect(resolveGoogleAccount(auth, 'missing')).toBeNull()
    expect(resolveGoogleAccount(auth, 'default')).toBeNull()

    expect(listGoogleAccounts(auth).map((entry) => ({ name: entry.name, isDefault: entry.isDefault, email: entry.email }))).toEqual([
      { name: 'default', isDefault: true, email: 'main@example.com' },
      { name: 'work', isDefault: false, email: 'work@example.com' },
    ])
    expect(listNamedGoogleAccounts(auth)).toEqual([
      { name: 'work', email: 'work@example.com', access: 'modify' },
    ])
  })

  it('writes rotated refresh tokens to auth.googleAccounts[name] without touching auth.google', async () => {
    const auth = {
      ...emptyAuth(),
      google: makeAccount({ refreshToken: 'rt-default-orig', email: 'main@example.com' }),
      googleAccounts: {
        work: makeAccount({ refreshToken: 'rt-work-old', email: 'work@example.com' }),
      },
    }
    saveAuth(auth)

    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).startsWith(TOKEN_ENDPOINT)) {
        return jsonResponse({ access_token: 'at-work', expires_in: 3600, refresh_token: 'rt-work-new' })
      }
      throw new Error(`unexpected fetch: ${String(input)}`)
    })

    const getToken = tokenSource({ ...auth.googleAccounts.work }, 'work')
    const got = await getToken()
    expect(got.ok).toBe(true)

    const updated = readAuth()
    expect(updated.google?.refreshToken).toBe('rt-default-orig')
    expect(updated.googleAccounts?.work?.refreshToken).toBe('rt-work-new')
  })

  it('reports an actionable error naming the missing account', async () => {
    const getToken = tokenSource(null, 'sales')
    const got = await getToken()
    expect(got.ok).toBe(false)
    if (!got.ok) {
      expect(got.error).toContain('milo google connect --account sales')
    }
  })

  it('supports connect --account (reusing default OAuth app), status, and forget --account', async () => {
    saveAuth({
      ...emptyAuth(),
      google: makeAccount({ clientId: 'shared-cid', clientSecret: 'shared-secret', refreshToken: 'rt-main', email: 'main@example.com' }),
    })

    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        const body = String(init?.body ?? '')
        expect(body).toContain('client_id=shared-cid')
        expect(body).toContain('client_secret=shared-secret')
        return jsonResponse({ access_token: 'at-ops', expires_in: 3600, refresh_token: 'rt-ops' })
      }
      if (url.includes('/profile')) {
        return jsonResponse({ emailAddress: 'ops@example.com' })
      }
      return realFetch(input, init)
    })

    const out: string[] = []
    const err: string[] = []
    let hitLoopback = false
    const connectPromise = runGoogle(['google', 'connect', '--account', 'ops', '--access', 'modify'], {
      out: (line) => {
        out.push(line)
        if (!hitLoopback && line.includes('https://accounts.google.com/')) {
          const match = /https:\/\/accounts\.google\.com\/\S+/.exec(line)
          if (match) {
            hitLoopback = true
            const rawUrl = match[0].split('\u0007')[0]!.split('\u001b')[0]!
            const consentUrl = new URL(rawUrl)
            const redirect = new URL(consentUrl.searchParams.get('redirect_uri')!)
            const state = consentUrl.searchParams.get('state')!
            void realFetch(`${redirect.origin}/?code=code-1&state=${encodeURIComponent(state)}`)
          }
        }
      },
      err: (line) => err.push(line),
      ask: async () => '',
      askHidden: async () => '',
    })

    const code = await connectPromise
    expect(code).toBe(0)
    expect(err).toEqual([])

    const afterConnect = readAuth()
    expect(afterConnect.google?.refreshToken).toBe('rt-main')
    expect(afterConnect.googleAccounts?.ops?.email).toBe('ops@example.com')
    expect(afterConnect.googleAccounts?.ops?.access).toBe('modify')
    expect(afterConnect.googleAccounts?.ops?.clientId).toBe('shared-cid')

    const statusOut: string[] = []
    await runGoogle(['google', 'status'], { out: (line) => statusOut.push(line), err: (line) => statusOut.push(line) })
    expect(statusOut.join('\n')).toContain('Named accounts:')
    expect(statusOut.join('\n')).toContain('ops (ops@example.com)')

    const forgetOut: string[] = []
    const forgetCode = await runGoogle(['google', 'forget', '--account', 'ops'], {
      out: (line) => forgetOut.push(line),
      err: (line) => forgetOut.push(line),
    })
    expect(forgetCode).toBe(0)
    expect(readAuth().google?.refreshToken).toBe('rt-main')
    expect(readAuth().googleAccounts).toBeUndefined()
  })

  it('rejects invalid account names on connect and forget', async () => {
    const err: string[] = []
    const code = await runGoogle(['google', 'connect', '--account', 'default'], {
      out: () => {},
      err: (line) => err.push(line),
    })
    expect(code).toBe(1)
    expect(err[0]).toContain('Invalid account name "default"')

    const forgetErr: string[] = []
    const forgetCode = await runGoogle(['google', 'forget', '--account', 'BadName'], {
      out: () => {},
      err: (line) => forgetErr.push(line),
    })
    expect(forgetCode).toBe(1)
    expect(forgetErr[0]).toContain('Invalid account name "BadName"')
  })

  it('rejects reserved account names and preserves valid siblings when parsing malformed googleAccounts entries', () => {
    for (const reserved of ['default', 'none', 'constructor', 'prototype', 'toString', 'valueOf']) {
      expect(isGoogleAccountName(reserved)).toBe(false)
    }

    const parsed = AuthSchema.parse({
      providers: {},
      gateways: {},
      search: {},
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com' }),
        bad: { clientId: 'only-id' },
        constructor: makeAccount({ refreshToken: 'rt-bad' }),
        none: makeAccount({ refreshToken: 'rt-bad2' }),
      },
    })
    expect(parsed.googleAccounts?.store1?.refreshToken).toBe('rt-store1')
    expect(Object.hasOwn(parsed.googleAccounts ?? {}, 'bad')).toBe(false)
    expect(Object.hasOwn(parsed.googleAccounts ?? {}, 'constructor')).toBe(false)
    expect(Object.hasOwn(parsed.googleAccounts ?? {}, 'none')).toBe(false)
  })

  it('rejects malformed CLI flags before touching auth.json and supports --account=value and status --account', async () => {
    saveAuth({
      ...emptyAuth(),
      google: makeAccount({ refreshToken: 'rt-default', email: 'main@example.com' }),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com', access: 'send' }),
      },
    })

    for (const badArgs of [
      ['google', 'forget', '--account'],
      ['google', 'forget', '--account', '--other'],
      ['google', 'forget', '--acount', 'store1'],
      ['google', 'forget', '--account', 'store1', 'extra'],
      ['google', 'forget', '--account', 'store1', '--account', 'store1'],
    ]) {
      const err: string[] = []
      const code = await runGoogle(badArgs, { out: () => {}, err: (line) => err.push(line) })
      expect(code).toBe(1)
      expect(err.length).toBeGreaterThan(0)
    }

    // Stored grants remain untouched after every rejected invocation.
    expect(readAuth().google?.refreshToken).toBe('rt-default')
    expect(readAuth().googleAccounts?.store1?.refreshToken).toBe('rt-store1')

    const statusOut: string[] = []
    const statusErr: string[] = []
    const statusCode = await runGoogle(['google', 'status', '--account=store1'], {
      out: (line) => statusOut.push(line),
      err: (line) => statusErr.push(line),
    })
    expect(statusCode).toBe(0)
    expect(statusOut.join('\n')).toContain('store1@example.com')

    const missingCode = await runGoogle(['google', 'status', '--account', 'missing'], {
      out: () => {},
      err: () => {},
    })
    expect(missingCode).toBe(1)

    const forgetCode = await runGoogle(['google', 'forget', '--account=store1'], {
      out: () => {},
      err: () => {},
    })
    expect(forgetCode).toBe(0)
    expect(readAuth().googleAccounts).toBeUndefined()
    expect(readAuth().google?.refreshToken).toBe('rt-default')
  })

  it('does not overwrite a reconnected refresh token when an older refresh finishes later', async () => {
    saveAuth({
      ...emptyAuth(),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-old', email: 'store1@example.com' }),
      },
    })

    let releaseRefresh!: () => void
    const refreshStarted = new Promise<void>((resolve) => {
      vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0]) => {
        if (String(input).startsWith(TOKEN_ENDPOINT)) {
          resolve()
          await new Promise<void>((done) => { releaseRefresh = done })
          return jsonResponse({ access_token: 'at-stale', expires_in: 3600, refresh_token: 'rt-stale-rotated' })
        }
        throw new Error(`unexpected fetch: ${String(input)}`)
      })
    })

    const accountCopy = { ...readAuth().googleAccounts!.store1! }
    const getToken = tokenSource(accountCopy, 'store1')
    const inflight = getToken()
    await refreshStarted

    await updateAuth((auth) => {
      auth.googleAccounts!.store1 = {
        ...auth.googleAccounts!.store1!,
        refreshToken: 'rt-reconnected',
      }
    })

    releaseRefresh()
    const got = await inflight
    expect(got.ok).toBe(true)
    expect(readAuth().googleAccounts?.store1?.refreshToken).toBe('rt-reconnected')
    expect(accountCopy.refreshToken).toBe('rt-old')
  })

  it('uses named-account recovery commands and checks mismatched access tiers independently', async () => {
    const defaultReadOnly = makeAccount({ refreshToken: 'rt-default', access: 'none' })
    const store1Send = makeAccount({ refreshToken: 'rt-store1', access: 'send' })

    const defaultSend = createGmailWriteTools(defaultReadOnly).find((tool) => tool.name === 'gmail_send')!
    const store1SendTool = createGmailWriteTools(store1Send, 'store1').find((tool) => tool.name === 'gmail_send')!
    const store1ModifyTool = createGmailWriteTools(makeAccount({ refreshToken: 'rt-store1', access: 'none' }), 'store1')
      .find((tool) => tool.name === 'gmail_modify')!

    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        const rt = new URLSearchParams(String(init?.body ?? '')).get('refresh_token')
        return jsonResponse({ access_token: `at-${rt}`, expires_in: 3600 })
      }
      if (url.includes('/messages/send')) {
        return jsonResponse({ id: 'msg-1' })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const deniedDefault = await defaultSend.execute(
      { to: 'a@example.com', subject: 'Hi', body: 'Hello' },
      { cwd: home, signal: new AbortController().signal },
    )
    expect(deniedDefault.isError).toBe(true)
    expect(deniedDefault.content).toContain('milo google connect --access send')

    const allowedStore1 = await store1SendTool.execute(
      { to: 'a@example.com', subject: 'Hi', body: 'Hello' },
      { cwd: home, signal: new AbortController().signal },
    )
    expect(allowedStore1.isError).toBeUndefined()

    const deniedNamed = await store1ModifyTool.execute(
      { id: 'm1', op: 'archive' },
      { cwd: home, signal: new AbortController().signal },
    )
    expect(deniedNamed.isError).toBe(true)
    expect(deniedNamed.content).toContain('milo google connect --account store1 --access modify')

    expect(
      summarizeToolCall({ to: 'a@example.com', subject: 'Order', body: 'Body', __googleAccount: 'store1' }, 'gmail_send'),
    ).toContain('Account: store1')
    expect(
      summarizeToolCall({ id: 'm1', op: 'archive', __googleAccount: 'store1' }, 'gmail_modify'),
    ).toContain('(account: store1)')

    expect(isGoogleEnabled({ kind: 'off' })).toBe(false)
    expect(isGoogleEnabled({ kind: 'wanted' })).toBe(true)
    expect(isGoogleEnabled({ kind: 'connected', enabled: false, access: 'none' })).toBe(false)
    expect(isGoogleEnabled({ kind: 'connected', enabled: true, access: 'none' })).toBe(true)
  })
})

describe('bot environment googleAccount', () => {
  it('validates googleAccount against connected named accounts and supports clearing', () => {
    const rejected = prepareBotEnvironmentUpdate(
      undefined,
      { googleAccount: 'missing' },
      { googleAccounts: [{ name: 'work' }] },
    )
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error).toContain('Unknown Google account "missing"')

    const accepted = prepareBotEnvironmentUpdate(
      undefined,
      { googleAccount: 'work' },
      { googleAccounts: [{ name: 'work' }] },
    )
    expect(accepted.ok).toBe(true)
    if (accepted.ok) expect(accepted.value?.googleAccount).toBe('work')

    const cleared = prepareBotEnvironmentUpdate(
      { googleAccount: 'work' },
      { googleAccount: null },
      { googleAccounts: [{ name: 'work' }] },
    )
    expect(cleared.ok).toBe(true)
    if (cleared.ok) expect(cleared.value).toBeNull()
  })

  it('fails resolution when a bot pins a missing account or Google is disabled', () => {
    const bot = {
      id: 'b1',
      name: 'Ops',
      createdAt: 1,
      assignments: [],
      environment: { googleAccount: 'ops' },
    }
    const disabled = resolveBotEnvironment({
      bot,
      runtime: {
        provider: fakeProvider as never,
        model: 'fake-1',
        cwd: home,
        googleEnabled: false,
        resolveGoogleAccount: () => makeAccount({ refreshToken: 'rt-ops' }),
      },
    })
    expect(disabled.ok).toBe(false)
    if (!disabled.ok) expect(disabled.error).toContain('Google is disabled')

    const missing = resolveBotEnvironment({
      bot,
      runtime: {
        provider: fakeProvider as never,
        model: 'fake-1',
        cwd: home,
        googleEnabled: true,
        resolveGoogleAccount: () => null,
      },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('milo google connect --account ops')
  })

  it('binds a bot Gmail tools to the bot named account tokens', async () => {
    const defaultAccount = makeAccount({ refreshToken: 'rt-default', email: 'main@example.com' })
    const workAccount = makeAccount({ refreshToken: 'rt-work', email: 'work@example.com' })
    const bot = {
      id: 'b-work',
      name: 'Work Bot',
      createdAt: 1,
      assignments: [],
      environment: { googleAccount: 'work' },
    }
    const resolved = resolveBotEnvironment({
      bot,
      runtime: {
        provider: fakeProvider as never,
        model: 'fake-1',
        cwd: home,
        googleEnabled: true,
        resolveGoogleAccount: (name) => (name === 'work' ? workAccount : defaultAccount),
      },
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return

    const baseRegistry = createToolRegistry({ google: { account: defaultAccount, classifier: null } })
    const ctx = buildBotExecutionContext({ baseRegistry, resolved: resolved.value })

    const seenRefreshTokens: string[] = []
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        seenRefreshTokens.push(new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '')
        return jsonResponse({ access_token: 'at-work', expires_in: 3600 })
      }
      if (url.includes('/messages?')) {
        return jsonResponse({ messages: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const searchTool = ctx.registry.get('gmail_search')!
    const result = await searchTool.execute({ query: 'is:unread' }, { cwd: home, signal: new AbortController().signal })
    expect(result.isError).toBeUndefined()
    expect(seenRefreshTokens).toEqual(['rt-work'])
  })
})

describe('mail trigger account routing', () => {
  it('formats mail trigger source label with account when set', () => {
    expect(describeTriggerSource({ kind: 'mail', query: 'from:alerts', everyMinutes: 5, account: 'ops' }))
      .toBe('Every 5m · Gmail [ops]: from:alerts')
    expect(describeTriggerSource({ kind: 'mail', query: 'from:alerts', everyMinutes: 5 }))
      .toBe('Every 5m · Gmail: from:alerts')
  })

  it('uses source.account over bot.environment.googleAccount and rejects excluded tools or missing accounts', () => {
    const accounts: Record<string, ReturnType<typeof makeAccount>> = {
      work: makeAccount({ refreshToken: 'rt-work', email: 'work@example.com' }),
    }
    const resolve = (name?: string) => (name ? (accounts[name] ?? null) : makeAccount())

    const botWithWork = { name: 'Work', environment: { googleAccount: 'work' } }
    const inherited = validateTriggerSensorForBot(
      botWithWork,
      { kind: 'mail', query: 'is:unread', everyMinutes: 5 },
      { resolveGoogleAccount: resolve },
    )
    expect(inherited).toEqual({ ok: true, value: { googleAccount: 'work' } })

    const missingOverride = validateTriggerSensorForBot(
      botWithWork,
      { kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'billing' },
      { resolveGoogleAccount: resolve },
    )
    expect(missingOverride.ok).toBe(false)
    if (!missingOverride.ok) expect(missingOverride.error).toContain('billing')

    const deniedBot = { name: 'NoMail', environment: { tools: { mode: 'deny' as const, names: ['gmail_read'] } } }
    const denied = validateTriggerSensorForBot(
      deniedBot,
      { kind: 'mail', query: 'is:unread', everyMinutes: 5 },
      { resolveGoogleAccount: resolve },
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error).toContain('gmail_read')
  })

  it('does not fall back to default tokens when a named account is requested in testTriggerSource', async () => {
    const defaultToken = vi.fn(async () => ({ ok: true as const, value: { accessToken: 'at-default', expiresAt: Date.now() + 60_000 } }))
    const outcome = await testTriggerSource(
      { kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'missing' },
      {
        cwd: home,
        getGoogleTokens: defaultToken,
      },
    )
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error).toContain('missing')
    expect(defaultToken).not.toHaveBeenCalled()
  })

  it('polls scheduled mail triggers using the bot named account via TriggerRunner', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'milo-trigger-multi-google-'))
    const auth = {
      ...emptyAuth(),
      google: makeAccount({ refreshToken: 'rt-default', email: 'default@example.com' }),
      googleAccounts: {
        work: makeAccount({ refreshToken: 'rt-work', email: 'work@example.com' }),
      },
    }
    saveAuth(auth)

    const seenRefreshTokens: string[] = []
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        seenRefreshTokens.push(new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '')
        return jsonResponse({ access_token: 'at-work', expires_in: 3600 })
      }
      if (url.includes('/messages?')) {
        return jsonResponse({ messages: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const crew = new CrewStore(path.join(workDir, 'crew.json'))
    const triggers = new TriggerStore(path.join(workDir, 'triggers.json'))
    const bot = await crew.create({ name: 'Work Mail Bot', environment: { googleAccount: 'work' } })
    const { trigger } = await triggers.create({
      botId: bot.id,
      name: 'Inbox watcher',
      source: { kind: 'mail', query: 'is:unread', everyMinutes: 5 },
      target: { gateway: 'none' },
    })

    const runtime = new AgentRuntime({
      provider: fakeProvider as never,
      model: 'fake-1',
      system: 'test',
      registry: createToolRegistry(),
      memory: createMemory({ derive: false, prune: false }, path.join(workDir, 'memory')),
      store: new MemorySessionStore(),
      cwd: workDir,
      crew,
      triggers,
      google: { kind: 'connected', enabled: true, access: 'none', email: 'default@example.com' },
      resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name),
    })

    const pool = new GoogleTokenPool(readAuth)
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: workDir,
      getGoogleTokensFor: (account) => pool.forAccount(account),
      deliver: async () => {},
      log: () => {},
      now: () => trigger.state.nextCheckAt! + 1000,
    })

    await runner.start()
    await runner.settle()
    runner.stop()

    expect(seenRefreshTokens).toEqual(['rt-work'])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('rejects conflicting source.account on pinned bot, refuses missing trigger owner, and supports WebTriggerSettings botId validation', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'milo-trigger-boundary-'))
    saveAuth({
      ...emptyAuth(),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com' }),
        store2: makeAccount({ refreshToken: 'rt-store2', email: 'store2@example.com' }),
      },
    })

    const crew = new CrewStore(path.join(workDir, 'crew.json'))
    const triggers = new TriggerStore(path.join(workDir, 'triggers.json'))
    const bot = await crew.create({ name: 'Store1 Bot', environment: { googleAccount: 'store1' } })

    const conflict = validateTriggerSensorForBot(
      bot,
      { kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'store2' },
      { googleEnabled: true, resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name) },
    )
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error).toContain('conflicts with bot')

    const seenRefreshTokens: string[] = []
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        seenRefreshTokens.push(new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '')
        return jsonResponse({ access_token: 'at-store1', expires_in: 3600 })
      }
      if (url.includes('/messages?')) {
        return jsonResponse({ messages: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const pool = new GoogleTokenPool(readAuth)
    const runtime = new AgentRuntime({
      provider: fakeProvider as never,
      model: 'fake-1',
      system: 'test',
      registry: createToolRegistry(),
      memory: createMemory({ derive: false, prune: false }, path.join(workDir, 'memory')),
      store: new MemorySessionStore(),
      cwd: workDir,
      crew,
      triggers,
      google: { kind: 'wanted' },
      resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name),
      testTriggerSource: (source, opts) =>
        testTriggerSource(source, {
          cwd: opts?.cwd ?? workDir,
          account: opts?.account,
          getGoogleTokensFor: (account) => pool.forAccount(account),
        }),
    })

    const webTriggers = new WebTriggerSettings(runtime, workDir)
    const okOutcome = await webTriggers.testTrigger({
      botId: bot.id,
      sourceKind: 'mail',
      query: 'is:unread',
      everyMinutes: 5,
    })
    expect(okOutcome).toEqual({ ok: true, events: [] })
    expect(seenRefreshTokens).toEqual(['rt-store1'])

    await expect(
      webTriggers.testTrigger({
        botId: 'does-not-exist',
        sourceKind: 'mail',
        query: 'is:unread',
        everyMinutes: 5,
      }),
    ).rejects.toThrow('No bot has that id.')

    const { trigger } = await triggers.create({
      botId: bot.id,
      name: 'Orphaned',
      source: { kind: 'mail', query: 'is:unread', everyMinutes: 5 },
      target: { gateway: 'none' },
    })
    await crew.remove(bot.id)

    await expect(webTriggers.testTrigger({ id: trigger.id })).rejects.toThrow(
      'The Crew bot owning this trigger no longer exists.',
    )

    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: workDir,
      getGoogleTokensFor: (account) => pool.forAccount(account),
      deliver: async () => {},
      log: () => {},
      now: () => trigger.state.nextCheckAt! + 1000,
    })
    await runner.start()
    await runner.settle()
    runner.stop()

    expect(triggers.get(trigger.id)?.state.lastError).toBe('The Crew bot owning this trigger no longer exists.')
    rmSync(workDir, { recursive: true, force: true })
  })

  it('supports account-only bot_trigger updates including clearing account back to default', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'milo-trigger-account-update-'))
    saveAuth({
      ...emptyAuth(),
      google: makeAccount({ refreshToken: 'rt-default', email: 'default@example.com' }),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com' }),
        store2: makeAccount({ refreshToken: 'rt-store2', email: 'store2@example.com' }),
      },
    })
    const crew = new CrewStore(path.join(workDir, 'crew.json'))
    const triggers = new TriggerStore(path.join(workDir, 'triggers.json'))
    const bot = await crew.create({ name: 'Helper' })
    const { trigger } = await triggers.create({
      botId: bot.id,
      name: 'Mail watch',
      source: { kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'store1' },
      target: { gateway: 'none' },
    })

    const ctx = {
      cwd: workDir,
      signal: new AbortController().signal,
      crew,
      triggers,
      resolveGoogleAccount: (name?: string) => resolveGoogleAccount(readAuth(), name),
    }

    const res1 = await botTriggerTool.execute({ action: 'update', id: trigger.id, account: 'store2' }, ctx)
    expect(res1.isError).toBeUndefined()
    expect(triggers.get(trigger.id)?.source).toEqual({ kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'store2' })

    const res2 = await botTriggerTool.execute({ action: 'update', id: trigger.id, account: '' }, ctx)
    expect(res2.isError).toBeUndefined()
    expect(triggers.get(trigger.id)?.source).toEqual({ kind: 'mail', query: 'is:unread', everyMinutes: 5 })
    rmSync(workDir, { recursive: true, force: true })
  })

  it('routes direct Session, @mention, sync task, and BackgroundTaskRunner to the effective Google account', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'milo-session-multi-google-'))
    saveAuth({
      ...emptyAuth(),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com' }),
        store2: makeAccount({ refreshToken: 'rt-store2', email: 'store2@example.com' }),
      },
    })

    const seenRefreshTokens: string[] = []
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        seenRefreshTokens.push(new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '')
        return jsonResponse({ access_token: 'at-ok', expires_in: 3600 })
      }
      if (url.includes('/messages?')) {
        return jsonResponse({ messages: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    let turn = 0
    const scriptedProvider = {
      id: 'fake',
      name: 'Fake',
      async *stream() {
        turn += 1
        if (turn === 1) {
          yield { type: 'tool-call', id: 'c1', name: 'gmail_search', args: { query: 'is:unread' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text-delta', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const crew = new CrewStore(path.join(workDir, 'crew.json'))
    const unpinnedBot = await crew.create({ name: 'Helper', handle: 'helper' })
    const pinnedBot = await crew.create({ name: 'Store2', handle: 'store2', environment: { googleAccount: 'store2' } })
    const bgStore = new BackgroundTaskStore(path.join(workDir, 'background-tasks.json'))

    const runtime = new AgentRuntime({
      provider: scriptedProvider as never,
      model: 'fake-1',
      system: 'test',
      registry: createToolRegistry({ google: { account: null, classifier: null } }),
      memory: createMemory({ derive: false, prune: false }, path.join(workDir, 'memory')),
      store: new MemorySessionStore(),
      cwd: workDir,
      crew,
      backgroundTasks: bgStore,
      google: { kind: 'wanted' },
      resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name),
    })

    // 1. Direct session pinned to store1 (named-only installation: auth.google is absent).
    turn = 0
    const direct = await runtime.newSession({ gateway: 'web', chatId: 'direct-1' }, 'Direct', { googleAccount: 'store1' })
    for await (const _ of direct.send('check mail')) { /* drain */ }
    expect(seenRefreshTokens).toEqual(['rt-store1'])

    // 2. @mention to pinned bot uses store2.
    seenRefreshTokens.length = 0
    turn = 0
    const mention = await runtime.newSession({ gateway: 'web', chatId: 'mention-1' }, 'Mention', { googleAccount: 'store1' })
    for await (const _ of mention.send(`@${pinnedBot.handle} check mail`)) { /* drain */ }
    expect(seenRefreshTokens).toEqual(['rt-store2'])

    // 3. Sync task to unpinned bot inherits parent Session's store1.
    seenRefreshTokens.length = 0
    let syncStep = 0
    const taskProvider = {
      id: 'fake',
      name: 'Fake',
      async *stream() {
        syncStep += 1
        if (syncStep === 1) {
          yield {
            type: 'tool-call',
            id: 't1',
            name: 'task',
            args: { description: 'check', prompt: 'search mail', botId: unpinnedBot.id },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (syncStep === 2) {
          yield { type: 'tool-call', id: 'g1', name: 'gmail_search', args: { query: 'is:unread' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text-delta', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const taskRuntime = new AgentRuntime({
      provider: taskProvider as never,
      model: 'fake-1',
      system: 'test',
      registry: createToolRegistry({ google: { account: null, classifier: null } }),
      memory: createMemory({ derive: false, prune: false }, path.join(workDir, 'memory2')),
      store: new MemorySessionStore(),
      cwd: workDir,
      crew,
      google: { kind: 'wanted' },
      resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name),
    })
    const parent = await taskRuntime.newSession({ gateway: 'web', chatId: 'parent-1' }, 'Parent', { googleAccount: 'store1' })
    for await (const _ of parent.send('delegate')) { /* drain */ }
    expect(seenRefreshTokens).toEqual(['rt-store1'])

    // 4. Queued BackgroundTaskRunner forwards persisted googleAccount.
    seenRefreshTokens.length = 0
    turn = 0
    const queued = await bgStore.enqueue({
      name: 'BG Mail',
      description: 'check mail',
      prompt: 'check mail',
      botId: unpinnedBot.id,
      googleAccount: 'store1',
      allow: [],
      target: { gateway: 'none' },
      originSessionId: direct.id,
    })
    const bgRunner = new BackgroundTaskRunner({
      store: bgStore,
      runtime,
      deliver: async () => {},
      log: () => {},
    })
    await bgRunner.start()
    await bgRunner.settle()
    bgRunner.stop()
    expect(bgStore.get(queued.id)?.state).toBe('completed')
    expect(seenRefreshTokens).toEqual(['rt-store1'])

    // 5. Missing persisted googleAccount fails closed at execution time.
    const missingQueued = await bgStore.enqueue({
      name: 'BG Missing',
      description: 'check mail',
      prompt: 'check mail',
      botId: unpinnedBot.id,
      googleAccount: 'gone',
      allow: [],
      target: { gateway: 'none' },
      originSessionId: direct.id,
    })
    await bgRunner.start()
    await bgRunner.settle()
    bgRunner.stop()
    expect(bgStore.get(missingQueued.id)?.state).toBe('failed')
    expect(bgStore.get(missingQueued.id)?.failure).toContain('gone')

    rmSync(workDir, { recursive: true, force: true })
  })

  it('passes source.account to an unpinned bot during TriggerRunner.executeRun', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'milo-trigger-unpinned-'))
    saveAuth({
      ...emptyAuth(),
      googleAccounts: {
        store1: makeAccount({ refreshToken: 'rt-store1', email: 'store1@example.com' }),
      },
    })
    const seenRefreshTokens: string[] = []
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(TOKEN_ENDPOINT)) {
        seenRefreshTokens.push(new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '')
        return jsonResponse({ access_token: 'at-store1', expires_in: 3600 })
      }
      if (url.includes('/messages?')) {
        return jsonResponse({ messages: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    let turn = 0
    const scriptedProvider = {
      id: 'fake',
      name: 'Fake',
      async *stream() {
        turn += 1
        if (turn === 1) {
          yield { type: 'tool-call', id: 'g1', name: 'gmail_search', args: { query: 'is:unread' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text-delta', delta: 'checked' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const crew = new CrewStore(path.join(workDir, 'crew.json'))
    const triggers = new TriggerStore(path.join(workDir, 'triggers.json'))
    const unpinnedBot = await crew.create({ name: 'Unpinned Bot' })
    const { trigger } = await triggers.create({
      botId: unpinnedBot.id,
      name: 'Store1 watch',
      source: { kind: 'mail', query: 'is:unread', everyMinutes: 5, account: 'store1' },
      target: { gateway: 'none' },
    })
    const runtime = new AgentRuntime({
      provider: scriptedProvider as never,
      model: 'fake-1',
      system: 'test',
      registry: createToolRegistry({ google: { account: null, classifier: null } }),
      memory: createMemory({ derive: false, prune: false }, path.join(workDir, 'memory')),
      store: new MemorySessionStore(),
      cwd: workDir,
      crew,
      triggers,
      google: { kind: 'wanted' },
      resolveGoogleAccount: (name) => resolveGoogleAccount(readAuth(), name),
    })
    const pool = new GoogleTokenPool(readAuth)
    const runner = new TriggerRunner({
      store: triggers,
      runtime,
      cwd: workDir,
      getGoogleTokensFor: (account) => pool.forAccount(account),
      deliver: async () => {},
      log: () => {},
    })

    const fired = await runner.fireNow(trigger.id)
    expect(fired.ok).toBe(true)
    expect(seenRefreshTokens).toEqual(['rt-store1'])
    rmSync(workDir, { recursive: true, force: true })
  })
})
