export {
  CuaDriverAdapter,
  driverErrorInfo,
  hyprlandPluginLimitation,
  hyprlandPluginSummaryTag,
  hyprlandRefusalGuidance,
  inspectProcessA11yEnv,
  OMARCHY_ACTIVATION_GUIDE,
  parseWindowStatePayload,
  probeComputerStatus,
  probeHyprlandPluginStatus,
  toOutcome,
  toolResultToOutcome,
} from './adapter.js'
export type { CommandProbeFn, HyprlandProbeDeps } from './adapter.js'
export {
  classifyComputerFailure,
  isPreDispatchRefusalCode,
  PRE_DISPATCH_REFUSAL_CODES,
} from './classify.js'
export type { FailureClassification } from './classify.js'
export {
  COMPUTER_SETUP_HELP_LABEL,
  computerSetupHelp,
  computerSetupUnavailableReply,
  isComputerSetupHelpState,
  withComputerSetupHelp,
} from './setup-help.js'
export type {
  ComputerSetupHelp,
  ComputerSetupHelpState,
  ComputerStatusWithHelp,
} from './setup-help.js'
export {
  buildThumbnail,
  ComputerPreviewStore,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_ENTRIES,
  PREVIEW_MAX_LONG_EDGE,
  PREVIEW_MAX_TOTAL_BYTES,
  PREVIEW_TTL_MS,
} from './preview-store.js'
export type { PreviewEntry, PreviewLookupResult, PreviewPutInput } from './preview-store.js'
export { sanitizeMessagesForPersistence, sanitizeToolArgsForPersistence } from './sanitize.js'
export type { ExecuteComputerRunOptions } from './runner.js'
export {
  ComputerManager,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_ELEMENTS,
  MAX_ACT_BATCH_STEPS,
  resolveElementClickPoint,
} from './session.js'
export type {
  BoundSnapshot,
  ComputerActInput,
  ComputerActResult,
  ComputerActStepInput,
  ComputerActStepOutcome,
  ComputerObservationResult,
  ComputerVerifyRequest,
  OpenTargetResolution,
  PendingOpenTarget,
  PlannedActionCheck,
  PlannedActionFailure,
  PlannedActionStepCheck,
} from './session.js'
export {
  COMPUTER_ACTIONS,
  createComputerTools,
  DEFAULT_COMPUTER_RUN_MAX_STEPS,
  isComputerToolName,
  MAX_COMPUTER_RUN_STEPS,
  toActInput,
} from './tools.js'
export type {
  ComputerActArgs,
  ComputerAction,
  ComputerListArgs,
  ComputerOpenArgs,
  ComputerRunArgs,
  ComputerSnapshotArgs,
} from './tools.js'
export type {
  ComputerActionCompletion,
  ComputerActionDeliveryModeMeta,
  ComputerActionEffect,
  ComputerActionEscalation,
  ComputerActionEvidence,
  ComputerActionNextCall,
  ComputerActionOutcome,
  ComputerCapabilityStatus,
  ComputerDriverAdapter,
  ComputerFacts,
  ComputerFailureCategory,
  ComputerScrollDirection,
  ComputerToolPreview,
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
  WindowElementRef,
  WindowPopupInfo,
  WindowScreenshot,
} from './types.js'
