import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'milo-provider-accounts-'))
process.env.MILO_HOME = home

const { readAuth, saveAuth, saveConfig } = await import('../src/core/config/load.js')
const { ConfigSchema } = await import('../src/core/config/schema.js')
const { saveSecret, removeSecret } = await import('../src/core/settings.js')
const { saveChatGptAccount, chatGptStatus, chatGptAccessToken, forgetChatGptAccount, switchChatGptAccount } =
  await import('../src/core/chatgpt/auth.js')
const { accountFromTokens, chatGptAccountKey } = await import('../src/core/chatgpt/token.js')
const {
  addProviderKeyAccount,
  listAllProviderAccounts,
  listProviderAccounts,
  removeProviderAccount,
  switchProviderAccount,
} = await import('../src/core/providers/accounts.js')
const { WebSettings } = await import('../src/gateways/web/settings.js')
const { AgentRuntime } = await import('../src/core/runtime.js')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.CODEX_HOME
  rmSync(home, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
})

describe('provider accounts (API-key providers)', () => {
  it('migrates a legacy single key on read and keeps auth.providers synced', () => {
    saveAuth({ providers: { openrouter: 'sk-legacy-1234' }, gateways: {}, search: {} })

    const listed = listProviderAccounts('openrouter')
    expect(listed).toEqual([
      {
        id: 'default',
        providerId: 'openrouter',
        kind: 'key',
        label: 'Default',
        detail: '••••1234',
        active: true,
      },
    ])

    const added = addProviderKeyAccount('openrouter', { label: 'Work', apiKey: 'sk-work-5678' })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    expect(added.account.id).toBe('work')
    expect(added.account.active).toBe(true)
    expect(added.accounts).toHaveLength(2)
    expect(readAuth().providers.openrouter).toBe('sk-work-5678')
  })

  it('switches accounts, rejects unknown accounts with valid choices, and promotes on removal', () => {
    addProviderKeyAccount('openai', { label: 'Personal', apiKey: 'sk-pers-1111' })
    addProviderKeyAccount('openai', { label: 'Work', apiKey: 'sk-work-2222' })
    expect(readAuth().providers.openai).toBe('sk-work-2222')

    const bad = switchProviderAccount('openai', 'missing')
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.error).toContain('Personal (personal)')
      expect(bad.error).toContain('Work (work)')
    }

    const switched = switchProviderAccount('openai', 'personal')
    expect(switched.ok).toBe(true)
    if (!switched.ok) return
    expect(switched.account.active).toBe(true)
    expect(readAuth().providers.openai).toBe('sk-pers-1111')

    const removed = removeProviderAccount('openai', 'personal')
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.removedId).toBe('personal')
    expect(removed.accounts).toHaveLength(1)
    expect(removed.accounts[0]?.id).toBe('work')
    expect(removed.accounts[0]?.active).toBe(true)
    expect(readAuth().providers.openai).toBe('sk-work-2222')

    const lastRemoved = removeProviderAccount('openai')
    expect(lastRemoved.ok).toBe(true)
    if (!lastRemoved.ok) return
    expect(lastRemoved.accounts).toEqual([])
    expect(readAuth().providers.openai).toBeUndefined()
  })

  it('keeps saveSecret and removeSecret in sync with providerAccounts', () => {
    saveSecret('providers', 'anthropic', 'sk-ant-first-1111')
    expect(listProviderAccounts('anthropic')).toHaveLength(1)

    saveSecret('providers', 'anthropic', 'sk-ant-second-2222')
    const afterUpdate = listProviderAccounts('anthropic')
    expect(afterUpdate).toHaveLength(1)
    expect(afterUpdate[0]?.detail).toBe('••••2222')

    removeSecret('providers', 'anthropic')
    expect(listProviderAccounts('anthropic')).toEqual([])
  })

  it('never leaks raw API keys or tokens in listAllProviderAccounts', () => {
    addProviderKeyAccount('openrouter', { label: 'Main', apiKey: 'sk-secret-value-9999' })
    saveChatGptAccount({
      accountId: 'acct-1',
      accessToken: 'oauth-access-secret',
      refreshToken: 'oauth-refresh-secret',
      email: 'user@example.com',
      planType: 'plus',
    })

    const serialized = JSON.stringify(listAllProviderAccounts())
    expect(serialized).not.toContain('sk-secret-value-9999')
    expect(serialized).not.toContain('oauth-access-secret')
    expect(serialized).not.toContain('oauth-refresh-secret')
    expect(serialized).toContain('••••9999')
    expect(serialized).toContain('user@example.com')
  })
})

