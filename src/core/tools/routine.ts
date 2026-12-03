import { z } from 'zod'
import {
  describeSchedule,
  describeTarget,
  formatLocal,
  isSpent,
  parseWhen,
  remainingRuns,
  ROUTINE_GATEWAYS,
  runsLeft,
  SILENT_NOTE,
  type Routine,
  type RoutineGateway,
  type RoutineTarget,
} from '../routines.js'
import { isProjectIcon, projectIconNames, type ProjectIcon } from '../project-icons.js'
import { plural } from '../../util/format.js'
import type { RoutineStore, Tool, ToolContext, ToolResult } from './types.js'

const schema = z.object({
  action: z
    .enum(['create', 'update', 'remove', 'list'])
    .optional()
    .describe(
      'What to do. Default "create": make a new routine. "list": show the routines and their ids. "update": change an existing routine, named by `id`. "remove": delete one, named by `id`. To change or remove one, list first and use the id it shows.',
    ),
  id: z
    .string()
    .optional()
    .describe(
      'The routine to change or remove — its id from `action: "list"`, like "calm-otter-7". Required for "update" and "remove".',
    ),
  prompt: z
    .string()
    .optional()
    .describe(
      'What to do when the routine fires — the message of the turn, written as the person would have asked it in the moment. Required for "create"; on "update" it replaces the prompt.',
    ),
  name: z
    .string()
    .optional()
    .describe(
      'What to call the routine — a short title of two or three words, capitalised, e.g. "Daily briefing" or "Deploy status", never the sentence it was asked as. Name every routine you create rather than leaving this out: the name is how the person refers to it and how its message is signed in the chat. Absent: the first words of the prompt are used.',
    ),
  icon: z
    .string()
    .optional()
    .describe(
      `An icon id from (${projectIconNames()}) that fits what the routine does — e.g. "mail" for inbox checks, "branch" for repo digests, "tasks" for planning, "chart" for metrics, "server" for ops. Pick one whenever you create a routine so it is easy to spot in the Routines list; pass "" on update to reset it.`,
    ),
  every: z
    .string()
    .optional()
    .describe('An interval: "30s", "30m", "2h", "1d". Use when the person said "every …".'),
  at: z
    .string()
    .optional()
    .describe('A wall-clock time, "08:00" or "8h". Use when the person said "every day at …" or "every Monday at …".'),
  days: z
    .array(z.string())
    .optional()
    .describe('Days of the week for `at`, e.g. ["mon","tue","wed"] or ["mon-fri"]. Absent means every day. Not with `dayOfMonth`.'),
  dayOfMonth: z
    .array(z.string())
    .optional()
    .describe('Days of the month for `at`, e.g. ["1"] or ["1","15"] or ["1-15"]. Use for "the 1st of each month"; not with `days`.'),
  month: z
    .array(z.string())
    .optional()
    .describe('Months for `at`, e.g. ["dec"] or ["jul","aug"]. Use for "every December". Combines with `days` or `dayOfMonth`.'),
  gateway: z
    .enum(['telegram', 'discord', 'web', 'none'])
    .optional()
    .describe('Where to deliver. "none" keeps the runs on the Routines screen and posts them nowhere. Absent: the chat this request came from, when it can receive messages. On "update": absent leaves the destination as it is.'),
  chatId: z
    .string()
    .optional()
    .describe('The chat or channel id on that gateway. Absent: the chat this request came from. Not needed when gateway is "none".'),
  allow: z
    .array(z.string())
    .optional()
    .describe(
      'Tools this routine may use with nobody there to confirm, e.g. ["shell_command","send_file"], or ["gmail_modify"] to act on mail — needed for anything that writes, runs or sends something, since a scheduled run has no one to ask. Every name is a standing grant, and the person is asked to approve it when the routine is created, so name the fewest that do it. On "update": what is passed replaces the grants.',
    ),
  enabled: z
    .boolean()
    .optional()
    .describe('For "update": run it (true) or pause it (false). Absent: unchanged.'),
  silent: z
    .boolean()
    .optional()
    .describe(
      'Whether a run may answer nothing: true when the person wants to hear from it only in some cases — "only tell me if the rate is above 5.40", "otherwise say nothing" — with the condition itself kept in `prompt`. A run with nothing to report then sends nothing, and the run is still on the Routines screen; a failure still speaks. Absent or false: every run delivers what it answered. On "update": what is passed replaces it.',
    ),
  limit: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'How many times the timer may run it before it stops itself, e.g. "five times" is 5; a ceiling said as a duration ("every minute for five minutes") is the runs the interval fits, which you work out and say back to them. It stops itself after that many runs and reads as finished; switching it on again starts the count over, and a run the person asks for by hand is never counted. 0 removes the ceiling. On "update": what is passed replaces it.',
    ),
})

