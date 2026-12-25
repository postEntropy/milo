import { randomUUID } from 'node:crypto'
import { errorMessage, isAbort } from '../../util/errors.js'
import { executeComputerRun } from '../computer/runner.js'
import { sanitizeToolArgsForPersistence } from '../computer/sanitize.js'
import {
  DEFAULT_COMPUTER_RUN_MAX_STEPS,
  isComputerToolName,
  toActInput,
  validateComputerRunArgs,
  withDefaultDeliveryMode,
  type ComputerActArgs,
} from '../computer/tools.js'
import { saveImage } from '../images.js'
import { SECRET_REDACTED_NOTICE, redactSecrets, redactSecretsInValue } from '../secrets.js'
import {
  formatTurnJobContinuation,
  waitForJobs,
  type JobInfo,
  type JobManager,
} from '../jobs/index.js'
import { sleep } from '../providers/retry.js'
import { thinkingBudgetFor } from '../providers/thinking.js'
import { dropOldSnapshots } from '../sessions/compact.js'
import type {
  ContentPart,
  FinishReason,
  ImageRef,
  Message,
  Provider,
  ReasoningEffort,
  ReasoningPart,
  ToolSpec,
  TraceTag,
} from '../providers/types.js'
import type { TraceWriter } from '../traces.js'
import { currentTraceContext, withTraceContext } from '../trace-context.js'
import type { ToolContext, ToolEffect, ToolImage, ToolRegistry, ToolResult } from '../tools/index.js'
import {
  actsOnSomething,
  summarizeToolCall,
  type PermissionAsker,
  type PermissionPolicy,
} from '../tools/permission.js'
import { StepBudget } from './step-budget.js'
import type { AgentEvent } from './events.js'
import { CitationFilter, stripModelCitations } from './citations.js'
import { FollowUpFence, type FollowUpFencePart } from '../follow-ups.js'
import { GenUiFence } from '../genui-fence.js'

export interface ToolPermission {
  policy: PermissionPolicy
  ask?: PermissionAsker
  /**
   * The directory the calls of this turn are made from, when the turn knows it: a
   * session working in a project is judged against that project's root, not
   * against the install's own folder. Absent means the policy's own default.
   */
  cwd?: string
}

/**
 * A split part, as the events every surface already listens for: the prose outside
 * the block as `text-delta`, the tree inside it as `ui`. A surface draws a widget
 * from that pair without knowing it arrived in a fence — and a turn that draws is
 * told to draft, so the widget fills in as the tree is written rather than landing
 * whole at the end.
 */
function followUpEvents(parts: FollowUpFencePart[]): AgentEvent[] {
  return parts.map((part) =>
    part.kind === 'follow-ups'
      ? { type: 'follow-ups' as const, items: part.items }
      : { type: 'text-delta' as const, delta: part.text },
  )
}

function streamTextEvents(chunk: string, genUiFence: GenUiFence | null, followUpFence: FollowUpFence): AgentEvent[] {
  if (!genUiFence) return followUpEvents(followUpFence.push(chunk))
  const out: AgentEvent[] = []
  for (const part of genUiFence.push(chunk)) {
    if (part.kind === 'ui') out.push({ type: 'ui', render: part.render })
    else if (part.kind === 'ui-draft') out.push({ type: 'ui', render: part.render, draft: true })
    else out.push(...followUpEvents(followUpFence.push(part.text)))
  }
  return out
}

function finishTextEvents(genUiFence: GenUiFence | null, followUpFence: FollowUpFence): AgentEvent[] {
  const out: AgentEvent[] = []
  if (genUiFence) {
    for (const part of genUiFence.finish()) {
      if (part.kind === 'ui') out.push({ type: 'ui', render: part.render })
      else if (part.kind === 'ui-draft') out.push({ type: 'ui', render: part.render, draft: true })
      else out.push(...followUpEvents(followUpFence.push(part.text)))
    }
  }
  out.push(...followUpEvents(followUpFence.finish()))
  return out
}

/**
 * What a run tells the execution log: where to write, and what the run is.
 * Threaded from the session (the chat turn) into any subtask it delegates.
 */
export interface RunTrace {
  traces: TraceWriter
  purpose?: string
  surface?: string
  session?: string
  turn?: string
}

export interface RunAgentOptions {
  provider: Provider
  model: string
  system?: string
  systemDynamic?: string | (() => string | undefined)
  cacheKey?: string
  tools: ToolSpec[]
  registry: ToolRegistry
  messages: Message[]
  context: ToolContext
  maxSteps?: number
  maxTokens?: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  signal?: AbortSignal
  permission?: ToolPermission
  /**
   * Messages handed in while this turn is already running. Taken up as user
   * turns at a step boundary — the one point where the transcript is not
   * between a tool call and its result — so a correction reaches the model
   * without a second turn racing the first over the same transcript.
   *
   * The array belongs to the caller, which is what makes it safe to empty: the
   * turn drains it in place, and whatever is still in it when the turn ends was
   * never seen and can be run as its own turn.
   */
  steering?: string[]
  /**
   * How many page snapshots a request may still carry. Compaction runs between
   * turns, but a turn makes up to `maxSteps` requests, and a browser task looks
   * at the page after every action — so without this the transcript grows a
   * snapshot per step and every request after the first pays for all of them.
   */
  keepSnapshots?: number
  /**
   * Called once for each step that may have changed something outside Milo — a file
   * written, an edit, a command run — and not for one that only read. The loop is the
   * only place that knows what a step was, and `actsOnSomething` is the same judgement
   * the permission gate makes, so a surface watching a folder re-reads it on exactly the
   * steps that could have put something new in it.
   *
   * Said when the step is over, not when it starts: the change is on disk by then, which
   * is the moment there is something to read.
   */
  /** Called with the call that may have changed something, not for reads. */
  onSideEffect?: (effect: ToolEffect) => void
  /**
   * Whether this run draws an interface. The model writes the tree in a fenced
   * block inside its own answer, and the loop lifts it out of the stream below.
   * Absent means nothing is taught and nothing is drawn: a widget sent to a
   * surface with no way to show it would vanish rather than fail. What may be
   * drawn is the catalog, and it is the same catalog on every run that draws.
   */
  genui?: boolean
  /**
   * Where the execution log is written and what this run is. Every model request
   * is timed by the provider wrapper, which reads the tag this run puts on it;
   * the tool calls are timed here, where a call begins and ends. Absent means
   * nothing is logged and no tag is set.
   */
  trace?: RunTrace
}

