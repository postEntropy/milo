import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createOllama, createOpenAiEmbeddings, InputRefusedError } from '../src/core/memory/embed.js'
import { MemorySchema } from '../src/core/config/schema.js'
import { embedderFor } from '../src/core/memory/index.js'

let open: Server | null = null

afterEach(() => {
  open?.close()
  open = null
})

interface Call {
  url?: string
  method?: string
  auth?: string
  body: { model?: string; input?: unknown }
}

/** A stand-in for a provider, answering only the route this client uses. */
async function fakeProvider(
  answer: (call: Call) => { status: number; body: unknown },
): Promise<{ url: string; calls: Call[] }> {
  const calls: Call[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString()
    })
    request.on('end', () => {
      const call: Call = {
        url: request.url,
        method: request.method,
        auth: request.headers.authorization,
        body: JSON.parse(raw || '{}'),
      }
      calls.push(call)
      const result = answer(call)
      response.writeHead(result.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(result.body))
    })
  })
  open = server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, calls }
}

describe('the Ollama embedder', () => {
  it('sends the whole batch in one request and returns unit vectors', async () => {
    const ollama = await fakeProvider(() => ({ status: 200, body: { embeddings: [[3, 4], [0, 2]] } }))
    const embedder = createOllama({ url: ollama.url, model: 'bge-m3' })

    const vectors = await embedder.embed(['um', 'dois'])

    expect(ollama.calls).toHaveLength(1)
    expect(ollama.calls[0]!.url).toBe('/api/embed')
    expect(ollama.calls[0]!.method).toBe('POST')
    expect(ollama.calls[0]!.body).toEqual({ model: 'bge-m3', input: ['um', 'dois'] })
    // Normalized on the way in, so every later comparison is a dot product.
    expect([...vectors[0]!].map((value) => Number(value.toFixed(4)))).toEqual([0.6, 0.8])
    expect([...vectors[1]!].map((value) => Number(value.toFixed(4)))).toEqual([0, 1])
  })

  it('asks for nothing when there is nothing to embed', async () => {
    const ollama = await fakeProvider(() => ({ status: 200, body: { embeddings: [] } }))
    const embedder = createOllama({ url: ollama.url, model: 'bge-m3' })

    expect(await embedder.embed([])).toEqual([])
    expect(ollama.calls).toHaveLength(0)
  })

  it('says what the engine answered when it refuses', async () => {
    const ollama = await fakeProvider(() => ({ status: 404, body: { error: 'model not found' } }))
    const embedder = createOllama({ url: ollama.url, model: 'nope' })

    await expect(embedder.embed(['um'])).rejects.toThrow(/404/)
  })

  it('refuses a reply that does not match what was asked', async () => {
    const ollama = await fakeProvider(() => ({ status: 200, body: { embeddings: [[1, 0]] } }))
    const embedder = createOllama({ url: ollama.url, model: 'bge-m3' })

    // One vector for two texts would silently shift every vector by one note.
    await expect(embedder.embed(['um', 'dois'])).rejects.toThrow(/1 vectors for 2 texts/)
  })
})

