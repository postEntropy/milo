import { describe, expect, it } from 'vitest'
import { buildSuggestions } from '../web/src/chat/suggestions.js'

const session = (
  id: string,
  over: Partial<{ title: string; preview: string; messageCount: number }> = {},
) => ({ id, preview: '', messageCount: 1, ...over })

describe('buildSuggestions', () => {
  it('offers nothing when there are no past sessions and no ideas yet', () => {
    expect(buildSuggestions({ sessions: [] })).toEqual([])
  })

  it('offers to open a recent session again, rather than starting from nothing', () => {
    const cards = buildSuggestions({ sessions: [session('calm-otter-7', { title: 'Deploy status' })] })
    expect(cards).toEqual([
      {
        icon: 'history',
        title: 'Deploy status',
        detail: 'Pick up where you left off',
        action: 'resume:calm-otter-7',
      },
    ])
  })

  it('never offers the session already on screen, nor one that never spoke', () => {
    const cards = buildSuggestions({
      sessions: [session('here', { title: 'This one' }), session('silent', { messageCount: 0 }), session('past', { title: 'That one' })],
      currentId: 'here',
    })
    const titles = cards.map((card) => card.title)
    expect(titles).toContain('That one')
    expect(titles).not.toContain('This one')
    expect(titles).not.toContain('silent')
  })

  it('offers only the most recent session back, leaving the rest of the home for what is new', () => {
    const sessions = [
      session('newest', { title: 'Newest' }),
      session('older', { title: 'Older' }),
      session('oldest', { title: 'Oldest' }),
    ]
    const titles = buildSuggestions({ sessions }).map((card) => card.title)

    expect(titles).toContain('Newest')
    expect(titles).not.toContain('Older')
    expect(titles).not.toContain('Oldest')
  })

  it('draws no more than four cards', () => {
    const sessions = [session('s-0', { title: 'Session 0' })]
    const ideas = Array.from({ length: 5 }, (_, index) => ({ title: `Idea ${index}`, prompt: `Prompt ${index}` }))
    expect(buildSuggestions({ sessions, ideas })).toHaveLength(4)
  })

  it('shows only generated ideas without padding with placeholders', () => {
    const ideas = [
      { title: 'Investigate the deploy', prompt: 'Why did the deploy fail last night?' },
      { title: 'Tidy the memory', prompt: 'Help me clean up what you remember.' },
    ]
    const cards = buildSuggestions({ sessions: [], ideas })

    expect(cards).toEqual([
      {
        icon: 'spark',
        title: 'Investigate the deploy',
        detail: 'Why did the deploy fail last night?',
        prompt: 'Why did the deploy fail last night?',
      },
      {
        icon: 'spark',
        title: 'Tidy the memory',
        detail: 'Help me clean up what you remember.',
        prompt: 'Help me clean up what you remember.',
      },
    ])
  })

  it('keeps a recent session ahead of the ideas', () => {
    const cards = buildSuggestions({
      sessions: [session('calm-otter-7', { title: 'Deploy status' })],
      ideas: [{ title: 'Investigate the deploy', prompt: 'Why did it fail?' }],
    })

    expect(cards[0].title).toBe('Deploy status')
    expect(cards[1].title).toBe('Investigate the deploy')
  })

  it('maps SF Symbols on generated ideas to web suggestion icons', () => {
    const cards = buildSuggestions({
      sessions: [],
      ideas: [
        { title: 'Check build', prompt: 'Validate the build output.', symbol: 'checklist' },
        { title: 'Sync loop', prompt: 'Review the livesync cycle.', symbol: 'arrow.triangle.2.circlepath' },
        { title: 'Unknown', prompt: 'Do something novel.', symbol: 'wand.and.stars' },
      ],
    })

    expect(cards[0].icon).toBe('list-check')
    expect(cards[1].icon).toBe('repeat')
    expect(cards[2].icon).toBe('spark')
  })

  it('waits for ideas without placeholders when none have arrived', () => {
    expect(buildSuggestions({ sessions: [], ideas: null })).toEqual([])
  })
})
