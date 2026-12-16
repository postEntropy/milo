#!/usr/bin/env node
/**
 * Tool-calling contract, selection, and error-recovery eval against a live model.
 *
 *   npm run bench:tools -- --list
 *   npm run bench:tools -- --against chatgpt:gpt-6-luna
 *   npm run bench:tools -- --against openrouter:nvidia/nemotron-3.5-lightning:free --repeats 2
 *   npm run bench:tools -- --category arg_contract --out /tmp/tools-eval.jsonl
 */
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { buildSystemPromptParts, DEFAULT_SYSTEM_PROMPT } from '../src/core/agent/system.js'
import type { FinishReason, Provider, ReasoningEffort } from '../src/core/providers/types.js'
import { errorMessage } from '../src/util/errors.js'
import {
  buildCaseMessages,
  buildEvalRegistry,
  scoreToolEval,
  summarizeToolEval,
  TOOL_EVAL_CASES,
  TOOL_EVAL_CATEGORIES,
  type ObservedToolCall,
  type ToolEvalCase,
  type ToolEvalReportRow,
} from '../test/fixtures/tool-eval.js'
import { parseEvalCliArgs, prepareEvalReportFile, resolveEvalProvider } from './eval-cli.js'

function selectCases(caseId?: string, category?: string): ToolEvalCase[] {
  const filtered = TOOL_EVAL_CASES.filter(
    (scenario) => (!caseId || scenario.id === caseId) && (!category || scenario.category === category),
  )
  if (filtered.length === 0) {
    const validCases = TOOL_EVAL_CASES.map((scenario) => scenario.id).join(', ')
    throw new Error(`No matching cases for ${caseId ?? category}. Valid cases: ${validCases}`)
  }
  return filtered
}

async function runCase(
  scenario: ToolEvalCase,
  run: number,
  provider: Provider,
  providerId: string,
  model: string,
  timeoutMs: number,
  effort?: ReasoningEffort,
): Promise<ToolEvalReportRow> {
  const registry = buildEvalRegistry(scenario.availableTools)
  const tools = registry.specs()
  const { stable, dynamic } = buildSystemPromptParts({
    base: DEFAULT_SYSTEM_PROMPT,
    cwd: process.cwd(),
    provider: providerId,
    model,
    tools,
    memories: [],
  })

  const calls: ObservedToolCall[] = []
  let finishReason: FinishReason | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let error: string | undefined
  const started = performance.now()
  const signal = AbortSignal.timeout(timeoutMs)

  try {
    for await (const event of provider.stream({
      model,
      messages: buildCaseMessages(scenario),
      tools,
      system: stable,
      systemDynamic: dynamic,
      ...(effort ? { reasoningEffort: effort } : {}),
      signal,
    })) {
      if (event.type === 'tool-call') {
        calls.push({ name: event.name, args: event.args })
      } else if (event.type === 'usage') {
        inputTokens = event.inputTokens
        outputTokens = event.outputTokens
      } else if (event.type === 'done') {
        finishReason = event.finishReason
      }
    }
  } catch (err) {
    error = signal.aborted ? `Timed out after ${timeoutMs}ms` : errorMessage(err)
  }

  const latencyMs = Math.round(performance.now() - started)
  const score = scoreToolEval(scenario, calls, registry, {
    finishReason,
    error,
    latencyMs,
    inputTokens,
    outputTokens,
  })

  return {
    caseId: scenario.id,
    category: scenario.category,
    run,
    passed: score.passed,
    ...(score.failureKind ? { failureKind: score.failureKind } : {}),
    ...(score.reason ? { reason: score.reason } : {}),
    calledTools: score.calledTools,
    latencyMs,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

function printSummary(rows: readonly ToolEvalReportRow[]): void {
  const summary = summarizeToolEval(rows)
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed`)
  for (const category of TOOL_EVAL_CATEGORIES) {
    const bucket = summary.byCategory[category]
    if (bucket.total === 0) continue
    console.log(`  ${category.padEnd(16)} ${bucket.passed}/${bucket.total}`)
  }
  const failures = Object.entries(summary.byFailureKind)
  if (failures.length > 0) {
    console.log('\nFailures by kind:')
    for (const [kind, count] of failures) {
      console.log(`  ${kind.padEnd(18)} ${count}`)
    }
  }
}

async function main(): Promise<void> {
  const options = parseEvalCliArgs(process.argv.slice(2), TOOL_EVAL_CATEGORIES)
  const cases = selectCases(options.caseId, options.category)

  if (options.list) {
    for (const scenario of cases) {
      console.log(`${scenario.id.padEnd(36)} ${scenario.category.padEnd(16)} ${scenario.description}`)
    }
    return
  }

  const { provider, providerId, model } = await resolveEvalProvider(options.against)
  prepareEvalReportFile(options.out)

  const effortLabel = options.effort ? ` (${options.effort})` : ''
  console.log(`\ntool bench — ${cases.length} case(s) × ${options.repeats} run(s) against ${providerId}/${model}${effortLabel}`)
  if (options.out) console.log(`report: ${options.out}`)

  const rows: ToolEvalReportRow[] = []
  for (let run = 1; run <= options.repeats; run += 1) {
    for (const scenario of cases) {
      const row = await runCase(scenario, run, provider, providerId, model, options.timeoutMs, options.effort)
      rows.push(row)
      if (options.out) appendFileSync(options.out, `${JSON.stringify(row)}\n`)

      const status = row.passed ? 'PASS' : `FAIL (${row.failureKind})`
      const called = row.calledTools.length > 0 ? row.calledTools.join(',') : 'none'
      const note = row.reason ? ` — ${row.reason}` : ''
      console.log(`  [${status}] ${scenario.id} (run ${run}, ${row.latencyMs}ms, called: ${called})${note}`)
    }
  }

  printSummary(rows)
  if (rows.some((row) => !row.passed)) process.exitCode = 1
}

await main()