export type RoutineArgs = z.infer<typeof schema>

const NOT_A_TIME =
  'That is not a time I can set. Say it as an interval ("every 30 minutes"), a time ("every day at 8"), or a date ("the 1st of each month", "every 25 December", "weekdays in July"), and I will make it a routine.'

const routineAsksWhen = (args: RoutineArgs): boolean =>
  args.action === 'remove'
  || (args.allow?.length ?? 0) > 0
  || (args.action === 'update'
    && (args.prompt !== undefined
      || args.enabled === true
      || args.gateway !== undefined
      || args.chatId !== undefined))

function validateRoutineAllow(allow: string[] | undefined, availableTools: string[] | undefined): string | null {
  if (!allow?.length) return null
  if (allow.includes('gmail_send')) {
    return 'Sending mail needs approval for each message and cannot be granted to a routine.'
  }
  const unknown = availableTools ? allow.filter((name) => !availableTools.includes(name)) : []
  if (unknown.length > 0) {
    return `Unknown tools: ${unknown.join(', ')}. Available tools: ${availableTools!.join(', ')}.`
  }
  return null
}

function validateRoutineIcon(icon: string | undefined): string | null {
  if (icon === undefined || icon === '') return null
  if (!isProjectIcon(icon)) {
    return `Unknown icon "${icon}". Valid icons: ${projectIconNames()}.`
  }
  return null
}

export const routineTool: Tool<RoutineArgs> = {
  name: 'routine',
  description:
    'Manage routines: a prompt Milo runs on a timer and delivers to a chat — or to no chat at all — with nobody there when it fires. Use it when the person wants something to happen on a schedule ("every two hours", "every weekday at 8", "the 1st of each month") or wants to change, pause or drop one they already have. What the person says comes in natural language; you turn it into a routine. "every two hours" is `every: "2h"`; "every 30 seconds" is `every: "30s"` (seconds and minutes are both fine — the shortest is one second); "every day at 8" is `at: "08:00"`; "every Monday at 9" is `at: "09:00"` with `days: ["mon"]`; "weekdays at 8" is `at: "08:00"` with `days: ["mon-fri"]`; "the 1st of each month at 9" is `at: "09:00"` with `dayOfMonth: ["1"]`; "every 25 December" is `at: "09:00"` with `month: ["dec"]` and `dayOfMonth: ["25"]`; and "every Monday in July" is `at: "09:00"` with `days: ["mon"]` and `month: ["jul"]` — a day of the week and a day of the month are never combined, so pick one. A routine fires at its next time and every time after; it does not run while `milo serve` is down, and a time missed that way is skipped rather than caught up. A routine repeats forever unless it is given a ceiling: `limit: 5` runs it at most five times and then it stops itself, and a run the person asks for by hand is not counted against it. "Every minute for five minutes" is `every: "1m"` with `limit: 5` — do that arithmetic and say it back to the person. It delivers to the chat the request came from when that chat can receive messages; from a surface that cannot (the CLI), name `gateway` and `chatId` — ask the person which chat, do not guess. A routine may also deliver nowhere: `gateway: "none"` (what the web UI calls "Routines screen only") keeps every run on the Routines screen and posts to no chat — reach for it whenever the person does not want the answer in a chat, and say that back to them. Its answer is text, and it can also deliver files with `send_file` — a picture as a picture, anything else as a document. That is the only thing that makes a picture a picture: the file lands on the run\'s own record, which is what the Routines screen draws, so a routine whose output IS an image must `send_file` it even when it delivers nowhere — a path in the answer is text. So "every morning, screenshot the screen and send it" is `shell_command` plus `send_file`, both named in `allow`. A routine runs with nobody to confirm anything: reading needs no permission, but anything that writes, runs a command, sends a file or changes mail has to be named in `allow` — so "every day, bin anything labelled newsletter" needs `gmail_modify` (with `mail_labels` to find it) — and the person is asked to approve those tools before the routine exists. Ask them in the current session rather than deciding for them, and keep the list to what the prompt actually needs. Always say the name, the time, the destination and the granted tools back, so they can correct it before it ever fires.\n\nTo change or remove a routine, first call this tool with `action: "list"` — it names every routine with its id. Then call again with `action: "update"` or `"remove"` and that `id`. Do not guess an id. On `update`, pass only what changes: a new `at`/`every` (and the `days`, `dayOfMonth` or `month` it keeps — restate the whole schedule, the fields you leave out are not carried over), a new `gateway`+`chatId` or `"none"`, a new `prompt` or `name`, `enabled` to pause or resume, or a new `allow`. An `update` with nothing to change changes nothing. Say what the routine is now after an update, and confirm which one you removed — by name, not id. A routine can also be made to speak only when there is something to report: when the person says "only tell me if…", "only if it goes above…" or "otherwise say nothing", set `silent: true` and keep the condition itself in the `prompt` — a run that has nothing to report then sends nothing, while a failure still speaks. Say that back to them too.',
  schema,
  // Creating a prompt that only reads is the person's own request; but changing an
  // existing routine's prompt, destination, or re-arming it, is a change to a standing
  // instruction that will run with whatever grants it already carries and nobody there
  // to ask.
  asksWhen: routineAsksWhen,
  requiresConfirmation: routineAsksWhen,
  async execute(args, ctx) {
    const routines = ctx.routine
    if (!routines) {
      return { content: 'Routines are not available in this session.', isError: true }
    }

    switch (args.action ?? 'create') {
      case 'list':
        return handleList(routines)
      case 'update':
        return await handleUpdate(args, ctx, routines)
      case 'remove':
        return await handleRemove(args, routines)
      default:
        return await handleCreate(args, ctx, routines)
    }
  },
}

