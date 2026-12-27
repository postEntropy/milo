import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserSession } from '../src/core/browser/index.js'
import { findBloodBrowser, findBrowser, launchChrome } from '../src/core/browser/chrome.js'
import { installBloodBrowser } from '../src/core/browser/install.js'
import { BrowserSchema, DEFAULT_BROWSER } from '../src/core/config/schema.js'

const roots: string[] = []

function dir(): string {
  const made = mkdtempSync(path.join(tmpdir(), 'milo-blood-'))
  roots.push(made)
  return made
}

function binary(where: string, name: string, script = '#!/bin/sh\n'): string {
  const file = path.join(where, name)
  writeFileSync(file, script)
  chmodSync(file, 0o755)
  return file
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('BrowserSchema engine', () => {
  it('defaults engine to chromium and accepts blood', () => {
    expect(DEFAULT_BROWSER.engine).toBe('chromium')
    expect(BrowserSchema.parse({}).engine).toBe('chromium')
    expect(BrowserSchema.parse({ engine: 'blood' }).engine).toBe('blood')
    expect(() => BrowserSchema.parse({ engine: 'firefox' })).toThrow()
  })
})

describe('findBloodBrowser', () => {
  it('prefers explicit path, then bloodDir, then PATH', async () => {
    const explicitDir = dir()
    const bloodDir = dir()
    const pathDir = dir()

    const explicitBin = binary(explicitDir, 'custom-blood')
    const installedBin = binary(bloodDir, process.platform === 'win32' ? 'blood-browser.exe' : 'blood-browser')
    const pathBin = binary(pathDir, 'blood-browser')

    expect(await findBloodBrowser(explicitBin, { bloodDir, pathEnv: pathDir })).toBe(explicitBin)
    expect(await findBloodBrowser(null, { bloodDir, pathEnv: pathDir })).toBe(installedBin)
    expect(await findBloodBrowser(null, { bloodDir: dir(), pathEnv: pathDir })).toBe(pathBin)
    expect(await findBloodBrowser(null, { bloodDir: dir(), pathEnv: dir() })).toBeNull()
  })

  it('routes findBrowser to blood-browser when engine is blood', async () => {
    const bloodDir = dir()
    const installedBin = binary(bloodDir, process.platform === 'win32' ? 'blood-browser.exe' : 'blood-browser')
    expect(await findBrowser('blood', null, { bloodDir, pathEnv: dir() })).toBe(installedBin)
  })
})

describe('launchChrome with blood engine', () => {
  it.skipIf(process.platform === 'win32')('spawns blood-browser with serve --cdp flags and reads DevToolsActivePort', async () => {
    const binDir = dir()
    const profileDir = path.join(dir(), 'profile')
    const argsFile = path.join(binDir, 'args.txt')
    const fakeBin = binary(
      binDir,
      'blood-browser',
      `#!/bin/sh
printf '%s\n' "$@" > "${argsFile}"
mkdir -p "${profileDir}"
printf '49152\n/devtools/browser/test-id\n' > "${profileDir}/DevToolsActivePort"
sleep 5
`,
    )

    const launched = await launchChrome({
      chromePath: fakeBin,
      profileDir,
      headless: false,
      engine: 'blood',
      timeoutMs: 3_000,
    })

    try {
      expect(launched.handle.wsUrl).toBe('ws://127.0.0.1:49152/devtools/browser/test-id')
      const recordedArgs = readFileSync(argsFile, 'utf8').trim().split('\n')
      expect(recordedArgs).toEqual([
        'serve',
        '--cdp',
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--shared',
      ])
    } finally {
      launched.stop()
      await launched.exited
    }
  })
})

describe('BrowserSession with blood engine', () => {
  it('forces headless facts and reports missing blood-browser without mentioning Chromium', async () => {
    const session = new BrowserSession({
      engine: 'blood',
      chromePath: path.join(dir(), 'missing-blood-browser'),
      profileDir: path.join(dir(), 'profile'),
      headless: false,
    })

    expect(session.facts().headless).toBe(true)
    await expect(
      session.navigate('https://example.com', 'load', AbortSignal.timeout(5_000)),
    ).rejects.toThrow(/no Blood Browser found/)
  })
})

describe('installBloodBrowser', () => {
  it('verifies SHA-256 against SHA256SUMS, decompresses .gz, and writes executable binary', async () => {
    const payload = Buffer.from('#!/bin/sh\necho blood-browser 0.1.2\n')
    const gz = gzipSync(payload)
    const sha = createHash('sha256').update(gz).digest('hex')
    const assetName = 'blood-browser-linux-x64.gz'

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.1.2',
              assets: [
                { name: assetName, browser_download_url: 'https://example.test/asset.gz' },
                { name: 'SHA256SUMS', browser_download_url: 'https://example.test/SHA256SUMS' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://example.test/SHA256SUMS') {
          return new Response(`${sha}  ${assetName}\n`, { status: 200 })
        }
        if (url === 'https://example.test/asset.gz') {
          return new Response(gz, { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }),
    )

    const destDir = path.join(dir(), 'blood')
    const installed = await installBloodBrowser({
      destDir,
      platform: 'linux',
      arch: 'x64',
    })

    expect(installed.version).toBe('0.1.2')
    expect(installed.path).toBe(path.join(destDir, 'blood-browser'))
    expect(existsSync(installed.path)).toBe(true)
    expect(readFileSync(installed.path)).toEqual(payload)
    if (process.platform !== 'win32') {
      expect(statSync(installed.path).mode & 0o111).toBeGreaterThan(0)
    }
  })

  it('rejects a SHA-256 mismatch before writing the binary', async () => {
    const gz = gzipSync(Buffer.from('corrupt'))
    const assetName = 'blood-browser-linux-x64.gz'

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.1.2',
              assets: [
                { name: assetName, browser_download_url: 'https://example.test/asset.gz' },
                { name: 'SHA256SUMS', browser_download_url: 'https://example.test/SHA256SUMS' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url === 'https://example.test/SHA256SUMS') {
          return new Response(`${'0'.repeat(64)}  ${assetName}\n`, { status: 200 })
        }
        return new Response(gz, { status: 200 })
      }),
    )

    const destDir = path.join(dir(), 'blood')
    await expect(
      installBloodBrowser({ destDir, platform: 'linux', arch: 'x64' }),
    ).rejects.toThrow(/SHA-256 mismatch/)
    expect(existsSync(path.join(destDir, 'blood-browser'))).toBe(false)
  })
})

describe('Blood Browser end-to-end smoke test', () => {
  const smokeBin = process.env.MILO_TEST_BLOOD_BROWSER ?? ''

  it.skipIf(!smokeBin || !existsSync(smokeBin))('launches blood-browser, connects BrowserSession, and navigates a local page', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><head><title>Blood Smoke</title></head><body><h1>Hello Blood</h1><button>Go</button></body></html>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0

    const profileDir = path.join(dir(), 'profile')
    const session = new BrowserSession({
      engine: 'blood',
      chromePath: smokeBin,
      profileDir,
      headless: true,
    })

    try {
      const obs = await session.navigate(`http://127.0.0.1:${port}/`, 'load', AbortSignal.timeout(10_000))
      expect(obs.title).toBe('Blood Smoke')
      expect(obs.text).toContain('Hello Blood')
      expect(obs.elements.some((el) => el.role === 'button' && el.name === 'Go')).toBe(true)
      expect(session.facts().running).toBe(true)
      expect(session.facts().headless).toBe(true)
    } finally {
      await session.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
