import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnthropicProvider } from '../src/core/providers/anthropic.js'
import type { StreamEvent } from '../src/core/providers/types.js'

const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

function stubFetch(chunks: string[]) {
  const body = streamOf(chunks)
  const fetchMock = vi.fn(
    async (_url: string | URL, _init?: RequestInit) =>
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

async function collect(provider: AnthropicProvider): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of provider.stream({
    model: 'claude-test',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    events.push(event)
  }
  return events
}

describe('AnthropicProvider', () => {
  it('parses thinking, text and tool_use blocks plus the stop reason', async () => {
    stubFetch([
      frame({ type: 'message_start', message: { usage: { input_tokens: 7, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } } }),
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      frame({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'pondering' },
      }),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }),
      frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } }),
      frame({ type: 'content_block_stop', index: 1 }),
      frame({
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' },
      }),
      frame({
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"path":' },
      }),
      frame({
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '"a.txt"}' },
      }),
      frame({ type: 'content_block_stop', index: 2 }),
      frame({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 3 },
      }),
    ])

    const events = await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1' }))

    expect(events.find((event) => event.type === 'reasoning')).toMatchObject({ delta: 'pondering' })
    expect(events.find((event) => event.type === 'text')).toMatchObject({ delta: 'Hi' })
    expect(events.find((event) => event.type === 'tool-call')).toMatchObject({
      id: 'toolu_1',
      name: 'read_file',
      args: { path: 'a.txt' },
    })
    expect(events.find((event) => event.type === 'usage')).toMatchObject({
      inputTokens: 13,
      outputTokens: 3,
      cachedInputTokens: 4,
      cacheWriteTokens: 2,
    })
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' })
  })

  it('reads the signature that follows a thought', async () => {
    stubFetch([
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      frame({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'pondering' },
      }),
      frame({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig-abc' },
      }),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    ])

    const events = await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1' }))

    expect(events.find((event) => event.type === 'reasoning-signature')).toMatchObject({
      signature: 'sig-abc',
    })
  })

  it('asks for a thinking budget, and leaves room to answer in', async () => {
    const fetchMock = stubFetch([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })])

    for await (const _event of new AnthropicProvider({
      id: 'test',
      baseURL: 'https://a.test/v1',
    }).stream({
      model: 'claude-test',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      temperature: 0.5,
      thinkingBudget: 2048,
    })) {
      // drain
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      thinking?: { type: string; budget_tokens: number }
      max_tokens: number
    }
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })
    // A budget has to sit strictly below `max_tokens`.
    expect(body.max_tokens).toBeGreaterThan(2048)
    // Thinking is only compatible with the default temperature.
    expect(body).not.toHaveProperty('temperature')
  })

  it('sends no thinking when the request did not ask for it', async () => {
    const fetchMock = stubFetch([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })])

    await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1' }))

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).not.toHaveProperty('thinking')
  })

  it('replays a signed thought as a thinking block, and drops an unsigned one', async () => {
    const fetchMock = stubFetch([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })])

    for await (const _event of new AnthropicProvider({
      id: 'test',
      baseURL: 'https://a.test/v1',
    }).stream({
      model: 'claude-test',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'signed thought', signature: 'sig-abc' },
            { type: 'reasoning', text: 'unsigned thought' },
            { type: 'text', text: 'the answer' },
          ],
        },
      ],
    })) {
      // drain
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      messages: { role: string; content: { type: string }[] }[]
    }
    const assistant = body.messages.find((message) => message.role === 'assistant')!
    // The thought leads the turn, ahead of the text it belongs to.
    expect(assistant.content[0]).toEqual({
      type: 'thinking',
      thinking: 'signed thought',
      signature: 'sig-abc',
    })
    // A block the wire cannot verify is not one it may be sent.
    expect(JSON.stringify(body)).not.toContain('unsigned thought')
  })

  it('keeps the reasoning out of the request it sends back', async () => {
    const fetchMock = stubFetch([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })])

    const provider = new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1' })
    for await (const _event of provider.stream({
      model: 'claude-test',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'a private thought' },
            { type: 'text', text: 'the answer' },
          ],
        },
      ],
    })) {
      // drain
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: unknown[] }
    expect(JSON.stringify(body)).not.toContain('a private thought')
    expect(JSON.stringify(body.messages)).toContain('the answer')
  })

  it('refuses a stream that ended before the message was complete', async () => {
    // Text with no `message_delta` stop reason and no `message_stop`: the
    // connection dropped mid-answer, and the half that arrived is not an answer.
    stubFetch([
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } }),
      frame({ type: 'content_block_stop', index: 0 }),
    ])

    await expect(collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1' }))).rejects.toThrow(
      /before the message was complete/,
    )
  })

  it('asks again with the ceiling the route names, and keeps it for the turns after', async () => {
    const refusal = JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message:
          'max_tokens: 4096 > 2048, which is the maximum allowed number of output tokens for claude-test',
      },
    })
    const sent: Array<Record<string, unknown>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        if (sent.length === 1) return new Response(refusal, { status: 400, statusText: 'Bad Request' })
        return new Response(streamOf([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })]), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }),
    )

    const learned: number[] = []
    const provider = new AnthropicProvider({
      id: 'test',
      baseURL: 'https://a.test/v1',
      onOutputCap: (cap) => {
        learned.push(cap)
      },
    })
    await collect(provider)
    expect(sent[0]?.max_tokens).toBe(4096)
    expect(sent[1]?.max_tokens).toBe(2048)
    // Whoever built the wire is told, so the limit can outlive this process.
    expect(learned).toEqual([2048])

    await collect(provider)
    expect(sent[2]?.max_tokens).toBe(2048)
    expect(sent).toHaveLength(3)
  })

  it('emits reasoning-start and reasoning-end for thinking and redacted_thinking blocks, and never for plain text', async () => {
    stubFetch([
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step 1' } }),
      frame({ type: 'content_block_stop', index: 0 }),
      frame({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'enc' } }),
      frame({ type: 'content_block_stop', index: 1 }),
      frame({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
      frame({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'answer' } }),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    ])

    const events = await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1', apiKey: 'k' }))
    expect(events).toEqual([
      { type: 'reasoning-start' },
      { type: 'reasoning', delta: 'step 1' },
      { type: 'reasoning-end' },
      { type: 'reasoning-start' },
      { type: 'reasoning-end' },
      { type: 'text', delta: 'answer' },
      { type: 'done', finishReason: 'stop' },
    ])

    stubFetch([
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'direct' } }),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    ])
    const plainEvents = await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1', apiKey: 'k' }))
    expect(plainEvents.some((e) => e.type === 'reasoning-start' || e.type === 'reasoning-end')).toBe(false)

    stubFetch([
      frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'cut off' } }),
      frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }),
      frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
    ])
    const forcedClose = await collect(new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1', apiKey: 'k' }))
    expect(forcedClose).toContainEqual({ type: 'reasoning-end' })
  })

  it('sends stable system with cache_control and systemDynamic without it', async () => {
    const fetchMock = stubFetch([frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })])
    const provider = new AnthropicProvider({ id: 'test', baseURL: 'https://a.test/v1', apiKey: 'k' })
    for await (const _ of provider.stream({
      model: 'claude-test',
      system: 'STABLE_PREFIX',
      systemDynamic: 'VOLATILE_TAIL',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      // drain
    }
    const [, init] = fetchMock.mock.calls[0]!
    const body = JSON.parse(String(init?.body)) as { system: Array<Record<string, unknown>> }
    expect(body.system).toEqual([
      { type: 'text', text: 'STABLE_PREFIX', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'VOLATILE_TAIL' },
    ])
  })
})
