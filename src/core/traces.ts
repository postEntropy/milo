import { appendFileSync, closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { gunzipSync, gzipSync } from 'node:zlib'
import { errorMessage } from '../util/errors.js'
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, tightenPrivateFile } from '../util/fs.js'
import { logWarn } from '../util/log.js'
import { traceBlobsDir, tracesFile } from './config/paths.js'
import { sanitizeToolArgsForPersistence } from './computer/sanitize.js'
import { isComputerToolName } from './computer/tools.js'
import type { ChatRequest, FinishReason, Provider, StreamEvent } from './providers/types.js'
import { redactSecrets, redactSecretsInValue } from './secrets.js'
import { currentTraceContext } from './trace-context.js'

/** The kinds of execution the log records. A closed vocabulary, so a reader can trust the name. */
export type TraceEventName = 'model.request' | 'embedding.request' | 'classifier.request' | 'tool.call' | 'turn' | 'verification'

/**
 * One line of the execution log.
 *
 * Requests and tool calls include their inputs and outputs so a run can be inspected.
 */
export interface TraceEvent {
  at: string
  event: TraceEventName
  ok: boolean
  ms: number
  /** Everything else the event carries: purpose, model, tokens, and so on. */
  [key: string]: unknown
}

export interface TraceWriter {
  record(entry: TraceEvent): void
}

/**
 * The execution log, one append-only JSONL file under `~/.milo`.
 *
 * A single synchronous append per event: the events are one per request and one
 * per tool, not one per token, and a file that survives a crash without a flush
 * is worth more here than the microseconds a buffered writer would save. A log
 * that cannot be written must never take a turn down with it.
 */
export const fileTraces: TraceWriter = {
  record(entry: TraceEvent): void {
    try {
      const file = tracesFile()
      mkdirSync(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE })
      const withId = typeof entry.id === 'string' ? entry : { ...entry, id: randomUUID() }
      const recorded = compactTraceEvent(withId, traceBlobsDir())
      appendFileSync(file, `${JSON.stringify(recorded)}\n`, { mode: PRIVATE_FILE_MODE })
      tightenPrivateFile(file)
    } catch (error) {
      logWarn(`could not write the execution log: ${errorMessage(error)}`)
    }
  },
}

/**
 * A provider that times every request and writes it to the log.
 *
 * The seam is here, and here only, because every model call in Milo goes through
 * `Provider.stream` — the chat turn, a delegated subtask, and the mechanical
 * calls (folding a session, recapping one, reading a turn for facts). Wrapping
 * the provider once covers all of them with one measurement, instead of counting
 * the same span again at each caller. `req.trace` says what the request was and
 * where it came from; a request without one is a chat turn.
 */
export class TracedProvider implements Provider {
  readonly id: string
  readonly nativePdf?: 'openai' | 'anthropic'
  private readonly inner: Provider
  private readonly traces: TraceWriter

  constructor(inner: Provider, traces: TraceWriter) {
    this.inner = inner
    this.traces = traces
    this.id = inner.id
    this.nativePdf = inner.nativePdf
  }

  async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
    const started = Date.now()
    const id = randomUUID()
    // Freeze the input before the agent appends the response to the same messages array.
    const { signal: _signal, trace: _trace, ...request } = req
    let input: unknown
    try {
      input = sanitizeRequestForTrace(request)
    } catch (error) {
      input = { error: `Could not capture request: ${errorMessage(error)}` }
      logWarn(`could not capture request for the execution log: ${errorMessage(error)}`)
    }
    const attachments = traceAttachments(req)
    const output: StreamEvent[] = []
    let completed = false
    let firstTokenAt: number | undefined
    let usage: Extract<StreamEvent, { type: 'usage' }> | undefined
    let finish: FinishReason | undefined
    let ok = true
    let failure: string | undefined

