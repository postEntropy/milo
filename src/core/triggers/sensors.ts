import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { errorMessage } from '../../util/errors.js'
import { resolveMailTokenSource, type TokenSource } from '../google/access.js'
import { read, search } from '../google/gmail.js'
import type { McpServers } from '../mcp/servers.js'
import { nextRunAt } from '../routines.js'
import { windowsShellSpec } from '../tools/shell.js'
import type { NewTriggerSource, TriggerEvent, TriggerSource, TriggerState } from './types.js'

export type SensorOutcome =
  | { ok: true; events: TriggerEvent[]; nextWatermark?: number }
  | { ok: false; error: string }

const MAX_COMMAND_BYTES = 256 * 1024
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000

const SENSITIVE_WEBHOOK_HEADERS = new Set([
  'authorization',
  'x-milo-hook-secret',
  'cookie',
  'x-api-key',
  'proxy-authorization',
])

export function extractJsonPath(value: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.').map((part) => part.trim()).filter(Boolean)
  let current: unknown = value
  for (const part of parts) {
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined
    if (Array.isArray(current)) {
      const index = Number(part)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
    } else if (current && typeof current === 'object') {
      current = Object.hasOwn(current, part)
        ? (current as Record<string, unknown>)[part]
        : undefined
    } else {
      return undefined
    }
  }
  return current
}

function parseDateMs(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? fallback : parsed
}

export async function probeMail(
  source: Extract<TriggerSource, { kind: 'mail' }>,
  state: Pick<TriggerState, 'watermark' | 'seenKeys'>,
  options: {
    getTokens?: TokenSource
    signal: AbortSignal
    maxEvents: number
    dryRun?: boolean
    now?: number
  },
): Promise<SensorOutcome> {
  if (!options.getTokens) {
    return {
      ok: false,
      error: source.account
        ? `Google account "${source.account}" is not connected for mail triggers. Run \`milo google connect --account ${source.account}\`.`
        : 'Google is not configured for mail triggers.',
    }
  }
  const tokens = await options.getTokens()
  if (!tokens.ok) return { ok: false, error: tokens.error }

  const now = options.now ?? Date.now()
  const afterSeconds = Math.max(0, Math.floor((state.watermark - 60_000) / 1000))
  const query = options.dryRun
    ? source.query
    : `(${source.query}) after:${afterSeconds}`

  const limit = options.dryRun ? Math.min(options.maxEvents, 5) : Math.min(options.maxEvents * 2, 25)
  const listed = await search(tokens.value, query, limit)
  if (!listed.ok) return { ok: false, error: listed.error }

  const seen = options.dryRun ? new Set<string>() : new Set(state.seenKeys)
  const candidates = listed.value.filter((summary) => {
    if (seen.has(summary.id)) return false
    if (!options.dryRun && summary.date) {
      const msgTime = Date.parse(summary.date)
      if (!Number.isNaN(msgTime) && msgTime < state.watermark - 5_000) return false
    }
    return true
  })

  const events: TriggerEvent[] = []
  for (const summary of candidates.slice(0, options.maxEvents)) {
    if (options.signal.aborted) return { ok: false, error: 'Mail check aborted.' }
    const message = await read(tokens.value, summary.id)
    if (!message.ok) return { ok: false, error: message.error }
    const m = message.value
    const occurredAt = parseDateMs(m.date, now)
    events.push({
      key: m.id,
      occurredAt,
      summary: `${m.subject?.trim() || '(no subject)'}${m.from ? ` — ${m.from}` : ''}`,
      payload: {
        id: m.id,
        threadId: m.threadId,
        from: m.from,
        date: m.date,
        subject: m.subject,
        snippet: m.snippet,
        text: m.text,
        truncated: m.truncated,
        labelIds: m.labelIds,
      },
    })
  }

  events.sort((a, b) => a.occurredAt - b.occurredAt)
  return { ok: true, events, ...(options.dryRun ? {} : { nextWatermark: now }) }
}