const DEFAULT_MAX_STEPS = 500
const STEP_GUIDANCE = {
  checkpoint: 'Review the goal and evidence of progress. Continue autonomously if advancing. If stuck, change strategy or explain the blocker. Ask only for a necessary decision.',
  warn: 'The same action has repeatedly returned the same result. Change strategy now, wait for a running job if appropriate, or explain what prevents progress.',
}

/**
 * How a step whose stream died before the answer is asked again. A reset socket
 * is the common case, and it is transient: a second ask usually gets the answer
 * the first could not. Small and bounded — a stream that keeps dying is a
 * failure to report, not to spin on.
 */
const STREAM_RETRY_LIMIT = 2
const STREAM_RETRY_DELAY_MS = 500
const STREAM_RETRY_MAX_DELAY_MS = 4000

/**
 * What the model is told when the steps run out.
 *
 * A ceiling that ends in an error and nothing to read throws the turn away: the
 * transcript is already full of what was found. One last request — with the tools
 * taken away, so there is nothing left to call — turns the cliff into a report,
 * which is the difference between reading what Milo got and reading that Milo
 * stopped. Digging itself is untouched: the ceiling is still the ceiling, and
 * only what happens at it changes.
 */
const CLOSING_REQUEST = [
  'Answer now, in the language of the conversation, with what you have:',
  'what you found, what you could not get to, and what you would try next.',
  'This is the last request of the turn — do not call tools, and write plain prose:',
  'no tool call, no XML and no markup.',
].join(' ')

/** The fullwidth bar, U+FF5C, that the protocol tokens of a written-out call use. */
const PROTOCOL_MARK = '\uFF5C'

/**
 * What the no-tools request actually said. A model that answers it with a tool call
 * written as text (`<｜｜DSML｜｜ invoke ...>`) has not answered: the span holding the
 * protocol tokens is dropped, and prose before or after it is kept.
 */
function readableClosing(raw: string): string {
  const first = raw.indexOf(PROTOCOL_MARK)
  if (first < 0) return raw.trim()
  const start = raw.lastIndexOf('\n', first) + 1
  const last = raw.lastIndexOf(PROTOCOL_MARK)
  const newline = raw.indexOf('\n', last)
  const end = newline < 0 ? raw.length : newline + 1
  return (raw.slice(0, start) + raw.slice(end)).trim()
}

/**
 * What a call the turn never reached is answered as, when a stop lands between
 * two of them. It is a result, not a run: the call did not happen, and the
 * transcript has to say so — an assistant turn whose calls are not all answered
 * is one every wire after it refuses.
 */
const STOPPED_CALL_RESULT = 'The turn was stopped before this call ran.'

/**
 * The agent loop. Appends to `options.messages` in place so the caller's
 * conversation history stays in sync. Yields normalized events as they happen.
 */
