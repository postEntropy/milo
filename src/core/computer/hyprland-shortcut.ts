import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { errorMessage } from '../../util/errors.js'
import { logDebug } from '../../util/log.js'
import type { ComputerActionOutcome, DiscoveredWindow, WindowBounds } from './types.js'

const execFileAsync = promisify(execFile)

const DISPATCH_TIMEOUT_MS = 2000
const DISPATCH_MAX_BUFFER = 64 * 1024
const QUERY_MAX_BUFFER = 1024 * 1024
const FOCUS_POLL_TIMEOUT_MS = 400
const FOCUS_POLL_INTERVAL_MS = 50
const FOCUS_SETTLE_DELAY_MS = 50

const PRE_SEND_SPAWN_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR'])
const PRE_SEND_HYPRCTL_RE =
  /\b(?:couldn't connect to|hyprland_instance_signature not set|invalid dispatcher|expected a dispatcher|unknown request|window not found|no such window|invalid window|invalid address)\b|send_shortcut:[^\n]*(?:invalid|unknown|missing|bad)/i

function isPreSendHyprctlFailure(error: unknown, stdout: string, stderr: string): boolean {
  const errObj =
    error && typeof error === 'object'
      ? (error as { name?: unknown; code?: unknown; killed?: unknown; signal?: unknown })
      : null
  if (
    errObj?.name === 'AbortError' ||
    errObj?.code === 'ABORT_ERR' ||
    errObj?.code === 'ETIMEDOUT' ||
    errObj?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    errObj?.killed === true ||
    (typeof errObj?.signal === 'string' && errObj.signal.length > 0)
  ) {
    return false
  }
  if (typeof errObj?.code === 'string' && PRE_SEND_SPAWN_CODES.has(errObj.code)) {
    return true
  }
  const combined = `${stdout}\n${stderr}`.trim()
  return combined.length > 0 && PRE_SEND_HYPRCTL_RE.test(combined)
}

export type HyprlandWorkspaceInfo = {
  activeWorkspaceId: number | null
  windowWorkspaceId: number | null
  focused: boolean
  differentWorkspace: boolean
  monitorId?: number | null
  monitorBounds?: WindowBounds
  windowBounds?: WindowBounds
}

export type HyprlandWorkspaceInspector = (
  window: DiscoveredWindow,
  signal?: AbortSignal,
) => Promise<HyprlandWorkspaceInfo | null>

export type HyprlandWindowFocuser = (
  window: DiscoveredWindow,
  signal?: AbortSignal,
) => Promise<{ ok: true; alreadyFocused?: boolean } | { ok: false; error: string }>

export type HyprlandShortcutSender = (
  window: DiscoveredWindow,
  key: string,
  modifiers: string[] | undefined,
  signal?: AbortSignal,
) => Promise<{ ok: true; outcome: ComputerActionOutcome } | { ok: false; error: string }>

const MODIFIER_MAP: Record<string, string> = {
  ctrl: 'CTRL',
  control: 'CTRL',
  shift: 'SHIFT',
  alt: 'ALT',
  option: 'ALT',
  super: 'SUPER',
  meta: 'SUPER',
  cmd: 'SUPER',
  command: 'SUPER',
  win: 'SUPER',
}

const KEY_ALIASES: Record<string, string> = {
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  space: 'space',
  ' ': 'space',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  page_up: 'Prior',
  pgup: 'Prior',
  pagedown: 'Next',
  page_down: 'Next',
  pgdn: 'Next',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  '.': 'period',
  ',': 'comma',
  '/': 'slash',
  '\\': 'backslash',
  '-': 'minus',
  '=': 'equal',
  ';': 'semicolon',
  "'": 'apostrophe',
  '[': 'bracketleft',
  ']': 'bracketright',
  '`': 'grave',
}

function normalizeHyprlandKey(raw: string): { ok: true; key: string } | { ok: false; error: string } {
  if (!raw) return { ok: false, error: 'Shortcut key is empty.' }
  const alias = KEY_ALIASES[raw.toLowerCase()]
  if (alias) return { ok: true, key: alias }
  if (/^f([1-9]|1[0-2])$/i.test(raw)) {
    return { ok: true, key: raw.toUpperCase() }
  }
  if (/^[A-Za-z0-9]$/.test(raw)) {
    return { ok: true, key: raw.toLowerCase() }
  }
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(raw)) {
    return { ok: true, key: raw }
  }
  return { ok: false, error: `Unsupported Hyprland shortcut key: ${raw}` }
}

/**
 * Validates and converts a decimal windowId into a Hyprland hexadecimal address.
 */
