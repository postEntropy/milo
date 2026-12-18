import { describe, expect, it } from 'vitest'
import type { Message } from '../src/core/providers/types.js'
import { transcriptOf } from '../src/gateways/web/transcript.js'

const register = (file: { path: string; name: string; mimeType: string }) => ({
  id: file.path,
  name: file.name,
  mimeType: file.mimeType,
  size: 0,
  image: false,
})

const of = (messages: Message[]) => transcriptOf(messages, register)

/** One turn: prose, a call, and the result that came back for it. */
function turn(call: { id: string; name: string; args?: unknown }, result?: { isError?: boolean }): Message[] {
  return [
    { role: 'user', content: [{ type: 'text', text: 'look' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool-call', id: call.id, name: call.name, args: call.args ?? { path: 'a.txt' } }] },
    ...(result
      ? [{ role: 'tool' as const, content: [{ type: 'tool-result' as const, id: call.id, name: call.name, content: 'ok', isError: result.isError === true }] }]
      : []),
  ]
}

const toolParts = (messages: Message[], level?: 'full' | 'name' | 'off') =>
  transcriptOf(messages, register, level).flatMap((message) => message.parts).filter((part) => part.kind === 'tool')

describe('transcriptOf — a turn keeps the order it happened in', () => {
  it('restores a separate label for each thought on the web and phone', () => {
    expect(of([{ role: 'assistant', thoughtMs: 3900, content: [
      { type: 'reasoning', text: 'first', durationMs: 3000 },
      { type: 'reasoning', text: 'second', durationMs: 900 },
    ] }]).at(-1)?.parts).toEqual([
      { kind: 'reasoning', text: 'first', label: 'Thought for 3s' },
      { kind: 'reasoning', text: 'second', label: 'Thought' },
    ])
  })

  it('draws a tool line between the prose around it', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'reading first' },
          { type: 'text', text: 'Checking the file.' },
          { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'a.txt' } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read_file', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'It is fine.' }] },
    ]

    // The thought, the words before the call, the call, and the words after it —
    // appended across the two steps of the one turn, in the order they were said.
    expect(of(messages).at(-1)?.parts).toEqual([
      { kind: 'reasoning', text: 'reading first' },
      { kind: 'text', text: 'Checking the file.' },
      { kind: 'tool', tool: { name: 'read_file', text: 'Read a.txt', input: 'path: a.txt', state: 'done', result: 'ok' } },
      { kind: 'text', text: 'It is fine.' },
    ])
  })

  it('carries how long the turn waited, so a reload says what the live turn said', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'reading first' },
          { type: 'text', text: 'Fine.' },
        ],
        thoughtMs: 3200,
      },
    ]

    // The line over the thought: the number the turn itself drew, not a live-only one.
    expect(of(messages).at(-1)?.thoughtMs).toBe(3200)
  })

  it('draws the checks again on a reload, under the answer they verified', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'fix it' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        verification: { ok: false, text: 'Checks failed — test.\n\n$ npm test\nboom' },
      },
    ]

    // The gate's card is state kept on the turn, not a live-only event — so reopening
    // a conversation draws the same block the turn drew instead of losing it.
    expect(of(messages).at(-1)?.parts).toEqual([
      { kind: 'text', text: 'Done.' },
      { kind: 'verification', ok: false, text: 'Checks failed — test.\n\n$ npm test\nboom' },
    ])
  })

  it('leaves no tool line for a tool that draws its own thing', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'todo', args: { todos: [{ content: 'Step', status: 'pending' }] } },
        ],
      },
    ]

    expect(of(messages)[0]?.parts).toEqual([{ kind: 'todo', items: [{ content: 'Step', status: 'pending' }] }])
  })

  it('keeps the prose the person sent, and the files with it, on their own message', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see this' },
          { type: 'image', mimeType: 'image/png', path: '/img/a.png', name: 'a.png' },
        ],
      },
    ]

    expect(of(messages)[0]).toMatchObject({
      role: 'user',
      parts: [{ kind: 'text', text: 'see this' }],
      attachments: [{ name: 'a.png' }],
    })
  })

  it('carries when a message was said, dated from the start of the turn', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }], at: 1_000 },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }], at: 2_000 },
      { role: 'assistant', content: [{ type: 'text', text: 'It is fine.' }], at: 3_500 },
    ]

    // The turn is drawn as one message, so it is dated when it began — the last
    // step's time is not the message's.
    expect(of(messages)).toMatchObject([
      { role: 'user', at: 1_000 },
      { role: 'assistant', at: 2_000 },
    ])
  })

  it('leaves the time absent on a message that carries none', () => {
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'look' }] }]

    expect(of(messages)[0]).not.toHaveProperty('at')
  })

  it('carries the raw copy of the turn, the tool result from its `tool` message included', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'a.txt' } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read_file', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'It is fine.' }] },
    ]

    const raw = of(messages).at(-1)?.raw ?? ''
    expect(raw).toContain('Checking.')
    expect(raw).toContain('**Read**')
    expect(raw).toContain('a.txt')
    expect(raw).toContain('**Result**')
    expect(raw).toContain('ok')
    expect(raw).toContain('It is fine.')
  })

  it('leaves the raw off a turn that is only prose', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] },
    ]

    expect(of(messages).at(-1)).not.toHaveProperty('raw')
  })
})

