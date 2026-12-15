import type { FileChange } from '../core/change.js'

/**
 * How a tool call is written into a message.
 *
 * One line per call, in the same shape on every surface: an icon, the tool's
 * name, and the one value worth showing. `shell_command` is the one exception,
 * and it is drawn by the runner rather than here: a fenced block of its own, with
 * no line above it — the block's `shell` marker already says what it is, and a
 * name on a line of its own only repeats that. The command goes in whole
 * (`shellCommand`), never cut to this file's 120-character gist: a fenced block
 * whose contents are cut off is a block that lies about what it is for.
 */

/**
 * The service a tool belongs to, when it has a mark of its own. Only the surface
 * that draws icons can use it — a chat client renders text, so the emoji is what
 * a Drive call looks like there and the mark is what it looks like in the browser.
 * The email tools have no brand: they share one mail mark, drawn from the emoji
 * table below and from the browser's own icon set, so there is nothing per-service
 * to name.
 */
export type ToolBrand = 'drive'

/**
 * Every line starts with a real emoji, never a typographic glyph: these lines are
 * read in chat clients, where `▸` renders as a stray character next to the emoji
 * around it. The fallback is an emoji too, so an unknown tool cannot reintroduce
 * one.
 *
 * The emoji and the brand sit in one table because they answer one question —
 * what does this tool look like — and a tool with two tables would be a tool with
 * two answers.
 */
const TOOLS: Record<string, { icon: string; label: string; brand?: ToolBrand }> = {
  read_file: { icon: '📄', label: 'Read' },
  list_dir: { icon: '📁', label: 'Listed' },
  glob: { icon: '🔎', label: 'Found files' },
  grep: { icon: '🔍', label: 'Searched' },
  fetch_url: { icon: '🔗', label: 'Fetched' },
  read_x_post: { icon: '🔗', label: 'Read post' },
  read_attachment: { icon: '📎', label: 'Read attachment' },
  git: { icon: '🌿', label: 'Git' },
  git_commit: { icon: '📌', label: 'Committed' },
  write_file: { icon: '📝', label: 'Wrote' },
  edit_file: { icon: '✏️', label: 'Edited' },
  apply_patch: { icon: '🧩', label: 'Patched' },
  format: { icon: '📐', label: 'Formatted' },
  remember: { icon: '🧠', label: 'Remembered' },
  recall: { icon: '🗂', label: 'Recalled' },
  sessions: { icon: '🗃', label: 'Sessions' },
  search_history: { icon: '🕘', label: 'Searched history' },
  web_search: { icon: '🌐', label: 'Searched web' },
  read_skill: { icon: '📘', label: 'Read skill' },
  view_image: { icon: '🖼️', label: 'Viewed image' },
  instructions: { icon: '📜', label: 'Instructions' },
  memories: { icon: '🧠', label: 'Memories' },
  routine: { icon: '⏱️', label: 'Routine' },
  providers: { icon: '🔌', label: 'Providers' },
  settings: { icon: '⚙️', label: 'Settings' },
  task_lists: { icon: '☑️', label: 'Task lists' },
  job_status: { icon: '📊', label: 'Job status' },
  job_wait: { icon: '⏳', label: 'Waiting for job' },
  job_input: { icon: '⌨️', label: 'Sent input' },
  job_kill: { icon: '🛑', label: 'Stopped job' },
  task: { icon: '🤖', label: 'Task' },
  crew: { icon: '🤖', label: 'Crew' },
  bot_trigger: { icon: '⚡', label: 'Bot trigger' },
  todo: { icon: '🗒', label: 'Plan' },
  send_file: { icon: '📎', label: 'Sent file' },
  panel: { icon: '🪟', label: 'Panel' },
  shell_command: { icon: '⚡', label: 'Shell' },
  browser_open: { icon: '🧭', label: 'Opened page' },
  browser_snapshot: { icon: '👁️', label: 'Snapshot' },
  browser_screenshot: { icon: '📸', label: 'Screenshot' },
  browser_act: { icon: '🖱️', label: 'Browser' },
  computer_list: { icon: '🖥️', label: 'Listed windows' },
  computer_open: { icon: '🪟', label: 'Opened window' },
  computer_snapshot: { icon: '👁️', label: 'Observed window' },
  computer_act: { icon: '🖱️', label: 'Desktop' },
  // Every email tool wears the one envelope — the browser draws the same mail mark,
  // and a chat client, which can only draw a character, wears this one.
  gmail_search: { icon: '📧', label: 'Searched email' },
  gmail_read: { icon: '📧', label: 'Read email' },
  gmail_modify: { icon: '📧', label: 'Modified email' },
  gmail_draft: { icon: '📧', label: 'Drafted email' },
  gmail_send: { icon: '📧', label: 'Sent email' },
  mail_labels: { icon: '📧', label: 'Email labels' },
  // A folder rather than Drive's logotype: the text surfaces can only draw a
  // character, and there is no Drive emoji — the browser draws the mark instead.
  drive_search: { icon: '📂', label: 'Searched Drive', brand: 'drive' },
  drive_read: { icon: '📂', label: 'Read Drive', brand: 'drive' },
}

