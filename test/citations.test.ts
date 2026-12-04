import { describe, expect, it } from 'vitest'
import { CitationFilter, stripModelCitations } from '../src/core/agent/citations.js'
import { runAgent } from '../src/core/agent/loop.js'
import type { Message, Provider } from '../src/core/providers/types.js'
import { ToolRegistry } from '../src/core/tools/index.js'

function streamThroughFilter(chunks: string[]): string {
  const filter = new CitationFilter()
  let out = ''
  for (const chunk of chunks) {
    out += filter.push(chunk)
  }
  return out + filter.finish()
}

describe('model citation stripping', () => {
  it('strips PUA-delimited OpenAI citations and trailing space at the end of an answer', () => {
    const raw =
      'Quest menor também paga 20% da recompensa de uma maior. \ue200cite\ue202turn1search0\ue202turn1search1\ue201'
    expect(stripModelCitations(raw)).toBe('Quest menor também paga 20% da recompensa de uma maior.')
  })

  it('collapses surrounding whitespace when a citation sits between two sentences', () => {
    const raw = 'First fact. \ue200cite\ue202turn0search0\ue201 Second fact.\nThird line. \ue200filecite\ue202turn0file0\ue201\nFourth line.'
    expect(stripModelCitations(raw)).toBe('First fact. Second fact.\nThird line.\nFourth line.')
  })

  it('preserves the display name from entity annotations and strips stray PUA delimiters', () => {
    const raw = 'Built by \ue200entity\ue202["company","OpenAI","ai"]\ue201\ue202 recently.'
    expect(stripModelCitations(raw)).toBe('Built by OpenAI recently.')
  })

  it('strips plain-text leaked citeturn tokens while keeping normal uses of the word cite', () => {
    expect(
      stripModelCitations('Quest menor também paga 20%. citeturn1search0turn1search1'),
    ).toBe('Quest menor também paga 20%.')
    expect(stripModelCitations('I will cite turn 1 in the summary, not excite anyone.')).toBe(
      'I will cite turn 1 in the summary, not excite anyone.',
    )
  })

  it('strips PUA and plain-text citations split across arbitrary stream chunks', () => {
    const pua = 'Answer text. \ue200cite\ue202turn1search0\ue202turn1search1\ue201'
    const singleChars = [...pua]
    expect(streamThroughFilter(singleChars)).toBe('Answer text.')

    const plainChunks = ['Answer text. ', 'cite', 'turn', '1', 'search', '0', 'turn', '1', 'search', '1']
    expect(streamThroughFilter(plainChunks)).toBe('Answer text.')

    const normalChunks = ['I will ', 'cite', ' the source.']
    expect(streamThroughFilter(normalChunks)).toBe('I will cite the source.')
  })

  it('drops an unclosed citation annotation at the end of a stream', () => {
    expect(streamThroughFilter(['Answer text. ', '\ue200cite\ue202turn1search0'])).toBe('Answer text.')
  })

  it('removes leaked citations from both streamed events and persisted transcript in runAgent', async () => {
    const provider: Provider = {
      id: 'mock',
      async *stream() {
        yield { type: 'text', delta: 'A recompensa é 25 QP. ' }
        yield { type: 'text', delta: '\ue200cite\ue202turn1search0' }
        yield { type: 'text', delta: '\ue202turn1search1\ue201' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'QP?' }] }]
    let streamed = ''
    for await (const event of runAgent({
      provider,
      model: 'mock-model',
      tools: [],
      registry: new ToolRegistry(),
      messages,
      context: { cwd: process.cwd(), signal: new AbortController().signal },
    })) {
      if (event.type === 'text-delta') streamed += event.delta
    }

    expect(streamed).toBe('A recompensa é 25 QP.')
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'A recompensa é 25 QP.' }],
    })
  })
})