    try {
      for await (const event of this.inner.stream(req)) {
        const last = output.at(-1)
        if (event.type === 'text' && last?.type === 'text') last.delta += event.delta
        else if (event.type === 'reasoning' && last?.type === 'reasoning' && Boolean(event.replayed) === Boolean(last.replayed)) last.delta += event.delta
        else if (event.type === 'tool-call' && isComputerToolName(event.name)) {
          output.push({ ...event, args: sanitizeToolArgsForPersistence(event.name, event.args) })
        } else output.push({ ...event })
        // The first token is the number that matters: it is the wait the person
        // feels, apart from the rest, which is the model producing the answer.
        if (
          firstTokenAt === undefined &&
          (event.type === 'text' ||
            (event.type === 'reasoning' && !event.replayed) ||
            event.type === 'reasoning-start' ||
            event.type === 'tool-call')
        ) {
          firstTokenAt = Date.now()
        }
        if (event.type === 'usage') {
          usage = event
        } else if (event.type === 'done') {
          finish = event.finishReason
        }
        yield event
      }
      completed = true
    } catch (error) {
      ok = false
      failure = errorMessage(error)
      throw error
    } finally {
      if (!completed && ok) {
        ok = false
        failure = 'Request cancelled.'
      }
      const tag = req.trace
      const context = currentTraceContext()
      this.traces.record({
        at: new Date().toISOString(),
        startedAt: new Date(started).toISOString(),
        event: 'model.request',
        id,
        ok,
        ms: Date.now() - started,
        purpose: tag?.purpose ?? 'chat',
        model: req.model,
        provider: this.inner.id,
        ...(tag?.surface ?? context?.surface ? { surface: tag?.surface ?? context?.surface } : {}),
        ...(tag?.session ?? context?.session ? { session: tag?.session ?? context?.session } : {}),
        ...(tag?.turn ?? context?.turn ? { turn: tag?.turn ?? context?.turn } : {}),
        ...(context?.callId ? { callId: context.callId } : {}),
        input,
        output: sanitizeOutputForTrace(output),
        ...(attachments.length ? { attachments } : {}),
        ...(firstTokenAt !== undefined ? { ttftMs: firstTokenAt - started } : {}),
        ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
        ...(usage?.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
        ...(usage?.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        ...(finish ? { finish } : {}),
        ...(failure ? { error: failure } : {}),
      })
    }
  }
}

/** Strip ephemeral desktop screenshots, raw accessibility trees, and secrets before writing a trace line. */
function sanitizeRequestForTrace(request: Omit<ChatRequest, 'signal' | 'trace'>): unknown {
  const cloned = JSON.parse(JSON.stringify(request)) as Omit<ChatRequest, 'signal' | 'trace'>
  if (typeof cloned.system === 'string') {
    cloned.system = redactSecrets(cloned.system).text
  }
  if (Array.isArray(cloned.messages)) {
    for (const message of cloned.messages) {
      if (typeof message.displayText === 'string') {
        message.displayText = redactSecrets(message.displayText).text
      }
      if (!Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (part.type === 'text' || part.type === 'reasoning') {
          part.text = redactSecrets(part.text).text
          continue
        }
        if (part.type === 'tool-call') {
          const args = isComputerToolName(part.name)
            ? sanitizeToolArgsForPersistence(part.name, part.args)
            : part.args
          part.args = redactSecretsInValue(args)
          continue
        }
        if (part.type !== 'tool-result') continue
        if (typeof part.persistedContent === 'string') {
          part.content = redactSecrets(part.persistedContent).text
          delete part.persistedContent
          delete part.images
        } else {
          if (typeof part.content === 'string') {
            part.content = redactSecrets(part.content).text
          }
          if (Array.isArray(part.images)) {
            part.images = part.images.filter((image) => !image.inlineData && Boolean(image.path))
            if (part.images.length === 0) delete part.images
          }
        }
      }
    }
  }
  return cloned
}

function sanitizeOutputForTrace(output: StreamEvent[]): StreamEvent[] {
  return output.map((event) => {
    if (event.type === 'text' || event.type === 'reasoning') {
      return { ...event, delta: redactSecrets(event.delta).text }
    }
    if (event.type === 'tool-call') {
      return { ...event, args: redactSecretsInValue(event.args) }
    }
    return event
  })
}

/** Keep the bytes that a request refers to even if its original files are later removed. */
function traceAttachments(req: ChatRequest): Array<{ path: string; data?: string; error?: string }> {
  const paths = new Set<string>()
  for (const message of req.messages) {
    for (const part of message.content) {
      if (part.type === 'image' || part.type === 'document' || part.type === 'audio') paths.add(part.path)
      else if (part.type === 'tool-result') {
        if (typeof part.persistedContent === 'string') continue
        for (const image of part.images ?? []) {
          if (image.inlineData || !image.path) continue
          paths.add(image.path)
        }
      }
    }
  }
  return [...paths].map((file) => {
    try {
      if (!statSync(file).isFile()) throw new Error('Attachment is not a regular file.')
      return { path: file, data: readFileSync(file).toString('base64') }
    } catch (error) {
      return { path: file, error: errorMessage(error) }
    }
  })
}

const INLINE_THRESHOLD_BYTES = 256
const SHA256_RE = /^[0-9a-f]{64}$/

function blobPathFor(sha256: string, blobsDir: string): string {
  return path.join(blobsDir, `${sha256}.gz`)
}

/** Store a payload once by SHA-256 (gzipped) and return its digest. */
function writeTraceBlob(data: string | Buffer, blobsDir: string): string {
  const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const sha256 = createHash('sha256').update(raw).digest('hex')
  const target = blobPathFor(sha256, blobsDir)
  try {
    statSync(target)
    return sha256
  } catch {
    // Not written yet.
  }
  mkdirSync(blobsDir, { recursive: true, mode: PRIVATE_DIR_MODE })
  try {
    writeFileSync(target, gzipSync(raw), { flag: 'wx', mode: PRIVATE_FILE_MODE })
    tightenPrivateFile(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
  }
  return sha256
}

/** Read and gunzip a content-addressed trace blob, or null if missing/corrupt. */
function readTraceBlob(sha256: string, blobsDir: string): Buffer | null {
  if (!SHA256_RE.test(sha256)) return null
  try {
    return gunzipSync(readFileSync(blobPathFor(sha256, blobsDir)))
  } catch {
    return null
  }
}

function readTraceJson(sha256: string, blobsDir: string): unknown {
  const buf = readTraceBlob(sha256, blobsDir)
  if (!buf) return undefined
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * Deduplicate large repeated payloads (`attachments`, `system`, `tools`,
 * `messages`, and embedding vectors) into `trace-blobs/` without losing data.
 */
export function compactTraceEvent(entry: TraceEvent, blobsDir: string = traceBlobsDir()): TraceEvent {
  if (entry.event === 'model.request') {
    const next: TraceEvent = { ...entry }
    if (Array.isArray(entry.attachments)) {
      next.attachments = entry.attachments.map((item) => {
        if (!item || typeof item !== 'object') return item
        const rec = item as { path?: unknown; data?: unknown; sha256?: unknown }
        if (typeof rec.data === 'string' && rec.data.length > 0 && typeof rec.sha256 !== 'string') {
          const raw = Buffer.from(rec.data, 'base64')
          return { path: rec.path, sha256: writeTraceBlob(raw, blobsDir), bytes: raw.length }
        }
        return item
      })
    }
    if (entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input)) {
      const inp = { ...(entry.input as Record<string, unknown>) }
      if (typeof inp.system === 'string' && inp.system.length > INLINE_THRESHOLD_BYTES) {
        inp.systemRef = writeTraceBlob(inp.system, blobsDir)
        delete inp.system
      }
      if (inp.tools !== undefined) {
        const serialized = JSON.stringify(inp.tools)
        if (serialized.length > INLINE_THRESHOLD_BYTES) {
          inp.toolsRef = writeTraceBlob(serialized, blobsDir)
          delete inp.tools
        }
      }
      if (Array.isArray(inp.messages)) {
        inp.messages = inp.messages.map((msg) => {
          if (msg && typeof msg === 'object' && typeof (msg as { ref?: unknown }).ref === 'string' && Object.keys(msg).length === 1) {
            return msg
          }
          const serialized = JSON.stringify(msg)
          if (serialized.length > INLINE_THRESHOLD_BYTES) {
            return { ref: writeTraceBlob(serialized, blobsDir) }
          }
          return msg
        })
      }
      next.input = inp
    }
    return next
  }
  if (entry.event === 'embedding.request' && Array.isArray(entry.output)) {
    const serialized = JSON.stringify(entry.output)
    if (serialized.length > INLINE_THRESHOLD_BYTES) {
      const next: TraceEvent = { ...entry }
      const count = entry.output.length
      const dimensions = Array.isArray(entry.output[0]) ? entry.output[0].length : 0
      next.outputRef = writeTraceBlob(serialized, blobsDir)
      next.outputShape = [count, dimensions]
      delete next.output
      return next
    }
  }
  return entry
}

/** Reconstruct a compacted trace event back to its full inline form. */
export function hydrateTraceEvent(entry: TraceEvent, blobsDir: string = traceBlobsDir()): TraceEvent {
  if (entry.event === 'model.request') {
    const next: TraceEvent = { ...entry }
    if (Array.isArray(entry.attachments)) {
      next.attachments = entry.attachments.map((item) => {
        if (!item || typeof item !== 'object') return item
        const rec = item as { path?: unknown; sha256?: unknown; data?: unknown }
        if (typeof rec.sha256 === 'string' && typeof rec.data !== 'string') {
          const raw = readTraceBlob(rec.sha256, blobsDir)
          if (raw) return { path: rec.path, data: raw.toString('base64') }
        }
        return item
      })
    }
    if (entry.input && typeof entry.input === 'object' && !Array.isArray(entry.input)) {
      const inp = { ...(entry.input as Record<string, unknown>) }
      if (typeof inp.systemRef === 'string') {
        const sys = readTraceBlob(inp.systemRef, blobsDir)
        if (sys) {
          inp.system = sys.toString('utf8')
          delete inp.systemRef
        }
      }
      if (typeof inp.toolsRef === 'string') {
        const tools = readTraceJson(inp.toolsRef, blobsDir)
        if (tools !== undefined) {
          inp.tools = tools
          delete inp.toolsRef
        }
      }
      if (Array.isArray(inp.messages)) {
        inp.messages = inp.messages.map((msg) => {
          if (msg && typeof msg === 'object' && typeof (msg as { ref?: unknown }).ref === 'string' && Object.keys(msg).length === 1) {
            const resolved = readTraceJson((msg as { ref: string }).ref, blobsDir)
            if (resolved !== undefined) return resolved
          }
          return msg
        })
      }
      next.input = inp
    }
    return next
  }
  if (entry.event === 'embedding.request' && typeof entry.outputRef === 'string') {
    const output = readTraceJson(entry.outputRef, blobsDir)
    if (output !== undefined) {
      const next: TraceEvent = { ...entry, output }
      delete next.outputRef
      delete next.outputShape
      return next
    }
  }
  return entry
}

function collectReferencedBlobs(events: TraceEvent[]): Set<string> {
  const refs = new Set<string>()
  for (const entry of events) {
    if (entry.event === 'model.request') {
      if (Array.isArray(entry.attachments)) {
        for (const item of entry.attachments) {
          const sha = (item as { sha256?: unknown } | null)?.sha256
          if (typeof sha === 'string') refs.add(sha)
        }
      }
      const inp = entry.input as Record<string, unknown> | undefined
      if (inp && typeof inp === 'object') {
        if (typeof inp.systemRef === 'string') refs.add(inp.systemRef)
        if (typeof inp.toolsRef === 'string') refs.add(inp.toolsRef)
        if (Array.isArray(inp.messages)) {
          for (const msg of inp.messages) {
            const ref = (msg as { ref?: unknown } | null)?.ref
            if (typeof ref === 'string') refs.add(ref)
          }
        }
      }
    } else if (entry.event === 'embedding.request' && typeof entry.outputRef === 'string') {
      refs.add(entry.outputRef)
    }
  }
  return refs
}

function pruneUnreferencedBlobs(kept: TraceEvent[], blobsDir: string): void {
  let entries: string[]
  try {
    entries = readdirSync(blobsDir)
  } catch {
    return
  }
  const refs = collectReferencedBlobs(kept)
  for (const name of entries) {
    if (!name.endsWith('.gz')) continue
    const sha = name.slice(0, -3)
    if (!refs.has(sha)) rmSync(path.join(blobsDir, name), { force: true })
  }
}

function blobsDirSize(blobsDir: string): number {
  let entries: string[]
  try {
    entries = readdirSync(blobsDir)
  } catch {
    return 0
  }
  let total = 0
  for (const name of entries) {
    try {
      total += statSync(path.join(blobsDir, name)).size
    } catch {
      // Ignore vanishing files.
    }
  }
  return total
}

export interface TraceStatus {
  /** Where the log lives. */
  file: string
  /** Lines on disk. */
  events: number
  /** What it costs, the way `du` would read it (jsonl + blobs). */
  bytes: number
  /** Size of `traces.jsonl` alone. */
  jsonlBytes?: number
  /** Size of `trace-blobs/` alone. */
  blobsBytes?: number
  /** The oldest and newest event timestamps, when there are any. */
  oldest?: string
  newest?: string
}

/**
 * The last `limit` events (all of them when `limit` is absent), oldest first.
 * A line a crash left half-written is skipped rather than failing the read.
 */
export function readTraces(options: { limit?: number; hydrate?: boolean } = {}): TraceEvent[] {
  let sliced: TraceEvent[]
  if (options.limit !== undefined) {
    if (options.limit <= 0) return []
    sliced = readTailLines(tracesFile(), options.limit)
  } else {
    sliced = readLines()
  }
  return options.hydrate ? sliced.map((event) => hydrateTraceEvent(event)) : sliced
}

/** What the log costs. A readout: Milo never trims it on its own. */
export function traceStatus(file: string = tracesFile()): TraceStatus {
  const scan = scanTraceStats(file)
  if (!scan) {
    return { file, events: 0, bytes: 0 }
  }
  const blobsBytes = file === tracesFile() ? blobsDirSize(traceBlobsDir()) : 0
  return {
    file,
    events: scan.events,
    bytes: scan.jsonlBytes + blobsBytes,
    jsonlBytes: scan.jsonlBytes,
    blobsBytes,
    ...(scan.oldest !== undefined ? { oldest: scan.oldest, newest: scan.newest } : {}),
  }
}

/**
 * Drops every event from before `before` (`YYYY-MM-DD`) and returns how many were
 * removed. Rewrites the one file in place — the deliberate way to shrink it,
 * which is to say the only one: nothing calls this but `milo log trim`.
 */
export function trimTraces(before: string, file: string = tracesFile()): number {
  const events = readLines(file)
  const kept = events.filter((event) => event.at.slice(0, 10) >= before)
  const removed = events.length - kept.length
  if (removed === 0) return 0
  const text = kept.map((event) => `${JSON.stringify(event)}\n`).join('')
  const tmpFile = `${file}.trim.tmp`
  try {
    writeFileSync(tmpFile, text, { mode: PRIVATE_FILE_MODE })
    renameSync(tmpFile, file)
    tightenPrivateFile(file)
  } catch (error) {
    rmSync(tmpFile, { force: true })
    throw error
  }
  if (file === tracesFile()) pruneUnreferencedBlobs(kept, traceBlobsDir())
  return removed
}

export interface CompactTracesResult {
  events: number
  beforeBytes: number
  afterBytes: number
  jsonlBytes: number
  blobsBytes: number
}

/**
 * Stream-compacts an existing `traces.jsonl` in place, moving repeated payloads
 * into `trace-blobs/` without exceeding Node's string size limit.
 */
export async function compactTraces(
  file: string = tracesFile(),
  blobsDir: string = traceBlobsDir(),
): Promise<CompactTracesResult> {
  let beforeJsonl = 0
  try {
    beforeJsonl = statSync(file).size
  } catch {
    return { events: 0, beforeBytes: 0, afterBytes: 0, jsonlBytes: 0, blobsBytes: 0 }
  }
  const beforeBytes = beforeJsonl + blobsDirSize(blobsDir)
  const tmpFile = `${file}.compact.tmp`
  const writer = createWriteStream(tmpFile, { mode: PRIVATE_FILE_MODE })
  const rl = beforeJsonl > 0
    ? createInterface({ input: createReadStream(file, { encoding: 'utf8', start: 0, end: beforeJsonl - 1 }), crlfDelay: Infinity })
    : null

  let events = 0
  try {
    if (rl) {
      for await (const line of rl) {
        if (line.trim() === '') continue
        let parsed: TraceEvent
        try {
          parsed = JSON.parse(line) as TraceEvent
        } catch {
          continue
        }
        const compacted = compactTraceEvent(parsed, blobsDir)
        const out = `${JSON.stringify(compacted)}\n`
        if (!writer.write(out)) {
          await new Promise<void>((resolve) => writer.once('drain', resolve))
        }
        events += 1
      }
    }
    await new Promise<void>((resolve, reject) => {
      writer.on('error', reject)
      writer.end(resolve)
    })
    // Catch any events appended while streaming so the atomic rename never drops them.
    const tail = readFrom(file, beforeJsonl)
    if (tail.text) {
      let extra = ''
      for (const parsed of parseLines(tail.text)) {
        extra += `${JSON.stringify(compactTraceEvent(parsed, blobsDir))}\n`
        events += 1
      }
      if (extra) appendFileSync(tmpFile, extra, { mode: PRIVATE_FILE_MODE })
    }
    renameSync(tmpFile, file)
    tightenPrivateFile(file)
  } catch (error) {
    rmSync(tmpFile, { force: true })
    throw error
  }

  const jsonlBytes = statSync(file).size
  const blobsBytes = blobsDirSize(blobsDir)
  return { events, beforeBytes, afterBytes: jsonlBytes + blobsBytes, jsonlBytes, blobsBytes }
}

const TRACE_CHUNK_BYTES = 64 * 1024

function parseTraceLine(line: string): TraceEvent | null {
  if (line.trim() === '') return null
  try {
    return JSON.parse(line) as TraceEvent
  } catch {
    // A torn last line — the process died mid-append — is not worth failing over.
    return null
  }
}

/**
 * Reads up to `limit` valid trailing events without loading the entire file.
 * Splits on raw `0x0a` bytes so multibyte UTF-8 sequences spanning chunk
 * boundaries are preserved intact, and collects multi-chunk lines in a list
 * of pieces so even a single multi-megabyte line stays O(N).
 */
function readTailLines(file: string, limit: number): TraceEvent[] {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logWarn(`could not open ${file}: ${errorMessage(error)}`)
    }
    return []
  }
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const size = fstatSync(fd).size
      if (size === 0) return []
      const collected: TraceEvent[] = []
      let pos = size
      // Parts of a line spanning chunks, stored newest-chunk first.
      let pendingParts: Buffer[] = []
      const scratch = Buffer.allocUnsafe(TRACE_CHUNK_BYTES)
      let truncated = false

