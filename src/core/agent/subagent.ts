import { closeParagraph } from '../../util/format.js'
import type { Message, Provider, ReasoningEffort } from '../providers/types.js'
import type { SkillSummary } from '../skills/index.js'
import type { ProjectPlacement } from '../projects.js'
import type { ProjectInstructions } from './instructions.js'
import type { RunTrace } from './loop.js'
import type { ToolContext, ToolEffect, ToolRegistry, ToolResult } from '../tools/index.js'
import type { BrowserFacts } from '../browser/index.js'
import type { GoogleState } from '../google/state.js'
import type { SearchState } from '../search/state.js'
import type { CredentialStatus } from '../config/credentials.js'
import type { McpFacts } from '../mcp/servers.js'
import { isPlanTool } from '../tools/permission.js'
import { isComputerToolName } from '../computer/tools.js'
import { runAgent, type ToolPermission } from './loop.js'
import { buildSystemPrompt, SUBAGENT_SYSTEM_PROMPT, type SystemPromptBot } from './system.js'

export interface SubagentRun {
  bot?: SystemPromptBot
  provider: Provider
  model: string
  registry: ToolRegistry
  cwd: string
  skills?: SkillSummary[]
  /**
   * The rules of the parent turn's project, already resolved: a subagent works in the
   * same folder, so it keeps the same conventions the parent does. Absent when the
   * turn has no project, or the project carries no instructions.
   */
  instructions?: ProjectInstructions
  /**
   * The rules of the install, already resolved: a delegated task runs under the
   * same `~/.milo/AGENTS.md` the parent does.
   */
  ownInstructions?: ProjectInstructions
  /**
   * Bounded user messages from the parent session, so active session constraints
   * (such as privacy boundaries) reach the subagent even if omitted from `input.prompt`.
   */
  sessionUserMessages?: readonly string[]
  /** The folder a delegated write may not leave; the parent's project. */
  confineTo?: string
  /** How the delegated shell is contained, when the parent's is. */
  sandbox?: 'off' | 'workspace'
  /**
   * The project the parent turn works in, already resolved. A delegated task
   * works in the same folder, so it carries the same project — and the code
   * brief that comes with it.
   */
  project?: ProjectPlacement
  /**
   * The live state the setup section carries. A subagent is handed the parent's
   * whole catalog, so the browser, the external servers and the Google grant are
   * tools it can call — and it must be able to read their state the same way the
   * parent does, or "the catalog is the state" leaves it guessing.
   */
  browser?: BrowserFacts | null
  mcp?: McpFacts | null
  search?: SearchState | null
  google?: GoogleState | null
  credentials?: readonly CredentialStatus[] | null
  signal: AbortSignal
  steering?: string[]
  onSteer?: (text: string) => void
  /**
   * Whether this subtask is planning rather than doing. Its catalog keeps the tools
   * that read, stay inside Milo, or delegate; the permission it inherits from the
   * parent refuses anything that would still change something.
   */
  plan?: boolean
  /**
   * A step of the subtask that may have changed something — a file written, a command
   * run. A subagent works in the folder the parent turn works in, so what it changes is
   * the same folder a watching surface re-reads: without this, a delegated write would
   * leave the screen showing what was there before it.
   */
  onSideEffect?: (effect: ToolEffect) => void
  /** The parent turn's policy and prompt, so the subagent's actions ask the same way. */
  permission?: ToolPermission
  maxSteps?: number
  maxTokens?: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  /** The subtask, exactly as the `task` tool received it. */
  input: { description: string; prompt: string }
  /** The parent's memory, recall, address and delivery, so the subagent's tools still work. */
  context: Pick<ToolContext, 'remember' | 'memories' | 'recall' | 'origin' | 'routine' | 'sendFile' | 'standingGrants' | 'attachments' | 'inspectAttachmentImage'>
  /** Carried through from the parent turn, so the subtask's requests are logged too. */
  trace?: RunTrace
}

/**
 * Runs one delegated subtask to completion and hands back only its report.
 *
 * The isolation is the point: the subagent gets a fresh transcript holding just
 * the instruction, so the tool calls it makes on the way — every read, every
 * search — never enter the parent's context. Only the final text does, which is
 * what keeps a long investigation from crowding out the conversation around it.
 */