const FALLBACK = '🔧'

/**
 * An MCP tool's name is `mcp__<server>__<tool>` by construction, and what a
 * person reads is `<server>: <tool>`. The prefix is the origin, and that is worth
 * keeping — a call that leaves the machine should look like one — but not at the
 * price of the name being unreadable.
 *
 * The server half admits only single separators (`config.ts` enforces the same),
 * so the first `__` is the delimiter however many underscores the tool's own name
 * carries.
 */
const MCP_NAME = /^mcp__([a-z0-9]+(?:[_-][a-z0-9]+)*)__(.+)$/

/** The name a person reads for a tool, on any surface that names one. */
export function toolDisplayName(name: string): string {
  const entry = TOOLS[name]
  if (entry) return entry.label
  const mcp = MCP_NAME.exec(name)
  return mcp ? `${mcp[1]}: ${mcp[2]}` : name
}

const APPROVAL_TITLES: Record<string, string> = {
  computer_open: 'Allow window access',
  computer_act: 'Allow desktop action',
  shell_command: 'Allow shell command',
  write_file: 'Allow writing file',
  edit_file: 'Allow editing file',
  apply_patch: 'Allow applying patch',
  format: 'Allow formatting',
  git_commit: 'Allow git commit',
  gmail_send: 'Allow sending email',
  gmail_draft: 'Allow drafting email',
  gmail_modify: 'Allow modifying email',
  mail_labels: 'Allow email label change',
  browser_open: 'Allow opening page',
  browser_act: 'Allow browser action',
  routine: 'Allow routine change',
  providers: 'Allow provider change',
  settings: 'Allow settings change',
  task: 'Allow background subagent',
  crew: 'Allow crew change',
  bot_trigger: 'Allow bot trigger change',
  sessions: 'Allow session change',
  instructions: 'Allow instruction change',
  memories: 'Allow memory change',
  job_input: 'Allow sending job input',
  job_kill: 'Allow stopping job',
  send_file: 'Allow sending file',
}

/** Pending-action heading for an approval prompt, shared across surfaces. */
export function toolApprovalTitle(name: string, summary?: string): string {
  if (name === 'routine' && summary) {
    if (summary.startsWith('Routine ')) return 'Allow creating routine'
    if (summary.startsWith('Update routine')) return 'Allow updating routine'
    if (summary.startsWith('Remove routine')) return 'Allow removing routine'
  }
  if (name === 'browser_act' && summary && (summary.startsWith('Type into ') || summary.startsWith('Upload into '))) {
    return 'Allow sensitive browser input'
  }
  return APPROVAL_TITLES[name] ?? `Allow ${toolDisplayName(name)}`
}

/** The plug, for a tool that runs on someone else's server. */
export function isExternalTool(name: string): boolean {
  return MCP_NAME.test(name)
}

/**
 * Tools whose own activity is not drawn, because their result is drawn in its place.
 * Reaching for one should read as the answer itself, not as a call: `send_file` is
 * the case — the file lands in the chat, and a line announcing it is a line between
 * the person and the picture — and `todo`, whose whole point is the checklist drawn
 * in its place. `panel` is the same: its result is the panel itself, so a line
 * announcing it would stand between the person and what they are looking at. A
 * failure of any of these is still said: the picture that never arrived is news.
 */
