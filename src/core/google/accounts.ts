/**
 * Named Google accounts: the single source of truth shared by auth, CLI,
 * Crew bot environments, and mail triggers.
 */
import type { Auth, GoogleAccount } from '../config/schema.js'
import { accessOf, type GoogleAccess } from './tiers.js'

const GOOGLE_ACCOUNT_NAME = /^[a-z][a-z0-9-]{0,31}$/
const RESERVED_GOOGLE_ACCOUNT_NAMES = new Set([
  'default',
  'none',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
])

export interface GoogleAccountSummary {
  name: string
  isDefault: boolean
  email?: string
  connectedAt?: string
  access: GoogleAccess
}

export interface NamedGoogleAccountSummary {
  name: string
  email?: string
  access: GoogleAccess
}

export function isGoogleAccountName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !RESERVED_GOOGLE_ACCOUNT_NAMES.has(value) &&
    GOOGLE_ACCOUNT_NAME.test(value)
  )
}

/**
 * Resolves the default Google account when `name` is undefined, or strictly the
 * named account from `auth.googleAccounts` when `name` is provided.
 *
 * A named account never falls back to `auth.google`.
 */
export function resolveGoogleAccount(auth: Auth, name?: string): GoogleAccount | null {
  if (name === undefined) return auth.google ?? null
  if (!isGoogleAccountName(name)) return null
  if (!auth.googleAccounts || !Object.hasOwn(auth.googleAccounts, name)) return null
  return auth.googleAccounts[name] ?? null
}

/** Lists all connected Google accounts (default first, then named sorted alphabetically). */
export function listGoogleAccounts(auth: Auth): GoogleAccountSummary[] {
  const result: GoogleAccountSummary[] = []
  if (auth.google?.refreshToken) {
    result.push({
      name: 'default',
      isDefault: true,
      ...(auth.google.email ? { email: auth.google.email } : {}),
      ...(auth.google.connectedAt ? { connectedAt: auth.google.connectedAt } : {}),
      access: accessOf(auth.google),
    })
  }
  const named = Object.entries(auth.googleAccounts ?? {})
    .filter(([name, account]) => isGoogleAccountName(name) && Boolean(account?.refreshToken))
    .sort(([left], [right]) => left.localeCompare(right))
  for (const [name, account] of named) {
    result.push({
      name,
      isDefault: false,
      ...(account.email ? { email: account.email } : {}),
      ...(account.connectedAt ? { connectedAt: account.connectedAt } : {}),
      access: accessOf(account),
    })
  }
  return result
}

/** Lists connected named Google accounts for `CrewEnvironmentOptions`. */
export function listNamedGoogleAccounts(auth: Auth): NamedGoogleAccountSummary[] {
  return listGoogleAccounts(auth)
    .filter((entry) => !entry.isDefault)
    .map(({ name, email, access }) => ({
      name,
      ...(email ? { email } : {}),
      access,
    }))
}
