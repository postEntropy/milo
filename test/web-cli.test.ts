import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runWeb } from '../src/gateways/web/command.js'
import {
  clearLiveWebState,
  isPortReachable,
  readLiveWebState,
  writeLiveWebState,
} from '../src/gateways/web/live.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('live web state', () => {
  it('persists 0600 web state, respects owner pid on clear, and drops stale files', () => {
    const dir = makeTempDir('milo-web-live-')
    const file = path.join(dir, 'web.json')

    writeLiveWebState(
      {
        pid: 1234,
        host: '0.0.0.0',
        port: 7717,
        url: 'http://127.0.0.1:7717/?t=secret',
        urls: ['http://100.90.143.67:7717/?t=secret'],
      },
      file,
    )

    expect(existsSync(file)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }

    const alive = readLiveWebState({ file, isPidRunning: (pid) => pid === 1234 })
    expect(alive?.url).toBe('http://127.0.0.1:7717/?t=secret')
    expect(alive?.urls).toEqual(['http://100.90.143.67:7717/?t=secret'])

    // Clearing from another PID leaves the active owner's state intact.
    clearLiveWebState(9999, file)
    expect(existsSync(file)).toBe(true)

    // Reading when PID is dead removes the stale file.
    expect(readLiveWebState({ file, isPidRunning: () => false })).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('probes real TCP reachability on loopback for wildcard binds', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0

    try {
      expect(await isPortReachable('0.0.0.0', port)).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    expect(await isPortReachable('127.0.0.1', port)).toBe(false)
  })
})

describe('milo web', () => {
  it('opens and prints the running milo serve URL when already active', async () => {
    const opened: string[] = []
    const lines: string[] = []

    await runWeb(['web'], {
      readLiveState: () => ({
        pid: process.pid,
        host: '0.0.0.0',
        port: 7717,
        url: 'http://127.0.0.1:7717/?t=abc',
        urls: ['http://100.90.143.67:7717/?t=abc'],
      }),
      isReachable: async () => true,
      openBrowser: (url) => opened.push(url),
      err: (line) => lines.push(line),
    })

    expect(opened).toEqual(['http://127.0.0.1:7717/?t=abc'])
    expect(lines.join('\n')).toContain('Milo web (running)')
    expect(lines.join('\n')).toContain('http://127.0.0.1:7717/?t=abc')
    expect(lines.join('\n')).toContain('http://100.90.143.67:7717/?t=abc')
  })

  it('prints the running URL without opening the browser when --no-open is passed', async () => {
    const opened: string[] = []
    const lines: string[] = []

    await runWeb(['web', '--no-open'], {
      readLiveState: () => ({
        pid: process.pid,
        host: '127.0.0.1',
        port: 7717,
        url: 'http://127.0.0.1:7717/?t=abc',
        urls: [],
      }),
      isReachable: async () => true,
      openBrowser: (url) => opened.push(url),
      err: (line) => lines.push(line),
    })

    expect(opened).toEqual([])
    expect(lines.join('\n')).toContain('http://127.0.0.1:7717/?t=abc')
  })
})