function normalizeCommandEvents(rawItems: unknown[], maxEvents: number, now: number): SensorOutcome {
  const events: TriggerEvent[] = []
  for (const entry of rawItems.slice(0, maxEvents)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'Command JSON items must be objects with a "key" field.' }
    }
    const item = entry as Record<string, unknown>
    const rawKey = item.key
    const key =
      typeof rawKey === 'string'
        ? rawKey.trim()
        : typeof rawKey === 'number' && Number.isFinite(rawKey)
          ? String(rawKey)
          : ''
    if (!key) {
      return { ok: false, error: 'Command JSON items must include a non-empty string or number "key".' }
    }
    const summary = typeof item.summary === 'string' && item.summary.trim()
      ? item.summary.trim()
      : `Event ${key}`
    const occurredAt =
      typeof item.occurredAt === 'number' && Number.isFinite(item.occurredAt)
        ? item.occurredAt
        : typeof item.occurredAt === 'string' && !Number.isNaN(Date.parse(item.occurredAt))
          ? Date.parse(item.occurredAt)
          : now
    const payload = Object.hasOwn(item, 'payload') ? item.payload : item
    events.push({ key, occurredAt, summary, payload })
  }
  return { ok: true, events }
}

export async function probeCommand(
  source: Extract<TriggerSource, { kind: 'command' }>,
  options: { cwd: string; signal: AbortSignal; maxEvents: number; now?: number },
): Promise<SensorOutcome> {
  const now = options.now ?? Date.now()
  const timeoutMs = source.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const cwd = source.cwd?.trim() ? path.resolve(options.cwd, source.cwd.trim()) : options.cwd
  const spec = process.platform === 'win32'
    ? windowsShellSpec(source.command)
    : { file: '/bin/sh', args: ['-c', source.command] }

  const run = await new Promise<{ ok: true; stdout: string } | { ok: false; error: string }>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let overflowed = false

    const child = spawn(spec.file, spec.args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const finish = (outcome: { ok: true; stdout: string } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      resolve(outcome)
    }

    const terminate = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited child.
      }
      const force = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore.
        }
      }, 1500)
      force.unref?.()
    }

    const onAbort = () => terminate()
    if (options.signal.aborted) {
      terminate()
      finish({ ok: false, error: 'Command check aborted.' })
      return
    }
    options.signal.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (Buffer.byteLength(stdout, 'utf8') > MAX_COMMAND_BYTES) {
        overflowed = true
        terminate()
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (Buffer.byteLength(stderr, 'utf8') < MAX_COMMAND_BYTES) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      }
    })

    child.on('error', (error) => {
      finish({ ok: false, error: `Command failed to start: ${errorMessage(error)}` })
    })

    child.on('close', (code) => {
      if (overflowed) {
        finish({ ok: false, error: 'Command output exceeded 256 KB.' })
        return
      }
      if (timedOut) {
        finish({ ok: false, error: `Command timed out after ${Math.round(timeoutMs / 1000)}s.` })
        return
      }
      if (options.signal.aborted) {
        finish({ ok: false, error: 'Command check aborted.' })
        return
      }
      if (code !== 0) {
        const tail = stderr.trim().split('\n').slice(-5).join(' ').trim()
        finish({
          ok: false,
          error: tail ? `Command exited with code ${code}: ${tail}` : `Command exited with code ${code}.`,
        })
        return
      }
      finish({ ok: true, stdout })
    })
  })

  if (!run.ok) return run
  const text = run.stdout.trim()
  if (!text) return { ok: true, events: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {
      ok: false,
      error: 'Command output must be empty or JSON { "items": [{ "key": "...", "summary": "...", "payload": ... }] }.',
    }
  }

  let items: unknown[]
  if (Array.isArray(parsed)) {
    items = parsed
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)) {
    items = (parsed as { items: unknown[] }).items
  } else if (parsed && typeof parsed === 'object' && 'key' in (parsed as Record<string, unknown>)) {
    items = [parsed]
  } else {
    return {
      ok: false,
      error: 'Command output must be empty or JSON { "items": [{ "key": "...", "summary": "...", "payload": ... }] }.',
    }
  }

  return normalizeCommandEvents(items, options.maxEvents, now)
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== name.toLowerCase()) continue
    const value = Array.isArray(raw) ? raw[0] : raw
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function normalizeStructuredMcpEvents(
  data: unknown,
  source: Extract<TriggerSource, { kind: 'mcp' }>,
  maxEvents: number,
  now: number,
): TriggerEvent[] {
  let rawItems: unknown[]
  if (source.itemsPath) {
    const resolved = extractJsonPath(data, source.itemsPath)
    if (resolved === undefined || resolved === null) return []
    rawItems = Array.isArray(resolved) ? resolved : [resolved]
  } else if (Array.isArray(data)) {
    rawItems = data
  } else if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
    rawItems = (data as { items: unknown[] }).items
  } else if (data === null || data === undefined) {
    return []
  } else {
    rawItems = [data]
  }

  const events: TriggerEvent[] = []
  for (const item of rawItems.slice(0, maxEvents)) {
    const record = item && typeof item === 'object' && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : null
    const rawKey = source.keyField
      ? extractJsonPath(item, source.keyField)
      : (record?.id ?? record?.key)
    let key =
      typeof rawKey === 'string' && rawKey.trim()
        ? rawKey.trim()
        : typeof rawKey === 'number' && Number.isFinite(rawKey)
          ? String(rawKey)
          : ''
    if (!key) {
      const hash = createHash('sha256')
        .update(JSON.stringify(item ?? null) ?? 'null')
        .digest('hex')
        .slice(0, 24)
      key = `mcp:${hash}`
    }

    const rawSummary = source.summaryField
      ? extractJsonPath(item, source.summaryField)
      : (record?.summary ?? record?.title ?? record?.name)
    const summary =
      typeof rawSummary === 'string' && rawSummary.trim()
        ? rawSummary.trim().slice(0, 140)
        : typeof rawSummary === 'number' && Number.isFinite(rawSummary)
          ? String(rawSummary)
          : `MCP item (${key.slice(0, 24)})`

    const occurredAt =
      record && typeof record.occurredAt === 'number' && Number.isFinite(record.occurredAt)
        ? record.occurredAt
        : record && typeof record.occurredAt === 'string' && !Number.isNaN(Date.parse(record.occurredAt))
          ? Date.parse(record.occurredAt)
          : now

    events.push({ key, occurredAt, summary, payload: item })
  }
  return events
}

