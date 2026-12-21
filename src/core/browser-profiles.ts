import { lstatSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { BrowserSession, type BrowserSessionOptions } from './browser/index.js'
import { browserDir } from './config/paths.js'

export function isBrowserProfileName(value: unknown): value is string {
  return typeof value === 'string' && value !== 'default' && /^[a-z][a-z0-9-]{0,31}$/.test(value)
}

/** Imported profiles have a separate namespace. Reimporting Chrome must never replace a named account. */
export class BrowserProfiles {
  readonly primary: BrowserSession
  private readonly named = new Map<string, BrowserSession>()

  constructor(private readonly options: BrowserSessionOptions, private readonly root = path.join(browserDir(), 'accounts')) {
    this.primary = new BrowserSession(options)
  }

  names(): string[] {
    const names = new Set(this.named.keys())
    if (lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of readdirSync(this.root, { withFileTypes: true })) {
        if (entry.isDirectory() && isBrowserProfileName(entry.name)) names.add(entry.name)
      }
    }
    return [...names].sort()
  }

  get(name: string): BrowserSession {
    if (!isBrowserProfileName(name)) throw new Error('Use 1–32 lowercase letters, digits or hyphens, starting with a letter. Use default to reset.')
    const profileDir = path.join(this.root, name)
    for (const dir of [this.root, profileDir]) {
      const info = lstatSync(dir, { throwIfNoEntry: false })
      if (info && !info.isDirectory()) throw new Error(`Browser profile path must be a directory, not a file or link: ${dir}`)
    }
    if (!this.options.cdpUrl && path.resolve(this.options.profileDir) === path.resolve(profileDir)) {
      throw new Error('This folder is already the default profile. Choose a different name or reset the profile directory in Settings.')
    }
    let session = this.named.get(name)
    if (!session) {
      session = new BrowserSession({ ...this.options, profileDir, cdpUrl: null })
      this.named.set(name, session)
    }
    return session
  }

  async close(): Promise<void> {
    await Promise.all([this.primary, ...this.named.values()].map(session => session.close()))
    this.named.clear()
  }
}
