import type { SearchProvider } from '../search/index.js'
import type { SkillLibrary } from '../skills/index.js'
import type { BrowserSession } from '../browser/index.js'
import { createBrowserTools } from '../browser/index.js'
import type { ComputerManager } from '../computer/index.js'
import { createComputerTools } from '../computer/index.js'
import type { Classifier } from '../classifier/index.js'
import type { JobManager } from '../jobs/index.js'
import type { GoogleAccount } from '../config/schema.js'
import type { McpServers } from '../mcp/servers.js'
import { applyPatchTool } from './apply-patch.js'
import { editFileTool } from './edit-file.js'
import { formatTool } from './format.js'
import { createGmailTools } from './gmail.js'
import { createDriveTools } from './drive.js'
import { createMailLabelTools } from './mail-labels.js'
import { createGmailWriteTools } from './mail-actions.js'
import { fetchUrlTool } from './fetch-url.js'
import { gitCommitTool, gitTool } from './git.js'
import { globTool } from './glob.js'
import { createJobTools } from './jobs.js'
import { grepTool } from './grep.js'
import { listDirTool } from './list-dir.js'
import { readFileTool } from './read-file.js'
import { readAttachmentTool } from './read-attachment.js'
import { readXPostTool } from './read-x-post.js'
import { recallTool } from './recall.js'
import { rememberTool } from './remember.js'
import { memoriesTool } from './memories.js'
import { panelTool } from './panel.js'
import { providersTool } from './providers.js'
import { routineTool } from './routine.js'
import { searchHistoryTool } from './search-history.js'
import { sendFileTool } from './send-file.js'
import { sessionsTool } from './sessions.js'
import { settingsTool } from './settings.js'
import { ToolRegistry } from './registry.js'
import { shellTool } from './shell.js'
import { createReadSkillTool } from './read-skill.js'
import { taskTool } from './task.js'
import { crewTool } from './crew.js'
import { botTriggerTool } from './bot-trigger.js'
import { todoTool } from './todo.js'
import { taskListsTool } from './task-lists.js'
import { instructionsTool } from './instructions.js'
import { viewImageTool } from './view-image.js'
import type { Tool } from './types.js'
import { createWebSearchTool } from './web-search.js'
import { writeFileTool } from './write-file.js'

export * from './types.js'
export * from './permission.js'
export * from './rules.js'
export { ToolRegistry } from './registry.js'
export { readFileTool } from './read-file.js'
export { readAttachmentTool } from './read-attachment.js'
export { viewImageTool } from './view-image.js'
export { listDirTool } from './list-dir.js'
export { globTool } from './glob.js'
export { grepTool } from './grep.js'
export { fetchUrlTool } from './fetch-url.js'
export { gitTool, gitCommitTool } from './git.js'
export { writeFileTool } from './write-file.js'
export { editFileTool } from './edit-file.js'
export { applyPatchTool, parsePatch, patchTargets } from './apply-patch.js'
export { formatTool, detectFormatter, formatCommand } from './format.js'
export { rememberTool } from './remember.js'
export { memoriesTool } from './memories.js'
export { instructionsTool } from './instructions.js'
export { recallTool } from './recall.js'
export { sessionsTool } from './sessions.js'
export { settingsTool } from './settings.js'
export { panelTool } from './panel.js'
export { providersTool } from './providers.js'
export { routineTool } from './routine.js'
export { searchHistoryTool } from './search-history.js'
export { sendFileTool } from './send-file.js'
export { shellTool } from './shell.js'
export { taskTool } from './task.js'
export { botTriggerTool } from './bot-trigger.js'
export { todoTool } from './todo.js'
export { taskListsTool } from './task-lists.js'
export { createWebSearchTool } from './web-search.js'
export { createReadSkillTool } from './read-skill.js'
export { Classifier, createClassifier, dangerousReviewer } from '../classifier/index.js'
export type { ClassifierQuestion, ClassifierAnswers, ClassifierOptions } from '../classifier/index.js'

export const builtinTools = [
  readFileTool,
  readAttachmentTool,
  viewImageTool,
  listDirTool,
  globTool,
  grepTool,
  fetchUrlTool,
  readXPostTool,
  gitTool,
  gitCommitTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  formatTool,
  rememberTool,
  memoriesTool,
  instructionsTool,
  recallTool,
  sessionsTool,
  searchHistoryTool,
  routineTool,
  sendFileTool,
  panelTool,
  taskTool,
  crewTool,
  botTriggerTool,
  todoTool,
  taskListsTool,
  providersTool,
  settingsTool,
  shellTool,
]