export async function* runAgent(options: RunAgentOptions): AsyncGenerator<AgentEvent> {
  const { provider, registry, messages, context } = options
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  const budget = new StepBudget()
  let guidance: string | undefined
  let stalled = false
  const jobs = context.jobs
  const turnId = context.turnId ?? (jobs ? randomUUID() : undefined)
  const hasSteering = options.steering ? () => options.steering!.length > 0 : context.hasSteering
  const toolContext: ToolContext = {
    ...context,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(hasSteering !== undefined ? { hasSteering } : {}),
    ...(context.computer && !context.runComputerTask && context.computerAllowed !== false
      ? {
          runComputerTask: (input) =>
            executeComputerRun({
              manager: context.computer!,
              provider,
              model: options.model,
              reasoningEffort: options.reasoningEffort,
              visionConfirmed: context.visionConfirmed === true,
              cwd: context.cwd,
              turnId: input.turnId,
              sessionId: context.sessionId,
              goal: input.goal,
              maxSteps: input.maxSteps,
              deliveryMode: input.deliveryMode,
              signal: options.signal ?? context.signal,
              trace: options.trace,
            }),
        }
      : {}),
  }
  const trackTurnJobs = Boolean(jobs && turnId)
  const waitSignal =
    options.signal && options.signal !== toolContext.signal
      ? AbortSignal.any([options.signal, toolContext.signal])
      : (options.signal ?? toolContext.signal)
  // Stamped on every request this run makes, so the provider wrapper's line names
  // the purpose and the surface instead of guessing at them.
  const tag: TraceTag | undefined = options.trace
    ? {
        purpose: options.trace.purpose ?? 'chat',
        ...(options.trace.surface ? { surface: options.trace.surface } : {}),
        ...(options.trace.session ? { session: options.trace.session } : {}),
        ...(options.trace.turn ? { turn: options.trace.turn } : {}),
      }
    : undefined

  const resolveDynamic = (): string | undefined =>
    typeof options.systemDynamic === 'function' ? options.systemDynamic() : options.systemDynamic
  if (trackTurnJobs) jobs!.beginTurn(turnId!, toolContext.sessionId)
  try {
  for (let step = 0; step < maxSteps; step += 1) {
    if (step > 0 && (options.signal?.aborted || toolContext.signal.aborted)) {
      throw abortError()
    }
    // A message sent while this turn was running joins it here, at the one point
    // where the transcript is not halfway through a tool call.
    for (const steer of take(options.steering)) {
      const { text: cleanSteer, redacted } = redactSecrets(steer)
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: cleanSteer }],
        ...(redacted ? { mediaNotices: [SECRET_REDACTED_NOTICE] } : {}),
        at: Date.now(),
      })
      yield { type: 'steer', text: cleanSteer }
      if (redacted) {
        yield { type: 'text-delta', delta: `⚠ ${SECRET_REDACTED_NOTICE}\n\n` }
      }
    }
    if (trackTurnJobs) {
      const settled = consumeSettledTurnJobs(jobs!, turnId!)
      if (settled.length > 0) {
        messages.push(turnJobMessage(settled, jobs!.runningForTurn(turnId!)))
      }
    }

    const baseDynamic = resolveDynamic()
    const systemDynamic = guidance ? [baseDynamic, guidance].filter(Boolean).join('\n\n') : baseDynamic
    guidance = undefined
    const parts: ContentPart[] = []
    const toolCalls: { id: string; name: string; args: unknown }[] = []
    let text = ''
    const thoughts: ReasoningPart[] = []
    let finish: FinishReason = 'stop'

    // Before every request, not once a turn: what makes a page snapshot expensive
    // is that it is sent again on every step that follows it.
    dropOldSnapshots(messages, options.keepSnapshots)

    for (let attempt = 0; ; attempt += 1) {
      const reasoningTracker = createReasoningTracker(thoughts)
      const citations = new CitationFilter()
      const fence = options.genui ? new GenUiFence({ drafts: true }) : null
      const followUpFence = new FollowUpFence()
      try {
        yield { type: 'response-waiting' }
        // A block is written where the prose is, so it is split out of the stream
        // here, at the one place every surface listens. Fresh per request, not per
        // turn: a block left open when a request ends belongs to that request, and
        // must not swallow the next one's answer.
        for await (const event of provider.stream({
          model: options.model,
          messages,
          system: options.system,
          systemDynamic,
          cacheKey: options.cacheKey,
          tools: options.tools.length > 0 ? options.tools : undefined,
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          reasoningEffort: options.reasoningEffort,
          // Read off the effort, so the two wires mean the same thing by it: OpenAI
          // takes the level, Anthropic takes a token budget. Absent effort means
          // neither asks to think.
          thinkingBudget: options.reasoningEffort ? thinkingBudgetFor(options.reasoningEffort) : undefined,
          signal: options.signal,
          ...(tag ? { trace: tag } : {}),
        })) {
          if (event.type === 'reasoning-start') {
            const started = reasoningTracker.start()
            if (started) yield started
          } else if (event.type === 'reasoning') {
            if (event.replayed) {
              const closed = reasoningTracker.end()
              if (closed) yield closed
              reasoningTracker.append(event.delta)
              yield { type: 'reasoning-delta', delta: event.delta, replayed: true }
            } else {
              const started = reasoningTracker.start()
              if (started) yield started
              reasoningTracker.append(event.delta)
              yield { type: 'reasoning-delta', delta: event.delta }
            }
          } else if (event.type === 'reasoning-end') {
            const closed = reasoningTracker.end(event.durationMs)
            if (closed) yield closed
          } else if (event.type === 'reasoning-signature') {
            reasoningTracker.sign(event.signature)
          } else if (event.type === 'text') {
            const closed = reasoningTracker.end()
            if (closed) yield closed
            const clean = citations.push(event.delta)
            if (clean) {
              // The transcript keeps the answer as the model wrote it, block and all:
              // its own words are what the next request should see. Only what the
              // surface is handed is split.
              text += clean
              for (const part of streamTextEvents(clean, fence, followUpFence)) yield part
            }
          } else if (event.type === 'tool-call') {
            const closed = reasoningTracker.end()
            if (closed) yield closed
            toolCalls.push({ id: event.id, name: event.name, args: event.args })
          } else if (event.type === 'usage') {
            yield event
          } else if (event.type === 'done') {
            const closed = reasoningTracker.end()
            if (closed) yield closed
            finish = event.finishReason
          }
        }
        const closed = reasoningTracker.end()
        if (closed) yield closed
        const tail = citations.finish()
        if (tail) {
          text += tail
          for (const part of streamTextEvents(tail, fence, followUpFence)) yield part
        }
        for (const part of finishTextEvents(fence, followUpFence)) yield part
        break
      } catch (error) {
        const closed = reasoningTracker.end()
        if (closed) yield closed
        // A stream can die on the way — a reset socket, a connection that was fine
        // a moment ago and is not now — after the provider had already taken the
        // request. Until the answer itself has started to go out, nothing of this
        // step exists anywhere: the transcript is written only once the step ends,
        // and all the surface has been handed is the model's own scratch, its
        // reasoning. Asking again there costs nothing but the wait, and it is what
        // turns a severed connection into a slower answer instead of a lost one.
        // Once the answer has begun to stream the words are already on the
        // surface, and the step is left as it fell: asking again would say
        // everything twice.
        const retry =
          !isAbort(error, options.signal) &&
          text.length === 0 &&
          toolCalls.length === 0 &&
          attempt < STREAM_RETRY_LIMIT
        if (!retry) {
          const tail = citations.finish()
          if (tail) {
            text += tail
            for (const part of streamTextEvents(tail, fence, followUpFence)) yield part
          }
          for (const part of finishTextEvents(fence, followUpFence)) yield part
          // What was shown goes into the transcript before the failure is
          // reported: the next request must not be missing words the person has
          // just read. A tool call that half-arrived is left out — a call without
          // its result is a request the Anthropic wire refuses — and the turn ends
          // in the error either way.
          const shown: ContentPart[] = [...thoughts]
          if (text) shown.push({ type: 'text', text })
          if (shown.length > 0) messages.push({ role: 'assistant', content: shown, at: Date.now() })
          throw error
        }
        // The half-formed step is dropped and written again from the top: the
        // reasoning already drawn is the model's scratch, not its answer, and the
        // answer it is replaced by is the one worth the wait.
        text = ''
        thoughts.length = 0
        finish = 'stop'
        await sleep(Math.min(STREAM_RETRY_DELAY_MS * 2 ** attempt, STREAM_RETRY_MAX_DELAY_MS), options.signal)
      }
    }

    parts.push(...thoughts)
    if (text) parts.push({ type: 'text', text })
    for (const call of toolCalls) {
      parts.push({ type: 'tool-call', id: call.id, name: call.name, args: call.args })
    }
    // A step that produced nothing — no words, no thought, no call — leaves no empty
    // assistant message behind: there is nothing to say back to it, and the turn is
    // over anyway (no tool calls, nothing steered in).
    if (parts.length > 0) {
      messages.push({ role: 'assistant', content: parts, at: Date.now() })
    }

    // No tool calls and nothing new to answer means the turn is over — unless
    // this turn still has non-detached background jobs running or settled jobs
    // whose result has not yet been delivered into this turn.
    if (toolCalls.length === 0 && (options.steering?.length ?? 0) === 0) {
      if (trackTurnJobs) {
        const earlySettled = consumeSettledTurnJobs(jobs!, turnId!)
        if (earlySettled.length > 0) {
          messages.push(turnJobMessage(earlySettled, jobs!.runningForTurn(turnId!)))
          continue
        }
        const running = jobs!.runningForTurn(turnId!)
        if (running.length > 0) {
          const ids = running.map((job) => job.id)
          const waitStarted = Date.now()
          yield { type: 'job-waiting', ids }
          const outcome = await waitForJobs(jobs!, ids, {
            mode: 'any',
            signal: waitSignal,
            hasSteering,
          })
          if (outcome.kind === 'aborted') {
            throw abortError()
          }
          if (outcome.kind === 'steered') {
            const settledBeforeSteer = consumeSettledTurnJobs(jobs!, turnId!)
            if (settledBeforeSteer.length > 0) {
              messages.push(turnJobMessage(settledBeforeSteer, jobs!.runningForTurn(turnId!)))
            }
            yield { type: 'job-waited', ids, ms: Date.now() - waitStarted, reason: 'steered' }
            continue
          }
          const settledNow = consumeSettledTurnJobs(jobs!, turnId!)
          const delivered = settledNow.length > 0 ? settledNow : outcome.jobs
          for (const job of delivered) jobs!.consume(job.id)
          yield { type: 'job-waited', ids, ms: Date.now() - waitStarted, reason: 'settled' }
          if (delivered.length > 0) {
            messages.push(turnJobMessage(delivered, jobs!.runningForTurn(turnId!)))
          }
          continue
        }
      }
      yield { type: 'done', finishReason: finish }
      return
    }

    const results: ToolResult[] = []
    const answeredIds = new Set<string>()

    for (let index = 0; index < toolCalls.length; ) {
      // A turn stopped between two calls stops here rather than running the rest
      // and only noticing at the next request. The tools read `context.signal`
      // and the provider reads `signal`; either being set is the turn stopped. A
      // call already in flight observed the same signal and is dealt with when it
      // settles.
      if (options.signal?.aborted || options.context.signal.aborted) {
        // The assistant message above already named every call this step made, so
        // the ones not reached here have no result to answer them. Left that way
        // the transcript is one the wires refuse — an assistant turn whose calls
        // are not all answered — and the refusal outlives this turn, failing every
        // request that follows until the history is repaired by hand. Each call
        // that never ran is answered as stopped instead, so the history stays one
        // the model can be sent again.
        pushStoppedToolResults(toolCalls, answeredIds, messages)
        throw abortError()
      }
      // A run of calls that hold no shared state is started together, then read
      // back in the order the model made them: the events stay exactly as a
      // serial run's would — a start and its end for each call, in order — so
      // every surface draws the same thing, while the wall time is the longest
      // call rather than the sum of all of them. Anything else runs one at a
      // time, which is what keeps an interactive confirmation from racing itself
      // and two calls into one browser session from interleaving.
      const run = toolCalls.slice(index, concurrentRunEnd(toolCalls, registry, index))
      index += run.length
      const executeTraced = async (call: (typeof run)[number]): Promise<ToolResult> => {
        const started = Date.now()
        const parentCallId = currentTraceContext()?.callId
        const record = (ok: boolean, extra: { output?: ToolResult; error?: string }): void => {
          options.trace?.traces.record({
            at: new Date().toISOString(), startedAt: new Date(started).toISOString(), event: 'tool.call', ok, ms: Date.now() - started,
            purpose: tag?.purpose ?? 'chat', tool: call.name, callId: call.id, input: redactSecretsInValue(sanitizeToolArgsForPersistence(call.name, call.args)),
            ...(parentCallId ? { parentCallId } : {}),
            ...(tag?.surface ? { surface: tag.surface } : {}),
            ...(tag?.session ? { session: tag.session } : {}),
            ...(tag?.turn ? { turn: tag.turn } : {}),
            ...(extra.output ? { output: redactSecretsInValue(extra.output) as ToolResult } : {}),
            ...(extra.error !== undefined ? { error: redactSecrets(extra.error).text } : {}),
          })
        }
        try {
          const result = tag
            ? await withTraceContext({ turn: tag.turn, session: tag.session, surface: tag.surface, callId: call.id, ...(parentCallId ? { parentCallId } : {}) }, () => executeCall(options.permission, registry, call, toolContext))
            : await executeCall(options.permission, registry, call, toolContext)
          const tracedOutput: ToolResult =
            result.persistedContent !== undefined || result.ephemeralImages || result.previewImage || result.waited !== undefined
              ? {
                  content: result.persistedContent ?? result.content,
                  ...(result.isError ? { isError: true } : {}),
                  ...(result.blocked ? { blocked: true } : {}),
                }
              : result
          record(!result.isError, { output: tracedOutput })
          return result
        } catch (error) {
          const message = errorMessage(error)
          record(false, { error: message })
          if (options.signal?.aborted || options.context.signal.aborted) throw error
          return { content: `Tool "${call.name}" failed: ${message}`, isError: true }
        }
      }
      const pending =
        run.length > 1
          ? run.map((call) => {
              const started = executeTraced(call)
              // A sibling that fails while an earlier result is still being
              // awaited is not this turn's error — but an unhandled rejection
              // would still take the process down. Read back below; marked
              // handled here.
              started.catch(() => undefined)
              return started
            })
          : null

      let abortedRun = false
      try {
        for (let at = 0; at < run.length; at += 1) {
          const call = run[at]
          yield { type: 'tool-start', id: call.id, name: call.name, args: call.args }
          const result = pending ? await pending[at] : await executeTraced(call)
          const images: ImageRef[] = result.ephemeralImages
            ? (result.images ?? []).filter((img) => Boolean(img.data)).map((img) => ({ mimeType: img.mimeType, path: '', inlineData: img.data }))
            : await persistImages(result.images)
          const persistedImages = result.ephemeralImages ? [] : images
          yield {
            type: 'tool-end',
            id: call.id,
            name: call.name,
            result: result.persistedContent ?? result.content,
            isError: Boolean(result.isError),
            ...(result.change && result.change.length > 0 ? { change: result.change } : {}),
            ...(result.previewImage ? { previewImage: result.previewImage } : {}),
            ...(persistedImages.length > 0 ? { persistedImages } : {}),
          }
          // Said whether or not the call reported a failure: a command that exits nonzero
          // has usually written some of what it was doing, and a screen left showing the
          // folder as it was before is worse than one re-read for nothing.
          const ran = registry.get(call.name)
          if (ran && actsOnSomething(ran, call.args) && !result.blocked) {
            options.onSideEffect?.({ tool: call.name, args: call.args })
          }
          // The plan is drawn by the surfaces and nothing the model needs told
          // back, so it rides as its own event rather than into the transcript.
          if (result.todos) yield { type: 'todo', items: result.todos }
          // The panel is the same shape of display state: the web gateway resolves
          // the request into a view, and none of it goes back to the model.
          if (result.panel) yield { type: 'panel', request: result.panel }
          results.push(result)
          answeredIds.add(call.id)
          messages.push({
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                id: call.id,
                name: call.name,
                content: result.content,
                isError: result.isError,
                ...(images.length > 0 ? { images } : {}),
                ...(result.persistedContent !== undefined ? { persistedContent: result.persistedContent } : {}),
                ...(result.change && result.change.length > 0 ? { change: result.change } : {}),
                ...(result.title ? { title: result.title } : {}),
              },
            ],
          })
        }
      } catch (error) {
        abortedRun = true
        throw error
      } finally {
        if (pending) await Promise.allSettled(pending)
        if (abortedRun) pushStoppedToolResults(toolCalls, answeredIds, messages)
      }
    }
    if (toolCalls.length > 0) {
      const decision = budget.record(toolCalls, results, registry)
      if (decision === 'stop') {
        stalled = true
        break
      }
      if (decision) guidance = STEP_GUIDANCE[decision]
    }
  }

  if (waitSignal.aborted) throw abortError()
  // Out of steps with the tools still in hand. The instruction rides on the
  // system prompt rather than on a user message, so the transcript is not left
  // carrying a sentence nobody said. The answer is read whole before it is given
  // out: a written-out tool call arrives over several deltas, and a piece of one
  // is not something a surface can read.
  const reason = stalled ? 'Repeated actions produced no progress.' : 'You have run out of steps for this turn.'
  const closingDynamic = [resolveDynamic(), reason, CLOSING_REQUEST].filter(Boolean).join('\n\n')
  let rawClosing = ''
  const closingFence = options.genui ? new GenUiFence({ drafts: true }) : null
  const closingThoughts: ReasoningPart[] = []
  const closingReasoningTracker = createReasoningTracker(closingThoughts)
  dropOldSnapshots(messages, options.keepSnapshots)
  yield { type: 'response-waiting' }
  try {
    for await (const event of provider.stream({
      model: options.model,
      messages,
      system: options.system,
      systemDynamic: closingDynamic,
      cacheKey: options.cacheKey,
      tools: undefined,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      reasoningEffort: options.reasoningEffort,
      thinkingBudget: options.reasoningEffort ? thinkingBudgetFor(options.reasoningEffort) : undefined,
      signal: options.signal,
      ...(tag ? { trace: tag } : {}),
    })) {
      if (event.type === 'reasoning-start') {
        const started = closingReasoningTracker.start()
        if (started) yield started
      } else if (event.type === 'reasoning') {
        if (event.replayed) {
          const closed = closingReasoningTracker.end()
          if (closed) yield closed
          closingReasoningTracker.append(event.delta)
          yield { type: 'reasoning-delta', delta: event.delta, replayed: true }
        } else {
          const started = closingReasoningTracker.start()
          if (started) yield started
          closingReasoningTracker.append(event.delta)
          yield { type: 'reasoning-delta', delta: event.delta }
        }
      } else if (event.type === 'reasoning-signature') {
        closingReasoningTracker.sign(event.signature)
      } else if (event.type === 'reasoning-end') {
        const closed = closingReasoningTracker.end(event.durationMs)
        if (closed) yield closed
      } else if (event.type === 'text') {
        const closed = closingReasoningTracker.end()
        if (closed) yield closed
        rawClosing += event.delta
      } else if (event.type === 'done') {
        const closed = closingReasoningTracker.end()
        if (closed) yield closed
      }
    }
    const closed = closingReasoningTracker.end()
    if (closed) yield closed
  } catch (error) {
    const closed = closingReasoningTracker.end()
    if (closed) yield closed
    throw error
  }
  const closing = stripModelCitations(readableClosing(rawClosing))
  if (closing) {
    const closingFollowUpFence = new FollowUpFence()
    for (const part of streamTextEvents(closing, closingFence, closingFollowUpFence)) yield part
    for (const part of finishTextEvents(closingFence, closingFollowUpFence)) yield part
    messages.push({ role: 'assistant', content: [...closingThoughts, { type: 'text', text: closing }] })
  }

  const pauseReason = stalled ? 'stalled' : 'max_steps'
  const pause = stalled
    ? 'Paused because repeated actions returned the same result.'
    : `Paused after ${maxSteps} ${maxSteps === 1 ? 'step' : 'steps'}.`
  yield { type: 'done', finishReason: 'paused', pauseReason, message: closing ? pause : `${pause} No final answer was available.` }
  } finally {
    if (trackTurnJobs) {
      jobs!.endTurn(turnId!, { aborted: Boolean(options.signal?.aborted || toolContext.signal.aborted) })
    }
    scrubEphemeralResults(messages)
  }
}

