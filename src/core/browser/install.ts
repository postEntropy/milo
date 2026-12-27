import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { errorMessage } from '../../util/errors.js'
import { humanSize } from '../../util/format.js'

/**
 * Getting a browser without asking anyone for a password.
 *
 * The distro's package manager is the obvious route and the wrong one: it needs
 * sudo, its package is named differently on every distribution, and none of that
 * is something a settings screen can do on someone's behalf. Chrome for Testing
 * is the build Google publishes for exactly this purpose — a plain archive, no
 * installer, no root — and it is the one route that works the same on every
 * platform Milo runs on.
 */

const INDEX_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'

const BLOOD_RELEASE_URL = 'https://api.github.com/repos/context-dot-dev/blood-browser/releases/latest'

interface GitHubRelease {
  tag_name?: string
  assets?: { name?: string; browser_download_url?: string }[]
}

interface Index {
  channels?: {
    Stable?: {
      version?: string
      downloads?: { chrome?: { platform?: string; url?: string }[] }
    }
  }
}

/** Where the install has got to, for a screen that has to say something. */
export type InstallProgress = (line: string) => void

export interface InstalledBrowser {
  path: string
  version: string
}

/** The platform name Google uses for this machine. There is no Linux ARM build. */
function platformKey(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'linux') return 'linux64'
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
  if (platform === 'win32') return 'win64'
  return null
}

/** Where the binary sits inside the archive, once extracted. */
function binaryInside(key: string): string {
  if (key === 'win64') return path.join('chrome-win64', 'chrome.exe')
  if (key.startsWith('mac')) {
    return path.join(
      `chrome-${key}`,
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    )
  }
  return path.join('chrome-linux64', 'chrome')
}

/**
 * Downloads a Chrome for Testing build into `destDir` and hands back the binary.
 * Nothing here needs root, and nothing is installed system-wide: the browser
 * belongs to Milo's own directory like its config does.
 */
export async function installChromeForTesting(options: {
  destDir: string
  platform?: NodeJS.Platform
  arch?: string
  onProgress?: InstallProgress
  signal?: AbortSignal
}): Promise<InstalledBrowser> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const key = platformKey(platform, arch)
  const report = options.onProgress ?? (() => undefined)
  if (!key) throw new Error(`there is no Chrome for Testing build for ${platform}/${arch}`)

  report('looking up the current stable version')
  const index = await get<Index>(INDEX_URL, options.signal)
  const stable = index.channels?.Stable
  const version = stable?.version
  const url = stable?.downloads?.chrome?.find((entry) => entry.platform === key)?.url
  if (!version || !url) throw new Error('Google did not list a download for this platform')

  await mkdir(options.destDir, { recursive: true })
  const archive = path.join(options.destDir, `chrome-${version}.zip`)

  report(`downloading Chrome ${version} (${key})`)
  const bytes = await download(url, archive, report, options.signal)

  report(`extracting ${Math.round(bytes / 1_048_576)} MB`)
  await extract(archive, options.destDir, platform)

  const binary = path.join(options.destDir, binaryInside(key))
  if (!existsSync(binary)) {
    throw new Error('the archive did not contain the browser where it was expected')
  }
  if (platform !== 'win32') await chmod(binary, 0o755)

  await rm(archive, { force: true })
  report(`ready: Chrome ${version}`)
  return { path: binary, version }
}

/** The version a browser binary reports, or null when it will not say. */
export function chromeVersion(binary: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const done = (value: string | null) => resolve(value)
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.once('error', () => done(null))
    child.once('close', () => {
      const match = out.match(/(\d+[\d.]+)/)
      done(match ? match[1]! : null)
    })
    setTimeout(() => {
      child.kill('SIGKILL')
      done(out.match(/(\d+[\d.]+)/)?.[1] ?? null)
    }, 3_000).unref()
  })
}

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return (await response.json()) as T
}

/**
 * Fetches one artifact to disk.
 *
 * Nothing is written until the whole body has been read and is at least
 * `minimumBytes`, because a file that exists is a file the rest of Milo will
 * treat as installed — so `network down`, a captive portal answering 200 with
 * twelve bytes, or a kill mid-stream must all leave no file at all, and the
 * failure has to happen here rather than at launch.
 */
async function download(
  url: string,
  file: string,
  report: InstallProgress,
  signal?: AbortSignal,
  minimumBytes = 1,
): Promise<number> {
  const response = await fetch(url, { signal, redirect: 'follow' })
  if (!response.ok) throw new Error(`the download answered ${response.status}`)
  if (!response.body) throw new Error('the download came back empty')

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let announced = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
    // Every 10 MB, so the wait says something without becoming a log.
    if (total - announced >= 10_485_760) {
      announced = total
      report(`downloading Chrome — ${Math.round(total / 1_048_576)} MB`)
    }
  }
  if (total < minimumBytes) {
    throw new Error(`the download was only ${humanSize(total)} — too small to be what was asked for`)
  }

  await writeFile(file, Buffer.concat(chunks), { mode: 0o755 })
  return total
}