const QUIET = new Set(['send_file', 'todo', 'panel'])

/**
 * Tools that are not tools any more, kept out of the transcript for the sake of a
 * history written while they existed. `render_ui` is the case: its call carried a
 * widget, the widget is what such a session draws, and its line would be a line
 * about a call nobody watching ever made. Neither the call nor a failure of it
 * belongs on a line — a failure beside that widget could only be the note that the
 * tool has since been removed, which is not news about the turn it was written in.
 */
const RETIRED = new Set(['render_ui'])

/** Whether a tool's own call is drawn as a line on the surfaces. */
export function showsToolCall(name: string): boolean {
  return !QUIET.has(name) && !RETIRED.has(name)
}

/** Whether a failure of this tool's call still needs saying. */
export function drawsToolFailure(name: string): boolean {
  return !RETIRED.has(name)
}

/**
 * How much of a call a surface draws: the value beside the name, the name alone,
 * or nothing at all. The same three the display setting offers, declared here
 * because this file is where the decision is made and it depends on nothing —
 * the config's own type is the schema's, which this cannot reach for without
 * dragging zod into the browser bundle.
 */
export type ToolLevel = 'full' | 'name' | 'off'

/** A call as a surface draws it. Structurally the web's `ToolMark`, spelled here
 *  so this module stays free of any protocol. */
export interface DrawnTool {
  name: string
  text: string
}

/**
 * The call as a line, or null where this level does not draw one.
 *
 * The one place that decides what a level means, so the live turn, a session read
 * back from disk and the settings preview cannot answer it three ways — which they
 * did: the live path applied the level, the read-back ignored it, and the preview
 * faked it by pre-formatting a shorter string. With the level at `name`, that made
 * a reopened session draw the full line the live turn never showed.
 *
 * A hidden tool is null at every level: its own activity is drawn in its place. A
 * caller that needs to report its *failure* asks `showsToolCall` instead — hiding
 * that something went wrong is worse than the noise.
 */
export function toolDraw(name: string, args: unknown, level: ToolLevel): DrawnTool | null {
  if (level === 'off' || !showsToolCall(name)) return null
  return { name, text: toolText(name, level === 'name' ? undefined : args) }
}

/** The icon alone, for surfaces that draw their own line (the CLI). */
export function toolIcon(name: string): string {
  return TOOLS[name]?.icon ?? (isExternalTool(name) ? '🔌' : FALLBACK)
}

const SHELL_WRAPPERS = new Set(['sudo', 'env', 'nohup', 'time', 'nice', 'ionice', 'setsid', 'strace', 'dbus-run-session'])
const SHELL_LAUNCHERS = new Set(['gtk-launch', 'xdg-open', 'open', 'gio'])
const SHELL_NON_APP_COMMANDS = new Set([
  // Existence / shell lookup builtins — checking if a binary exists is not running it.
  'command', 'which', 'type', 'whereis', 'hash',
  // Shell control-flow keywords and common non-app system commands.
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'function', '{', '}',
  'cmd', 'net',
  // Standard POSIX / coreutils / shell builtins that have no app logo.
  'cd', 'pwd', 'pushd', 'popd', 'echo', 'printf', 'read', 'export', 'set', 'unset', 'local',
  'source', '.', 'eval', 'exec', 'exit', 'return', 'true', 'false', 'test', '[', '[[',
  'ls', 'dir', 'vdir', 'cat', 'tac', 'head', 'tail', 'less', 'more', 'tee',
  'grep', 'egrep', 'fgrep', 'find', 'locate', 'xargs', 'sed', 'awk', 'gawk', 'cut', 'paste',
  'sort', 'uniq', 'wc', 'tr', 'fold', 'fmt', 'nl', 'od', 'hexdump', 'strings', 'diff', 'cmp', 'comm',
  'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'touch', 'chmod', 'chown', 'chgrp', 'stat', 'file',
  'readlink', 'realpath', 'dirname', 'basename', 'mktemp', 'du', 'df', 'mount', 'umount',
  'ps', 'pgrep', 'pkill', 'kill', 'killall', 'top', 'htop', 'sleep', 'wait', 'watch',
  'uname', 'id', 'whoami', 'groups', 'hostname', 'uptime', 'date', 'cal', 'printenv',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish',
  'tar', 'gzip', 'gunzip', 'bzip2', 'xz', 'zip', 'unzip', 'dd', 'yes', 'seq', 'expr', 'bc',
])

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function normalizeShellTarget(raw: string): string {
  const base = raw.split('/').pop()?.split('\\').pop() ?? raw
  return base.toLowerCase().replace(/\.(desktop|exe|app)$/i, '').replace(/\s+/g, '')
}

