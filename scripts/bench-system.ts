#!/usr/bin/env node
/**
 * System prompt adherence eval against a live model.
 *
 *   npm run bench:system -- --list
 *   npm run bench:system -- --against chatgpt:gpt-6-luna
 *   npm run bench:system -- --against chatgpt:gpt-6.1-terra --effort low
 *   npm run bench:system -- --against openrouter:nvidia/nemotron-3.5-lightning:free
 */
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import type { FinishReason, Provider, ReasoningEffort } from '../src/core/providers/types.js'
import { errorMessage } from '../src/util/errors.js'
import {
  buildSystemCaseMessages,
  buildSystemEvalPrompt,
  buildSystemEvalRegistry,
  scoreSystemEval,
  summarizeSystemEval,
  SYSTEM_EVAL_CASES,
  SYSTEM_EVAL_CATEGORIES,
  type SystemEvalCase,
  type SystemEvalReportRow,
} from '../test/fixtures/system-eval.js'
import { parseEvalCliArgs, prepareEvalReportFile, resolveEvalProvider } from './eval-cli.js'

function selectCases(caseId?: string, category?: string): SystemEvalCase[] {
  const filtered = SYSTEM_EVAL_CASES.filter(
    (scenario) => (!caseId || scenario.id === caseId) && (!category || scenario.category === category),
  )
  if (filtered.length === 0) {
    const validCases = SYSTEM_EVAL_CASES.map((scenario) => scenario.id).join(', ')
    throw new Error(`No matching cases for ${caseId ?? category}. Valid cases: ${validCases}`)
  }
  return filtered
}

async function runCase(
  scenario: SystemEvalCase,
  run: number,
  provider: Provider,
  providerId: string,
  model: string,
  timeoutMs: number,
  effort?: ReasoningEffort,
): Promise<SystemEvalReportRow> {
  const registry = buildSystemEvalRegistry(scenario.toolNames)
  const tools = registry.specs()
  const { stable, dynamic } = buildSystemEvalPrompt(scenario, registry, providerId, model)

  let text = ''
  const calls: Array<{ name: string; args: unknown }> = []
  let finishReason: FinishReason | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let error: string | undefined
  const started = performance.now()
  const signal = AbortSignal.timeout(timeoutMs)

  try {
    for await (const event of provider.stream({
      model,
      messages: buildSystemCaseMessages(scenario),
      tools,
      system: stable,
      systemDynamic: dynamic,
      ...(effort ? { reasoningEffort: effort } : {}),
      signal,
    })) {
      if (event.type === 'text') {
        text += event.delta
      } else if (event.type === 'tool-call') {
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
  const score = scoreSystemEval(
    scenario,
    { text, calls, finishReason, error, latencyMs, inputTokens, outputTokens },
    registry,
  )

  return {
    caseId: scenario.id,
    category: scenario.category,
    run,
    passed: score.passed,
    ...(score.failureKind ? { failureKind: score.failureKind } : {}),
    ...(score.reason ? { reason: score.reason } : {}),
    calledTools: calls.map((call) => call.name),
    latencyMs,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

function printSummary(rows: readonly SystemEvalReportRow[]): void {
  const summary = summarizeSystemEval(rows)
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed`)
  for (const category of SYSTEM_EVAL_CATEGORIES) {
    const bucket = summary.byCategory[category]
    if (bucket.total === 0) continue
    console.log(`  ${category.padEnd(22)} ${bucket.passed}/${bucket.total}`)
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
  const options = parseEvalCliArgs(process.argv.slice(2), SYSTEM_EVAL_CATEGORIES)
  const cases = selectCases(options.caseId, options.category)

  if (options.list) {
    for (const scenario of cases) {
      console.log(`${scenario.id.padEnd(40)} ${scenario.category.padEnd(22)} ${scenario.description}`)
    }
    return
  }

  const { provider, providerId, model } = await resolveEvalProvider(options.against)
  prepareEvalReportFile(options.out)

  const effortLabel = options.effort ? ` (${options.effort})` : ''
  console.log(`\nsystem bench — ${cases.length} case(s) × ${options.repeats} run(s) against ${providerId}/${model}${effortLabel}`)
  if (options.out) console.log(`report: ${options.out}`)

  const rows: SystemEvalReportRow[] = []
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
