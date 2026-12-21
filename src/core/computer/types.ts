import type { ImageMime } from '../providers/types.js'

/** Observed state of the optional Hyprland Cua compositor plugin. */
export type HyprlandPluginState =
  | 'not_applicable'
  | 'not_installed'
  | 'installed_not_loaded'
  | 'loaded_discovery_only'
  | 'loaded_abi_mismatch'
  | 'loaded_unsupported_protocol'
  | 'loaded_transport_stopped'
  | 'loaded_disabled'
  | 'input_available'
  | 'unverified'

/** What the host desktop backend can currently observe and drive. */
export interface ComputerCapabilityStatus {
  available: boolean
  platform: NodeJS.Platform
  sdkVersion: string | null
  displayServer: 'wayland+xwayland' | 'wayland' | 'x11' | 'none' | 'unsupported'
  waylandEnabled: boolean
  atspiAvailable: boolean
  screenCaptureAvailable: boolean
  inputModes: {
    accessibility: boolean
    windowScopedPointer: boolean
    xsendEvent: boolean
    hyprlandPlugin: boolean
  }
  /** Detailed Hyprland plugin state from `hyprctl -j cua:status` and package presence. */
  hyprlandPluginState?: HyprlandPluginState
  /** Concrete compositor or environment limitations that affect what will succeed. */
  limitations: string[]
  /** Actionable reason when `available` is false. */
  reason?: string
  /** Single-line status shared across CLI, web, iOS, and the system prompt. */
  summary: string
}

export interface ComputerFacts {
  enabled: boolean
  status: ComputerCapabilityStatus
  boundWindow?: {
    appName: string
    title: string
    pid: number
    windowId: string
  } | null
}

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DiscoveredApp {
  pid: number
  name: string
  running: boolean
  active: boolean
  launchPath?: string
  kind?: string
}

export interface DiscoveredWindow {
  /** Native window identifier kept as a decimal string (never converted to `number`). */
  windowId: string
  pid: number
  appName: string
  title: string
  bounds: WindowBounds
  isOnScreen: boolean
}

export interface ElementFrame {
  x: number
  y: number
  width: number
  height: number
}

export interface RawWindowElement {
  elementIndex: bigint
  role: string
  depth: number
  elementToken?: string
  label?: string
  value?: string
  enabled?: boolean
  selected?: boolean
  isPassword?: boolean
  actions?: string[]
  /** Screen coordinates from AT-SPI (desktop space). Never pass directly to window-local click(x, y). */
  frame?: ElementFrame
  /** Window-local screenshot pixel coordinates returned by `get_window_state`. */
  screenshotFrame?: ElementFrame
}

export interface WindowElementRef extends RawWindowElement {
  /** Monotonic Milo-owned reference valid only for the current snapshot (e.g. `c1`). */
  ref: string
}

export interface WindowPopupInfo {
  windowId: string
  bounds?: WindowBounds
  title?: string
}

export interface WindowScreenshot {
  mimeType: ImageMime
  data: string
  width: number
  height: number
  frameValid: boolean
  /** Ratio of screenshot pixels to logical window points (`screenshot_scale` / `frame_scale`). */
  scale?: number
  /** Window bounds captured alongside the screenshot in logical desktop coordinates. */
  windowBounds?: WindowBounds
  screenshotErrorCode?: string
  screenshotError?: string
}

export interface RawWindowState {
  snapshotId: string
  pid: number
  windowId: string
  appName: string
  windowTitle: string
  treeMarkdown?: string
  elements: RawWindowElement[]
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
  screenshot?: WindowScreenshot
}

export type ComputerActionEffect = 'confirmed' | 'partial' | 'unverifiable' | 'suspected_noop' | 'refused'

/** Preserves the SDK's distinction between actions that never started, completed, or have unknown delivery. */
export type ComputerActionCompletion = 'not_started' | 'completed' | 'unknown'

export type ComputerActionDeliveryModeMeta = 'background' | 'foreground' | 'not_applicable' | 'unknown'

export interface ComputerActionEvidence {
  kind: 'value_readback' | 'window_change'
  detail?: string
}

export interface ComputerActionEscalation {
  target: 'pixel' | 'foreground' | 'page' | 'session'
  reason: 'route_unavailable' | 'delivery_failed' | 'effect_unconfirmed' | 'suspected_noop' | 'permission_required'
}

export type ComputerFailureCategory =
  | 'stale_target'
  | 'stale_token'
  | 'target_busy'
  | 'client_xwayland'
  | 'client_not_bound'
  | 'client_drops_background_keys'
  | 'unsupported_layout'
  | 'caps_lock'
  | 'invalid_capture'
  | 'atspi_bridge_disabled'
  | 'popup_keyboard_grab'
  | 'foreground_primary_binding'
  | 'background_unavailable'