function sanitizeShellSlug(slug: string): string | null {
  if (!slug || SHELL_NON_APP_COMMANDS.has(slug)) return null
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) ? slug : null
}

function shellSegmentApp(segment: string): string | null {
  const tokens = tokenizeShellSegment(segment)
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i += 1
      continue
    }
    const name = normalizeShellTarget(token)
    if (SHELL_WRAPPERS.has(name)) {
      i += 1
      while (i < tokens.length && tokens[i]!.startsWith('-')) i += 1
      continue
    }
    if (SHELL_LAUNCHERS.has(name)) {
      i += 1
      if (name === 'gio' && tokens[i] === 'launch') i += 1
      while (i < tokens.length && tokens[i]!.startsWith('-')) i += 1
      if (i < tokens.length) {
        return sanitizeShellSlug(normalizeShellTarget(tokens[i]!))
      }
      return null
    }
    return sanitizeShellSlug(name)
  }
  return null
}

/**
 * Extracts the primary app or CLI name from a `shell_command` string so a
 * drawable surface can look up its icon dynamically. Returns null for shell
 * builtins, existence checks (`command -v`), and standard coreutils.
 */
export function shellCommandApp(command?: string): string | null {
  if (!command) return null
  for (const segment of command.split(/&&|\|\||;|\n/)) {
    const app = shellSegmentApp(segment)
    if (app) return app
  }
  return null
}

/**
 * The mark a tool's service owns, for the surface that can draw one. Null for
 * every tool that has none, which is every tool whose emoji is already the whole
 * answer.
 */
export function toolBrand(name: string): ToolBrand | null {
  return TOOLS[name]?.brand ?? null
}

/**
 * The words of a line — the tool's name and the one value worth showing — with no
 * icon in front. The browser asks for this and draws the icon itself, because an
 * icon there is a drawing and not a character.
 *
 * A `shell_command` with a command to show drops the label and shows the command
 * directly; at `name` level (no args) or with an empty command it falls back to
 * the `Shell` label.
 */
export function toolText(
  name: string,
  args?: unknown,
  options: { markdown?: boolean } = {},
): string {
  const summary = toolDetail(args, name)
  if (name === 'shell_command' && summary) return summary
  const label = toolLabel(name, options.markdown ?? false)
  return summary ? `${label} ${summary}` : label
}

/**
 * Splits a rendered tool line into its tool label and its detail value so a
 * surface can style them separately. A `shell_command` at `full` carries the
 * command alone, with no label in front of it.
 */
export function toolParts(name: string, text: string): { label: string; value: string } {
  const display = toolDisplayName(name)
  if (name === 'shell_command' && text !== display) {
    return { label: '', value: text }
  }
  if (text === display) return { label: display, value: '' }
  if (text.startsWith(`${display} `)) {
    return { label: display, value: text.slice(display.length + 1).trim() }
  }
  return { label: text, value: '' }
}

export function toolLine(
  name: string,
  args?: unknown,
  options: { markdown?: boolean } = {},
): string {
  return `${toolIcon(name)} ${toolText(name, args, options)}`
}

/**
 * The tool name, emphasised so it reads as a name and not as the first word of
 * the arguments — where the surface renders Markdown. The terminal emphasises
 * with colour instead and asks for the plain name.
 */
export function toolLabel(name: string, markdown: boolean): string {
  const label = toolDisplayName(name)
  return markdown ? `**${label}**` : label
}

/**
 * The raw command of a `shell_command` call, whole.
 *
 * `toolDetail` flattens and cuts at 120 characters, which is right for a gist
 * beside a tool's name and wrong for a fenced block: that block is there to be
 * read and copied, and a copy of something incomplete is worse than no block.
 */