export async function runSubagent(options: SubagentRun): Promise<ToolResult> {
  // Everything the parent has, except `task` itself: a subagent cannot delegate
  // again, so delegation stays one level deep instead of a chain that nothing
  // but maxSteps would stop. And except `todo`: the plan exists to be watched by
  // a person, and a subagent has no surface to draw it on. And except `sessions`:
  // pruning the install's conversations is the main turn's act, and the subagent's
  // context carries no session to manage or refuse against.
  const tools = options.registry.specs()
    .filter(
      (tool) =>
        tool.name !== 'task' &&
        tool.name !== 'crew' &&
        tool.name !== 'bot_trigger' &&
        tool.name !== 'todo' &&
        tool.name !== 'sessions' &&
        tool.name !== 'panel' &&
        tool.name !== 'job_status' &&
        tool.name !== 'job_wait' &&
        tool.name !== 'job_input' &&
        tool.name !== 'job_kill' &&
        (tool.name !== 'read_skill' || (options.skills?.length ?? 0) > 0) &&
        !isComputerToolName(tool.name),
    )
    .filter((tool) => !options.plan || isPlanTool(options.registry.get(tool.name)))
  const system = buildSystemPrompt({
    base: SUBAGENT_SYSTEM_PROMPT,
    cwd: options.cwd,
    provider: options.provider.id,
    model: options.model,
    tools,
    skills: options.skills,
    instructions: options.instructions,
    ownInstructions: options.ownInstructions,
    sessionUserMessages: options.sessionUserMessages,
    project: options.project,
    browser: options.browser ?? null,
    mcp: options.mcp ?? null,
    search: options.search ?? null,
    google: options.google ?? null,
    credentials: options.credentials ?? null,
    memories: [],
    plan: options.plan,
    sandbox: options.sandbox,
    bot: options.bot,
  })
  const messages: Message[] = [
    { role: 'user', content: [{ type: 'text', text: options.input.prompt }] },
  ]
  const context: ToolContext = {
    cwd: options.cwd,
    signal: options.signal,
    confineTo: options.confineTo,
    sandbox: options.sandbox,
    remember: options.context.remember,
    memories: options.context.memories,
    recall: options.context.recall,
    origin: options.context.origin,
    routine: options.context.routine,
    sendFile: options.context.sendFile,
    standingGrants: options.context.standingGrants,
    attachments: options.context.attachments,
    browserExtensionAllowed: false,
    inspectAttachmentImage: options.context.inspectAttachmentImage,
  }

  let text = ''
  let failure: string | null = null
  const unconfirmedSteers: string[] = []
  const confirmSteers = () => {
    for (const steer of unconfirmedSteers.splice(0)) options.onSteer?.(steer)
  }
  try {
    for await (const event of runAgent({
      provider: options.provider,
      model: options.model,
      system,
      tools,
      registry: options.registry,
      messages,
      context,
      maxSteps: options.maxSteps,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      reasoningEffort: options.reasoningEffort,
      signal: options.signal,
      steering: options.steering,
      permission: options.permission,
      onSideEffect: options.onSideEffect,
      trace: options.trace,
    })) {
      if (event.type === 'text-delta') { confirmSteers(); text += event.delta }
      else if (event.type === 'reasoning-delta' || event.type === 'usage') confirmSteers()
      else if (event.type === 'done') {
        if ('message' in event) { confirmSteers(); failure = event.message }
        else if (event.finishReason === 'error') failure = 'The model ended with an error.'
        else confirmSteers()
      }
      else if (event.type === 'steer') unconfirmedSteers.push(event.text)
      else if (event.type === 'tool-start') {
        confirmSteers()
        text = closeParagraph(text)
      }
      // A subagent has no surface to report to, so a failure has to come back as
      // the result: the parent is the only one who can say it went wrong.
      else if (event.type === 'error') { confirmSteers(); failure = event.message }
    }
  } catch (error) {
    if (options.signal.aborted && error instanceof Error && error.name === 'AbortError') {
      const partial = text.trim()
      return { content: partial, isError: true }
    }
    throw error
  }

  const report = text.trim()
  if (failure) return { content: `The subagent could not finish: ${failure}${report ? `\n\nPartial report:\n${report}` : ''}`, isError: true }
  if (report) return { content: report }
  return {
    content: 'The subagent finished without a report.',
    isError: true,
  }
}
