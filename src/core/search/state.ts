/**
 * What web search is configured as, said once.
 *
 * Every surface — the prompt, startup log, CLI setup, web panel and iPhone —
 * reads this same state rather than inferring readiness from `config.search` or
 * `auth.search` alone (which misses env-var keys and hides missing ones).
 */
import { resolveSearchKey } from '../config/load.js'
import type { Auth, Config } from '../config/schema.js'
import { DEFAULT_SEARCH_KEY_ENV, type SearchProviderId } from './types.js'

export type SearchState =
  | { kind: 'off' }
  /** Configured in config.yml, but no API key is stored or set in the environment. */
  | { kind: 'missing-key'; provider: SearchProviderId; env: string }
  | { kind: 'ready'; provider: SearchProviderId }

export function searchState(config: Config | null, auth: Auth): SearchState {
  const search = config?.search
  if (!search) return { kind: 'off' }
  const key = resolveSearchKey(search, auth)
  if (!key) {
    return {
      kind: 'missing-key',
      provider: search.provider,
      env: search.keyEnv ?? DEFAULT_SEARCH_KEY_ENV[search.provider],
    }
  }
  return { kind: 'ready', provider: search.provider }
}
