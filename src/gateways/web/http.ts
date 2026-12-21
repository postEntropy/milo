import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AgentRuntime } from '../../core/runtime.js'
import type { WebhookResult } from '../../core/triggers/index.js'
import { isAudio, isImage, isVideo, type OutgoingMessage } from '../../core/outgoing.js'
import { EXTENSION_MAX_PAYLOAD_BYTES } from '../../core/browser/index.js'
import { FIREFOX_INSTALL_PATH, FIREFOX_XPI_NAME } from '../../core/browser/extension-guide.js'
import { findInstallRoot } from '../../core/version.js'
import { MAX_INCOMING_BYTES } from '../../core/media.js'
import { errorMessage } from '../../util/errors.js'
import { logWarn } from '../../util/log.js'
import { hyperlink } from '../../util/terminal.js'
import { helloVersion, parseClientFrame, PROTOCOL_VERSION, protocolRefusal, type ServerFrame } from './protocol.js'
import { WebHub } from './hub.js'
import { WebSettings } from './settings.js'
import { addDevice, deviceForToken } from './devices.js'
import { ClaimLimiter, redeemPairing } from './pair.js'

const MAX_BODY = 1024 * 1024

/** The most an upload may be. A file larger than a delivery can carry is not worth buffering. */
const MAX_UPLOAD = MAX_INCOMING_BYTES

/**
 * The built frontend. Found by walking up from this module rather than by one
 * relative path, because the layout differs: in the source tree this file sits in
 * `src/gateways/web/`, while the bundle is `dist/bin/*.js` — and an installed
 * package is a third arrangement again. The first `web/dist` with an
 * `index.html` in it is the one, wherever the entry point was bundled to.
 */
let webRoot: string | null | undefined

