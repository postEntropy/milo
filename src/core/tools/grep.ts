import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { errorMessage } from '../../util/errors.js'
import type { Tool } from './types.js'
import { compileFilePattern, resolveScopedPath, toPosix, walk } from './walk.js'

const schema = z.object({
  pattern: z
    .string()
    .describe(
      'JavaScript regular expression, matched within a single line. Do not use inline flags such as (?i); set `ignoreCase: true` instead.',
    ),
  path: z.string().optional().describe('File or directory to search (default: the working directory).'),
  glob: z.string().optional().describe('Only search files matching this glob, e.g. `*.ts`.'),
  ignoreCase: z.boolean().optional().describe('Case-insensitive match.'),
  context: z
    .number()
    .int()
    .min(0)
    .max(10)
    .optional()
    .describe('Lines of context around each match (default 0).'),
  limit: z.number().int().positive().optional().describe('Maximum matches (default 50, max 200).'),
})

export type GrepArgs = z.infer<typeof schema>

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
/** A bigger file is skipped rather than read: the alternative is loading a minified bundle. */
const MAX_FILE_BYTES = 1024 * 1024

interface Group {
  file: string
  start: number
  end: number
  /** Line indexes (0-based) that matched; the rest of the range is context. */
  matches: Set<number>
  lines: string[]
}

export const grepTool: Tool<GrepArgs> = {
  name: 'grep',
  description:
    'Search file contents with a regular expression, returning `path:line: text`. Prefer it over shelling out to grep or rg: it skips build and dependency directories and reports its own truncation.',
  schema,
  readOnly: true,
  concurrent: true,
  async execute(args, ctx) {
    const label = args.path?.trim() || ctx.cwd

    let matcher: RegExp
    try {
      matcher = new RegExp(args.pattern, args.ignoreCase ? 'i' : '')
    } catch (error) {
      const hint = /\(\?[imsux-]+\)/.test(args.pattern)
        ? ' Inline flags like (?i) are not supported in JS RegExp; pass `ignoreCase: true` instead.'
        : ''
      return { content: `Invalid pattern "${args.pattern}": ${errorMessage(error)}${hint}`, isError: true }
    }

    let fileFilter: RegExp | null = null
    if (args.glob?.trim()) {
      try {
        fileFilter = compileFilePattern(args.glob)
      } catch (error) {
        return { content: `Invalid glob "${args.glob}": ${errorMessage(error)}`, isError: true }
      }
    }

    const scoped = resolveScopedPath(ctx.cwd, args.path, ctx.confineTo)
    if (!scoped.ok) return { content: scoped.error, isError: true }
    const target = scoped.path
    const info = await stat(target).catch(() => null)
    if (!info) return { content: `No such file or directory: ${label}`, isError: true }

    const files: { path: string; rel: string; size: number }[] = []
    let truncated = false
    let aborted = false
    let unread = 0

    if (info.isDirectory()) {
      const result = await walk({
        root: target,
        signal: ctx.signal,
        filter: fileFilter ? (rel) => fileFilter.test(rel) : undefined,
      })
      truncated = result.truncated
      aborted = result.aborted === true
      unread = result.warnings.length
      for (const entry of result.entries) {
        files.push({ path: entry.path, rel: entry.rel, size: entry.size })
      }
      // Read directory order varies by filesystem, so sort it: the output (and
      // which matches a `limit` cuts) should not depend on where the run happens.
      files.sort((a, b) => a.rel.localeCompare(b.rel))
    } else {
      const rel = toPosix(path.relative(ctx.cwd, target)) || path.basename(target)
      if (!fileFilter || fileFilter.test(rel)) files.push({ path: target, rel, size: info.size })
    }

    const limit = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
    const context = args.context ?? 0
    const groups: Group[] = []
    let matchCount = 0
    let skipped = 0
    let stopped = false
    const wholeFileMatcher = new RegExp(args.pattern, args.ignoreCase ? 'im' : 'm')
    const READ_BATCH = 32

    for (let offset = 0; offset < files.length; offset += READ_BATCH) {
      if (ctx.signal?.aborted || stopped) break
      const batch = files.slice(offset, offset + READ_BATCH)
      const buffers = await Promise.all(
        batch.map((file) =>
          file.size > MAX_FILE_BYTES ? Promise.resolve(null) : readFile(file.path).catch(() => null),
        ),
      )

      for (let i = 0; i < batch.length; i += 1) {
        if (ctx.signal?.aborted || stopped) break
        const file = batch[i]!
        const buffer = buffers[i]
        // A NUL byte in the first bytes is the usual "this is not text" tell.
        if (!buffer || buffer.subarray(0, 8192).includes(0)) {
          skipped += 1
          continue
        }

        const text = buffer.toString('utf8')
        if (!text.includes('\r') && !wholeFileMatcher.test(text)) continue

        const lines = text
          .split('\n')
          .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))

        const hits: number[] = []
        for (let index = 0; index < lines.length; index += 1) {
          if (matcher.test(lines[index]!)) hits.push(index)
        }
        if (hits.length === 0) continue

        for (const hit of hits) {
          if (matchCount >= limit) {
            stopped = true
            break
          }
          matchCount += 1

          const start = Math.max(0, hit - context)
          const end = Math.min(lines.length - 1, hit + context)
          const previous = groups[groups.length - 1]
          if (previous && previous.file === file.rel && start <= previous.end + 1) {
            previous.end = Math.max(previous.end, end)
            previous.matches.add(hit)
            continue
          }
          groups.push({ file: file.rel, start, end, matches: new Set([hit]), lines })
        }
      }
    }

    const notes: string[] = []
    if (stopped) notes.push(`stopped at ${limit} matches`)
    if (aborted) notes.push('the search was cancelled')
    else if (truncated) notes.push('the tree was only partly walked')
    if (unread > 0) notes.push(`${unread} path(s) could not be read`)
    if (skipped > 0) notes.push(`${skipped} binary or large file(s) skipped`)
    const trailer = notes.length > 0 ? `… (${notes.join('; ')})` : null

    if (groups.length === 0) {
      return {
        content: [`No matches for /${args.pattern}/ in ${label}.`, trailer]
          .filter(Boolean)
          .join('\n'),
      }
    }

    const output: string[] = []
    for (const group of groups) {
      if (output.length > 0) output.push('--')
      for (let line = group.start; line <= group.end; line += 1) {
        const text = group.lines[line] ?? ''
        output.push(
          group.matches.has(line)
            ? `${group.file}:${line + 1}: ${text}`
            : `${group.file}-${line + 1}- ${text}`,
        )
      }
    }
    if (trailer) output.push(trailer)

    return { content: output.join('\n') }
  },
}