/** `unzip` is on macOS/Linux; Windows 10/11 has built-in `tar` (bsdtar) and PowerShell Expand-Archive. */
function runExtract(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('error', (err) => reject(err))
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} failed: ${stderr.trim() || `exit ${code}`}`))
    })
  })
}

async function extract(archive: string, destDir: string, platform = process.platform): Promise<void> {
  if (platform === 'win32') {
    const archiveDir = path.dirname(archive)
    const archiveName = path.basename(archive)
    try {
      await runExtract('tar', ['-xf', archiveName, '-C', destDir], archiveDir)
      return
    } catch {
      const escapedArchive = archive.replaceAll("'", "''")
      const escapedDest = destDir.replaceAll("'", "''")
      await runExtract('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedArchive}' -DestinationPath '${escapedDest}' -Force`,
      ])
      return
    }
  }

  try {
    await runExtract('unzip', ['-q', '-o', archive, '-d', destDir])
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      throw new Error('could not run `unzip` — install it, or download Chrome yourself and set browser.chromePath')
    }
    throw error
  }
}

/** Best effort, for a settings screen that would rather say why than nothing. */
export async function tryInstall(destDir: string, report: InstallProgress): Promise<InstalledBrowser | null> {
  try {
    return await installChromeForTesting({ destDir, onProgress: report })
  } catch (error) {
    report(`could not install: ${errorMessage(error)}`)
    return null
  }
}

function bloodAssetName(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'linux' && arch === 'x64') return 'blood-browser-linux-x64.gz'
  if (platform === 'linux' && arch === 'arm64') return 'blood-browser-linux-arm64.gz'
  if (platform === 'darwin' && arch === 'arm64') return 'blood-browser-macos-arm64.gz'
  if (platform === 'win32' && arch === 'x64') return 'blood-browser-windows-x64.exe'
  return null
}

function parseSha256Sums(text: string, assetName: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/)
    if (!match) continue
    const [, hash, file] = match
    if (file?.trim() === assetName) return hash!.toLowerCase()
  }
  return null
}

async function fetchBuffer(
  url: string,
  report: InstallProgress,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const response = await fetch(url, { signal, redirect: 'follow' })
  if (!response.ok) throw new Error(`the download answered ${response.status}`)
  if (!response.body) throw new Error('the download came back empty')

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let announced = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
    if (total - announced >= 5_242_880) {
      announced = total
      report(`downloading ${label} — ${Math.round(total / 1_048_576)} MB`)
    }
  }
  if (total < 1) throw new Error('the download came back empty')
  return Buffer.concat(chunks)
}

/**
 * Downloads the latest Blood Browser release into `destDir`, verifies its SHA-256
 * against `SHA256SUMS`, decompresses `.gz` assets with Node's `zlib`, and writes
 * the executable binary.
 */
export async function installBloodBrowser(options: {
  destDir: string
  platform?: NodeJS.Platform
  arch?: string
  onProgress?: InstallProgress
  signal?: AbortSignal
  releaseUrl?: string
}): Promise<InstalledBrowser> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const assetName = bloodAssetName(platform, arch)
  const report = options.onProgress ?? (() => undefined)
  if (!assetName) throw new Error(`there is no Blood Browser build for ${platform}/${arch}`)

  report('looking up the latest Blood Browser release')
  const release = await get<GitHubRelease>(options.releaseUrl ?? BLOOD_RELEASE_URL, options.signal)
  const version = (release.tag_name ?? '').replace(/^v/, '') || 'latest'
  const assetUrl = release.assets?.find((entry) => entry.name === assetName)?.browser_download_url
  const sumsUrl = release.assets?.find((entry) => entry.name === 'SHA256SUMS')?.browser_download_url
  if (!assetUrl) throw new Error(`Blood Browser release did not include ${assetName}`)
  if (!sumsUrl) throw new Error('Blood Browser release did not include SHA256SUMS')

  report(`downloading Blood Browser ${version} (${assetName})`)
  const sumsResponse = await fetch(sumsUrl, {
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  })
  if (!sumsResponse.ok) throw new Error(`SHA256SUMS answered ${sumsResponse.status}`)
  const expectedHash = parseSha256Sums(await sumsResponse.text(), assetName)
  if (!expectedHash) throw new Error(`SHA256SUMS did not list ${assetName}`)

  const raw = await fetchBuffer(assetUrl, report, 'Blood Browser', options.signal)
  const actualHash = createHash('sha256').update(raw).digest('hex').toLowerCase()
  if (actualHash !== expectedHash) {
    throw new Error(`SHA-256 mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`)
  }

  const binaryBytes = assetName.endsWith('.gz') ? gunzipSync(raw) : raw
  await mkdir(options.destDir, { recursive: true })
  const binaryName = platform === 'win32' ? 'blood-browser.exe' : 'blood-browser'
  const binaryPath = path.join(options.destDir, binaryName)
  await writeFile(binaryPath, binaryBytes, { mode: 0o755 })
  if (platform !== 'win32') await chmod(binaryPath, 0o755)

  report(`ready: Blood Browser ${version}`)
  return { path: binaryPath, version }
}

/** Best effort Blood Browser install for settings screens. */
export async function tryInstallBloodBrowser(
  destDir: string,
  report: InstallProgress,
): Promise<InstalledBrowser | null> {
  try {
    return await installBloodBrowser({ destDir, onProgress: report })
  } catch (error) {
    report(`could not install: ${errorMessage(error)}`)
    return null
  }
}
