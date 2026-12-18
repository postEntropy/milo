import {
  chatGptStatus,
  forgetChatGptAccount,
  switchChatGptAccount,
  type ChatGptAccountSummary,
} from '../chatgpt/auth.js'
import { readAuth, readConfig, saveAuth } from '../config/load.js'
import type { Auth, ProviderKeyAccount } from '../config/schema.js'

/**
 * Secret-free summary of a provider account (OAuth or API key) shown across
 * CLI, Web UI, and iOS. Never carries raw API keys or OAuth tokens.
 */
export interface ProviderAccountSummary {
  id: string
  providerId: string
  kind: 'oauth' | 'key'
  label: string
  detail?: string
  active: boolean
  expiresAt?: number
}

export type AddProviderAccountResult =
  | { ok: true; account: ProviderAccountSummary; accounts: ProviderAccountSummary[] }
  | { ok: false; error: string }

export type SwitchProviderAccountResult =
  | { ok: true; account: ProviderAccountSummary; accounts: ProviderAccountSummary[] }
  | { ok: false; error: string }

export type RemoveProviderAccountResult =
  | { ok: true; removedId: string; accounts: ProviderAccountSummary[] }
  | { ok: false; error: string }

function maskKeySuffix(apiKey: string): string | undefined {
  const trimmed = apiKey.trim()
  if (trimmed.length <= 4) return undefined
  return `••••${trimmed.slice(-4)}`
}

function slugifyAccountId(label: string): string {
  return label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
}