      const parseBuf = (buf: Buffer): void => {
        if (buf.length === 0) return
        const parsed = parseTraceLine(buf.toString('utf8'))
        if (parsed) collected.push(parsed)
      }

      while (pos > 0 && collected.length < limit) {
        const readLen = Math.min(TRACE_CHUNK_BYTES, pos)
        pos -= readLen
        const bytesRead = readSync(fd, scratch, 0, readLen, pos)
        if (bytesRead <= 0) {
          truncated = true
          break
        }
        const chunk = scratch.subarray(0, bytesRead)
        let lineEnd = chunk.length
        let nl = chunk.lastIndexOf(0x0a)
        if (nl === -1) {
          pendingParts.push(Buffer.from(chunk))
          continue
        }

        // Complete the trailing line that started in this chunk and continued into `pendingParts`.
        const tailSegment = chunk.subarray(nl + 1, lineEnd)
        if (pendingParts.length > 0) {
          pendingParts.push(tailSegment)
          pendingParts.reverse()
          parseBuf(Buffer.concat(pendingParts))
          pendingParts = []
        } else {
          parseBuf(tailSegment)
        }
        lineEnd = nl
        nl = nl > 0 ? chunk.lastIndexOf(0x0a, nl - 1) : -1

        while (nl !== -1 && collected.length < limit) {
          parseBuf(chunk.subarray(nl + 1, lineEnd))
          lineEnd = nl
          nl = nl > 0 ? chunk.lastIndexOf(0x0a, nl - 1) : -1
        }

        if (lineEnd > 0) {
          pendingParts = [Buffer.from(chunk.subarray(0, lineEnd))]
        }
      }

