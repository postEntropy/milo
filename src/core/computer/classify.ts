import type { ComputerActionOutcome, ComputerFailureCategory, HyprlandPluginState } from './types.js'
import { hyprlandRefusalGuidance } from './setup-help.js'

/**
 * Error codes returned by `@trycua/cua-driver` when an action is refused before
 * any input is dispatched to the target window or desktop.
 */
export const PRE_DISPATCH_REFUSAL_CODES = new Set([
  'background_unavailable',
  'point_outside_window',
  'unsupported_layout',
  'foreground_unsupported_layout',
  'foreground_keyboard_caps_lock',
  'foreground_keyboard_numlock_keypad',
  'foreground_unavailable',
  'stale_target',
  'stale_token',
  'stale_bare_row',
  'client_xwayland',
  'client_not_bound',
  'client_drops_background_keys',
  'primary_target_busy',
  'foreground_primary_binding',
  'lane_busy',
  'input_busy',
  'popup_keyboard_grab',
  'window_not_key',
  'surface_identity_unproven',
  'screenshot_context_missing',
  'window_target_mismatch',
  'window_owner_pid_mismatch',
  'window_scope_unproven',
  'window_id_out_of_range',
  'invalid_element_token',
  'atspi_bridge_disabled',
])

export function isPreDispatchRefusalCode(code: string | undefined): boolean {
  if (!code) return false
  return PRE_DISPATCH_REFUSAL_CODES.has(code.trim().toLowerCase())
}

export interface FailureClassification {
  category: ComputerFailureCategory
  hint: string
}

/**
 * Single classifier mapping SDK error codes, outcome text, and escalation data
 * to a stable failure category and actionable English guidance.
 */