function createReasoningTracker(parts: ReasoningPart[]) {
  let startedAt: number | undefined
  let block: ReasoningPart | undefined
  let pendingSignature: string | undefined

  return {
    start(): AgentEvent | null {
      if (startedAt !== undefined) return null
      startedAt = performance.now()
      block = undefined
      return { type: 'reasoning-start' }
    },
    append(delta: string) {
      if (!delta) return
      if (!block) {
        block = { type: 'reasoning', text: '' }
        if (pendingSignature) block.signature = pendingSignature
        pendingSignature = undefined
        parts.push(block)
      }
      block.text += delta
    },
    sign(signature: string) {
      // Responses can send a signature before the summary it signs.
      if (block) block.signature = signature
      else pendingSignature = signature
    },
    end(durationMs?: number): AgentEvent | null {
      if (startedAt === undefined) return null
      const elapsed = Math.floor(performance.now() - startedAt)
      startedAt = undefined
      pendingSignature = undefined
      // Keep observed stream time separate from provider accounting for the turn.
      const ms = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined
      const observedMs = block && ms === undefined && elapsed >= 1000 ? elapsed : undefined
      if (block && (ms !== undefined || observedMs !== undefined)) block.durationMs = ms ?? observedMs
      block = undefined
      return { type: 'reasoning-end', ...(ms !== undefined ? { ms } : {}), ...(observedMs !== undefined ? { observedMs } : {}) }
    },
  }
}