export function shellCommand(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const value = (args as Record<string, unknown>).command
  return typeof value === 'string' ? value.trim() : ''
}

/** Full arguments for the opened tool detail, without the line's truncation. */
export function toolInput(name: string, args: unknown): string {
  if (args == null) return ''
  if (name === 'shell_command' && typeof args === 'object') {
    const command = (args as Record<string, unknown>).command
    return typeof command === 'string' ? command : ''
  }
  if (typeof args === 'string') return args
  return formatInputValue(args)
}

function formatInputValue(value: unknown, indent = ''): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const formatted = formatInputValue(item, `${indent}  `)
        return formatted.includes('\n')
          ? `${indent}-\n${formatted}`
          : `${indent}- ${formatted}`
      })
      .join('\n')
  }
  if (typeof value === 'object') {
    const lines: string[] = []
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue
      lines.push(formatInputEntry(key, entry, indent))
    }
    return lines.join('\n')
  }
  return String(value)
}

function formatInputEntry(key: string, value: unknown, indent: string): string {
  if (value === null) return `${indent}${key}: null`
  if (typeof value === 'number' || typeof value === 'boolean') return `${indent}${key}: ${String(value)}`
  if (typeof value === 'string') {
    if (!value.includes('\n')) return `${indent}${key}: ${value}`
    const body = value
      .split('\n')
      .map((line) => `${indent}  ${line}`)
      .join('\n')
    return `${indent}${key}:\n${body}`
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}${key}: []`
    const allScalar = value.every(
      (item) => item === null || ['string', 'number', 'boolean'].includes(typeof item),
    )
    if (allScalar && value.every((item) => typeof item !== 'string' || !item.includes('\n'))) {
      const joined = value.map(String).join(', ')
      if (joined.length <= 80) return `${indent}${key}: ${joined}`
    }
    return `${indent}${key}:\n${formatInputValue(value, `${indent}  `)}`
  }
  if (typeof value === 'object') {
    const nested = formatInputValue(value, `${indent}  `)
    return nested ? `${indent}${key}:\n${nested}` : `${indent}${key}: {}`
  }
  return `${indent}${key}: ${String(value)}`
}

const GIST_LIMIT = 120

/** How much of what a tool came back with a surface is handed: past this it is the
 *  turn's raw copy that holds the whole, and a line drawn from a wall of output helps
 *  nobody. */
const RESULT_LIMIT = 4000

/**
 * The `+3 −1` a text surface puts beside a call that wrote.
 *
 * Summed across the files here rather than in each surface: the browser and the
 * phone draw the paper's own pieces, and the chat clients and the terminal only
 * have this one string. Empty where nothing moved, which a surface draws as
 * nothing at all.
 */
export function changeTotals(change: FileChange[] | undefined): { additions: number; deletions: number } {
  const totals = { additions: 0, deletions: 0 }
  for (const file of change ?? []) {
    totals.additions += file.additions
    totals.deletions += file.deletions
  }
  return totals
}

/** The same sum as one string, for the surfaces that only draw text. */
export function changeCounts(change: FileChange[] | undefined): string {
  const { additions, deletions } = changeTotals(change)
  return [additions > 0 ? `+${additions}` : '', deletions > 0 ? `−${deletions}` : '']
    .filter(Boolean)
    .join(' ')
}

/**
 * What a tool came back with, for the detail under its call.
 *
 * Trailing whitespace is dropped; a result longer than the limit is cut with a trailing
 * ellipsis, which is honest about what it is — the whole of it is in the turn's raw copy.
 * Empty where there is nothing worth a line, which a surface reads as "draw nothing".
 *
 * One function, so the live turn and a session read back from disk hand a surface the
 * same string, and the two drawable surfaces cannot cut it two ways.
 */
export function toolResult(content: string): string {
  const text = content.replace(/\s+$/, '')
  return text.length > RESULT_LIMIT ? `${text.slice(0, RESULT_LIMIT - 1)}…` : text
}

/**
 * The first line of a result, for the fold a surface draws under a call.
 *
 * A `shell_command` result begins with `exit <n>` (see `tools/shell.ts`), so the plain
 * first line of one is `exit 0` — a status the tool line already carries, and a preview
 * that says only that says nothing. A leading `exit <n>` line is skipped and the first
 * line of what the command actually printed is shown instead. The whole record, exit line
 * and all, is still there when the fold is opened.
 */
export function toolResultPreview(content: string): string {
  const lines = toolResult(content).split('\n')
  if (/^exit \d+$/.test(lines[0] ?? '')) lines.shift()
  return lines[0] ?? ''
}

/** One value flattened onto the line and cut to the gist's length. */
function gist(value: string): string {
  const flat = value.trim().replace(/\s+/g, ' ')
  return flat.length > GIST_LIMIT ? `${flat.slice(0, GIST_LIMIT - 1)}…` : flat
}

/**
 * The one interesting value of a call, for the line next to the tool name.
 *
 * Deliberately not `summarizeToolCall`: a permission prompt wants *something*
 * even when it has to dump JSON, while a tool line wants nothing rather than
 * `{}` beside the name.
 *
 * Exported because the CLI draws its own line and must not drift from the
 * chat surfaces: both put this same string after the tool name, so a skill reads
 * as `read_skill deploy` in the terminal and in Telegram alike, not as the
 * argument dump on one and the useful value on the other.
 */
export function toolDetail(args: unknown, name?: string): string {
  if (!args || typeof args !== 'object') return ''
  const record = args as Record<string, unknown>
  // A verb-plus-target tool — the git reads, a browser action, `sessions remove` —
  // is named by its verb, with the thing it acted on beside it: the path for a read,
  // the id for a session or a routine. Read before the flat list below, where `path`
  // alone would otherwise answer for it and lose the verb.
  if (typeof record.action === 'string' && record.action.trim()) {
    const action = record.action.trim()
    const target = [record.path, record.id, record.name, record.ref, record.text, record.key, record.direction].find(
      (value) => typeof value === 'string' && value.trim() !== '',
    )
    return gist(`${action}${typeof target === 'string' ? ` ${target.trim()}` : ''}`)
  }
  // `remember` keeps a list of facts, not one value: the line shows the first — the
  // fact kept is the news, and what it was is what a person wants to read here — and
  // counts the rest rather than dumping a list into a line meant for a gist.
  const facts = Array.isArray(record.facts)
    ? record.facts.filter((fact): fact is string => typeof fact === 'string' && fact.trim() !== '')
    : []
  if (facts.length > 0) {
    const first = gist(facts[0])
    return facts.length > 1 ? `${first} (+${facts.length - 1} more)` : first
  }
  if (typeof record.patch === 'string') {
    const paths = [...record.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm)]
      .map((match) => match[1]?.trim() ?? '')
      .filter(Boolean)
    if (paths.length > 0) {
      const first = gist(paths[0]!)
      return paths.length > 1 ? `${first} (+${paths.length - 1} more)` : first
    }
  }
  // `description` is the `task` tool's label for a subtask (its `prompt` is the
  // whole instruction, and has no place on a one-line activity log); `url` and
  // `name` are the one interesting value of `fetch_url` and `read_skill`; `to` is
  // who mail is for, which is what a draft or a send line is about.
  if (typeof record.name === 'string' && record.name.trim() && typeof record.description === 'string' && record.description.trim()) {
    const base = `${record.name.trim()} · ${record.description.trim()}`
    const modelTag = typeof record.provider === 'string' && record.provider.trim() && typeof record.model === 'string' && record.model.trim()
      ? `${record.provider.trim()}/${record.model.trim()}`
      : typeof record.model === 'string' && record.model.trim()
        ? record.model.trim()
        : ''
    const botId = typeof record.botId === 'string' && record.botId.trim() ? record.botId.trim() : ''
    return gist([base, modelTag, botId].filter(Boolean).join(' · '))
  }
  for (const key of ['command', 'query', 'pattern', 'path', 'url', 'description', 'name', 'to', 'app', 'windowId', 'message', 'mode']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return gist(value)
  }
  if (name?.startsWith('job_') && typeof record.id === 'string' && record.id.trim()) {
    return gist(record.id)
  }
  return ''
}
