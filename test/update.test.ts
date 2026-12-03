import { describe, expect, it } from 'vitest'
import { formatUpdateCommitLine } from '../src/bin/update.js'

describe('milo update formatting', () => {
  it('highlights commit hash and area prefix when color is enabled', () => {
    const formatted = formatUpdateCommitLine(
      '13ea6b5 computer: hydrate linux display env in background service',
      true,
    )
    expect(formatted).toContain('\x1b[33m13ea6b5\x1b[0m')
    expect(formatted).toContain('\x1b[36mcomputer:\x1b[0m')
    expect(formatted).toContain('hydrate linux display env in background service')
  })

  it('keeps plain output when color is disabled', () => {
    const formatted = formatUpdateCommitLine(
      '13ea6b5 computer: hydrate linux display env in background service',
      false,
    )
    expect(formatted).toBe('  13ea6b5 computer: hydrate linux display env in background service')
  })
})