function consumeSettledTurnJobs(jobs: JobManager, turnId: string): JobInfo[] {
  const settled = jobs.unconsumedSettledForTurn(turnId)
  for (const job of settled) jobs.consume(job.id)
  return settled
}

function turnJobMessage(settled: readonly JobInfo[], stillRunning: readonly JobInfo[]): Message {
  return {
    role: 'user',
    internal: 'job',
    displayText: '',
    content: [{ type: 'text', text: formatTurnJobContinuation(settled, stillRunning) }],
    at: Date.now(),
  }
}

/**
 * Replaces active-turn-only tool results (such as desktop screenshots and raw
 * accessibility trees) with their short persisted summaries once the turn ends.
 */
function scrubEphemeralResults(messages: Message[]): void {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool-call' && isComputerToolName(part.name)) {
        part.args = sanitizeToolArgsForPersistence(part.name, part.args)
        continue
      }
      if (part.type !== 'tool-result') continue
      if (part.persistedContent !== undefined) {
        part.content = part.persistedContent
        delete part.persistedContent
        delete part.images
      } else if (part.images?.some((image) => Boolean(image.inlineData))) {
        part.images = part.images.filter((image) => !image.inlineData)
        if (part.images.length === 0) delete part.images
      }
    }
  }
}

function pushStoppedToolResults(
  toolCalls: { id: string; name: string }[],
  answeredIds: Set<string>,
  messages: Message[],
): void {
  for (const call of toolCalls) {
    if (answeredIds.has(call.id)) continue
    answeredIds.add(call.id)
    messages.push({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          id: call.id,
          name: call.name,
          content: STOPPED_CALL_RESULT,
          isError: true,
        },
      ],
    })
  }
}