      if (truncated && collected.length === 0) continue

      if (collected.length < limit && pendingParts.length > 0) {
        pendingParts.reverse()
        parseBuf(pendingParts.length === 1 ? pendingParts[0]! : Buffer.concat(pendingParts))
      }

      collected.reverse()
      return collected
    }
    return []
  } catch (error) {
    logWarn(`could not read ${file}: ${errorMessage(error)}`)
    return []
  } finally {
    closeSync(fd)
  }
}

/** Streams a trace file in chunks to count valid events and find oldest/newest timestamps. */
function scanTraceStats(file: string): { events: number; jsonlBytes: number; oldest?: string; newest?: string } | null {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logWarn(`could not open ${file}: ${errorMessage(error)}`)
    }
    return null
  }
  try {
    let events = 0
    let oldest: string | undefined
    let newest: string | undefined
    let pos = 0
    let pendingParts: Buffer[] = []
    const scratch = Buffer.allocUnsafe(TRACE_CHUNK_BYTES)

    const recordLine = (buf: Buffer): void => {
      if (buf.length === 0) return
      const parsed = parseTraceLine(buf.toString('utf8'))
      if (!parsed) return
      events += 1
      if (oldest === undefined) oldest = parsed.at
      newest = parsed.at
    }

    while (true) {
      const bytesRead = readSync(fd, scratch, 0, TRACE_CHUNK_BYTES, pos)
      if (bytesRead <= 0) break
      pos += bytesRead
      const chunk = scratch.subarray(0, bytesRead)

      let lineStart = 0
      let nl = chunk.indexOf(0x0a, lineStart)
      if (nl === -1) {
        pendingParts.push(Buffer.from(chunk))
        continue
      }

      if (pendingParts.length > 0) {
        pendingParts.push(chunk.subarray(0, nl))
        recordLine(Buffer.concat(pendingParts))
        pendingParts = []
      } else {
        recordLine(chunk.subarray(0, nl))
      }
      lineStart = nl + 1
      nl = chunk.indexOf(0x0a, lineStart)

      while (nl !== -1) {
        recordLine(chunk.subarray(lineStart, nl))
        lineStart = nl + 1
        nl = chunk.indexOf(0x0a, lineStart)
      }

      if (lineStart < chunk.length) {
        pendingParts = [Buffer.from(chunk.subarray(lineStart))]
      }
    }

    if (pendingParts.length > 0) {
      recordLine(pendingParts.length === 1 ? pendingParts[0]! : Buffer.concat(pendingParts))
    }

    return { events, jsonlBytes: pos, oldest, newest }
  } catch (error) {
    logWarn(`could not scan ${file}: ${errorMessage(error)}`)
    return null
  } finally {
    closeSync(fd)
  }
}

