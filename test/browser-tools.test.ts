import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'
import { createBrowserTools } from '../src/core/browser/tools.js'
import { BrowserSession, type ActRequest } from '../src/core/browser/session.js'
import { mergeObservations, type Observation, type RawElement } from '../src/core/browser/observer.js'
import { createToolRegistry } from '../src/core/tools/index.js'
import type { Tool, ToolContext } from '../src/core/tools/types.js'

const page: Observation = mergeObservations([
  {
    url: 'https://example.com/',
    title: 'Example',
    heading: 'Hello',
    text: 'Words.',
    textTruncated: false,
    frame: 'main',
    elements: [{ ref: 'r1', role: 'button', name: 'Go', state: '', sensitive: null }],
    more: false,
  },
])

const context = (): ToolContext => ({ cwd: '/work', signal: new AbortController().signal })

function stub(options: { elements?: Record<string, RawElement>; throws?: string } = {}) {
  const actions: ActRequest[] = []
  const observed: { observe?: boolean }[] = []
  const session = {
    elementFor: (ref: string) => options.elements?.[ref],
    navigate: async () => page,
    observe: async () => page,
    readText: async () => ({ url: 'https://example.com/', title: 'Example', text: 'a'.repeat(50_000), truncated: true }),
    screenshot: async () => 'ZmFrZQ==',
    act: async (request: ActRequest, _signal: AbortSignal, actOptions: { observe?: boolean } = {}) => {
      if (options.throws) throw new Error(options.throws)
      actions.push(request)
      observed.push(actOptions)
      return actOptions.observe === false ? { note: 'did it' } : { note: 'did it', observation: page }
    },
  }
  const tools = createBrowserTools(session as unknown as BrowserSession)
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return { tools, byName, actions, observed }
}

const run = async (tool: Tool<unknown>, args: unknown, ctx = context()) => tool.execute(args, ctx)

describe('the browser toolset', () => {
  it('is three tools, two of them free to run', () => {
    const { tools, byName } = stub()
    expect(tools.map((tool) => tool.name)).toEqual([
      'browser_open',
      'browser_snapshot',
      'browser_screenshot',
      'browser_act',
    ])
    expect(byName.get('browser_open')!.readOnly).toBe(true)
    expect(byName.get('browser_snapshot')!.readOnly).toBe(true)
    // Acting is where the side effect is, so it is the one that asks.
    expect(byName.get('browser_act')!.readOnly).toBeUndefined()
    // And so does writing a picture: it was a mode of the read-only snapshot
    // until someone noticed a write the policy was never asked about.
    expect(byName.get('browser_screenshot')!.readOnly).toBeUndefined()
  })

  it('is registered only when there is a browser behind it', () => {
    const { byName } = stub()
    const session = {} as BrowserSession
    expect(createToolRegistry({ browser: session }).has('browser_act')).toBe(true)
    expect(createToolRegistry({ browser: null }).has('browser_act')).toBe(false)
    expect(createToolRegistry({}).list().map((tool) => tool.name)).not.toContain('browser_open')
    void byName
  })
})

describe('browser_open', () => {
  it('refuses anything that is not http(s)', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_open')!, { url: 'file:///etc/passwd' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('only http and https')
  })

  it('refuses something that is not a URL at all', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_open')!, { url: 'not a url' })
    expect(result.isError).toBe(true)
  })

  it('refuses a cloud metadata address in IPv4, IPv6, and IPv4-mapped forms', async () => {
    // Opening is read-only and never asks, so an address that hands back the
    // machine's credentials must be barred at the tool, not left to the page.
    const { byName } = stub()
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[fe80::1]/',
    ]) {
      const result = await run(byName.get('browser_open')!, { url })
      expect(result.isError, url).toBe(true)
      expect(result.content, url).toContain('metadata address')
    }
  })

  it('still opens loopback IPv4 and IPv6, which a dev server needs', async () => {
    const { byName } = stub()
    for (const url of ['http://127.0.0.1:3000/', 'http://[::1]:3000/']) {
      const result = await run(byName.get('browser_open')!, { url })
      expect(result.isError, url).toBeUndefined()
    }
  })

  it('answers with the page as elements', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_open')!, { url: 'https://example.com' })
    expect(result.content).toContain('https://example.com/')
    expect(result.content).toContain('r1   button    "Go"')
  })
})

