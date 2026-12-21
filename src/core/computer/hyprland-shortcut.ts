import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { errorMessage } from '../../util/errors.js'
import type { ComputerActionOutcome, DiscoveredWindow } from './types.js'

const execFileAsync = promisify(execFile)

const DISPATCH_TIMEOUT_MS = 2000
const DISPATCH_MAX_BUFFER = 64 * 1024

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
 * Validates and builds the Lua `hl.dsp.send_shortcut(...)` argument string for a bound Hyprland window.
 */
export function formatHyprlandShortcutArgs(
  windowId: string,
  key: string,
  modifiers?: string[],
): { ok: true; luaArg: string; label: string } | { ok: false; error: string } {
  if (!/^\d+$/.test(windowId)) {
    return { ok: false, error: `Cannot map windowId "${windowId}" to a Hyprland address.` }
  }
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

  const hexAddr = `0x${BigInt(windowId).toString(16)}`
  const modsStr = mods.join(' ')
  const luaArg = `hl.dsp.send_shortcut({ mods = "${modsStr}", key = "${keyRes.key}", window = "address:${hexAddr}" })`
  const label = [...mods, keyRes.key].join('+')
  return { ok: true, luaArg, label }
}

export function isHyprlandShortcutFallbackAvailable(): boolean {
  return process.platform === 'linux' && Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE)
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

  try {
    const { stdout, stderr } = await execFileAsync('hyprctl', ['dispatch', formatted.luaArg], {
      timeout: DISPATCH_TIMEOUT_MS,
      maxBuffer: DISPATCH_MAX_BUFFER,
      signal,
    })
    const combined = `${stdout}\n${stderr}`.trim()
    if (!stdout.trim().startsWith('ok') || /^(error|warning):/im.test(combined)) {
      return { ok: false, error: `hyprctl send_shortcut failed: ${combined || 'unexpected output'}` }
    }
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
  } catch (error) {
    return { ok: false, error: `hyprctl send_shortcut failed: ${errorMessage(error)}` }
  }
}