export async function probeMcp(
  source: Extract<TriggerSource, { kind: 'mcp' }>,
  options: {
    mcp?: Pick<McpServers, 'isReadOnlyTool' | 'callReadOnlyTool'> | null
    signal: AbortSignal
    maxEvents: number
    now?: number
  },
): Promise<SensorOutcome> {
  const now = options.now ?? Date.now()
  if (!options.mcp) {
    return { ok: false, error: 'MCP servers are not available.' }
  }
  if (!options.mcp.isReadOnlyTool(source.server, source.tool)) {
    return {
      ok: false,
      error: `MCP tool "${source.server}/${source.tool}" must be enabled and listed in readOnly in mcp.json.`,
    }
  }
  if (options.signal.aborted) {
    return { ok: false, error: 'MCP check aborted.' }
  }

  let raw: unknown
  try {
    raw = await options.mcp.callReadOnlyTool(source.server, source.tool, source.args ?? {}, options.signal)
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }

  const record = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const content = Array.isArray(record.content) ? record.content : []
  const textParts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    }
  }
  const joinedText = textParts.join('\n').trim()

  if (record.isError === true) {
    return { ok: false, error: joinedText || `MCP tool ${source.server}/${source.tool} returned an error.` }
  }

  if (record.structuredContent !== undefined) {
    return { ok: true, events: normalizeStructuredMcpEvents(record.structuredContent, source, options.maxEvents, now) }
  }

  if (!joinedText) {
    return { ok: true, events: [] }
  }

  try {
    const parsed = JSON.parse(joinedText) as unknown
    return { ok: true, events: normalizeStructuredMcpEvents(parsed, source, options.maxEvents, now) }
  } catch {
    const hash = createHash('sha256').update(joinedText).digest('hex').slice(0, 24)
    const firstLine = joinedText.split(/\r?\n/).find((line) => line.trim())?.trim() ?? 'MCP output'
    return {
      ok: true,
      events: [{
        key: `mcp:${hash}`,
        occurredAt: now,
        summary: firstLine.slice(0, 140),
        payload: joinedText,
      }],
    }
  }
}

