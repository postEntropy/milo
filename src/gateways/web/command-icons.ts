import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { MILO_HOME } from '../../core/config/paths.js'

const execFileAsync = promisify(execFile)

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const CACHE_VERSION = 2
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 4000
const MAX_ICON_BYTES = 256 * 1024

/**
 * Small alias table for CLIs whose binary name differs from their app/brand
 * slug. No icons live here — every asset is still resolved dynamically from the
 * host system or public icon registries.
 */
const COMMAND_ALIASES: Record<string, string[]> = {
  agy: ['agy', 'omarchy-agent-agy', 'antigravity'],
  aws: ['amazonwebservices', 'amazonaws', 'aws'],
  claude: ['claude', 'anthropic'],
  codex: ['codex', 'openai'],
  gh: ['gh', 'github'],
  k9s: ['k9s', 'kubernetes'],
  kubectl: ['kubectl', 'kubernetes'],
  node: ['nodedotjs', 'node'],
  nvim: ['neovim'],
  psql: ['psql', 'postgresql'],
  py: ['python'],
  python3: ['python'],
  rg: ['rg', 'ripgrep'],
  t3: ['t3code', 'com.t3tools.t3code'],
  't3-code': ['t3code', 'com.t3tools.t3code'],
  t3code: ['t3code', 'com.t3tools.t3code'],
}

export interface ResolvedCommandIcon {
  bytes: Buffer
  mimeType: string
  monochrome: boolean
}

interface CachedMeta {
  version: number
  ext: 'svg' | 'png'
  mimeType: string
  monochrome: boolean
  needsTrim?: boolean
}

export interface CommandIconResolverOptions {
  cacheDir?: string
  appDirs?: string[]
  iconDirs?: string[]
  fetchImpl?: typeof fetch
  rasterizeSvg?: (svgBytes: Buffer) => Promise<Buffer | null>
  now?: () => number
}

function defaultAppDirs(): string[] {
  const home = os.homedir()
  return [
    path.join(home, '.local', 'share', 'applications'),
    '/usr/local/share/applications',
    '/usr/share/applications',
    '/var/lib/flatpak/exports/share/applications',
  ]
}

function defaultIconDirs(): string[] {
  const home = os.homedir()
  return [
    path.join(home, '.local', 'share', 'icons'),
    '/usr/local/share/icons',
    '/usr/share/icons',
    '/usr/share/pixmaps',
    '/var/lib/flatpak/exports/share/icons',
  ]
}

function candidatesFor(slug: string): string[] {
  return COMMAND_ALIASES[slug] ?? [slug]
}