/** `calm-otter-7 — "daily briefing" — 08:00, mon–fri → telegram:123 — next …, never run`. */
function describeRoutine(routine: Routine): string {
  const left = runsLeft(routine)
  const remaining = left === null ? '' : `, ${plural(left, 'run')} left`
  // A routine that has run out is not paused and has no next time: the ceiling is what
  // stopped it, and the count is how the person can tell.
  const state = isSpent(routine)
    ? `finished — it ran all ${plural(routine.limit!, 'run')}`
    : routine.enabled
      ? `next ${formatLocal(remainingRuns(routine, new Date(), 1)[0]!)}${remaining}`
      : `paused${remaining}`
  const last = routine.lastRunAt
    ? `last ${routine.lastResult ?? 'ok'} at ${formatLocal(new Date(routine.lastRunAt))}`
    : 'never run'
  const quiet = routine.silent ? `. ${SILENT_NOTE}` : ''
  return `${routine.id} — "${routine.name ?? routine.prompt}" — ${describeSchedule(routine)} → ${describeTarget(routine.target)} — ${state}, ${last}${quiet}`
}

function handleList(routines: RoutineStore): ToolResult {
  const all = routines.list()
  if (all.length === 0) return { content: 'No routines yet.' }
  return { content: `Routines (${all.length}):\n${all.map(describeRoutine).join('\n')}` }
}

