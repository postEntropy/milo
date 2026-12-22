import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { errorMessage } from '../../util/errors.js'
import { driverErrorInfo, hyprlandPluginLimitation, hyprlandRefusalGuidance, inspectProcessA11yEnv, isSensitiveElement, sanitizeDesktopTreeText } from './adapter.js'
import { classifyComputerFailure } from './classify.js'
import {
  focusHyprlandWindow,
  inspectHyprlandWindowWorkspace,
  isHyprlandShortcutFallbackAvailable,
  sendHyprlandShortcut,
  type HyprlandShortcutSender,
  type HyprlandWindowFocuser,
  type HyprlandWorkspaceInspector,
} from './hyprland-shortcut.js'
import type {
  ComputerActionOutcome,
  ComputerCapabilityStatus,
  ComputerDriverAdapter,
  ComputerFacts,
  ComputerInputDeliveryMode,
  ComputerScrollDirection,
  ComputerVerifyPredicate,
  ComputerVerifyResult,
  ComputerZoomRegion,
  ComputerZoomResult,
  DiscoveredApp,
  DiscoveredWindow,
  RawWindowState,
  WindowElementRef,
  WindowPopupInfo,
  WindowScreenshot,
} from './types.js'

export interface BoundSnapshot {
  captureId: string
  capturedAt: number
  window: DiscoveredWindow
  elements: Map<string, WindowElementRef>
  elementList: WindowElementRef[]
  treeText: string
  observationsText?: string
  totalElementCount?: number
  returnedElementCount?: number
  filteredElementCount?: number
  elementsComplete?: boolean
  degraded: boolean
  degradedReason?: string
  truncated: boolean
  truncationReason?: string
  truncationHint?: string
  sinceStatus?: string
  treeDiff?: string
  popups?: WindowPopupInfo[]
  dialogs?: WindowPopupInfo[]
  query?: string
  maxElements?: number
  screenshot?: WindowScreenshot
}

interface TurnLease {
  turnId: string
  sessionId?: string
  window: DiscoveredWindow
  /** Snapshot from the most recent observation; cleared on every action and replaced on every snapshot. */
  snapshot: BoundSnapshot | null
  /** Monotonic ref counter so an earlier ref string can never match a later snapshot. */
  nextRef: number
  /** Child popup/dialog windowIds explicitly reported by the driver for the bound window's pid. */
  allowedChildWindowIds: Set<string>
  unsupportedLayoutWindows: Set<string>
  lastZoom?: {
    zoomId: string
    windowId: string
    parentCaptureId: string | null
    region: ComputerZoomRegion
    outputWidth: number
    outputHeight: number
  }
  revoked: boolean
}

export type OpenTargetResolution =
  | { kind: 'exact'; window: DiscoveredWindow }
  | { kind: 'ambiguous'; candidates: DiscoveredWindow[] }
  | { kind: 'launch'; app: string; launchPath?: string }
  | { kind: 'not_found'; message: string }

export type PendingOpenTarget =
  | { kind: 'exact'; window: DiscoveredWindow }
  | { kind: 'launch'; app: string; launchPath?: string }

export interface PlannedActionStepCheck {
  captureId: string | null
  zoomId?: string
  elementRef?: string
  elementToken?: string
  elementRole?: string
  elementLabel?: string
}

export interface PlannedActionCheck {
  ok: true
  window: DiscoveredWindow
  captureId: string | null
  elementRef?: string
  elementToken?: string
  elementRole?: string
  elementLabel?: string
  stepChecks?: PlannedActionStepCheck[]
  summary: string
}

export interface PlannedActionFailure {
  ok: false
  error: string
}

export const MAX_ACT_BATCH_STEPS = 10
export const DEFAULT_MAX_ELEMENTS = 250
export const DEFAULT_MAX_DEPTH = 24
export const MAX_MENU_PATH_DEPTH = 16
const LAZY_ATSPI_RETRY_DELAY_MS = 300

export interface ComputerActStepInput {
  action: 'click' | 'type' | 'press' | 'scroll' | 'menu'
  ref?: string
  x?: number
  y?: number
  captureId?: string
  fromZoom?: boolean
  button?: 'left' | 'right' | 'middle'
  count?: number
  text?: string
  key?: string
  modifiers?: string[]
  direction?: ComputerScrollDirection
  amount?: number
  menuPath?: string[]
  deliveryMode?: ComputerInputDeliveryMode
}

export interface ComputerVerifyRequest extends ComputerVerifyPredicate {
  timeoutMs?: number
  stableSamples?: number
}

export interface ComputerActInput extends Partial<ComputerActStepInput> {
  steps?: ComputerActStepInput[]
  includeScreenshot?: boolean
  verify?: ComputerVerifyRequest
  windowId?: string
}

export interface ComputerObservationResult {
  window: DiscoveredWindow
  snapshot: BoundSnapshot
  insufficientEvidence?: string
  inputLimitations?: string[]
}

export interface ComputerActStepOutcome {
  step: number
  action: ComputerActStepInput['action']
  outcome: ComputerActionOutcome
  recoveredStaleRef?: boolean
}

export interface ComputerActResult {
  window: DiscoveredWindow
  outcome: ComputerActionOutcome
  stepOutcomes?: ComputerActStepOutcome[]
  stoppedEarly?: boolean
  usedPixelCoords?: boolean
  recoveredStaleRef?: boolean
  verification?: ComputerVerifyResult
  snapshot: BoundSnapshot | null
  refreshError?: string
  insufficientEvidence?: string
}

const INPUT_ROUTE_REFUSAL_RE = /background|input[_ -]?route|hyprland|wayland|compositor|plugin|unsupported|no[_ -]?route|shortcut|synthetic|client_xwayland|client_not_bound|client_drops_background_keys|primary_target_busy|stale_target|popup_keyboard_grab|window_not_key/i
const WORKSPACE_REFUSAL_RE = /primary_target_busy|foreground_unavailable|background_unavailable|foreground_primary_binding/i
const FOREGROUND_PRIMARY_BINDING_RE = /\bforeground_primary_binding\b/i

function isMissingChildWindowError(error: unknown): boolean {
  const info = driverErrorInfo(error)
  const message = errorMessage(error).trim()
  const structured = typeof error === 'object' && error !== null ? error as { code?: unknown; errorCode?: unknown } : undefined
  if ([info.code, structured?.code, structured?.errorCode, message].some((code) => code === 'window_not_found' || code === 'window_closed')) return true
  return /\b(?:(?:(?:popup|dialog)\s+)?window|popup|dialog)(?:\s+(?:id\s*)?\d+)?\s+(?:is\s+|was\s+|has\s+)?(?:closed|missing|not found|no longer exists|disappeared)\b|\bno such (?:window|popup|dialog)\b/i.test(message)
}

/**
 * Resolves a safe window-local screenshot pixel center for an element lacking
 * an AT-SPI `elementToken`. Prefers `screenshotFrame` directly; falls back to
 * converting desktop `frame` only when `windowBounds` and scale are valid and
 * consistent and the resulting point lies inside the capture.
 */
export function resolveElementClickPoint(
  element: Pick<WindowElementRef, 'ref' | 'frame' | 'screenshotFrame'>,
  screenshot: WindowScreenshot | undefined,
): { ok: true; x: number; y: number } | { ok: false; error: string } {
  if (!screenshot?.frameValid || screenshot.width <= 0 || screenshot.height <= 0) {
    return {
      ok: false,
      error: `Element ${element.ref} has no valid window screenshot to ground pixel coordinates.`,
    }
  }
  if (element.screenshotFrame) {
    const sf = element.screenshotFrame
    if (sf.width <= 0 || sf.height <= 0) {
      return { ok: false, error: `Element ${element.ref} has an empty screenshot frame.` }
    }
    const cx = Math.round(sf.x + sf.width / 2)
    const cy = Math.round(sf.y + sf.height / 2)
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx < 0 || cy < 0 || cx >= screenshot.width || cy >= screenshot.height) {
      return {
        ok: false,
        error: `Element ${element.ref} center (${cx}, ${cy}) falls outside the screenshot (${screenshot.width}x${screenshot.height}).`,
      }
    }
    return { ok: true, x: cx, y: cy }
  }

  const f = element.frame
  const wb = screenshot.windowBounds
  if (!f || f.width <= 0 || f.height <= 0) {
    return {
      ok: false,
      error: `Element ${element.ref} has no accessibility action token and no valid capture coordinates.`,
    }
  }
  if (!wb || wb.width <= 0 || wb.height <= 0) {
    return {
      ok: false,
      error: `Element ${element.ref} only provides desktop-space bounds without windowBounds metadata, so it cannot be safely mapped to window screenshot pixels.`,
    }
  }

  const scaleX = screenshot.width / wb.width
  const scaleY = screenshot.height / wb.height
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
    return { ok: false, error: `Window capture scale is invalid for element ${element.ref}.` }
  }
  const declaredScale = screenshot.scale && screenshot.scale > 0 ? screenshot.scale : undefined
  if (Math.abs(scaleX - scaleY) / Math.max(scaleX, scaleY) > 0.05) {
    return {
      ok: false,
      error: `Window capture aspect ratio disagrees with windowBounds (scaleX=${scaleX.toFixed(3)}, scaleY=${scaleY.toFixed(3)}); refusing coordinate click for ${element.ref}.`,
    }
  }
  if (declaredScale !== undefined && Math.abs(scaleX - declaredScale) / Math.max(scaleX, declaredScale) > 0.05) {
    return {
      ok: false,
      error: `Window capture scale (${declaredScale.toFixed(3)}) disagrees with bounds ratio (${scaleX.toFixed(3)}); refusing coordinate click for ${element.ref}.`,
    }
  }

  const localX = (f.x + f.width / 2 - wb.x) * scaleX
  const localY = (f.y + f.height / 2 - wb.y) * scaleY
  const cx = Math.round(localX)
  const cy = Math.round(localY)
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx < 0 || cy < 0 || cx >= screenshot.width || cy >= screenshot.height) {
    return {
      ok: false,
      error: `Mapped center (${cx}, ${cy}) for ${element.ref} falls outside the screenshot (${screenshot.width}x${screenshot.height}).`,
    }
  }
  return { ok: true, x: cx, y: cy }
}

function normalizeActSteps(
  input: ComputerActInput,
): { ok: true; steps: ComputerActStepInput[] } | { ok: false; error: string } {
  if (input.steps !== undefined) {
    if (input.action !== undefined) {
      return { ok: false, error: 'Provide either action or steps, not both.' }
    }
    if (!Array.isArray(input.steps) || input.steps.length === 0) {
      return { ok: false, error: 'steps must contain at least one action.' }
    }
    if (input.steps.length > MAX_ACT_BATCH_STEPS) {
      return { ok: false, error: `Batched computer_act supports at most ${MAX_ACT_BATCH_STEPS} steps (received ${input.steps.length}).` }
    }
    return { ok: true, steps: input.steps }
  }
  if (input.action !== undefined) {
    return { ok: true, steps: [input as ComputerActStepInput] }
  }
  return { ok: false, error: 'Provide either action or steps.' }
}

function isRelevantInputRefusal(outcome: ComputerActionOutcome, input: ComputerActStepInput): boolean {
  if (outcome.effect !== 'refused') return false
  if (input.action === 'press' || input.action === 'scroll' || input.action === 'menu' || (input.action === 'click' && typeof input.x === 'number')) {
    return true
  }
  if (outcome.route !== 'accessibility') return true
  const text = [outcome.errorCode, outcome.error, outcome.summary].filter(Boolean).join(' ')
  return INPUT_ROUTE_REFUSAL_RE.test(text)
}

const EDITABLE_TEXT_ROLES = new Set([
  'text',
  'text box',
  'textbox',
  'entry',
  'text field',
  'textfield',
  'text area',
  'textarea',
  'search box',
  'searchbox',
  'combo box',
  'combobox',
  'spin button',
  'spinbutton',
  'document text',
  'edit',
  'input',
  'terminal',
])

export function isEditableTextElement(el: WindowElementRef): boolean {
  if (el.enabled === false) return false
  return EDITABLE_TEXT_ROLES.has(el.role.trim().toLowerCase())
}

function canTypeWithoutRef(
  snap: BoundSnapshot | null,
  deliveryMode: ComputerInputDeliveryMode,
): boolean {
  return Boolean(
    deliveryMode === 'foreground' &&
    snap &&
    snap.degraded &&
    !snap.elementList.some((el) => isEditableTextElement(el)),
  )
}

function missingTypeRefError(snap: BoundSnapshot | null, deliveryMode: ComputerInputDeliveryMode): string {
  const base = 'type requires a current editable element ref from the latest snapshot. Call computer_snapshot and pass ref.'
  if (snap?.degraded && deliveryMode !== 'foreground' && !snap.elementList.some((el) => isEditableTextElement(el))) {
    return `${base} When the accessibility tree is degraded with no editable refs, click the field and retry type with delivery_mode: "foreground" (only if the user allows bringing the window forward).`
  }
  return base
}

function cancelledOutcome(): ComputerActionOutcome {
  return {
    effect: 'refused',
    completion: 'not_started',
    route: 'driver',
    summary: 'The desktop action was cancelled.',
    uncertain: false,
  }
}
function windowLabel(win: Pick<DiscoveredWindow, 'appName' | 'title' | 'pid' | 'windowId'>): string {
  const title = win.title.trim() ? `"${win.title.trim()}"` : '(untitled window)'
  return `${title} (${win.appName}, pid ${win.pid}, id ${win.windowId})`
}

/** Strips leading unsaved/dirty marker prefixes (e.g. `* `, `• `, `● `) for bound-window identity checks. */
function normalizeWindowTitleForIdentity(title: string): string {
  return title.trim().replace(/^(?:[*•●]\s*)+/, '').trim()
}

