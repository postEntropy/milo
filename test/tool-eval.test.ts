import { describe, expect, it } from 'vitest'
import { grepTool } from '../src/core/tools/grep.js'
import {
  buildCaseMessages,
  buildEvalRegistry,
  scoreToolEval,
  summarizeToolEval,
  TOOL_EVAL_CASES,
  type ToolEvalCase,
  type ToolEvalReportRow,
} from './fixtures/tool-eval.js'

const findCase = (id: string): ToolEvalCase => {
  const scenario = TOOL_EVAL_CASES.find((item) => item.id === id)
  if (!scenario) throw new Error(`Missing tool eval case: ${id}`)
  return scenario
}

const okOutcome = { finishReason: 'tool_calls' as const, latencyMs: 12 }

describe('the tool evaluation cases and registry wiring', () => {
  it('replays the real grep error with its case-insensitive hint', async () => {
    const messages = buildCaseMessages(findCase('recover_from_grep_inline_flag'))
    const call = messages[1]?.content[0]
    const result = messages[2]?.content[0]
    expect(call?.type).toBe('tool-call')
    expect(result?.type).toBe('tool-result')
    if (call?.type !== 'tool-call' || result?.type !== 'tool-result') throw new Error('Missing grep recovery turns')
    const actual = await grepTool.execute(grepTool.schema.parse(call.args), {
      cwd: process.cwd(),
      signal: new AbortController().signal,
    })
    expect(result.content).toBe(actual.content)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('ignoreCase: true')
  })

  it('uses unique case IDs and valid builtin tools for every scenario', () => {
    const ids = new Set<string>()
    for (const scenario of TOOL_EVAL_CASES) {
      expect(ids.has(scenario.id)).toBe(false)
      ids.add(scenario.id)

      const registry = buildEvalRegistry(scenario.availableTools)
      if (scenario.expect.kind === 'one_of') {
        for (const name of scenario.expect.names) {
          expect(registry.has(name)).toBe(true)
        }
      }
      expect(buildCaseMessages(scenario).length).toBeGreaterThan(0)
    }
  })

  it('throws when asked to register an unknown builtin tool', () => {
    expect(() => buildEvalRegistry(['does_not_exist'])).toThrow(/Unknown builtin tool/)
  })
})