export async function testTriggerSource(
  source: TriggerSource | NewTriggerSource,
  options: {
    cwd: string
    signal?: AbortSignal
    maxEvents?: number
    account?: string
    getGoogleTokens?: TokenSource
    getGoogleTokensFor?: (account?: string) => TokenSource | undefined
    mcp?: Pick<McpServers, 'isReadOnlyTool' | 'callReadOnlyTool'> | null
    now?: number
  },
): Promise<SensorOutcome> {
  const now = options.now ?? Date.now()
  const signal = options.signal ?? new AbortController().signal
  const maxEvents = options.maxEvents ?? 5

  if (source.kind === 'mail') {
    const account = source.account ?? options.account
    const getTokens = resolveMailTokenSource(account, options)
    return probeMail(
      account !== undefined ? { ...source, account } : source,
      { watermark: now, seenKeys: [] },
      { getTokens, signal, maxEvents, dryRun: true, now },
    )
  }
  if (source.kind === 'command') {
    return probeCommand(source, {
      cwd: options.cwd,
      signal,
      maxEvents,
      now,
    })
  }
  if (source.kind === 'mcp') {
    return probeMcp(source, {
      mcp: options.mcp,
      signal,
      maxEvents,
      now,
    })
  }
  if (source.kind === 'schedule') {
    const next = nextRunAt(source.when, new Date(now)).getTime()
    return {
      ok: true,
      events: [{
        key: 'schedule:preview',
        occurredAt: next,
        summary: `Next run: ${new Date(next).toLocaleString()}`,
        payload: { nextRunAt: new Date(next).toISOString() },
      }],
    }
  }
  return {
    ok: true,
    events: [{
      key: 'webhook:preview',
      occurredAt: now,
      summary: 'Ready to receive POST requests',
      payload: {},
    }],
  }
}

export function normalizeWebhookEvent(
  source: Extract<TriggerSource, { kind: 'webhook' }>,
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
): TriggerEvent {
  let key = ''
  if (source.keyPath) {
    const resolved = extractJsonPath(body, source.keyPath)
    if (typeof resolved === 'string' && resolved.trim()) key = resolved.trim()
    else if (typeof resolved === 'number' && Number.isFinite(resolved)) key = String(resolved)
  }
  if (!key) {
    const fallback = createHash('sha256')
      .update(JSON.stringify(body ?? null) ?? 'null')
      .digest('hex')
      .slice(0, 24)
    key =
      headerValue(headers, 'x-delivery-id') ??
      headerValue(headers, 'x-github-delivery') ??
      headerValue(headers, 'idempotency-key') ??
      headerValue(headers, 'x-request-id') ??
      `hook-${fallback}`
  }

  let summary = ''
  if (source.summaryPath) {
    const resolved = extractJsonPath(body, source.summaryPath)
    if (typeof resolved === 'string' && resolved.trim()) summary = resolved.trim()
    else if (typeof resolved === 'number' && Number.isFinite(resolved)) summary = String(resolved)
  }
  if (!summary && body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    for (const candidate of ['summary', 'event', 'type', 'topic', 'action']) {
      if (typeof record[candidate] === 'string' && record[candidate].trim()) {
        summary = record[candidate].trim()
        break
      }
    }
  }
  if (!summary) {
    summary = `Webhook event (${key.slice(0, 24)})`
  }

  const safeHeaders: Record<string, string | string[]> = {}
  for (const [headerName, raw] of Object.entries(headers)) {
    if (raw === undefined) continue
    if (SENSITIVE_WEBHOOK_HEADERS.has(headerName.toLowerCase())) continue
    safeHeaders[headerName] = raw
  }

  return {
    key,
    occurredAt: now,
    summary,
    payload: {
      headers: safeHeaders,
      body,
    },
  }
}