/**
 * The Google tool names, for the surfaces that say what a connection bought.
 *
 * Taken from the factories that will actually answer rather than typed out again,
 * so a line like `milo google status` cannot go on naming one service after the
 * grant has grown another.
 */
export function googleToolNames(account: GoogleAccount | null): string[] {
  return [...createGmailTools(account), ...createDriveTools(account)].map((tool) => tool.name)
}

/**
 * The Google tools that can change something, named apart from the read-only ones
 * so a surface can say what a grant buys without blurring the two. The label tool
 * is here because it sorts mail as a side effect, though a label itself never
 * reaches the account. Only the name is wanted, so the classifier is left out.
 */
export function googleWriteToolNames(account: GoogleAccount | null): string[] {
  return [
    ...createMailLabelTools({ account, classifier: null }),
    ...createGmailWriteTools(account),
  ].map((tool) => tool.name)
}

export interface ToolRegistryOptions {
  search?: SearchProvider | null
  /** The skills directory, live; `read_skill` is only registered when it holds one. */
  skills?: SkillLibrary
  /** The browser, when one is configured — its three tools ride along with it. */
  browser?: BrowserSession | null
  /** Native desktop Computer Use manager, when enabled. */
  computer?: ComputerManager | null
  /**
   * Google, when the config asks for it. Registered even with a null account:
   * the tools then answer "not connected, run `milo google connect`", which is a
   * thing the person can act on — an absent tool is only a silence.
   *
   * The classifier rides along because one of the tools — `mail_labels` — sorts
   * mail to answer which messages carry a label, the same model the inbox uses.
   */
  google?: { account: GoogleAccount | null; classifier?: Classifier | null } | null
  /**
   * The external servers, when any are configured. What is registered from them
   * is the cache of what they last said — the connection is the manager's own
   * business, started in the background and never waited for here.
   */
  mcp?: McpServers | null
  /**
   * The background jobs of this process. Its three tools — `job_status`, `job_wait`
   * and `job_kill` — are only registered when there is a manager behind them, so a
   * caller with none never offers a job tool it cannot answer.
   */
  jobs?: JobManager | null
}

/**
 * `web_search` is only registered when a search provider is configured, and
 * `skill` only when a skill is found at startup — the model never sees a tool it
 * has nothing to use on. The browser tools follow the same rule: off in the
 * config means absent from the catalog, not present and failing.
 *
 * What the registry is handed for skills is the library, not a list: which skills
 * exist is answered when the tool is called, so one installed while Milo runs is
 * served from the next turn on.
 */
export function createToolRegistry(options: ToolRegistryOptions = {}): ToolRegistry {
  const tools: Tool<unknown>[] = [...builtinTools]
  if (options.search) tools.push(createWebSearchTool(options.search))
  if (options.skills && options.skills.list().length > 0) tools.push(createReadSkillTool(options.skills))
  if (options.browser) tools.push(...createBrowserTools(options.browser))
  if (options.computer) tools.push(...createComputerTools(options.computer))
  if (options.google) {
    tools.push(...createGmailTools(options.google.account))
    tools.push(...createDriveTools(options.google.account))
    tools.push(...createMailLabelTools({ account: options.google.account, classifier: options.google.classifier ?? null }))
    tools.push(...createGmailWriteTools(options.google.account))
  }
  if (options.jobs) tools.push(...createJobTools(options.jobs))
  const registry = new ToolRegistry(tools)
  // Added after the built-ins, so the cache the servers bring lands in a registry
  // that already holds everything Milo ships. No name can collide anyway: every
  // MCP tool is prefixed `mcp__`.
  options.mcp?.register(registry)
  return registry
}

/**
 * Every tool a routine can be explicitly granted when created or edited outside
 * an LLM turn (`milo routines` CLI and web settings).
 */
export const GRANTABLE_ROUTINE_TOOLS: ReadonlySet<string> = new Set([
  ...builtinTools.map((tool) => tool.name),
  'web_search',
  'read_skill',
  'browser_open',
  'browser_snapshot',
  'browser_screenshot',
  'browser_act',
  'gmail_modify',
  'gmail_draft',
  'gmail_send',
  'mail_labels',
])

/** Returns any names in `allow` not present in `GRANTABLE_ROUTINE_TOOLS`. */
export function unknownGrantableTools(allow: readonly string[]): string[] {
  return allow.filter((name) => !GRANTABLE_ROUTINE_TOOLS.has(name))
}
