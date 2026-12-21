import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  ActionResult,
  CuaDriverLike,
  ToolResult as DriverToolResult,
} from '@trycua/cua-driver'
import { errorMessage } from '../../util/errors.js'
import type { ImageMime } from '../providers/types.js'
import type {
  ComputerActionCompletion,
  ComputerActionEffect,
  ComputerActionOutcome,
  ComputerCapabilityStatus,
  ComputerDriverAdapter,
  ComputerInputDeliveryMode,
  ComputerScrollDirection,
  DiscoveredApp,
  DiscoveredWindow,
  HyprlandPluginState,
  RawWindowState,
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

function driverErrorInfo(error: unknown): {
  code?: string
  message: string
  hint?: string
  completion: ComputerActionCompletion
} {
  if (error && typeof error === 'object' && 'inner' in error) {
    const inner = (error as { inner?: unknown }).inner
    if (inner && typeof inner === 'object') {
      const rec = inner as Record<string, unknown>
      const code = typeof rec.code === 'string' && rec.code.trim() ? rec.code.trim() : undefined
      const hint = typeof rec.hint === 'string' && rec.hint.trim() ? rec.hint.trim() : undefined
      const reason = [rec.message, rec.reason]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' — ')
      // ActionCompletion enum in @trycua/cua-driver: 0 = NotStarted, 1 = Completed, 2 = Unknown
      const rawCompletion = rec.completion
      const completion: ComputerActionCompletion =
        rawCompletion === 0
          ? 'not_started'
          : rawCompletion === 1
            ? 'completed'
            : 'unknown'
      return {
        ...(code ? { code } : {}),
        message: reason || hint || code || errorMessage(error),
        ...(hint && hint !== reason ? { hint } : {}),
        completion,
      }
    }
  }
  return { message: errorMessage(error), completion: 'unknown' }
}

