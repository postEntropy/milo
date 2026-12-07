import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { webStateFile } from '../../core/config/paths.js'
import { writePrivateFileSync } from '../../util/fs.js'

export interface LiveWebState {
  pid: number
  host: string
  port: number
  url: string
  urls: string[]
}

function defaultIsPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return code === 'EPERM'
  }
}

/**
 * Records the active web UI server (`pid`, `host`, `port`, `url`, `urls`) with
 * mode 0600 so `milo web` can discover and open a running `milo serve` daemon.
 */
export function writeLiveWebState(state: LiveWebState, file = webStateFile()): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writePrivateFileSync(file, `${JSON.stringify(state)}\n`)
}

/** Removes the live web state file if it still belongs to `pid`. */
export function clearLiveWebState(pid = process.pid, file = webStateFile()): void {
  if (!existsSync(file)) return
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<LiveWebState>
    if (typeof raw.pid === 'number' && raw.pid !== pid) return
  } catch {
    // Unparseable stale state file: safe to remove.
  }
  rmSync(file, { force: true })
}

/**
 * Reads the active web UI state if its owning process is still alive.
 * Removes stale state files left behind by crashed processes.
 */
export function readLiveWebState(options: {
  file?: string
  isPidRunning?: (pid: number) => boolean
} = {}): LiveWebState | null {
  const file = options.file ?? webStateFile()
  if (!existsSync(file)) return null
  const isPidRunning = options.isPidRunning ?? defaultIsPidRunning

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LiveWebState>
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.host !== 'string' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.url !== 'string' ||
      !Array.isArray(parsed.urls)
    ) {
      rmSync(file, { force: true })
      return null
    }
    if (!isPidRunning(parsed.pid)) {
      rmSync(file, { force: true })
      return null
    }
    return {
      pid: parsed.pid,
      host: parsed.host,
      port: parsed.port,
      url: parsed.url,
      urls: parsed.urls.filter((item): item is string => typeof item === 'string'),
    }
  } catch {
    rmSync(file, { force: true })
    return null
  }
}

/** Checks whether a TCP listener responds on `host:port` (wildcards resolve to loopback). */
export function isPortReachable(host: string, port: number, timeoutMs = 1_000): Promise<boolean> {
  const connectHost = ['0.0.0.0', '::', ''].includes(host.trim().toLowerCase()) ? '127.0.0.1' : host
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: connectHost, port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}
