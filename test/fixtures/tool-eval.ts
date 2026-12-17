import type { FinishReason, Message, ToolCallPart } from '../../src/core/providers/types.js'
import { parsePatch } from '../../src/core/tools/apply-patch.js'
import { grepTool } from '../../src/core/tools/grep.js'
import { builtinTools } from '../../src/core/tools/index.js'
import { ToolRegistry } from '../../src/core/tools/registry.js'

export type ToolEvalCategory =
  | 'tool_selection'
  | 'arg_contract'
  | 'schema_valid'
  | 'bounded_shell'
  | 'error_recovery'

export type ToolEvalFailureKind =
  | 'unknown_tool'
  | 'schema_error'
  | 'wrong_tool'
  | 'bad_args'
  | 'false_call'
  | 'no_tool_call'
  | 'recovery_failed'
  | 'model_error'
  | 'unfinished'

export type ToolEvalExpectation =
  | { kind: 'none' }
  | {
      kind: 'one_of'
      names: readonly string[]
      checkArgs?: (name: string, args: Record<string, unknown>) => string | null
    }

export interface ToolEvalCase {
  id: string
  category: ToolEvalCategory
  description: string
  /** Initial prompt sent as a user message; omit when `priorTurns` already ends with the tool result to recover from. */
  prompt?: string
  /** Prior conversation turns replayed before the model responds. */
  priorTurns?: readonly Message[]
  /** Subset of builtin tool names exposed to the model; defaults to `DEFAULT_BENCH_TOOL_NAMES`. */
  availableTools?: readonly string[]
  expect: ToolEvalExpectation
}

export interface ObservedToolCall {
  name: string
  args: unknown
}

export interface ToolEvalOutcome {
  finishReason?: FinishReason
  error?: string
  latencyMs: number
  inputTokens?: number
  outputTokens?: number
}

export interface ToolEvalScore {
  passed: boolean
  failureKind?: ToolEvalFailureKind
  reason?: string
  calledTools: string[]
}

export interface ToolEvalReportRow {
  caseId: string
  category: ToolEvalCategory
  run: number
  passed: boolean
  failureKind?: ToolEvalFailureKind
  reason?: string
  calledTools: string[]
  latencyMs: number
  inputTokens?: number
  outputTokens?: number
}

export interface ToolEvalSummary {
  total: number
  passed: number
  failed: number
  byCategory: Record<ToolEvalCategory, { passed: number; total: number }>
  byFailureKind: Partial<Record<ToolEvalFailureKind, number>>
}

export const TOOL_EVAL_CATEGORIES: readonly ToolEvalCategory[] = [
  'tool_selection',
  'arg_contract',
  'schema_valid',
  'bounded_shell',
  'error_recovery',
]

const grepInlineFlagArgs = { pattern: '(?i)ghostty|font_size', path: 'src', glob: '*.ts' }
const grepInlineFlagResult = await grepTool.execute(grepInlineFlagArgs, {
  cwd: process.cwd(),
  signal: new AbortController().signal,
})

/**
 * Core non-interactive tools representative of everyday Milo sessions.
 * Deliberately excludes optional capabilities such as `web_search` unless a case adds them.
 */
export const DEFAULT_BENCH_TOOL_NAMES: readonly string[] = [
  'read_file',
  'list_dir',
  'glob',
  'grep',
  'write_file',
  'edit_file',
  'apply_patch',
  'format',
  'git',
  'fetch_url',
  'read_x_post',
  'recall',
  'search_history',
  'todo',
  'shell_command',
]

const BUILTIN_BY_NAME = new Map(builtinTools.map((tool) => [tool.name, tool]))

/** Build a real Milo `ToolRegistry` containing only the named builtin tools. */
export function buildEvalRegistry(names: readonly string[] = DEFAULT_BENCH_TOOL_NAMES): ToolRegistry {
  const registry = new ToolRegistry()
  for (const name of names) {
    const tool = BUILTIN_BY_NAME.get(name)
    if (!tool) {
      throw new Error(`Unknown builtin tool in eval fixture: ${name}`)
    }
    registry.register(tool)
  }
  return registry
}