describe('provider accounts (ChatGPT OAuth)', () => {
  it('migrates legacy auth.chatgpt and switches or removes accounts cleanly', () => {
    saveAuth({
      providers: {},
      gateways: {},
      search: {},
      chatgpt: {
        accountId: 'acct-legacy',
        accessToken: 'tok-legacy',
        refreshToken: 'ref-legacy',
        email: 'legacy@example.com',
        planType: 'plus',
      },
    })

    expect(listProviderAccounts('chatgpt')).toHaveLength(1)

    saveChatGptAccount({
      accountId: 'acct-work',
      accessToken: 'tok-work',
      refreshToken: 'ref-work',
      email: 'work@example.com',
      planType: 'pro',
    })

    const status = chatGptStatus()
    expect(status.accounts).toHaveLength(2)
    expect(status.activeAccountId).toBe('acct-work:work@example.com')

    const switched = switchProviderAccount('chatgpt', 'legacy@example.com')
    expect(switched.ok).toBe(true)
    if (!switched.ok) return
    expect(switched.account.id).toBe('acct-legacy:legacy@example.com')
    expect(readAuth().chatgpt?.accountId).toBe('acct-legacy')

    const removed = removeProviderAccount('chatgpt', 'acct-legacy')
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.accounts).toHaveLength(1)
    expect(removed.accounts[0]?.id).toBe('acct-work:work@example.com')
    expect(removed.accounts[0]?.active).toBe(true)
    expect(readAuth().chatgpt?.accountId).toBe('acct-work')
  })

  it('keeps two users in the same ChatGPT Team workspace distinct across add, switch, refresh, Codex mirror, and sign-out', async () => {
    const jwt = (payload: Record<string, unknown>): string => {
      const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
      return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.signature`
    }
    const workspaceId = '4c210be0-cc68-4049-af39-101dc2360f3c'
    const codexHome = path.join(home, 'codex-home')
    mkdirSync(codexHome, { recursive: true })
    process.env.CODEX_HOME = codexHome

    const userA = accountFromTokens({
      access_token: jwt({
        exp: Math.floor(Date.now() / 1000) - 60,
        'https://api.openai.com/auth': { chatgpt_account_id: workspaceId, chatgpt_user_id: 'user-aaa' },
      }),
      refresh_token: 'ref-a',
      id_token: jwt({
        email: 'garciagerytch@gmail.com',
        sub: 'google-oauth2|111',
        'https://api.openai.com/auth': {
          chatgpt_account_id: workspaceId,
          chatgpt_user_id: 'user-aaa',
          chatgpt_plan_type: 'team',
        },
      }),
    })
    const userB = accountFromTokens({
      access_token: jwt({
        exp: Math.floor(Date.now() / 1000) - 60,
        'https://api.openai.com/auth': { chatgpt_account_id: workspaceId, chatgpt_user_id: 'user-bbb' },
      }),
      refresh_token: 'ref-b',
      id_token: jwt({
        email: 'postentropyy@gmail.com',
        sub: 'google-oauth2|222',
        'https://api.openai.com/auth': {
          chatgpt_account_id: workspaceId,
          chatgpt_user_id: 'user-bbb',
          chatgpt_plan_type: 'team',
        },
      }),
    })

    // Seed Codex with User A's grant before adding User B.
    writeFileSync(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: userA.idToken,
          access_token: userA.accessToken,
          refresh_token: userA.refreshToken,
          account_id: workspaceId,
        },
      }),
    )

    saveChatGptAccount(userA)
    saveChatGptAccount(userB)

    const status = chatGptStatus()
    expect(status.accounts).toHaveLength(2)
    expect(status.accounts.map((a) => a.accountId)).toEqual([
      `${workspaceId}:user-aaa`,
      `${workspaceId}:user-bbb`,
    ])
    expect(status.activeAccountId).toBe(`${workspaceId}:user-bbb`)

    // Adding User B from the same Team workspace must not overwrite User A in Codex's auth.json.
    const codexStored = JSON.parse(readFileSync(path.join(codexHome, 'auth.json'), 'utf8')) as {
      tokens: { refresh_token: string }
    }
    expect(codexStored.tokens.refresh_token).toBe('ref-a')

    // Refresh error on User B stays isolated from User A.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }), { status: 401 })
    })
    await expect(chatGptAccessToken({ force: true })).rejects.toThrow('revoked')
    expect(chatGptStatus().error).toContain('revoked')

    // Switch to User A: User A has no refresh error and keeps a distinct state.
    const switchedToA = switchChatGptAccount(chatGptAccountKey(userA))
    expect(switchedToA.ok).toBe(true)
    expect(chatGptStatus().activeAccountId).toBe(`${workspaceId}:user-aaa`)
    expect(chatGptStatus().error).toBeUndefined()

    // Successful refresh on User A preserves userId and returns the raw workspace accountId for API headers.
    const freshAccessA = jwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: workspaceId, chatgpt_user_id: 'user-aaa' },
    })
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: freshAccessA, refresh_token: 'ref-a-2', expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const tokenRes = await chatGptAccessToken({ force: true })
    expect(tokenRes).toEqual({ token: freshAccessA, accountId: workspaceId })
    expect(chatGptStatus().accounts).toHaveLength(2)

    // Signing out User A leaves User B intact and promotes User B to active.
    const forgotten = forgetChatGptAccount(chatGptAccountKey(userA))
    expect(forgotten.removed).toHaveLength(1)
    expect(chatGptStatus().accounts).toHaveLength(1)
    expect(chatGptStatus().activeAccountId).toBe(`${workspaceId}:user-bbb`)
  })
})

describe('WebSettings provider account integration', () => {
  function makeSettings(providerId = 'openrouter') {
    const config = ConfigSchema.parse({
      provider: providerId,
      model: 'test-model',
      providers: {
        [providerId]: {
          name: providerId,
          baseURL: 'https://openrouter.ai/api/v1',
          wire: 'openai',
        },
      },
    })
    saveConfig(config)

    const active = { id: providerId }
    const runtime = new AgentRuntime({
      provider: { id: providerId, stream: async function* () {} },
      providerFor: () => ({ id: active.id, stream: async function* () {} }),
      providerSwitch: { use: (id) => { active.id = id; return true }, name: (id) => id },
      model: 'test-model',
      system: '',
      registry: { specs: () => [] } as never,
      memory: {
        remember: async () => undefined,
        recall: async () => [],
        list: async () => [],
        forget: async () => false,
      } as never,
      cwd: home,
    })
    const setDefaultProviderSpy = vi.spyOn(runtime, 'setDefaultProvider')
    const settings = new WebSettings(runtime, home)
    return { settings, setDefaultProviderSpy }
  }

  it('includes secret-free providerAccounts in overview and hot-reloads active provider on add/switch/remove', async () => {
    const { settings, setDefaultProviderSpy } = makeSettings('openrouter')

    await settings.handle('provider-account-add', {
      providerId: 'openrouter',
      label: 'Primary',
      apiKey: 'sk-or-primary-1111',
    })
    expect(setDefaultProviderSpy).toHaveBeenCalledWith('openrouter', 'test-model')

    await settings.handle('provider-account-add', {
      providerId: 'openrouter',
      label: 'Backup',
      apiKey: 'sk-or-backup-2222',
    })

    const overview = (await settings.handle('overview')) as {
      providerAccounts: Record<string, Array<{ id: string; label: string; active: boolean }>>
    }
    expect(JSON.stringify(overview)).not.toContain('sk-or-primary-1111')
    expect(JSON.stringify(overview)).not.toContain('sk-or-backup-2222')
    expect(overview.providerAccounts.openrouter).toHaveLength(2)
    expect(overview.providerAccounts.openrouter?.find((a) => a.active)?.id).toBe('backup')

    setDefaultProviderSpy.mockClear()
    await settings.handle('provider-account-switch', { providerId: 'openrouter', accountId: 'primary' })
    expect(setDefaultProviderSpy).toHaveBeenCalledWith('openrouter', 'test-model')
    expect(readAuth().providers.openrouter).toBe('sk-or-primary-1111')

    setDefaultProviderSpy.mockClear()
    await settings.handle('provider-account-remove', { providerId: 'openrouter', accountId: 'primary' })
    expect(setDefaultProviderSpy).toHaveBeenCalledWith('openrouter', 'test-model')
    expect(readAuth().providers.openrouter).toBe('sk-or-backup-2222')
  })

  it('starts a fresh device login when new: true even if already signed in, and skips Codex import after sign-out', async () => {
    const { settings } = makeSettings('openrouter')
    saveChatGptAccount({
      accountId: 'acct-existing',
      accessToken: 'tok-existing',
      refreshToken: 'ref-existing',
      email: 'existing@example.com',
      planType: 'plus',
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/accounts/deviceauth/usercode')) {
        return new Response(
          JSON.stringify({ device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: 5 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 400 })
    })

    const res = (await settings.handle('chatgpt-login', { mode: 'device', new: true })) as {
      userCode?: string
      device?: boolean
      signedIn?: boolean
    }
    expect(res.device).toBe(true)
    expect(res.userCode).toBe('ABCD-1234')
    expect(fetchSpy).toHaveBeenCalled()

    await settings.handle('chatgpt-logout', { all: true })
    expect(chatGptStatus().signedIn).toBe(false)

    // After explicit sign-out, chatgpt-login should open a fresh device flow without re-importing Codex.
    const afterLogout = (await settings.handle('chatgpt-login', { mode: 'device' })) as {
      userCode?: string
      device?: boolean
    }
    expect(afterLogout.device).toBe(true)
    expect(afterLogout.userCode).toBe('ABCD-1234')
  })
})