/** The error a stopped turn ends on, named so a caller can tell it from a failure. */
function abortError(): Error {
  const error = new Error('the turn was stopped')
  error.name = 'AbortError'
  return error
}

/** Empties the queue and hands back what was in it. */
function take(queue: string[] | undefined): string[] {
  return queue ? queue.splice(0, queue.length) : []
}

/**
 * Puts the pictures a tool returned on disk and hands back references to them.
 * A picture that cannot be written is dropped rather than referenced: a
 * reference that resolves to nothing would be a result claiming to show
 * something it does not have.
 */
async function persistImages(images: ToolImage[] | undefined): Promise<ImageRef[]> {
  if (!images || images.length === 0) return []
  const saved: ImageRef[] = []
  for (const image of images) {
    const ref = await saveImage(image)
    if (ref) saved.push(ref)
  }
  return saved
}

/** Runs one call: the permission decision first, then the tool if it is allowed. */
async function executeCall(
  permission: ToolPermission | undefined,
  registry: ToolRegistry,
  call: { id: string; name: string; args: unknown },
  context: ToolContext,
): Promise<ToolResult> {
  if (isComputerToolName(call.name) && context.computerAllowed === false) {
    return {
      content: 'Computer Use is unavailable in this turn (disabled in Plan mode, routines, unattended delegation, shared chats, and headless runs).',
      isError: true,
      blocked: true,
    }
  }
  let approvalArgs = call.args
  if (
    call.name === 'task' &&
    call.args &&
    typeof call.args === 'object' &&
    (call.args as Record<string, unknown>).background === true
  ) {
    const args = call.args as Record<string, unknown>
    const requestedAllow = Array.isArray(args.allow) ? args.allow.filter((entry): entry is string => typeof entry === 'string') : []
    const hasUnknownAllow = Boolean(context.availableTools && requestedAllow.some((name) => !context.availableTools!.includes(name)))
    const botId = typeof args.botId === 'string' ? args.botId.trim() : ''
    let missingBot = false
    let botName: string | undefined
    let folder = context.cwd
    if (botId) {
      const lookupBot = context.resolveBot ?? (context.crew ? (id: string) => context.crew!.get(id) : undefined)
      if (!lookupBot) {
        missingBot = true
      } else {
        try {
          const bot = lookupBot(botId)
          if (!bot) missingBot = true
          else {
            botName = bot.name
            if (!context.projectId && bot.environment?.project) {
              folder = context.resolveProjectPath?.(bot.environment.project) ?? bot.environment.project
            }
          }
        } catch {
          missingBot = true
        }
      }
    }
    if (hasUnknownAllow || missingBot) {
      return registry.execute(call.name, call.args, context)
    }
    const destination = context.origin && ['web', 'telegram', 'discord'].includes(context.origin.gateway)
      ? `${context.origin.gateway}:${context.origin.chatId}`
      : 'none'
    approvalArgs = {
      ...args,
      ...(botName ? { __botName: botName } : {}),
      __destination: destination,
      __folder: folder,
    }
  } else if (call.name === 'bot_trigger' && call.args && typeof call.args === 'object' && context.triggers) {
    const args = call.args as Record<string, unknown>
    if (args.action === 'create') {
      const lookupBot = context.resolveBot ?? (context.crew ? (id: string) => context.crew!.get(id) : undefined)
      const bot = typeof args.botId === 'string' ? lookupBot?.(args.botId.trim()) : undefined
      const folder = context.projectId
        ? (context.resolveProjectPath?.(context.projectId) ?? context.cwd)
        : bot?.environment?.project
          ? (context.resolveProjectPath?.(bot.environment.project) ?? bot.environment.project)
          : context.cwd
      const destination = args.gateway === 'none'
        ? 'none'
        : typeof args.gateway === 'string' && typeof args.chatId === 'string'
          ? `${args.gateway}:${args.chatId}`
          : context.origin && ['web', 'telegram', 'discord'].includes(context.origin.gateway)
            ? `${context.origin.gateway}:${context.origin.chatId}`
            : 'none'
      approvalArgs = {
        ...args,
        ...(bot ? { __botName: bot.name } : {}),
        __destination: destination,
        __folder: folder,
      }
    } else if (
      (args.action === 'update' ||
        args.action === 'resume' ||
        args.action === 'remove' ||
        args.action === 'rotate_secret' ||
        (args.action === 'test' && args.sourceKind === undefined)) &&
      typeof args.id === 'string'
    ) {
      let existing: ReturnType<NonNullable<ToolContext['triggers']>['get']>
      try {
        existing = context.triggers.get(args.id)
      } catch {
        // Store read errors are surfaced directly by botTriggerTool.execute without prompting first.
      }
      if (!existing) {
        return registry.execute(call.name, call.args, context)
      }
      const lookupBot = context.resolveBot ?? (context.crew ? (id: string) => context.crew!.get(id) : undefined)
      const bot = lookupBot?.(existing.botId)
      const effectiveProject = existing.project ?? bot?.environment?.project
      const folder = effectiveProject ? (context.resolveProjectPath?.(effectiveProject) ?? effectiveProject) : 'default directory'
      approvalArgs = {
        ...args,
        __triggerName: existing.name,
        ...(bot ? { __botName: bot.name } : {}),
        __existingSourceKind: existing.source.kind,
        ...(existing.source.kind === 'command' ? { __existingCommand: existing.source.command } : {}),
        __existingAllow: existing.allow,
        __destination: existing.target.gateway === 'none' ? 'none' : `${existing.target.gateway}:${existing.target.chatId}`,
        __folder: folder,
      }
    }
  } else if (
    (call.name === 'gmail_send' || call.name === 'gmail_draft' || call.name === 'gmail_modify') &&
    call.args &&
    typeof call.args === 'object' &&
    context.googleAccount
  ) {
    approvalArgs = {
      ...(call.args as Record<string, unknown>),
      __googleAccount: context.googleAccount,
    }
  } else if (call.name === 'crew' && call.args && typeof call.args === 'object' && context.crew) {
    const args = call.args as Record<string, unknown>
    if (args.action === 'remove' && typeof args.id === 'string') {
      let bot: ReturnType<NonNullable<ToolContext['crew']>['get']>
      try {
        bot = context.crew.get(args.id)
      } catch (error) {
        return { content: `Could not access Crew: ${errorMessage(error)}`, isError: true }
      }
      if (!bot) {
        return { content: 'Could not access Crew: No bot has that id.', isError: true }
      }
      if (bot.assignments.some((entry) => entry.state === 'running')) {
        return { content: 'Could not access Crew: This bot is still working — stop it before removing.', isError: true }
      }
      approvalArgs = { ...args, name: bot.name, assignments: bot.assignments.length }
    }
  } else if (call.name === 'computer_open' && call.args && typeof call.args === 'object' && context.computer) {
    const args = call.args as { windowId?: string; pid?: number; app?: string; launch?: boolean }
    const resolved = await context.computer.resolveOpenTarget(args, context.signal)
    if (resolved.kind === 'not_found') {
      return { content: resolved.message, isError: true }
    }
    if (resolved.kind === 'ambiguous') {
      const list = resolved.candidates
        .map((w) => `- windowId=${w.windowId} pid=${w.pid} app="${w.appName}" title="${w.title || '(untitled)'}"`)
        .join('\n')
      return {
        content: `Multiple open windows matched "${args.app}". Call computer_open again with one exact windowId:\n\n${list}`,
        persistedContent: `Ambiguous window target "${args.app}" (${resolved.candidates.length} candidates).`,
        isError: true,
      }
    }
    if (resolved.kind === 'exact') {
      const w = resolved.window
      if (context.turnId) context.computer.stagePendingOpen(context.turnId, resolved)
      const label = w.title.trim() ? `"${w.title.trim()}"` : '(untitled window)'
      approvalArgs = {
        ...args,
        __approvalSummary: `Authorize observing window ${label} (${w.appName}, pid ${w.pid}, id ${w.windowId}) for this turn`,
      }
    } else {
      if (context.turnId) context.computer.stagePendingOpen(context.turnId, resolved)
      approvalArgs = {
        ...args,
        __approvalSummary: `Launch app "${resolved.app}" and authorize observing its window for this turn`,
      }
    }
  } else if (call.name === 'computer_act' && call.args && typeof call.args === 'object' && context.computer && context.turnId) {
    const actArgs = context.computerDefaultDeliveryMode
      ? withDefaultDeliveryMode(call.args as ComputerActArgs, context.computerDefaultDeliveryMode)
      : (call.args as ComputerActArgs)
    const planned = await context.computer.planAction(context.turnId, toActInput(actArgs), context.signal)
    if (!planned.ok) {
      return { content: planned.error, isError: true }
    }
    // Keep snapshot and element-drift checks staged, while only freezing the approved
    // window title when an interactive approval prompt may actually run.
    context.computer.stagePendingAction(context.turnId, planned, {
      requireTitleMatch: permission?.policy.mode !== 'yolo',
    })
    approvalArgs = {
      ...(call.args as Record<string, unknown>),
      __approvalSummary: planned.summary,
    }
  } else if (call.name === 'computer_run' && call.args && typeof call.args === 'object' && context.computer && context.turnId) {
    const validated = validateComputerRunArgs(call.args)
    if (!validated.ok) {
      return { content: validated.error, isError: true }
    }
    const { args, goal, hasTargetSelector } = validated
    const maxSteps = args.max_steps ?? DEFAULT_COMPUTER_RUN_MAX_STEPS
    const fgTag = args.delivery_mode === 'foreground' ? ', foreground — brings window forward' : ''
    if (hasTargetSelector) {
      const resolved = await context.computer.resolveOpenTarget(args, context.signal)
      if (resolved.kind === 'not_found') {
        return { content: resolved.message, isError: true }
      }
      if (resolved.kind === 'ambiguous') {
        const list = resolved.candidates
          .map((w) => `- windowId=${w.windowId} pid=${w.pid} app="${w.appName}" title="${w.title || '(untitled)'}"`)
          .join('\n')
        return {
          content: `Multiple open windows matched "${args.app}". Call computer_run again with one exact windowId:\n\n${list}`,
          persistedContent: `Ambiguous window target "${args.app}" (${resolved.candidates.length} candidates).`,
          isError: true,
        }
      }
      context.computer.stagePendingOpen(context.turnId, resolved)
      const targetDesc =
        resolved.kind === 'exact'
          ? `${resolved.window.title.trim() ? `"${resolved.window.title.trim()}"` : '(untitled window)'} (${resolved.window.appName}, pid ${resolved.window.pid}, id ${resolved.window.windowId})`
          : `app "${resolved.app}" (launch)`
      approvalArgs = {
        ...args,
        __approvalSummary: `Run desktop task on ${targetDesc} [up to ${maxSteps} rounds${fgTag}]: ${goal}`,
      }
    } else {
      const bound = context.computer.boundWindow(context.turnId)
      if (!bound) {
        return {
          content: 'No desktop window is authorized for this turn. Pass app/windowId or call computer_open first.',
          isError: true,
        }
      }
      const label = bound.title.trim() ? `"${bound.title.trim()}"` : '(untitled window)'
      approvalArgs = {
        ...args,
        __approvalSummary: `Run desktop task on ${label} (${bound.appName}, pid ${bound.pid}, id ${bound.windowId}) [up to ${maxSteps} rounds${fgTag}]: ${goal}`,
      }
    }
  }
  try {
    const blocked = await checkPermission(permission, registry, call.name, approvalArgs, context)
    if (blocked) {
      return { content: blocked, isError: true, blocked: true }
    }
    return await registry.execute(call.name, call.args, context)
  } finally {
    if ((call.name === 'computer_open' || call.name === 'computer_run') && context.turnId) {
      context.computer?.takePendingOpen(context.turnId)
    }
    if (call.name === 'computer_act' && context.turnId) {
      context.computer?.takePendingAction(context.turnId)
    }
  }
}