function normalizeMonochromeSvg(svgText: string): string {
  return svgText.replace(/\bfill\s*=\s*["']currentColor["']/gi, 'fill="#000000"')
}

function needsSvgTrim(svgText: string): boolean {
  return !/viewBox\s*=\s*["']0\s+0\s+24\s+24["']/i.test(svgText)
}

async function isOpaquePng(pngPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('magick', ['identify', '-format', '%[opaque]', pngPath], { timeout: 3000 })
    return stdout.trim().toLowerCase() === 'true'
  } catch {
    return false
  }
}

async function trimAndFitPng(rawPngPath: string, outPngPath: string): Promise<boolean> {
  try {
    await execFileAsync(
      'magick',
      [rawPngPath, '-trim', '+repage', '-resize', '88x88', '-gravity', 'center', '-background', 'none', '-extent', '96x96', outPngPath],
      { timeout: 4000 },
    )
    return existsSync(outPngPath)
  } catch {
    return false
  }
}

async function defaultRasterizeSvg(svgBytes: Buffer): Promise<Buffer | null> {
  const normalized = Buffer.from(normalizeMonochromeSvg(svgBytes.toString('utf8')), 'utf8')
  const tmpDir = path.join(os.tmpdir(), 'milo-icon-raster')
  mkdirSync(tmpDir, { recursive: true })
  const base = path.join(tmpDir, `icon-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const inFile = `${base}.svg`
  const rawPng = `${base}.raw.png`
  const trimmedPng = `${base}.png`
  try {
    writeFileSync(inFile, normalized)
    await execFileAsync('rsvg-convert', ['-w', '128', '-h', '128', '-a', '-f', 'png', '-o', rawPng, inFile], {
      timeout: 4000,
    })
    if (await trimAndFitPng(rawPng, trimmedPng)) {
      return readFileSync(trimmedPng)
    }
    return readFileSync(rawPng)
  } catch {
    return null
  } finally {
    try { unlinkSync(inFile) } catch {}
    try { unlinkSync(rawPng) } catch {}
    try { unlinkSync(trimmedPng) } catch {}
  }
}

const ICON_SIZE_ORDER = ['scalable', '256x256', '128x128', '64x64', '48x48', '32x32']

function findIconFileByName(iconName: string, iconDirs: string[]): string | null {
  if (!iconName) return null
  if (path.isAbsolute(iconName)) {
    const ext = path.extname(iconName).toLowerCase()
    if ((ext === '.svg' || ext === '.png') && existsSync(iconName)) return iconName
    return null
  }
  const clean = iconName.replace(/\.(svg|png|xpm)$/i, '')
  const directDirs: string[] = []
  for (const root of iconDirs) {
    if (!existsSync(root)) continue
    for (const size of ICON_SIZE_ORDER) {
      directDirs.push(path.join(root, 'hicolor', size, 'apps'))
    }
    directDirs.push(root)
  }
  for (const dir of directDirs) {
    const svg = path.join(dir, `${clean}.svg`)
    if (existsSync(svg)) return svg
    const png = path.join(dir, `${clean}.png`)
    if (existsSync(png)) return png
  }
  return null
}

function parseDesktopField(content: string, key: string): string | null {
  const prefix = `${key}=`
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      const value = line.slice(prefix.length).trim()
      if (value) return value
    }
  }
  return null
}

function desktopMatchesCandidate(fileName: string, content: string, candidate: string): boolean {
  const base = fileName.replace(/\.desktop$/i, '').toLowerCase()
  if (base === candidate || base.endsWith(`.${candidate}`)) return true
  const exec = parseDesktopField(content, 'Exec')
  if (exec) {
    const parts = exec.split(/\s+/).map((p) => p.replace(/^["']|["']$/g, ''))
    const bin = (parts[0]?.split('/').pop() ?? '').toLowerCase()
    if (bin === candidate) return true
    for (let i = 0; i < parts.length - 1; i += 1) {
      if ((parts[i] === '--agent' || parts[i] === '-a') && parts[i + 1]?.toLowerCase() === candidate) {
        return true
      }
    }
  }
  const wmClass = parseDesktopField(content, 'StartupWMClass')?.toLowerCase()
  if (wmClass && (wmClass === candidate || wmClass.endsWith(`.${candidate}`))) return true
  return false
}

interface FoundIcon {
  bytes: Buffer
  ext: 'svg' | 'png'
  monochrome: boolean
  needsTrim: boolean
}

function findLocalDesktopIcon(candidates: string[], appDirs: string[], iconDirs: string[]): FoundIcon | null {
  for (const candidate of candidates) {
    const direct = findIconFileByName(candidate, iconDirs)
    if (direct) {
      const ext = direct.endsWith('.svg') ? 'svg' : 'png'
      const bytes = readFileSync(direct)
      const needsTrim = ext === 'svg' ? needsSvgTrim(bytes.toString('utf8')) : true
      return { bytes, ext, monochrome: true, needsTrim }
    }
    for (const dir of appDirs) {
      if (!existsSync(dir)) continue
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.endsWith('.desktop')) continue
        try {
          const content = readFileSync(path.join(dir, entry), 'utf8')
          if (!desktopMatchesCandidate(entry, content, candidate)) continue
          const iconRef = parseDesktopField(content, 'Icon')
          if (!iconRef) continue
          const resolved = findIconFileByName(iconRef, iconDirs)
          if (!resolved) continue
          const ext = resolved.endsWith('.svg') ? 'svg' : 'png'
          const bytes = readFileSync(resolved)
          const needsTrim = ext === 'svg' ? needsSvgTrim(bytes.toString('utf8')) : true
          return { bytes, ext, monochrome: true, needsTrim }
        } catch {}
      }
    }
  }
  return null
}

async function fetchSvg(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) return null
    const text = await res.text()
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_ICON_BYTES) return null
    const trimmed = text.trim()
    if (!trimmed.startsWith('<svg') && !trimmed.includes('<svg')) return null
    return trimmed
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function findSimpleIconsRemote(candidates: string[], fetchImpl: typeof fetch): Promise<FoundIcon | null> {
  for (const candidate of candidates) {
    const slug = encodeURIComponent(candidate)
    const simple = await fetchSvg(`https://cdn.simpleicons.org/${slug}`, fetchImpl)
    if (simple) {
      return {
        bytes: Buffer.from(simple, 'utf8'),
        ext: 'svg',
        monochrome: true,
        needsTrim: needsSvgTrim(simple),
      }
    }
    const iconifySimple = await fetchSvg(`https://api.iconify.design/simple-icons/${slug}.svg`, fetchImpl)
    if (iconifySimple) {
      return {
        bytes: Buffer.from(iconifySimple, 'utf8'),
        ext: 'svg',
        monochrome: true,
        needsTrim: needsSvgTrim(iconifySimple),
      }
    }
  }
  return null
}

async function findFallbackRemoteLogos(candidates: string[], fetchImpl: typeof fetch): Promise<FoundIcon | null> {
  for (const candidate of candidates) {
    const slug = encodeURIComponent(candidate)
    const iconifyColor = await fetchSvg(`https://api.iconify.design/logos/${slug}.svg`, fetchImpl)
    if (iconifyColor) {
      return {
        bytes: Buffer.from(iconifyColor, 'utf8'),
        ext: 'svg',
        monochrome: true,
        needsTrim: needsSvgTrim(iconifyColor),
      }
    }
  }
  return null
}

export class CommandIconResolver {
  private readonly cacheDir: string
  private readonly appDirs: string[]
  private readonly iconDirs: string[]
  private readonly fetchImpl: typeof fetch
  private readonly rasterizeSvg: (svgBytes: Buffer) => Promise<Buffer | null>
  private readonly now: () => number
  private readonly inFlight = new Map<string, Promise<CachedMeta | null>>()

  constructor(options: CommandIconResolverOptions = {}) {
    this.cacheDir = options.cacheDir ?? path.join(MILO_HOME, 'cache', 'command-icons')
    this.appDirs = options.appDirs ?? defaultAppDirs()
    this.iconDirs = options.iconDirs ?? defaultIconDirs()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.rasterizeSvg = options.rasterizeSvg ?? defaultRasterizeSvg
    this.now = options.now ?? (() => Date.now())
  }

  async resolve(rawName: string, format: 'auto' | 'png' = 'auto'): Promise<ResolvedCommandIcon | null> {
    const slug = rawName.trim().toLowerCase()
    if (!SLUG_RE.test(slug)) return null

    let meta = this.readCachedMeta(slug)
    if (meta === undefined) {
      let pending = this.inFlight.get(slug)
      if (!pending) {
        pending = this.resolveAndCache(slug).finally(() => {
          this.inFlight.delete(slug)
        })
        this.inFlight.set(slug, pending)
      }
      meta = await pending
    }
    if (!meta) return null

    const rawPath = path.join(this.cacheDir, `${slug}.${meta.ext}`)
    if (!existsSync(rawPath)) return null

    if ((format === 'png' || meta.needsTrim) && meta.ext === 'svg') {
      const rasterPath = path.join(this.cacheDir, `${slug}.raster.png`)
      if (existsSync(rasterPath)) {
        return { bytes: readFileSync(rasterPath), mimeType: 'image/png', monochrome: meta.monochrome }
      }
      const png = await this.rasterizeSvg(readFileSync(rawPath))
      if (png) {
        mkdirSync(this.cacheDir, { recursive: true })
        writeFileSync(rasterPath, png)
        return { bytes: png, mimeType: 'image/png', monochrome: meta.monochrome }
      }
      if (format === 'png') return null
    }

    if (meta.ext === 'png' && meta.needsTrim) {
      const rasterPath = path.join(this.cacheDir, `${slug}.raster.png`)
      if (existsSync(rasterPath)) {
        const opaque = await isOpaquePng(rasterPath)
        return { bytes: readFileSync(rasterPath), mimeType: 'image/png', monochrome: !opaque }
      }
      const trimmed = await trimAndFitPng(rawPath, rasterPath)
      if (trimmed) {
        const opaque = await isOpaquePng(rasterPath)
        return { bytes: readFileSync(rasterPath), mimeType: 'image/png', monochrome: !opaque }
      }
    }

    return {
      bytes: readFileSync(rawPath),
      mimeType: meta.mimeType,
      monochrome: meta.monochrome,
    }
  }

  private readCachedMeta(slug: string): CachedMeta | null | undefined {
    const metaPath = path.join(this.cacheDir, `${slug}.json`)
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<CachedMeta>
        if (
          parsed.version === CACHE_VERSION &&
          (parsed.ext === 'svg' || parsed.ext === 'png') &&
          typeof parsed.mimeType === 'string'
        ) {
          return {
            version: CACHE_VERSION,
            ext: parsed.ext,
            mimeType: parsed.mimeType,
            monochrome: Boolean(parsed.monochrome),
            needsTrim: Boolean(parsed.needsTrim),
          }
        }
      } catch {}
    }
    const missPath = path.join(this.cacheDir, `${slug}.miss`)
    if (existsSync(missPath)) {
      try {
        const at = Number(readFileSync(missPath, 'utf8').trim())
        if (Number.isFinite(at) && this.now() - at < MISS_TTL_MS) return null
      } catch {}
    }
    return undefined
  }

  private async resolveAndCache(slug: string): Promise<CachedMeta | null> {
    const candidates = candidatesFor(slug)
    const found =
      findLocalDesktopIcon(candidates, this.appDirs, this.iconDirs) ??
      (await findSimpleIconsRemote(candidates, this.fetchImpl)) ??
      (await findFallbackRemoteLogos(candidates, this.fetchImpl))

    mkdirSync(this.cacheDir, { recursive: true })
    if (!found) {
      writeFileSync(path.join(this.cacheDir, `${slug}.miss`), String(this.now()))
      return null
    }

    const mimeType = found.ext === 'svg' ? 'image/svg+xml' : 'image/png'
    const meta: CachedMeta = {
      version: CACHE_VERSION,
      ext: found.ext,
      mimeType,
      monochrome: found.monochrome,
      needsTrim: found.needsTrim,
    }
    writeFileSync(path.join(this.cacheDir, `${slug}.${found.ext}`), found.bytes)
    writeFileSync(path.join(this.cacheDir, `${slug}.json`), JSON.stringify(meta))
    return meta
  }
}