describe('the hosted embedder', () => {
  it('uses the new default for new and previously configured OpenRouter embeddings', () => {
    const model = 'nvidia/nemotron-3.5-embed-8b:free'
    for (const embedding of [
      { provider: 'openrouter' },
      { provider: 'openrouter', model: 'nvidia/nemotron-3-embed-1b:free' },
    ]) {
      const config = MemorySchema.parse({ embedding })
      expect(embedderFor(config.embedding, 'key')?.model).toBe(model)
    }
    const custom = MemorySchema.parse({ embedding: { provider: 'openrouter', model: 'custom/model' } })
    expect(embedderFor(custom.embedding, 'key')?.model).toBe('custom/model')
  })

  it('sends the key and reads the OpenAI-shaped reply', async () => {
    const provider = await fakeProvider(() => ({ status: 200, body: { data: [{ embedding: [0, 5] }] } }))
    const embedder = createOpenAiEmbeddings({
      url: `${provider.url}/v1`,
      model: 'liquid/lfm-2.5-embedding-350m:free',
      apiKey: 'sk-or-test',
    })

    const vectors = await embedder.embed(['uma nota'])

    expect(provider.calls[0]!.url).toBe('/v1/embeddings')
    expect(provider.calls[0]!.method).toBe('POST')
    expect(provider.calls[0]!.auth).toBe('Bearer sk-or-test')
    expect(provider.calls[0]!.body).toEqual({
      model: 'liquid/lfm-2.5-embedding-350m:free',
      input: ['uma nota'],
    })
    expect([...vectors[0]!]).toEqual([0, 1])
  })

  it('refuses a shorter reply, which would misalign every note', async () => {
    const provider = await fakeProvider(() => ({ status: 200, body: { data: [{ embedding: [1, 0] }] } }))
    const embedder = createOpenAiEmbeddings({
      url: provider.url,
      model: 'm',
      apiKey: 'sk-or-test',
    })

    await expect(embedder.embed(['um', 'dois'])).rejects.toThrow(/1 vectors for 2 texts/)
  })

  it('reports what the provider said when it refuses', async () => {
    const provider = await fakeProvider(() => ({ status: 401, body: { error: { message: 'no key' } } }))
    const embedder = createOpenAiEmbeddings({ url: provider.url, model: 'm', apiKey: 'bad' })

    await expect(embedder.embed(['um'])).rejects.toThrow(/401/)
  })

  it('says when the input itself is what was refused', async () => {
    // The store writes off a note the model will not take, and retries anything
    // else — so this distinction is the difference between losing a note to a
    // slow start and leaving one behind that can never be embedded.
    const provider = await fakeProvider(() => ({
      status: 400,
      body: { error: { message: 'Embedding input has 1803 tokens, exceeding the model maximum of 512.' } },
    }))
    const embedder = createOpenAiEmbeddings({ url: provider.url, model: 'm', apiKey: 'k' })

    await expect(embedder.embed(['um'])).rejects.toThrow(InputRefusedError)
  })

  it('aborts a slow call when a shorter per-call timeout is passed', async () => {
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }))
      }, 200)
    })
    open = server
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const embedder = createOpenAiEmbeddings({ url: `http://127.0.0.1:${port}`, model: 'm', apiKey: 'k', timeoutMs: 5_000 })

    await expect(embedder.embed(['um'], { timeoutMs: 30 })).rejects.toThrow()
  })
})

describe('the execution log for embeddings', () => {
  it('records the input and the vectors returned to memory', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { MemorySchema } = await import('../src/core/config/schema.js')
    const { createMemory, SqliteMemory } = await import('../src/core/memory/index.js')
    const { withTraceContext } = await import('../src/core/trace-context.js')
    let offline = false
    const ollama = await fakeProvider((call) => offline
      ? { status: 503, body: { error: 'unavailable' } }
      : { status: 200, body: { embeddings: (call.body.input as string[]).map(() => [3, 4]) } })
    const dir = mkdtempSync(join(tmpdir(), 'milo-embed-trace-'))
    const seen: import('../src/core/traces.js').TraceEvent[] = []
    const memory = createMemory(MemorySchema.parse({ embedding: { provider: 'ollama', model: 'test-embed', url: ollama.url } }), dir, { traces: { record: (event) => seen.push(event) } }) as InstanceType<typeof SqliteMemory>
    try {
      await withTraceContext({ turn: 'turn-1', session: 'calm-otter-7' }, () => memory.remember({ gateway: 'cli', chatId: 'test' }, [{ text: 'The user prefers tea.' }]))
      const event = seen.find((item) => item.event === 'embedding.request')
      expect(event).toMatchObject({ ok: true, model: 'test-embed', provider: 'ollama', turn: 'turn-1', input: ['The user prefers tea.'] })
      const vectors = event?.output as number[][] | undefined
      expect(vectors?.[0]?.[0]).toBeCloseTo(0.6)
      expect(vectors?.[0]?.[1]).toBeCloseTo(0.8)
      offline = true
      await memory.remember({ gateway: 'cli', chatId: 'test' }, [{ text: 'The user prefers coffee.' }])
      expect(seen.find((item) => item.event === 'embedding.request' && !item.ok)).toMatchObject({ input: ['The user prefers coffee.'], error: expect.stringContaining('503') })
    } finally {
      memory.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
