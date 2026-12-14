import { createRequire } from 'node:module'
import type { IPty } from 'node-pty'
import { errorMessage } from '../../util/errors.js'

export interface PtyProcess {
  readonly pid: number
  write(data: string): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
}

export type PtySpawnResult = { ok: true; pty: PtyProcess } | { ok: false; error: string }

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string | undefined>
    },
  ): IPty
}

const require = createRequire(import.meta.url)

/**
 * Strips ANSI/VT escape sequences (CSI, OSC, and 2-byte ESC codes) so interactive
 * PTY prompts and progress lines stay readable in tool results and `/jobs`.
 */
export function stripAnsi(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) !== 0x1b) {
      out += text[i]
      continue
    }
    const next = text[i + 1]
    if (next === '[') {
      // CSI: ESC [ ... final byte 0x40..0x7E
      i += 2
      while (i < text.length && (text.charCodeAt(i) < 0x40 || text.charCodeAt(i) > 0x7e)) i += 1
    } else if (next === ']') {
      // OSC: ESC ] ... BEL (0x07) or ST (ESC \)
      i += 2
      while (i < text.length) {
        if (text.charCodeAt(i) === 0x07) break
        if (text.charCodeAt(i) === 0x1b && text[i + 1] === '\\') {
          i += 1
          break
        }
        i += 1
      }
    } else if (next !== undefined) {
      // 2-byte ESC sequence
      i += 1
    }
  }
  return out
}

function loadNodePty(): { ok: true; mod: NodePtyModule } | { ok: false; error: string } {
  try {
    const mod = require('node-pty') as NodePtyModule
    if (typeof mod?.spawn !== 'function') {
      return { ok: false, error: 'Interactive PTY support (node-pty) is missing `spawn`.' }
    }
    return { ok: true, mod }
  } catch (error) {
    return { ok: false, error: `Interactive PTY support (node-pty) could not be loaded: ${errorMessage(error)}` }
  }
}

/**
 * Spawns a command attached to a pseudo-terminal (PTY) so programs that check
 * `isatty()` or prompt for interactive input work without a desktop terminal.
 */
export function spawnPty(options: {
  file: string
  args: string[]
  cwd: string
  cols?: number
  rows?: number
}): PtySpawnResult {
  const loaded = loadNodePty()
  if (!loaded.ok) return loaded

  try {
    const term = loaded.mod.spawn(options.file, options.args, {
      name: 'xterm-256color',
      cols: options.cols ?? 120,
      rows: options.rows ?? 30,
      cwd: options.cwd,
      env: process.env,
    })
    return {
      ok: true,
      pty: {
        pid: term.pid,
        write: (data) => term.write(data),
        kill: (signal) => term.kill(signal),
        onData: (listener) => term.onData(listener),
        onExit: (listener) => term.onExit(listener),
      },
    }
  } catch (error) {
    return { ok: false, error: `Could not start interactive PTY job: ${errorMessage(error)}` }
  }
}
