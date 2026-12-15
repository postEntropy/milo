import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandIconResolver } from '../src/gateways/web/command-icons.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'milo-cmd-icons-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CommandIconResolver', () => {
  it('resolves a local .desktop entry and its scalable svg icon without hitting the network', async () => {
    const root = makeTempDir()
    const appDir = path.join(root, 'applications')
    const iconDir = path.join(root, 'icons')
    const svgDir = path.join(iconDir, 'hicolor', 'scalable', 'apps')
    mkdirSync(appDir, { recursive: true })
    mkdirSync(svgDir, { recursive: true })

    writeFileSync(
      path.join(appDir, 'omarchy-agent-agy.desktop'),
      '[Desktop Entry]\nName=Antigravity\nExec=omarchy-agent --agent agy\nIcon=omarchy-agent-agy\n',
    )
    writeFileSync(
      path.join(svgDir, 'omarchy-agent-agy.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#22aa66" d="M0 0h24v24z"/></svg>',
    )

    let fetched = 0
    const resolver = new CommandIconResolver({
      cacheDir: path.join(root, 'cache'),
      appDirs: [appDir],
      iconDirs: [iconDir],
      fetchImpl: async () => {
        fetched += 1
        return new Response('not found', { status: 404 })
      },
    })

    const resolved = await resolver.resolve('agy')
    expect(resolved).not.toBeNull()
    expect(resolved?.mimeType).toBe('image/svg+xml')
    expect(resolved?.monochrome).toBe(false)
    expect(resolved?.bytes.toString('utf8')).toContain('#22aa66')
    expect(fetched).toBe(0)
  })

  it('fetches official colored SVGs remotely, caches them on disk, and marks pure-black marks monochrome', async () => {
    const root = makeTempDir()
    const calls: string[] = []
    const resolver = new CommandIconResolver({
      cacheDir: path.join(root, 'cache'),
      appDirs: [],
      iconDirs: [],
      fetchImpl: async (input) => {
        const url = String(input)
        calls.push(url)
        if (url === 'https://cdn.simpleicons.org/ffmpeg') {
          return new Response('<svg fill="#007808" viewBox="0 0 24 24"><path d="M0 0h10v10z"/></svg>', { status: 200 })
        }
        if (url === 'https://cdn.simpleicons.org/opencode') {
          return new Response('<svg fill="#000000" viewBox="0 0 24 24"><path d="M0 0h10v10z"/></svg>', { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    })

    const ffmpeg1 = await resolver.resolve('ffmpeg')
    const ffmpeg2 = await resolver.resolve('ffmpeg')
    expect(ffmpeg1?.monochrome).toBe(false)
    expect(ffmpeg2?.bytes.toString('utf8')).toContain('#007808')
    expect(calls.filter((u) => u.includes('ffmpeg'))).toHaveLength(1)

    const opencode = await resolver.resolve('opencode')
    expect(opencode?.monochrome).toBe(true)
  })

  it('caches negative lookups and rejects invalid slugs', async () => {
    const root = makeTempDir()
    let calls = 0
    const resolver = new CommandIconResolver({
      cacheDir: path.join(root, 'cache'),
      appDirs: [],
      iconDirs: [],
      fetchImpl: async () => {
        calls += 1
        return new Response('', { status: 404 })
      },
    })

    expect(await resolver.resolve('../etc/passwd')).toBeNull()
    expect(await resolver.resolve('unknown-cli')).toBeNull()
    const callsAfterMiss = calls
    expect(await resolver.resolve('unknown-cli')).toBeNull()
    expect(calls).toBe(callsAfterMiss)
  })

  it('rasterizes svg icons to png when format=png is requested', async () => {
    const root = makeTempDir()
    let rasterCalls = 0
    const resolver = new CommandIconResolver({
      cacheDir: path.join(root, 'cache'),
      appDirs: [],
      iconDirs: [],
      fetchImpl: async () => new Response('<svg fill="#3976B4" viewBox="0 0 24 24"><path d="M0 0h10v10z"/></svg>', { status: 200 }),
      rasterizeSvg: async () => {
        rasterCalls += 1
        return Buffer.from('PNG_BYTES')
      },
    })

    const png1 = await resolver.resolve('rclone', 'png')
    const png2 = await resolver.resolve('rclone', 'png')
    expect(png1?.mimeType).toBe('image/png')
    expect(png1?.bytes.toString('utf8')).toBe('PNG_BYTES')
    expect(png2?.bytes.toString('utf8')).toBe('PNG_BYTES')
    expect(rasterCalls).toBe(1)
  })
})