function isUserApp(app: DiscoveredApp): boolean {
  if (app.launchPath) return true
  if (app.kind && app.kind !== 'kernel') return true
  if (app.pid <= 2) return false
  if (app.name.startsWith('kworker/') || app.name.startsWith('kthread') || app.name.startsWith('rcu_') || app.name.startsWith('migration/')) {
    return false
  }
  return app.active || app.running
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\.desktop$/i, '')
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

function executableBasename(launchPath: string | undefined): string | null {
  if (!launchPath?.trim()) return null
  const first = launchPath.trim().split(/\s+/)[0] ?? ''
  if (!first) return null
  return normalizeToken(path.basename(first))
}

/**
 * Checks whether a newly opened window can be confidently associated with the
 * app the person approved for launch. Prevents binding an unrelated window that
 * happens to open first while waiting for the launched app.
 */
function windowMatchesLaunchedApp(
  win: DiscoveredWindow,
  launch: { name: string; launchPath?: string; pid?: number },
): boolean {
  if (launch.pid !== undefined && win.pid === launch.pid) return true
  const app = normalizeToken(win.appName)
  if (!app) return false

  const expected = new Set<string>()
  const normName = normalizeToken(launch.name)
  if (normName) expected.add(normName)
  const base = executableBasename(launch.launchPath)
  if (base) expected.add(base)

  const appLastSegment = app.includes('.') ? app.slice(app.lastIndexOf('.') + 1) : app
  for (const candidate of expected) {
    if (app === candidate || appLastSegment === candidate) return true
    if (candidate.includes('.') && candidate.slice(candidate.lastIndexOf('.') + 1) === appLastSegment) {
      return true
    }
  }
  return false
}

/**
 * Serializes desktop operations across Sessions and enforces Milo's turn-scoped
 * window binding, authorization re-checks, and ref expiry.
 */
export class ComputerManager {
  private readonly adapter: ComputerDriverAdapter
  private cachedStatus: ComputerCapabilityStatus | null = null
  private leases = new Map<string, TurnLease>()
  private pendingOpens = new Map<string, PendingOpenTarget>()
  private pendingActions = new Map<string, { planned: PlannedActionCheck; requireTitleMatch: boolean }>()
  private queue: Promise<void> = Promise.resolve()
  private readonly hyprlandShortcut: HyprlandShortcutSender
  private readonly hyprlandFallbackAvailable: () => boolean
  private readonly hyprlandWindowFocuser: HyprlandWindowFocuser
  private readonly hyprlandWorkspaceInspector: HyprlandWorkspaceInspector

  constructor(
    adapter: ComputerDriverAdapter,
    options?: {
      sendHyprlandShortcut?: HyprlandShortcutSender
      hyprlandFallbackAvailable?: () => boolean
      hyprlandWindowFocuser?: HyprlandWindowFocuser
      hyprlandWorkspaceInspector?: HyprlandWorkspaceInspector
    },
  ) {
    this.adapter = adapter
    this.hyprlandShortcut = options?.sendHyprlandShortcut ?? sendHyprlandShortcut
    this.hyprlandFallbackAvailable = options?.hyprlandFallbackAvailable ?? isHyprlandShortcutFallbackAvailable
    this.hyprlandWindowFocuser = options?.hyprlandWindowFocuser ?? focusHyprlandWindow
    this.hyprlandWorkspaceInspector = options?.hyprlandWorkspaceInspector ?? inspectHyprlandWindowWorkspace
  }

  /** Serializes every desktop operation across all Sessions in FIFO order. */
  private runExclusive<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      if (signal?.aborted) {
        const err = new Error('The turn was stopped before the desktop operation ran.')
        err.name = 'AbortError'
        throw err
      }
      return fn()
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async probe(signal?: AbortSignal, options?: { fresh?: boolean }): Promise<ComputerCapabilityStatus> {
    if (!options?.fresh && this.cachedStatus?.available) return this.cachedStatus
    const status = await this.adapter.probe(signal)
    this.cachedStatus = status
    return status
  }

  facts(turnId?: string): ComputerFacts {
    const status: ComputerCapabilityStatus = this.cachedStatus ?? {
      available: false,
      platform: process.platform,
      sdkVersion: null,
      displayServer: 'none',
      waylandEnabled: false,
      atspiAvailable: false,
      screenCaptureAvailable: false,
      inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
      limitations: [],
      summary: 'Not probed yet',
    }
    const lease = turnId ? this.leases.get(turnId) : undefined
    return {
      enabled: true,
      status,
      boundWindow:
        lease && !lease.revoked
          ? {
              appName: lease.window.appName,
              title: lease.window.title,
              pid: lease.window.pid,
              windowId: lease.window.windowId,
            }
          : null,
    }
  }

  /** Records the exact resolved target shown in the approval dialog so execution binds only what was approved. */
  stagePendingOpen(turnId: string, target: PendingOpenTarget): void {
    this.pendingOpens.set(turnId, target)
  }

  /** Consumes the staged open target for `turnId`, if any. */
  takePendingOpen(turnId: string): PendingOpenTarget | undefined {
    const target = this.pendingOpens.get(turnId)
    this.pendingOpens.delete(turnId)
    return target
  }

  /** Records the exact planned action shown in the approval dialog for post-approval revalidation. */
  stagePendingAction(
    turnId: string,
    planned: PlannedActionCheck,
    options?: { requireTitleMatch?: boolean },
  ): void {
    this.pendingActions.set(turnId, {
      planned,
      requireTitleMatch: options?.requireTitleMatch ?? true,
    })
  }

  /** Consumes the staged action for `turnId`, if any. */
  takePendingAction(turnId: string): PlannedActionCheck | undefined {
    const entry = this.pendingActions.get(turnId)
    this.pendingActions.delete(turnId)
    return entry?.planned
  }

  private takePendingActionEntry(turnId: string): { planned: PlannedActionCheck; requireTitleMatch: boolean } | undefined {
    const entry = this.pendingActions.get(turnId)
    this.pendingActions.delete(turnId)
    return entry
  }

  /** Invalidates any desktop window access held by `turnId` (on turn end or stop). */
  releaseTurn(turnId: string): void {
    this.pendingOpens.delete(turnId)
    this.pendingActions.delete(turnId)
    const lease = this.leases.get(turnId)
    if (!lease) return
    lease.revoked = true
    lease.snapshot = null
    lease.allowedChildWindowIds.clear()
    lease.lastZoom = undefined
    this.leases.delete(turnId)
  }

  /** Reads the currently bound window for a turn, if still authorized. */
  boundWindow(turnId: string): DiscoveredWindow | null {
    const lease = this.leases.get(turnId)
    if (!lease || lease.revoked) return null
    return lease.window
  }

  /** Reads the current active snapshot for a turn, if one is still valid. */
  currentSnapshot(turnId: string): BoundSnapshot | null {
    const lease = this.leases.get(turnId)
    if (!lease || lease.revoked) return null
    return lease.snapshot
  }

  async list(
    query: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ ok: true; status: ComputerCapabilityStatus; windows: DiscoveredWindow[]; apps: DiscoveredApp[] } | { ok: false; error: string }> {
    return this.runExclusive(signal, async () => {
      const status = await this.probe(signal)
      if (!status.available) {
        return { ok: false, error: status.reason ?? `Computer Use is unavailable: ${status.summary}` }
      }
      const [allWindows, allApps] = await Promise.all([
        this.adapter.listWindows(signal),
        this.adapter.listApps(signal),
      ])
      const needle = query?.trim().toLowerCase()
      const windows = needle
        ? allWindows.filter(
            (w) =>
              w.appName.toLowerCase().includes(needle) ||
              w.title.toLowerCase().includes(needle) ||
              w.windowId === needle ||
              String(w.pid) === needle,
          )
        : allWindows

      const seenApps = new Set<string>()
      const apps: DiscoveredApp[] = []
      for (const app of allApps) {
        if (!isUserApp(app)) continue
        if (needle && !app.name.toLowerCase().includes(needle) && !(app.launchPath?.toLowerCase().includes(needle))) {
          continue
        }
        const key = `${app.name.toLowerCase()}:${app.launchPath ?? ''}`
        if (seenApps.has(key)) continue
        seenApps.add(key)
        apps.push(app)
        if (apps.length >= 40) break
      }

      return { ok: true, status, windows, apps }
    })
  }

  /**
   * Resolves a `computer_open` target BEFORE prompting the user so the approval
   * dialog names the exact window (or catches ambiguity before asking).
   */
  async resolveOpenTarget(
    args: { windowId?: string; pid?: number; app?: string; launch?: boolean },
    signal?: AbortSignal,
  ): Promise<OpenTargetResolution> {
    return this.runExclusive(signal, async () => {
      const status = await this.probe(signal)
      if (!status.available) {
        return { kind: 'not_found', message: status.reason ?? `Computer Use is unavailable: ${status.summary}` }
      }

      const windows = await this.adapter.listWindows(signal)
      if (args.windowId) {
        const match = windows.find(
          (w) => w.windowId === args.windowId && (args.pid === undefined || w.pid === args.pid),
        )
        if (!match) {
          return {
            kind: 'not_found',
            message: `No open window matched windowId ${args.windowId}${args.pid !== undefined ? ` (pid ${args.pid})` : ''}. Run computer_list to discover current windows.`,
          }
        }
        return { kind: 'exact', window: match }
      }

      const appQuery = args.app?.trim()
      if (!appQuery) {
        return { kind: 'not_found', message: 'Provide either windowId (from computer_list) or app.' }
      }

      const lower = appQuery.toLowerCase()
      const exactMatches = windows.filter(
        (w) => w.appName.toLowerCase() === lower || w.title.toLowerCase() === lower,
      )
      const matches =
        exactMatches.length > 0
          ? exactMatches
          : windows.filter(
              (w) => w.appName.toLowerCase().includes(lower) || w.title.toLowerCase().includes(lower),
            )

      if (matches.length === 1 && !args.launch) {
        return { kind: 'exact', window: matches[0]! }
      }
      if (matches.length > 1 && !args.launch) {
        return { kind: 'ambiguous', candidates: matches }
      }

      const apps = await this.adapter.listApps(signal)
      const matchedApp = apps.find(
        (a) => a.name.toLowerCase() === lower || a.launchPath?.toLowerCase().includes(lower),
      )
      return { kind: 'launch', app: appQuery, ...(matchedApp?.launchPath ? { launchPath: matchedApp.launchPath } : {}) }
    })
  }

  /**
   * Validates and summarizes a planned `computer_act` (single or batched) BEFORE
   * prompting the user, so stale refs or invalid coordinates fail immediately
   * without nagging the user.
   */
  async planAction(
    turnId: string,
    args: ComputerActInput,
    signal?: AbortSignal,
  ): Promise<PlannedActionCheck | PlannedActionFailure> {
    const lease = this.leases.get(turnId)
    if (!lease || lease.revoked) {
      return { ok: false, error: 'No desktop window is authorized for this turn. Call computer_open first.' }
    }
    const normalized = normalizeActSteps(args)
    if (!normalized.ok) return normalized
    const steps = normalized.steps

    const win = lease.window
    const requestedWinId = args.windowId?.trim()
    let targetWindowId = win.windowId
    if (requestedWinId && requestedWinId !== win.windowId) {
      if (!lease.allowedChildWindowIds.has(requestedWinId)) {
        return {
          ok: false,
          error: `Window ${requestedWinId} is not an authorized popup or dialog of the bound window (${win.windowId}). Call computer_open to switch windows.`,
        }
      }
      targetWindowId = requestedWinId
    }
    const targetName =
      targetWindowId === win.windowId
        ? windowLabel(win)
        : `popup/dialog ${targetWindowId} of ${windowLabel(win)}`
    const snap = lease.snapshot
    const stepCtx = {
      targetWindowId,
      lastZoom: lease.lastZoom,
    }

    if (steps.length === 1) {
      const single = await this.planSingleStep(snap, steps[0]!, targetName, stepCtx, signal)
      if (!single.ok) return single
      return {
        ok: true,
        window: win,
        captureId: single.check.captureId,
        ...(single.check.elementRef ? { elementRef: single.check.elementRef } : {}),
        ...(single.check.elementToken ? { elementToken: single.check.elementToken } : {}),
        ...(single.check.elementRole ? { elementRole: single.check.elementRole } : {}),
        ...(single.check.elementLabel ? { elementLabel: single.check.elementLabel } : {}),
        stepChecks: [single.check],
        summary: single.shortSummary,
      }
    }

    const stepChecks: PlannedActionStepCheck[] = []
    const stepSummaries: string[] = []
    let sawUiMutation = false
    let clickedRef: string | undefined
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!
      if (sawUiMutation) {
        const targetsSameClickedRef =
          step.action === 'type' && Boolean(clickedRef) && step.ref === clickedRef
        const targetsNewUiLocation =
          step.action === 'click' ||
          step.action === 'menu' ||
          (step.action === 'type' && !targetsSameClickedRef) ||
          (step.action === 'scroll' && (Boolean(step.ref) || typeof step.x === 'number' || typeof step.y === 'number'))
        if (targetsNewUiLocation) {
          return {
            ok: false,
            error: `Step ${i + 1}: cannot target a different element or pixel coordinate after a click or menu action in the same batch because the UI may have changed. Split into a separate computer_act call after inspecting the refreshed snapshot.`,
          }
        }
      }
      const planned = await this.planSingleStep(snap, step, targetName, stepCtx, signal, true)
      if (!planned.ok) {
        return { ok: false, error: `Step ${i + 1}: ${planned.error}` }
      }
      if (step.action === 'click' || step.action === 'menu') {
        sawUiMutation = true
        clickedRef = step.action === 'click' ? step.ref : undefined
      }
      stepChecks.push(planned.check)
      stepSummaries.push(`${i + 1}. ${planned.shortSummary}`)
    }