function errorOutcome(route: string, label: string, error: unknown): ComputerActionOutcome {
  const info = driverErrorInfo(error)
  return {
    effect: info.completion === 'unknown' ? 'unverifiable' : 'refused',
    completion: info.completion,
    route,
    summary: `${label} ${info.completion === 'unknown' ? 'outcome unknown' : 'refused'}: ${info.message}`,
    uncertain: info.completion === 'unknown',
    ...(info.code ? { errorCode: info.code } : {}),
    error: info.message,
    ...(/background_unavailable.*primary_target_busy/i.test(info.message)
      ? { hint: 'The target is busy. Check its current state before retrying. Prefer an accessibility ref or ask to bring the window forward.' }
      : info.hint ? { hint: info.hint } : {}),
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

function completionForEffect(effect: ComputerActionEffect): ComputerActionCompletion {
  if (effect === 'confirmed') return 'completed'
  if (effect === 'refused') return 'not_started'
  return 'unknown'
}

function toOutcome(result: ActionResult): ComputerActionOutcome {
  const effect = mapEffect(result.effect)
  const route = mapRoute(result.route)
  const completion = completionForEffect(effect)
  const uncertain = completion === 'unknown'
  const errorCode = result.error?.code?.trim() || undefined
  const errorHint = result.error?.hint?.trim() || undefined
  const topHint = result.hint?.trim() || undefined
  const summaryText = result.summary?.trim() || undefined
  const reason = summaryText ?? errorHint ?? (errorCode ? `Refused (${errorCode}).` : undefined)
  const hint = topHint && topHint !== reason ? topHint : errorHint && errorHint !== reason ? errorHint : undefined
  return {
    effect,
    completion,
    route,
    summary: reason ?? (effect === 'refused' ? 'Action refused.' : `Action ${effect} via ${route}.`),
    uncertain,
    ...(errorCode ? { errorCode } : {}),
    ...(effect === 'refused' && reason ? { error: reason } : {}),
    ...(hint ? { hint } : {}),
  }
}

function toolResultToOutcome(result: DriverToolResult): ComputerActionOutcome {
  if (result.action) return toOutcome(result.action)
  if (result.structuredJson) {
    try {
      const parsed = JSON.parse(result.structuredJson) as Record<string, unknown>
      if (typeof parsed.effect === 'string') {
        const effect = mapEffect(parsed.effect)
        const route = mapRoute(typeof parsed.route === 'string' ? parsed.route : undefined)
        const completion = completionForEffect(effect)
        const errObj = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null
        const errorCode =
          (typeof errObj?.code === 'string' && errObj.code.trim() ? errObj.code.trim() : undefined) ??
          (typeof result.errorCode === 'string' && result.errorCode.trim() ? result.errorCode.trim() : undefined)
        const errHint = typeof errObj?.hint === 'string' && errObj.hint.trim() ? errObj.hint.trim() : undefined
        const topHint = typeof parsed.hint === 'string' && parsed.hint.trim() ? parsed.hint.trim() : undefined
        const summaryText =
          (typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : undefined) ??
          (result.text?.trim() || undefined)
        const reason = summaryText ?? errHint ?? (errorCode ? `Refused (${errorCode}).` : undefined)
        const hint = topHint && topHint !== reason ? topHint : errHint && errHint !== reason ? errHint : undefined
        return {
          effect,
          completion,
          route,
          summary: reason ?? (effect === 'refused' ? 'Action refused.' : `Action ${effect} via ${route}.`),
          uncertain: completion === 'unknown',
          ...(errorCode ? { errorCode } : {}),
          ...(effect === 'refused' && reason ? { error: reason } : {}),
          ...(hint ? { hint } : {}),
        }
      }
    } catch {
      // Fall through to plain text interpretation.
    }
  }
  if (result.isError) {
    const errorCode = result.errorCode?.trim() || undefined
    const reason = result.text?.trim() || (errorCode ? `Action refused (${errorCode}).` : 'Action refused by desktop driver.')
    return {
      effect: 'refused',
      completion: 'not_started',
      route: 'unknown',
      summary: reason,
      uncertain: false,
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
          checks?: Array<{ name?: string; status?: string; message?: string }>
        }
        for (const check of parsed.checks ?? []) {
          if (check.name === 'ax_capability') {
            if (check.status === 'pass') atspiAvailable = true
            else if (check.message) limitations.push(`Accessibility: ${check.message}`)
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
    return res.apps.map((app) => ({
      pid: app.pid,
      name: app.name,
      running: app.running,
      active: app.active,
      ...(app.launchPath ? { launchPath: app.launchPath } : {}),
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
    options: { includeScreenshot: boolean; maxElements?: number; maxDepth?: number; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<RawWindowState> {
    const { sdk, driver } = await this.ensureDriver()
    const state = await driver.getWindowState(
      sdk.GetWindowStateInput.new({
        pid: window.pid,
        windowId: BigInt(window.windowId),
        includeAccessibilityTree: true,
        includeScreenshot: options.includeScreenshot,
        maxElements: options.maxElements ?? 120,
        maxDepth: options.maxDepth ?? 12,
        timeoutMs: options.timeoutMs ?? 2000,
        treeFormat: 'both',
      }),
      signal ? { signal } : undefined,
    )

    const img = state.images[0]
    const screenshot =
      options.includeScreenshot && img?.dataBase64
        ? {
            mimeType: normalizeMime(img.mimeType ?? state.screenshotMimeType),
            data: img.dataBase64,
            width: state.screenshotWidth ?? window.bounds.width,
            height: state.screenshotHeight ?? window.bounds.height,
            frameValid: state.screenshotFrameValid !== false,
          }
        : undefined

    const sensitiveObsPattern = /\b(password|passcode|pin|secret|otp|one[- ]time|cvv|cvc|card number)\b/i
    const observationsText =
      state.observations && state.observations.length > 0
        ? state.observations
            .slice(0, 60)
            .map((obs) => {
              const bits = [obs.role]
              if (obs.label) bits.push(`"${obs.label}"`)
              if (obs.value) {
                const isSensitive =
                  obs.role.toLowerCase().includes('password') || sensitiveObsPattern.test(obs.label ?? '')
                bits.push(isSensitive ? '[filled]' : `=${obs.value}`)
              }
              return bits.join(' ')
            })
            .join('\n')
        : undefined

    return {
      snapshotId: state.snapshotId ?? `snap-${Date.now()}`,
      pid: state.pid,
      windowId: state.windowId.toString(),
      appName: state.appName ?? window.appName,
      windowTitle: state.windowTitle ?? window.title,
      ...(state.treeMarkdown ? { treeMarkdown: state.treeMarkdown } : {}),
      elements: (state.elements ?? []).map((el) => ({
        elementIndex: el.elementIndex,
        role: el.role,
        depth: el.depth,
        ...(el.elementToken ? { elementToken: el.elementToken } : {}),
        ...(el.label !== undefined ? { label: el.label } : {}),
        ...(el.value !== undefined && !el.isPassword ? { value: el.value } : {}),
        ...(el.enabled !== undefined ? { enabled: el.enabled } : {}),
        ...(el.selected !== undefined ? { selected: el.selected } : {}),
        ...(el.isPassword !== undefined ? { isPassword: el.isPassword } : {}),
        ...(el.actions ? { actions: el.actions } : {}),
        ...(el.frame
          ? {
              frame: {
                x: el.frame.x,
                y: el.frame.y,
                width: el.frame.w,
                height: el.frame.h,
              },
            }
          : {}),
      })),
      ...(observationsText ? { observationsText } : {}),
      degraded: state.degraded === true,
      ...(state.degradedReason ? { degradedReason: state.degradedReason } : {}),
      truncated: state.truncated === true,
      ...(state.truncationReason ? { truncationReason: state.truncationReason } : {}),
      ...(screenshot ? { screenshot } : {}),
    }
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

  async setElementValue(
    window: DiscoveredWindow,
    elementToken: string,
    value: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome> {
    const { driver } = await this.ensureDriver()
    const deliveryMode = options?.deliveryMode === 'foreground' ? 'foreground' : 'background'
    try {
      const result = await driver.callTool(
        'set_value',
        JSON.stringify({
          element_token: elementToken,
          pid: window.pid,
          value,
          delivery_mode: deliveryMode,
        }),
        signal ? { signal } : undefined,
      )
      return toolResultToOutcome(result)
    } catch (error) {
      return errorOutcome('accessibility', 'Accessibility set_value', error)
    }
  }

  async typeText(
    window: DiscoveredWindow,
    text: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    try {
      if (options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const result = await driver.callTool(
          'type_text',
          JSON.stringify({
            text,
            target: fgTarget.target,
            delivery_mode: 'foreground',
          }),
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
      return errorOutcome('synthetic_events', 'Typing', error)
    }
  }

  async pressKey(
    window: DiscoveredWindow,
    key: string,
    modifiers?: string[],
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome> {
    const { sdk, driver } = await this.ensureDriver()
    try {
      if (options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const result = await driver.callTool(
          'press_key',
          JSON.stringify({
            key,
            ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
            target: fgTarget.target,
            delivery_mode: 'foreground',
          }),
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
    options?: { deliveryMode?: ComputerInputDeliveryMode },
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
      if (options?.deliveryMode === 'foreground') {
        const fgTarget = foregroundWindowTarget(window)
        if (!fgTarget.ok) return fgTarget.outcome
        const result = await driver.callTool(
          'scroll',
          JSON.stringify({
            x,
            y,
            direction,
            by: 'line',
            amount: Math.max(1, Math.round(amount)),
            target: fgTarget.target,
            delivery_mode: 'foreground',
          }),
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
      return errorOutcome('synthetic_events', 'Scroll', error)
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
