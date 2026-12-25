import { describe, expect, it } from 'vitest'
import { FollowUpFence, followUpsOf, parseFollowUps, stripFollowUps } from '../src/core/follow-ups.js'
import { FOLLOW_UP_ACTION, FollowUpButtonStore } from '../src/gateways/follow-ups.js'
import type { Message } from '../src/core/providers/types.js'

describe('parseFollowUps', () => {
  it('parses up to three clean suggestions and strips bullets, numbering and quotes', () => {
    const raw = [
      '1. "Sim, pode apagar"',
      '- Não, deixa como está',
      '• Mostrar o tamanho de cada pasta',
      'Quarta sugestão ignorada',
    ].join('\n')

    expect(parseFollowUps(raw)).toEqual([
      'Sim, pode apagar',
      'Não, deixa como está',
      'Mostrar o tamanho de cada pasta',
    ])
  })

  it('drops NONE, duplicates and overly long lines', () => {
    const raw = [
      'NONE',
      'Yes, delete both',
      'yes, delete both',
      'A'.repeat(90),
      'Keep them for now',
    ].join('\n')

    expect(parseFollowUps(raw)).toEqual(['Yes, delete both', 'Keep them for now'])
  })
})

describe('FollowUpFence', () => {
  it('lifts a trailing suggestions block out of a streamed reply', () => {
    const fence = new FollowUpFence()
    const input = 'Confirma que posso apagar as duas VMs?\n\n```suggestions\nSim, pode apagar\nNão, manter\n```\n'
    let prose = ''
    let items: string[] = []

    // Stream two characters at a time to exercise chunk boundaries.
    for (let i = 0; i < input.length; i += 2) {
      for (const part of fence.push(input.slice(i, i + 2))) {
        if (part.kind === 'text') prose += part.text
        else items = part.items
      }
    }
    for (const part of fence.finish()) {
      if (part.kind === 'text') prose += part.text
      else items = part.items
    }

    expect(prose.trim()).toBe('Confirma que posso apagar as duas VMs?')
    expect(items).toEqual(['Sim, pode apagar', 'Não, manter'])
  })

  it('leaves normal prose and other code fences untouched', () => {
    const input = 'Here is the code:\n```ts\nconst x = 1\n```\nAll done.'
    expect(stripFollowUps(input)).toEqual({ text: input, followUps: [] })
  })

  it('parses an unclosed trailing suggestions block on finish without leaking the fence', () => {
    const input = 'Should I run the tests?\n```suggestions\nYes, run tests\nSkip for now'
    expect(stripFollowUps(input)).toEqual({
      text: 'Should I run the tests?',
      followUps: ['Yes, run tests', 'Skip for now'],
    })
  })
})

describe('followUpsOf', () => {
  it('reads follow-ups from the latest assistant message and returns empty after a new user message', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Apaga as VMs' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Confirma?\n```suggestions\nSim, pode apagar\nNão\n```' }],
      },
    ]
    expect(followUpsOf(messages)).toEqual(['Sim, pode apagar', 'Não'])

    const withNextUser: Message[] = [
      ...messages,
      { role: 'user', content: [{ type: 'text', text: 'Sim, pode apagar' }] },
    ]
    expect(followUpsOf(withNextUser)).toEqual([])
  })

  it('ignores routine deliveries', () => {
    const routineOnly: Message[] = [
      {
        role: 'assistant',
        routine: { name: 'Morning brief', at: Date.now() },
        content: [{ type: 'text', text: 'Good morning\n```suggestions\nOpen mail\n```' }],
      },
    ]
    expect(followUpsOf(routineOnly)).toEqual([])
  })
})

describe('FollowUpButtonStore', () => {
  it('registers opaque tokens and consumes a suggestion once per chat', () => {
    const store = new FollowUpButtonStore()
    const rows = store.register('chat-1', ['Sim, pode apagar', 'Não'])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveLength(2)
    expect(rows[0]![0]!.id.startsWith(`${FOLLOW_UP_ACTION}:`)).toBe(true)

    const token0 = rows[0]![0]!.id.slice(FOLLOW_UP_ACTION.length + 1)
    const token1 = rows[0]![1]!.id.slice(FOLLOW_UP_ACTION.length + 1)

    expect(store.take('chat-2', token0)).toBeNull()
    expect(store.take('chat-1', token0)).toBe('Sim, pode apagar')
    expect(store.take('chat-1', token0)).toBeNull()
    expect(store.take('chat-1', token1)).toBeNull()
  })
})