    const anyForeground = steps.some((s) => s.deliveryMode === 'foreground')
    const fgHeader = anyForeground ? ' (includes foreground — brings window forward)' : ''
    const joined = stepSummaries.join('; ')
    return {
      ok: true,
      window: win,
      captureId: snap?.captureId ?? null,
      stepChecks,
      summary: `Run ${steps.length} actions in ${targetName}${fgHeader}: ${joined}`,
    }
  }

  private async planSingleStep(
    snap: BoundSnapshot | null,
    args: ComputerActStepInput,
    targetName: string,
    ctx: { targetWindowId: string; lastZoom?: TurnLease['lastZoom'] },
    signal?: AbortSignal,
    omitTargetInSummary = false,
  ): Promise<{ ok: true; check: PlannedActionStepCheck; shortSummary: string } | PlannedActionFailure> {
    const deliveryMode: ComputerInputDeliveryMode = args.deliveryMode === 'foreground' ? 'foreground' : 'background'
    const fgTag = deliveryMode === 'foreground' ? ' (foreground — brings window forward)' : ''
    const inTarget = omitTargetInSummary ? '' : ` in ${targetName}`

    const checkSnapMatchesTarget = (currentSnap: BoundSnapshot): PlannedActionFailure | null => {
      if (currentSnap.window.windowId !== ctx.targetWindowId) {
        return {
          ok: false,
          error: `Current snapshot belongs to window ${currentSnap.window.windowId}, not target window ${ctx.targetWindowId}. Call computer_snapshot({ window_id: "${ctx.targetWindowId}" }) first.`,
        }
      }
      return null
    }

    if (args.action === 'click') {
      if (args.ref) {
        if (!snap) {
          return { ok: false, error: 'No current snapshot is available. Call computer_snapshot before acting on an element ref.' }
        }
        const mismatch = checkSnapMatchesTarget(snap)
        if (mismatch) return mismatch
        const el = snap.elements.get(args.ref)
        if (!el) {
          return {
            ok: false,
            error: `Reference "${args.ref}" is stale or unknown (references expire after every snapshot or action). Call computer_snapshot to get fresh refs.`,
          }
        }
        if (isSensitiveElement(el)) {
          return { ok: false, error: `Refused to interact with sensitive/password element ${args.ref}.` }
        }
        if (!el.elementToken) {
          const point = resolveElementClickPoint(el, snap.screenshot)
          if (!point.ok) return point
          const routeCheck = await this.validateBackgroundPointerRoute(deliveryMode, signal)
          if (!routeCheck.ok) return routeCheck
        }
        const desc = [el.role, el.label ? `"${el.label}"` : ''].filter(Boolean).join(' ')
        const clickKind = args.count && args.count > 1 ? `Double-click` : args.button === 'right' ? 'Right-click' : 'Click'
        return {
          ok: true,
          check: {
            captureId: snap.captureId,
            elementRef: el.ref,
            ...(el.elementToken ? { elementToken: el.elementToken } : {}),
            elementRole: el.role,
            ...(el.label ? { elementLabel: el.label } : {}),
          },
          shortSummary: `${clickKind} ${desc || el.ref} (${el.ref})${inTarget}${fgTag}`,
        }
      }
      if (typeof args.x === 'number' && typeof args.y === 'number') {
        if (args.fromZoom) {
          if (!ctx.lastZoom || ctx.lastZoom.windowId !== ctx.targetWindowId) {
            return {
              ok: false,
              error: `from_zoom requires a current computer_snapshot({ zoom }) image for window ${ctx.targetWindowId}.`,
            }
          }
          if (!Number.isFinite(args.x) || !Number.isFinite(args.y) || args.x < 0 || args.y < 0) {
            return { ok: false, error: `Zoom coordinates (${args.x}, ${args.y}) must be finite non-negative numbers.` }
          }
          if (
            Math.round(args.x) >= ctx.lastZoom.outputWidth ||
            Math.round(args.y) >= ctx.lastZoom.outputHeight
          ) {
            return { ok: false, error: `Zoom coordinates (${args.x}, ${args.y}) are outside the ${ctx.lastZoom.outputWidth}x${ctx.lastZoom.outputHeight} image.` }
          }
          const routeCheck = await this.validateBackgroundPointerRoute(deliveryMode, signal)
          if (!routeCheck.ok) return routeCheck
          const clickKind = args.count && args.count > 1 ? `Double-click` : args.button === 'right' ? 'Right-click' : 'Click'
          return {
            ok: true,
            check: { captureId: ctx.lastZoom.parentCaptureId, zoomId: ctx.lastZoom.zoomId },
            shortSummary: `${clickKind} at zoomed (${Math.round(args.x)}, ${Math.round(args.y)})${inTarget}${fgTag}`,
          }
        }
        if (snap) {
          const mismatch = checkSnapMatchesTarget(snap)
          if (mismatch) return mismatch
        }
        const check = await this.validatePixelCoords(snap, args.x, args.y, args.captureId, deliveryMode, signal)
        if (!check.ok) return check
        const clickKind = args.count && args.count > 1 ? `Double-click` : args.button === 'right' ? 'Right-click' : 'Click'
        return {
          ok: true,
          check: { captureId: snap!.captureId },
          shortSummary: `${clickKind} at (${Math.round(args.x)}, ${Math.round(args.y)})${inTarget}${fgTag}`,
        }
      }
      return { ok: false, error: 'click requires either an element ref from the latest snapshot or pixel coordinates (x, y) with capture_id from the latest screenshot.' }
    }

    if (args.action === 'type') {
      if (!args.text) return { ok: false, error: 'type requires non-empty text.' }
      const ref = args.ref?.trim() ?? ''
      if (!ref) {
        if (!canTypeWithoutRef(snap, deliveryMode)) {
          return {
            ok: false,
            error: missingTypeRefError(snap, deliveryMode),
          }
        }
        const mismatch = checkSnapMatchesTarget(snap!)
        if (mismatch) return mismatch
        const preview = args.text.length > 60 ? `${args.text.slice(0, 57)}...` : args.text
        return {
          ok: true,
          check: { captureId: snap!.captureId },
          shortSummary: `Type "${preview}" into focused field${inTarget}${fgTag}`,
        }
      }
      if (!snap) {
        return { ok: false, error: 'No current snapshot is available. Call computer_snapshot before acting on an element ref.' }
      }
      const mismatch = checkSnapMatchesTarget(snap)
      if (mismatch) return mismatch
      const el = snap.elements.get(ref)
      if (!el) {
        return {
          ok: false,
          error: `Reference "${ref}" is stale or unknown (references expire after every snapshot or action). Call computer_snapshot to get fresh refs.`,
        }
      }
      if (isSensitiveElement(el)) {
        return { ok: false, error: `Refused to type into sensitive/password element ${ref}.` }
      }
      if (!isEditableTextElement(el)) {
        return {
          ok: false,
          error: `Refused to type into non-editable element ${el.ref} (${el.role}${el.label ? ` "${el.label}"` : ''}). Approval for type is scoped to editable text fields.`,
        }
      }
      const preview = args.text.length > 60 ? `${args.text.slice(0, 57)}...` : args.text
      const targetEl = ` into ${el.role}${el.label ? ` "${el.label}"` : ''} (${el.ref})`
      return {
        ok: true,
        check: {
          captureId: snap.captureId,
          elementRef: el.ref,
          elementRole: el.role,
          ...(el.elementToken ? { elementToken: el.elementToken } : {}),
          ...(el.label ? { elementLabel: el.label } : {}),
        },
        shortSummary: `Type "${preview}"${targetEl}${inTarget}${fgTag}`,
      }
    }

    if (args.action === 'press') {
      if (!args.key?.trim()) return { ok: false, error: 'press requires a key name (for example "Return", "Tab", or "Escape").' }
      const combo = args.modifiers && args.modifiers.length > 0 ? `${args.modifiers.join('+')}+${args.key}` : args.key
      return {
        ok: true,
        check: { captureId: snap?.captureId ?? null },
        shortSummary: `Press ${combo}${inTarget}${fgTag}`,
      }
    }

    if (args.action === 'menu') {
      const pathSegments = (args.menuPath ?? []).map((s) => s.trim()).filter(Boolean)
      if (pathSegments.length === 0) {
        return { ok: false, error: 'menu requires menu_path with at least one menu label (for example ["File", "Save As..."]).' }
      }
      if (pathSegments.length > MAX_MENU_PATH_DEPTH) {
        return { ok: false, error: `menu_path supports at most ${MAX_MENU_PATH_DEPTH} segments (received ${pathSegments.length}).` }
      }
      return {
        ok: true,
        check: { captureId: snap?.captureId ?? null },
        shortSummary: `Invoke menu "${pathSegments.join(' > ')}"${inTarget}${fgTag}`,
      }
    }

    if (args.action === 'scroll') {
      if (!args.direction) return { ok: false, error: 'scroll requires a direction (up, down, left, or right).' }
      if (args.ref?.trim()) {
        if (!snap) {
          return { ok: false, error: 'No current snapshot is available. Call computer_snapshot before scrolling an element ref.' }
        }
        const mismatch = checkSnapMatchesTarget(snap)
        if (mismatch) return mismatch
        const el = snap.elements.get(args.ref.trim())
        if (!el) {
          return {
            ok: false,
            error: `Reference "${args.ref}" is stale or unknown (references expire after every snapshot or action). Call computer_snapshot to get fresh refs.`,
          }
        }
        const desc = [el.role, el.label ? `"${el.label}"` : ''].filter(Boolean).join(' ')
        return {
          ok: true,
          check: {
            captureId: snap.captureId,
            elementRef: el.ref,
            ...(el.elementToken ? { elementToken: el.elementToken } : {}),
            elementRole: el.role,
            ...(el.label ? { elementLabel: el.label } : {}),
          },
          shortSummary: `Scroll ${args.direction} (${args.amount ?? 3} lines) on ${desc || el.ref} (${el.ref})${inTarget}${fgTag}`,
        }
      }
      const hasX = typeof args.x === 'number'
      const hasY = typeof args.y === 'number'
      if (hasX !== hasY) {
        return { ok: false, error: 'scroll requires both x and y coordinates when specifying a scroll position.' }
      }
      if (hasX && hasY) {
        if (snap) {
          const mismatch = checkSnapMatchesTarget(snap)
          if (mismatch) return mismatch
        }
        const check = await this.validatePixelCoords(snap, args.x!, args.y!, args.captureId, deliveryMode, signal)
        if (!check.ok) return check
      }
      return {
        ok: true,
        check: { captureId: snap?.captureId ?? null },
        shortSummary: `Scroll ${args.direction} (${args.amount ?? 3} lines)${inTarget}${fgTag}`,
      }
    }

    return { ok: false, error: `Unknown computer action "${String((args as { action?: unknown }).action)}".` }
  }

  private async maybeFallbackUnicodeType(
    window: DiscoveredWindow,
    element: WindowElementRef | undefined,
    text: string,
    outcome: ComputerActionOutcome,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    if (
      !signal?.aborted &&
      !lease.revoked &&
      outcome.effect === 'refused' &&
      outcome.completion === 'not_started' &&
      Array.from(text).some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f) &&
      (!element || !isSensitiveElement(element)) &&
      /unsupported_layout|foreground_unsupported_layout|foreground_unavailable/i.test(
        [outcome.errorCode, outcome.error, outcome.summary].join(' '),
      )
    ) {
      const pasted = await this.tryTypeUnicodeViaClipboard(window, text, lease, signal)
      if (pasted.outcome) return pasted.outcome
      const detail = `clipboard paste unavailable: ${pasted.reason}`
      return { ...outcome, summary: `${outcome.summary} (${detail})`, error: `${outcome.error ?? outcome.summary} (${detail})` }
    }
    return outcome
  }

  private async focusAndTypeForeground(
    window: DiscoveredWindow,
    element: WindowElementRef,
    text: string,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const clickOutcome = await this.adapter.clickElement(
      window,
      element.elementToken!,
      { deliveryMode: 'foreground' },
      signal,
    )
    if (clickOutcome.effect !== 'confirmed' || clickOutcome.completion !== 'completed' || clickOutcome.uncertain) {
      return {
        ...clickOutcome,
        summary: `Stopped before typing into ${element.ref}: foreground focus click was ${clickOutcome.effect} (${clickOutcome.completion}) — re-observe window state before retrying.`,
      }
    }
    if (signal?.aborted || lease.revoked) return cancelledOutcome()
    const typeOutcome = await this.adapter.typeText(window, text, signal, { deliveryMode: 'foreground' })
    return this.maybeFallbackUnicodeType(window, element, text, typeOutcome, lease, signal)
  }

  private async validateBackgroundPointerRoute(
    deliveryMode: ComputerInputDeliveryMode,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (
      deliveryMode !== 'foreground' &&
      this.cachedStatus &&
      !this.cachedStatus.inputModes.windowScopedPointer &&
      !this.cachedStatus.inputModes.xsendEvent &&
      !this.cachedStatus.inputModes.hyprlandPlugin
    ) {
      // Refresh cached status before rejecting so a plugin activated since the last check is seen immediately.
      let latest = this.cachedStatus
      try {
        latest = await this.probe(signal, { fresh: true })
      } catch {
        latest = this.cachedStatus
      }
      if (
        !latest.inputModes.windowScopedPointer &&
        !latest.inputModes.xsendEvent &&
        !latest.inputModes.hyprlandPlugin
      ) {
        const hyprlandReason = latest.hyprlandPluginState
          ? hyprlandPluginLimitation(latest.hyprlandPluginState)
          : null
        return {
          ok: false,
          error:
            hyprlandReason ??
            'The active compositor does not advertise a window-scoped pointer input route. Use accessibility element refs instead.',
        }
      }
    }
    return { ok: true }
  }

  private async validatePixelCoords(
    snap: BoundSnapshot | null,
    x: number,
    y: number,
    captureId: string | undefined,
    deliveryMode: ComputerInputDeliveryMode,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!snap?.screenshot) {
      return {
        ok: false,
        error: 'Pixel actions require a current exact-window screenshot from computer_snapshot (prefer accessibility element refs when available).',
      }
    }
    if (!snap.screenshot.frameValid) {
      return { ok: false, error: 'The latest window capture frame is invalid; pixel coordinates cannot be safely mapped.' }
    }
    if (!captureId?.trim()) {
      return {
        ok: false,
        error: `Pixel actions require capture_id from the current snapshot (current capture is "${snap.captureId}").`,
      }
    }
    if (captureId !== snap.captureId) {
      return {
        ok: false,
        error: `Capture reference "${captureId}" is stale (current capture is "${snap.captureId}"). Call computer_snapshot first.`,
      }
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= snap.screenshot.width || y >= snap.screenshot.height) {
      return {
        ok: false,
        error: `Coordinates (${x}, ${y}) are outside the current window capture (${snap.screenshot.width}x${snap.screenshot.height}).`,
      }
    }
    return this.validateBackgroundPointerRoute(deliveryMode, signal)
  }

  /**
   * Binds an exact authorized window to `turnId` (launching first if requested),
   * re-verifying that the window still exists and matches what the user approved.
   */
  async openWindow(
    options: {
      turnId: string
      sessionId?: string
      expectedWindow?: DiscoveredWindow
      launchApp?: { name: string; launchPath?: string }
      visionConfirmed: boolean
      signal?: AbortSignal
    },
  ): Promise<
    | { ok: true; observation: ComputerObservationResult }
    | { ok: false; error: string; candidates?: DiscoveredWindow[] }
  > {
    return this.runExclusive(options.signal, async () => {
      const status = await this.probe(options.signal)
      if (!status.available) {
        return { ok: false, error: status.reason ?? `Computer Use is unavailable: ${status.summary}` }
      }

      let targetWindow: DiscoveredWindow | undefined

      if (options.launchApp) {
        const before = await this.adapter.listWindows(options.signal)
        const beforeIds = new Set(before.map((w) => w.windowId))
        const launched = await this.adapter.launchApp(
          options.launchApp.launchPath
            ? { launchPath: options.launchApp.launchPath }
            : { name: options.launchApp.name },
          options.signal,
        )
        if (!launched.ok) {
          return { ok: false, error: `Could not launch "${options.launchApp.name}": ${launched.error}` }
        }

        const launchMeta = {
          name: options.launchApp.name,
          launchPath: options.launchApp.launchPath,
          pid: launched.pid,
        }

        // Wait briefly for windows that can be confidently associated with the approved app.
        let associated: DiscoveredWindow[] = []
        let unassociated: DiscoveredWindow[] = []
        for (let attempt = 0; attempt <= 15; attempt += 1) {
          if (options.signal?.aborted) {
            return { ok: false, error: 'The turn was stopped while waiting for the application window.' }
          }
          if (attempt > 0) await delay(200, undefined, { signal: options.signal })
          const now = await this.adapter.listWindows(options.signal)
          const fresh = now.filter((w) => !beforeIds.has(w.windowId))
          if (fresh.length === 0) continue
          const matched = fresh.filter((w) => windowMatchesLaunchedApp(w, launchMeta))
          if (matched.length > 0) {
            associated = matched
            break
          }
          unassociated = fresh
        }

        if (associated.length === 0) {
          if (unassociated.length > 0) {
            return {
              ok: false,
              error: `Launched "${options.launchApp.name}", but could not associate the newly opened window(s) with that app. Select an exact windowId and request fresh computer_open approval before capturing.`,
              candidates: unassociated,
            }
          }
          return {
            ok: false,
            error: `Launched "${options.launchApp.name}", but no associated desktop window appeared within 3 seconds. Call computer_list to check open windows.`,
          }
        }
        if (associated.length > 1) {
          return {
            ok: false,
            error: `Launching "${options.launchApp.name}" opened ${associated.length} candidate windows. Call computer_open with one exact windowId and obtain fresh approval before capturing.`,
            candidates: associated,
          }
        }
        targetWindow = associated[0]
      } else if (options.expectedWindow) {
        const live = await this.adapter.listWindows(options.signal)
        const current = live.find(
          (w) => w.windowId === options.expectedWindow!.windowId && w.pid === options.expectedWindow!.pid,
        )
        if (!current) {
          return {
            ok: false,
            error: `Window ${windowLabel(options.expectedWindow)} closed or disappeared while approval was pending.`,
          }
        }
        if (current.appName !== options.expectedWindow.appName || current.title !== options.expectedWindow.title) {
          return {
            ok: false,
            error: `Window changed while approval was pending (expected ${windowLabel(options.expectedWindow)}, found ${windowLabel(current)}). Re-confirm with computer_open.`,
          }
        }
        targetWindow = current
      }

      if (!targetWindow) {
        return { ok: false, error: 'No target window was resolved.' }
      }

      if (options.launchApp && targetWindow) {
        // Wait briefly for two matching bounds reads to reduce stale_target during compositor animations.
        let prev = targetWindow.bounds
        for (let checkIdx = 0; checkIdx < 3; checkIdx += 1) {
          if (options.signal?.aborted) break
          await delay(40, undefined, { signal: options.signal })
          const checkList = await this.adapter.listWindows(options.signal)
          const updated = checkList.find((w) => w.windowId === targetWindow!.windowId && w.pid === targetWindow!.pid)
          if (!updated) break
          targetWindow = updated
          if (
            updated.bounds.x === prev.x &&
            updated.bounds.y === prev.y &&
            updated.bounds.width === prev.width &&
            updated.bounds.height === prev.height
          ) {
            break
          }
          prev = updated.bounds
        }
      }

      const lease: TurnLease = {
        turnId: options.turnId,
        sessionId: options.sessionId,
        window: targetWindow,
        snapshot: null,
        nextRef: 1,
        allowedChildWindowIds: new Set<string>(),
        unsupportedLayoutWindows: new Set(),
        revoked: false,
      }
      this.leases.set(options.turnId, lease)

      const observation = await this.captureForLease(lease, status, options.visionConfirmed, options.signal)
      return { ok: true, observation }
    })
  }

  async snapshot(
    options: {
      turnId: string
      includeScreenshot?: boolean
      visionConfirmed: boolean
      query?: string
      maxElements?: number
      since?: boolean
      windowId?: string
      signal?: AbortSignal
    },
  ): Promise<{ ok: true; observation: ComputerObservationResult } | { ok: false; error: string }> {
    return this.runExclusive(options.signal, async () => {
      const check = await this.verifyLeaseAndWindow(options.turnId, options.signal)
      if (!check.ok) return check
      const { lease, status } = check
      let targetWindow = lease.window
      const requestedWinId = options.windowId?.trim()
      if (requestedWinId && requestedWinId !== lease.window.windowId) {
        if (!lease.allowedChildWindowIds.has(requestedWinId)) {
          return {
            ok: false,
            error: `Window ${requestedWinId} is not an authorized popup or dialog of the bound window (${lease.window.windowId}). Call computer_open to switch windows.`,
          }
        }
        targetWindow = { ...lease.window, windowId: requestedWinId }
      }
      const prevSnap = lease.snapshot
      const wantSince =
        options.since === true &&
        prevSnap &&
        prevSnap.window.windowId === targetWindow.windowId &&
        prevSnap.query === (options.query?.trim() || undefined) &&
        prevSnap.maxElements === (options.maxElements ?? DEFAULT_MAX_ELEMENTS)
          ? prevSnap.captureId
          : undefined
      const wantShot = options.includeScreenshot !== false && options.visionConfirmed
      const observation = await this.captureForLease(lease, status, wantShot, options.signal, {
        targetWindow,
        ...(options.query?.trim() ? { query: options.query.trim() } : {}),
        ...(options.maxElements !== undefined ? { maxElements: options.maxElements } : {}),
        ...(wantSince && prevSnap ? { since: wantSince, diffAgainst: prevSnap } : {}),
      })
      return { ok: true, observation }
    })
  }

  async zoom(
    options: {
      turnId: string
      region: ComputerZoomRegion
      windowId?: string
      signal?: AbortSignal
    },
  ): Promise<{ ok: true; zoom: ComputerZoomResult; window: DiscoveredWindow } | { ok: false; error: string }> {
    return this.runExclusive(options.signal, async () => {
      const check = await this.verifyLeaseAndWindow(options.turnId, options.signal)
      if (!check.ok) return check
      const { lease } = check
      if (!this.adapter.zoomRegion) {
        return { ok: false, error: 'Region zoom is not supported by the active desktop driver.' }
      }
      let targetWindow = lease.window
      const requestedWinId = options.windowId?.trim()
      if (requestedWinId && requestedWinId !== lease.window.windowId) {
        if (!lease.allowedChildWindowIds.has(requestedWinId)) {
          return {
            ok: false,
            error: `Window ${requestedWinId} is not an authorized popup or dialog of the bound window (${lease.window.windowId}).`,
          }
        }
        targetWindow = { ...lease.window, windowId: requestedWinId }
      }
      if (!lease.snapshot?.screenshot?.frameValid) {
        return { ok: false, error: 'Region zoom requires a valid current window screenshot. Call computer_snapshot first.' }
      }
      if (lease.snapshot.window.windowId !== targetWindow.windowId) {
        return { ok: false, error: `Current snapshot belongs to window ${lease.snapshot.window.windowId}, not target window ${targetWindow.windowId}. Call computer_snapshot for the target window first.` }
      }
      const { x1, y1, x2, y2 } = options.region
      if (
        !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2) ||
        x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 ||
        x2 > lease.snapshot.screenshot.width || y2 > lease.snapshot.screenshot.height
      ) {
        return {
          ok: false,
          error: `Zoom region (${x1},${y1})-(${x2},${y2}) is invalid for screenshot ${lease.snapshot.screenshot.width}x${lease.snapshot.screenshot.height}.`,
        }
      }
      lease.lastZoom = undefined
      const zoomRes = await this.adapter.zoomRegion(targetWindow, options.region, options.signal)
      if (!zoomRes.ok) return zoomRes
      if (typeof zoomRes.width !== 'number' || !Number.isFinite(zoomRes.width) || zoomRes.width <= 0 ||
          typeof zoomRes.height !== 'number' || !Number.isFinite(zoomRes.height) || zoomRes.height <= 0) {
        return { ok: false, error: 'Zoom returned invalid image dimensions.' }
      }
      lease.lastZoom = {
        zoomId: randomUUID(),
        windowId: targetWindow.windowId,
        parentCaptureId: lease.snapshot.captureId,
        region: { ...options.region },
        outputWidth: zoomRes.width,
        outputHeight: zoomRes.height,
      }
      return { ok: true, zoom: zoomRes, window: targetWindow }
    })
  }

  async act(
    options: { turnId: string; input: ComputerActInput; visionConfirmed: boolean; signal?: AbortSignal },
  ): Promise<{ ok: true; result: ComputerActResult } | { ok: false; error: string }> {
    return this.runExclusive(options.signal, async () => {
      const stagedEntry = this.takePendingActionEntry(options.turnId)
      const staged = stagedEntry?.planned
      const check = await this.verifyLeaseAndWindow(
        options.turnId,
        options.signal,
        staged?.window,
        stagedEntry?.requireTitleMatch ?? true,
      )
      if (!check.ok) return check
      const { lease, status, liveWindow } = check

      let actionWindow = liveWindow
      const requestedWinId = options.input.windowId?.trim()
      if (requestedWinId && requestedWinId !== liveWindow.windowId) {
        if (!lease.allowedChildWindowIds.has(requestedWinId)) {
          return {
            ok: false,
            error: `Window ${requestedWinId} is not an authorized popup or dialog of the bound window (${liveWindow.windowId}). Call computer_open to switch windows.`,
          }
        }
        actionWindow = { ...liveWindow, windowId: requestedWinId }
      }

      const normalized = normalizeActSteps(options.input)
      if (!normalized.ok) return normalized
      const steps = normalized.steps

      // Re-validate planned action(s) against the current snapshot before dispatch.
      const planned = await this.planAction(options.turnId, options.input, options.signal)
      if (!planned.ok) return planned

      // If an approval was staged, verify the snapshot and resolved element(s) did not drift while approval was pending.
      if (staged) {
        if (staged.captureId !== null && planned.captureId !== staged.captureId) {
          return {
            ok: false,
            error: `Snapshot changed while approval was pending (approved capture "${staged.captureId}", current "${planned.captureId ?? 'none'}"). Call computer_snapshot and re-approve.`,
          }
        }
        if (staged.elementRef && (planned.elementToken !== staged.elementToken || planned.elementLabel !== staged.elementLabel)) {
          return {
            ok: false,
            error: `Target element ${staged.elementRef} changed while approval was pending. Call computer_snapshot and re-approve.`,
          }
        }
        if (staged.stepChecks && planned.stepChecks) {
          for (let i = 0; i < staged.stepChecks.length; i += 1) {
            const exp = staged.stepChecks[i]!
            const cur = planned.stepChecks[i]
            if (exp.zoomId && cur?.zoomId !== exp.zoomId) {
              return { ok: false, error: 'Zoom image changed while approval was pending. Capture a new zoom image and re-approve.' }
            }
            if (exp.elementRef && (!cur || cur.elementToken !== exp.elementToken || cur.elementLabel !== exp.elementLabel)) {
              return {
                ok: false,
                error: `Target element ${exp.elementRef} changed while approval was pending. Call computer_snapshot and re-approve.`,
              }
            }
          }
        }
      }

      if (options.signal?.aborted || lease.revoked) {
        return { ok: false, error: 'The desktop action was cancelled.' }
      }

      const prevSnapshot = lease.snapshot

      // Expire all action references and zoom coordinates immediately before dispatching.
      lease.snapshot = null
      lease.lastZoom = undefined

      let effectiveStatus = status
      let currentWindow = actionWindow
      const stepOutcomes: ComputerActStepOutcome[] = []
      let stoppedEarly = false
      let usedPixelCoords = false
      let anyRecoveredStaleRef = false
      let focusedInBatch = false

      for (let i = 0; i < steps.length; i += 1) {
        if (options.signal?.aborted || lease.revoked) {
          if (stepOutcomes.length === 0) {
            return { ok: false, error: 'The desktop action was cancelled.' }
          }
          stoppedEarly = true
          break
        }
        const step = steps[i]!
        const deliveryMode: ComputerInputDeliveryMode =
          step.deliveryMode === 'foreground' ? 'foreground' : 'background'
        if (i > 0) {
          const betweenCheck = await this.verifyLeaseAndWindow(options.turnId, options.signal)
          if (!betweenCheck.ok) {
            stoppedEarly = true
            stepOutcomes.push({
              step: i + 1,
              action: step.action,
              outcome: {
                effect: 'refused',
                completion: 'not_started',
                route: 'window-check',
                summary: betweenCheck.error,
                uncertain: false,
                error: betweenCheck.error,
              },
            })
            break
          }
          currentWindow = requestedWinId && requestedWinId !== betweenCheck.liveWindow.windowId
            ? { ...betweenCheck.liveWindow, windowId: requestedWinId }
            : betweenCheck.liveWindow
          effectiveStatus = betweenCheck.status
        }

        if (deliveryMode === 'foreground' && !focusedInBatch) {
          const focusRes = await this.hyprlandWindowFocuser(currentWindow, options.signal)
          if (options.signal?.aborted || lease.revoked) {
            if (stepOutcomes.length === 0) {
              return { ok: false, error: 'The desktop action was cancelled.' }
            }
            stoppedEarly = true
            break
          }
          if (focusRes.ok) {
            focusedInBatch = true
          }
        }

        const stepResult = await this.dispatchSingleStep(
          currentWindow,
          prevSnapshot,
          step,
          lease,
          options.signal,
        )
        if (!stepResult.ok) {
          if (stepOutcomes.length === 0) return stepResult
          stoppedEarly = true
          stepOutcomes.push({
            step: i + 1,
            action: step.action,
            outcome: {
              effect: 'refused',
              completion: 'not_started',
              route: 'driver',
              summary: stepResult.error,
              uncertain: false,
              error: stepResult.error,
            },
          })
          break
        }

        if (stepResult.usedPixelCoords) usedPixelCoords = true
        let outcome = stepResult.outcome
        let recoveredStaleRef = false

        // Single-shot fallback for Hyprland's foreground seat guard (`foreground_primary_binding`):
        // GTK3/Firefox windows fail this check permanently even when focused and idle, while
        // `background` (strictly less intrusive than the already-granted `foreground`) works.
        if (
          deliveryMode === 'foreground' &&
          !(step.action === 'type' && !step.ref?.trim()) &&
          outcome.effect === 'refused' &&
          outcome.completion === 'not_started' &&
          FOREGROUND_PRIMARY_BINDING_RE.test([outcome.errorCode, outcome.error, outcome.summary].filter(Boolean).join(' ')) &&
          !options.signal?.aborted &&
          !lease.revoked
        ) {
          const fallbackRes = await this.dispatchSingleStep(
            currentWindow,
            prevSnapshot,
            { ...step, deliveryMode: 'background' },
            lease,
            options.signal,
          )
          if (options.signal?.aborted || lease.revoked) {
            if (stepOutcomes.length === 0) {
              return { ok: false, error: 'The desktop action was cancelled.' }
            }
            stoppedEarly = true
            break
          }
          if (fallbackRes.ok && fallbackRes.outcome.effect !== 'refused') {
            usedPixelCoords = usedPixelCoords || Boolean(fallbackRes.usedPixelCoords)
            outcome = {
              ...fallbackRes.outcome,
              summary: `${fallbackRes.outcome.summary} (fell back to background after foreground seat guard refusal)`,
            }
          } else if (
            step.action === 'press' &&
            this.hyprlandFallbackAvailable() &&
            !lease.unsupportedLayoutWindows.has(currentWindow.windowId) &&
            fallbackRes.ok &&
            fallbackRes.outcome.effect === 'refused' &&
            fallbackRes.outcome.completion === 'not_started'
          ) {
            const shortcutRes = await this.hyprlandShortcut(currentWindow, step.key!, step.modifiers, options.signal)
            if (options.signal?.aborted || lease.revoked) {
              if (stepOutcomes.length === 0) {
                return { ok: false, error: 'The desktop action was cancelled.' }
              }
              stoppedEarly = true
              break
            }
            if (shortcutRes.ok) {
              outcome = {
                ...shortcutRes.outcome,
                summary: `${shortcutRes.outcome.summary} (fell back to Hyprland shortcut after foreground seat guard refusal)`,
              }
            } else {
              const note = ` (background fallback refused: ${fallbackRes.outcome.error ?? fallbackRes.outcome.summary}; Hyprland shortcut fallback failed: ${shortcutRes.error})`
              outcome = {
                ...outcome,
                summary: `${outcome.summary}${note}`,
                error: `${outcome.error ?? outcome.summary}${note}`,
              }
            }
          } else if (
            step.action === 'click' &&
            !step.fromZoom &&
            (step.button ?? 'left') === 'left' &&
            this.adapter.clickDesktopCoordinates &&
            fallbackRes.ok &&
            fallbackRes.outcome.effect === 'refused' &&
            fallbackRes.outcome.completion === 'not_started'
          ) {
            let localCoords: { x: number; y: number } | null = null
            let desktopFallbackReason: string | null = null
            const trimmedStepRef = step.ref?.trim()
            if (trimmedStepRef) {
              const el = prevSnapshot?.elements.get(trimmedStepRef)
              if (el) {
                const resolved = resolveElementClickPoint(el, prevSnapshot?.screenshot)
                if (resolved.ok) {
                  localCoords = { x: resolved.x, y: resolved.y }
                } else {
                  desktopFallbackReason = resolved.error
                }
              } else {
                desktopFallbackReason = `element ref "${trimmedStepRef}" not found in current snapshot`
              }
            } else if (typeof step.x === 'number' && typeof step.y === 'number') {
              localCoords = { x: Math.round(step.x), y: Math.round(step.y) }
            } else {
              desktopFallbackReason = 'no window-local coordinates available'
            }

            let adoptedDesktop = false
            if (localCoords) {
              const wsInfo = await this.hyprlandWorkspaceInspector(currentWindow, options.signal)
              if (options.signal?.aborted || lease.revoked) {
                if (stepOutcomes.length === 0) {
                  return { ok: false, error: 'The desktop action was cancelled.' }
                }
                stoppedEarly = true
                break
              }
              const bounds = wsInfo?.windowBounds
              const hasValidLiveBounds = Boolean(bounds && bounds.width > 0 && bounds.height > 0)
              const monitorBounds = wsInfo?.monitorBounds
              const hasValidPrimaryMonitorBounds = Boolean(
                monitorBounds &&
                  monitorBounds.x === 0 &&
                  monitorBounds.y === 0 &&
                  monitorBounds.width > 0 &&
                  monitorBounds.height > 0,
              )
              const shot = prevSnapshot?.screenshot
              const hasValidShotDims = Boolean(shot && shot.width > 0 && shot.height > 0)
              if (
                wsInfo?.focused !== true ||
                wsInfo.differentWorkspace ||
                wsInfo.activeWorkspaceId === null ||
                wsInfo.windowWorkspaceId === null ||
                wsInfo.activeWorkspaceId !== wsInfo.windowWorkspaceId
              ) {
                desktopFallbackReason = 'window is not focused on the active workspace'
              } else if (wsInfo.monitorId !== 0 || !hasValidPrimaryMonitorBounds || !monitorBounds) {
                desktopFallbackReason =
                  wsInfo.monitorId !== null && wsInfo.monitorId !== undefined && wsInfo.monitorId !== 0
                    ? `window is on secondary monitor ${wsInfo.monitorId}`
                    : 'primary monitor bounds with origin (0, 0) could not be verified'
              } else if (!hasValidLiveBounds || !bounds) {
                desktopFallbackReason = 'live window bounds are unavailable'
              } else if (!hasValidShotDims || !shot) {
                desktopFallbackReason = 'screenshot capture geometry is unavailable to verify scale'
              } else {
                const scale = shot.scale && shot.scale > 0 ? shot.scale : 1
                const expectedWidth = Math.round(shot.width / scale)
                const expectedHeight = Math.round(shot.height / scale)
                const scaleMatchesBounds =
                  Math.abs(expectedWidth - bounds.width) <= 2 && Math.abs(expectedHeight - bounds.height) <= 2
                if (!scaleMatchesBounds) {
                  desktopFallbackReason = `screenshot scale (${scale}) does not match live window bounds (${bounds.width}x${bounds.height} vs ${expectedWidth}x${expectedHeight})`
                } else {
                  const desktopX = Math.round(bounds.x + localCoords.x / scale)
                  const desktopY = Math.round(bounds.y + localCoords.y / scale)
                  const insideBounds =
                    Number.isFinite(desktopX) &&
                    Number.isFinite(desktopY) &&
                    desktopX >= bounds.x &&
                    desktopX < bounds.x + bounds.width &&
                    desktopY >= bounds.y &&
                    desktopY < bounds.y + bounds.height
                  const insideMonitorBounds =
                    Number.isFinite(desktopX) &&
                    Number.isFinite(desktopY) &&
                    desktopX >= monitorBounds.x &&
                    desktopX < monitorBounds.x + monitorBounds.width &&
                    desktopY >= monitorBounds.y &&
                    desktopY < monitorBounds.y + monitorBounds.height
                  if (!insideBounds) {
                    desktopFallbackReason = `mapped point (${desktopX}, ${desktopY}) is outside window bounds`
                  } else if (!insideMonitorBounds) {
                    desktopFallbackReason = `mapped point (${desktopX}, ${desktopY}) is outside primary monitor bounds (${monitorBounds.width}x${monitorBounds.height})`
                  } else {
                    const desktopOutcome = await this.adapter.clickDesktopCoordinates(
                      desktopX,
                      desktopY,
                      { button: 'left', count: step.count },
                      options.signal,
                    )
                    if (options.signal?.aborted || lease.revoked) {
                      if (stepOutcomes.length === 0) {
                        return { ok: false, error: 'The desktop action was cancelled.' }
                      }
                      stoppedEarly = true
                      break
                    }
                    if (desktopOutcome.effect !== 'refused') {
                      usedPixelCoords = true
                      adoptedDesktop = true
                      outcome = {
                        ...desktopOutcome,
                        summary: `${desktopOutcome.summary} (fell back to virtual pointer after foreground seat guard refusal)`,
                      }
                    } else {
                      desktopFallbackReason = desktopOutcome.error ?? desktopOutcome.summary
                    }
                  }
                }
              }
            }

            if (!adoptedDesktop) {
              const note = ` (background fallback refused: ${fallbackRes.outcome.error ?? fallbackRes.outcome.summary}; virtual-pointer fallback failed: ${desktopFallbackReason ?? 'unknown'})`
              outcome = {
                ...outcome,
                summary: `${outcome.summary}${note}`,
                error: `${outcome.error ?? outcome.summary}${note}`,
              }
            }
          } else {
            const fallbackDetail = fallbackRes.ok
              ? fallbackRes.outcome.error ?? fallbackRes.outcome.summary
              : fallbackRes.error
            const note = ` (background fallback failed: ${fallbackDetail})`
            outcome = {
              ...outcome,
              summary: `${outcome.summary}${note}`,
              error: `${outcome.error ?? outcome.summary}${note}`,
            }
          }
        }

        // Recover typing and scrolling once when the driver proves input never started.
        // A stale click requires a new observation and an explicit action on the fresh ref.
        if (
          !options.signal?.aborted &&
          !lease.revoked &&
          (step.action === 'type' || step.action === 'scroll') &&
          outcome.effect === 'refused' &&
          outcome.completion === 'not_started' &&
          (outcome.errorCode === 'stale_token' || outcome.errorCode === 'stale_bare_row') &&
          step.ref?.trim() &&
          prevSnapshot
        ) {
          const originalEl = prevSnapshot.elements.get(step.ref.trim())
          if (originalEl?.label?.trim() && !isSensitiveElement(originalEl)) {
            const recovered = await this.tryRecoverStaleToken(
              currentWindow,
              originalEl,
              step,
              deliveryMode,
              lease,
              options.signal,
            )
            if (recovered) {
              outcome = recovered
              if (recovered.effect !== 'refused' && !recovered.uncertain) {
                recoveredStaleRef = true
                anyRecoveredStaleRef = true
              }
            }
          }
        }

        if (outcome.popupWindowId) {
          lease.allowedChildWindowIds.add(outcome.popupWindowId)
        }

        // Refresh status after a relevant refusal so plugin activation takes effect without a restart.
        if (isRelevantInputRefusal(outcome, step)) {
          try {
            effectiveStatus = await this.probe(options.signal, { fresh: true })
          } catch {
            // Keep prior status when re-probe fails.
          }
        }

        const classified = classifyComputerFailure(outcome, {
          hyprlandPluginState: effectiveStatus.hyprlandPluginState,
          appName: currentWindow.appName,
          action: step.action,
          deliveryMode,
        })
        if (classified) {
          const cleanedError =
            deliveryMode === 'foreground' && classified.category === 'unsupported_layout' && outcome.error
              ? outcome.error.replace(/\s*Next:\s*The window could not be brought forward[\s\S]*$/i, '').trim()
              : outcome.error
          outcome = {
            ...outcome,
            ...(cleanedError !== undefined ? { error: cleanedError } : {}),
            failureCategory: classified.category,
            hint: classified.hint,
          }
        } else if (isRelevantInputRefusal(outcome, step) && deliveryMode !== 'foreground') {
          const guidance = hyprlandRefusalGuidance(
            effectiveStatus.hyprlandPluginState,
            currentWindow.appName,
            step.action,
          )
          if (guidance) {
            outcome = {
              ...outcome,
              hint: guidance,
            }
          }
        }

        const refusalText = [outcome.errorCode, outcome.error].filter(Boolean).join(' ')
        if (outcome.effect === 'refused' && WORKSPACE_REFUSAL_RE.test(refusalText)) {
          const wsInfo = await this.hyprlandWorkspaceInspector(currentWindow, options.signal)
          if (wsInfo?.differentWorkspace) {
            const workspaceHint =
              deliveryMode !== 'foreground'
                ? `The window is on Hyprland workspace ${wsInfo.windowWorkspaceId} while workspace ${wsInfo.activeWorkspaceId} is active (which commonly triggers primary_target_busy). Prefer an AT-SPI element ref, or ask permission to use delivery_mode: "foreground" to switch to its workspace.`
                : `The window is on Hyprland workspace ${wsInfo.windowWorkspaceId} while workspace ${wsInfo.activeWorkspaceId} is active, and Hyprland could not bring it forward. Switch to workspace ${wsInfo.windowWorkspaceId} manually or prefer an AT-SPI element ref.`
            outcome = {
              ...outcome,
              hint: workspaceHint,
            }
          }
        }

        stepOutcomes.push({
          step: i + 1,
          action: step.action,
          outcome,
          ...(recoveredStaleRef ? { recoveredStaleRef: true } : {}),
        })

        if (outcome.effect === 'refused' || outcome.uncertain || outcome.completion !== 'completed') {
          if (i < steps.length - 1) {
            stoppedEarly = true
            const pressStepCount = steps.filter((s) => s.action === 'press').length
            if (pressStepCount > 1 && outcome.route === 'hyprland_send_shortcut') {
              const batchGuidance =
                'Multi-key batches stop after the first key on this window because Hyprland shortcut dispatch cannot confirm delivery. Use individual AT-SPI button clicks (ref) or single key presses instead of multi-key batches.'
              outcome = {
                ...outcome,
                hint: outcome.hint ? `${outcome.hint} ${batchGuidance}` : batchGuidance,
              }
              stepOutcomes[stepOutcomes.length - 1]!.outcome = outcome
            }
          }
          break
        }
      }

      let finalOutcome = stepOutcomes[stepOutcomes.length - 1]!.outcome

      // Optional deterministic post-action verification before returning the refreshed snapshot.
      let verification: ComputerVerifyResult | undefined
      if (
        options.input.verify &&
        this.adapter.verifyState &&
        finalOutcome.effect !== 'refused' &&
        !options.signal?.aborted &&
        !lease.revoked
      ) {
        const { timeoutMs, stableSamples, ...predicate } = options.input.verify
        verification = await this.adapter.verifyState(
          currentWindow,
          predicate,
          { ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(stableSamples !== undefined ? { stableSamples } : {}) },
          options.signal,
        )
      }

      // Inspect fresh full state once after the action (or batch) and compute a Milo-ref diff
      // against prevSnapshot so every element ref stays valid.
      let fresh: ComputerObservationResult | null = null
      let refreshError: string | undefined
      if (options.signal?.aborted || lease.revoked) {
        refreshError = 'Desktop access ended before the window could be checked.'
      } else {
        try {
          const stillThere = await this.verifyLeaseAndWindow(options.turnId, options.signal)
          if (stillThere.ok) {
            const targetingPopup =
              Boolean(requestedWinId) &&
              requestedWinId !== stillThere.liveWindow.windowId &&
              lease.allowedChildWindowIds.has(requestedWinId!)
            const refreshTarget = targetingPopup
              ? { ...stillThere.liveWindow, windowId: requestedWinId! }
              : stillThere.liveWindow
            const diffBase =
              prevSnapshot &&
              prevSnapshot.window.windowId === refreshTarget.windowId &&
              !prevSnapshot.query
                ? prevSnapshot
                : undefined
            try {
              fresh = await this.captureForLease(lease, effectiveStatus, options.visionConfirmed, options.signal, {
                targetWindow: refreshTarget,
                ...(diffBase ? { diffAgainst: diffBase } : {}),
                skipLazyRetry: true,
              })
            } catch (popupErr) {
              if (targetingPopup && !options.signal?.aborted && !lease.revoked && isMissingChildWindowError(popupErr)) {
                // A closed child can no longer be targeted; refresh the bound window instead.
                lease.allowedChildWindowIds.delete(requestedWinId!)
                fresh = await this.captureForLease(lease, effectiveStatus, options.visionConfirmed, options.signal, {
                  targetWindow: stillThere.liveWindow,
                  skipLazyRetry: true,
                })
              } else {
                throw popupErr
              }
            }
          } else {
            refreshError = stillThere.error
          }
        } catch (error) {
          refreshError = errorMessage(error)
        }
      }

      // Some toolkits (e.g. Qt/QML editors via AT-SPI) report `suspected_noop` even when
      // typing visibly succeeded. Upgrade only when the refreshed snapshot unambiguously
      // shows the target element's value now contains the typed text.
      if (
        steps.length === 1 &&
        steps[0]!.action === 'type' &&
        typeof steps[0]!.text === 'string' &&
        steps[0]!.text.length > 0 &&
        finalOutcome.effect === 'suspected_noop' &&
        finalOutcome.route === 'accessibility' &&
        !finalOutcome.error &&
        !finalOutcome.errorCode &&
        fresh?.snapshot &&
        fresh.window.windowId === currentWindow.windowId &&
        prevSnapshot
      ) {
        const targetRef = steps[0]!.ref?.trim()
        const originalEl = targetRef ? prevSnapshot.elements.get(targetRef) : undefined
        if (originalEl && !isSensitiveElement(originalEl)) {
          const typedText = steps[0]!.text
          const normRole = originalEl.role.trim().toLowerCase()
          const prevLabel = (originalEl.label ?? '').trim().toLowerCase()
          const candidates = fresh.snapshot.elementList.filter(
            (el) =>
              el.elementIndex === originalEl.elementIndex &&
              el.depth === originalEl.depth &&
              el.role.trim().toLowerCase() === normRole &&
              (el.label ?? '').trim().toLowerCase() === prevLabel,
          )
          const candidate = candidates.length === 1 ? candidates[0] : undefined
          const refreshedValue = candidate && !isSensitiveElement(candidate) ? candidate.value : undefined
          const originalValue = originalEl.value ?? ''
          const typedAdded =
            typeof refreshedValue === 'string' &&
            refreshedValue !== originalEl.value &&
            ((refreshedValue === typedText && originalValue !== typedText) ||
              countOccurrences(refreshedValue, typedText) > countOccurrences(originalValue, typedText))
          if (typedAdded) {
            finalOutcome = {
              ...finalOutcome,
              effect: 'confirmed',
              completion: 'completed',
              uncertain: false,
              summary: `${finalOutcome.summary} (confirmed by post-action snapshot readback)`,
              evidence: [
                ...(finalOutcome.evidence ?? []),
                {
                  kind: 'value_readback',
                  detail: `Refreshed element value contains typed text (${typedText.length} chars)`,
                },
              ],
            }
          }
        }
      }

      return {
        ok: true,
        result: {
          window: fresh?.window ?? lease.window,
          outcome: finalOutcome,
          ...(steps.length > 1 ? { stepOutcomes, stoppedEarly } : {}),
          ...(usedPixelCoords ? { usedPixelCoords: true } : {}),
          ...(anyRecoveredStaleRef ? { recoveredStaleRef: true } : {}),
          ...(verification ? { verification } : {}),
          snapshot: fresh?.snapshot ?? null,
          ...(refreshError ? { refreshError } : {}),
          ...(fresh?.insufficientEvidence ? { insufficientEvidence: fresh.insufficientEvidence } : {}),
        },
      }
    })
  }

  private async tryRecoverStaleToken(
    window: DiscoveredWindow,
    originalEl: WindowElementRef,
    step: ComputerActStepInput,
    deliveryMode: ComputerInputDeliveryMode,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome | null> {
    if (signal?.aborted || lease.revoked) return null
    let fresh: RawWindowState
    try {
      fresh = await this.adapter.getWindowState(
        window,
        {
          includeScreenshot: false,
          maxElements: DEFAULT_MAX_ELEMENTS,
          maxDepth: DEFAULT_MAX_DEPTH,
          timeoutMs: 2000,
        },
        signal,
      )
    } catch {
      return null
    }
    if (signal?.aborted || lease.revoked) return null
    if (fresh.pid !== window.pid || fresh.windowId !== window.windowId || fresh.truncated || fresh.elementsComplete === false) {
      return null
    }
    const normRole = originalEl.role.trim().toLowerCase()
    const normLabel = (originalEl.label ?? '').trim().toLowerCase()
    const matches = fresh.elements.filter(
      (el) =>
        Boolean(el.elementToken) &&
        el.enabled !== false &&
        !isSensitiveElement(el) &&
        el.role.trim().toLowerCase() === normRole &&
        (el.label ?? '').trim().toLowerCase() === normLabel,
    )
    if (matches.length !== 1) return null
    const token = matches[0]!.elementToken!
    try {
      let outcome: ComputerActionOutcome
      if (step.action === 'type' && this.adapter.setElementValue && step.text !== undefined) {
        outcome = await this.adapter.setElementValue(window, token, step.text, signal, { deliveryMode })
      } else if (step.action === 'scroll' && step.direction) {
        outcome = await this.adapter.scroll(
          window,
          0,
          0,
          step.direction,
          step.amount ?? 3,
          signal,
          { deliveryMode, elementToken: token },
        )
      } else {
        return null
      }
      return {
        ...outcome,
        summary: `${outcome.summary} (recovered stale ref ${originalEl.ref})`,
      }
    } catch (error) {
      const info = driverErrorInfo(error)
      const refused = info.effect === 'refused' && info.completion === 'not_started'
      return {
        effect: refused ? 'refused' : 'unverifiable',
        completion: refused ? 'not_started' : 'unknown',
        route: 'accessibility',
        summary: `Stale ref redispatch ${refused ? 'refused' : 'outcome unknown'} (${originalEl.ref})`,
        error: info.message,
        ...(info.code ? { errorCode: info.code } : {}),
        ...(info.hint ? { hint: info.hint } : {}),
        uncertain: !refused,
      }
    }
  }

  private async pressWindowKey(
    window: DiscoveredWindow,
    key: string,
    modifiers: string[] | undefined,
    deliveryMode: ComputerInputDeliveryMode,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome> {
    const canUseShortcut = deliveryMode === 'foreground' && this.hyprlandFallbackAvailable()
    const triedShortcut = canUseShortcut && lease.unsupportedLayoutWindows.has(window.windowId)
    if (triedShortcut && !signal?.aborted && !lease.revoked) {
      const shortcut = await this.hyprlandShortcut(window, key, modifiers, signal)
      if (shortcut.ok) return shortcut.outcome
    }
    if (signal?.aborted || lease.revoked) {
      return {
        effect: 'refused',
        completion: 'not_started',
        route: 'driver',
        summary: 'The desktop action was cancelled.',
        uncertain: false,
      }
    }
    const outcome = await this.adapter.pressKey(window, key, modifiers, signal, { deliveryMode })
    if (
      canUseShortcut &&
      !triedShortcut &&
      !signal?.aborted &&
      !lease.revoked &&
      outcome.effect === 'refused' &&
      outcome.completion === 'not_started' &&
      /unsupported_layout/i.test([outcome.errorCode, outcome.error, outcome.summary].join(' '))
    ) {
      lease.unsupportedLayoutWindows.add(window.windowId)
      const shortcut = await this.hyprlandShortcut(window, key, modifiers, signal)
      if (shortcut.ok) return shortcut.outcome
    }
    return outcome
  }

  private async tryTypeUnicodeViaClipboard(
    window: DiscoveredWindow,
    text: string,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<{ outcome: ComputerActionOutcome; reason?: never } | { outcome?: never; reason: string }> {
    if (signal?.aborted || lease.revoked) {
      return { reason: 'action was cancelled before reading clipboard' }
    }
    if (!this.adapter.clipboardReadText || !this.adapter.clipboardWriteText) {
      return { reason: 'clipboard text reading or writing is unavailable' }
    }
    let prevClipboard: string
    try {
      const read = await this.adapter.clipboardReadText(signal)
      if (!read.ok) return { reason: `could not read clipboard text: ${read.error}` }
      prevClipboard = read.text
    } catch (error) {
      return { reason: `could not read clipboard text: ${String(error)}` }
    }
    if (signal?.aborted || lease.revoked) {
      return { reason: 'action was cancelled before writing clipboard' }
    }
    try {
      const write = await this.adapter.clipboardWriteText(text, signal)
      if (!write.ok) return { reason: `could not write clipboard text: ${write.error}` }
    } catch (error) {
      return { reason: `could not write clipboard text: ${String(error)}` }
    }
    let dispatchedPaste = false
    let pasteOutcome: ComputerActionOutcome
    let restoreFailure: string | undefined
    try {
      pasteOutcome = await this.pressWindowKey(window, 'v', ['ctrl'], 'foreground', lease, signal)
      dispatchedPaste = pasteOutcome.effect !== 'refused'
    } finally {
      const restoreSignal = AbortSignal.timeout(1000)
      if (dispatchedPaste && !signal?.aborted) {
        // Give the target app time to read the clipboard before restoring.
        try {
          await delay(100, undefined, { signal: restoreSignal })
        } catch {
          // The restore attempt below will report a timeout.
        }
      }
      try {
        const current = await this.adapter.clipboardReadText(restoreSignal)
        if (!current.ok) restoreFailure = current.error
        else if (current.text === text) {
          const restored = await this.adapter.clipboardWriteText(prevClipboard, restoreSignal)
          if (!restored.ok) restoreFailure = restored.error
        }
      } catch (error) {
        restoreFailure = String(error)
      }
    }
    return {
      outcome: {
        ...pasteOutcome,
        summary: `${pasteOutcome.summary} (used clipboard paste fallback for non-ASCII text)${restoreFailure ? `; could not restore clipboard text: ${restoreFailure}` : ''}`,
        ...(restoreFailure && pasteOutcome.effect === 'refused'
          ? { error: `${pasteOutcome.error ?? pasteOutcome.summary}; could not restore clipboard text: ${restoreFailure}` }
          : {}),
      },
    }
  }

  private async dispatchSingleStep(
    liveWindow: DiscoveredWindow,
    prevSnapshot: BoundSnapshot | null,
    step: ComputerActStepInput,
    lease: TurnLease,
    signal?: AbortSignal,
  ): Promise<{ ok: true; outcome: ComputerActionOutcome; usedPixelCoords: boolean } | { ok: false; error: string }> {
    const trimmedRef = step.ref?.trim()
    const resolvedElement = trimmedRef && prevSnapshot ? prevSnapshot.elements.get(trimmedRef) : undefined
    const deliveryMode: ComputerInputDeliveryMode =
      step.deliveryMode === 'foreground' ? 'foreground' : 'background'
    let usedPixelCoords = false
    let outcome: ComputerActionOutcome

    try {
      if (step.action === 'click') {
        if (resolvedElement) {
          if (resolvedElement.elementToken) {
            outcome = await this.adapter.clickElement(
              liveWindow,
              resolvedElement.elementToken,
              { button: step.button, count: step.count, deliveryMode },
              signal,
            )
          } else {
            const point = resolveElementClickPoint(resolvedElement, prevSnapshot?.screenshot)
            if (!point.ok) {
              return { ok: false, error: point.error }
            }
            usedPixelCoords = true
            outcome = await this.adapter.clickCoordinates(
              liveWindow,
              point.x,
              point.y,
              prevSnapshot!.captureId,
              { button: step.button, count: step.count, deliveryMode },
              signal,
            )
          }
        } else {
          usedPixelCoords = true
          outcome = await this.adapter.clickCoordinates(
            liveWindow,
            Math.round(step.x!),
            Math.round(step.y!),
            step.captureId ?? prevSnapshot?.captureId ?? '',
            {
              button: step.button,
              count: step.count,
              deliveryMode,
              ...(step.fromZoom ? { fromZoom: true } : {}),
            },
            signal,
          )
        }
      } else if (step.action === 'type') {
        if (!resolvedElement) {
          if (!trimmedRef && canTypeWithoutRef(prevSnapshot, deliveryMode)) {
            const typedOutcome = await this.adapter.typeText(liveWindow, step.text!, signal, { deliveryMode })
            outcome = await this.maybeFallbackUnicodeType(liveWindow, undefined, step.text!, typedOutcome, lease, signal)
          } else {
            return {
              ok: false,
              error: missingTypeRefError(prevSnapshot, deliveryMode),
            }
          }
        } else if (!resolvedElement.elementToken) {
          outcome = {
            effect: 'refused',
            completion: 'not_started',
            route: 'accessibility',
            summary: `Refused to type into ${resolvedElement.ref}: element has no accessibility token for direct typing or non-activating focus.`,
            uncertain: false,
          }
        } else {
          if (this.adapter.setElementValue) {
            // Route typing directly to the approved editable accessibility element first.
            const setRes = await this.adapter.setElementValue(
              liveWindow,
              resolvedElement.elementToken,
              step.text!,
              signal,
              { deliveryMode },
            )
            // Only consider fallback when the SDK positively reports the action never started
            // for a non-stale reason (stale_token / stale_bare_row go straight to token recovery).
            const isStaleTokenRefusal =
              setRes.errorCode === 'stale_token' || setRes.errorCode === 'stale_bare_row'
            if (setRes.effect !== 'refused' || setRes.completion !== 'not_started' || isStaleTokenRefusal) {
              outcome = setRes
            } else if (signal?.aborted || lease.revoked) {
              outcome = cancelledOutcome()
            } else if (this.adapter.focusElement) {
              const focusOutcome = await this.adapter.focusElement(
                liveWindow,
                resolvedElement.elementToken,
                signal,
              )
              if (focusOutcome.effect !== 'confirmed' || focusOutcome.completion !== 'completed' || focusOutcome.uncertain) {
                outcome = {
                  ...focusOutcome,
                  summary: `Stopped before typing into ${resolvedElement.ref}: non-activating focus was ${focusOutcome.effect} (${focusOutcome.completion}) — re-observe window state before retrying.`,
                }
              } else if (signal?.aborted || lease.revoked) {
                outcome = cancelledOutcome()
              } else {
                const typedOutcome = await this.adapter.typeText(liveWindow, step.text!, signal, { deliveryMode })
                outcome =
                  deliveryMode === 'foreground'
                    ? await this.maybeFallbackUnicodeType(liveWindow, resolvedElement, step.text!, typedOutcome, lease, signal)
                    : typedOutcome
              }
            } else if (deliveryMode === 'background') {
              if (this.adapter.typeElement) {
                const directType = await this.adapter.typeElement(
                  liveWindow,
                  resolvedElement.elementToken,
                  step.text!,
                  signal,
                  { deliveryMode },
                )
                if (directType.effect === 'refused' && directType.completion === 'not_started') {
                  outcome = {
                    effect: 'refused',
                    completion: 'not_started',
                    route: directType.route || 'accessibility',
                    summary: `Refused to type into ${resolvedElement.ref}: direct set_value (${setRes.summary}) and element_token typing (${directType.summary}) were both refused in background.`,
                    uncertain: false,
                    ...(directType.errorCode || setRes.errorCode
                      ? { errorCode: directType.errorCode ?? setRes.errorCode }
                      : {}),
                  }
                } else {
                  outcome = directType
                }
              } else {
                // Never click an element or send unfocused keys to simulate typing in background.
                outcome = {
                  effect: 'refused',
                  completion: 'not_started',
                  route: 'accessibility',
                  summary: `Refused to type into ${resolvedElement.ref}: direct set_value is unsupported (${setRes.summary}) and this backend cannot focus or target the field without activating it.`,
                  uncertain: false,
                  ...(setRes.errorCode ? { errorCode: setRes.errorCode } : {}),
                }
              }
            } else {
              outcome = await this.focusAndTypeForeground(
                liveWindow,
                resolvedElement,
                step.text!,
                lease,
                signal,
              )
            }
          } else if (this.adapter.focusElement) {
            const focusOutcome = await this.adapter.focusElement(
              liveWindow,
              resolvedElement.elementToken,
              signal,
            )
            if (focusOutcome.effect !== 'confirmed' || focusOutcome.completion !== 'completed' || focusOutcome.uncertain) {
              outcome = {
                ...focusOutcome,
                summary: `Stopped before typing into ${resolvedElement.ref}: non-activating focus was ${focusOutcome.effect} (${focusOutcome.completion}) — re-observe window state before retrying.`,
              }
            } else if (signal?.aborted || lease.revoked) {
              outcome = cancelledOutcome()
            } else {
              const typedOutcome = await this.adapter.typeText(liveWindow, step.text!, signal, { deliveryMode })
              outcome =
                deliveryMode === 'foreground'
                  ? await this.maybeFallbackUnicodeType(liveWindow, resolvedElement, step.text!, typedOutcome, lease, signal)
                  : typedOutcome
            }
          } else if (deliveryMode === 'foreground') {
            outcome = await this.focusAndTypeForeground(
              liveWindow,
              resolvedElement,
              step.text!,
              lease,
              signal,
            )
          } else if (this.adapter.typeElement) {
            outcome = await this.adapter.typeElement(
              liveWindow,
              resolvedElement.elementToken,
              step.text!,
              signal,
              { deliveryMode },
            )
          } else {
            outcome = {
              effect: 'refused',
              completion: 'not_started',
              route: 'accessibility',
              summary: `Refused to type into ${resolvedElement.ref}: direct set_value is unavailable and this backend cannot focus or target the field without activating it.`,
              uncertain: false,
            }
          }
        }
      } else if (step.action === 'menu') {
        if (!this.adapter.invokeMenu) {
          outcome = {
            effect: 'refused',
            completion: 'not_started',
            route: 'accessibility',
            summary: 'Native menu invocation is not supported by the active desktop driver.',
            uncertain: false,
          }
        } else {
          const pathSegments = (step.menuPath ?? []).map((s) => s.trim()).filter(Boolean)
          outcome = await this.adapter.invokeMenu(liveWindow, pathSegments, { deliveryMode }, signal)
        }
      } else if (step.action === 'press') {
        outcome = await this.pressWindowKey(liveWindow, step.key!, step.modifiers, deliveryMode, lease, signal)
      } else {
        if (resolvedElement?.elementToken) {
          outcome = await this.adapter.scroll(
            liveWindow,
            0,
            0,
            step.direction!,
            step.amount ?? 3,
            signal,
            { deliveryMode, elementToken: resolvedElement.elementToken },
          )
        } else {
          if (typeof step.x === 'number' && typeof step.y === 'number') usedPixelCoords = true
          const defaultX =
            prevSnapshot?.screenshot?.frameValid && prevSnapshot.screenshot.width > 0
              ? Math.round(prevSnapshot.screenshot.width / 2)
              : Math.round((liveWindow.bounds.width * (prevSnapshot?.screenshot?.scale ?? 1)) / 2)
          const defaultY =
            prevSnapshot?.screenshot?.frameValid && prevSnapshot.screenshot.height > 0
              ? Math.round(prevSnapshot.screenshot.height / 2)
              : Math.round((liveWindow.bounds.height * (prevSnapshot?.screenshot?.scale ?? 1)) / 2)
          const sx = typeof step.x === 'number' ? Math.round(step.x) : defaultX
          const sy = typeof step.y === 'number' ? Math.round(step.y) : defaultY
          outcome = await this.adapter.scroll(
            liveWindow,
            sx,
            sy,
            step.direction!,
            step.amount ?? 3,
            signal,
            { deliveryMode },
          )
        }
      }
    } catch (error) {
      return { ok: false, error: `Desktop action failed: ${errorMessage(error)}` }
    }

    return { ok: true, outcome, usedPixelCoords }
  }

  private async verifyLeaseAndWindow(
    turnId: string,
    signal?: AbortSignal,
    approvedWindow?: DiscoveredWindow,
    requireTitleMatch = true,
  ): Promise<{ ok: true; lease: TurnLease; status: ComputerCapabilityStatus; liveWindow: DiscoveredWindow } | { ok: false; error: string }> {
    if (signal?.aborted) {
      this.releaseTurn(turnId)
      return { ok: false, error: 'Desktop access was invalidated because the turn was stopped.' }
    }
    const lease = this.leases.get(turnId)
    if (!lease || lease.revoked) {
      return { ok: false, error: 'No desktop window is authorized for this turn. Call computer_open first.' }
    }
    const status = await this.probe(signal)
    if (lease.revoked || signal?.aborted) return { ok: false, error: 'Desktop access ended during the window check.' }
    if (!status.available) {
      return { ok: false, error: status.reason ?? `Computer Use is unavailable: ${status.summary}` }
    }
    const windows = await this.adapter.listWindows(signal)
    if (lease.revoked || signal?.aborted) return { ok: false, error: 'Desktop access ended during the window check.' }
    const liveWindow = windows.find((w) => w.windowId === lease.window.windowId && w.pid === lease.window.pid)
    if (!liveWindow) {
      this.releaseTurn(turnId)
      return {
        ok: false,
        error: `Authorized window ${windowLabel(lease.window)} is no longer open. Call computer_list and computer_open to authorize another window.`,
      }
    }
    if (liveWindow.appName !== lease.window.appName) {
      this.releaseTurn(turnId)
      return {
        ok: false,
        error: `Authorized window identity changed (expected ${lease.window.appName}, found ${liveWindow.appName}). Authorization revoked.`,
      }
    }
    if (
      approvedWindow &&
      (liveWindow.windowId !== approvedWindow.windowId ||
        (requireTitleMatch &&
          normalizeWindowTitleForIdentity(liveWindow.title) !==
            normalizeWindowTitleForIdentity(approvedWindow.title)))
    ) {
      return {
        ok: false,
        error: `Authorized window changed while approval was pending (expected ${windowLabel(approvedWindow)}, found ${windowLabel(liveWindow)}). Inspect with computer_snapshot and re-approve.`,
      }
    }
    lease.window = liveWindow
    return { ok: true, lease, status, liveWindow }
  }

  private async captureForLease(
    lease: TurnLease,
    status: ComputerCapabilityStatus,
    wantScreenshot: boolean,
    signal?: AbortSignal,
    options?: {
      targetWindow?: DiscoveredWindow
      query?: string
      maxElements?: number
      since?: string
      diffAgainst?: BoundSnapshot
      skipLazyRetry?: boolean
    },
  ): Promise<ComputerObservationResult> {
    const targetWindow = options?.targetWindow ?? lease.window
    const maxElements = options?.maxElements ?? DEFAULT_MAX_ELEMENTS
    const query = options?.query?.trim() || undefined
    const since = options?.since?.trim() || undefined
    const diffAgainst = options?.diffAgainst
    const includeScreenshot = wantScreenshot && status.screenCaptureAvailable

    const fetchState = (useSince?: string) =>
      this.adapter.getWindowState(
        targetWindow,
        {
          includeScreenshot,
          maxElements,
          maxDepth: DEFAULT_MAX_DEPTH,
          timeoutMs: 2000,
          ...(query ? { query } : {}),
          ...(useSince ? { since: useSince } : {}),
        },
        signal,
      )

    let fullRead = !since
    let raw: RawWindowState = await fetchState(since)

    if (lease.revoked || signal?.aborted) throw new Error('Desktop access ended during capture.')
    if (raw.pid !== targetWindow.pid || raw.windowId !== targetWindow.windowId) {
      this.releaseTurn(lease.turnId)
      throw new Error('The driver captured a different window. Access revoked. Call computer_open again.')
    }

    // When the SDK answers a `since` read with empty `elements`, preserve refs so
    // the window never collapses into a false degraded/empty snapshot.
    if (since && raw.elements.length === 0) {
      if (raw.sinceStatus === 'no_change' && diffAgainst && diffAgainst.elementList.length > 0) {
        raw = {
          ...raw,
          elements: rebindSnapshotElements(diffAgainst, raw.snapshotId),
          ...(diffAgainst.totalElementCount !== undefined && raw.totalElementCount === undefined
            ? { totalElementCount: diffAgainst.totalElementCount }
            : {}),
          ...(diffAgainst.elementsComplete !== undefined && raw.elementsComplete === undefined
            ? { elementsComplete: diffAgainst.elementsComplete }
            : {}),
        }
      } else if (raw.sinceStatus === 'diff' && !query && !signal?.aborted) {
        const full = await fetchState(undefined)
        if (lease.revoked || signal?.aborted) throw new Error('Desktop access ended during capture.')
        if (full.pid === targetWindow.pid && full.windowId === targetWindow.windowId) {
          raw = full
          fullRead = true
        }
      }
    }

    const SPARSE_CONTAINER_ROLES = new Set(['window', 'frame', 'application', 'root pane'])
    const isSparse = (state: RawWindowState): boolean =>
      !state.elements.some(
        (e) =>
          Boolean(e.actions?.length) ||
          (Boolean(e.elementToken) && !SPARSE_CONTAINER_ROLES.has(e.role.trim().toLowerCase())),
      )

    // GTK4, Qt6, and Electron often populate AT-SPI lazily after the first read.
    if (
      !options?.skipLazyRetry &&
      !since &&
      !query &&
      status.atspiAvailable &&
      (raw.degraded || isSparse(raw)) &&
      !signal?.aborted
    ) {
      await delay(LAZY_ATSPI_RETRY_DELAY_MS, undefined, { signal })
      if (lease.revoked || signal?.aborted) throw new Error('Desktop access ended during capture.')
      const retried = await fetchState(undefined)
      if (retried.pid === targetWindow.pid && retried.windowId === targetWindow.windowId) {
        if (!isSparse(retried) || !retried.degraded || retried.elements.length > raw.elements.length) {
          raw = retried
        }
      }
    }

    if (targetWindow.windowId === lease.window.windowId && fullRead && !query && !raw.truncated && raw.elementsComplete !== false) {
      lease.allowedChildWindowIds.clear()
    }
    for (const child of [...(raw.popups ?? []), ...(raw.dialogs ?? [])]) {
      lease.allowedChildWindowIds.add(child.windowId)
    }

    const elements = new Map<string, WindowElementRef>()
    const elementList: WindowElementRef[] = []
    for (const el of raw.elements) {
      const ref = `c${lease.nextRef++}`
      const entry: WindowElementRef = { ...el, ref }
      elements.set(ref, entry)
      elementList.push(entry)
    }

    let sinceStatus = raw.sinceStatus
    let treeDiff = raw.treeDiff ? sanitizeDesktopTreeText(raw.treeDiff) : undefined
    if (diffAgainst && !query) {
      if (raw.sinceStatus === 'no_change') {
        sinceStatus = 'no_change'
        treeDiff = undefined
      } else {
        const computed = computeSnapshotDiff(diffAgainst.elementList, elementList)
        sinceStatus = computed.status
        treeDiff = computed.text
      }
    }

    const sparse = isSparse(raw)
    let degradedReason = raw.degradedReason || (sparse ? 'Too few interactive controls' : undefined)
    if (
      (raw.degraded || sparse) &&
      status.atspiAvailable &&
      !query &&
      !/atspi_bridge_disabled|NO_AT_BRIDGE=1/i.test(degradedReason ?? '')
    ) {
      const envIssues = await inspectProcessA11yEnv(targetWindow.pid)
      if (envIssues.length > 0) {
        const envNote = `atspi_bridge_disabled: target pid ${targetWindow.pid} runs with ${envIssues.join(', ')}, disabling AT-SPI accessibility refs. Relaunch without those variables for semantic control access.`
        degradedReason = degradedReason ? `${degradedReason} — ${envNote}` : envNote
      }
    }

    const treeText = formatElementsTree(elementList, raw)
    const snapshot: BoundSnapshot = {
      captureId: raw.snapshotId,
      capturedAt: Date.now(),
      window: {
        ...targetWindow,
        appName: raw.appName || targetWindow.appName,
        title: raw.windowTitle || targetWindow.title,
      },
      elements,
      elementList,
      treeText,
      ...(raw.observationsText ? { observationsText: sanitizeDesktopTreeText(raw.observationsText) } : {}),
      ...(raw.totalElementCount !== undefined ? { totalElementCount: raw.totalElementCount } : {}),
      ...(raw.returnedElementCount !== undefined ? { returnedElementCount: raw.returnedElementCount } : {}),
      ...(raw.filteredElementCount !== undefined ? { filteredElementCount: raw.filteredElementCount } : {}),
      ...(raw.elementsComplete !== undefined ? { elementsComplete: raw.elementsComplete } : {}),
      degraded: raw.degraded || sparse,
      ...(degradedReason ? { degradedReason } : {}),
      truncated: raw.truncated,
      ...(raw.truncationReason ? { truncationReason: raw.truncationReason } : {}),
      ...(raw.truncationHint ? { truncationHint: raw.truncationHint } : {}),
      ...(sinceStatus ? { sinceStatus } : {}),
      ...(treeDiff ? { treeDiff } : {}),
      ...(raw.popups ? { popups: raw.popups } : {}),
      ...(raw.dialogs ? { dialogs: raw.dialogs } : {}),
      ...(query ? { query } : {}),
      maxElements,
      ...(raw.screenshot ? { screenshot: raw.screenshot } : {}),
    }

    lease.snapshot = snapshot
    lease.lastZoom = undefined

    let insufficientEvidence: string | undefined
    if (snapshot.degraded && !snapshot.screenshot?.frameValid) {
      insufficientEvidence = wantScreenshot
        ? 'No valid screenshot was returned and the accessibility tree may be incomplete. Take a fresh snapshot before acting.'
        : 'The accessibility tree exposes insufficient interactive controls. A valid screenshot and a model with confirmed vision support may be needed.'
    }

    const inputLimitations: string[] = []
    for (const item of status.limitations) {
      if (item && !inputLimitations.includes(item)) inputLimitations.push(item)
    }
    const hasSyntheticInput =
      status.inputModes.windowScopedPointer || status.inputModes.xsendEvent || status.inputModes.hyprlandPlugin
    const hyprLimited =
      Boolean(status.hyprlandPluginState) &&
      status.hyprlandPluginState !== 'not_applicable' &&
      status.hyprlandPluginState !== 'input_available'
    if (!hasSyntheticInput) {
      const hyprNote = status.hyprlandPluginState ? hyprlandPluginLimitation(status.hyprlandPluginState) : null
      if (hyprNote) {
        if (!inputLimitations.includes(hyprNote)) inputLimitations.push(hyprNote)
      } else if (!status.atspiAvailable) {
        const note =
          'Background synthetic input (pixel clicks, key presses, scroll) is unavailable; request delivery_mode: "foreground" if the user allows bringing the window forward.'
        if (!inputLimitations.includes(note)) inputLimitations.push(note)
      }
    }
    if (status.atspiAvailable && (!hasSyntheticInput || hyprLimited)) {
      const syntheticRequirement =
        status.hyprlandPluginState && status.hyprlandPluginState !== 'not_applicable'
          ? 'the Hyprland input plugin'
          : 'compositor background input'
      const atspiNote = `Accessibility (AT-SPI) is ready: direct \`type\` on an editable \`ref\` works in the background without foreground permission; only synthetic key/pointer input requires ${syntheticRequirement} or approved \`foreground\` delivery.`
      if (!inputLimitations.includes(atspiNote)) inputLimitations.push(atspiNote)
    }

    return {
      window: snapshot.window,
      snapshot,
      ...(insufficientEvidence ? { insufficientEvidence } : {}),
      ...(inputLimitations.length > 0 ? { inputLimitations } : {}),
    }
  }

  async close(): Promise<void> {
    for (const turnId of [...this.leases.keys()]) {
      this.releaseTurn(turnId)
    }
    await this.adapter.close()
  }
}

function rebindSnapshotElements(prev: BoundSnapshot, newSnapshotId: string): RawWindowState['elements'] {
  const oldPrefix = `${prev.captureId}:`
  return prev.elementList.map(({ ref: _ref, ...el }) => {
    const token = el.elementToken
    const reboundToken =
      token?.startsWith(oldPrefix) ? `${newSnapshotId}:${token.slice(oldPrefix.length)}` : token
    return {
      ...el,
      ...(reboundToken ? { elementToken: reboundToken } : {}),
    }
  })
}

function formatDiffElement(el: WindowElementRef, includeRef: boolean): string {
  const parts = includeRef ? [el.ref, el.role] : [el.role]
  if (el.label) parts.push(`"${el.label.replace(/\s+/g, ' ').slice(0, 80)}"`)
  if (isSensitiveElement(el)) {
    if (el.value !== undefined && el.value !== '') parts.push('[filled]')
  } else if (el.value !== undefined && el.value !== '') {
    parts.push(`value="${el.value.replace(/\s+/g, ' ').slice(0, 80)}"`)
  }
  if (el.enabled === false) parts.push('[disabled]')
  if (el.selected === true) parts.push('[selected]')
  return parts.join(' ')
}

function elementDiffKey(el: WindowElementRef, counts: Map<string, number>): string {
  const base = `${el.role.trim().toLowerCase()}|${(el.label ?? '').trim().toLowerCase()}|${el.depth}`
  const n = counts.get(base) ?? 0
  counts.set(base, n + 1)
  return `${base}#${n}`
}

function elementDiffState(el: WindowElementRef): string {
  const val = isSensitiveElement(el)
    ? el.value
      ? '[filled]'
      : ''
    : (el.value ?? '')
  return `${val}|${el.enabled !== false}|${el.selected === true}`
}

function computeSnapshotDiff(
  prevElements: WindowElementRef[],
  nextElements: WindowElementRef[],
): { status: 'diff' | 'no_change'; text?: string } {
  const prevCounts = new Map<string, number>()
  const prevMap = new Map<string, { el: WindowElementRef; state: string }>()
  for (const el of prevElements) {
    prevMap.set(elementDiffKey(el, prevCounts), { el, state: elementDiffState(el) })
  }

  const nextCounts = new Map<string, number>()
  const lines: string[] = []
  const seen = new Set<string>()
  for (const el of nextElements) {
    const key = elementDiffKey(el, nextCounts)
    seen.add(key)
    const prev = prevMap.get(key)
    if (!prev) {
      lines.push(`+ ${formatDiffElement(el, true)}`)
    } else if (prev.state !== elementDiffState(el)) {
      lines.push(`~ ${formatDiffElement(el, true)}`)
    }
  }
  for (const [key, entry] of prevMap) {
    if (!seen.has(key)) {
      lines.push(`- ${formatDiffElement(entry.el, false)}`)
    }
  }

  if (lines.length === 0) return { status: 'no_change' }
  const MAX_DIFF_LINES = 30
  if (lines.length > MAX_DIFF_LINES) {
    return {
      status: 'diff',
      text: `${lines.slice(0, MAX_DIFF_LINES).join('\n')}\n... (+${lines.length - MAX_DIFF_LINES} more changes)`,
    }
  }
  return { status: 'diff', text: lines.join('\n') }
}

function formatElementsTree(elements: WindowElementRef[], raw: RawWindowState): string {
  const lines: string[] = []
  for (const el of elements) {
    const indent = ' '.repeat(Math.min(el.depth, 8))
    const parts = [`${indent}${el.ref}`, el.role]
    if (el.label) parts.push(`"${el.label.replace(/\s+/g, ' ').slice(0, 120)}"`)
    if (isSensitiveElement(el)) {
      if (el.value !== undefined && el.value !== '') parts.push('[filled]')
      parts.push(
        el.isPassword || el.role.toLowerCase().includes('password')
          ? '<password — do not fill>'
          : '<sensitive — do not fill>',
      )
    } else if (el.value !== undefined && el.value !== '') {
      parts.push(`value="${el.value.replace(/\s+/g, ' ').slice(0, 80)}"`)
    }
    if (el.enabled === false) parts.push('[disabled]')
    if (el.selected === true) parts.push('[selected]')
    if (el.actions && el.actions.length > 0) {
      const seenActions = new Set<string>()
      const dedupedActions: string[] = []
      for (const action of el.actions) {
        const key = action.toLowerCase()
        if (seenActions.has(key)) continue
        seenActions.add(key)
        dedupedActions.push(action)
        if (dedupedActions.length >= 6) break
      }
      parts.push(`[actions=${dedupedActions.join(',')}]`)
    }
    lines.push(parts.join(' '))
  }
  if (lines.length === 0 && raw.treeMarkdown) {
    return sanitizeDesktopTreeText(raw.treeMarkdown).slice(0, 8000)
  }
  return lines.join('\n')
}