async function handleCreate(args: RoutineArgs, ctx: ToolContext, routines: RoutineStore): Promise<ToolResult> {
  const prompt = args.prompt?.trim()
  if (!prompt) {
    return { content: 'A routine needs a prompt — what to do when it fires.', isError: true }
  }
  const grantError = validateRoutineAllow(args.allow, ctx.availableTools)
  if (grantError) return { content: grantError, isError: true }
  const iconError = validateRoutineIcon(args.icon)
  if (iconError) return { content: iconError, isError: true }
  const when = parseWhen({
    every: args.every,
    at: args.at,
    days: args.days,
    dayOfMonth: args.dayOfMonth,
    month: args.month,
  })
  if (!when) return { content: NOT_A_TIME, isError: true }

  const target = resolveTarget(args, ctx)
  if (!target) {
    return {
      content:
        'I need to know where to deliver: pass `gateway` ("telegram", "discord", "web", or "none" for the Routines screen) and `chatId`.',
      isError: true,
    }
  }

  try {
    const routine = await routines.create({
      prompt,
      name: args.name,
      icon: args.icon && isProjectIcon(args.icon) ? args.icon : undefined,
      when,
      target,
      limit: args.limit && args.limit > 0 ? args.limit : undefined,
      allow: args.allow?.length ? args.allow : undefined,
      silent: args.silent === true ? true : undefined,
      enabled: true,
    })
    const next = formatLocal(remainingRuns(routine, new Date(), 1)[0]!)
    const granted = routine.allow?.length ? `, may use ${routine.allow.join(', ')}` : ''
    const capped = routine.limit === undefined ? '' : ` It stops itself after ${plural(routine.limit, 'run')}.`
    const quiet = routine.silent ? ` ${SILENT_NOTE}.` : ''
    return {
      content: `Created routine "${routine.name ?? routine.prompt}" — ${describeSchedule(routine)}, next ${next}, delivered to ${describeTarget(routine.target)}${granted}.${capped}${quiet} Id ${routine.id}; \`milo routines remove ${routine.id}\` removes it.`,
    }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

async function handleUpdate(args: RoutineArgs, ctx: ToolContext, routines: RoutineStore): Promise<ToolResult> {
  const id = args.id?.trim()
  if (!id) {
    return { content: 'Name the routine by its id — pass `action: "list"` to see them.', isError: true }
  }
  const grantError = validateRoutineAllow(args.allow, ctx.availableTools)
  if (grantError) return { content: grantError, isError: true }
  const iconError = validateRoutineIcon(args.icon)
  if (iconError) return { content: iconError, isError: true }
  const existing = routines.list().find((routine) => routine.id === id)
  if (!existing) return { content: `No routine ${id}.`, isError: true }

  // A schedule is changed all at once: what the person did not restate is not
  // carried over, which the description says and the reply makes visible.
  let when: Routine['when'] | undefined
  if (args.every !== undefined || args.at !== undefined || args.days !== undefined || args.dayOfMonth !== undefined || args.month !== undefined) {
    const parsed = parseWhen({
      every: args.every,
      at: args.at,
      days: args.days,
      dayOfMonth: args.dayOfMonth,
      month: args.month,
    })
    if (!parsed) return { content: NOT_A_TIME, isError: true }
    when = parsed
  }

  let target: RoutineTarget | undefined
  if (args.gateway !== undefined || args.chatId !== undefined) {
    if (args.gateway === 'none') target = { gateway: 'none' }
    else if (args.gateway && args.chatId) target = { gateway: args.gateway, chatId: args.chatId }
    else {
      return {
        content:
          'A destination needs both a gateway ("telegram", "discord" or "web") and a `chatId`, or `gateway: "none"` for the Routines screen.',
        isError: true,
      }
    }
  }

  const patch: Partial<Omit<Routine, 'id' | 'createdAt'>> = {}
  if (args.prompt !== undefined) patch.prompt = args.prompt.trim()
  if (args.name !== undefined) patch.name = args.name
  if (args.icon !== undefined) patch.icon = isProjectIcon(args.icon) ? (args.icon as ProjectIcon) : undefined
  if (when !== undefined) patch.when = when
  if (target !== undefined) patch.target = target
  // `0` is a ceiling taken off, which the store is the one that reads — the same way an
  // empty `allow` is no grant.
  if (args.limit !== undefined) patch.limit = args.limit
  if (args.allow !== undefined) patch.allow = args.allow
  if (args.silent !== undefined) patch.silent = args.silent
  if (args.enabled !== undefined) patch.enabled = args.enabled

  if (Object.keys(patch).length === 0) {
    return { content: `Nothing to change on ${describeRoutine(existing)}.` }
  }

  const updated = await routines.update(id, patch)
  if (!updated) return { content: `No routine ${id}.`, isError: true }
  return { content: `Updated ${describeRoutine(updated)}.` }
}

async function handleRemove(args: RoutineArgs, routines: RoutineStore): Promise<ToolResult> {
  const id = args.id?.trim()
  if (!id) {
    return { content: 'Name the routine by its id — pass `action: "list"` to see them.', isError: true }
  }
  const existing = routines.list().find((routine) => routine.id === id)
  if (!existing) return { content: `No routine ${id}.`, isError: true }
  if (!(await routines.remove(id))) return { content: `No routine ${id}.`, isError: true }
  return { content: `Removed "${existing.name ?? existing.prompt}" (${id}).` }
}

/**
 * Where a new routine delivers. A person who says "every day at 8, send me that"
 * while talking to the bot on Telegram means that chat, so the session the
 * turn came from is the default — for the surfaces that can receive a message on
 * their own. The CLI cannot, so there the target has to be named.
 */
function resolveTarget(args: RoutineArgs, ctx: ToolContext): RoutineTarget | null {
  // Delivering nowhere is a choice, not a missing half: the runs are kept on the
  // Routines screen and no chat is named.
  if (args.gateway === 'none') return { gateway: 'none' }
  if (args.gateway && args.chatId) {
    return { gateway: args.gateway, chatId: args.chatId }
  }
  // Half a target is not one: guessing the other half is how a routine goes quiet.
  if (args.gateway || args.chatId) return null

  const origin = ctx.origin
  if (origin?.gateway === 'none') return { gateway: 'none' }
  if (origin && (ROUTINE_GATEWAYS as readonly string[]).includes(origin.gateway)) {
    return { gateway: origin.gateway as RoutineGateway, chatId: origin.chatId }
  }
  return null
}