/** The whole log, oldest first. An empty list when there is no file yet. */
function readLines(file: string = tracesFile()): TraceEvent[] {
  try {
    return parseLines(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

function parseLines(raw: string): TraceEvent[] {
  const events: TraceEvent[] = []
  for (const line of raw.split('\n')) {
    const parsed = parseTraceLine(line)
    if (parsed) events.push(parsed)
  }
  return events
}

export interface FollowOptions {
  /** Called with each event, as a JSON line: the backlog first, then the new ones. */
  out(line: string): void
  /** How many recent events to print before following. Zero means follow only. */
  backlog?: number
  /** How often the file is checked for new lines. Defaults to 400ms. */
  intervalMs?: number
  /** Stops the follow. `milo log -f` passes the one Ctrl+C aborts. */
  signal?: AbortSignal
}

const DEFAULT_FOLLOW_INTERVAL_MS = 400

/**
 * Prints the log as it grows, the way `tail -f` does: the backlog `limit` events
 * first, then every line appended after that, until `signal` aborts.
 *
 * Polled rather than watched: the file is append-only and quoted by size, so a
 * read from the last offset is exact, and a rewrite (`milo log trim`, which
 * shrinks it) is noticed where `fs.watch` would only fire unreliably and
 * differently on each platform. A half-written line is held back until the rest
 * of it lands, so a torn read never prints half an event.
 */
export async function followTraces(options: FollowOptions): Promise<void> {
  const file = tracesFile()
  const backlog = options.backlog ?? 0
  if (backlog > 0) for (const event of readTraces({ limit: backlog })) options.out(JSON.stringify(event))

  const interval = options.intervalMs ?? DEFAULT_FOLLOW_INTERVAL_MS
  let offset = sizeOf(file)
  let leftover = ''

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      const size = sizeOf(file)
      // Shrunk means it was rewritten under us: the new content is what is left
      // after a trim, so start past it rather than reprinting what was seen.
      if (size < offset) {
        offset = size
        leftover = ''
        return
      }
      if (size <= offset) return
      const chunk = readFrom(file, offset)
      offset = chunk.next
      const lines = (leftover + chunk.text).split('\n')
      leftover = lines.pop() ?? ''
      for (const line of lines) if (line.trim() !== '') options.out(line)
    }, interval)

    const stop = () => {
      clearInterval(timer)
      options.signal?.removeEventListener('abort', stop)
      resolve()
    }
    options.signal?.addEventListener('abort', stop, { once: true })
    if (options.signal?.aborted) stop()
  })
}

/** The file's size, or zero when it is not there yet. */
function sizeOf(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/** The bytes from `offset` to the current end, decoded. Empty when there are none. */
function readFrom(file: string, offset: number): { text: string; next: number } {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return { text: '', next: offset }
  }
  try {
    const { size } = fstatSync(fd)
    if (size <= offset) return { text: '', next: offset }
    const buffer = Buffer.alloc(size - offset)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, offset + read)
      if (n <= 0) break
      read += n
    }
    return { text: buffer.subarray(0, read).toString('utf8'), next: offset + read }
  } finally {
    closeSync(fd)
  }
}