function webRootDir(): string | null {
  if (webRoot !== undefined) return webRoot
  let dir = fileURLToPath(new URL('.', import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, 'web', 'dist')
    if (existsSync(path.join(candidate, 'index.html'))) {
      webRoot = candidate
      return webRoot
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  webRoot = null
  return webRoot
}

/** Whether the frontend has been built; the server answers 503 for the page until it has. */
export function webUiBuilt(): boolean {
  return webRootDir() !== null
}

const MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  // Without its own type the manifest is served as a download, and the install
  // that makes the phone drop its browser chrome never happens.
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

export type WebhookHandler = (
  triggerId: string,
  secret: string,
  body: unknown,
  headers: Record<string, string | string[] | undefined>,
) => Promise<WebhookResult>

export interface WebServerOptions {
  runtime: AgentRuntime
  cwd: string
  host: string
  port: number
  token?: string
  onWebhook?: WebhookHandler
  onTokenChange?: (info: { token: string; url: string; urls: string[] }) => void
}

export interface RunningWebServer {
  server: Server
  token: string
  url: string
  /**
   * The addresses the machine is reachable at, one URL each. Empty unless the
   * bind was to every interface: a fixed bind has exactly one name, and `url`
   * already is it.
   */
  urls: string[]
  /** Posts a message into a conversation with no turn behind it (a routine's answer). */
  deliver(chatId: string, message: OutgoingMessage): Promise<void>
  /** Shows a message already in the transcript (a finished job's announcement). */
  showNotice(chatId: string, message: OutgoingMessage): Promise<void>
  /** Tells every open page that a routine ran, so the history it shows re-reads. */
  routinesChanged(): void
  crewChanged(): void
  triggersChanged(): void
  stop(): Promise<void>
}

const PANEL_TICKET_TTL_MS = 60 * 60 * 1000
const PANEL_TICKET_MAX = 512

class PanelTickets {
  private readonly issued = new Map<string, { attachmentId: string; expiresAt: number }>()

  issue(attachmentId: string, now = Date.now()): string {
    for (const [key, entry] of this.issued) {
      if (entry.expiresAt <= now) this.issued.delete(key)
    }
    while (this.issued.size >= PANEL_TICKET_MAX) {
      const oldest = this.issued.keys().next().value
      if (!oldest) break
      this.issued.delete(oldest)
    }
    const ticket = randomBytes(24).toString('base64url')
    this.issued.set(ticket, { attachmentId, expiresAt: now + PANEL_TICKET_TTL_MS })
    return ticket
  }

  allows(ticket: string | null, attachmentId: string, now = Date.now()): boolean {
    if (!ticket) return false
    const entry = this.issued.get(ticket)
    if (!entry) return false
    if (entry.expiresAt <= now) {
      this.issued.delete(ticket)
      return false
    }
    return entry.attachmentId === attachmentId
  }
}

export async function startWebServer(options: WebServerOptions): Promise<RunningWebServer> {
  let currentToken = options.token ?? randomBytes(32).toString('base64url')
  let boundPort = options.port
  const wildcard = isWildcardHost(options.host)
  const hostname = options.host.includes(':') ? `[${options.host}]` : options.host
  const reachable = (host: string, value: string): string => `http://${host}:${boundPort}/?t=${encodeURIComponent(value)}`
  const buildUrl = (value: string): string => reachable(wildcard ? '127.0.0.1' : hostname, value)
  const buildUrls = (value: string): string[] => wildcard ? reachableHosts().map((host) => reachable(host, value)) : []

  const hub = new WebHub(options.runtime, options.cwd)
  const ownerSockets = new Set<{ socket: WebSocket; credential: string }>()
  const applyWebToken = (next: string): void => {
    if (next === currentToken) return
    currentToken = next
    for (const entry of ownerSockets) {
      if (!matches(entry.credential, currentToken)) entry.socket.terminate()
    }
    options.onTokenChange?.({ token: currentToken, url: buildUrl(currentToken), urls: buildUrls(currentToken) })
  }
  const settings = new WebSettings(options.runtime, options.cwd, hub, {
    current: () => currentToken,
    apply: applyWebToken,
  })
  settings.startUpdateAutoCheck()
  const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  const extensionWsServer = new WebSocketServer({ noServer: true, maxPayload: EXTENSION_MAX_PAYLOAD_BYTES })
  const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024
// Per server, so one daemon's failed pairings do not slow another's down.
  const claims = new ClaimLimiter()
  const panelTickets = new PanelTickets()
  const server = createServer((request, response) => {
    void handleHttp(request, response, currentToken, settings, hub, claims, panelTickets, options.onWebhook).catch((error: unknown) => {
      if (!response.headersSent) json(response, 500, { error: error instanceof Error ? error.message : String(error) })
      else response.destroy()
    })
  })
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    if (url.pathname === '/browser-ext/ws') {
      if (!isLoopbackAddress(request.socket.remoteAddress) || !isAllowedExtensionOrigin(request)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      if (!authorized(request, currentToken, url.searchParams.get('t'))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      extensionWsServer.handleUpgrade(request, socket, head, (websocket) => {
        extensionWsServer.emit('connection', websocket, request)
      })
      return
    }
    if (isOpaqueOrigin(request) || url.pathname !== '/ws' || !authorized(request, currentToken, url.searchParams.get('t'))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    webSocketServer.handleUpgrade(request, socket, head, (websocket) => {
      webSocketServer.emit('connection', websocket, request)
    })
  })
  extensionWsServer.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    const credential = suppliedToken(request, url.searchParams.get('t'))
    const owner = matches(credential, currentToken)
    const device = owner ? undefined : deviceForToken(credential)
    const ownerEntry = owner ? { socket, credential } : null
    if (ownerEntry) ownerSockets.add(ownerEntry)
    const stillAuthorized = () =>
      (owner && matches(credential, currentToken)) || (device !== undefined && deviceForToken(credential)?.id === device.id)
    if (!stillAuthorized()) {
      if (ownerEntry) ownerSockets.delete(ownerEntry)
      socket.terminate()
      return
    }
    const check = device ? setInterval(() => {
      if (!stillAuthorized()) socket.terminate()
    }, 1000) : undefined
    hub.browserExtension.attach(socket)
    socket.on('close', () => {
      if (ownerEntry) ownerSockets.delete(ownerEntry)
      if (check) clearInterval(check)
    })
  })
  webSocketServer.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    const credential = suppliedToken(request, url.searchParams.get('t'))
    const owner = matches(credential, currentToken)
    const device = owner ? undefined : deviceForToken(credential)
    const principal = owner ? 'owner' : device ? `device:${device.id}` : ''
    const ownerEntry = owner ? { socket, credential } : null
    if (ownerEntry) ownerSockets.add(ownerEntry)
    let lastAuthCheck = Date.now()
    const stillAuthorized = () => {
      lastAuthCheck = Date.now()
      return (owner && matches(credential, currentToken)) || (device !== undefined && deviceForToken(credential)?.id === device.id)
    }
    if (!stillAuthorized()) {
      if (ownerEntry) ownerSockets.delete(ownerEntry)
      socket.terminate()
      return
    }
    // Revocation is normally written by a separate `milo devices` process.
    const check = device ? setInterval(() => {
      if (!stillAuthorized()) {
        hub.previews.revokePrincipal(principal)
        socket.terminate()
      }
    }, 1000) : undefined
    let chatId: string | undefined
    const client = {
      principal,
      send(frame: ServerFrame): void {
        if (owner && !matches(credential, currentToken)) {
          socket.terminate()
          return
        }
        if (!owner && Date.now() - lastAuthCheck >= 500 && !stillAuthorized()) {
          if (principal) hub.previews.revokePrincipal(principal)
          socket.terminate()
          return
        }
        if (socket.readyState === socket.OPEN) {
          if (socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
            socket.close(1008, 'Slow consumer')
            return
          }
          socket.send(JSON.stringify(frame))
        }
      },
    }
    socket.on('error', (error) => {
      logWarn(`web socket error: ${errorMessage(error)}`)
      socket.terminate()
    })
    socket.on('message', (data) => {
      if (!stillAuthorized()) {
        socket.terminate()
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(data.toString())
      } catch {
        client.send({ type: 'error', message: 'Invalid JSON frame.' })
        return
      }
      // Recognized before the frame is parsed: a frame's own shape can change with the
      // version, and a client from an older protocol must be told to update rather than
      // answered as unreadable. A skew is almost always a page served from a bundle
      // older than the server — the number lives inside the build, not in the source —
      // so the message says both numbers rather than leaving the person to guess which
      // side is the stale one.
      const version = helloVersion(parsed)
      if (version !== undefined && version !== PROTOCOL_VERSION) {
        client.send({ type: 'error', message: protocolRefusal(version) })
        socket.close(1002, 'Invalid handshake')
        return
      }
      const frame = parseClientFrame(parsed)
      if (!frame) {
        client.send({ type: 'error', message: 'Invalid client frame.' })
        return
      }
      if (frame.type === 'hello') {
        if (chatId) {
          client.send({ type: 'error', message: 'Duplicate handshake.' })
          socket.close(1002, 'Invalid handshake')
          return
        }
        chatId = frame.chatId
        void hub.connect(client, chatId, frame.genui, frame.client, frame.surface).catch((error: unknown) => {
          client.send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
          socket.close(1011, 'Could not open chat')
        })
        return
      }
      if (!chatId) {
        client.send({ type: 'error', message: 'Send the hello frame first.' })
        return
      }
      hub.handle(client, frame, chatId)
    })
    socket.on('close', () => {
      if (ownerEntry) ownerSockets.delete(ownerEntry)
      if (check) clearInterval(check)
      hub.disconnect(client)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  boundPort = typeof address === 'object' && address ? address.port : options.port
  // `0.0.0.0` is what you bind, not what you open: it names no machine, so a URL
  // built from it opens nothing on any device — the phone on the same tailnet
  // included, which is what "I set it to 0.0.0.0 and cannot reach it" turns out
  // to be. Bound to every interface, the URL printed (and opened by `milo web`)
  // is loopback, and the names the machine actually answers on are listed with it.

  return {
    server,
    get token() { return currentToken },
    get url() { return buildUrl(currentToken) },
    get urls() { return buildUrls(currentToken) },
    deliver: (chatId, message) => hub.deliver(chatId, message),
    showNotice: (chatId, message) => hub.showNotice(chatId, message),
    routinesChanged: () => hub.routinesChanged(),
    crewChanged: () => hub.crewChanged(),
    triggersChanged: () => hub.triggersChanged(),
    stop: () => new Promise<void>((resolve, reject) => {
      settings.stopUpdateAutoCheck()
      hub.close()
      // A page left open holds a keep-alive connection and a websocket, and
      // `server.close()` only calls back once every connection has ended — so the
      // daemon's shutdown would hang there while a browser is watching. Cut them.
      for (const client of webSocketServer.clients) client.terminate()
      for (const client of extensionWsServer.clients) client.terminate()
      webSocketServer.close()
      extensionWsServer.close()
      server.closeAllConnections()
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

/**
 * The headers a panel artifact is served with. The CSP sandbox is the security
 * one: a direct hit on `/panel/<id>` — an SVG opened in its own tab — otherwise
 * runs on the app's own origin, where a script inside it could reach the app. The
 * allowances mirror the page iframe, so the panel's HTML and PDF still work.
 */
export function panelHeaders(mimeType: string, size: number): Record<string, string> {
  return {
    'content-type': mimeType,
    'content-length': String(size),
    'content-disposition': 'inline',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
  }
}

async function handleHttp(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  settings: WebSettings,
  hub: WebHub,
  claims: ClaimLimiter,
  panelTickets: PanelTickets,
  onWebhook?: WebhookHandler,
): Promise<void> {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  // Redeeming a pairing code: the one route with no token behind it, because the
  // app is here to get its first one. The code is what it spends instead — six
  // digits from `milo pair`, good for two minutes, single use, and only an address
  // that can reach this port may try, with the tries capped per address. Anything
  // else is behind `authorized()`.
  if (url.pathname === '/pair/claim') {
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST.' })
    if (isOpaqueOrigin(request)) return json(response, 403, { error: 'Forbidden.' })
    const contentType = request.headers['content-type']?.toLowerCase() ?? ''
    if (!contentType.includes('application/json')) return json(response, 415, { error: 'Expected application/json.' })
    if (!claims.allow(request.socket.remoteAddress ?? 'unknown')) {
      return json(response, 429, { error: 'Too many pairing attempts. Wait a minute and try again.' })
    }
    let body: Record<string, unknown>
    try {
      body = await readBody(request)
    } catch {
      return json(response, 400, { error: 'Expected a JSON object.' })
    }
    if (!redeemPairing(String(body.code ?? '').trim())) {
      return json(response, 401, { error: 'That pairing code is wrong, used, or expired.' })
    }
    const { device, token: deviceToken } = addDevice({
      name: String(body.name ?? '').trim() || 'Paired device',
      platform: String(body.platform ?? '').trim() || 'unknown',
    })
    return json(response, 200, {
      deviceId: device.id,
      token: deviceToken,
      name: device.name,
      protocolVersion: PROTOCOL_VERSION,
    })
  }
  if (url.pathname === '/upload') {
    if (isOpaqueOrigin(request) || !authorized(request, token, url.searchParams.get('t'))) return json(response, 401, { error: 'Unauthorized.' })
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST.' })
    try {
      const name = decodeURIComponent(String(request.headers['x-file-name'] ?? 'attachment'))
      const mimeType = String(request.headers['content-type'] ?? 'application/octet-stream')
      const data = await readRawBody(request)
      if (data.length === 0) throw new Error('The selected file is empty.')
      return json(response, 200, { uploadId: hub.stageUpload({ name, mimeType, data }) })
    } catch (error) {
      return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (url.pathname.startsWith('/api/tool-preview/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(response, 405, { error: 'Use GET.' })
    }
    const principal = resolvePrincipal(request, token, null)
    if (isOpaqueOrigin(request) || !principal) {
      response.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ error: 'Unauthorized.' }))
      return
    }
    const id = decodeURIComponent(url.pathname.slice('/api/tool-preview/'.length))
    const looked = hub.previews.get(id, {
      principal,
      callId: url.searchParams.get('callId'),
      sessionId: url.searchParams.get('sessionId'),
      canAccessSession: (sessionId) => hub.canAccessSession(sessionId),
    })
    if (!looked.ok) {
      response.writeHead(looked.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ error: looked.reason }))
      return
    }
    response.writeHead(200, {
      'content-type': looked.entry.mimeType,
      'content-length': String(looked.entry.bytes.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    response.end(looked.entry.bytes)
    return
  }
  if (url.pathname.startsWith('/api/hooks/')) {
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST.' })
    const rawId = url.pathname.slice('/api/hooks/'.length)
    if (!rawId || rawId.includes('/')) return json(response, 404, { error: 'Not found.' })
    let triggerId: string
    try {
      triggerId = decodeURIComponent(rawId)
    } catch {
      return json(response, 400, { error: 'Invalid trigger id.' })
    }
    if (!onWebhook) return json(response, 503, { error: 'Triggers are not running.' })
    const authHeader = request.headers.authorization
    const secretHeader = request.headers['x-milo-hook-secret']
    const presentedSecret = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : typeof secretHeader === 'string'
        ? secretHeader.trim()
        : Array.isArray(secretHeader) && typeof secretHeader[0] === 'string'
          ? secretHeader[0].trim()
          : ''
    if (!presentedSecret) return json(response, 401, { error: 'Unauthorized.' })
    let body: unknown
    try {
      body = await readWebhookBody(request)
    } catch (error) {
      const msg = errorMessage(error)
      return json(response, /exceeds 1 MiB/i.test(msg) ? 413 : 400, { error: msg })
    }
    const outcome = await onWebhook(triggerId, presentedSecret, body, request.headers)
    if (!outcome.ok) return json(response, outcome.status, { error: outcome.error })
    return json(response, 202, {
      accepted: outcome.accepted,
      duplicate: outcome.duplicate,
      ...('runId' in outcome ? { runId: outcome.runId } : {}),
    })
  }
  if (url.pathname.startsWith('/api/')) {
    const principal = resolvePrincipal(request, token, url.searchParams.get('t'))
    if (isOpaqueOrigin(request) || !principal) return json(response, 401, { error: 'Unauthorized.' })
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST.' })
    try {
      const body = await readBody(request)
      const action = url.pathname.slice('/api/'.length)
      if (action === 'panel-ticket') {
        const id = typeof body.id === 'string' ? body.id : ''
        const known = id ? hub.attachment(id) : undefined
        if (!known) return json(response, 404, { error: 'Not found.' })
        return json(response, 200, { ticket: panelTickets.issue(id) })
      }
      const result = await settings.handle(action, body, { principal })
      return json(response, 200, result)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return json(response, apiErrorStatus(message), { error: message })
    }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'Method not allowed.' })

  // A file delivered into a chat. Only an id the hub has registered is served —
  // never a path the browser names — which is what keeps this from being a way to
  // read any file on the machine. The token comes from the URL here because an
  // `<img>` sends no header; the page is already inside the same origin.
  if (url.pathname.startsWith('/attachment/')) {
    if (!authorized(request, token, url.searchParams.get('t'))) return json(response, 401, { error: 'Unauthorized.' })
    const known = hub.attachment(url.pathname.slice('/attachment/'.length))
    const stats = known ? statSync(known.path, { throwIfNoEntry: false }) : undefined
    if (!known || !stats?.isFile()) return json(response, 404, { error: 'Not found.' })
    const baseHeaders = {
      'content-type': known.mimeType,
      // Media previews show inline in the chat; anything else downloads, under
      // the name it was delivered with.
      'content-disposition': `${isInlineMedia(known.mimeType) ? 'inline' : 'attachment'}; filename="${headerName(known.name)}"`,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    }
    const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : null
    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, stats.size)
      if (!parsed.ok) {
        if (parsed.unsatisfiable) {
          response.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${stats.size}` })
          response.end()
          return
        }
      } else {
        response.writeHead(206, {
          ...baseHeaders,
          'content-length': String(parsed.end - parsed.start + 1),
          'content-range': `bytes ${parsed.start}-${parsed.end}/${stats.size}`,
        })
        if (request.method === 'HEAD') {
          response.end()
          return
        }
        streamFile(known.path, response, { start: parsed.start, end: parsed.end })
        return
      }
    }
    response.writeHead(200, {
      ...baseHeaders,
      'content-length': String(stats.size),
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    streamFile(known.path, response)
    return
  }

  // A panel artifact drawn inline. The same files the chat serves, but rendered
  // rather than downloaded: a canvas and a PDF are framed by the page, an image
  // is shown — so the disposition is always inline here. Web frames load via an
  // artifact-scoped ticket (`?p=`) so the bearer token stays out of iframe URLs.
  if (url.pathname.startsWith('/panel/')) {
    const id = url.pathname.slice('/panel/'.length)
    const allowed = authorized(request, token, url.searchParams.get('t')) || panelTickets.allows(url.searchParams.get('p'), id)
    if (!allowed) return json(response, 401, { error: 'Unauthorized.' })
    const known = hub.attachment(id)
    const stats = known ? statSync(known.path, { throwIfNoEntry: false }) : undefined
    if (!known || !stats?.isFile()) return json(response, 404, { error: 'Not found.' })
    response.writeHead(200, panelHeaders(known.mimeType, stats.size))
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    streamFile(known.path, response)
    return
  }

  // The live browser, as an MJPEG stream the panel draws in an <img>. Raw JPEG
  // rather than base64 over the socket: the bytes are the expensive part, and
  // this is the cheap way to carry them. Nothing beyond the headers is written
  // until the screencast has actually started, so a failure here can still be
  // reported as JSON rather than into an open stream.
  if (url.pathname === '/browser/frames') {
    if (!authorized(request, token, url.searchParams.get('t'))) return json(response, 401, { error: 'Unauthorized.' })
    const boundary = 'milo-browser-frame'
    let streaming = false
    let off: (() => void) | null = null
    try {
      off = await hub.watchBrowser((frame) => {
        if (!streaming || response.writableEnded || response.writableNeedDrain) return
        response.write(`--${boundary}\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.length}\r\n\r\n`)
        response.write(frame)
        response.write('\r\n')
      }, url.searchParams.get('profile') ?? undefined)
    } catch (error) {
      return json(response, 409, { error: error instanceof Error ? error.message : String(error) })
    }
    // The page can have gone while the screencast was starting. Nothing else
    // will unhook the watcher, so this is where it is let go.
    if (request.destroyed || response.writableEnded) {
      off()
      return
    }
    response.writeHead(200, {
      'content-type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'cache-control': 'no-store',
      connection: 'close',
    })
    streaming = true
    const stop = (): void => off?.()
    request.on('close', stop)
    response.on('close', stop)
    return
  }

  const root = webRootDir()
  if (!root) {
    return json(response, 503, { error: 'Web UI is not built. Run `npm run build:web`.' })
  }
  // The manifest is assembled per request so the token can ride in `start_url`.
  // An installed app opens at that URL, and on an iPhone nothing else carries a
  // token to it — the shortcut has storage of its own, separate from Safari's.
  // Only a request that already holds the token is told it; anyone else gets the
  // manifest without one.
  if (url.pathname === FIREFOX_INSTALL_PATH) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(response, 405, { error: 'Use GET.' })
    }
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      return json(response, 403, { error: 'Forbidden.' })
    }
    const xpiPath = path.join(findInstallRoot(), 'extension', FIREFOX_XPI_NAME)
    const stats = statSync(xpiPath, { throwIfNoEntry: false })
    if (!stats?.isFile()) return json(response, 404, { error: 'Signed Firefox extension not found.' })
    response.writeHead(200, {
      'Content-Type': 'application/x-xpinstall',
      'Content-Disposition': `inline; filename="${FIREFOX_XPI_NAME}"`,
      'Content-Length': stats.size,
      'Cache-Control': 'no-store',
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    response.end(readFileSync(xpiPath))
    return
  }
  if (url.pathname === '/manifest.webmanifest') {
    const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8')) as Record<string, unknown>
    const credential = suppliedToken(request, url.searchParams.get('t'))
    const named = authorized(request, token, url.searchParams.get('t'))
      ? { ...manifest, start_url: `/?t=${encodeURIComponent(credential)}` }
      : manifest
    response.writeHead(200, {
      'content-type': 'application/manifest+json; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    response.end(JSON.stringify(named))
    return
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(url.pathname)
  } catch {
    return json(response, 400, { error: 'Invalid path.' })
  }
  const candidate = path.resolve(root, `.${decodedPath}`)
  const inside = candidate === root || candidate.startsWith(root + path.sep)
  const file = inside && existsSync(candidate) && statSync(candidate).isFile()
    ? candidate
    : path.join(root, 'index.html')
  if (!existsSync(file)) return json(response, 404, { error: 'Not found.' })
  const page = path.basename(file) === 'index.html'
  // The page passes the token on to the manifest link, so the manifest a phone
  // reads as it installs points the shortcut back at the address that holds it.
  const html = page && authorized(request, token, url.searchParams.get('t'))
    ? readFileSync(file, 'utf8').replace(
      'href="/manifest.webmanifest"',
      `href="/manifest.webmanifest?t=${encodeURIComponent(suppliedToken(request, url.searchParams.get('t')))}"`,
    )
    : null
  response.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    // Revalidated rather than cached: the page carries how the app starts, and a
    // cached copy left an installed home screen opening on the old rules.
    'cache-control': page ? 'no-cache' : 'public, max-age=3600',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob: https://www.google.com https://*.gstatic.com; style-src 'self' 'unsafe-inline'; script-src 'self'",
  })
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  if (html !== null) {
    response.end(html)
    return
  }
  streamFile(file, response)
}

function isInlineMedia(mimeType: string): boolean {
  return isImage(mimeType) || isVideo(mimeType) || isAudio(mimeType)
}

function parseByteRange(
  header: string,
  size: number,
): { ok: true; start: number; end: number } | { ok: false; unsatisfiable: boolean } {
  if (!header.toLowerCase().startsWith('bytes=') || header.includes(',')) {
    return { ok: false, unsatisfiable: false }
  }
  const spec = header.slice(6).trim()
  const dash = spec.indexOf('-')
  if (dash === -1) return { ok: false, unsatisfiable: false }
  const left = spec.slice(0, dash).trim()
  const right = spec.slice(dash + 1).trim()
  if (left === '' && right === '') return { ok: false, unsatisfiable: false }
  if (size === 0) return { ok: false, unsatisfiable: true }
  if (left === '') {
    const suffix = Number(right)
    if (!Number.isInteger(suffix) || suffix < 0) return { ok: false, unsatisfiable: false }
    if (suffix === 0) return { ok: false, unsatisfiable: true }
    return { ok: true, start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(left)
  if (!Number.isInteger(start) || start < 0) return { ok: false, unsatisfiable: false }
  if (start >= size) return { ok: false, unsatisfiable: true }
  const end = right === '' ? size - 1 : Number(right)
  if (!Number.isInteger(end) || end < 0) return { ok: false, unsatisfiable: false }
  if (end < start) return { ok: false, unsatisfiable: true }
  return { ok: true, start, end: Math.min(end, size - 1) }
}

function streamFile(filePath: string, response: ServerResponse, range?: { start: number; end: number }): void {
  const source = range ? createReadStream(filePath, range) : createReadStream(filePath)
  pipeline(source, response, (error) => {
    if (!error) return
    const code = (error as { code?: string }).code
    if (code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE') return
    logWarn(`web stream error for ${filePath}: ${errorMessage(error)}`)
  })
}

function isOpaqueOrigin(request: IncomingMessage): boolean {
  return request.headers.origin?.trim().toLowerCase() === 'null'
}

/** Accepts IPv4 and IPv6 loopback addresses only (including IPv4-mapped loopback). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1'
}

/** Allows WebExtension origins explicitly while rejecting foreign web page and opaque origins. */
export function isAllowedExtensionOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin?.trim().toLowerCase()
  // Non-browser clients (such as tests) omit Origin; browser upgrades always send one.
  if (!origin) return true
  return origin.startsWith('moz-extension://') || origin.startsWith('chrome-extension://')
}

/** A filename safe in a header: a quote or a control character would break it. */
function headerName(name: string): string {
  let safe = ''
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0
    safe += char === '"' || char === '\\' || code < 32 ? '_' : char
  }
  return safe
}

/**
 * The whole of the authorization: holding a token is being the owner. It rides a
 * header where one is sent and the URL query where it is not — an `<img>` and a
 * WebSocket cannot set a header — and nothing else gates a request. A `Bearer`
 * token is immune to a cross-site request on its own: another origin cannot read
 * this one's token, so it cannot send it.
 *
 * Two kinds of token open it: the install's own, and one minted for a paired device
 * (such as the iPhone app, which shares the same surfaces including settings and
 * can be revoked independently via `milo devices`).
 */
function resolvePrincipal(request: IncomingMessage, token: string, queryToken?: string | null): string | null {
  const supplied = suppliedToken(request, queryToken)
  if (!supplied) return null
  if (matches(supplied, token)) return 'owner'
  const device = deviceForToken(supplied)
  return device ? `device:${device.id}` : null
}

function authorized(request: IncomingMessage, token: string, queryToken?: string | null): boolean {
  return resolvePrincipal(request, token, queryToken) !== null
}

function suppliedToken(request: IncomingMessage, queryToken?: string | null): string {
  const header = request.headers.authorization
  return header?.startsWith('Bearer ')
    ? header.slice(7)
    : queryToken ?? ''
}

/** Constant-time: a length difference is not a match, and neither is a differing byte. */
function matches(supplied: string, token: string): boolean {
  const left = Buffer.from(token)
  const right = Buffer.from(supplied)
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * A bind failure said in terms of what to change. The errno is a code, and this
 * line is the only place a person learns the surface is not up and why — so the
 * three that actually happen are spelled out rather than handed over raw.
 */
export function bindProblem(error: unknown, host: string, port: number): string {
  const code = (error as { code?: string } | null)?.code
  if (code === 'EADDRINUSE') return `port ${port} is already in use — another process holds it`
  if (code === 'EADDRNOTAVAIL') return `${host} is not an address of this machine`
  if (code === 'EACCES') return `port ${port} needs privileges this process does not have`
  return errorMessage(error)
}

/** Binding here means "every interface", so the name it answers to is not fixed. */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', ''])

/** Whether the bind is every interface, in which case no single name opens it. */
export function isWildcardHost(host: string): boolean {
  return WILDCARD_HOSTS.has(host.trim().toLowerCase())
}

/**
 * What a boot log owes about where the page is, beyond the URL itself.
 *
 * A fixed bind names itself, so the URL is the whole answer. Bound to every
 * interface there is no such name — and `0.0.0.0`, the address that was bound, is
 * not one any other device opens. That is the silent trap: the URL looks right,
 * the daemon is up, and the phone on the same tailnet reaches nothing. So the
 * names it answers on are printed, and `0.0.0.0` is called what it is.
 */
export function webReachLines(host: string, urls: string[]): string[] {
  if (!isWildcardHost(host)) return []
  return [
    '! bound to every interface — 0.0.0.0 is not a name another device opens. Reachable at:',
    ...urls.map((url) => `           ${hyperlink(url)}`),
  ]
}

/**
 * The addresses this machine answers on, loopback aside. A tailnet or LAN address
 * is what another device opens; typed on the machine itself, any of them works,
 * which is why the list is offered rather than one host picked for the reader.
 */
export function reachableHosts(): string[] {
  const hosts: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) hosts.push(entry.address)
    }
  }
  return hosts
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY) throw new Error('Request body exceeds 1 MiB.')
    chunks.push(buffer)
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object.')
  return parsed as Record<string, unknown>
}

async function readWebhookBody(request: IncomingMessage): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY) throw new Error('Request body exceeds 1 MiB.')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new Error('Expected valid JSON.')
  }
}

/**
 * Reads a raw body up to a ceiling, refused rather than buffered whole: an
 * unbounded body is how one request takes the process's memory with it.
 */
export async function readRawBody(request: IncomingMessage, limit: number = MAX_UPLOAD): Promise<Buffer> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      request.destroy()
      throw new Error(`That file is larger than ${Math.floor(limit / (1024 * 1024))} MB.`)
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function apiErrorStatus(message: string): number {
  if (/is not available\.?$/i.test(message)) return 503
  if (/has that id\.?$|not found\.?$|no bot has that id|no trigger has that id|no delegated work/i.test(message)) return 404
  if (/already working|still working|not working|current run|currently running|already running|in progress|not accepting guidance|cannot be (paused|resumed|edited)|already finished/i.test(message)) return 409
  if (/^could not read /i.test(message)) return 500
  return 400
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}