/**
 * How far a run of calls that may overlap reaches from `start`.
 *
 * A tool opts in (`readOnly` *and* `concurrent`), so a tool that reads but holds
 * shared state — the browser's own session — stays serial, as does anything
 * with a side effect. A run of one is the ordinary serial case.
 */
function concurrentRunEnd(
  toolCalls: { name: string }[],
  registry: ToolRegistry,
  start: number,
): number {
  if (!canOverlap(registry, toolCalls[start].name)) return start + 1
  let end = start + 1
  while (end < toolCalls.length && canOverlap(registry, toolCalls[end].name)) end += 1
  return end
}

function canOverlap(registry: ToolRegistry, name: string): boolean {
  const tool = registry.get(name)
  return Boolean(tool?.readOnly && tool.concurrent)
}

/** Returns a block reason when the call must not run, or null when it may. */
async function checkPermission(
  permission: ToolPermission | undefined,
  registry: ToolRegistry,
  name: string,
  args: unknown,
  context: ToolContext,
): Promise<string | null> {
  const tool = registry.get(name)
  if (!tool) return null

  const standing = tool.allowStandingConfirmation === true && context.standingGrants?.includes(name) === true
  const yoloCrewRemove =
    permission?.policy.mode === 'yolo' &&
    name === 'crew' &&
    Boolean(args && typeof args === 'object' && (args as Record<string, unknown>).action === 'remove')
  const yoloComputer =
    permission?.policy.mode === 'yolo' &&
    Boolean(permission.ask) &&
    context.computerAllowed !== false &&
    (name === 'computer_open' || name === 'computer_act' || name === 'computer_run')
  const mustConfirm = tool.requiresConfirmation?.(args) === true && !standing && !yoloCrewRemove && !yoloComputer
  if (!permission) return mustConfirm ? `Tool "${name}" requires confirmation, but this surface cannot ask the user.` : null

  const cwd = permission.cwd ?? context.cwd
  const decision = await permission.policy.decide(
    tool,
    args,
    cwd ? { cwd } : undefined,
  )
  if (decision === 'deny') return `Tool "${name}" is denied by the permission policy.`
  if (decision === 'allow' && !mustConfirm) return null

  if (!permission.ask) {
    return `Tool "${name}" requires confirmation, but this surface cannot ask the user.`
  }
  const { allowed } = await permission.ask({
    tool: name,
    args,
    summary: summarizeToolCall(args, name),
  })
  return allowed ? null : `The user denied running "${name}".`
}
