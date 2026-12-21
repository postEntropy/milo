import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { refreshAfterAction, waitForPage, type BrowserActionResult } from './refresh.js'
import { randomUUID } from 'node:crypto'
import { errorMessage } from '../../util/errors.js'
import { writeFileAtomicSync } from '../../util/fs.js'
import { logDebug } from '../../util/log.js'
import {
  BROWSER_EXT_PROTOCOL_VERSION,
  isAllowedExtensionUrl,
  isExtensionVersion,
  parseExtensionMessage,
  type ExtensionBrowser,
  type ExtensionLastSeen,
  type ExtensionMethod,
  type ExtensionStatus,
  type ExtensionToServerMessage,
  type ServerToExtensionMessage,
} from './extension-protocol.js'
import { resolvesToMetadataHost } from './metadata.js'
import { MAX_ELEMENTS, matchesElementQuery, refFromEarlierLook, type Observation, type RawElement } from './observer.js'
import {
  ACT_TIMEOUT_MS,
  OPEN_TIMEOUT_MS,
  SNAPSHOT_TIMEOUT_MS,
  type ActRequest,
  type PageText,
  type Wait,
} from './session.js'

/** Match `WebSocket.OPEN` without importing `ws` into core. */
const SOCKET_OPEN = 1


const HOST_PERMISSION_ERROR_RE = /missing host permission|cannot access contents of/i
const HOST_PERMISSION_GUIDANCE =
  'The browser extension does not have site access yet. In Firefox, open about:addons → Milo Browser Bridge → Permissions and enable "Access your data for all websites" (or choose Allow site access in the extension popup). You can also pause Browser Bridge to use Milo\'s isolated browser instead.'

function normalizeExtensionError(error: string): string {
  return HOST_PERMISSION_ERROR_RE.test(error) ? HOST_PERMISSION_GUIDANCE : error
}

/** Maximum page words kept from `text` requests, matching `BrowserSession`. */
const TEXT_LIMIT = 40_000

const MAX_TURN_BROWSERS = 64

export interface ExtensionSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: Buffer | ArrayBuffer | Buffer[] | string) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface LentTab {
  tabId: number
  url: string
  title: string
  browser: ExtensionBrowser
}

export type { ExtensionLastSeen, ExtensionStatus }