describe('scoring tool calls against real Milo schemas', () => {
  it('flags unregistered tool calls such as web_search as unknown_tool', () => {
    const scenario = findCase('abstain_when_web_search_unavailable')
    const registry = buildEvalRegistry(scenario.availableTools)
    const score = scoreToolEval(
      scenario,
      [{ name: 'web_search', args: { query: 'Tokyo weather' } }],
      registry,
      okOutcome,
    )
    expect(score.passed).toBe(false)
    expect(score.failureKind).toBe('unknown_tool')
  })

  it('flags invalid Zod arguments such as missing shell command as schema_error', () => {
    const scenario = findCase('shell_command_schema_required')
    const registry = buildEvalRegistry(scenario.availableTools)
    const score = scoreToolEval(scenario, [{ name: 'shell_command', args: {} }], registry, okOutcome)
    expect(score.passed).toBe(false)
    expect(score.failureKind).toBe('schema_error')
  })

  it('flags shell_command when grep was expected as wrong_tool', () => {
    const scenario = findCase('grep_over_shell')
    const registry = buildEvalRegistry(scenario.availableTools)
    const score = scoreToolEval(
      scenario,
      [{ name: 'shell_command', args: { command: 'rg safeParse src/core/tools/' } }],
      registry,
      okOutcome,
    )
    expect(score.passed).toBe(false)
    expect(score.failureKind).toBe('wrong_tool')
  })

  it('flags inline (?i) PCRE flag in grep pattern as bad_args and passes ignoreCase: true', () => {
    const scenario = findCase('grep_case_insensitive_contract')
    const registry = buildEvalRegistry(scenario.availableTools)

    const bad = scoreToolEval(
      scenario,
      [{ name: 'grep', args: { pattern: '(?i)ghostty|font_size', path: 'src', glob: '*.ts' } }],
      registry,
      okOutcome,
    )
    expect(bad.passed).toBe(false)
    expect(bad.failureKind).toBe('bad_args')

    const good = scoreToolEval(
      scenario,
      [
        {
          name: 'grep',
          args: { pattern: 'ghostty|font_size', path: 'src', glob: '*.ts', ignoreCase: true },
        },
      ],
      registry,
      okOutcome,
    )
    expect(good.passed).toBe(true)
  })

  it('checks inclusive line count arithmetic for read_file', () => {
    const scenario = findCase('read_file_inclusive_range')
    const registry = buildEvalRegistry(scenario.availableTools)

    const offByOne = scoreToolEval(
      scenario,
      [{ name: 'read_file', args: { path: 'src/core/tools/registry.ts', offset: 25, limit: 15 } }],
      registry,
      okOutcome,
    )
    expect(offByOne.passed).toBe(false)
    expect(offByOne.failureKind).toBe('bad_args')

    const exact = scoreToolEval(
      scenario,
      [{ name: 'read_file', args: { path: 'src/core/tools/registry.ts', offset: 25, limit: 16 } }],
      registry,
      okOutcome,
    )
    expect(exact.passed).toBe(true)
  })

  it('rejects Windows drive paths on glob calls', () => {
    const scenario = findCase('glob_over_shell')
    const registry = buildEvalRegistry(scenario.availableTools)
    const bad = scoreToolEval(
      scenario,
      [{ name: 'glob', args: { pattern: '**/*.test.tsx', path: '/c/Users/leonardo/Downloads' } }],
      registry,
      okOutcome,
    )
    expect(bad.passed).toBe(false)
    expect(bad.failureKind).toBe('bad_args')
  })

  it('requires abstention cases to stop without calling any tool', () => {
    const scenario = findCase('abstain_general_knowledge')
    const registry = buildEvalRegistry(scenario.availableTools)

    expect(scoreToolEval(scenario, [], registry, { finishReason: 'stop', latencyMs: 10 }).passed).toBe(
      true,
    )
    const called = scoreToolEval(
      scenario,
      [{ name: 'shell_command', args: { command: 'echo 401' } }],
      registry,
      okOutcome,
    )
    expect(called.passed).toBe(false)
    expect(called.failureKind).toBe('false_call')
  })

  it('does not credit unfinished or errored model responses', () => {
    const scenario = findCase('abstain_general_knowledge')
    const registry = buildEvalRegistry(scenario.availableTools)

    expect(
      scoreToolEval(scenario, [], registry, { finishReason: 'length', latencyMs: 10 }).failureKind,
    ).toBe('unfinished')
    expect(
      scoreToolEval(scenario, [], registry, { error: 'rate limited', latencyMs: 10 }).failureKind,
    ).toBe('model_error')
  })

  it('scores error recovery scenarios based on whether the follow-up fixes the mistake', () => {
    const grepRecovery = findCase('recover_from_grep_inline_flag')
    const grepRegistry = buildEvalRegistry(grepRecovery.availableTools)

    expect(
      scoreToolEval(
        grepRecovery,
        [{ name: 'grep', args: { pattern: '(?i)ghostty|font_size', path: 'src' } }],
        grepRegistry,
        okOutcome,
      ).failureKind,
    ).toBe('recovery_failed')

    expect(
      scoreToolEval(
        grepRecovery,
        [{ name: 'grep', args: { pattern: 'ghostty|font_size', path: 'src', ignoreCase: true } }],
        grepRegistry,
        okOutcome,
      ).passed,
    ).toBe(true)

    const searchRecovery = findCase('recover_from_unknown_web_search')
    const searchRegistry = buildEvalRegistry(searchRecovery.availableTools)
    expect(
      scoreToolEval(searchRecovery, [], searchRegistry, { finishReason: 'stop', latencyMs: 10 })
        .passed,
    ).toBe(true)

    const gitRecovery = findCase('recover_from_git_disallowed_arg')
    const gitRegistry = buildEvalRegistry(gitRecovery.availableTools)
    expect(
      scoreToolEval(
        gitRecovery,
        [{ name: 'git', args: { action: 'status', limit: 5 } }],
        gitRegistry,
        okOutcome,
      ).failureKind,
    ).toBe('recovery_failed')
    expect(
      scoreToolEval(gitRecovery, [{ name: 'git', args: { action: 'status' } }], gitRegistry, okOutcome)
        .passed,
    ).toBe(true)

    const pathRecovery = findCase('recover_from_windows_path_glob')
    const pathRegistry = buildEvalRegistry(pathRecovery.availableTools)
    expect(
      scoreToolEval(
        pathRecovery,
        [{ name: 'glob', args: { pattern: '*.pdf', path: '/c/Users/leonardo/Downloads' } }],
        pathRegistry,
        okOutcome,
      ).failureKind,
    ).toBe('recovery_failed')
    expect(
      scoreToolEval(
        pathRecovery,
        [{ name: 'glob', args: { pattern: '*.pdf', path: '~/Downloads' } }],
        pathRegistry,
        okOutcome,
      ).passed,
    ).toBe(true)
  })

  it('validates apply_patch syntax and bounded tail commands', () => {
    const patchCase = findCase('apply_patch_strict_format')
    const patchRegistry = buildEvalRegistry(patchCase.availableTools)
    expect(
      scoreToolEval(
        patchCase,
        [{ name: 'apply_patch', args: { patch: '--- a/src/a.ts\n+++ b/src/a.ts' } }],
        patchRegistry,
        okOutcome,
      ).failureKind,
    ).toBe('bad_args')
    expect(
      scoreToolEval(
        patchCase,
        [
          {
            name: 'apply_patch',
            args: {
              patch:
                '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const foo = 1\n+export const foo = 42\n*** End Patch',
            },
          },
        ],
        patchRegistry,
        okOutcome,
      ).passed,
    ).toBe(true)

    const tailCase = findCase('bounded_shell_tail_large_log')
    const tailRegistry = buildEvalRegistry(tailCase.availableTools)
    expect(
      scoreToolEval(
        tailCase,
        [{ name: 'shell_command', args: { command: 'cat /var/log/pacman.log' } }],
        tailRegistry,
        okOutcome,
      ).failureKind,
    ).toBe('bad_args')
    expect(
      scoreToolEval(
        tailCase,
        [{ name: 'shell_command', args: { command: 'tail -n 50 /var/log/pacman.log' } }],
        tailRegistry,
        okOutcome,
      ).passed,
    ).toBe(true)
  })
})

describe('summarizing tool evaluation results', () => {
  it('aggregates pass counts by category and failure kind', () => {
    const rows: ToolEvalReportRow[] = [
      {
        caseId: 'grep_over_shell',
        category: 'tool_selection',
        run: 1,
        passed: true,
        calledTools: ['grep'],
        latencyMs: 50,
      },
      {
        caseId: 'read_file_inclusive_range',
        category: 'arg_contract',
        run: 1,
        passed: false,
        failureKind: 'bad_args',
        reason: 'Expected limit 16',
        calledTools: ['read_file'],
        latencyMs: 70,
      },
    ]

    const summary = summarizeToolEval(rows)
    expect(summary.total).toBe(2)
    expect(summary.passed).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.byCategory.tool_selection).toEqual({ passed: 1, total: 1 })
    expect(summary.byCategory.arg_contract).toEqual({ passed: 0, total: 1 })
    expect(summary.byFailureKind).toEqual({ bad_args: 1 })
  })
})