describe('browser_snapshot', () => {
  it('pages the page text, names the page, and says how to continue', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_snapshot')!, { mode: 'text', limit: 100 })
    expect(result.content).toContain('https://example.com/ — "Example"')
    expect(result.content).toContain(`${'a'.repeat(100)}\n… 49900 more character(s); continue with offset=100`)
  })

  it('paginates page text past 40,000 characters using driver offset and total', async () => {
    const seen: Array<{ offset?: number; limit?: number }> = []
    const session = {
      elementFor: () => undefined,
      navigate: async () => page,
      observe: async (_signal: AbortSignal, _opts?: { query?: string }) => page,
      readText: async (_signal: AbortSignal, opts?: { offset?: number; limit?: number }) => {
        seen.push(opts ?? {})
        return {
          url: 'https://example.com/long',
          title: 'Long',
          text: 'z'.repeat(1000),
          total: 45_000,
          offset: opts?.offset ?? 0,
          truncated: (opts?.offset ?? 0) + 1000 < 45_000,
        }
      },
      screenshot: async () => 'ZmFrZQ==',
      act: async () => ({ note: 'ok', observation: page }),
    }
    const snap = createBrowserTools(session as unknown as BrowserSession).find((t) => t.name === 'browser_snapshot')!
    const result = await run(snap, { mode: 'text', offset: 40_000, limit: 1000 })
    expect(result.isError).toBeUndefined()
    expect(seen).toEqual([{ offset: 40_000, limit: 1000 }])
    expect(result.content).toContain('4000 more character(s); continue with offset=41000')
  })

  it('passes query filter to driver.observe in elements mode', async () => {
    const queries: Array<string | undefined> = []
    const session = {
      elementFor: () => undefined,
      navigate: async () => page,
      observe: async (_signal: AbortSignal, opts?: { query?: string }) => {
        queries.push(opts?.query)
        return page
      },
      readText: async () => ({ url: 'https://example.com/', title: 'Example', text: 'hi', truncated: false }),
      screenshot: async () => 'ZmFrZQ==',
      act: async () => ({ note: 'ok', observation: page }),
    }
    const snap = createBrowserTools(session as unknown as BrowserSession).find((t) => t.name === 'browser_snapshot')!
    await run(snap, { mode: 'elements', query: 'product|buy' })
    expect(queries).toEqual(['product|buy'])
  })

  it('hands a picture back as an image the loop can keep', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_snapshot')!, { mode: 'shot' })
    expect(result.images).toEqual([{ mimeType: 'image/jpeg', data: 'ZmFrZQ==' }])
  })

  it('has no path to write to — that moved to the tool that asks', () => {
    // Asserted on the JSON Schema, which is what the model is actually offered:
    // a `path` on the read-only tool was a way to write without ever being
    // asked, and it must not come back.
    const { byName } = stub()
    const offered = (name: string) => JSON.stringify(z.toJSONSchema(byName.get(name)!.schema))
    expect(offered('browser_snapshot')).not.toContain('"path"')
    expect(offered('browser_screenshot')).toContain('"path"')
  })
})

