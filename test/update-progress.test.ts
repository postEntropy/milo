import { stripVTControlCharacters } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UpdateProgress } from '../src/bin/update-progress.js'

function render(isTTY = true, columns = 80, verbose = false) {
  const chunks: string[] = []
  const progress = new UpdateProgress({}, verbose, {
    isTTY, columns,
    write: (text: string | Uint8Array) => { chunks.push(String(text)); return true },
  })
  return { progress, chunks }
}

describe('update progress', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('animates one narrow line and clears it on failure without hiding the cursor', () => {
    vi.stubEnv('TERM', 'xterm').stubEnv('NO_COLOR', undefined)
    vi.useFakeTimers()
    const { progress, chunks } = render(true, 18)
    const listeners = process.listenerCount('exit')
    progress.start('Installing dependencies', 'Failed to install dependencies')
    vi.advanceTimersByTime(830)
    expect(chunks.length).toBeGreaterThan(1)
    for (const line of chunks) expect(stripVTControlCharacters(line).trimEnd().length).toBeLessThanOrEqual(18)
    progress.fail()
    expect(chunks.at(-2)).toBe('\r\x1b[2K')
    expect(stripVTControlCharacters(chunks.at(-1)!)).toContain('✗ Failed to install dependencies\n    0.8s')
    expect(chunks.join('')).not.toContain('?25l')
    expect(vi.getTimerCount()).toBe(0)
    expect(process.listenerCount('exit')).toBe(listeners)
  })

  it('times steps independently and highlights the commit hash and area', () => {
    vi.stubEnv('TERM', 'xterm').stubEnv('NO_COLOR', undefined)
    vi.useFakeTimers()
    const { progress, chunks } = render()
    vi.advanceTimersByTime(500)
    progress.start('Building Milo', 'Failed to build Milo')
    vi.advanceTimersByTime(1200)
    progress.done('Built Milo')
    progress.finish('Updated')
    const commits = [
      '13ea6b5 computer: hydrate linux display env',
      '6fc5b69 web: use native radio controls for reasoning effort',
      '2437b69 cli: let the session picker subscribe before sending enter in the test',
      'f421169 media: separate words clearly in the ocr test image',
      '0dbc359 browser: check the interactive approval message for password fields',
      '6b78cca agent: review progress every 75 rounds and pause repeated actions',
      '97be1f2 web: show running tool labels and hide the redundant streaming dot',
      '90aff0d web: preview images before and after sending',
      'f760c01 cli: streamline help, chat status and model selection',
      '84956c7 update: show timed progress and report recovery outcomes',
      'fb276cd docs: explain update rollback and interrupted builds',
    ]
    progress.commits(commits.join('\n'), 12)
    const output = chunks.join('')
    expect(output).toContain('\x1b[33m13ea6b5\x1b[0m')
    expect(output).toContain('\x1b[36mcomputer:\x1b[0m')
    expect(output).toContain('84956c7')
    expect(stripVTControlCharacters(output)).toMatch(/✓ Built Milo +1\.2s\n\n {2}Updated in 1\.7s/)
    expect(output).toContain('… and 2 more commits')
    expect(output).not.toContain('fb276cd')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('streams verbose output without animation', () => {
    vi.stubEnv('TERM', 'xterm').stubEnv('NO_COLOR', undefined)
    const { progress, chunks } = render(true, 80, true)
    progress.start('Building Milo', 'Failed to build Milo')
    progress.io.out('build detail')
    progress.done('Built Milo')
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toBe('build detail\n')
    expect(chunks[1]).toContain('Built Milo')
  })

  it.each([[false, 'xterm', undefined], [true, 'dumb', undefined], [true, 'xterm', '1'], [true, 'xterm', '']] as const)(
    'keeps logs plain for tty=%s TERM=%s NO_COLOR=%s', (tty, term, noColor) => {
      vi.stubEnv('TERM', term).stubEnv('NO_COLOR', noColor)
      const { progress, chunks } = render(tty)
      progress.start('Building Milo', 'Build failed')
      expect(chunks).toEqual([])
      progress.done('Built Milo')
      progress.commits('13ea6b5 computer: hydrate linux display env', 1)
      expect(chunks.join('')).not.toContain('\r')
      expect(chunks.join('')).not.toContain('\x1b')
      expect(chunks.at(-1)).toBe('  13ea6b5 computer: hydrate linux display env\n')
    },
  )
})
