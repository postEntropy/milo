import { describe, expect, it } from 'vitest'
import { deriveFollowUps, extractLastExchange, parseFollowUps } from '../src/core/follow-ups.js'
import { FOLLOW_UP_ACTION, FollowUpButtonStore } from '../src/gateways/follow-ups.js'
import type { Message, Provider, StreamEvent } from '../src/core/providers/types.js'

function fakeProvider(responses: (string | Error)[]): Provider & { calls: Array<{ reasoningEffort?: string }> } {
  const calls: Array<{ reasoningEffort?: string }> = []
  let index = 0
  return {
    id: 'fake',
    calls,
    async *stream(request): AsyncIterable<StreamEvent> {
      calls.push({ reasoningEffort: request.reasoningEffort })
      const next = responses[index++]
      if (next instanceof Error) throw next
      if (typeof next === 'string') {
        yield { type: 'text', delta: next }
      }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
}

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

describe('extractLastExchange', () => {
  it('extracts the last user prompt and assistant prose across tool calls', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Apaga as VMs Windows' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Vou verificar as VMs.' },
          { type: 'tool-call', id: '1', name: 'shell', args: { command: 'ls' } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', id: '1', name: 'shell', content: 'Windows11' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Confirma que posso apagar as duas VMs?' }] },
    ]

    expect(extractLastExchange(messages)).toEqual({
      userText: 'Apaga as VMs Windows',
      assistantText: 'Vou verificar as VMs.\n\nConfirma que posso apagar as duas VMs?',
    })
  })

  it('returns null when the last message is a routine delivery or has no assistant prose', () => {
    const routineOnly: Message[] = [
      {
        role: 'assistant',
        routine: { name: 'Morning brief', at: Date.now() },
        content: [{ type: 'text', text: 'Good morning' }],
      },
    ]
    expect(extractLastExchange(routineOnly)).toBeNull()

    const userOnly: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
    ]
    expect(extractLastExchange(userOnly)).toBeNull()
  })
})

describe('deriveFollowUps', () => {
  it('returns suggestions from the model using low reasoning effort', async () => {
    const provider = fakeProvider(['Sim, pode apagar\nNão, manter por enquanto'])
    const items = await deriveFollowUps({
      provider,
      model: 'test-model',
      userText: 'Apaga as VMs',
      assistantText: 'Confirma que posso apagar as duas VMs?',
    })

    expect(items).toEqual(['Sim, pode apagar', 'Não, manter por enquanto'])
    expect(provider.calls).toEqual([{ reasoningEffort: 'low' }])
  })

  it('retries once without reasoningEffort when the provider rejects the hint', async () => {
    const provider = fakeProvider([new Error('unsupported reasoningEffort'), 'Yes, go ahead\nNo, cancel'])
    const items = await deriveFollowUps({
      provider,
      model: 'test-model',
      userText: 'Delete them',
      assistantText: 'Should I delete both VMs?',
    })

    expect(items).toEqual(['Yes, go ahead', 'No, cancel'])
    expect(provider.calls).toEqual([{ reasoningEffort: 'low' }, { reasoningEffort: undefined }])
  })

  it('returns an empty list when the assistant produced no prose', async () => {
    const provider = fakeProvider(['Should not be called'])
    const items = await deriveFollowUps({
      provider,
      model: 'test-model',
      userText: 'Hi',
      assistantText: '   ',
    })

    expect(items).toEqual([])
    expect(provider.calls).toEqual([])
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
