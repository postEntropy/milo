#!/usr/bin/env node
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createRuntime } from '../core/bootstrap.js'
import { DEFAULT_WORKING_DIRECTORY } from '../core/config/paths.js'
import { loadConfig, readAuth, resolveGatewayToken } from '../core/config/load.js'
import { MILO_HOME } from '../core/config/paths.js'
import { formatInstallVersion, readInstallVersion } from '../core/version.js'
import { bindProblem, startWebServer, webReachLines } from '../gateways/web/http.js'
import {
  clearLiveWebState,
  isPortReachable,
  readLiveWebState,
  writeLiveWebState,
  type LiveWebState,
} from '../gateways/web/live.js'
import { errorMessage } from '../util/errors.js'
import { hyperlink, openBrowser } from '../util/terminal.js'

interface Options {
  host?: string
  port?: number
  open: boolean
}

export interface WebCommandDeps {
  readLiveState?: () => LiveWebState | null
  isReachable?: (host: string, port: number) => Promise<boolean>
  openBrowser?: (url: string) => void
  err?: (line: string) => void
}

export async function runWeb(args = process.argv.slice(2), deps: WebCommandDeps = {}): Promise<void> {
  // `cli.ts` hands the whole command line over, as it does to every resource
  // command; the bare word is this command's own name.
  const options = parseOptions(args[0] === 'web' ? args.slice(1) : args)
  const err = deps.err ?? ((line: string) => console.error(line))
  const openUrl = deps.openBrowser ?? openBrowser
  const readLive = deps.readLiveState ?? (() => readLiveWebState())
  const checkReachable = deps.isReachable ?? ((host: string, port: number) => isPortReachable(host, port))

  const live = readLive()
  if (
    live &&
    (options.port === undefined || options.port === live.port) &&
    (options.host === undefined || options.host === live.host) &&
    (await checkReachable(live.host, live.port))
  ) {
    err(`Milo web (running) · ${hyperlink(live.url)}`)
    for (const line of webReachLines(live.host, live.urls)) err(line)
    if (options.open) openUrl(live.url)
    return
  }

  const loaded = loadConfig()
  if (!loaded) throw new Error('No configuration found. Run `milo` first to set things up.')
  // Where the config puts it, unless a flag overrode it for this run.
  const host = options.host ?? loaded.config.web.host
  const port = options.port ?? loaded.config.web.port
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Host must be non-empty and port must be between 0 and 65535.')
  }
  const runtime = createRuntime(loaded, DEFAULT_WORKING_DIRECTORY)
  let web: Awaited<ReturnType<typeof startWebServer>>
  try {
    web = await startWebServer({
      runtime,
      cwd: DEFAULT_WORKING_DIRECTORY,
      host,
      port,
      // Stored once (`auth.json` → `gateways.web`, or MILO_WEB_TOKEN), the URL
      // outlives the process; without one it is minted per run.
      token: resolveGatewayToken('web', readAuth()),
    })
  } catch (error) {
    await runtime.close()
    // Said in terms of what to change, since this is all the person gets to see.
    throw new Error(bindProblem(error, host, port))
  }

  const boundPort = Number(new URL(web.url).port) || port
  writeLiveWebState({
    pid: process.pid,
    host,
    port: boundPort,
    url: web.url,
    urls: web.urls,
  })
  const exitHook = () => clearLiveWebState(process.pid)
  process.once('exit', exitHook)

  err(`Milo ${formatInstallVersion(readInstallVersion())} · web · ${loaded.model} (${loaded.provider.id}) · mode ${runtime.permissions?.mode ?? 'ask'} · effort ${runtime.reasoningEffort} · ${runtime.skills.length} skills · browser ${runtime.browser ? 'on' : 'off'} · ${MILO_HOME}`)
  err(`Open ${hyperlink(web.url)}`)
  for (const line of webReachLines(host, web.urls)) err(line)
  if (options.open) openUrl(web.url)

  let closing = false
  const close = async (): Promise<void> => {
    // A second Ctrl+C is the person insisting: go now.
    if (closing) process.exit(0)
    closing = true
    process.removeListener('exit', exitHook)
    clearLiveWebState(process.pid)
    await web.stop().catch(() => undefined)
    await runtime.close().catch(() => undefined)
    process.exit(0)
  }
  process.on('SIGINT', () => void close())
  process.on('SIGTERM', () => void close())
}

function parseOptions(args: string[]): Options {
  const options: Options = { open: true }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--no-open') options.open = false
    else if (arg === '--host') options.host = args[++index] ?? ''
    else if (arg === '--port') options.port = Number(args[++index])
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: milo web [--host <addr>] [--port <n>] [--no-open]')
      console.log('Opens the running web UI if milo serve is active, or starts it standalone.')
      console.log('Defaults come from the `web` section of ~/.milo/config.yml (127.0.0.1:7717).')
      process.exit(0)
    } else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runWeb().catch((error: unknown) => {
    console.error(errorMessage(error))
    process.exitCode = 1
  })
}