function nextAccountId(label: string, existing: readonly ProviderKeyAccount[]): string {
  const taken = new Set(existing.map((item) => item.id))
  const base = slugifyAccountId(label) || 'account'
  if (!taken.has(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

function resolveKeyAccountsState(
  auth: Auth,
  providerId: string,
): { accounts: ProviderKeyAccount[]; activeId: string | undefined } {
  const stored = auth.providerAccounts?.[providerId] ?? []
  const seen = new Set<string>()
  const accounts: ProviderKeyAccount[] = []
  for (const entry of stored) {
    const id = entry.id.trim()
    const apiKey = entry.apiKey.trim()
    if (!id || !apiKey || seen.has(id)) continue
    seen.add(id)
    accounts.push({
      id,
      label: entry.label.trim() || id,
      apiKey,
    })
  }

  const legacyKey = auth.providers[providerId]?.trim()
  if (accounts.length === 0 && legacyKey) {
    const migrated: ProviderKeyAccount = { id: 'default', label: 'Default', apiKey: legacyKey }
    return { accounts: [migrated], activeId: 'default' }
  }
  if (accounts.length === 0) return { accounts: [], activeId: undefined }

  const configuredActiveId = auth.providerActiveAccount?.[providerId]
  const active =
    (configuredActiveId ? accounts.find((item) => item.id === configuredActiveId) : undefined) ??
    (legacyKey ? accounts.find((item) => item.apiKey === legacyKey) : undefined) ??
    accounts[0]!
  return { accounts, activeId: active.id }
}

function writeKeyAccountsState(
  auth: Auth,
  providerId: string,
  accounts: ProviderKeyAccount[],
  activeId: string | undefined,
): void {
  if (accounts.length === 0) {
    clearProviderKeysInAuth(auth, providerId)
    return
  }
  const active = (activeId ? accounts.find((item) => item.id === activeId) : undefined) ?? accounts[0]!
  auth.providerAccounts ??= {}
  auth.providerAccounts[providerId] = accounts
  auth.providerActiveAccount ??= {}
  auth.providerActiveAccount[providerId] = active.id
  auth.providers[providerId] = active.apiKey
}

/**
 * Updates the active key for `providerId` in `auth` while keeping `providerAccounts`
 * and `providerActiveAccount` synchronized. Used by single-key secret writes.
 */
export function syncProviderKeyInAuth(auth: Auth, providerId: string, apiKey: string): void {
  const trimmed = apiKey.trim()
  if (!trimmed) return
  const { accounts, activeId } = resolveKeyAccountsState(auth, providerId)
  if (accounts.length === 0) {
    writeKeyAccountsState(auth, providerId, [{ id: 'default', label: 'Default', apiKey: trimmed }], 'default')
    return
  }
  const targetId = activeId ?? accounts[0]!.id
  const next = accounts.map((item) => (item.id === targetId ? { ...item, apiKey: trimmed } : item))
  writeKeyAccountsState(auth, providerId, next, targetId)
}

/** Removes all stored keys and accounts for `providerId` from `auth`. */
export function clearProviderKeysInAuth(auth: Auth, providerId: string): void {
  delete auth.providers[providerId]
  if (auth.providerAccounts) {
    delete auth.providerAccounts[providerId]
    if (Object.keys(auth.providerAccounts).length === 0) delete auth.providerAccounts
  }
  if (auth.providerActiveAccount) {
    delete auth.providerActiveAccount[providerId]
    if (Object.keys(auth.providerActiveAccount).length === 0) delete auth.providerActiveAccount
  }
}

function toKeySummary(
  providerId: string,
  account: ProviderKeyAccount,
  activeId: string | undefined,
): ProviderAccountSummary {
  const detail = maskKeySuffix(account.apiKey)
  return {
    id: account.id,
    providerId,
    kind: 'key',
    label: account.label,
    ...(detail ? { detail } : {}),
    active: account.id === activeId,
  }
}

function toChatGptSummary(account: ChatGptAccountSummary): ProviderAccountSummary {
  return {
    id: account.accountId,
    providerId: 'chatgpt',
    kind: 'oauth',
    label: account.email ?? account.accountId,
    ...(account.planName ? { detail: account.planName } : {}),
    active: account.active,
    ...(account.expiresAt !== undefined ? { expiresAt: account.expiresAt } : {}),
  }
}

function matchKeyAccount(accounts: readonly ProviderKeyAccount[], target: string): ProviderKeyAccount | undefined {
  const trimmed = target.trim()
  if (!trimmed) return undefined
  const byId = accounts.find((item) => item.id === trimmed)
  if (byId) return byId
  const lower = trimmed.toLowerCase()
  return accounts.find((item) => item.id.toLowerCase() === lower || item.label.toLowerCase() === lower)
}

function matchChatGptAccount(
  accounts: readonly ChatGptAccountSummary[],
  target: string,
): ChatGptAccountSummary | undefined {
  const trimmed = target.trim()
  if (!trimmed) return undefined
  const byId = accounts.find((item) => item.accountId === trimmed)
  if (byId) return byId
  const byWorkspace = accounts.filter((item) => item.accountId.split(':')[0] === trimmed)
  if (byWorkspace.length === 1) return byWorkspace[0]
  const lower = trimmed.toLowerCase()
  const byEmail = accounts.filter((item) => item.email?.toLowerCase() === lower)
  return byEmail.length === 1 ? byEmail[0] : undefined
}

function formatKeyAccountChoices(accounts: readonly ProviderKeyAccount[]): string {
  return accounts.map((item) => `${item.label} (${item.id})`).join(', ')
}

function formatChatGptAccountChoices(accounts: readonly ChatGptAccountSummary[]): string {
  return accounts.map((item) => `${item.email ?? item.accountId} (${item.accountId})`).join(', ')
}

/** Secret-free list of accounts for one provider (`chatgpt` or any API-key provider). */
export function listProviderAccounts(providerId: string): ProviderAccountSummary[] {
  const id = providerId.trim()
  if (!id) return []
  if (id === 'chatgpt') {
    return chatGptStatus().accounts.map(toChatGptSummary)
  }
  const auth = readAuth()
  const { accounts, activeId } = resolveKeyAccountsState(auth, id)
  return accounts.map((item) => toKeySummary(id, item, activeId))
}

/** Secret-free map of all providers that have at least one saved account. */
export function listAllProviderAccounts(): Record<string, ProviderAccountSummary[]> {
  const auth = readAuth()
  const config = readConfig()
  const ids = new Set<string>([
    ...Object.keys(config?.providers ?? {}),
    ...Object.keys(auth.providers),
    ...Object.keys(auth.providerAccounts ?? {}),
    'chatgpt',
  ])
  const result: Record<string, ProviderAccountSummary[]> = {}
  for (const id of ids) {
    if (id === 'chatgpt') {
      const chatGptAccounts = chatGptStatus().accounts.map(toChatGptSummary)
      if (chatGptAccounts.length > 0) result.chatgpt = chatGptAccounts
      continue
    }
    const { accounts, activeId } = resolveKeyAccountsState(auth, id)
    if (accounts.length > 0) {
      result[id] = accounts.map((item) => toKeySummary(id, item, activeId))
    }
  }
  return result
}

/** Adds a named API-key account to a provider and optionally activates it (default: true). */
export function addProviderKeyAccount(
  providerId: string,
  input: { label: string; apiKey: string; activate?: boolean },
): AddProviderAccountResult {
  const id = providerId.trim()
  if (!id) return { ok: false, error: 'Choose a provider.' }
  if (id === 'chatgpt') {
    return { ok: false, error: 'ChatGPT uses OAuth sign-in rather than API keys.' }
  }

  const label = typeof input.label === 'string' ? input.label.trim() : ''
  if (!label) return { ok: false, error: 'Enter an account label.' }
  if (/[\r\n]/.test(label)) return { ok: false, error: 'Account label must fit on one line.' }
  if (label.length > 80) return { ok: false, error: 'Account label must be 80 characters or fewer.' }

  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (!apiKey) return { ok: false, error: 'Enter an API key.' }
  if (/[\r\n]/.test(apiKey)) return { ok: false, error: 'API key must fit on one line.' }

  const auth = readAuth()
  const { accounts, activeId } = resolveKeyAccountsState(auth, id)
  const accountId = nextAccountId(label, accounts)
  const entry: ProviderKeyAccount = { id: accountId, label, apiKey }
  const nextAccounts = [...accounts, entry]
  const nextActiveId = input.activate === false && activeId ? activeId : entry.id
  writeKeyAccountsState(auth, id, nextAccounts, nextActiveId)
  saveAuth(auth)

  const summaries = nextAccounts.map((item) => toKeySummary(id, item, nextActiveId))
  const added = summaries.find((item) => item.id === entry.id)!
  return { ok: true, account: added, accounts: summaries }
}

/** Switches the active account for either `chatgpt` or an API-key provider. */
export function switchProviderAccount(providerId: string, accountId: string): SwitchProviderAccountResult {
  const id = providerId.trim()
  if (!id) return { ok: false, error: 'Choose a provider.' }
  const target = accountId.trim()

  if (id === 'chatgpt') {
    const status = chatGptStatus()
    if (status.accounts.length === 0) {
      return { ok: false, error: 'No ChatGPT accounts are signed in.' }
    }
    if (!target) {
      return {
        ok: false,
        error: `Choose a ChatGPT account. Valid accounts: ${formatChatGptAccountChoices(status.accounts)}.`,
      }
    }
    const matched = matchChatGptAccount(status.accounts, target)
    if (!matched) {
      return {
        ok: false,
        error: `Unknown ChatGPT account "${target}". Valid accounts: ${formatChatGptAccountChoices(status.accounts)}.`,
      }
    }
    const switched = switchChatGptAccount(matched.accountId)
    if (!switched.ok) return { ok: false, error: switched.error }
    const accounts = chatGptStatus().accounts.map(toChatGptSummary)
    const active = accounts.find((item) => item.id === matched.accountId) ?? accounts.find((item) => item.active)!
    return { ok: true, account: active, accounts }
  }

  const auth = readAuth()
  const { accounts } = resolveKeyAccountsState(auth, id)
  if (accounts.length === 0) {
    return { ok: false, error: `No saved accounts for "${id}".` }
  }
  if (!target) {
    return {
      ok: false,
      error: `Choose an account for "${id}". Valid accounts: ${formatKeyAccountChoices(accounts)}.`,
    }
  }
  const matched = matchKeyAccount(accounts, target)
  if (!matched) {
    return {
      ok: false,
      error: `Unknown account "${target}" for "${id}". Valid accounts: ${formatKeyAccountChoices(accounts)}.`,
    }
  }
  writeKeyAccountsState(auth, id, accounts, matched.id)
  saveAuth(auth)

  const summaries = accounts.map((item) => toKeySummary(id, item, matched.id))
  const active = summaries.find((item) => item.id === matched.id)!
  return { ok: true, account: active, accounts: summaries }
}

/** Removes an account (defaulting to the active one) and promotes the next remaining account if needed. */
export function removeProviderAccount(providerId: string, accountId?: string): RemoveProviderAccountResult {
  const id = providerId.trim()
  if (!id) return { ok: false, error: 'Choose a provider.' }

  if (id === 'chatgpt') {
    const status = chatGptStatus()
    if (status.accounts.length === 0) {
      return { ok: false, error: 'No ChatGPT accounts are signed in.' }
    }
    let targetId = status.activeAccountId ?? status.accounts[0]!.accountId
    if (accountId?.trim()) {
      const matched = matchChatGptAccount(status.accounts, accountId)
      if (!matched) {
        return {
          ok: false,
          error: `Unknown ChatGPT account "${accountId.trim()}". Valid accounts: ${formatChatGptAccountChoices(status.accounts)}.`,
        }
      }
      targetId = matched.accountId
    }
    forgetChatGptAccount(targetId)
    return {
      ok: true,
      removedId: targetId,
      accounts: chatGptStatus().accounts.map(toChatGptSummary),
    }
  }

  const auth = readAuth()
  const { accounts, activeId } = resolveKeyAccountsState(auth, id)
  if (accounts.length === 0) {
    return { ok: false, error: `No saved accounts for "${id}".` }
  }
  let target = activeId ? accounts.find((item) => item.id === activeId) : accounts[0]!
  if (accountId?.trim()) {
    const matched = matchKeyAccount(accounts, accountId)
    if (!matched) {
      return {
        ok: false,
        error: `Unknown account "${accountId.trim()}" for "${id}". Valid accounts: ${formatKeyAccountChoices(accounts)}.`,
      }
    }
    target = matched
  }
  if (!target) {
    return { ok: false, error: `No saved accounts for "${id}".` }
  }

  const remaining = accounts.filter((item) => item.id !== target.id)
  const nextActiveId = activeId && activeId !== target.id ? activeId : remaining[0]?.id
  writeKeyAccountsState(auth, id, remaining, nextActiveId)
  saveAuth(auth)

  return {
    ok: true,
    removedId: target.id,
    accounts: remaining.map((item) => toKeySummary(id, item, nextActiveId)),
  }
}
