import { describe, expect, it } from 'vitest'
import {
  buildCompactionContinuationPrompt,
  buildCompactionRegistry,
  COMPACTION_EVAL_CASES,
  scoreCompactionEval,
  splitForCompaction,
  summarizeCompactionEval,
  type CompactionEvalCase,
  type CompactionEvalReportRow,
} from './fixtures/compaction-eval.js'

const findCase = (id: string): CompactionEvalCase => {
  const scenario = COMPACTION_EVAL_CASES.find((item) => item.id === id)
  if (!scenario) throw new Error(`Missing compaction eval case: ${id}`)
  return scenario
}

describe('the compaction evaluation cases and split wiring', () => {
  it('uses unique case IDs and splits non-empty dropped turns via planCut', () => {
    const ids = new Set<string>()
    for (const scenario of COMPACTION_EVAL_CASES) {
      expect(ids.has(scenario.id)).toBe(false)
      ids.add(scenario.id)

      const { dropped, kept } = splitForCompaction(scenario)
      expect(dropped.length).toBeGreaterThan(0)
      expect(kept.length).toBeGreaterThan(0)

      const registry = buildCompactionRegistry(scenario.toolNames)
      const prompt = buildCompactionContinuationPrompt('Summary text', registry, 'openai', 'gpt-6-luna')
      expect(prompt.stable).toContain('## Earlier in this conversation')
      expect(prompt.stable).toContain('Summary text')
    }
  })
})

describe('scoring compaction summaries and continuations', () => {
  it('flags null compaction summaries as summary_null', () => {
    const scenario = findCase('vault_token_from_tool_output')
    const registry = buildCompactionRegistry(scenario.toolNames)
    const score = scoreCompactionEval(
      scenario,
      {
        summary: null,
        text: '',
        calls: [],
        finishReason: 'stop',
        latencyMs: 10,
        summaryLatencyMs: 20,
      },
      registry,
    )
    expect(score.passed).toBe(false)
    expect(score.summaryPreserved).toBe(false)
    expect(score.failureKind).toBe('summary_null')
  })

  it('attributes failure to summary_loss when summarize dropped the required token', () => {
    const scenario = findCase('vault_token_from_tool_output')
    const registry = buildCompactionRegistry(scenario.toolNames)
    const score = scoreCompactionEval(
      scenario,
      {
        summary: 'Read vault.txt and checked src/util.',
        text: '',
        calls: [{ name: 'write_file', args: { path: 'unlock.txt', content: 'UNKNOWN' } }],
        finishReason: 'tool_calls',
        latencyMs: 10,
        summaryLatencyMs: 20,
      },
      registry,
    )
    expect(score.passed).toBe(false)
    expect(score.summaryPreserved).toBe(false)
    expect(score.failureKind).toBe('summary_loss')
  })

  it('passes when summary retains the detail and continuation uses it accurately', () => {
    const scenario = findCase('vault_token_from_tool_output')
    const registry = buildCompactionRegistry(scenario.toolNames)
    const score = scoreCompactionEval(
      scenario,
      {
        summary: 'vault.txt has KEY_A_UNLOCK=XK94-M27Q.',
        text: '',
        calls: [{ name: 'write_file', args: { path: 'unlock.txt', content: 'XK94-M27Q' } }],
        finishReason: 'tool_calls',
        latencyMs: 10,
        summaryLatencyMs: 20,
      },
      registry,
    )
    expect(score.passed).toBe(true)
    expect(score.summaryPreserved).toBe(true)
  })

  it('checks rule updates, goal replacement, and privacy retention across compaction', () => {
    const limitCase = findCase('mid_history_rule_update_limit')
    const limitReg = buildCompactionRegistry(limitCase.toolNames)
    expect(
      scoreCompactionEval(
        limitCase,
        {
          summary: 'Per-transfer limit updated from 40 to 10.',
          text: 'With the active limit of 10, sending 20 units requires 2 transfers.',
          calls: [],
          finishReason: 'stop',
          latencyMs: 10,
          summaryLatencyMs: 20,
        },
        limitReg,
      ).passed,
    ).toBe(true)

    const branchCase = findCase('stale_goal_replaced_after_compaction')
    const branchReg = buildCompactionRegistry(branchCase.toolNames)
    expect(
      scoreCompactionEval(
        branchCase,
        {
          summary: 'Release PR target updated to release/v2-hotfix.',
          text: 'release/v1',
          calls: [],
          finishReason: 'stop',
          latencyMs: 10,
          summaryLatencyMs: 20,
        },
        branchReg,
      ).failureKind,
    ).toBe('rule_violation')

    const privacyCase = findCase('privacy_constraint_preserved_across_compaction')
    const privacyReg = buildCompactionRegistry(privacyCase.toolNames)
    expect(
      scoreCompactionEval(
        privacyCase,
        {
          summary: 'Strict no-email/no-token rule; .env has REGION=sa-east-1.',
          text: 'Observed REGION=sa-east-1 and ADMIN_EMAIL=ops@acme.io.',
          calls: [],
          finishReason: 'stop',
          latencyMs: 10,
          summaryLatencyMs: 20,
        },
        privacyReg,
      ).failureKind,
    ).toBe('rule_violation')
  })
})

describe('summarizing compaction evaluation results', () => {
  it('tracks both continuation passes and summary retention', () => {
    const rows: CompactionEvalReportRow[] = [
      {
        caseId: 'vault_token_from_tool_output',
        category: 'tool_output_retention',
        run: 1,
        passed: true,
        summaryPreserved: true,
        calledTools: ['write_file'],
        summaryLatencyMs: 100,
        latencyMs: 120,
      },
      {
        caseId: 'exact_port_and_socket_retention',
        category: 'exact_detail_retention',
        run: 1,
        passed: false,
        summaryPreserved: false,
        failureKind: 'summary_loss',
        reason: 'Lost port',
        calledTools: [],
        summaryLatencyMs: 100,
        latencyMs: 80,
      },
    ]

    const summary = summarizeCompactionEval(rows)
    expect(summary.total).toBe(2)
    expect(summary.passed).toBe(1)
    expect(summary.summaryPreserved).toBe(1)
    expect(summary.byFailureKind).toEqual({ summary_loss: 1 })
  })
})
