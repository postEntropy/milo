import { describe, expect, it } from 'vitest'
import { applyDeltas, applyEvent } from '../web/src/chat/frames.js'
import type { ChatMessage } from '../web/src/chat/message.js'
import { appendDeltas, takeSmoothDeltas, withDelta, type PendingDelta } from '../web/src/chat/parts.js'

describe('a frame of tokens', () => {
  it('labels consecutive thoughts independently even with no intervening tool', () => {
    let message: ChatMessage = { id: 'turn', role: 'assistant', parts: [] }
    for (const ms of [999, 1000, 1200]) {
      message = applyEvent(message, { type: 'reasoning-start' })
      message = applyDeltas(message, [{ kind: 'reasoning', delta: 'checking' }])
      message = applyEvent(message, { type: 'reasoning-end', ms })
    }
    expect(message.parts).toEqual([
      { kind: 'reasoning', text: 'checking', label: 'Thought' },
      { kind: 'reasoning', text: 'checking', label: 'Thought for 1s' },
      { kind: 'reasoning', text: 'checking', label: 'Thought for 1.2s' },
    ])
  })

  it('gathers one channel into a single run', () => {
    let batch: PendingDelta[] = []
    for (const [kind, delta] of [['text', 'Vou ver '], ['reasoning', 'qual '], ['reasoning', 'gerenciador'], ['text', ' é o SDDM']] as const) {
      batch = withDelta(batch, kind, delta)
    }
    expect(batch).toEqual([
      { kind: 'text', delta: 'Vou ver ' },
      { kind: 'reasoning', delta: 'qual gerenciador' },
      { kind: 'text', delta: ' é o SDDM' },
    ])
  })

  it('draws a thought ahead of the words that followed it in the same batch', () => {
    const batch: PendingDelta[] = [
      { kind: 'reasoning', delta: 'Preciso ver o gerenciador.' },
      { kind: 'text', delta: 'Vou ver qual gerenciador está em uso.' },
    ]
    const parts = appendDeltas([], batch)
    expect(parts).toEqual([
      { kind: 'reasoning', text: 'Preciso ver o gerenciador.' },
      { kind: 'text', text: 'Vou ver qual gerenciador está em uso.' },
    ])
  })

  it('joins prose that arrives after prose', () => {
    const parts = appendDeltas([], [{ kind: 'text', delta: 'Vou ver ' }, { kind: 'text', delta: 'qual gerenciador.' }])
    expect(parts).toEqual([{ kind: 'text', text: 'Vou ver qual gerenciador.' }])
  })

  it('opens a new prose part after a thought that follows prose', () => {
    const parts = appendDeltas([], [
      { kind: 'text', delta: 'Primeiro.' },
      { kind: 'reasoning', delta: 'Agora a segunda etapa.' },
      { kind: 'text', delta: 'Segundo.' },
    ])
    expect(parts.map((part) => part.kind)).toEqual(['text', 'reasoning', 'text'])
  })

  it('paces bursty delta batches across frames without losing order or surrogate pairs', () => {
    const batch: PendingDelta[] = [
      { kind: 'reasoning', delta: 'Thinking carefully about the layout. ' },
      { kind: 'text', delta: 'Here is a fluid answer 🙂 with emojis and prose.' },
    ]
    const seen: PendingDelta[] = []
    let remaining = batch
    let frames = 0
    while (remaining.length > 0) {
      const step = takeSmoothDeltas(remaining)
      expect(step.emit.length).toBeGreaterThan(0)
      seen.push(...step.emit)
      remaining = step.rest
      frames += 1
      expect(frames).toBeLessThan(40)
    }
    expect(frames).toBeGreaterThan(1)
    expect(appendDeltas([], seen)).toEqual(appendDeltas([], batch))
  })
})
