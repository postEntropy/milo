import type { Message } from './providers/types.js'

/** A web source consulted or cited during a turn. */
export interface TurnSource {
  url: string
  title?: string
  domain: string
}

const MAX_TURN_SOURCES = 12

const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g

interface Candidate extends TurnSource {
  priority: number
  order: number
}

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local')
  )
}

/** Parses an http(s) URL into its normalized href and display domain, or null if not a public web URL. */
export function parseWebSourceUrl(rawUrl: string): { url: string; domain: string } | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (isPrivateHost(parsed.hostname)) return null
  const domain = parsed.hostname.replace(/^www\./i, '')
  if (!domain) return null
  return { url: parsed.href, domain }
}

function parseWebSearchBlocks(content: string): Array<{ url: string; title?: string; domain: string }> {
  const out: Array<{ url: string; title?: string; domain: string }> = []
  for (const block of content.split(/\n\n+/)) {
    const lines = block.split('\n')
    if (lines.length < 2) continue
    const titleMatch = /^\d+\.\s+(.+)$/.exec(lines[0]!.trim())
    const urlMatch = /^\s*(https?:\/\/\S+)$/.exec(lines[1]!)
    if (!titleMatch || !urlMatch) continue
    const parsed = parseWebSourceUrl(urlMatch[1]!)
    if (!parsed) continue
    const title = titleMatch[1]!.trim()
    out.push({
      url: parsed.url,
      domain: parsed.domain,
      ...(title ? { title } : {}),
    })
  }
  return out
}

function isRedundantTitle(text: string, parsed: { url: string; domain: string }, rawUrl: string): boolean {
  const lower = text.toLowerCase()
  const domain = parsed.domain.toLowerCase()
  if (text === parsed.url || text === rawUrl.trim()) return true
  if (lower === domain || lower === `www.${domain}`) return true
  if (/^https?:\/\//i.test(text) && parseWebSourceUrl(text)?.url === parsed.url) return true
  return false
}

function addCandidate(
  byUrl: Map<string, Candidate>,
  rawUrl: string,
  title: string | undefined,
  priority: number,
  nextOrder: () => number,
): void {
  const parsed = parseWebSourceUrl(rawUrl)
  if (!parsed) return
  const cleanTitle = title?.replace(/\s+/g, ' ').trim()
  const usableTitle =
    cleanTitle && !isRedundantTitle(cleanTitle, parsed, rawUrl) ? cleanTitle : undefined
  const existing = byUrl.get(parsed.url)
  if (existing) {
    if (priority > existing.priority) existing.priority = priority
    if (!existing.title && usableTitle) existing.title = usableTitle
    return
  }
  byUrl.set(parsed.url, {
    url: parsed.url,
    domain: parsed.domain,
    ...(usableTitle ? { title: usableTitle } : {}),
    priority,
    order: nextOrder(),
  })
}

/**
 * Collects unique web sources consulted or cited in a turn's messages.
 *
 * Prioritizes URLs explicitly linked in prose or fetched with `fetch_url` over
 * broader `web_search` result lists, while preserving discovery order within
 * each tier.
 */
export function sourcesOfTurn(messages: Message[]): TurnSource[] {
  const outcomes = new Map<string, { failed: boolean; content: string; title?: string }>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type === 'tool-result') {
        outcomes.set(part.id, {
          failed: part.isError === true,
          content: part.content,
          ...(part.title ? { title: part.title } : {}),
        })
      }
    }
  }

  const byUrl = new Map<string, Candidate>()
  let seq = 0
  const nextOrder = () => seq++

  for (const message of messages) {
    if (message.role !== 'assistant' || message.internal) continue
    for (const part of message.content) {
      if (part.type === 'tool-call') {
        const outcome = outcomes.get(part.id)
        if (outcome?.failed) continue
        if (part.name === 'fetch_url' && part.args && typeof part.args === 'object') {
          const rawUrl = (part.args as { url?: unknown }).url
          if (typeof rawUrl === 'string') {
            addCandidate(byUrl, rawUrl, outcome?.title, 2, nextOrder)
          }
        } else if (part.name === 'web_search' && outcome?.content) {
          for (const item of parseWebSearchBlocks(outcome.content)) {
            addCandidate(byUrl, item.url, item.title, 1, nextOrder)
          }
        }
      } else if (part.type === 'text') {
        for (const match of part.text.matchAll(MARKDOWN_LINK_RE)) {
          addCandidate(byUrl, match[2]!, match[1], 3, nextOrder)
        }
      }
    }
  }

  return [...byUrl.values()]
    .sort((a, b) => b.priority - a.priority || a.order - b.order)
    .slice(0, MAX_TURN_SOURCES)
    .map(({ url, domain, title }) => ({ url, domain, ...(title ? { title } : {}) }))
}

/**
 * Formats a compact Markdown sources footer for text-based surfaces (CLI,
 * Telegram, Discord).
 */
export function formatSourcesFooter(sources: TurnSource[]): string {
  if (sources.length === 0) return ''
  const links = sources.map((source) => `[${source.domain}](${source.url})`)
  return `Sources: ${links.join(' · ')}`
}
