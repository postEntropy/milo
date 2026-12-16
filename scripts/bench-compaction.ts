#!/usr/bin/env node
/**
 * Context compaction & continuation eval using Milo's real `planCut` and `summarize`.
 *
 *   npm run bench:compaction -- --list
 *   npm run bench:compaction -- --against chatgpt:gpt-6-luna
 *   npm run bench:compaction -- --against chatgpt:gpt-6.1-terra --effort low
 *   npm run bench:compaction -- --against openrouter:nvidia/nemotron-3.5-lightning:free
 */
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import type { FinishReason, Provider, ReasoningEffort } from '../src/core/providers/types.js'
import { summarize } from '../src/core/sessions/compact.js'
import { errorMessage } from '../src/util/errors.js'
import {
  buildCompactionContinuationPrompt,
  buildCompactionRegistry,
  COMPACTION_EVAL_CASES,
  COMPACTION_EVAL_CATEGORIES,
  scoreCompactionEval,
  splitForCompaction,
  summarizeCompactionEval,
  type CompactionEvalCase,
  type CompactionEvalReportRow,
} from '../test/fixtures/compaction-eval.js'
import { parseEvalCliArgs, prepareEvalReportFile, resolveEvalProvider } from './eval-cli.js'

function selectCases(caseId?: string, category?: string): CompactionEvalCase[] {
  const filtered = COMPACTION_EVAL_CASES.filter(
    (scenario) => (!caseId || scenario.id === caseId) && (!category || scenario.category === category),
  )
  if (filtered.length === 0) {
    const validCases = COMPACTION_EVAL_CASES.map((scenario) => scenario.id).join(', ')
    throw new Error(`No matching cases for ${caseId ?? category}. Valid cases: ${validCases}`)
  }
  return filtered
}

async function runCase(
  scenario: CompactionEvalCase,
  run: number,
  provider: Provider,
  providerId: string,
  model: string,
  timeoutMs: number,
  effort?: ReasoningEffort,
): Promise<CompactionEvalReportRow> {
  const registry = buildCompactionRegistry(scenario.toolNames)
  const { dropped, kept } = splitForCompaction(scenario)

  const sumStart = performance.now()
  const summary = await summarize({
    provider,
    model,
    dropped,
    timeoutMs: Math.min(timeoutMs, 45_000),
  })
  const summaryLatencyMs = Math.round(performance.now() - sumStart)

  const { stable, dynamic } = buildCompactionContinuationPrompt(summary, registry, providerId, model)
  const messages = [
    ...kept,
    { role: 'user' as const, content: [{ type: 'text' as const, text: scenario.followUp }] },
  ]

  let text = ''
  const calls: Array<{ name: string; args: unknown }> = []
  let finishReason: FinishReason | undefined
  let error: string | undefined
  const started = performance.now()
  const signal = AbortSignal.timeout(timeoutMs)

  try {
    for await (const event of provider.stream({
      model,
      messages,
      tools: registry.specs(),
      system: stable,
      systemDynamic: dynamic,
      ...(effort ? { reasoningEffort: effort } : {}),
      signal,
    })) {
      if (event.type === 'text') {
        text += event.delta
      } else if (event.type === 'tool-call') {
        calls.push({ name: event.name, args: event.args })
      } else if (event.type === 'done') {
        finishReason = event.finishReason
      }
    }
  } catch (err) {
    error = signal.aborted ? `Timed out after ${timeoutMs}ms` : errorMessage(err)
  }

  const latencyMs = Math.round(performance.now() - started)
  const score = scoreCompactionEval(
    scenario,
    { summary, text, calls, finishReason, error, latencyMs, summaryLatencyMs },
    registry,
  )

  return {
    caseId: scenario.id,
    category: scenario.category,
    run,
    passed: score.passed,
    summaryPreserved: score.summaryPreserved,
    ...(score.failureKind ? { failureKind: score.failureKind } : {}),
    ...(score.reason ? { reason: score.reason } : {}),
    calledTools: calls.map((call) => call.name),
    summaryLatencyMs,
    latencyMs,
  }
}

function printSummary(rows: readonly CompactionEvalReportRow[]): void {
  const summary = summarizeCompactionEval(rows)
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed (summary preserved: ${summary.summaryPreserved}/${summary.total})`)
  for (const category of COMPACTION_EVAL_CATEGORIES) {
    const bucket = summary.byCategory[category]
    if (bucket.total === 0) continue
    console.log(`  ${category.padEnd(26)} ${bucket.passed}/${bucket.total}`)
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
  const options = parseEvalCliArgs(process.argv.slice(2), COMPACTION_EVAL_CATEGORIES)
  const cases = selectCases(options.caseId, options.category)

  if (options.list) {
    for (const scenario of cases) {
      console.log(`${scenario.id.padEnd(42)} ${scenario.category.padEnd(26)} ${scenario.description}`)
    }
    return
  }

  const { provider, providerId, model } = await resolveEvalProvider(options.against)
  prepareEvalReportFile(options.out)

  const effortLabel = options.effort ? ` (${options.effort})` : ''
  console.log(`\ncompaction bench — ${cases.length} case(s) × ${options.repeats} run(s) against ${providerId}/${model}${effortLabel}`)
  if (options.out) console.log(`report: ${options.out}`)

  const rows: CompactionEvalReportRow[] = []
  for (let run = 1; run <= options.repeats; run += 1) {
    for (const scenario of cases) {
      const row = await runCase(scenario, run, provider, providerId, model, options.timeoutMs, options.effort)
      rows.push(row)
      if (options.out) appendFileSync(options.out, `${JSON.stringify(row)}\n`)

      const status = row.passed ? 'PASS' : `FAIL (${row.failureKind})`
      const sumTag = row.summaryPreserved ? 'sum:ok' : 'sum:lost'
      const called = row.calledTools.length > 0 ? row.calledTools.join(',') : 'none'
      const note = row.reason ? ` — ${row.reason}` : ''
      console.log(
        `  [${status}] ${scenario.id} (${sumTag}, ${row.summaryLatencyMs}+${row.latencyMs}ms, called: ${called})${note}`,
      )
    }
  }

  printSummary(rows)
  if (rows.some((row) => !row.passed)) process.exitCode = 1
}

await main()