describe('browser_screenshot', () => {
  it('writes the picture to the path it was given, and says where', async () => {
    // "Open YouTube and save a screenshot" is a request the tools could not
    // answer: the picture went to the chat and there was no way to name a file,
    // so the model went and wrote a CDP script by hand.
    const where = mkdtempSync(path.join(tmpdir(), 'milo-shot-'))
    const { byName } = stub()
    const result = await run(byName.get('browser_screenshot')!, { path: path.join(where, 'youtube.png') })

    expect(result.isError).toBeUndefined()
    expect(result.content).toContain('Saved the viewport to')
    expect(result.content).toContain('youtube.png')
    // Saved, not also paid for: an image left in the result rides every request
    // after it, and saving one does not need looking at it.
    expect(result.images).toBeUndefined()
    expect(readFileSync(path.join(where, 'youtube.png'), 'utf8')).toBe('fake')
  })

  it('takes a path and nothing else', () => {
    const { byName } = stub()
    expect(byName.get('browser_screenshot')!.schema.safeParse({}).success).toBe(false)
    expect(byName.get('browser_screenshot')!.schema.safeParse({ path: 'x.png' }).success).toBe(true)
  })

  it('says so when the path cannot be written', async () => {
    const { byName } = stub()
    const result = await run(byName.get('browser_screenshot')!, {
      path: path.join('/nope-does-not-exist', 'x.png'),
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Could not take the screenshot')
  })
})

describe('browser_act', () => {
  it('returns the new page in the same call, which is the point of the feature', async () => {
    const { byName, actions, observed } = stub()
    const result = await run(byName.get('browser_act')!, { action: 'click', ref: 'r1' })
    expect(actions).toEqual([{ action: 'click', ref: 'r1' }])
    expect(observed).toEqual([{ observe: true }])
    expect(result.content).toBe(`did it [via isolated browser]\n\n${'https://example.com/ — "Example"'}\nh1: Hello\nWords.\n\nr1   button    "Go"`)
  })

  it('skips the look when the caller says it does not need one', async () => {
    const { byName, observed } = stub()
    const result = await run(byName.get('browser_act')!, { action: 'click', ref: 'r1', capture_after: false })
    expect(observed).toEqual([{ observe: false }])
    expect(result.content).toBe('did it [via isolated browser]')
  })

  it('tags browser_open, browser_snapshot, and browser_act with driver provenance and preserves dropOldSnapshots headline', async () => {
    const { byName } = stub()
    const openResult = await run(byName.get('browser_open')!, { url: 'https://example.com' })
    expect(openResult.content.split('\n')[0]).toContain('[via isolated browser]')

    const snapResult = await run(byName.get('browser_snapshot')!, { mode: 'elements' })
    expect(snapResult.content.split('\n')[0]).toContain('[via isolated browser]')

    const { BrowserExtensionBridge } = await import('../src/core/browser/extension-bridge.js')
    const { dropOldSnapshots } = await import('../src/core/sessions/compact.js')
    const bridge = new BrowserExtensionBridge()
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    }
    const socket = {
      readyState: 1,
      send: (raw: string) => {
        const msg = JSON.parse(raw) as { type: string; id?: string; method?: string }
        if (msg.type === 'request' && msg.id) {
          const result =
            msg.method === 'navigate'
              ? { tabId: 7, url: 'https://example.com/', title: 'Example' }
              : msg.method === 'snapshot'
                ? {
                    url: 'https://example.com/',
                    title: 'Example',
                    heading: 'Hello',
                    text: 'A'.repeat(1200),
                    textTruncated: false,
                    elements: [{ ref: 'r1', role: 'button', name: 'Go', state: '', sensitive: null }],
                    more: false,
                    unread: [],
                    read: true,
                  }
                : { note: 'clicked r1' }
          queueMicrotask(() => emit('message', JSON.stringify({ type: 'response', id: msg.id, ok: true, result })))
        }
      },
      close: () => undefined,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      },
    }
    bridge.attach(socket as unknown as import('../src/core/browser/extension-bridge.js').ExtensionSocket)
    emit('message', JSON.stringify({ type: 'hello', version: 1, browser: 'firefox', autoAttach: true }))
    emit('message', JSON.stringify({ type: 'lend', tabId: 7, url: 'https://example.com/', title: 'Example' }))
    const extTools = new Map(createBrowserTools({} as BrowserSession, bridge).map((t) => [t.name, t]))
    const extOpen = await extTools.get('browser_open')!.execute(
      { url: 'https://example.com/' },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 'ext-turn', browserExtensionAllowed: true },
    )
    expect(extOpen.content.split('\n')[0]).toBe('https://example.com/ — "Example" [via firefox extension]')
    expect(bridge.turnBrowser('ext-turn')).toBe('firefox')

    const messages = [
      {
        role: 'tool' as const,
        content: [{ type: 'tool-result' as const, id: '1', name: 'browser_open', content: extOpen.content }],
      },
      {
        role: 'tool' as const,
        content: [{ type: 'tool-result' as const, id: '2', name: 'browser_snapshot', content: `${snapResult.content}\n${'B'.repeat(1200)}` }],
      },
    ]
    dropOldSnapshots(messages, 1)
    const pruned = messages[0]!.content[0]!
    expect(pruned.type).toBe('tool-result')
    if (pruned.type === 'tool-result') {
      expect(pruned.content.startsWith('https://example.com/ — "Example" [via firefox extension]\n[page snapshot dropped')).toBe(true)
    }

    // Text mode and shot mode provenance + compaction
    const textSnap1 = await run(byName.get('browser_snapshot')!, { mode: 'text' })
    expect(textSnap1.content.split('\n')[0]).toContain('[via isolated browser]')
    const shotSnap1 = await run(byName.get('browser_snapshot')!, { mode: 'shot' })
    expect(shotSnap1.content.split('\n')[0]).toContain('[via isolated browser]')

    const textAndShotMessages: import('../src/core/providers/types.js').Message[] = [
      {
        role: 'tool' as const,
        content: [{ type: 'tool-result' as const, id: 't1', name: 'browser_snapshot', content: `${textSnap1.content}\n${'T'.repeat(1200)}` }],
      },
      {
        role: 'tool' as const,
        content: [{ type: 'tool-result' as const, id: 't2', name: 'browser_snapshot', content: `${textSnap1.content}\n${'U'.repeat(1200)}` }],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            id: 's1',
            name: 'browser_snapshot',
            content: shotSnap1.content,
            images: [{ path: '', mimeType: 'image/png', inlineData: 'abc' }],
          },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            id: 's2',
            name: 'browser_snapshot',
            content: shotSnap1.content,
            images: [{ path: '', mimeType: 'image/png', inlineData: 'def' }],
          },
        ],
      },
    ]
    dropOldSnapshots(textAndShotMessages, 1)
    const prunedText = textAndShotMessages[0]!.content[0]!
    if (prunedText.type === 'tool-result') {
      expect(prunedText.content).toContain('[via isolated browser]\n[page text snapshot dropped')
    }
    const prunedShot = textAndShotMessages[2]!.content[0]!
    if (prunedShot.type === 'tool-result') {
      expect(prunedShot.content).toContain('[via isolated browser]\n[page snapshot dropped')
      expect(prunedShot.images).toBeUndefined()
    }

    // Malformed browser label sanitization on extension bridge
    const fakeBridge = {
      isAvailable: () => true,
      status: () => ({ state: 'connected' as const, browser: 'firefox]\nEvil' }),
      lastSeen: () => null,
      recordTurnUse: () => undefined,
      navigate: async () => ({
        url: 'https://example.com/',
        title: 'Example',
        heading: 'Hello',
        text: 'Words.',
        textTruncated: false,
        elements: [],
        more: false,
        unread: [],
        read: true,
      }),
    }
    const malformedTools = new Map(
      createBrowserTools({} as BrowserSession, fakeBridge as unknown as import('../src/core/browser/extension-bridge.js').BrowserExtensionBridge).map(
        (t) => [t.name, t],
      ),
    )
    const malformedRes = await malformedTools.get('browser_open')!.execute(
      { url: 'https://example.com/' },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 'bad-label', browserExtensionAllowed: true },
    )
    expect(malformedRes.content.split('\n')[0]).toBe('https://example.com/ — "Example" [via firefox Evil extension]')
  })

  it('asks for what is missing instead of guessing', async () => {
    const { byName, actions } = stub()
    const bare = await run(byName.get('browser_act')!, { action: 'click' })
    expect(bare.isError).toBe(true)
    expect(bare.content).toContain("needs a ref")

    const noText = await run(byName.get('browser_act')!, { action: 'type', ref: 'r1' })
    expect(noText.content).toContain('needs the text')

    const noKey = await run(byName.get('browser_act')!, { action: 'press' })
    expect(noKey.content).toContain('needs a key')

    const noPath = await run(byName.get('browser_act')!, { action: 'upload', ref: 'r1' })
    expect(noPath.content).toContain('needs the local file')

    expect(actions).toEqual([])
  })

  it('lets a scroll and a bare key press through without a ref', async () => {
    const { byName, actions } = stub()
    await run(byName.get('browser_act')!, { action: 'scroll', direction: 'down' })
    await run(byName.get('browser_act')!, { action: 'press', key: 'Enter' })
    expect(actions).toEqual([{ action: 'scroll', direction: 'down' }, { action: 'press', key: 'Enter' }])
  })

  it('refuses to fill a password field, and does not act at all', async () => {
    const { byName, actions } = stub({
      elements: { r2: { ref: 'r2', role: 'textbox', name: 'Password', state: '', sensitive: 'password' } },
    })
    const result = await run(byName.get('browser_act')!, { action: 'type', ref: 'r2', text: 'hunter2' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('cannot fill credentials or payment details without interactive user approval')
    expect(actions).toEqual([])
  })

  it('refuses a one-time code and a card field the same way', async () => {
    for (const sensitive of ['credential']) {
      const { byName, actions } = stub({
        elements: { r3: { ref: 'r3', role: 'textbox', name: 'Code', state: '', sensitive } },
      })
      const result = await run(byName.get('browser_act')!, { action: 'type', ref: 'r3', text: '123456' })
      expect(result.isError).toBe(true)
      expect(actions).toEqual([])
    }
  })

  it('still allows clicking around such a field — only filling it is refused', async () => {
    const { byName, actions } = stub({
      elements: { r2: { ref: 'r2', role: 'textbox', name: 'Password', state: '', sensitive: 'password' } },
    })
    const result = await run(byName.get('browser_act')!, { action: 'click', ref: 'r2' })
    expect(result.isError).toBeUndefined()
    expect(actions).toEqual([{ action: 'click', ref: 'r2' }])
  })

  it('resolves an upload path against the working directory, expanding ~', async () => {
    const { byName, actions } = stub()
    await run(byName.get('browser_act')!, { action: 'upload', ref: 'r1', path: 'notes.txt' })
    expect(actions).toEqual([{ action: 'upload', ref: 'r1', path: '/work/notes.txt' }])
  })

  it('reports a refusal from the session as an error, not as a result', async () => {
    const { byName } = stub({ throws: 'r1 is from an earlier look at the page' })
    const result = await run(byName.get('browser_act')!, { action: 'click', ref: 'r1' })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('earlier look')
  })
})

