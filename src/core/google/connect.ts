/**
 * The connect flow, from a client id and secret to a grant on disk.
 *
 * It lives here rather than in the command because two surfaces drive it — the
 * `milo google connect` verb and the setup screen — and they differ only in how
 * they ask and how they show the wait. The protocol is in `oauth.ts`; what this
 * adds is the order, the one place the grant is written, and the wording of the
 * failures that are the flow's own (a missing refresh token, an address Gmail
 * would not name).
 */
import { readConfig, saveConfig, updateAuth } from '../config/load.js'
import type { GoogleAccount } from '../config/schema.js'
import { isGoogleAccountName } from './accounts.js'
import { profile } from './gmail.js'
import { awaitCode, exchangeCode, newVerifier, scopesFor, type GoogleOutcome } from './oauth.js'
import type { GoogleAccess } from './tiers.js'

export interface ConnectResult {
  account: GoogleAccount
  /** True when the config had the tools off and the flow turned them on. */
  enabledInConfig: boolean
  /** Set when Gmail would not name the address: the grant works, the address is unknown. */
  warning?: string
}

export async function connectGoogle(request: {
  /** Optional named account slug (`auth.googleAccounts[accountName]`). Omit for the default account. */
  accountName?: string
  clientId: string
  clientSecret: string
  /**
   * The level the person chose. Required and never defaulted: the consent is the
   * one moment the grant is decided, and a flow that picked a level on its own
   * would be deciding something that is not its to decide.
   */
  access: GoogleAccess
  /**
   * Where the person is sent. The caller prints it, because a terminal and a
   * screen show an address differently — one wraps it in a clickable link.
   */
  onUrl(url: string): void
  timeoutMs?: number
}): Promise<GoogleOutcome<ConnectResult>> {
  if (request.accountName !== undefined && !isGoogleAccountName(request.accountName)) {
    return {
      ok: false,
      error: `Invalid Google account name "${request.accountName}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").`,
    }
  }
  const verifier = newVerifier()
  const answered = await awaitCode({
    clientId: request.clientId,
    verifier,
    access: request.access,
    onUrl: request.onUrl,
    ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
  })
  if (!answered.ok) return answered

  const tokens = await exchangeCode({
    account: { clientId: request.clientId, clientSecret: request.clientSecret },
    code: answered.value.code,
    redirectUri: answered.value.redirectUri,
    verifier,
  })
  if (!tokens.ok) return tokens

  if (!tokens.value.refreshToken) {
    // Worth its own words: without it nothing works after this process ends, and
    // the fix is in the Cloud project, not here.
    return {
      ok: false,
      error:
        'Google did not return a refresh token, so the connection would die with this command. ' +
        "Remove Milo's access at https://myaccount.google.com/permissions and connect again.",
    }
  }

  if (tokens.value.scopes) {
    const granted = new Set(tokens.value.scopes)
    const missing = scopesFor(request.access).filter((scope) => !granted.has(scope))
    if (missing.length > 0) {
      return {
        ok: false,
        error:
          `Google did not grant every requested permission (missing: ${missing.join(', ')}). ` +
          'Reconnect and approve all requested permissions.',
      }
    }
  }

  // The address is read back from Google, so the connection is proven rather than
  // assumed — and `status` can say who it is without spending a call.
  const who = await profile(tokens.value)

  const account: GoogleAccount = {
    clientId: request.clientId,
    clientSecret: request.clientSecret,
    refreshToken: tokens.value.refreshToken,
    ...(who.ok ? { email: who.value } : {}),
    connectedAt: new Date().toISOString(),
    access: request.access,
  }
  await updateAuth((auth) => {
    if (request.accountName !== undefined) {
      auth.googleAccounts = {
        ...(auth.googleAccounts ?? {}),
        [request.accountName]: account,
      }
    } else {
      auth.google = account
    }
  })

  // Wanted is what registers the tools, so connecting without turning it on would
  // leave a grant nothing could use.
  const config = readConfig()
  let enabledInConfig = false
  if (config && !config.google.enabled) {
    config.google = { enabled: true }
    saveConfig(config)
    enabledInConfig = true
  }

  return {
    ok: true,
    value: {
      account,
      enabledInConfig,
      ...(who.ok ? {} : { warning: `Connected, but Gmail would not say which address: ${who.error}` }),
    },
  }
}
