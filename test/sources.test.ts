import { describe, expect, it } from 'vitest'
import type { Message } from '../src/core/providers/types.js'
import { formatSourcesFooter, sourcesOfTurn } from '../src/core/sources.js'

describe('sourcesOfTurn', () => {
  it('collects web_search results, fetch_url calls, and markdown links in priority order without duplicates', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'ws1', name: 'web_search', args: { query: 'milo' } },
          { type: 'tool-call', id: 'fu1', name: 'fetch_url', args: { url: 'https://www.example.com/docs' } },
          { type: 'tool-call', id: 'fu2', name: 'fetch_url', args: { url: 'https://broken.example.com/404' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: 'ws1',
            name: 'web_search',
            content: [
              '1. Example Docs (2026-01-01)\n   https://www.example.com/docs\n   First snippet',
              '2. Another Page\n   https://another.org/guide\n   Second snippet',
            ].join('\n\n'),
          },
          {
            type: 'tool-result',
            id: 'fu1',
            name: 'fetch_url',
            content: 'Docs body',
          },
          {
            type: 'tool-result',
            id: 'fu2',
            name: 'fetch_url',
            content: 'Fetch failed: 404',
            isError: true,
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'See [Official Spec](https://spec.dev/v1) and ![chart](https://img.example.com/a.png).',
          },
        ],
      },
    ]

    const sources = sourcesOfTurn(messages)
    expect(sources).toEqual([
      { url: 'https://spec.dev/v1', domain: 'spec.dev', title: 'Official Spec' },
      { url: 'https://www.example.com/docs', domain: 'example.com', title: 'Example Docs (2026-01-01)' },
      { url: 'https://another.org/guide', domain: 'another.org', title: 'Another Page' },
    ])
  })

  it('ignores localhost and non-http URLs', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Check [local](http://localhost:3000) and [file](file:///tmp/a) and [real](https://milo.dev).',
          },
        ],
      },
    ]

    expect(sourcesOfTurn(messages)).toEqual([
      { url: 'https://milo.dev/', domain: 'milo.dev', title: 'real' },
    ])
  })

  it('uses the fetched page title from fetch_url tool results and drops domain-only titles', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'fu1', name: 'fetch_url', args: { url: 'https://github.com/pingdotgg/t3code' } },
          { type: 'tool-call', id: 'fu2', name: 'fetch_url', args: { url: 'https://api.github.com/repos/pingdotgg/t3code' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: 'fu1',
            name: 'fetch_url',
            content: 'Repo page',
            title: 'GitHub - pingdotgg/t3code',
          },
          {
            type: 'tool-result',
            id: 'fu2',
            name: 'fetch_url',
            content: '{"ok":true}',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Also check [example.com](https://www.example.com/about).',
          },
        ],
      },
    ]

    expect(sourcesOfTurn(messages)).toEqual([
      { url: 'https://www.example.com/about', domain: 'example.com' },
      { url: 'https://github.com/pingdotgg/t3code', domain: 'github.com', title: 'GitHub - pingdotgg/t3code' },
      { url: 'https://api.github.com/repos/pingdotgg/t3code', domain: 'api.github.com' },
    ])
  })
})

describe('formatSourcesFooter', () => {
  it('formats a compact markdown sources line and returns empty string when none exist', () => {
    expect(formatSourcesFooter([])).toBe('')
    expect(
      formatSourcesFooter([
        { url: 'https://example.com/a', domain: 'example.com', title: 'A' },
        { url: 'https://docs.org/b', domain: 'docs.org' },
      ]),
    ).toBe('Sources: [example.com](https://example.com/a) · [docs.org](https://docs.org/b)')
  })
})