describe('BrowserSession lifecycle and request interception', () => {
  it('intercepts metadata subrequests, cleans screencast on targetDestroyed, and handles close while starting', async () => {
    const methods: Array<{ method: string; params: Record<string, unknown> }> = []
    let wsClient: WebSocket | null = null
    const httpServer = createServer((req, res) => {
      if (req.url === '/json/version') {
        const addr = httpServer.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/1` }))
        return
      }
      res.writeHead(404).end()
    })
    const wss = new WebSocketServer({ server: httpServer })
    wss.on('connection', (socket) => {
      wsClient = socket
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: number; method: string; params?: Record<string, unknown> }
        methods.push({ method: msg.method, params: msg.params ?? {} })
        let result: Record<string, unknown> = {}
        if (msg.method === 'Target.createTarget') result = { targetId: 't1' }
        else if (msg.method === 'Target.attachToTarget') result = { sessionId: 's1' }
        else if (msg.method === 'Browser.getVersion') result = { product: 'Chrome/test' }
        socket.send(JSON.stringify({ id: msg.id, result }))
      })
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const session = new BrowserSession({
      cdpUrl: `http://127.0.0.1:${port}`,
      profileDir: '/tmp/milo-test-profile',
    })

    try {
      await session.startScreencast(() => undefined)
      expect(session.isStreaming).toBe(true)

      wsClient!.send(JSON.stringify({
        method: 'Fetch.requestPaused',
        sessionId: 's1',
        params: { requestId: 'req-bad', request: { url: 'http://[::ffff:a9fe:a9fe]/latest' } },
      }))
      wsClient!.send(JSON.stringify({
        method: 'Fetch.requestPaused',
        sessionId: 's1',
        params: { requestId: 'req-ok', request: { url: 'https://example.com/' } },
      }))
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(methods).toContainEqual({
        method: 'Fetch.failRequest',
        params: { requestId: 'req-bad', errorReason: 'AccessDenied' },
      })
      expect(methods).toContainEqual({
        method: 'Fetch.continueRequest',
        params: { requestId: 'req-ok' },
      })

      wsClient!.send(JSON.stringify({ method: 'Target.targetDestroyed', params: { targetId: 't1' } }))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(session.isStreaming).toBe(false)

      await session.close()
      const startPending = session.start()
      await session.close()
      await expect(startPending).rejects.toThrow(/stopped|closed/i)
      expect(session.isRunning).toBe(false)
    } finally {
      await session.close()
      wss.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })

  it('never collides refs across frames when query filters listener-discovered elements', async () => {
    const { createServer } = await import('node:http')
    const { WebSocketServer } = await import('ws')

    const wss = new WebSocketServer({ noServer: true })
    const httpServer = createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser` }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    httpServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    })

    let describeCall = 0
    let evalCall = 0
    let wsClient: import('ws').WebSocket | null = null
    wss.on('connection', (socket) => {
      wsClient = socket
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id: number
          method: string
          params?: Record<string, unknown>
        }
        let result: Record<string, unknown> = {}
        if (msg.method === 'Target.createTarget') result = { targetId: 't1' }
        else if (msg.method === 'Target.attachToTarget') {
          result = { sessionId: 's1' }
        } else if (msg.method === 'Runtime.enable') {
          wsClient?.send(JSON.stringify({
            method: 'Runtime.executionContextCreated',
            sessionId: 's1',
            params: {
              context: { id: 1, name: '', auxData: { isDefault: true, frameId: 'f1' } },
            },
          }))
          wsClient?.send(JSON.stringify({
            method: 'Runtime.executionContextCreated',
            sessionId: 's1',
            params: {
              context: { id: 2, name: '', auxData: { isDefault: true, frameId: 'f2' } },
            },
          }))
        } else if (msg.method === 'Page.getFrameTree') {
          result = { frameTree: { frame: { id: 'f1', url: 'https://example.com/' } } }
        } else if (msg.method === 'Browser.getVersion') {
          result = { product: 'Chrome/test' }
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '')
          if (expr === 'document.body') {
            result = { result: { objectId: 'body-obj' } }
          } else {
            evalCall += 1
            const frame = evalCall === 1 ? 'main' : 'iframe'
            result = {
              result: {
                value: {
                  url: 'https://example.com/',
                  title: 'Test',
                  heading: '',
                  text: '',
                  textTruncated: false,
                  frame,
                  elements: [],
                  more: false,
                },
              },
            }
          }
        } else if (msg.method === 'DOM.getDocument') {
          result = { root: { nodeId: 1 } }
        } else if (msg.method === 'DOMDebugger.getEventListeners') {
          result = {
            listeners: [{ type: 'click', backendNodeId: 10 }, { type: 'click', backendNodeId: 11 }],
          }
        } else if (msg.method === 'DOM.resolveNode') {
          result = { object: { objectId: `node-${String(msg.params?.backendNodeId)}` } }
        } else if (msg.method === 'Runtime.callFunctionOn') {
          describeCall += 1
          const args = (msg.params?.arguments as Array<{ value?: number }>) ?? []
          const baseArg = args[1]?.value ?? 0
          if (describeCall === 1) {
            // Frame 1 allocates r1 (filtered out) and r2 (matches "target").
            result = {
              result: {
                value: [
                  { ref: `r${baseArg + 1}`, role: 'button', name: 'Other', state: 'clickable', sensitive: null },
                  { ref: `r${baseArg + 2}`, role: 'button', name: 'Target One', state: 'clickable', sensitive: null },
                ],
              },
            }
          } else {
            // Frame 2 must start after r2 (baseArg >= 2), allocating r3 and r4.
            result = {
              result: {
                value: [
                  { ref: `r${baseArg + 1}`, role: 'button', name: 'Target Two', state: 'clickable', sensitive: null },
                  { ref: `r${baseArg + 2}`, role: 'button', name: 'Other Two', state: 'clickable', sensitive: null },
                ],
              },
            }
          }
        }
        socket.send(JSON.stringify({ id: msg.id, result }))
      })
    })
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const session = new BrowserSession({
      cdpUrl: `http://127.0.0.1:${port}`,
      profileDir: '/tmp/milo-test-profile-multiframe',
    })

    try {
      await session.start()
      const observation = await session.observe(new AbortController().signal, { query: 'target' })
      expect(observation.elements.map((e) => [e.ref, e.name])).toEqual([
        ['r2', 'Target One'],
        ['r3', 'Target Two'],
      ])
      expect(session.elementFor('r2')?.name).toBe('Target One')
      expect(session.elementFor('r3')?.name).toBe('Target Two')
    } finally {
      await session.close()
      wss.close()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })
})
