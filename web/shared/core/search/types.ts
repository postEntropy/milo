export interface SearchResult {
  title: string
  url: string
  snippet: string
  /** Publication date, when the engine reports one. */
  date?: string
}

export interface SearchOptions {
  maxResults?: number
  signal?: AbortSignal
}

export interface SearchProvider {
  readonly id: string
  search(query: string, opts?: SearchOptions): Promise<SearchResult[]>
}

export const SEARCH_PROVIDERS = ['tavily', 'exa', 'parallel'] as const
export type SearchProviderId = (typeof SEARCH_PROVIDERS)[number]
export type SearchProviderChoice = 'off' | SearchProviderId

export interface SearchProviderOption {
  id: SearchProviderChoice
  label: string
  /** Free-tier or catalog note shown in setup and settings across surfaces. */
  note: string
}

export const SEARCH_PROVIDER_OPTIONS: ReadonlyArray<SearchProviderOption> = [
  { id: 'off', label: 'Off', note: 'Removes the web search tool from Milo’s catalog.' },
  { id: 'tavily', label: 'Tavily', note: '1,000 searches/mo free · no card' },
  { id: 'exa', label: 'Exa', note: '$10/mo free credits · no card' },
  { id: 'parallel', label: 'Parallel', note: '$5/mo free credits · card usually required' },
]

export function searchProviderOption(id: string): SearchProviderOption | undefined {
  return SEARCH_PROVIDER_OPTIONS.find((option) => option.id === id)
}

export interface SearchConfig {
  provider: SearchProviderId
  keyEnv?: string
}

export const DEFAULT_SEARCH_KEY_ENV: Record<SearchProviderId, string> = {
  tavily: 'TAVILY_API_KEY',
  exa: 'EXA_API_KEY',
  parallel: 'PARALLEL_API_KEY',
}
