/**
 * Shared JSON wire protocol between Milo's local WebSocket bridge and the
 * opt-in browser WebExtension that lends a single signed-in tab.
 *
 * One definition of the message shapes so the server bridge and tests agree on
 * validation, limits, and method names.
 */

export const BROWSER_EXT_PROTOCOL_VERSION = 1

/** Room for a viewport PNG screenshot over the extension socket. */
export const EXTENSION_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024

export const EXTENSION_MAX_URL_LENGTH = 8_192
export const EXTENSION_MAX_TITLE_LENGTH = 1_024
export const EXTENSION_MAX_REASON_LENGTH = 512

export type ExtensionBrowser = 'firefox' | 'chromium'

/** Last browser extension seen on a valid `hello`, persisted across restarts. */
export interface ExtensionLastSeen {
  browser: ExtensionBrowser
  extensionVersion?: string
}

/**
 * Sanitized view of the bridge for settings surfaces: never exposes tab titles,
 * full URLs, query strings, or internal tab IDs.
 */
export type ExtensionStatus =
  | { state: 'disconnected' }
  | { state: 'connected'; browser: ExtensionBrowser; extensionVersion?: string }
  | { state: 'lent'; browser: ExtensionBrowser; host: string; extensionVersion?: string }

export function isExtensionVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}(?:\.\d{1,5}){0,3}$/.test(value)
}

export function extensionBrowserLabel(browser: ExtensionBrowser): string {
  return browser === 'firefox' ? 'Firefox' : 'Chromium'
}

export function extensionStatusLabel(status?: ExtensionStatus): string | null {
  if (!status) return null
  if (status.state === 'lent') return `Active · ${status.host}`
  if (status.state === 'connected') return `Connected · ${extensionBrowserLabel(status.browser)}`
  return 'Disconnected'
}

export type ExtensionMethod = 'navigate' | 'snapshot' | 'text' | 'screenshot' | 'act'

export type ExtensionToServerMessage =
  | { type: 'hello'; version: number; browser: ExtensionBrowser; extensionVersion?: string; autoAttach?: boolean }
  | { type: 'lend'; tabId: number; url: string; title: string }
  | { type: 'release'; tabId: number; reason: string }
  | { type: 'tab_updated'; tabId: number; url: string; title: string }
  | { type: 'response'; id: string; ok: true; result: unknown }
  | { type: 'response'; id: string; ok: false; error: string }

export type ServerToExtensionMessage =
  | { type: 'welcome'; version: number; sessionActive: boolean }
  | { type: 'request'; id: string; method: ExtensionMethod; params: Record<string, unknown> }
  | { type: 'revoked'; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength
}

/** Only http and https tabs may be lent or navigated to through the extension. */
export function isAllowedExtensionUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** Parses and validates a decoded JSON value sent by the browser extension. */
export function parseExtensionMessage(raw: unknown): ExtensionToServerMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null

  switch (raw.type) {
    case 'hello': {
      if (typeof raw.version !== 'number' || !Number.isInteger(raw.version)) return null
      if (raw.browser !== 'firefox' && raw.browser !== 'chromium') return null
      const extensionVersion = raw.extensionVersion
      if (extensionVersion !== undefined && !isExtensionVersion(extensionVersion)) return null
      const autoAttach = raw.autoAttach
      if (autoAttach !== undefined && typeof autoAttach !== 'boolean') return null
      return { type: 'hello', version: raw.version, browser: raw.browser, extensionVersion, autoAttach }
    }
    case 'lend': {
      if (!isTabId(raw.tabId)) return null
      if (!isBoundedString(raw.url, EXTENSION_MAX_URL_LENGTH)) return null
      if (!isBoundedString(raw.title, EXTENSION_MAX_TITLE_LENGTH)) return null
      return { type: 'lend', tabId: raw.tabId, url: raw.url, title: raw.title }
    }
    case 'release': {
      if (!isTabId(raw.tabId)) return null
      const reason = typeof raw.reason === 'string'
        ? raw.reason.slice(0, EXTENSION_MAX_REASON_LENGTH)
        : 'stopped'
      return { type: 'release', tabId: raw.tabId, reason }
    }
    case 'tab_updated': {
      if (!isTabId(raw.tabId)) return null
      if (!isBoundedString(raw.url, EXTENSION_MAX_URL_LENGTH)) return null
      if (!isBoundedString(raw.title, EXTENSION_MAX_TITLE_LENGTH)) return null
      return { type: 'tab_updated', tabId: raw.tabId, url: raw.url, title: raw.title }
    }
    case 'response': {
      if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 128) return null
      if (typeof raw.ok !== 'boolean') return null
      if (raw.ok) {
        return { type: 'response', id: raw.id, ok: true, result: raw.result }
      }
      if (typeof raw.error !== 'string') return null
      return { type: 'response', id: raw.id, ok: false, error: raw.error.slice(0, 4_096) }
    }
    default:
      return null
  }
}
