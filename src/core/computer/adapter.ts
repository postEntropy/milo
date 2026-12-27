import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ActionResult,
  CuaDriverLike,
  ToolResult as DriverToolResult,
} from '@trycua/cua-driver'
import { errorMessage } from '../../util/errors.js'
import type { ImageMime } from '../providers/types.js'
import { redactSecrets } from '../secrets.js'
import { isPreDispatchRefusalCode } from './classify.js'
import type {
  ComputerActionCompletion,
  ComputerActionDeliveryModeMeta,
  ComputerActionEffect,
  ComputerActionEscalation,
  ComputerActionEvidence,
  ComputerActionOutcome,
  ComputerCapabilityStatus,
  ComputerDriverAdapter,
  ComputerInputDeliveryMode,
  ComputerScrollDirection,
  ComputerVerifyPredicate,
  ComputerVerifyResult,
  ComputerZoomRegion,
  ComputerZoomResult,
  DiscoveredApp,
  DiscoveredWindow,
  ElementFrame,
  HyprlandPluginState,
  RawWindowElement,
  RawWindowState,
  WindowBounds,
  WindowPopupInfo,
  WindowScreenshot,
} from './types.js'
import {
  HYPRLAND_PLUGIN_PACKAGE,
  OMARCHY_ACTIVATION_GUIDE,
  hyprlandPluginLimitation,
  hyprlandPluginSummaryTag,
  hyprlandRefusalGuidance,
} from './setup-help.js'

export {
  OMARCHY_ACTIVATION_GUIDE,
  hyprlandPluginLimitation,
  hyprlandPluginSummaryTag,
  hyprlandRefusalGuidance,
}

const execFileAsync = promisify(execFile)

const HYPRLAND_PLUGIN_PATHS = [
  '/usr/lib/cua/hyprland/cua-hyprland-plugin.so',
  '/usr/lib/hyprland/cua-hyprland-plugin.so',
]
const PROBE_TIMEOUT_MS = 1500
const PROBE_MAX_BUFFER = 64 * 1024

type CuaSdkModule = typeof import('@trycua/cua-driver')

export type CommandProbeFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

export interface HyprlandProbeDeps {
  runCommand?: CommandProbeFn
  fileExists?: (filePath: string) => boolean
  readDir?: (dirPath: string) => string[]
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

function defaultReadDir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}

const DISPLAY_ENV_KEYS = new Set([
  'WAYLAND_DISPLAY',
  'DISPLAY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'HYPRLAND_INSTANCE_SIGNATURE',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
])

function unquoteSystemdEnvValue(raw: string): string {
  if (raw.length >= 3 && raw.startsWith("$'") && raw.endsWith("'")) {
    return raw.slice(2, -1)
  }
  if (
    raw.length >= 2 &&
    ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')))
  ) {
    return raw.slice(1, -1)
  }
  return raw
}

/**
 * Hydrates missing Linux desktop display variables into `env` when Milo runs
 * inside a background service (such as `milo.service` installed via `install.sh`)
 * that started before the graphical session exported `WAYLAND_DISPLAY` / `DISPLAY`.
 */