export interface ComputerActionOutcome {
  effect: ComputerActionEffect
  completion: ComputerActionCompletion
  route: string
  summary: string
  uncertain: boolean
  deliveryMode?: ComputerActionDeliveryModeMeta
  deliveredCount?: number
  evidence?: ComputerActionEvidence[]
  escalation?: ComputerActionEscalation
  popupWindowId?: string
  failureCategory?: ComputerFailureCategory
  /** Structured refusal/error code preserved from Cua Driver. */
  errorCode?: string
  error?: string
  hint?: string
}

export interface ComputerVerifyPredicate {
  role?: string
  labelContains?: string
  valueEquals?: string
  enabled?: boolean
  selected?: boolean
  exists?: true
}

export interface ComputerVerifyResult {
  status: 'satisfied' | 'unsatisfied' | 'unknown'
  stable: boolean
  elapsedMs: number
  samples: number
  details: string[]
}

export interface ComputerZoomRegion {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface ComputerZoomResult {
  ok: true
  mimeType: ImageMime
  data: string
  width?: number
  height?: number
  region: ComputerZoomRegion
}

export interface ComputerToolPreview {
  /** Opaque in-memory preview reference; never a filesystem path or raw image payload. */
  id: string
  width: number
  height: number
}

export type ComputerScrollDirection = 'up' | 'down' | 'left' | 'right'

export type ComputerInputDeliveryMode = 'background' | 'foreground'

export interface ComputerDriverAdapter {
  probe(signal?: AbortSignal): Promise<ComputerCapabilityStatus>
  listApps(signal?: AbortSignal): Promise<DiscoveredApp[]>
  listWindows(signal?: AbortSignal): Promise<DiscoveredWindow[]>
  launchApp(
    input: { name?: string; launchPath?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string; pid?: number } | { ok: false; error: string }>
  getWindowState(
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
  ): Promise<RawWindowState>
  clickElement(
    window: DiscoveredWindow,
    elementToken: string,
    options?: { button?: 'left' | 'right' | 'middle'; count?: number; deliveryMode?: ComputerInputDeliveryMode },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome>
  clickCoordinates(
    window: DiscoveredWindow,
    x: number,
    y: number,
    captureId: string,
    options?: {
      button?: 'left' | 'right' | 'middle'
      count?: number
      deliveryMode?: ComputerInputDeliveryMode
      fromZoom?: boolean
    },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome>
  clickDesktopCoordinates?(
    x: number,
    y: number,
    options?: { button?: 'left' | 'right' | 'middle'; count?: number },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome>
  setElementValue?(
    window: DiscoveredWindow,
    elementToken: string,
    value: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome>
  /**
   * Optional non-activating focus primitive. Only implemented by backends that can
   * focus an exact editable field without activating controls and positively verify focus.
   */
  focusElement?(
    window: DiscoveredWindow,
    elementToken: string,
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome>
  /**
   * Optional element-token-bound typing primitive (`type_text` with `element_token`).
   * Only implemented by backends that target the exact editable element without clicking.
   */
  typeElement?(
    window: DiscoveredWindow,
    elementToken: string,
    text: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode },
  ): Promise<ComputerActionOutcome>
  typeText(
    window: DiscoveredWindow,
    text: string,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome>
  pressKey(
    window: DiscoveredWindow,
    key: string,
    modifiers?: string[],
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome>
  scroll(
    window: DiscoveredWindow,
    x: number,
    y: number,
    direction: ComputerScrollDirection,
    amount: number,
    signal?: AbortSignal,
    options?: { deliveryMode?: ComputerInputDeliveryMode; elementToken?: string },
  ): Promise<ComputerActionOutcome>
  invokeMenu?(
    window: DiscoveredWindow,
    menuPath: string[],
    options?: { deliveryMode?: ComputerInputDeliveryMode },
    signal?: AbortSignal,
  ): Promise<ComputerActionOutcome>
  verifyState?(
    window: DiscoveredWindow,
    predicate: ComputerVerifyPredicate,
    options?: { timeoutMs?: number; stableSamples?: number },
    signal?: AbortSignal,
  ): Promise<ComputerVerifyResult>
  zoomRegion?(
    window: DiscoveredWindow,
    region: ComputerZoomRegion,
    signal?: AbortSignal,
  ): Promise<ComputerZoomResult | { ok: false; error: string }>
  clipboardReadText?(signal?: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; error: string }>
  clipboardWriteText?(text: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; error: string }>
  close(): Promise<void>
}