/** Reads the last persisted extension identity, returning `null` if missing or invalid. */
export function readExtensionLastSeen(stateFile: string): ExtensionLastSeen | null {
  try {
    if (!existsSync(stateFile)) return null
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as unknown
    const record = asRecord(raw)
    if (!record) return null
    if (record.browser !== 'firefox' && record.browser !== 'chromium') return null
    if (record.extensionVersion !== undefined && !isExtensionVersion(record.extensionVersion)) {
      return null
    }
    return {
      browser: record.browser,
      ...(record.extensionVersion !== undefined ? { extensionVersion: record.extensionVersion } : {}),
    }
  } catch {
    return null
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  cleanup: () => void
}

/**
 * In-process bridge to at most one connected browser extension socket and one
 * lent tab lease. Every failure rejects promptly so a disconnected tab or
 * stopped lease can never hang a turn.
 */
export class BrowserExtensionBridge {
  private socket: ExtensionSocket | null = null
  private extensionVersion?: string
  private browser: ExtensionBrowser | null = null
  private welcomed = false
  private autoAttach = false
  private lease: LentTab | null = null
  private nonce = ''
  private refCounter = 0
  private readonly elements = new Map<string, RawElement>()
  private readonly pending = new Map<string, PendingRpc>()
  private readonly turnBrowsers = new Map<string, string>()
  private readonly stateFile?: string
  private lastSeenState: ExtensionLastSeen | null = null
  private persistedLastSeen: ExtensionLastSeen | null = null

  constructor(options?: { stateFile?: string }) {
    this.stateFile = options?.stateFile
    if (this.stateFile) {
      this.lastSeenState = readExtensionLastSeen(this.stateFile)
      this.persistedLastSeen = this.lastSeenState
    }
  }

  lastSeen(): ExtensionLastSeen | null {
    return this.lastSeenState ? { ...this.lastSeenState } : null
  }

  isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === SOCKET_OPEN && this.welcomed
  }

  isLent(): boolean {
    return this.socket !== null && this.socket.readyState === SOCKET_OPEN && this.welcomed && this.lease !== null
  }

  /** True when the extension has a lent tab, or supports attaching on demand without lending first. */
  isAvailable(): boolean {
    return this.isConnected() && (this.lease !== null || this.autoAttach)
  }

  lentTab(): LentTab | null {
    return this.lease ? { ...this.lease } : null
  }

  status(): ExtensionStatus {
    if (!this.isConnected() || !this.browser) return { state: 'disconnected' }
    if (this.lease) {
      let host = ''
      try {
        host = new URL(this.lease.url).host
      } catch {
        host = ''
      }
      if (host) return { state: 'lent', browser: this.lease.browser, host, extensionVersion: this.extensionVersion }
    }
    return { state: 'connected', browser: this.browser, extensionVersion: this.extensionVersion }
  }

  elementFor(ref: string): RawElement | undefined {
    return this.elements.get(ref)
  }

  /** Records which browser family served an extension call for `turnId` in a bounded map. */
  recordTurnUse(turnId: string | undefined, browser?: string): void {
    if (!turnId) return
    const family = browser?.trim() || this.browser || this.lastSeenState?.browser || 'browser'
    if (!this.turnBrowsers.has(turnId) && this.turnBrowsers.size >= MAX_TURN_BROWSERS) {
      const oldest = this.turnBrowsers.keys().next().value
      if (oldest !== undefined) this.turnBrowsers.delete(oldest)
    }
    this.turnBrowsers.set(turnId, family)
  }

  /** Returns the browser family that served extension calls during `turnId`, if any. */
  turnBrowser(turnId: string | undefined): string | null {
    if (!turnId) return null
    return this.turnBrowsers.get(turnId) ?? null
  }

  /** Attaches an authenticated extension socket, replacing any prior connection. */
  attach(socket: ExtensionSocket): void {
    if (this.socket && this.socket !== socket) {
      const previous = this.socket
      logDebug('browser-ext: replacing existing extension socket')
      this.clearState('replaced by a new extension connection')
      previous.close(1000, 'Replaced by a new connection')
    }

    logDebug('browser-ext: attached extension socket')
    this.socket = socket
    this.extensionVersion = undefined
    this.browser = null
    this.welcomed = false
    this.autoAttach = false

    socket.on('message', (raw) => {
      if (this.socket !== socket) return
      const text = rawToString(raw)
      if (text === null) return
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(text)
      } catch {
        logDebug('browser-ext: ignored non-JSON message')
        return
      }
      const message = parseExtensionMessage(parsedJson)
      if (!message) {
        logDebug('browser-ext: ignored malformed message')
        return
      }
      this.handleMessage(socket, message)
    })

    socket.on('error', (error) => {
      if (this.socket !== socket) return
      logDebug(`browser-ext: socket error: ${errorMessage(error)}`)
      this.clearState(`extension socket error: ${errorMessage(error)}`)
    })

    socket.on('close', () => {
      if (this.socket !== socket) return
      this.clearState('browser extension disconnected')
    })
  }

  /** Revokes the current lent tab lease without tearing down the extension socket. */
  revoke(reason: string): void {
    if (this.socket && this.socket.readyState === SOCKET_OPEN) {
      this.sendMessage(this.socket, { type: 'revoked', reason })
    }
    this.clearLease(reason)
  }

  /** Disconnects the extension socket and rejects every pending request. */
  close(): void {
    const active = this.socket
    this.clearState('browser extension bridge closed')
    if (active && active.readyState === SOCKET_OPEN) {
      active.close(1000, 'Server closing')
    }
  }

  async navigate(url: string, wait: Wait, signal: AbortSignal): Promise<Observation> {
    const lease = this.requireTarget(true)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`"${url}" is not a valid URL`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`cannot open ${parsed.protocol} URLs — only http and https`)
    }
    if (await resolvesToMetadataHost(parsed.hostname)) {
      throw new Error(`cannot open ${parsed.href} — that is a cloud metadata address, not a page`)
    }

    const result = await this.rpc(
      'navigate',
      { ...(lease ? { tabId: lease.tabId } : {}), url: parsed.href, wait },
      OPEN_TIMEOUT_MS,
      signal,
    )
    const navigated = asRecord(result)
    if (typeof navigated?.url === 'string' && navigated.url.length > 0 && !isAllowedExtensionUrl(navigated.url)) {
      this.revoke('the lent tab navigated away from http(s)')
      throw new Error('the lent tab navigated away from http(s), so the lease was revoked')
    }
    const targetTabId = lease?.tabId ?? (typeof navigated?.tabId === 'number' ? navigated.tabId : null)
    if (targetTabId !== null && this.lease?.tabId === targetTabId) {
      if (typeof navigated?.url === 'string' && navigated.url) this.lease.url = navigated.url
      if (typeof navigated?.title === 'string') this.lease.title = navigated.title
    }

    const opened = lease ?? this.lease
    if (!opened || opened.tabId !== targetTabId) throw new Error('The opened tab is no longer attached.')
    await waitForPage(signal)
    return this.observeAttached(opened, signal)
  }

  private observeAttached(lease: LentTab, signal: AbortSignal): Promise<Observation> {
    if (this.lease !== lease) throw new Error('The attached tab changed. Check the current tab before continuing.')
    return this.observe(signal)
  }

  async observe(signal: AbortSignal, options?: { query?: string }): Promise<Observation> {
    const lease = this.requireTarget(true)
    const nonce = randomUUID()
    const base = this.refCounter
    const query = options?.query?.trim() || undefined
    const raw = await this.rpc(
      'snapshot',
      { ...(lease ? { tabId: lease.tabId } : {}), base, nonce, ...(query ? { query } : {}) },
      SNAPSHOT_TIMEOUT_MS,
      signal,
    )
    if (lease && this.lease !== lease) {
      throw new Error('The attached tab changed. Check the current tab before continuing.')
    }

    const normalized = normalizeObservation(raw)
    if (normalized.url && !isAllowedExtensionUrl(normalized.url)) {
      this.revoke('the lent tab navigated away from http(s)')
      throw new Error('the lent tab navigated away from http(s), so the lease was revoked')
    }
    const observation: Observation = query
      ? { ...normalized, elements: normalized.elements.filter((el) => matchesElementQuery(el, query)) }
      : normalized

    this.nonce = nonce
    this.elements.clear()
    for (const element of observation.elements) {
      this.elements.set(element.ref, element)
    }
    this.refCounter = base + normalized.elements.length

    if (lease && this.lease?.tabId === lease.tabId) {
      if (observation.url) this.lease.url = observation.url
      if (observation.title) this.lease.title = observation.title
    }

    return observation
  }

  async readText(signal: AbortSignal, options?: { offset?: number; limit?: number }): Promise<PageText> {
    const lease = this.requireTarget(true)
    const offset = Math.max(0, Math.floor(options?.offset ?? 0))
    const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? TEXT_LIMIT)), TEXT_LIMIT)
    const raw = await this.rpc(
      'text',
      { ...(lease ? { tabId: lease.tabId } : {}), offset, limit },
      SNAPSHOT_TIMEOUT_MS,
      signal,
    )
    const record = asRecord(raw)
    if (!record || typeof record.text !== 'string') {
      throw new Error('the lent tab returned no readable text')
    }
    const url = typeof record.url === 'string' ? record.url : (lease?.url ?? '')
    if (url && !isAllowedExtensionUrl(url)) {
      this.revoke('the lent tab navigated away from http(s)')
      throw new Error('the lent tab navigated away from http(s), so the lease was revoked')
    }
    const title = typeof record.title === 'string' ? record.title : (lease?.title ?? '')
    if (typeof record.total === 'number' && Number.isFinite(record.total)) {
      const responseOffset = typeof record.offset === 'number' && Number.isFinite(record.offset)
        ? Math.max(0, Math.floor(record.offset))
        : offset
      const text = record.text.slice(0, limit)
      const truncated = Boolean(record.truncated) || responseOffset + text.length < record.total
      return { url, title, text, truncated, total: record.total, offset: responseOffset }
    }
    // Backwards compatibility for older content scripts that ignore offset/limit and omit total.
    const total = record.text.length
    const text = record.text.slice(offset, offset + limit)
    const truncated = Boolean(record.truncated) || offset + text.length < total
    return { url, title, text, truncated, total, offset }
  }

  async screenshot(signal: AbortSignal): Promise<string> {
    const lease = this.requireTarget(true)
    const raw = await this.rpc('screenshot', lease ? { tabId: lease.tabId } : {}, SNAPSHOT_TIMEOUT_MS, signal)
    if (typeof raw === 'string' && raw.length > 0) return stripDataUrlPrefix(raw)
    const record = asRecord(raw)
    if (typeof record?.data === 'string' && record.data.length > 0) {
      return stripDataUrlPrefix(record.data)
    }
    throw new Error('the lent tab returned no screenshot data')
  }

  async act(
    request: ActRequest,
    signal: AbortSignal,
    options: { observe?: boolean } = {},
  ): Promise<BrowserActionResult> {
    const lease = this.requireTarget(false)
    if (!lease) throw new Error('no browser tab is currently active')

    if (request.action === 'upload') {
      throw new Error(
        "File upload is not supported in a lent browser tab because content scripts cannot assign local file paths to <input type=\"file\">. Upload the file directly in your browser tab or use Milo's isolated browser.",
      )
    }

    if (request.ref && !this.elements.has(request.ref)) {
      throw new Error(refFromEarlierLook(request.ref))
    }

    const raw = await this.rpc(
      'act',
      { tabId: lease.tabId, nonce: this.nonce, request },
      ACT_TIMEOUT_MS,
      signal,
    )
    const record = asRecord(raw)
    const note = typeof record?.note === 'string' && record.note.trim()
      ? record.note
      : defaultActionNote(request)

    if (options.observe === false) return { note }
    return refreshAfterAction(note, signal, () => this.observeAttached(lease, signal))
  }

  private handleMessage(socket: ExtensionSocket, message: ExtensionToServerMessage): void {
    switch (message.type) {
      case 'hello': {
        if (message.version !== BROWSER_EXT_PROTOCOL_VERSION) {
          this.sendMessage(socket, {
            type: 'revoked',
            reason: `Protocol version mismatch: extension sent ${message.version}, Milo expects ${BROWSER_EXT_PROTOCOL_VERSION}.`,
          })
          socket.close(1002, 'Unsupported protocol version')
          return
        }
        this.extensionVersion = message.extensionVersion
        this.browser = message.browser
        const nextAutoAttach = message.autoAttach === true
        if (this.autoAttach !== nextAutoAttach) {
          logDebug(`browser-ext: autoAttach changed ${this.autoAttach} -> ${nextAutoAttach}`)
        }
        this.autoAttach = nextAutoAttach
        this.welcomed = true
        logDebug(
          `browser-ext: hello browser=${message.browser} version=${message.extensionVersion ?? 'unknown'} autoAttach=${this.autoAttach}`,
        )
        const nextLastSeen: ExtensionLastSeen = {
          browser: message.browser,
          ...(message.extensionVersion ? { extensionVersion: message.extensionVersion } : {}),
        }
        this.lastSeenState = nextLastSeen
        const needsPersist =
          this.persistedLastSeen?.browser !== nextLastSeen.browser ||
          this.persistedLastSeen?.extensionVersion !== nextLastSeen.extensionVersion
        if (this.stateFile && needsPersist) {
          try {
            mkdirSync(path.dirname(this.stateFile), { recursive: true })
            writeFileAtomicSync(this.stateFile, `${JSON.stringify(nextLastSeen, null, 2)}\n`, 0o600)
            this.persistedLastSeen = nextLastSeen
          } catch (error) {
            logDebug(`browser-ext: failed to persist extension state: ${errorMessage(error)}`)
          }
        }
        this.sendMessage(socket, {
          type: 'welcome',
          version: BROWSER_EXT_PROTOCOL_VERSION,
          sessionActive: this.lease !== null,
        })
        return
      }
      case 'lend': {
        if (!this.welcomed || !this.browser) {
          this.sendMessage(socket, { type: 'revoked', reason: 'Send hello before lending a tab.' })
          return
        }
        if (!isAllowedExtensionUrl(message.url)) {
          this.clearLease('only http and https tabs can be lent')
          this.sendMessage(socket, { type: 'revoked', reason: 'Only http and https tabs can be lent.' })
          return
        }
        // Replacing an existing lease rejects any in-flight RPCs and clears refs
        // so nothing targeting the previous tab can leak into the new one.
        if (this.lease?.tabId === message.tabId) {
          this.lease.url = message.url
          this.lease.title = message.title
          return
        }
        if (this.lease) {
          this.clearLease('replaced by another lent tab')
        }
        this.lease = {
          tabId: message.tabId,
          url: message.url,
          title: message.title,
          browser: this.browser,
        }
        return
      }
      case 'release': {
        if (this.lease?.tabId === message.tabId) {
          this.clearLease(`the lent tab was released (${message.reason})`)
        }
        return
      }
      case 'tab_updated': {
        if (this.lease?.tabId !== message.tabId) return
        if (!isAllowedExtensionUrl(message.url)) {
          this.revoke('the lent tab navigated away from http(s)')
          return
        }
        this.lease.url = message.url
        this.lease.title = message.title
        return
      }
      case 'response': {
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        entry.cleanup()
        if (message.ok) entry.resolve(message.result)
        else entry.reject(new Error(normalizeExtensionError(message.error)))
        return
      }
    }
  }

  private requireTarget(allowAutoAttach: boolean): LentTab | null {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN || !this.welcomed) {
      throw new Error('no browser extension is connected')
    }
    if (this.lease) return this.lease
    if (allowAutoAttach && this.autoAttach) return null
    throw new Error('no browser tab is currently lent')
  }

  private rpc(
    method: ExtensionMethod,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (signal.aborted) return Promise.reject(abortError())
    const socket = this.socket
    if (!socket || socket.readyState !== SOCKET_OPEN || !this.welcomed) {
      return Promise.reject(new Error('no browser extension is connected'))
    }
    if (!this.lease && !(this.autoAttach && method !== 'act')) {
      return Promise.reject(new Error('no browser tab is currently lent'))
    }

    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(abortError())
      }
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(new Error(`browser extension ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      this.pending.set(id, { resolve, reject, timer, cleanup })
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        this.sendMessage(socket, { type: 'request', id, method, params })
      } catch (error) {
        if (this.pending.delete(id)) {
          cleanup()
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      }
    })
  }

  private sendMessage(socket: ExtensionSocket, message: ServerToExtensionMessage): void {
    socket.send(JSON.stringify(message))
  }

  private clearLease(reason: string): void {
    this.lease = null
    this.nonce = ''
    this.elements.clear()
    this.rejectAllPending(reason)
  }

  private clearState(reason: string): void {
    const hadLease = this.lease !== null
    const hadAutoAttach = this.autoAttach
    const browser = this.browser ?? 'none'
    if (this.socket !== null || this.welcomed || hadLease || hadAutoAttach) {
      logDebug(`browser-ext: detached (${reason}; browser=${browser}; hadLease=${hadLease}; autoAttach=${hadAutoAttach})`)
    }
    this.socket = null
    this.extensionVersion = undefined
    this.browser = null
    this.welcomed = false
    this.autoAttach = false
    this.clearLease(reason)
  }

  private rejectAllPending(reason: string): void {
    const error = new Error(reason)
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      entry.cleanup()
      entry.reject(error)
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function rawToString(raw: Buffer | ArrayBuffer | Buffer[] | string): string | null {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  return null
}

function stripDataUrlPrefix(value: string): string {
  const match = /^data:image\/(?:png|jpeg|webp);base64,/i.exec(value)
  return match ? value.slice(match[0].length) : value
}

function normalizeObservation(raw: unknown): Observation {
  const record = asRecord(raw)
  if (!record || !Array.isArray(record.elements)) {
    throw new Error('the lent tab returned an invalid snapshot')
  }
  const elements: RawElement[] = []
  for (const item of record.elements.slice(0, MAX_ELEMENTS)) {
    const el = asRecord(item)
    if (!el || typeof el.ref !== 'string' || typeof el.role !== 'string') continue
    // Older content scripts used the input value as a fallback label and
    // copied it into state. Drop both before persisting refs or requesting approval.
    const sensitive = typeof el.sensitive === 'string' ? el.sensitive : null
    const state = typeof el.state === 'string' ? el.state : ''
    const legacyValue = sensitive && state.includes('value="')
    elements.push({
      ref: el.ref,
      role: el.role,
      name: !legacyValue && typeof el.name === 'string' ? el.name : '',
      state: legacyValue ? 'filled' : state,
      sensitive,
    })
  }
  const unread = Array.isArray(record.unread)
    ? record.unread.filter((entry): entry is string => typeof entry === 'string')
    : []
  return {
    url: typeof record.url === 'string' ? record.url : '',
    title: typeof record.title === 'string' ? record.title : '',
    heading: typeof record.heading === 'string' ? record.heading : '',
    text: typeof record.text === 'string' ? record.text : '',
    textTruncated: Boolean(record.textTruncated),
    elements,
    more: Boolean(record.more) || record.elements.length > MAX_ELEMENTS,
    unread,
    read: record.read !== false,
  }
}

function defaultActionNote(request: ActRequest): string {
  switch (request.action) {
    case 'click':
      return `clicked ${request.ref}`
    case 'double_click':
      return `double-clicked ${request.ref}`
    case 'hover':
      return `hovered ${request.ref}`
    case 'type':
      return `typed into ${request.ref}`
    case 'select':
      return `selected "${request.text}" in ${request.ref}`
    case 'press':
      return request.ref ? `pressed ${request.key} in ${request.ref}` : `pressed ${request.key}`
    case 'scroll':
      return `scrolled ${request.direction}`
    case 'upload':
      return `uploaded ${request.path} into ${request.ref}`
  }
}

function abortError(): Error {
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}