async function hydrateLinuxDisplayEnv(
  deps: HyprlandProbeDeps = {},
  signal?: AbortSignal,
): Promise<void> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'linux') return

  const env = deps.env ?? process.env
  const hasDisplay = Boolean(env.WAYLAND_DISPLAY || env.DISPLAY)
  const hasCompositorMeta = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE || env.XDG_CURRENT_DESKTOP)
  if (hasDisplay && hasCompositorMeta) return

  const runCommand = deps.runCommand ?? defaultRunCommand
  const fileExists = deps.fileExists ?? existsSync
  const readDir = deps.readDir ?? defaultReadDir

  try {
    const { stdout } = await runCommand('systemctl', ['--user', 'show-environment'], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      ...(signal ? { signal } : {}),
    })
    for (const line of stdout.split('\n')) {
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      if (!DISPLAY_ENV_KEYS.has(key) || env[key]) continue
      const value = unquoteSystemdEnvValue(line.slice(eq + 1).trim())
      if (value) env[key] = value
    }
  } catch {
    // systemd --user may be unavailable (e.g. non-systemd desktop or container)
  }

  if ((env.WAYLAND_DISPLAY || env.DISPLAY) && (env.HYPRLAND_INSTANCE_SIGNATURE || env.XDG_CURRENT_DESKTOP)) {
    return
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  const runtimeDir =
    env.XDG_RUNTIME_DIR || (!deps.env && uid !== undefined && uid !== 0 ? `/run/user/${uid}` : undefined)

  if (runtimeDir) {
    if (!env.WAYLAND_DISPLAY) {
      const waylandSocket = readDir(runtimeDir)
        .filter((entry) => /^wayland-\d+$/.test(entry))
        .sort()[0]
      if (waylandSocket) {
        env.WAYLAND_DISPLAY = waylandSocket
        if (!env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = runtimeDir
      }
    }

    if (!env.DBUS_SESSION_BUS_ADDRESS && fileExists(path.join(runtimeDir, 'bus'))) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${path.join(runtimeDir, 'bus')}`
    }

    if (!env.HYPRLAND_INSTANCE_SIGNATURE) {
      const hyprDir = path.join(runtimeDir, 'hypr')
      const sig = readDir(hyprDir).find((entry) =>
        fileExists(path.join(hyprDir, entry, '.socket.sock')),
      )
      if (sig) env.HYPRLAND_INSTANCE_SIGNATURE = sig
    }
  }

  if (!env.DISPLAY && (!deps.env || deps.readDir)) {
    const x11Socket = readDir('/tmp/.X11-unix')
      .filter((entry) => /^X\d+$/.test(entry))
      .sort()[0]
    if (x11Socket) {
      env.DISPLAY = `:${x11Socket.slice(1)}`
    }
  }
}

function foregroundWindowTarget(
  window: DiscoveredWindow,
):
  | { ok: true; target: { kind: 'window'; pid: number; window_id: number } }
  | { ok: false; outcome: ComputerActionOutcome } {
  const trimmed = window.windowId.trim()
  const numericId = Number(trimmed)
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(numericId)) {
    return {
      ok: false,
      outcome: {
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        errorCode: 'window_id_out_of_range',
        summary: `Refused foreground action: windowId "${window.windowId}" exceeds safe integer precision for JSON tool dispatch.`,
        uncertain: false,
      },
    }
  }
  return {
    ok: true,
    target: { kind: 'window', pid: window.pid, window_id: numericId },
  }
}

function defaultRunCommand(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, args, {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

export async function inspectProcessA11yEnv(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  if (platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return []
  try {
    const raw = await readFile(`/proc/${pid}/environ`)
    const issues: string[] = []
    const entries = raw.toString('utf8').split('\0')
    for (const entry of entries) {
      if (entry === 'NO_AT_BRIDGE=1') {
        issues.push('NO_AT_BRIDGE=1')
      } else if (entry === 'GTK_A11Y=none') {
        issues.push('GTK_A11Y=none')
      } else if (entry === 'QT_ACCESSIBILITY=0') {
        issues.push('QT_ACCESSIBILITY=0')
      }
    }
    return issues
  } catch {
    return []
  }
}

export function driverErrorInfo(error: unknown): {
  code?: string
  message: string
  hint?: string
  completion: ComputerActionCompletion
  effect: ComputerActionEffect
  uncertain: boolean
} {
  if (error && typeof error === 'object') {
    const errObj = error as { tag?: unknown; inner?: unknown }
    const tag = typeof errObj.tag === 'string' ? errObj.tag : undefined
    const inner = errObj.inner
    if (inner && typeof inner === 'object') {
      const rec = inner as Record<string, unknown>
      const rawCode =
        typeof rec.errorCode === 'string' && rec.errorCode.trim()
          ? rec.errorCode.trim()
          : typeof rec.code === 'string' && rec.code.trim()
            ? rec.code.trim()
            : undefined
      const hint = typeof rec.hint === 'string' && rec.hint.trim() ? rec.hint.trim() : undefined
      const reason = [rec.message, rec.reason]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' — ')
      const message = reason || hint || rawCode || errorMessage(error)

      // ActionCompletion enum in @trycua/cua-driver: 0 = NotStarted, 1 = Completed, 2 = Unknown
      if (tag === 'ActionInterrupted' || 'completion' in rec) {
        const rawCompletion = rec.completion
        if (rawCompletion === 0 || rawCompletion === 'not_started') {
          return {
            ...(rawCode ? { code: rawCode } : {}),
            message,
            ...(hint && hint !== reason ? { hint } : {}),
            completion: 'not_started',
            effect: 'refused',
            uncertain: false,
          }
        }
        if (rawCompletion === 1 || rawCompletion === 'completed') {
          return {
            ...(rawCode ? { code: rawCode } : {}),
            message,
            ...(hint && hint !== reason ? { hint } : {}),
            completion: 'completed',
            effect: 'unverifiable',
            uncertain: true,
          }
        }
        return {
          ...(rawCode ? { code: rawCode } : {}),
          message,
          ...(hint && hint !== reason ? { hint } : {}),
          completion: 'unknown',
          effect: 'unverifiable',
          uncertain: true,
        }
      }

      if (tag === 'InvalidArguments' || tag === 'Configuration' || tag === 'Shutdown') {
        return {
          ...(rawCode ? { code: rawCode } : {}),
          message,
          ...(hint && hint !== reason ? { hint } : {}),
          completion: 'not_started',
          effect: 'refused',
          uncertain: false,
        }
      }

      if (tag === 'Tool' && isPreDispatchRefusalCode(rawCode)) {
        return {
          ...(rawCode ? { code: rawCode } : {}),
          message,
          ...(hint && hint !== reason ? { hint } : {}),
          completion: 'not_started',
          effect: 'refused',
          uncertain: false,
        }
      }

      return {
        ...(rawCode ? { code: rawCode } : {}),
        message,
        ...(hint && hint !== reason ? { hint } : {}),
        completion: 'unknown',
        effect: 'unverifiable',
        uncertain: true,
      }
    }
    if (tag === 'Shutdown' || tag === 'InvalidArguments' || tag === 'Configuration') {
      return {
        message: errorMessage(error),
        completion: 'not_started',
        effect: 'refused',
        uncertain: false,
      }
    }
  }
  return { message: errorMessage(error), completion: 'unknown', effect: 'unverifiable', uncertain: true }
}

function errorOutcome(route: string, label: string, error: unknown): ComputerActionOutcome {
  const info = driverErrorInfo(error)
  const statusWord =
    info.effect === 'refused'
      ? 'refused'
      : info.completion === 'completed'
        ? 'interrupted after dispatch'
        : 'outcome unknown'
  return {
    effect: info.effect,
    completion: info.completion,
    route,
    summary: `${label} ${statusWord}: ${info.message}`,
    uncertain: info.uncertain,
    ...(info.code ? { errorCode: info.code } : {}),
    error: info.message,
    ...(info.hint ? { hint: info.hint } : {}),
  }
}

function mapEffect(effect: number | string | undefined): ComputerActionEffect {
  if (effect === 0 || effect === 'confirmed') return 'confirmed'
  if (effect === 1 || effect === 'partial') return 'partial'
  if (effect === 2 || effect === 'unverifiable') return 'unverifiable'
  if (effect === 3 || effect === 'suspected_noop') return 'suspected_noop'
  if (effect === 4 || effect === 'refused') return 'refused'
  return 'unverifiable'
}

function mapRoute(route: number | string | undefined): string {
  if (route === 0 || route === 'accessibility') return 'accessibility'
  if (route === 1 || route === 'synthetic_events') return 'synthetic_events'
  if (route === 2 || route === 'global_input') return 'global_input'
  if (route === 3 || route === 'system_api') return 'system_api'
  if (route === 4 || route === 'dom') return 'dom'
  if (route === 5 || route === 'trusted_input') return 'trusted_input'
  return 'unknown'
}

function mapDeliveryMode(mode: number | string | undefined): ComputerActionDeliveryModeMeta | undefined {
  if (mode === 0 || mode === 'background') return 'background'
  if (mode === 1 || mode === 'foreground') return 'foreground'
  if (mode === 2 || mode === 'not_applicable') return 'not_applicable'
  if (mode === 3 || mode === 'unknown') return 'unknown'
  return undefined
}

function mapEvidenceList(raw: unknown): ComputerActionEvidence[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ComputerActionEvidence[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { kind?: unknown; detail?: unknown }
    const kind =
      rec.kind === 0 || rec.kind === 'value_readback'
        ? 'value_readback'
        : rec.kind === 1 || rec.kind === 'window_change'
          ? 'window_change'
          : null
    if (!kind) continue
    const rawDetail = typeof rec.detail === 'string' && rec.detail.trim() ? rec.detail.trim() : undefined
    const detail = rawDetail ? redactSecrets(rawDetail).text : undefined
    out.push({ kind, ...(detail ? { detail } : {}) })
  }
  return out.length > 0 ? out : undefined
}

function mapEscalation(raw: unknown): ComputerActionEscalation | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as { target?: unknown; reason?: unknown }
  const target =
    rec.target === 0 || rec.target === 'pixel'
      ? 'pixel'
      : rec.target === 1 || rec.target === 'foreground'
        ? 'foreground'
        : rec.target === 2 || rec.target === 'page'
          ? 'page'
          : rec.target === 3 || rec.target === 'session'
            ? 'session'
            : null
  const reason =
    rec.reason === 0 || rec.reason === 'route_unavailable'
      ? 'route_unavailable'
      : rec.reason === 1 || rec.reason === 'delivery_failed'
        ? 'delivery_failed'
        : rec.reason === 2 || rec.reason === 'effect_unconfirmed'
          ? 'effect_unconfirmed'
          : rec.reason === 3 || rec.reason === 'suspected_noop'
            ? 'suspected_noop'
            : rec.reason === 4 || rec.reason === 'permission_required'
              ? 'permission_required'
              : null
  if (!target || !reason) return undefined
  return { target, reason }
}

function extractPopupWindowId(
  parsed: Record<string, unknown> | null,
  summary: string | undefined,
): string | undefined {
  if (parsed) {
    const popup = asRecord(parsed.popup)
    const rawId = popup?.window_id ?? popup?.windowId
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) return String(rawId)
    if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) return rawId.trim()
  }
  if (summary) {
    const match = /\bpopup\s*[:(]?\s*window_id[=:\s]+(\d+)/i.exec(summary)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function completionForEffect(effect: ComputerActionEffect): ComputerActionCompletion {
  if (effect === 'confirmed') return 'completed'
  if (effect === 'refused') return 'not_started'
  return 'unknown'
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function normalizeActionOutcome(fields: {
  effect: ComputerActionEffect
  route: string
  summaryText?: string
  errorCode?: string
  errorHint?: string
  topHint?: string
  deliveryMode?: number | string
  deliveredCount?: unknown
  evidence?: unknown
  escalation?: unknown
  popupWindowId?: string
}): ComputerActionOutcome {
  const { effect, route, summaryText, errorCode, errorHint, topHint, popupWindowId } = fields
  const completion = completionForEffect(effect)
  const reason = summaryText ?? errorHint ?? (errorCode ? `Refused (${errorCode}).` : undefined)
  const hint = topHint && topHint !== reason ? topHint : errorHint && errorHint !== reason ? errorHint : undefined
  const deliveryMode = mapDeliveryMode(fields.deliveryMode)
  const deliveredCount = fields.deliveredCount
  const evidence = mapEvidenceList(fields.evidence)
  const escalation = mapEscalation(fields.escalation)
  return {
    effect,
    completion,
    route,
    summary: reason ?? (effect === 'refused' ? 'Action refused.' : `Action ${effect} via ${route}.`),
    uncertain: completion === 'unknown',
    ...(deliveryMode ? { deliveryMode } : {}),
    ...(typeof deliveredCount === 'number' && Number.isFinite(deliveredCount) ? { deliveredCount } : {}),
    ...(evidence ? { evidence } : {}),
    ...(escalation ? { escalation } : {}),
    ...(popupWindowId ? { popupWindowId } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(effect === 'refused' && reason ? { error: reason } : {}),
    ...(hint ? { hint } : {}),
  }
}

export function toOutcome(result: ActionResult): ComputerActionOutcome {
  const summaryText = nonEmptyString(result.summary)
  return normalizeActionOutcome({
    effect: mapEffect(result.effect),
    route: mapRoute(result.route),
    summaryText,
    errorCode: nonEmptyString(result.error?.code),
    errorHint: nonEmptyString(result.error?.hint),
    topHint: nonEmptyString(result.hint),
    deliveryMode: result.delivery?.mode,
    deliveredCount: result.delivery?.deliveredCount,
    evidence: result.evidence,
    escalation: result.escalation,
    popupWindowId: extractPopupWindowId(null, summaryText),
  })
}

export function toolResultToOutcome(result: DriverToolResult): ComputerActionOutcome {
  if (result.action) {
    const base = toOutcome(result.action)
    if (!base.popupWindowId && result.structuredJson) {
      try {
        const parsed = asRecord(JSON.parse(result.structuredJson))
        const popupWindowId = extractPopupWindowId(parsed, base.summary)
        if (popupWindowId) base.popupWindowId = popupWindowId
      } catch {
        // Ignore unparseable structured JSON.
      }
    }
    return base
  }
  if (result.structuredJson) {
    try {
      const parsed = asRecord(JSON.parse(result.structuredJson))
      if (parsed && typeof parsed.effect === 'string') {
        const error = asRecord(parsed.error)
        const delivery = asRecord(parsed.delivery)
        const mode = delivery?.mode
        const summaryText = nonEmptyString(parsed.summary) ?? nonEmptyString(result.text)
        return normalizeActionOutcome({
          effect: mapEffect(parsed.effect),
          route: mapRoute(typeof parsed.route === 'string' ? parsed.route : undefined),
          summaryText,
          errorCode: nonEmptyString(error?.code) ?? nonEmptyString(result.errorCode),
          errorHint: nonEmptyString(error?.hint),
          topHint: nonEmptyString(parsed.hint),
          deliveryMode: typeof mode === 'number' || typeof mode === 'string' ? mode : undefined,
          deliveredCount: delivery?.delivered_count ?? delivery?.deliveredCount,
          evidence: parsed.evidence,
          escalation: parsed.escalation,
          popupWindowId: extractPopupWindowId(parsed, summaryText),
        })
      }
    } catch {
      // Fall through to plain text interpretation.
    }
  }
  if (result.isError) {
    const errorCode = result.errorCode?.trim() || undefined
    const preDispatch = isPreDispatchRefusalCode(errorCode)
    const reason =
      result.text?.trim() ||
      (errorCode
        ? `${preDispatch ? 'Action refused' : 'Action error'} (${errorCode}).`
        : 'Desktop driver reported an error.')
    return {
      effect: preDispatch ? 'refused' : 'unverifiable',
      completion: preDispatch ? 'not_started' : 'unknown',
      route: 'unknown',
      summary: reason,
      uncertain: !preDispatch,
      ...(errorCode ? { errorCode } : {}),
      error: reason,
    }
  }
  return {
    effect: 'unverifiable',
    completion: 'unknown',
    route: 'unknown',
    summary: result.text || 'Action dispatched; delivery could not be independently confirmed.',
    uncertain: true,
  }
}

function normalizeMime(mime: string | undefined): ImageMime {
  return mime === 'image/jpeg' ? 'image/jpeg' : 'image/png'
}

function isHyprlandHost(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return false
  return Boolean(
    env.HYPRLAND_INSTANCE_SIGNATURE ||
      env.XDG_CURRENT_DESKTOP?.toLowerCase().includes('hyprland'),
  )
}

const SUPPORTED_HYPRLAND_INPUT_PROTOCOL = 3
const INPUT_CAPABILITY_NAMES = new Set([
  'input',
  'mutation',
  'pointer',
  'keyboard',
  'synthetic_input',
  'trusted_input',
  'background_input',
])

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readNormalizedStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0)
}

function hasInputCapability(capabilities: string[] | null): boolean {
  if (!capabilities) return false
  return capabilities.some((cap) => INPUT_CAPABILITY_NAMES.has(cap))
}

function parseCuaStatusJson(
  raw: string,
):
  | 'input_available'
  | 'loaded_discovery_only'
  | 'loaded_abi_mismatch'
  | 'loaded_unsupported_protocol'
  | 'loaded_transport_stopped'
  | 'loaded_disabled'
  | 'unverified'
  | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const rec = asRecord(parsed)
  if (!rec) return null

  const abi = asRecord(rec.abi)
  const abiMatch = abi ? abi.match === true : rec.abi_match === true
  const abiMismatch = abi ? abi.match === false : rec.abi_match === false

  const transport = asRecord(rec.transport)
  const transportState = typeof transport?.state === 'string' ? transport.state.trim().toLowerCase() : ''
  const transportStopped =
    transport
      ? transport.ready === false || transportState === 'stopped' || transportState === 'disabled'
      : rec.transport_ready === false
  const transportReady =
    transport
      ? transport.ready === true && transportState !== 'stopped' && transportState !== 'disabled'
      : rec.transport_ready === true

  const endpoints = asRecord(rec.endpoints)
  const input = asRecord(rec.input) ?? asRecord(endpoints?.input)

  const capabilities = asRecord(rec.capabilities)
  const supportedCapabilities = readNormalizedStringList(capabilities?.supported)
  const enabledCapabilities = readNormalizedStringList(capabilities?.enabled)
  const state = typeof rec.state === 'string' ? rec.state.trim().toLowerCase() : ''
  const mode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : ''
  const discoveryTagged =
    state === 'discovery_only' ||
    state === 'discovery-only' ||
    state === 'discovery' ||
    mode === 'discovery' ||
    mode === 'discovery-only'

  // Announced capabilities decide whether the loaded module actually supports background input or only discovery.
  // Keep top-level `protocol.major` (wire status version) distinct from `input.protocol`.
  const announcesSupportedCapabilities = supportedCapabilities !== null
  // Omarchy's v3 candidate lists only discovery on the v2 status channel.
  // Classify disabled/ABI/protocol issues before treating it as discovery-only.
  const isV3Candidate = state === 'input_v3_candidate' && input !== null
  const v3MutationAllowed = capabilities?.mutation === 'trusted_local_per_action'
  const inputSupportedByCapabilities = isV3Candidate || hasInputCapability(supportedCapabilities)
  const inputEnabledByCapabilities =
    isV3Candidate || enabledCapabilities === null || hasInputCapability(enabledCapabilities)

  if (announcesSupportedCapabilities && !inputSupportedByCapabilities) {
    return 'loaded_discovery_only'
  }

  if (!announcesSupportedCapabilities && discoveryTagged) {
    return 'loaded_discovery_only'
  }

  if (!announcesSupportedCapabilities && !input && asRecord(endpoints?.discovery)) {
    return 'loaded_discovery_only'
  }

  // ABI mismatch and unsupported input protocol cannot be resolved by enabling `plugin:cua:enabled`.
  if (abiMismatch) {
    return 'loaded_abi_mismatch'
  }

  const inputState = typeof input?.state === 'string' ? input.state.trim().toLowerCase() : ''
  const protocolSupported = input?.protocol === SUPPORTED_HYPRLAND_INPUT_PROTOCOL
  if (input && input.protocol !== undefined && !protocolSupported) {
    return 'loaded_unsupported_protocol'
  }

  if (input?.supported === false) {
    return 'loaded_unsupported_protocol'
  }

  // Restrict `loaded_disabled` (and its `plugin:cua:enabled` recommendation) strictly to cases where
  // input compatibility (ABI + v3 protocol evidence in `input`) is confirmed and input is explicitly turned off.
  const explicitlyDisabled =
    rec.enabled === false ||
    rec.input_enabled === false ||
    rec.configured === false ||
    (announcesSupportedCapabilities && inputSupportedByCapabilities && !inputEnabledByCapabilities) ||
    (input !== null && (input.enabled === false || input.active === false || inputState === 'disabled'))

  if (explicitlyDisabled && abiMatch && protocolSupported && input?.test_only !== true) {
    return 'loaded_disabled'
  }

  const inputTransportStopped =
    input !== null &&
    (input.transport_ready === false || inputState === 'stopped' || inputState === 'error')
  if (!explicitlyDisabled && (transportStopped || inputTransportStopped)) {
    return 'loaded_transport_stopped'
  }

  if (
    input &&
    abiMatch &&
    transportReady &&
    input.test_only === false &&
    protocolSupported &&
    input.transport_ready === true &&
    !explicitlyDisabled &&
    !inputTransportStopped &&
    (!isV3Candidate || v3MutationAllowed || hasInputCapability(supportedCapabilities))
  ) {
    return 'input_available'
  }

  if (isV3Candidate && !v3MutationAllowed && !hasInputCapability(supportedCapabilities)) {
    return 'loaded_discovery_only'
  }

  return 'unverified'
}

async function checkPluginInstalled(
  runCommand: CommandProbeFn,
  fileExists: (filePath: string) => boolean,
  signal?: AbortSignal,
): Promise<'installed' | 'not_installed' | 'unverified'> {
  if (HYPRLAND_PLUGIN_PATHS.some((p) => fileExists(p))) return 'installed'
  try {
    await runCommand('pacman', ['-Q', HYPRLAND_PLUGIN_PACKAGE], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
      ...(signal ? { signal } : {}),
    })
    return 'installed'
  } catch (error) {
    const rec = error as { code?: unknown; stderr?: unknown; stdout?: unknown }
    const combined = `${String(rec?.stderr ?? '')}\n${String(rec?.stdout ?? '')}`.toLowerCase()
    if (combined.includes('was not found') || combined.includes('not found')) {
      return 'not_installed'
    }
    if (typeof rec?.code === 'number' && rec.code === 1) {
      return 'not_installed'
    }
    return 'unverified'
  }
}

/**
 * Bounded, read-only Hyprland plugin probe using `hyprctl -j cua:status` and
 * Arch package / shared-library presence to distinguish installation from loading.
 */
export async function probeHyprlandPluginStatus(
  deps: HyprlandProbeDeps = {},
  signal?: AbortSignal,
): Promise<HyprlandPluginState> {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  if (!isHyprlandHost(env, platform)) return 'not_applicable'

  const runCommand = deps.runCommand ?? defaultRunCommand
  const fileExists = deps.fileExists ?? existsSync

  try {
    const { stdout, stderr } = await runCommand('hyprctl', ['-j', 'cua:status'], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BUFFER,
      ...(signal ? { signal } : {}),
    })
    const trimmed = stdout.trim()
    const combined = `${trimmed}\n${stderr.trim()}`.toLowerCase()
    if (combined.includes('unknown request')) {
      const installed = await checkPluginInstalled(runCommand, fileExists, signal)
      return installed === 'installed'
        ? 'installed_not_loaded'
        : installed === 'not_installed'
          ? 'not_installed'
          : 'unverified'
    }
    if (trimmed) {
      const state = parseCuaStatusJson(trimmed)
      if (state) return state
    }
    return 'unverified'
  } catch (error) {
    const rec = error as { stdout?: unknown; stderr?: unknown }
    const combined = `${String(rec?.stdout ?? '')}\n${String(rec?.stderr ?? '')}`.toLowerCase()
    if (combined.includes('unknown request')) {
      const installed = await checkPluginInstalled(runCommand, fileExists, signal)
      return installed === 'installed'
        ? 'installed_not_loaded'
        : installed === 'not_installed'
          ? 'not_installed'
          : 'unverified'
    }
    return 'unverified'
  }
}

const SENSITIVE_LABEL_PATTERN = /\b(password|passcode|pin|secret|otp|one[- ]time|cvv|cvc|card number)\b/i

export function isSensitiveElement(element: {
  role?: unknown
  label?: unknown
  isPassword?: unknown
  is_password?: unknown
}): boolean {
  return (
    element.isPassword === true ||
    element.is_password === true ||
    (typeof element.role === 'string' && element.role.toLowerCase().includes('password')) ||
    (typeof element.label === 'string' && SENSITIVE_LABEL_PATTERN.test(element.label))
  )
}

const TREE_SENSITIVE_VALUE_RE = /\bvalue=(?:"[^"]*"|'[^']*'|[^\s\]]+)|(?<=\s)=(?:"[^"]*"|'[^']*'|[^\s\]]+)/g

/**
 * Redacts values on sensitive accessibility tree lines and passes the full text
 * through `redactSecrets`.
 */
export function sanitizeDesktopTreeText(text: string): string {
  const sanitized = text
    .split('\n')
    .map((line) => {
      if (!isSensitiveElement({ role: line, label: line })) return line
      return line.replace(TREE_SENSITIVE_VALUE_RE, (match) =>
        match.startsWith('value=') ? 'value=[filled]' : '=[filled]',
      )
    })
    .join('\n')
  return redactSecrets(sanitized).text
}

function redactSensitiveValues(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(redactSensitiveValues)
  }
  const rec = asRecord(node)
  if (!rec) return node
  const next: Record<string, unknown> = {}
  const sensitive = isSensitiveElement(rec)
  for (const [key, value] of Object.entries(rec)) {
    if (sensitive && key === 'value' && typeof value === 'string' && value.length > 0) {
      next[key] = '[filled]'
    } else {
      next[key] = redactSensitiveValues(value)
    }
  }
  return next
}

function sanitizeObservedJson(rawJson: string): string {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return redactSecrets(JSON.stringify(redactSensitiveValues(parsed))).text
  } catch {
    return redactSecrets(rawJson).text
  }
}

/**
 * Parses either a `callTool('get_window_state')` structured JSON payload or a
 * typed UniFFI `WindowStateOutput` into Milo's `RawWindowState`, enforcing
 * strict `screenshotFrameValid` checks and preserving geometry/popup/diff fields.
 */
export function parseWindowStatePayload(
  parsed: Record<string, unknown>,
  images: ReadonlyArray<{ mimeType?: string; dataBase64?: string }>,
  window: DiscoveredWindow,
  includeScreenshot: boolean,
): RawWindowState {
  const readNum = (v: unknown): number | undefined => {
    if (typeof v === 'bigint') return Number(v)
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v)
    return undefined
  }
  const parseBounds = (raw: unknown): WindowBounds | undefined => {
    const rec = asRecord(raw)
    if (!rec) return undefined
    const x = readNum(rec.x)
    const y = readNum(rec.y)
    const width = readNum(rec.width ?? rec.w)
    const height = readNum(rec.height ?? rec.h)
    if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
    return { x, y, width, height }
  }
  const parseFrame = (raw: unknown): ElementFrame | undefined => {
    const rec = asRecord(raw)
    if (!rec) return undefined
    const x = readNum(rec.x)
    const y = readNum(rec.y)
    const width = readNum(rec.w ?? rec.width)
    const height = readNum(rec.h ?? rec.height)
    if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
    return { x, y, width, height }
  }
  const parsePopups = (raw: unknown): WindowPopupInfo[] | undefined => {
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    const out: WindowPopupInfo[] = []
    for (const item of raw) {
      const rec = asRecord(item)
      if (!rec) continue
      const rawId = rec.window_id ?? rec.windowId
      const idStr =
        typeof rawId === 'bigint' && rawId > 0n
          ? rawId.toString()
          : typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
            ? String(rawId)
            : typeof rawId === 'string' && /^\d+$/.test(rawId.trim())
              ? rawId.trim()
              : null
      if (!idStr) continue
      const bounds = parseBounds(rec.bounds)
      const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined
      out.push({
        windowId: idStr,
        ...(bounds ? { bounds } : {}),
        ...(title ? { title } : {}),
      })
    }
    return out.length > 0 ? out : undefined
  }

  const img = images[0]
  const screenshotWidth = readNum(parsed.screenshot_width ?? parsed.screenshotWidth)
  const screenshotHeight = readNum(parsed.screenshot_height ?? parsed.screenshotHeight)
  const screenshotScale = readNum(parsed.screenshot_scale ?? parsed.frame_scale ?? parsed.screenshotScale)
  const windowBounds = parseBounds(parsed.window_bounds ?? parsed.windowBounds)
  const screenshotErrObj = asRecord(parsed.screenshot_error ?? parsed.screenshotError)
  const screenshotErrorCode =
    typeof screenshotErrObj?.code === 'string' && screenshotErrObj.code.trim()
      ? screenshotErrObj.code.trim()
      : undefined
  const screenshotError =
    typeof screenshotErrObj?.message === 'string' && screenshotErrObj.message.trim()
      ? screenshotErrObj.message.trim()
      : typeof parsed.screenshot_error === 'string' && parsed.screenshot_error.trim()
        ? parsed.screenshot_error.trim()
        : undefined
  const rawFrameValid = parsed.screenshot_frame_valid ?? parsed.screenshotFrameValid
  const hasDimensions =
    screenshotWidth !== undefined &&
    screenshotWidth > 0 &&
    screenshotHeight !== undefined &&
    screenshotHeight > 0
  const frameValid = rawFrameValid === true && hasDimensions

  const screenshot: WindowScreenshot | undefined =
    includeScreenshot && img?.dataBase64
      ? {
          mimeType: normalizeMime(
            img.mimeType ??
              (typeof parsed.screenshot_mime_type === 'string'
                ? parsed.screenshot_mime_type
                : typeof parsed.screenshotMimeType === 'string'
                  ? parsed.screenshotMimeType
                  : undefined),
          ),
          data: img.dataBase64,
          width: screenshotWidth ?? 0,
          height: screenshotHeight ?? 0,
          frameValid,
          ...(screenshotScale !== undefined && screenshotScale > 0 ? { scale: screenshotScale } : {}),
          ...(windowBounds ? { windowBounds } : {}),
          ...(screenshotErrorCode ? { screenshotErrorCode } : {}),
          ...(screenshotError ? { screenshotError } : {}),
        }
      : undefined

  const rawObs = Array.isArray(parsed.observations) ? parsed.observations : []
  const rawObservationsText =
    rawObs.length > 0
      ? rawObs
          .slice(0, 60)
          .map((rawItem) => {
            const obs = asRecord(rawItem)
            if (!obs) return ''
            const role = typeof obs.role === 'string' ? obs.role : 'text'
            const bits = [role]
            const label = typeof obs.label === 'string' ? obs.label : undefined
            const value = typeof obs.value === 'string' ? obs.value : undefined
            if (label) bits.push(`"${label}"`)
            if (value) bits.push(isSensitiveElement(obs) ? '[filled]' : `=${value}`)
            return bits.join(' ')
          })
          .filter(Boolean)
          .join('\n') || undefined
      : undefined
  const observationsText = rawObservationsText ? redactSecrets(rawObservationsText).text : undefined

  const rawElements = Array.isArray(parsed.elements) ? parsed.elements : []
  const elements: RawWindowElement[] = []
  for (const rawItem of rawElements) {
    const el = asRecord(rawItem)
    if (!el) continue
    const idxRaw = el.element_index ?? el.elementIndex
    const elementIndex =
      typeof idxRaw === 'bigint'
        ? idxRaw
        : typeof idxRaw === 'number' && Number.isFinite(idxRaw)
          ? BigInt(Math.trunc(idxRaw))
          : BigInt(elements.length)
    const isPassword =
      el.is_password === true || el.isPassword === true
        ? true
        : el.is_password === false || el.isPassword === false
          ? false
          : undefined
    const elementToken =
      typeof el.element_token === 'string' && el.element_token.trim()
        ? el.element_token.trim()
        : typeof el.elementToken === 'string' && el.elementToken.trim()
          ? el.elementToken.trim()
          : undefined
    const frame = parseFrame(el.frame)
    const screenshotFrame = parseFrame(el.screenshot_frame ?? el.screenshotFrame)
    const rawValue = typeof el.value === 'string' ? el.value : undefined
    elements.push({
      elementIndex,
      role: typeof el.role === 'string' ? el.role : 'unknown',
      depth: typeof el.depth === 'number' && Number.isFinite(el.depth) ? el.depth : 0,
      ...(elementToken ? { elementToken } : {}),
      ...(typeof el.label === 'string' ? { label: el.label } : {}),
      ...(rawValue !== undefined && !isSensitiveElement(el) ? { value: rawValue } : {}),
      ...(typeof el.enabled === 'boolean' ? { enabled: el.enabled } : {}),
      ...(typeof el.selected === 'boolean' ? { selected: el.selected } : {}),
      ...(isPassword !== undefined ? { isPassword } : {}),
      ...(Array.isArray(el.actions)
        ? { actions: el.actions.filter((a): a is string => typeof a === 'string') }
        : {}),
      ...(frame ? { frame } : {}),
      ...(screenshotFrame ? { screenshotFrame } : {}),
    })
  }

  const totalElementCount = readNum(parsed.total_element_count ?? parsed.totalElementCount)
  const returnedElementCount = readNum(parsed.returned_element_count ?? parsed.returnedElementCount)
  const filteredElementCount = readNum(parsed.filtered_element_count ?? parsed.filteredElementCount)
  const elementsComplete =
    typeof parsed.elements_complete === 'boolean'
      ? parsed.elements_complete
      : typeof parsed.elementsComplete === 'boolean'
        ? parsed.elementsComplete
        : undefined
  const rawTreeMarkdown =
    typeof parsed.tree_markdown === 'string' && parsed.tree_markdown
      ? parsed.tree_markdown
      : typeof parsed.treeMarkdown === 'string' && parsed.treeMarkdown
        ? parsed.treeMarkdown
        : undefined
  const treeMarkdown = rawTreeMarkdown ? sanitizeDesktopTreeText(rawTreeMarkdown) : undefined
  const degradedReason =
    typeof parsed.degraded_reason === 'string' && parsed.degraded_reason.trim()
      ? parsed.degraded_reason.trim()
      : typeof parsed.degradedReason === 'string' && parsed.degradedReason.trim()
        ? parsed.degradedReason.trim()
        : undefined
  const truncationReason =
    typeof parsed.truncation_reason === 'string' && parsed.truncation_reason.trim()
      ? parsed.truncation_reason.trim()
      : typeof parsed.truncationReason === 'string' && parsed.truncationReason.trim()
        ? parsed.truncationReason.trim()
        : undefined
  const truncationHint =
    typeof parsed.truncation_hint === 'string' && parsed.truncation_hint.trim()
      ? parsed.truncation_hint.trim()
      : typeof parsed.truncationHint === 'string' && parsed.truncationHint.trim()
        ? parsed.truncationHint.trim()
        : undefined
  const sinceStatus =
    typeof parsed.since_status === 'string' && parsed.since_status.trim()
      ? parsed.since_status.trim()
      : typeof parsed.sinceStatus === 'string' && parsed.sinceStatus.trim()
        ? parsed.sinceStatus.trim()
        : undefined
  const rawTreeDiff =
    typeof parsed.tree_diff === 'string' && parsed.tree_diff.trim()
      ? parsed.tree_diff.trim()
      : typeof parsed.treeDiff === 'string' && parsed.treeDiff.trim()
        ? parsed.treeDiff.trim()
        : undefined
  const treeDiff = rawTreeDiff ? sanitizeDesktopTreeText(rawTreeDiff) : undefined
  const popups = parsePopups(parsed.popups)
  const dialogs = parsePopups(parsed.dialogs)
  const rawPid = readNum(parsed.pid) ?? window.pid
  const rawWinId = parsed.window_id ?? parsed.windowId
  const resolvedWindowId =
    typeof rawWinId === 'bigint'
      ? rawWinId.toString()
      : typeof rawWinId === 'number' && Number.isSafeInteger(rawWinId)
        ? String(rawWinId)
        : typeof rawWinId === 'string' && rawWinId.trim()
          ? rawWinId.trim()
          : window.windowId
  const snapshotId =
    typeof parsed.snapshot_id === 'string' && parsed.snapshot_id.trim()
      ? parsed.snapshot_id.trim()
      : typeof parsed.snapshotId === 'string' && parsed.snapshotId.trim()
        ? parsed.snapshotId.trim()
        : `snap-${Date.now()}`

  return {
    snapshotId,
    pid: rawPid,
    windowId: resolvedWindowId,
    appName:
      (typeof parsed.app_name === 'string'
        ? parsed.app_name
        : typeof parsed.appName === 'string'
          ? parsed.appName
          : undefined) ?? window.appName,
    windowTitle:
      (typeof parsed.window_title === 'string'
        ? parsed.window_title
        : typeof parsed.windowTitle === 'string'
          ? parsed.windowTitle
          : undefined) ?? window.title,
    ...(treeMarkdown ? { treeMarkdown } : {}),
    elements,
    ...(observationsText ? { observationsText } : {}),
    ...(totalElementCount !== undefined ? { totalElementCount } : {}),
    ...(returnedElementCount !== undefined ? { returnedElementCount } : {}),
    ...(filteredElementCount !== undefined ? { filteredElementCount } : {}),
    ...(elementsComplete !== undefined ? { elementsComplete } : {}),
    degraded: parsed.degraded === true,
    ...(degradedReason ? { degradedReason } : {}),
    truncated: parsed.truncated === true,
    ...(truncationReason ? { truncationReason } : {}),
    ...(truncationHint ? { truncationHint } : {}),
    ...(sinceStatus ? { sinceStatus } : {}),
    ...(treeDiff ? { treeDiff } : {}),
    ...(popups ? { popups } : {}),
    ...(dialogs ? { dialogs } : {}),
    ...(screenshot ? { screenshot } : {}),
  }
}

/**
 * The single adapter boundary around `@trycua/cua-driver`.
 *
 * The native SDK is lazy-loaded on first use so Milo starts cleanly with
 * Computer Use disabled even on hosts without a matching native binding.
 */
export class CuaDriverAdapter implements ComputerDriverAdapter {
  private sdk: CuaSdkModule | null = null
  private driver: CuaDriverLike | null = null
  private driverInitPromise: Promise<{ sdk: CuaSdkModule; driver: CuaDriverLike }> | null = null
  private closed = false
  private readonly probeDeps: HyprlandProbeDeps

  constructor(probeDeps: HyprlandProbeDeps = {}) {
    this.probeDeps = probeDeps
  }

  private async loadSdk(): Promise<CuaSdkModule> {
    if (this.sdk) return this.sdk
    this.sdk = await import('@trycua/cua-driver')
    return this.sdk
  }

  private async ensureDriver(): Promise<{ sdk: CuaSdkModule; driver: CuaDriverLike }> {
    if (this.closed) throw new Error('Desktop driver has been closed.')
    if (this.driver && this.sdk) return { sdk: this.sdk, driver: this.driver }
    if (this.driverInitPromise) return this.driverInitPromise
    this.driverInitPromise = (async () => {
      const sdk = await this.loadSdk()
      if (this.closed) throw new Error('Desktop driver has been closed.')
      if (this.driver) return { sdk, driver: this.driver }
      const platform = this.probeDeps.platform ?? process.platform
      await hydrateLinuxDisplayEnv({ ...this.probeDeps, env: process.env, platform })
      if (this.closed) throw new Error('Desktop driver has been closed.')
      if (
        platform === 'linux' &&
        process.env.WAYLAND_DISPLAY &&
        process.env.CUA_DRIVER_RS_ENABLE_WAYLAND === undefined
      ) {
        process.env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1'
      }
      this.driver = sdk.CuaDriver.create({ claudeCodeCompatibility: false, embedded: true })
      return { sdk, driver: this.driver }
    })()
    try {
      return await this.driverInitPromise
    } finally {
      this.driverInitPromise = null
    }
  }

  async probe(signal?: AbortSignal): Promise<ComputerCapabilityStatus> {
    const platform = this.probeDeps.platform ?? process.platform
    if (platform !== 'linux') {
      const reason = `Computer Use currently targets Linux (Omarchy/Hyprland); host platform is ${platform}.`
      return {
        available: false,
        platform,
        sdkVersion: null,
        displayServer: 'unsupported',
        waylandEnabled: false,
        atspiAvailable: false,
        screenCaptureAvailable: false,
        inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
        limitations: [reason],
        reason,
        summary: `Unavailable (${platform} is not supported yet)`,
      }
    }

    await hydrateLinuxDisplayEnv({ ...this.probeDeps, env: process.env, platform }, signal)
    const hasWayland = Boolean(process.env.WAYLAND_DISPLAY)
    const hasX11 = Boolean(process.env.DISPLAY)
    if (!hasWayland && !hasX11) {
      const reason = 'No active desktop display found (WAYLAND_DISPLAY and DISPLAY are both unset).'
      return {
        available: false,
        platform: process.platform,
        sdkVersion: null,
        displayServer: 'none',
        waylandEnabled: false,
        atspiAvailable: false,
        screenCaptureAvailable: false,
        inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
        limitations: [reason],
        reason,
        summary: 'Unavailable (no display server)',
      }
    }

    const displayServer =
      hasWayland && hasX11 ? 'wayland+xwayland' : hasWayland ? 'wayland' : 'x11'

    let driver: CuaDriverLike
    try {
      ;({ driver } = await this.ensureDriver())
    } catch (error) {
      const reason = `Could not load or initialize @trycua/cua-driver native binding: ${errorMessage(error)}`
      return {
        available: false,
        platform: process.platform,
        sdkVersion: null,
        displayServer,
        waylandEnabled: false,
        atspiAvailable: false,
        screenCaptureAvailable: false,
        inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
        limitations: [reason],
        reason,
        summary: 'Unavailable (native SDK binding missing or failed to initialize)',
      }
    }

    const asyncOpts = signal ? { signal } : undefined
    const [metadata, permissions, report, plugin] = await Promise.allSettled([
      driver.metadata(asyncOpts),
      driver.callTool('check_permissions', '{}', asyncOpts),
      driver.callTool('health_report', '{}', asyncOpts),
      probeHyprlandPluginStatus(this.probeDeps, signal),
    ])
    signal?.throwIfAborted()
    if (plugin.status === 'rejected') throw plugin.reason
    const hyprlandPluginState = plugin.value
    const sdkVersion = metadata.status === 'fulfilled' ? metadata.value.driverVersion || null : null
    const limitations: string[] = []
    if (metadata.status === 'rejected') limitations.push(`Driver metadata unavailable: ${errorMessage(metadata.reason)}`)
    let atspiAvailable = false
    let waylandEnabled = false
    let xsendEvent = false
    let screenCaptureAvailable = false
    let windowScopedPointer = false

    try {
      if (permissions.status === 'rejected') throw permissions.reason
      const perms = permissions.value
      if (perms.structuredJson) {
        const parsed = JSON.parse(perms.structuredJson) as Record<string, unknown>
        atspiAvailable = parsed.atspi === true
        waylandEnabled = parsed.wayland_enabled === true
        xsendEvent = parsed.xsend_event === true
      }
    } catch (error) {
      limitations.push(`Permission probe failed: ${errorMessage(error)}`)
    }

    try {
      if (report.status === 'rejected') throw report.reason
      const health = report.value
      if (health.structuredJson) {
        const parsed = JSON.parse(health.structuredJson) as {
          checks?: Array<{ name?: string; status?: string; message?: string; hint?: string; data?: Record<string, unknown> }>
        }
        for (const check of parsed.checks ?? []) {
          if (check.name === 'ax_capability') {
            if (check.status === 'pass') atspiAvailable = true
            else if (check.message) {
              const hint = check.hint ? ` (${check.hint})` : ''
              limitations.push(`Accessibility: ${check.message}${hint}`)
            }
            if (
              check.data?.atspi_bridge_disabled === true ||
              /atspi_bridge_disabled|NO_AT_BRIDGE=1/i.test(`${check.message ?? ''} ${check.hint ?? ''}`)
            ) {
              limitations.push(
                'AT-SPI bridge is disabled (NO_AT_BRIDGE=1); GTK/ATK apps launched with it will expose empty accessibility trees.',
              )
            }
          } else if (check.name === 'screen_capture_capability') {
            if (check.status === 'pass') screenCaptureAvailable = true
            else if (check.message) limitations.push(`Screen capture: ${check.message}`)
          } else if (check.name === 'wayland_backend') {
            const msg = check.message ?? ''
            if (msg.includes('virtual-pointer=true')) windowScopedPointer = true
            if (check.status !== 'pass' && msg) limitations.push(`Wayland backend: ${msg}`)
          }
        }
      }
    } catch (error) {
      limitations.push(`Health probe failed: ${errorMessage(error)}`)
    }

    if (process.env.NO_AT_BRIDGE === '1') {
      const note =
        'Host environment has NO_AT_BRIDGE=1 set; apps inheriting it will not expose AT-SPI controls.'
      if (!limitations.includes(note)) limitations.push(note)
    }

    const hyprlandPlugin = hyprlandPluginState === 'input_available'
    const hyprlandLimitation = hyprlandPluginLimitation(hyprlandPluginState)
    if (hyprlandLimitation) {
      limitations.push(hyprlandLimitation)
    }
    if (hasWayland && !waylandEnabled) {
      limitations.push('Native Wayland backend is disabled; only XWayland windows can be discovered.')
    }
    if (!atspiAvailable) {
      limitations.push('AT-SPI accessibility bus is not reachable; semantic element discovery will be degraded.')
    }
    if (!screenCaptureAvailable) {
      limitations.push('Window screenshot capture is unavailable on this compositor.')
    }

    const available = driver.isAvailable() && (atspiAvailable || screenCaptureAvailable || xsendEvent || hyprlandPlugin)
    const parts: string[] = []
    if (sdkVersion) parts.push(`SDK ${sdkVersion}`)
    parts.push(displayServer)
    parts.push(atspiAvailable ? 'AT-SPI ready' : 'AT-SPI unavailable')
    parts.push(screenCaptureAvailable ? 'capture ready' : 'no capture')
    const hyprlandTag = hyprlandPluginSummaryTag(hyprlandPluginState)
    if (hyprlandTag) parts.push(hyprlandTag)

    return {
      available,
      platform: process.platform,
      sdkVersion,
      displayServer,
      waylandEnabled,
      atspiAvailable,
      screenCaptureAvailable,
      inputModes: {
        accessibility: atspiAvailable,
        windowScopedPointer: windowScopedPointer || xsendEvent || hyprlandPlugin,
        xsendEvent,
        hyprlandPlugin,
      },
      hyprlandPluginState,
      limitations,
      ...(!available ? { reason: limitations[0] ?? 'Desktop automation backend is not available.' } : {}),
      summary: available ? `Ready (${parts.join(' · ')})` : `Unavailable (${limitations[0] ?? 'backend check failed'})`,
    }
  }

  async listApps(signal?: AbortSignal): Promise<DiscoveredApp[]> {
    const { sdk, driver } = await this.ensureDriver()
    const res = await driver.listApps(sdk.ListAppsInput.new({}), signal ? { signal } : undefined)
    const linux = (this.probeDeps.platform ?? process.platform) === 'linux'
    return res.apps.map((app) => ({
      pid: app.pid,
      name: app.name,
      running: app.running,
      active: app.active,
      // Linux list_apps can retain Exec quotes after removing field codes.
      // Only unwrap a single executable. Leave commands with arguments intact.
      ...(app.launchPath
        ? { launchPath: linux ? app.launchPath.replace(/^"([^"\\]+)"(?:\s+%[fFuU])*$/, '$1') : app.launchPath }
        : {}),
      ...(app.kind ? { kind: app.kind } : {}),
    }))
  }

  async listWindows(signal?: AbortSignal): Promise<DiscoveredWindow[]> {
    const { sdk, driver } = await this.ensureDriver()
    const res = await driver.listWindows(sdk.ListWindowsInput.new({}), signal ? { signal } : undefined)
    const windows: DiscoveredWindow[] = []
    for (const win of res.windows) {
      if (win.pid === undefined) continue
      windows.push({
        windowId: win.windowId.toString(),
        pid: win.pid,
        appName: win.appName,
        title: win.title,
        bounds: {
          x: win.bounds.x,
          y: win.bounds.y,
          width: win.bounds.width,
          height: win.bounds.height,
        },
        isOnScreen: win.isOnScreen,
      })
    }
    return windows
  }

  async launchApp(
    input: { name?: string; launchPath?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string; pid?: number } | { ok: false; error: string }> {
    const { driver } = await this.ensureDriver()
    const payload: Record<string, unknown> = {}
    if (input.launchPath) payload.launch_path = input.launchPath
    else if (input.name) payload.name = input.name
    try {
      const result = await driver.callTool('launch_app', JSON.stringify(payload), signal ? { signal } : undefined)
      if (result.isError) {
        return { ok: false, error: result.text || result.errorCode || 'Could not launch application.' }
      }
      let pid: number | undefined
      if (result.structuredJson) {
        try {
          const parsed = JSON.parse(result.structuredJson) as Record<string, unknown>
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            pid = parsed.pid
          }
        } catch {
          // Ignore unparseable structured JSON.
        }
      }
      return { ok: true, text: result.text || 'Application launched.', ...(pid ? { pid } : {}) }
    } catch (error) {
      return { ok: false, error: driverErrorInfo(error).message }
    }
  }

  async getWindowState(
    window: DiscoveredWindow,
    options: {
      includeScreenshot: boolean
      maxElements?: number
      maxDepth?: number
      timeoutMs?: number
      query?: string
      since?: string
    },
    signal?: AbortSignal,
  ): Promise<RawWindowState> {
    const { sdk, driver } = await this.ensureDriver()
    const trimmedId = window.windowId.trim()
    if (!/^\d+$/.test(trimmedId)) {
      throw new Error(`Invalid windowId "${window.windowId}" for getWindowState.`)
    }
    const maxElements = options.maxElements ?? 250
    const maxDepth = options.maxDepth ?? 24
    const timeoutMs = options.timeoutMs ?? 2000
    const query = options.query?.trim() || undefined
    const since = options.since?.trim() || undefined

    const numericId = Number(trimmedId)
    if (!Number.isSafeInteger(numericId)) {
      // Fall back to the UniFFI BigInt surface so 64-bit windowIds are never dropped or truncated.
      const state = await driver.getWindowState(
        sdk.GetWindowStateInput.new({
          pid: window.pid,
          windowId: BigInt(trimmedId),
          includeAccessibilityTree: true,
          includeScreenshot: options.includeScreenshot,
          maxElements,
          maxDepth,
          timeoutMs,
          treeFormat: 'elements',
          ...(query ? { query } : {}),
          ...(since ? { since } : {}),
        }),
        signal ? { signal } : undefined,
      )
      return parseWindowStatePayload(
        state as unknown as Record<string, unknown>,
        state.images,
        window,
        options.includeScreenshot,
      )
    }

    const payload: Record<string, unknown> = {
      pid: window.pid,
      window_id: numericId,
      include_accessibility_tree: true,
      include_screenshot: options.includeScreenshot,
      max_elements: maxElements,
      max_depth: maxDepth,
      timeout_ms: timeoutMs,
      tree_format: 'elements',
      ...(query ? { query } : {}),
      ...(since ? { since } : {}),
    }

    const result = await driver.callTool(
      'get_window_state',
      JSON.stringify(payload),
      signal ? { signal } : undefined,
    )
    if (result.isError) {
      throw new Error(result.text || result.errorCode || 'Could not read window state.')
    }

    const parsed = result.structuredJson ? asRecord(JSON.parse(result.structuredJson)) : null
    if (!parsed) {
      throw new Error(result.text || 'Driver returned empty window state payload.')
    }

    return parseWindowStatePayload(parsed, result.images, window, options.includeScreenshot)
  }

  async clickElement(
    window: DiscoveredWindow,
    elementToken: string,
    options?: { button?: 'left' | 'right' | 'middle'; count?: number; deliveryMode?: ComputerInputDeliveryMode },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    const button =
      options?.button === 'right'
        ? sdk.ClickButton.Right
        : options?.button === 'middle'
          ? sdk.ClickButton.Middle
          : sdk.ClickButton.Left
    const deliveryMode =
      options?.deliveryMode === 'foreground'
        ? sdk.InputDeliveryMode.Foreground
        : sdk.InputDeliveryMode.Background
    try {
      const result = await driver.click(
        sdk.ClickInput.new({
          target: new sdk.ActionTarget.Window({ pid: window.pid, windowId: BigInt(window.windowId) }),
          position: new sdk.ClickPosition.Element({ elementToken }),
          deliveryMode,
          button,
          count: options?.count ?? 1,
        }),
        signal ? { signal } : undefined,
      )
      return toOutcome(result)
    } catch (error) {
      return errorOutcome('accessibility', 'Element click', error)
    }
  }

  async clickCoordinates(
    window: DiscoveredWindow,
    x: number,
    y: number,
    _captureId: string,
    options?: {
      button?: 'left' | 'right' | 'middle'
      count?: number
      deliveryMode?: ComputerInputDeliveryMode
      fromZoom?: boolean
    },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    if (options?.fromZoom) {
      const fgTarget = foregroundWindowTarget(window)
      if (!fgTarget.ok) return fgTarget.outcome
      try {
        const result = await driver.callTool(
          'click',
          JSON.stringify({
            target: fgTarget.target,
            x,
            y,
            from_zoom: true,
            button: options.button ?? 'left',
            count: options.count ?? 1,
            delivery_mode: options.deliveryMode === 'foreground' ? 'foreground' : 'background',
          }),
          signal ? { signal } : undefined,
        )
        return toolResultToOutcome(result)
      } catch (error) {
        return errorOutcome('synthetic_events', 'Zoom coordinate click', error)
      }
    }
    const button =
      options?.button === 'right'
        ? sdk.ClickButton.Right
        : options?.button === 'middle'
          ? sdk.ClickButton.Middle
          : sdk.ClickButton.Left
    const deliveryMode =
      options?.deliveryMode === 'foreground'
        ? sdk.InputDeliveryMode.Foreground
        : sdk.InputDeliveryMode.Background
    try {
      const result = await driver.click(
        sdk.ClickInput.new({
          target: new sdk.ActionTarget.Window({ pid: window.pid, windowId: BigInt(window.windowId) }),
          // `getWindowState` returns a `snapshotId` (e.g. `s00000002`), not a `capture_id`,
          // and `session.ts` already verified snapshot freshness before calling the adapter.
          position: new sdk.ClickPosition.Coordinates({ x, y }),
          deliveryMode,
          button,
          count: options?.count ?? 1,
        }),
        signal ? { signal } : undefined,
      )
      return toOutcome(result)
    } catch (error) {
      return errorOutcome('synthetic_events', 'Coordinate click', error)
    }
  }

  async clickDesktopCoordinates(
    x: number,
    y: number,
    options?: { button?: 'left' | 'right' | 'middle'; count?: number },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    const button =
      options?.button === 'right'
        ? sdk.ClickButton.Right
        : options?.button === 'middle'
          ? sdk.ClickButton.Middle
          : sdk.ClickButton.Left
    try {
      const result = await driver.click(
        sdk.ClickInput.new({
          target: new sdk.ActionTarget.Desktop({ displayId: 'primary' }),
          position: new sdk.ClickPosition.Coordinates({ x: Math.round(x), y: Math.round(y) }),
          deliveryMode: sdk.InputDeliveryMode.Foreground,
          button,
          count: options?.count ?? 1,
        }),
        signal ? { signal } : undefined,
      )
      return toOutcome(result)
    } catch (error) {
      return errorOutcome('global_input', 'Desktop coordinate click', error)
    }
  }

  async setElementValue(
    window: DiscoveredWindow,
    elementToken: string,
    value: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome> {
    const { driver } = await this.ensureDriver()
    const deliveryMode = options?.deliveryMode === 'foreground' ? 'foreground' : 'background'
    const payload: Record<string, unknown> = {
      element_token: elementToken,
      pid: window.pid,
      value,
      delivery_mode: deliveryMode,
    }
    const trimmedId = window.windowId.trim()
    const numericId = Number(trimmedId)
    if (/^\d+$/.test(trimmedId) && Number.isSafeInteger(numericId)) {
      payload.window_id = numericId
    }
    try {
      const result = await driver.callTool(
        'set_value',
        JSON.stringify(payload),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome('accessibility', 'Accessibility set_value', error)
    }
  }

  async typeElement(
    window: DiscoveredWindow,
    elementToken: string,
    text: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome> {
    return this.typeText(window, text, signal, { ...options, elementToken })
  }

  async typeText(
    window: DiscoveredWindow,
    text: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    try {
      if (options?.elementToken || options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const payload: Record<string, unknown> = {
          text,
          delivery_mode: options?.deliveryMode === 'foreground' ? 'foreground' : 'background',
          ...(options.elementToken ? { element_token: options.elementToken, pid: window.pid } : { target: fgTarget.target }),
        }
        const result = await driver.callTool(
          'type_text',
          JSON.stringify(payload),
          signal ? { signal } : undefined,
        )
        return toolResultToOutcome(result)
      }
      const result = await driver.typeText(
        sdk.TypeTextInput.new({
          text,
          target: new sdk.ActionTarget.Window({ pid: window.pid, windowId: BigInt(window.windowId) }),
        }),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome(options?.elementToken ? 'accessibility' : 'synthetic_events', 'Typing', error)
    }
  }

  async pressKey(
    window: DiscoveredWindow,
    key: string,
    modifiers?: string[],
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    try {
      if (options?.elementToken || options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const payload: Record<string, unknown> = {
          key,
          ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
          delivery_mode: options?.deliveryMode === 'foreground' ? 'foreground' : 'background',
          ...(options.elementToken ? { element_token: options.elementToken, pid: window.pid } : { target: fgTarget.target }),
        }
        const result = await driver.callTool(
          'press_key',
          JSON.stringify(payload),
          signal ? { signal } : undefined,
        )
        return toolResultToOutcome(result)
      }
      const result = await driver.pressKey(
        sdk.PressKeyInput.new({
          key,
          ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
          target: new sdk.ActionTarget.Window({ pid: window.pid, windowId: BigInt(window.windowId) }),
        }),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome('synthetic_events', 'Key press', error)
    }
  }

  async scroll(
    window: DiscoveredWindow,
    x: number,
    y: number,
    direction: ComputerScrollDirection,
    amount: number,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    const mappedDirection =
      direction === 'up'
        ? sdk.ScrollDirection.Up
        : direction === 'down'
          ? sdk.ScrollDirection.Down
          : direction === 'left'
            ? sdk.ScrollDirection.Left
            : sdk.ScrollDirection.Right
    try {
      if (options?.elementToken || options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const payload: Record<string, unknown> = {
          direction,
          by: 'line',
          amount: Math.max(1, Math.round(amount)),
          delivery_mode: options?.deliveryMode === 'foreground' ? 'foreground' : 'background',
          ...(options.elementToken
            ? { element_token: options.elementToken, pid: window.pid }
            : { x, y, target: fgTarget.target }),
        }
        const result = await driver.callTool(
          'scroll',
          JSON.stringify(payload),
          signal ? { signal } : undefined,
        )
        return toolResultToOutcome(result)
      }
      const result = await driver.scroll(
        sdk.ScrollInput.new({
          x,
          y,
          direction: mappedDirection,
          by: sdk.ScrollBy.Line,
          amount: BigInt(Math.max(1, Math.round(amount))),
          target: new sdk.ActionTarget.Window({ pid: window.pid, windowId: BigInt(window.windowId) }),
        }),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome(options?.elementToken ? 'accessibility' : 'synthetic_events', 'Scroll', error)
    }
  }

  async invokeMenu(
    window: DiscoveredWindow,
    menuPath: string[],
    options?: { deliveryMode?: ComputerInputDeliveryMode },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    const deliveryMode =
      options?.deliveryMode === 'foreground'
        ? sdk.InputDeliveryMode.Foreground
        : sdk.InputDeliveryMode.Background
    try {
      const result = await driver.invokeMenu(
        sdk.InvokeMenuInput.new({
          pid: window.pid,
          windowId: BigInt(window.windowId),
          path: menuPath,
          deliveryMode,
        }),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome('accessibility', 'Menu invocation', error)
    }
  }

  async verifyState(
    window: DiscoveredWindow,
    predicate: ComputerVerifyPredicate,
    options?: { timeoutMs?: number; stableSamples?: number },
    signal?: AbortSignal,
  ): Promise<ComputerVerifyResult> {
    if ((predicate as { exists?: boolean }).exists === false) {
      return {
        status: 'unknown',
        stable: false,
        elapsedMs: 0,
        samples: 0,
        details: ['exists: false is unsupported by the desktop driver; absence cannot be proven.'],
      }
    }
    const { sdk, driver } = await this.ensureDriver()
    const selector = sdk.ElementSelector.new({
      ...(predicate.role ? { role: predicate.role } : {}),
      ...(predicate.labelContains ? { labelContains: predicate.labelContains } : {}),
    })
    const elementPredicate = sdk.ElementPredicate.new({
      selector,
      ...(predicate.exists === true ? { exists: true } : {}),
      ...(predicate.valueEquals !== undefined ? { valueEquals: predicate.valueEquals } : {}),
      ...(predicate.enabled !== undefined ? { enabled: predicate.enabled } : {}),
      ...(predicate.selected !== undefined ? { selected: predicate.selected } : {}),
    })
    try {
      const result = await driver.verifyState(
        sdk.VerifyStateInput.new({
          pid: BigInt(window.pid),
          windowId: BigInt(window.windowId),
          expect: [sdk.StatePredicate.new({ element: elementPredicate })],
          timeoutMs: BigInt(Math.max(0, Math.min(5000, Math.round(options?.timeoutMs ?? 800)))),
          stableSamples: BigInt(Math.max(1, Math.min(5, Math.round(options?.stableSamples ?? 1)))),
        }),
        signal ? { signal } : undefined,
      )
      const ver = result.verification
      if (!ver) {
        return {
          status: 'unknown',
          stable: false,
          elapsedMs: 0,
          samples: 0,
          details: result.text ? [redactSecrets(result.text).text] : ['No verification output returned.'],
        }
      }
      const status = ver.status === 0 ? 'satisfied' : ver.status === 1 ? 'unsatisfied' : 'unknown'
      const details = ver.predicates.map((p) => {
        const pStatus = p.status === 0 ? 'satisfied' : p.status === 1 ? 'unsatisfied' : 'unknown'
        return p.observedJson ? `${pStatus}: ${sanitizeObservedJson(p.observedJson)}` : pStatus
      })
      return {
        status,
        stable: ver.stable,
        elapsedMs: Number(ver.elapsedMs),
        samples: Number(ver.samples),
        details,
      }
    } catch (error) {
      return {
        status: 'unknown',
        stable: false,
        elapsedMs: 0,
        samples: 0,
        details: [driverErrorInfo(error).message],
      }
    }
  }

  async zoomRegion(
    window: DiscoveredWindow,
    region: ComputerZoomRegion,
    signal?: AbortSignal,
  ): Promise<ComputerZoomResult | { ok: false; error: string }> {
    const { driver } = await this.ensureDriver()
    const fgTarget = foregroundWindowTarget(window)
    if (!fgTarget.ok) return { ok: false, error: fgTarget.outcome.summary }
    try {
      const result = await driver.callTool(
        'zoom',
        JSON.stringify({
          pid: window.pid,
          window_id: fgTarget.target.window_id,
          x1: Math.round(region.x1),
          y1: Math.round(region.y1),
          x2: Math.round(region.x2),
          y2: Math.round(region.y2),
        }),
        signal ? { signal } : undefined,
      )
      if (result.isError) {
        return { ok: false, error: result.text || result.errorCode || 'Zoom capture failed.' }
      }
      const img = result.images[0]
      if (!img?.dataBase64) {
        return { ok: false, error: 'Zoom returned no image.' }
      }
      const parsed = result.structuredJson ? asRecord(JSON.parse(result.structuredJson)) : null
      const width = typeof parsed?.width === 'number' ? parsed.width : undefined
      const height = typeof parsed?.height === 'number' ? parsed.height : undefined
      return {
        ok: true,
        mimeType: normalizeMime(img.mimeType),
        data: img.dataBase64,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        region,
      }
    } catch (error) {
      return { ok: false, error: driverErrorInfo(error).message }
    }
  }

  async clipboardReadText(signal?: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const { sdk, driver } = await this.ensureDriver()
    const isEmptySeatClipboard = (msg: string) => /clipboard(?: of the requested seat)? is empty/i.test(msg)
    try {
      const result = await driver.clipboardRead(
        sdk.ClipboardReadInput.new({ includeText: true }),
        signal ? { signal } : undefined,
      )
      if (result.isError) {
        const msg = result.text || 'Could not read clipboard.'
        if (isEmptySeatClipboard(msg)) return { ok: true, text: '' }
        return { ok: false, error: msg }
      }
      const parsed = result.structuredJson ? asRecord(JSON.parse(result.structuredJson)) : null
      const text = typeof parsed?.text === 'string' ? parsed.text : ''
      return { ok: true, text }
    } catch (error) {
      const msg = driverErrorInfo(error).message
      if (isEmptySeatClipboard(msg)) return { ok: true, text: '' }
      return { ok: false, error: msg }
    }
  }

  async clipboardWriteText(text: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; error: string }> {
    const { sdk, driver } = await this.ensureDriver()
    try {
      const result = await driver.clipboardWrite(
        sdk.ClipboardWriteInput.new({ text }),
        signal ? { signal } : undefined,
      )
      if (result.isError) return { ok: false, error: result.text || 'Could not write clipboard.' }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: driverErrorInfo(error).message }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const driver = this.driver
    this.driver = null
    if (!driver) return
    try {
      await driver.shutdown()
    } finally {
      if ('uniffiDestroy' in driver && typeof (driver as { uniffiDestroy?: unknown }).uniffiDestroy === 'function') {
        ;(driver as { uniffiDestroy: () => void }).uniffiDestroy()
      }
    }
  }
}

/**
 * Probes host Computer Use capability, reusing the active ComputerManager when enabled
 * or performing a short-lived CuaDriverAdapter probe when disabled.
 */
export async function probeComputerStatus(
  computer?: {
    probe(signal?: AbortSignal, options?: { fresh?: boolean }): Promise<ComputerCapabilityStatus>
  } | null,
  signal?: AbortSignal,
  options?: { fresh?: boolean },
): Promise<ComputerCapabilityStatus> {
  if (computer) {
    return computer.probe(signal, options)
  }
  const adapter = new CuaDriverAdapter()
  try {
    return await adapter.probe(signal)
  } finally {
    await adapter.close()
  }
}
