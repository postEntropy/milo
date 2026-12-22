/**
 * What the Google connection is, said once.
 *
 * Three surfaces have to answer it — `milo google status`, the setup screen and
 * the web panel — and each answers in its own words. This is the part they share,
 * so a fourth surface cannot invent a fourth answer.
 */
import type { Auth, Config, GoogleAccount } from '../config/schema.js'
import { accessOf, type GoogleAccess } from './tiers.js'

export type GoogleState =
  | { kind: 'off' }
  /** Wanted in the config, but no account has been granted. */
  | { kind: 'wanted' }
  | { kind: 'connected'; email?: string; connectedAt?: string; enabled: boolean; access: GoogleAccess }

export function googleStateForAccount(enabled: boolean, account: GoogleAccount | null | undefined): GoogleState {
  // A grant is the refresh token: the client id and secret alone are an app
  // identity, not a connection, and nothing can be read with them.
  if (!account?.refreshToken) return enabled ? { kind: 'wanted' } : { kind: 'off' }
  return {
    kind: 'connected',
    ...(account.email ? { email: account.email } : {}),
    ...(account.connectedAt ? { connectedAt: account.connectedAt } : {}),
    enabled,
    access: accessOf(account),
  }
}

export function isGoogleEnabled(state: GoogleState | null | undefined): boolean {
  return Boolean(state && (state.kind === 'wanted' || (state.kind === 'connected' && state.enabled)))
}

export function googleState(config: Config | null, auth: Auth): GoogleState {
  return googleStateForAccount(config?.google.enabled ?? false, auth.google)
}