describe('transcriptOf — the display level is applied the same way the live turn applies it', () => {
  const messages = turn({ id: 'c1', name: 'read_file' }, {})

  it('draws the value beside the name, and the result under it, at full detail', () => {
    expect(toolParts(messages, 'full')).toEqual([
      { kind: 'tool', tool: { name: 'read_file', text: 'Read a.txt', input: 'path: a.txt', state: 'done', result: 'ok' } },
    ])
  })

  it('withholds the value and the result at name detail, rather than shortening the line', () => {
    expect(toolParts(messages, 'name')).toEqual([
      { kind: 'tool', tool: { name: 'read_file', text: 'Read', state: 'done' } },
    ])
  })

  it('leaves the call out entirely at off, which is what the live turn does', () => {
    expect(toolParts(messages, 'off')).toEqual([])
  })

  it('defaults to full, so a caller that says nothing draws what it always did', () => {
    expect(toolParts(messages)).toEqual(toolParts(messages, 'full'))
  })
})

describe('transcriptOf — how a call ended', () => {
  it('says a call failed, which a reload used to hide', () => {
    expect(toolParts(turn({ id: 'c1', name: 'shell_command', args: { command: 'npm test' } }, { isError: true }))).toEqual([
      { kind: 'tool', tool: { name: 'shell_command', text: 'npm test', input: 'npm test', state: 'failed', result: 'ok' } },
    ])
  })

  it('says a call finished when its result came back clean', () => {
    expect(toolParts(turn({ id: 'c1', name: 'grep' }, {}))).toEqual([
      { kind: 'tool', tool: { name: 'grep', text: 'Searched a.txt', input: 'path: a.txt', state: 'done', result: 'ok' } },
    ])
  })

  it('leaves the result off a call that came back with nothing worth a line', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'grep', args: { pattern: 'x' } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'grep', content: '   \n' }] },
    ]

    expect(toolParts(messages)).toEqual([
      { kind: 'tool', tool: { name: 'grep', text: 'Searched x', input: 'pattern: x', state: 'done' } },
    ])
  })

  it('says nothing about a call whose result never came, rather than guessing', () => {
    expect(toolParts(turn({ id: 'c1', name: 'grep' }))).toEqual([
      { kind: 'tool', tool: { name: 'grep', text: 'Searched a.txt', input: 'path: a.txt' } },
    ])
  })

  it('still says a call failed when the call itself is not drawn', () => {
    // `todo` draws the checklist in its own place, but a failure of it is news.
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'plan it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'todo', args: { todos: [{ content: 'Step', status: 'pending' }] } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'todo', content: 'no', isError: true }] },
    ]

    expect(toolParts(messages)).toEqual([{ kind: 'tool', tool: { name: 'todo', text: 'Plan', state: 'failed' } }])
  })

  it('leaves a hidden call that went fine out of the transcript', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'plan it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'todo', args: { todos: [{ content: 'Step', status: 'pending' }] } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'todo', content: 'ok', isError: false }] },
    ]

    expect(toolParts(messages)).toEqual([])
  })
})
describe('transcriptOf — the second copy, without the tool output', () => {
  it('carries the copy without the output beside the whole one', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool-call', id: 'c1', name: 'read_file', args: { path: 'a.txt' } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'read_file', content: 'ok' }] },
    ]

    const message = of(messages).at(-1)
    expect(message?.raw).toContain('ok')
    // The path: the call and its arguments stay, the result's own words go.
    expect(message?.rawNoOutput).toContain('**Read**')
    expect(message?.rawNoOutput).toContain('a.txt')
    expect(message?.rawNoOutput).not.toContain('ok')
  })

  it('reads a write back with the lines it changed, at the level that draws them', () => {
    const change = [{
      path: 'a.ts',
      additions: 1,
      deletions: 1,
      lines: [{ kind: 'add' as const, text: 'const b = 3', new: 2 }],
    }]
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'edit' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'edit_file', args: { path: 'a.ts' } }] },
      { role: 'tool', content: [{ type: 'tool-result', id: 'c1', name: 'edit_file', content: 'Edited a.ts', change }] },
    ]

    expect(toolParts(messages)[0]).toMatchObject({ tool: { change } })
    // `name` asked for the line alone, so the change is withheld with the result.
    expect(toolParts(messages, 'name')[0]).not.toMatchObject({ tool: { change } })
  })

  it('registers persisted tool images on the call at full detail and withholds them below', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'check screenshot' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'view_image', args: { path: '/tmp/milo-1000/scratch/current.png' } }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: 'c1',
            name: 'view_image',
            content: 'Looking at /tmp/milo-1000/scratch/current.png.',
            images: [{ mimeType: 'image/png', path: '/milo/images/abc.png' }],
          },
        ],
      },
    ]

    const parts = toolParts(messages)
    expect(parts[0]).toMatchObject({
      tool: {
        name: 'view_image',
        input: 'path: /tmp/milo-1000/scratch/current.png',
        images: [{ id: '/milo/images/abc.png', name: 'current.png', mimeType: 'image/png' }],
      },
    })
    expect(parts[0]?.kind === 'tool' ? parts[0].tool.result : undefined).toBeUndefined()
    expect(toolParts(messages, 'name')[0]).not.toMatchObject({ tool: { images: expect.anything() } })
  })

  it('keeps tool images matched to their own turn when call ids repeat and names browser shots', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'view_image', args: { path: '/tmp/first.png' } }] },
      {
        role: 'tool',
        content: [{ type: 'tool-result', id: 'c1', name: 'view_image', content: 'Looking at /tmp/first.png.', images: [{ mimeType: 'image/png', path: '/milo/images/first.png' }] }],
      },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'view_image', args: { path: '/tmp/second.png' } }] },
      {
        role: 'tool',
        content: [{ type: 'tool-result', id: 'c1', name: 'view_image', content: 'Looking at /tmp/second.png.', images: [{ mimeType: 'image/png', path: '/milo/images/second.png' }] }],
      },
      { role: 'user', content: [{ type: 'text', text: 'browser' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'browser_snapshot', args: { mode: 'shot' } }] },
      {
        role: 'tool',
        content: [{ type: 'tool-result', id: 'c1', name: 'browser_snapshot', content: 'The viewport as it is now.', images: [{ mimeType: 'image/jpeg', path: '/milo/images/shot.jpg' }] }],
      },
    ]

    expect(toolParts(messages)).toMatchObject([
      { tool: { name: 'view_image', images: [{ id: '/milo/images/first.png', name: 'first.png' }] } },
      { tool: { name: 'view_image', images: [{ id: '/milo/images/second.png', name: 'second.png' }] } },
      { tool: { name: 'browser_snapshot', images: [{ id: '/milo/images/shot.jpg', name: 'browser-snapshot.jpg', mimeType: 'image/jpeg' }] } },
    ])
  })

  it('leaves the no-output copy off when it would read as the whole one', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'look' }] },
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'thinking it over' }, { type: 'text', text: 'It is fine.' }],
      },
    ]

    const message = of(messages).at(-1)
    expect(message).toHaveProperty('raw')
    // Nothing came back to leave out, so there is no second copy to offer.
    expect(message).not.toHaveProperty('rawNoOutput')
  })
})
