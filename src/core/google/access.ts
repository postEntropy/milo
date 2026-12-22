import { updateAuth } from '../config/load.js'
import type { Auth, GoogleAccount } from '../config/schema.js'
import { resolveGoogleAccount } from './accounts.js'
import { refreshAccessToken, type GoogleOutcome, type GoogleTokens } from './oauth.js'

export type TokenSource = () => Promise<GoogleOutcome<GoogleTokens>>

function notConnectedError(accountName?: string): string {
  if (accountName) {
    return `Google account "${accountName}" is not connected — run \`milo google connect --account ${accountName}\` in a terminal first.`
  }
  return 'Milo is not connected to Google — `milo google connect` has to be run in a terminal first.'
}

/**
 * The access token for a call, shared by every Google tool of one runtime.
 *
 * A refresh is a round trip, and a turn that reads five things should pay for it
 * once. Concurrent callers share one in-flight refresh, and a rotated refresh
 * token updates both memory and disk under lock.
 */
export function tokenSource(account: GoogleAccount | null, accountName?: string): TokenSource {
  let cached: GoogleTokens | null = null
  let inflight: Promise<GoogleOutcome<GoogleTokens>> | null = null

  const refresh = async (): Promise<GoogleOutcome<GoogleTokens>> => {
    if (!account?.refreshToken) {
      return {
        ok: false,
        error: notConnectedError(accountName),
      }
    }
    const originalRefreshToken = account.refreshToken
    const fresh = await refreshAccessToken(account, accountName)
    if (!fresh.ok) return fresh
    cached = fresh.value
    // A rotated refresh token updates memory and disk only if the stored grant
    // still holds the exact refresh token we started refreshing with, so a
    // concurrent reconnect is never overwritten by a stale in-flight refresh.
    if (fresh.value.refreshToken && fresh.value.refreshToken !== originalRefreshToken) {
      let applied = false
      await updateAuth((auth) => {
        if (accountName !== undefined) {
          const stored = auth.googleAccounts && Object.hasOwn(auth.googleAccounts, accountName)
            ? auth.googleAccounts[accountName]
            : undefined
          if (!stored || stored.refreshToken !== originalRefreshToken) return
          auth.googleAccounts![accountName] = {
            ...stored,
            refreshToken: fresh.value.refreshToken!,
          }
          applied = true
        } else if (auth.google && auth.google.refreshToken === originalRefreshToken) {
          auth.google = { ...auth.google, refreshToken: fresh.value.refreshToken! }
          applied = true
        }
      })
      if (applied) {
        account.refreshToken = fresh.value.refreshToken
      }
    }
    return { ok: true, value: cached }
  }

  return async function token(): Promise<GoogleOutcome<GoogleTokens>> {
    if (!account?.refreshToken) {
      return {
        ok: false,
        error: notConnectedError(accountName),
      }
    }
    if (cached && cached.expiresAt > Date.now()) return { ok: true, value: cached }
    if (!inflight) {
      inflight = refresh().finally(() => {
        inflight = null
      })
    }
    return inflight
  }
}

/**
 * Resolves the `TokenSource` for a mail trigger without falling back to the
 * default account when a named account is requested.
 */
export function resolveMailTokenSource(
  account: string | undefined,
  options: {
    getGoogleTokens?: TokenSource
    getGoogleTokensFor?: (account?: string) => TokenSource | undefined
  },
): TokenSource | undefined {
  if (options.getGoogleTokensFor) return options.getGoogleTokensFor(account)
  return account === undefined ? options.getGoogleTokens : undefined
}

/**
 * Caches one `TokenSource` per Google account name, re-creating the entry if
 * the underlying refresh token on disk changed (for example, after reconnecting).
 */
export class GoogleTokenPool {
  private readonly sources = new Map<string, { refreshToken: string | undefined; source: TokenSource }>()

  constructor(private readonly readAuthFn: () => Auth) {}

  forAccount(name?: string): TokenSource | undefined {
    const key = name ?? ''
    const account = resolveGoogleAccount(this.readAuthFn(), name)
    if (!account?.refreshToken) {
      this.sources.delete(key)
      return undefined
    }
    const existing = this.sources.get(key)
    if (existing && existing.refreshToken === account.refreshToken) {
      return existing.source
    }
    const source = tokenSource({ ...account }, name)
    this.sources.set(key, { refreshToken: account.refreshToken, source })
    return source
  }
}