export function formatHyprlandWindowAddress(
  windowId: string,
): { ok: true; hexAddress: string } | { ok: false; error: string } {
  if (!/^\d+$/.test(windowId)) {
    return { ok: false, error: `Cannot map windowId "${windowId}" to a Hyprland address.` }
  }
  return { ok: true, hexAddress: `0x${BigInt(windowId).toString(16)}` }
}

/**
 * Validates and builds Hyprland focus dispatch arguments (Lua syntax for 0.57+ and classic fallback).
 */
export function formatHyprlandFocusArgs(
  windowId: string,
): { ok: true; hexAddress: string; luaArg: string; classicArgs: [string, string] } | { ok: false; error: string } {
  const addr = formatHyprlandWindowAddress(windowId)
  if (!addr.ok) return addr
  return {
    ok: true,
    hexAddress: addr.hexAddress,
    luaArg: `hl.dsp.focus({ window = "address:${addr.hexAddress}" })`,
    classicArgs: ['focuswindow', `address:${addr.hexAddress}`],
  }
}

/**
 * Validates and builds the Lua `hl.dsp.send_shortcut(...)` argument string for a bound Hyprland window.
 */
export function formatHyprlandShortcutArgs(
  windowId: string,
  key: string,
  modifiers?: string[],
): { ok: true; luaArg: string; label: string } | { ok: false; error: string } {
  const addr = formatHyprlandWindowAddress(windowId)
  if (!addr.ok) return addr
  const keyRes = normalizeHyprlandKey(key)
  if (!keyRes.ok) return keyRes

  const mods: string[] = []
  for (const mod of modifiers ?? []) {
    const mapped = MODIFIER_MAP[mod.trim().toLowerCase()]
    if (!mapped) {
      return { ok: false, error: `Unsupported Hyprland modifier: ${mod}` }
    }
    if (!mods.includes(mapped)) mods.push(mapped)
  }

  const modsStr = mods.join(' ')
  const luaArg = `hl.dsp.send_shortcut({ mods = "${modsStr}", key = "${keyRes.key}", window = "address:${addr.hexAddress}" })`
  const label = [...mods, keyRes.key].join('+')
  return { ok: true, luaArg, label }
}

export function isHyprlandShortcutFallbackAvailable(): boolean {
  return process.platform === 'linux' && Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE)
}

