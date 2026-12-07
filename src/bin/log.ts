import os from 'node:os'
import process from 'node:process'
import { tracesFile } from '../core/config/paths.js'
import { dayOf } from '../core/history.js'
import { compactTraces, followTraces, readTraces, traceStatus, trimTraces, type TraceEvent } from '../core/traces.js'
import { errorMessage } from '../util/errors.js'
import { humanSize, shortenPath } from '../util/format.js'
import { confirmOnTty } from '../util/terminal.js'
import { parseTrimFlags } from './trim.js'

export interface LogIo {
  out(line: string): void
  err(line: string): void
  confirm(question: string): Promise<boolean>
}

const USAGE = [
  'Usage:',
  '  milo log                              what the execution log holds',
  '  milo log tail [n] [--full]            the last n events (20 by default)',
  '  milo log -f [n]                       print new events as they land, then follow',
  '  milo log compact                      deduplicate repeated payloads into trace-blobs',
  '  milo log trim --older-than <days>     drop events from before that',
  '  milo log trim --before <YYYY-MM-DD>   drop events from before that day',
  '',
  'Options:',
  '  -f, --follow   print new events as they land (Ctrl+C to stop)',
  '  --full         reconstruct deduplicated blobs when printing tail',
  '  --yes          skip the confirmation',
].join('\n')

/**
 * `milo log`. A terminal command, not a screen: it prints what the execution log
 * holds, shows the last few events, and — only when asked — drops the old ones.
 * Nothing else trims it, so this is the deliberate way to make it smaller.
 */
export async function runLog(argv: string[], io: Partial<LogIo> = {}): Promise<number> {
  const out = io.out ?? ((line: string) => console.log(line))
  const err = io.err ?? ((line: string) => console.error(line))
  const confirm = io.confirm ?? askOnTty

  const args = argv[0] === 'log' ? argv.slice(1) : argv
  // `-f` is an option, not a subcommand, and it may sit anywhere: `milo log -f 20`
  // and `milo log tail -f 20` mean the same — the last 20, then follow.
  const cleaned = args.filter((token) => token !== '-f' && token !== '--follow')
  const flagged = cleaned.length !== args.length
  const [command, ...rest] = cleaned

  try {
    if (flagged || command === 'follow') {
      const backlog = Number(cleaned.find((token) => /^\d+$/.test(token)) ?? 0)
      return await follow(backlog, out, err)
    }
    switch (command ?? 'status') {
      case 'status':
      case 'list':
        return status(out)
      case 'tail':
        return tail(rest, out, err)
      case 'compact':
        return await compact(out)
      case 'trim':
        return await trim(rest, { out, err, confirm })
      case 'help':
      case '--help':
      case '-h':
        out(USAGE)
        return 0
      default:
        err(`Unknown: milo log ${command}`)
        err(USAGE)
        return 1
    }
  } catch (error) {
    err(errorMessage(error))
    return 1
  }
}

/** `milo log -f`: the backlog, then each new event, until Ctrl+C stops it. */
async function follow(backlog: number, out: LogIo['out'], err: LogIo['err']): Promise<number> {
  // The notice goes to stderr, so `milo log -f | jq` sees nothing but events.
  err(`Following ${shortenPath(tracesFile(), process.env.HOME?.trim() || os.homedir())} — Ctrl+C to stop.`)
  const controller = new AbortController()
  const stop = (): void => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await followTraces({ backlog, out, signal: controller.signal })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
  return 0
}

function status(out: LogIo['out']): number {
  const report = traceStatus()
  const detail =
    report.blobsBytes && report.jsonlBytes !== undefined
      ? ` (${humanSize(report.jsonlBytes)} log + ${humanSize(report.blobsBytes)} blobs)`
      : ''
  out(`${report.events} event(s), ${humanSize(report.bytes)}${detail}`)
  if (report.oldest && report.newest) out(`${report.oldest} → ${report.newest}`)
  out(shortenPath(report.file, process.env.HOME?.trim() || os.homedir()))
  if (report.events === 0) {
    out('Nothing written yet.')
    return 0
  }
  // A breakdown by what happened, which is the first thing worth knowing: how
  // much of the log is model calls, how much is tools, how much is the classifier.
  for (const [event, count] of tally(readTraces())) out(`${count} × ${event}`)
  return 0
}

/** How many events of each kind, in a fixed order so the report reads the same every time. */
function tally(events: TraceEvent[]): [string, number][] {
  const order = ['turn', 'model.request', 'embedding.request', 'tool.call', 'classifier.request', 'verification']
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.event, (counts.get(event.event) ?? 0) + 1)
  return order
    .filter((event) => counts.has(event))
    .map((event) => [event, counts.get(event)!] as [string, number])
}

function tail(argv: string[], out: LogIo['out'], err: LogIo['err']): number {
  const hydrate = argv.includes('--full')
  const countArg = argv.find((token) => token !== '--full')
  const count = countArg === undefined ? 20 : Number(countArg)
  if (!Number.isInteger(count) || count < 0) {
    err('tail needs a non-negative number of events.')
    err(USAGE)
    return 1
  }
  const events = readTraces({ limit: count, hydrate })
  if (events.length === 0) {
    out('Nothing written yet.')
    return 0
  }
  for (const event of events) out(JSON.stringify(event))
  return 0
}

async function compact(out: LogIo['out']): Promise<number> {
  const result = await compactTraces()
  if (result.events === 0) {
    out('Nothing written yet.')
    return 0
  }
  out(
    `Compacted ${result.events} event(s): ${humanSize(result.beforeBytes)} → ${humanSize(result.afterBytes)} (${humanSize(result.jsonlBytes)} log + ${humanSize(result.blobsBytes)} blobs)`,
  )
  out(shortenPath(tracesFile(), process.env.HOME?.trim() || os.homedir()))
  return 0
}

async function trim(argv: string[], context: Required<LogIo>): Promise<number> {
  const flags = parseTrimFlags(argv)
  const before =
    flags.before ??
    (flags.days !== undefined
      ? dayOf(new Date(Date.now() - flags.days * 24 * 60 * 60 * 1000))
      : undefined)

  if (!before) {
    context.err('trim needs --older-than <days> or --before <YYYY-MM-DD>')
    context.err(USAGE)
    return 1
  }

  const report = traceStatus()
  const doomed = readTraces().filter((event) => event.at.slice(0, 10) < before).length
  if (doomed === 0) {
    context.out(`Nothing older than ${before}.`)
    return 0
  }

  if (!flags.yes && !(await context.confirm(`Drop ${doomed} event(s) from before ${before}? [y/N] `))) {
    context.out('Nothing dropped.')
    return 0
  }

  const removed = trimTraces(before)
  context.out(`Dropped ${removed} event(s) — ${report.events - removed} kept.`)
  context.out(shortenPath(tracesFile(), process.env.HOME?.trim() || os.homedir()))
  return 0
}

/**
 * Asks, unless there is nobody to ask. A piped `milo log trim` must not trim by
 * assuming the answer — a bare Enter is a no, and no terminal at all is a no too.
 */
const askOnTty = confirmOnTty