export function classifyComputerFailure(
  outcome: Pick<ComputerActionOutcome, 'errorCode' | 'error' | 'summary' | 'escalation'>,
  context?: {
    hyprlandPluginState?: HyprlandPluginState
    appName?: string
    action?: string
    deliveryMode?: 'background' | 'foreground'
  },
): FailureClassification | null {
  const code = outcome.errorCode?.trim().toLowerCase() ?? ''
  const text = [code, outcome.error, outcome.summary].filter(Boolean).join(' ')
  const app = context?.appName ?? 'this app'
  const action = context?.action ?? 'action'
  const deliveryMode = context?.deliveryMode ?? 'background'

  if (code === 'atspi_bridge_disabled' || /\batspi_bridge_disabled\b/i.test(text) || /\bNO_AT_BRIDGE=1\b/i.test(text)) {
    return {
      category: 'atspi_bridge_disabled',
      hint: 'The target process runs with NO_AT_BRIDGE=1, which disables AT-SPI accessibility refs. Relaunch the app without NO_AT_BRIDGE=1 (or via computer_open) or use a valid screenshot with coordinates.',
    }
  }

  if (code === 'client_xwayland' || /\bclient_xwayland\b/i.test(text)) {
    return {
      category: 'client_xwayland',
      hint: `Hyprland background input refused "${app}" because it is an XWayland window. Prefer AT-SPI element refs (or menu action) in background, or ask before retrying with delivery_mode: "foreground".`,
    }
  }

  if (code === 'client_not_bound' || /\bclient_not_bound\b/i.test(text)) {
    return {
      category: 'client_not_bound',
      hint: `"${app}" did not bind the background agent seat (common for Chromium/Electron). Prefer browser_* tools for web pages, AT-SPI element refs when available, or ask before retrying with delivery_mode: "foreground".`,
    }
  }

  if (code === 'client_drops_background_keys' || /\bclient_drops_background_keys\b/i.test(text)) {
    return {
      category: 'client_drops_background_keys',
      hint: `"${app}" drops background keyboard events (common for Qt 6). Stay in background by clicking AT-SPI button/control refs (action: "click" with ref), using type on an editable AT-SPI ref (set_value), or menu actions; only ask for delivery_mode: "foreground" if no AT-SPI controls can complete the task.`,
    }
  }

  if (code === 'stale_token' || code === 'stale_bare_row' || /\bstale_token\b|\bstale_bare_row\b/i.test(text)) {
    return {
      category: 'stale_token',
      hint: 'The element reference expired because the window tree changed. Refresh the snapshot and use a fresh ref.',
    }
  }

  if (code === 'stale_target' || /\bstale_target\b/i.test(text)) {
    return {
      category: 'stale_target',
      hint: 'The desktop backend could not verify the target window or geometry. Inspect the refreshed window before doing anything else. Do not repeat the input blindly. Use an accessibility ref if available or ask before bringing the window forward.',
    }
  }

  if (code === 'foreground_primary_binding' || /\bforeground_primary_binding\b/i.test(text)) {
    return {
      category: 'foreground_primary_binding',
      hint: `Hyprland's foreground seat guard refused "${app}" due to its Wayland seat binding (common for GTK3/Firefox; the window is not busy and the user is not blocking it). Use an AT-SPI element ref or delivery_mode: "background".`,
    }
  }

  if (
    code === 'primary_target_busy' ||
    code === 'lane_busy' ||
    code === 'input_busy' ||
    /\b(primary_target_busy|lane_busy|input_busy)\b/i.test(text)
  ) {
    return {
      category: 'target_busy',
      hint: 'The target or input lane is busy. Check the refreshed window state before retrying. Prefer an AT-SPI element ref or wait until the user finishes interacting.',
    }
  }

  if (code === 'foreground_keyboard_caps_lock' || /\bforeground_keyboard_caps_lock\b/i.test(text)) {
    return {
      category: 'caps_lock',
      hint: 'Foreground keyboard input was refused because Caps Lock is on. Ask the user to turn Caps Lock off, or use AT-SPI refs (type on editable ref / menu).',
    }
  }

  if (
    code === 'unsupported_layout' ||
    code === 'foreground_unsupported_layout' ||
    code === 'foreground_keyboard_numlock_keypad' ||
    /\b(foreground_unsupported_layout|unsupported_layout|foreground_keyboard_numlock_keypad)\b/i.test(text)
  ) {
    return {
      category: 'unsupported_layout',
      hint: 'Keyboard input was refused due to the active keyboard layout, XKB remaps, or Num Lock keypad state. Prefer clicking UI controls with delivery_mode:"foreground" or AT-SPI element refs.',
    }
  }

  if (code === 'popup_keyboard_grab' || code === 'window_not_key' || /\b(popup_keyboard_grab|window_not_key)\b/i.test(text)) {
    return {
      category: 'popup_keyboard_grab',
      hint: 'A popup menu or child dialog currently holds focus or a keyboard grab. Inspect that popup/dialog with computer_snapshot({ window_id }) before retrying.',
    }
  }

  if (
    code === 'surface_identity_unproven' ||
    code === 'point_outside_window' ||
    code === 'screenshot_context_missing' ||
    /\b(surface_identity_unproven|point_outside_window|screenshot_context_missing)\b/i.test(text)
  ) {
    return {
      category: 'invalid_capture',
      hint: 'The screenshot frame could not safely ground pixel coordinates. Use AT-SPI element refs or take a fresh valid snapshot.',
    }
  }

  if (code === 'background_unavailable' || /\bbackground_unavailable\b/i.test(text)) {
    const hyprGuidance =
      deliveryMode !== 'foreground'
        ? hyprlandRefusalGuidance(context?.hyprlandPluginState, app, action)
        : null
    return {
      category: 'background_unavailable',
      hint:
        hyprGuidance ??
        `Background ${action} is unavailable for "${app}". Prefer AT-SPI element refs or menu actions; ask the user before retrying with delivery_mode: "foreground".`,
    }
  }

  if (outcome.escalation?.target === 'foreground' && deliveryMode !== 'foreground') {
    const hyprGuidance = hyprlandRefusalGuidance(context?.hyprlandPluginState, app, action)
    return {
      category: 'background_unavailable',
      hint:
        hyprGuidance ??
        `The driver recommends foreground escalation (${outcome.escalation.reason}) for "${app}". Prefer AT-SPI refs if available, or ask before retrying with delivery_mode: "foreground".`,
    }
  }

  return null
}