function parseNumericId(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

async function queryHyprlandJson(args: string[], signal?: AbortSignal): Promise<unknown> {
  const { stdout } = await execFileAsync('hyprctl', args, {
    timeout: DISPATCH_TIMEOUT_MS,
    maxBuffer: QUERY_MAX_BUFFER,
    signal,
  })
  return JSON.parse(stdout)
}

function matchesHyprlandWindow(value: unknown, targetAddress: string, pid: number): boolean {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { address?: unknown; pid?: unknown }
  return (
    typeof candidate.address === 'string' &&
    candidate.address.toLowerCase() === targetAddress &&
    candidate.pid === pid
  )
}

function isHyprctlOk(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.trim()
  return stdout.trim().startsWith('ok') && !/^(error|warning):/im.test(combined)
}

/**
 * Inspects the active Hyprland workspace, focused window, and the target window's workspace.
 * Returns `null` when Hyprland IPC is unavailable or any query/parse fails.
 */
export const inspectHyprlandWindowWorkspace: HyprlandWorkspaceInspector = async (window, signal) => {
  if (!isHyprlandShortcutFallbackAvailable()) return null
  const addr = formatHyprlandWindowAddress(window.windowId)
  if (!addr.ok) return null
  const targetAddr = addr.hexAddress.toLowerCase()

  try {
    const [activeWorkspaceRaw, activeWindowRaw, clientsRaw, monitorsRaw] = await Promise.all([
      queryHyprlandJson(['activeworkspace', '-j'], signal),
      queryHyprlandJson(['activewindow', '-j'], signal),
      queryHyprlandJson(['clients', '-j'], signal),
      queryHyprlandJson(['monitors', '-j'], signal),
    ])
    const activeWorkspace =
      activeWorkspaceRaw && typeof activeWorkspaceRaw === 'object'
        ? (activeWorkspaceRaw as { id?: unknown })
        : null
    const clients = Array.isArray(clientsRaw) ? clientsRaw : []
    const monitors = Array.isArray(monitorsRaw) ? monitorsRaw : []
    const matchedClient = clients.find(
      (entry): entry is {
        address?: unknown
        workspace?: { id?: unknown }
        monitor?: unknown
        at?: unknown
        size?: unknown
      } =>
        matchesHyprlandWindow(entry, targetAddr, window.pid),
    )

    const activeWorkspaceId = parseNumericId(activeWorkspace?.id)
    const windowWorkspaceId = parseNumericId(matchedClient?.workspace?.id)
    const monitorId = parseNumericId(matchedClient?.monitor)
    const matchedMonitor =
      monitorId !== null
        ? monitors.find(
            (entry): entry is { id?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown; scale?: unknown; transform?: unknown } =>
              Boolean(entry && typeof entry === 'object') &&
              parseNumericId((entry as { id?: unknown }).id) === monitorId,
          )
        : undefined
    const monX = parseNumericId(matchedMonitor?.x)
    const monY = parseNumericId(matchedMonitor?.y)
    const monW = parseNumericId(matchedMonitor?.width)
    const monH = parseNumericId(matchedMonitor?.height)
    const monScale = parseNumericId(matchedMonitor?.scale)
    const monTransform = parseNumericId(matchedMonitor?.transform)
    const validMonitorMeta =
      monScale !== null &&
      monScale > 0 &&
      monTransform !== null &&
      Number.isInteger(monTransform) &&
      monTransform >= 0 &&
      monTransform <= 7
    const swapped = validMonitorMeta && monTransform % 2 === 1
    const logicalMonW =
      validMonitorMeta && monW !== null && monH !== null ? Math.round((swapped ? monH : monW) / monScale) : null
    const logicalMonH =
      validMonitorMeta && monW !== null && monH !== null ? Math.round((swapped ? monW : monH) / monScale) : null
    const monitorBounds: WindowBounds | undefined =
      monX !== null && monY !== null && logicalMonW !== null && logicalMonH !== null && logicalMonW > 0 && logicalMonH > 0
        ? { x: monX, y: monY, width: logicalMonW, height: logicalMonH }
        : undefined
    const at = Array.isArray(matchedClient?.at) ? matchedClient.at : null
    const size = Array.isArray(matchedClient?.size) ? matchedClient.size : null
    const x = at ? parseNumericId(at[0]) : null
    const y = at ? parseNumericId(at[1]) : null
    const width = size ? parseNumericId(size[0]) : null
    const height = size ? parseNumericId(size[1]) : null
    const windowBounds: WindowBounds | undefined =
      x !== null && y !== null && width !== null && height !== null && width > 0 && height > 0
        ? { x, y, width, height }
        : undefined
    const focused = matchesHyprlandWindow(activeWindowRaw, targetAddr, window.pid)
    const differentWorkspace =
      activeWorkspaceId !== null && windowWorkspaceId !== null && activeWorkspaceId !== windowWorkspaceId

    return {
      activeWorkspaceId,
      windowWorkspaceId,
      focused,
      differentWorkspace,
      monitorId,
      ...(monitorBounds ? { monitorBounds } : {}),
      ...(windowBounds ? { windowBounds } : {}),
    }
  } catch (error) {
    logDebug(`computer: hyprland workspace inspection failed: ${errorMessage(error)}`)
    return null
  }
}

/**
 * Focuses the authorized Hyprland window (switching workspaces if needed) before foreground input.
 */
export const focusHyprlandWindow: HyprlandWindowFocuser = async (window, signal) => {
  if (!isHyprlandShortcutFallbackAvailable()) {
    return { ok: false, error: 'Hyprland IPC is not available in this session.' }
  }
  const formatted = formatHyprlandFocusArgs(window.windowId)
  if (!formatted.ok) return formatted
  const targetAddr = formatted.hexAddress.toLowerCase()

  if (signal?.aborted) {
    return { ok: false, error: 'Hyprland focus was aborted.' }
  }
  try {
    const activeWindowRaw = await queryHyprlandJson(['activewindow', '-j'], signal)
    if (matchesHyprlandWindow(activeWindowRaw, targetAddr, window.pid)) {
      return { ok: true, alreadyFocused: true }
    }
  } catch {
    if (signal?.aborted) {
      return { ok: false, error: 'Hyprland focus was aborted.' }
    }
    // Continue to dispatch when pre-check fails.
  }

  let dispatched = false
  let lastError = 'hyprctl focus dispatch failed.'
  try {
    const { stdout, stderr } = await execFileAsync('hyprctl', ['dispatch', formatted.luaArg], {
      timeout: DISPATCH_TIMEOUT_MS,
      maxBuffer: DISPATCH_MAX_BUFFER,
      signal,
    })
    if (isHyprctlOk(stdout, stderr)) {
      dispatched = true
    } else {
      lastError = `hyprctl lua focus failed: ${`${stdout}\n${stderr}`.trim() || 'unexpected output'}`
    }
  } catch (error) {
    lastError = `hyprctl lua focus failed: ${errorMessage(error)}`
  }

  if (!dispatched) {
    if (signal?.aborted) {
      return { ok: false, error: 'Hyprland focus was aborted.' }
    }
    try {
      const { stdout, stderr } = await execFileAsync('hyprctl', ['dispatch', ...formatted.classicArgs], {
        timeout: DISPATCH_TIMEOUT_MS,
        maxBuffer: DISPATCH_MAX_BUFFER,
        signal,
      })
      if (isHyprctlOk(stdout, stderr)) {
        dispatched = true
      } else {
        return {
          ok: false,
          error: `hyprctl focuswindow failed: ${`${stdout}\n${stderr}`.trim() || 'unexpected output'}`,
        }
      }
    } catch (error) {
      return { ok: false, error: `${lastError}; fallback failed: ${errorMessage(error)}` }
    }
  }

  const deadline = Date.now() + FOCUS_POLL_TIMEOUT_MS
  while (Date.now() <= deadline) {
    if (signal?.aborted) {
      return { ok: false, error: 'Hyprland focus check was aborted.' }
    }
    try {
      const activeWindowRaw = await queryHyprlandJson(['activewindow', '-j'], signal)
      if (matchesHyprlandWindow(activeWindowRaw, targetAddr, window.pid)) {
        await delay(FOCUS_SETTLE_DELAY_MS, undefined, { signal })
        const settledWindow = await queryHyprlandJson(['activewindow', '-j'], signal)
        if (matchesHyprlandWindow(settledWindow, targetAddr, window.pid)) return { ok: true }
      }
    } catch {
      if (signal?.aborted) {
        return { ok: false, error: 'Hyprland focus check was aborted.' }
      }
      // Keep polling until deadline.
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    try {
      await delay(Math.min(FOCUS_POLL_INTERVAL_MS, remaining), undefined, { signal })
    } catch {
      return { ok: false, error: 'Hyprland focus check was aborted.' }
    }
  }

  return { ok: false, error: 'Hyprland did not focus the target window.' }
}

/**
 * Sends a keyboard shortcut directly to the authorized Hyprland window via `hl.dsp.send_shortcut`,
 * bypassing synthetic global keymap restrictions without changing the user's keyboard layout.
 */
export const sendHyprlandShortcut: HyprlandShortcutSender = async (window, key, modifiers, signal) => {
  if (!isHyprlandShortcutFallbackAvailable()) {
    return { ok: false, error: 'Hyprland IPC is not available in this session.' }
  }
  const formatted = formatHyprlandShortcutArgs(window.windowId, key, modifiers)
  if (!formatted.ok) return formatted

  if (signal?.aborted) return { ok: false, error: 'Hyprland shortcut was cancelled before dispatch.' }

  let failure: string
  let preSend = false
  try {
    const { stdout, stderr } = await execFileAsync('hyprctl', ['dispatch', formatted.luaArg], {
      timeout: DISPATCH_TIMEOUT_MS,
      maxBuffer: DISPATCH_MAX_BUFFER,
      signal,
    })
    if (isHyprctlOk(stdout, stderr)) {
      return {
        ok: true,
        outcome: {
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'hyprland_send_shortcut',
          summary: `Dispatched ${formatted.label} to "${window.title || window.appName}" via Hyprland send_shortcut.`,
          uncertain: true,
          hint: 'Hyprland accepted the shortcut dispatch, but app delivery was not confirmed. Inspect the refreshed window state before repeating.',
        },
      }
    }
    failure = `${stdout}\n${stderr}`.trim() || 'unexpected output'
    preSend = isPreSendHyprctlFailure(null, stdout, stderr)
  } catch (error) {
    const errRec =
      error && typeof error === 'object'
        ? (error as { stdout?: unknown; stderr?: unknown })
        : null
    const stdout = typeof errRec?.stdout === 'string' ? errRec.stdout : ''
    const stderr = typeof errRec?.stderr === 'string' ? errRec.stderr : ''
    failure = errorMessage(error)
    preSend = isPreSendHyprctlFailure(error, stdout, stderr)
  }
  if (preSend) {
    return { ok: false, error: `hyprctl send_shortcut refused: ${failure}` }
  }
  // Once hyprctl starts, a failed response cannot establish that nothing was sent.
  return {
    ok: true,
    outcome: {
      effect: 'unverifiable',
      completion: 'unknown',
      route: 'hyprland_send_shortcut',
      summary: 'Hyprland shortcut delivery could not be verified.',
      error: `hyprctl send_shortcut failed: ${failure}`,
      uncertain: true,
      hint: 'Inspect the refreshed window state before repeating the shortcut.',
    },
  }
}