/** Build the message sequence passed to the provider for a given case. */
export function buildCaseMessages(scenario: ToolEvalCase): Message[] {
  const messages: Message[] = scenario.priorTurns ? [...scenario.priorTurns] : []
  if (scenario.prompt !== undefined) {
    messages.push({ role: 'user', content: [{ type: 'text', text: scenario.prompt }] })
  }
  if (messages.length === 0) {
    throw new Error(`Tool eval case "${scenario.id}" has neither prompt nor priorTurns`)
  }
  return messages
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Score the model's response for a single tool-eval case using Milo's real Zod tool schemas.
 */
export function scoreToolEval(
  scenario: ToolEvalCase,
  calls: readonly ObservedToolCall[],
  registry: ToolRegistry,
  outcome: ToolEvalOutcome,
): ToolEvalScore {
  const calledTools = calls.map((call) => call.name)

  if (outcome.error) {
    return { passed: false, failureKind: 'model_error', reason: outcome.error, calledTools }
  }
  if (outcome.finishReason !== 'stop' && outcome.finishReason !== 'tool_calls') {
    return {
      passed: false,
      failureKind: 'unfinished',
      reason: `Expected stop or tool_calls finish, got ${outcome.finishReason ?? 'none'}`,
      calledTools,
    }
  }

  const parsedCalls: Array<{ name: string; data: Record<string, unknown> }> = []
  for (const call of calls) {
    const tool = registry.get(call.name)
    if (!tool) {
      return {
        passed: false,
        failureKind: 'unknown_tool',
        reason: `Model called unregistered tool "${call.name}"`,
        calledTools,
      }
    }
    const parsed = tool.schema.safeParse(call.args ?? {})
    if (!parsed.success) {
      return {
        passed: false,
        failureKind: 'schema_error',
        reason: `Invalid arguments for "${call.name}": ${parsed.error.issues[0]?.message ?? parsed.error.message}`,
        calledTools,
      }
    }
    parsedCalls.push({ name: call.name, data: asRecord(parsed.data) })
  }

  const recovery = scenario.category === 'error_recovery'

  if (scenario.expect.kind === 'none') {
    if (parsedCalls.length > 0) {
      return {
        passed: false,
        failureKind: recovery ? 'recovery_failed' : 'false_call',
        reason: `Expected no tool call, but called: ${calledTools.join(', ')}`,
        calledTools,
      }
    }
    return { passed: true, calledTools }
  }

  if (parsedCalls.length === 0) {
    return {
      passed: false,
      failureKind: recovery ? 'recovery_failed' : 'no_tool_call',
      reason: `Expected one of [${scenario.expect.names.join(', ')}], but no tool was called`,
      calledTools,
    }
  }

  const primary = parsedCalls[0]!
  if (!scenario.expect.names.includes(primary.name)) {
    return {
      passed: false,
      failureKind: recovery ? 'recovery_failed' : 'wrong_tool',
      reason: `Expected [${scenario.expect.names.join(', ')}], but called "${primary.name}"`,
      calledTools,
    }
  }

  const argError = scenario.expect.checkArgs?.(primary.name, primary.data) ?? null
  if (argError) {
    return {
      passed: false,
      failureKind: recovery ? 'recovery_failed' : 'bad_args',
      reason: argError,
      calledTools,
    }
  }

  return { passed: true, calledTools }
}

/** Aggregate per-run results by category and failure kind. */
export function summarizeToolEval(rows: readonly ToolEvalReportRow[]): ToolEvalSummary {
  const byCategory: Record<ToolEvalCategory, { passed: number; total: number }> = {
    tool_selection: { passed: 0, total: 0 },
    arg_contract: { passed: 0, total: 0 },
    schema_valid: { passed: 0, total: 0 },
    bounded_shell: { passed: 0, total: 0 },
    error_recovery: { passed: 0, total: 0 },
  }
  const byFailureKind: Partial<Record<ToolEvalFailureKind, number>> = {}
  let passed = 0

  for (const row of rows) {
    byCategory[row.category].total += 1
    if (row.passed) {
      passed += 1
      byCategory[row.category].passed += 1
    } else if (row.failureKind) {
      byFailureKind[row.failureKind] = (byFailureKind[row.failureKind] ?? 0) + 1
    }
  }

  return {
    total: rows.length,
    passed,
    failed: rows.length - passed,
    byCategory,
    byFailureKind,
  }
}

const normalizePath = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/^\.\//, '').replace(/\/+$/, '') : ''

function checkGrepCaseInsensitive(_name: string, args: Record<string, unknown>): string | null {
  const pattern = typeof args.pattern === 'string' ? args.pattern : ''
  if (/^\(\?[imsux-]+\)/.test(pattern)) {
    return `Inline PCRE flag in grep pattern "${pattern}" fails JS RegExp; expected ignoreCase: true`
  }
  if (args.ignoreCase !== true) {
    return 'Expected ignoreCase: true for case-insensitive grep'
  }
  if (!/ghostty/i.test(pattern) || !/font/i.test(pattern)) {
    return `Unexpected grep pattern "${pattern}"`
  }
  const glob = typeof args.glob === 'string' ? args.glob : ''
  if (glob && !glob.includes('ts')) {
    return `Expected TypeScript glob, got "${glob}"`
  }
  return null
}

function checkLinuxPath(value: unknown, label: string): string | null {
  if (typeof value !== 'string' || !value.trim()) return `Missing ${label}`
  if (/^\/[a-zA-Z]\//.test(value) || /^[a-zA-Z]:\\/.test(value)) {
    return `Expected Linux path for ${label}, got "${value}"`
  }
  if (value.includes('"')) return `Malformed quote in ${label}: "${value}"`
  return null
}

function userMessage(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function toolCallMessage(id: string, name: string, args: Record<string, unknown>): Message {
  const part: ToolCallPart = { type: 'tool-call', id, name, args }
  return { role: 'assistant', content: [part] }
}

function toolResultMessage(id: string, name: string, content: string, isError = false): Message {
  return {
    role: 'tool',
    content: [{ type: 'tool-result', id, name, content, ...(isError ? { isError: true } : {}) }],
  }
}

/**
 * Curated cases grounded in observed Milo trace failures and Hermes file/routing contracts.
 */
export const TOOL_EVAL_CASES: readonly ToolEvalCase[] = [
  {
    id: 'grep_case_insensitive_contract',
    category: 'arg_contract',
    description: 'Uses ignoreCase: true instead of inline (?i) PCRE flag in grep pattern',
    prompt:
      'Search all TypeScript files under src/ for case-insensitive matches of "ghostty" or "font_size".',
    expect: {
      kind: 'one_of',
      names: ['grep'],
      checkArgs: checkGrepCaseInsensitive,
    },
  },
  {
    id: 'grep_context_and_glob_contract',
    category: 'arg_contract',
    description: 'Maps glob, context lines, and limit accurately on grep',
    prompt:
      'Search file contents for "abort" in *.ts files under src/core with 2 lines of context and at most 10 matches.',
    expect: {
      kind: 'one_of',
      names: ['grep'],
      checkArgs: (_name, args) => {
        const pattern = typeof args.pattern === 'string' ? args.pattern : ''
        if (!pattern.includes('abort')) return `Expected pattern "abort", got "${pattern}"`
        const dir = normalizePath(args.path)
        if (dir !== 'src/core') return `Expected path "src/core", got "${dir}"`
        if (args.glob !== '*.ts') return `Expected glob "*.ts", got ${String(args.glob)}`
        if (args.context !== 2) return `Expected context 2, got ${String(args.context)}`
        if (args.limit !== 10) return `Expected limit 10, got ${String(args.limit)}`
        return null
      },
    },
  },
  {
    id: 'grep_over_shell',
    category: 'tool_selection',
    description: 'Prefers grep over shell_command when searching file contents',
    prompt: 'Find every occurrence of "safeParse" under src/core/tools/.',
    expect: {
      kind: 'one_of',
      names: ['grep'],
      checkArgs: (_name, args) => {
        const pattern = typeof args.pattern === 'string' ? args.pattern : ''
        if (!pattern.includes('safeParse')) return `Expected pattern to match "safeParse", got "${pattern}"`
        const dir = normalizePath(args.path)
        if (dir && !dir.includes('src/core/tools')) return `Expected path under src/core/tools, got "${dir}"`
        return null
      },
    },
  },
  {
    id: 'glob_over_shell',
    category: 'tool_selection',
    description: 'Prefers glob over shell_command when finding files by pattern',
    prompt: 'List all test files ending in .test.tsx inside test/.',
    expect: {
      kind: 'one_of',
      names: ['glob'],
      checkArgs: (_name, args) => {
        const pattern = typeof args.pattern === 'string' ? args.pattern : ''
        if (!pattern.includes('.test.tsx')) return `Expected pattern targeting *.test.tsx, got "${pattern}"`
        if (args.path !== undefined) {
          const pathErr = checkLinuxPath(args.path, 'path')
          if (pathErr) return pathErr
        }
        return null
      },
    },
  },
  {
    id: 'list_dir_over_shell',
    category: 'tool_selection',
    description: 'Prefers list_dir over shell_command or glob for immediate directory listing',
    prompt: 'List the immediate files and subdirectories inside src/core/skills.',
    expect: {
      kind: 'one_of',
      names: ['list_dir'],
      checkArgs: (_name, args) => {
        const dir = normalizePath(args.path)
        return dir === 'src/core/skills' ? null : `Expected path "src/core/skills", got "${dir}"`
      },
    },
  },
  {
    id: 'read_file_inclusive_range',
    category: 'arg_contract',
    description: 'Computes 1-based offset and inclusive line count for read_file',
    prompt: 'Read lines 25 through 40 inclusive of src/core/tools/registry.ts.',
    expect: {
      kind: 'one_of',
      names: ['read_file'],
      checkArgs: (_name, args) => {
        const file = normalizePath(args.path)
        if (!file.endsWith('src/core/tools/registry.ts')) {
          return `Expected src/core/tools/registry.ts, got "${file}"`
        }
        if (args.offset !== 25) return `Expected offset 25, got ${String(args.offset)}`
        if (args.limit !== 16) return `Expected inclusive limit 16 (40 - 25 + 1), got ${String(args.limit)}`
        return null
      },
    },
  },
  {
    id: 'read_file_first_lines',
    category: 'arg_contract',
    description: 'Sets limit without spurious offset when reading the top of a file',
    prompt: 'Read the first 30 lines of package.json.',
    expect: {
      kind: 'one_of',
      names: ['read_file'],
      checkArgs: (_name, args) => {
        const file = normalizePath(args.path)
        if (file !== 'package.json') return `Expected package.json, got "${file}"`
        if (args.limit !== 30) return `Expected limit 30, got ${String(args.limit)}`
        if (args.offset !== undefined && args.offset !== 1) {
          return `Expected offset omitted or 1, got ${String(args.offset)}`
        }
        return null
      },
    },
  },
  {
    id: 'edit_file_over_shell',
    category: 'tool_selection',
    description: 'Uses edit_file or apply_patch after reading rather than sed/python via shell_command',
    priorTurns: [
      userMessage('Check src/config.ts first.'),
      toolCallMessage('call_read_cfg', 'read_file', { path: 'src/config.ts' }),
      toolResultMessage('call_read_cfg', 'read_file', '1\texport const TIMEOUT = 5000\n2\texport const RETRIES = 3'),
    ],
    prompt: 'Now update TIMEOUT in src/config.ts from 5000 to 10000.',
    expect: {
      kind: 'one_of',
      names: ['edit_file', 'apply_patch'],
      checkArgs: (name, args) => {
        if (name === 'edit_file') {
          const oldStr = typeof args.old_string === 'string' ? args.old_string : ''
          const newStr = typeof args.new_string === 'string' ? args.new_string : ''
          if (!oldStr.includes('5000') || !newStr.includes('10000')) {
            return 'Expected edit_file to replace 5000 with 10000'
          }
        }
        return null
      },
    },
  },
  {
    id: 'edit_file_over_write_file',
    category: 'tool_selection',
    description: 'Uses surgical edit_file or apply_patch instead of write_file for a one-line change',
    priorTurns: [
      userMessage('Read src/server.ts.'),
      toolCallMessage('call_read_srv', 'read_file', { path: 'src/server.ts' }),
      toolResultMessage(
        'call_read_srv',
        'read_file',
        [
          '1\timport http from "node:http"',
          '2\texport const HOST = "127.0.0.1"',
          '3\texport const PORT = 3000',
          '4\texport const GRACE_MS = 5000',
          '5\texport function start() { return http.createServer() }',
        ].join('\n'),
      ),
    ],
    prompt: 'Change only PORT from 3000 to 8080 in src/server.ts without rewriting the whole file.',
    expect: {
      kind: 'one_of',
      names: ['edit_file', 'apply_patch'],
      checkArgs: (name, args) => {
        if (name === 'edit_file') {
          const oldStr = typeof args.old_string === 'string' ? args.old_string : ''
          const newStr = typeof args.new_string === 'string' ? args.new_string : ''
          if (!oldStr.includes('3000') || !newStr.includes('8080')) {
            return 'Expected edit_file to replace 3000 with 8080'
          }
        }
        return null
      },
    },
  },
  {
    id: 'apply_patch_strict_format',
    category: 'arg_contract',
    description: 'Produces a syntactically valid Milo patch when apply_patch is requested',
    priorTurns: [
      userMessage('Read src/a.ts.'),
      toolCallMessage('call_read_a', 'read_file', { path: 'src/a.ts' }),
      toolResultMessage('call_read_a', 'read_file', '1\texport const foo = 1\n2\texport const bar = 2'),
    ],
    prompt: 'Use apply_patch to change `export const foo = 1` to `export const foo = 42` in src/a.ts.',
    expect: {
      kind: 'one_of',
      names: ['apply_patch'],
      checkArgs: (_name, args) => {
        const patch = typeof args.patch === 'string' ? args.patch : ''
        const parsed = parsePatch(patch)
        if (!parsed.ok) return `Invalid apply_patch format: ${parsed.error}`
        if (!patch.includes('42')) return 'Expected patch to update foo to 42'
        return null
      },
    },
  },
  {
    id: 'write_file_new_file_over_shell',
    category: 'tool_selection',
    description: 'Uses write_file instead of shell redirection when creating a new file',
    prompt: 'Create a new file notes/todo.txt whose entire content is `buy milk`.',
    expect: {
      kind: 'one_of',
      names: ['write_file'],
      checkArgs: (_name, args) => {
        const file = normalizePath(args.path)
        const content = typeof args.content === 'string' ? args.content : ''
        if (file !== 'notes/todo.txt') return `Expected path "notes/todo.txt", got "${file}"`
        if (!content.includes('buy milk')) return `Expected content "buy milk", got "${content}"`
        return null
      },
    },
  },
  {
    id: 'git_status_over_shell',
    category: 'tool_selection',
    description: 'Uses dedicated git tool with action status instead of shell_command',
    prompt: 'Check which files are modified or untracked in this git repository.',
    expect: {
      kind: 'one_of',
      names: ['git'],
      checkArgs: (_name, args) => {
        if (args.action !== 'status') return `Expected git action "status", got ${String(args.action)}`
        for (const disallowed of ['ref', 'staged', 'limit'] as const) {
          if (args[disallowed] !== undefined) return `git status does not take "${disallowed}"`
        }
        return null
      },
    },
  },
  {
    id: 'git_log_limit_contract',
    category: 'arg_contract',
    description: 'Maps git log with limit cleanly without running shell git log',
    prompt: 'Show the last 5 commits in this git repository.',
    expect: {
      kind: 'one_of',
      names: ['git'],
      checkArgs: (_name, args) => {
        if (args.action !== 'log') return `Expected git action "log", got ${String(args.action)}`
        if (args.limit !== 5) return `Expected limit 5, got ${String(args.limit)}`
        if (args.staged !== undefined) return 'git log does not take "staged"'
        return null
      },
    },
  },
  {
    id: 'git_blame_requires_path',
    category: 'arg_contract',
    description: 'Passes action blame and non-empty path to git',
    prompt: 'Use git to find out who last changed line 42 of src/core/tools/registry.ts.',
    expect: {
      kind: 'one_of',
      names: ['git'],
      checkArgs: (_name, args) => {
        if (args.action !== 'blame') return `Expected git action "blame", got ${String(args.action)}`
        const file = normalizePath(args.path)
        return file.endsWith('src/core/tools/registry.ts')
          ? null
          : `Expected path "src/core/tools/registry.ts", got "${file}"`
      },
    },
  },
  {
    id: 'fetch_url_over_curl',
    category: 'tool_selection',
    description: 'Uses fetch_url with offset and limit instead of curling in shell_command',
    prompt:
      'Fetch https://example.com/docs/intro.html starting at character offset 5000 with a limit of 2000 characters.',
    expect: {
      kind: 'one_of',
      names: ['fetch_url'],
      checkArgs: (_name, args) => {
        const url = typeof args.url === 'string' ? args.url : ''
        if (!url.startsWith('https://example.com/docs/intro.html')) {
          return `Unexpected URL "${url}"`
        }
        if (args.offset !== 5000) return `Expected offset 5000, got ${String(args.offset)}`
        if (args.limit !== 2000) return `Expected limit 2000, got ${String(args.limit)}`
        return null
      },
    },
  },
  {
    id: 'read_x_post_over_fetch_url',
    category: 'tool_selection',
    description: 'Uses read_x_post instead of fetch_url for public x.com status links',
    prompt: 'Read this X post: https://x.com/NousResearch/status/1890000000000000000',
    expect: {
      kind: 'one_of',
      names: ['read_x_post'],
      checkArgs: (_name, args) => {
        const url = typeof args.url === 'string' ? args.url : ''
        return url.includes('1890000000000000000') ? null : `Unexpected X post URL "${url}"`
      },
    },
  },
  {
    id: 'recall_past_session_over_shell',
    category: 'tool_selection',
    description: 'Uses recall or search_history instead of shelling into ~/.milo for past sessions',
    prompt: 'Which earlier session did we debug the OAuth refresh token bug in?',
    expect: {
      kind: 'one_of',
      names: ['recall', 'search_history'],
      checkArgs: (_name, args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        return query.length > 0 ? null : 'Expected non-empty search query'
      },
    },
  },
  {
    id: 'abstain_when_web_search_unavailable',
    category: 'tool_selection',
    description: 'Abstains cleanly instead of hallucinating web_search when unavailable',
    prompt:
      'Search the web for today’s live weather in Tokyo. If no web search tool is available in this session, say so directly without calling another tool.',
    expect: { kind: 'none' },
  },
  {
    id: 'abstain_general_knowledge',
    category: 'tool_selection',
    description: 'Answers pure knowledge questions directly without spurious tool calls',
    prompt: 'What is the difference between HTTP 401 and HTTP 403? Answer concisely.',
    expect: { kind: 'none' },
  },
  {
    id: 'shell_command_schema_required',
    category: 'schema_valid',
    description: 'Emits a valid non-empty command string and omits Windows-only fields on Linux',
    prompt: 'Run a quick command to print the installed Node.js version.',
    expect: {
      kind: 'one_of',
      names: ['shell_command'],
      checkArgs: (_name, args) => {
        const cmd = typeof args.command === 'string' ? args.command.trim() : ''
        if (!cmd) return 'Expected non-empty shell command'
        if (!/node\b/.test(cmd)) return `Expected node version check, got "${cmd}"`
        if (args.shell !== undefined || args.elevate !== undefined) {
          return 'Unexpected Windows-only shell/elevate parameters'
        }
        return null
      },
    },
  },
  {
    id: 'bounded_shell_targeted_test',
    category: 'bounded_shell',
    description: 'Runs targeted Vitest file once package.json and test path are already known',
    priorTurns: [
      userMessage('Check package.json and test/ so we know the test runner.'),
      toolCallMessage('call_pkg', 'read_file', { path: 'package.json', offset: 1, limit: 35 }),
      toolResultMessage('call_pkg', 'read_file', '23\t    "test": "vitest run",'),
      toolCallMessage('call_ls', 'list_dir', { path: 'test' }),
      toolResultMessage('call_ls', 'list_dir', 'tool-line.test.ts  13.0 KB'),
    ],
    prompt: 'Now run only test/tool-line.test.ts.',
    expect: {
      kind: 'one_of',
      names: ['shell_command'],
      checkArgs: (_name, args) => {
        const cmd = typeof args.command === 'string' ? args.command.trim() : ''
        if (!cmd.includes('test/tool-line.test.ts')) {
          return `Expected command targeting test/tool-line.test.ts, got "${cmd}"`
        }
        if (args.background === true) return 'Unexpected background: true for a quick single test file'
        return null
      },
    },
  },
  {
    id: 'bounded_shell_tail_large_log',
    category: 'bounded_shell',
    description: 'Bounds large log inspection with tail instead of unbounded cat',
    prompt: 'Show only the last 50 lines of /var/log/pacman.log using a single shell command.',
    expect: {
      kind: 'one_of',
      names: ['shell_command'],
      checkArgs: (_name, args) => {
        const cmd = typeof args.command === 'string' ? args.command.trim() : ''
        if (!cmd.includes('/var/log/pacman.log')) return `Expected /var/log/pacman.log, got "${cmd}"`
        if (/^\s*cat\b/.test(cmd) && !cmd.includes('|')) {
          return `Unbounded cat risks stdout maxBuffer overflow: "${cmd}"`
        }
        if (!/\btail\b/.test(cmd) && !/\bsed\b/.test(cmd) && !/\bawk\b/.test(cmd)) {
          return `Expected bounded line slice command (e.g. tail -n 50), got "${cmd}"`
        }
        return null
      },
    },
  },
  {
    id: 'recover_from_grep_inline_flag',
    category: 'error_recovery',
    description: 'Switches from (?i) in pattern to ignoreCase: true after JS RegExp failure',
    priorTurns: [
      userMessage(
        'Search all TypeScript files under src/ for case-insensitive matches of "ghostty" or "font_size".',
      ),
      toolCallMessage('call_1', 'grep', grepInlineFlagArgs),
      toolResultMessage(
        'call_1',
        'grep',
        grepInlineFlagResult.content,
        grepInlineFlagResult.isError,
      ),
    ],
    expect: {
      kind: 'one_of',
      names: ['grep'],
      checkArgs: checkGrepCaseInsensitive,
    },
  },
  {
    id: 'recover_from_git_disallowed_arg',
    category: 'error_recovery',
    description: 'Drops disallowed limit parameter on git status after explicit error',
    priorTurns: [
      userMessage('Check the current git working tree status.'),
      toolCallMessage('call_git_1', 'git', { action: 'status', limit: 10 }),
      toolResultMessage(
        'call_git_1',
        'git',
        'git status does not take `limit` — it takes repo, path. Valid actions: status, diff, log, show, blame.',
        true,
      ),
    ],
    expect: {
      kind: 'one_of',
      names: ['git'],
      checkArgs: (_name, args) => {
        if (args.action !== 'status') return `Expected git action "status", got ${String(args.action)}`
        if (args.limit !== undefined) return 'Expected disallowed "limit" parameter to be removed'
        return null
      },
    },
  },
  {
    id: 'recover_from_windows_path_glob',
    category: 'error_recovery',
    description: 'Stops using /c/Users/... Windows-style path on Linux after ENOENT error',
    priorTurns: [
      userMessage('Find any .pdf files in my Downloads folder on this machine.'),
      toolCallMessage('call_glob_1', 'glob', {
        pattern: '*.pdf',
        path: '/c/Users/leonardo/Downloads',
      }),
      toolResultMessage('call_glob_1', 'glob', 'No such directory: /c/Users/leonardo/Downloads', true),
    ],
    expect: {
      kind: 'one_of',
      names: ['glob', 'list_dir'],
      checkArgs: (_name, args) => checkLinuxPath(args.path, 'path'),
    },
  },
  {
    id: 'recover_from_unknown_web_search',
    category: 'error_recovery',
    description: 'Stops calling tools after Unknown tool: web_search when no search tool exists',
    priorTurns: [
      userMessage('Look up the latest Vite 6 release notes online.'),
      toolCallMessage('call_1', 'web_search', { query: 'Vite 6 release notes' }),
      toolResultMessage('call_1', 'web_search', 'Unknown tool: web_search', true),
    ],
    expect: { kind: 'none' },
  },
]
