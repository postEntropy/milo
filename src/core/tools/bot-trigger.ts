import { z } from 'zod'
import { errorMessage } from '../../util/errors.js'
import { validateTriggerForBot, validateTriggerSensorForBot } from '../bot-environment.js'
import { isGoogleAccountName } from '../google/accounts.js'
import { parseWhen, ROUTINE_GATEWAYS, type RoutineGateway, type RoutineTarget } from '../routines.js'
import {
  describeTriggerSource,
  toTriggerView,
  type NewTriggerSource,
  type TriggerSource,
} from '../triggers/index.js'
import type { Tool } from './types.js'

const schema = z.object({
  action: z.enum(['list', 'show', 'test', 'create', 'update', 'pause', 'resume', 'rotate_secret', 'remove']),
  id: z.string().optional().describe('The trigger id from list, like "calm-otter-7".'),
  botId: z.string().optional().describe('The Crew bot id from crew list or create.'),
  name: z.string().max(120).optional().describe('Short one-line trigger name, e.g. "New ML claims".'),
  sourceKind: z.enum(['mail', 'command', 'mcp', 'webhook', 'schedule']).optional().describe('How the trigger detects events.'),
  query: z.string().max(500).optional().describe('For mail: Gmail search query (same syntax as gmail_search).'),
  account: z.string().max(32).optional().describe('For mail: optional named Google account slug (omit to use the bot or default account).'),
  everyMinutes: z.number().finite().min(1).max(1440).optional().describe('For mail, command, or mcp: polling interval in minutes (1–1440, default 5).'),
  command: z.string().max(2000).optional().describe('For command: shell command printing empty stdout or JSON { "items": [{ "key": "...", "summary": "...", "payload": ... }] }.'),
  cwd: z.string().max(500).optional().describe('For command: optional working directory.'),
  timeoutMs: z.number().int().min(1000).max(120_000).optional().describe('For command: timeout in ms (1000–120000, default 30000).'),
  server: z.string().max(100).optional().describe('For mcp: configured server name in mcp.json.'),
  tool: z.string().max(120).optional().describe('For mcp: server tool name (must be listed in readOnly in mcp.json).'),
  args: z.record(z.string(), z.unknown()).optional().describe('For mcp: optional JSON arguments object passed to the tool.'),
  itemsPath: z.string().max(200).optional().describe('For mcp: optional dot-path to items array inside JSON output.'),
  keyField: z.string().max(200).optional().describe('For mcp: optional dot-path inside each item for deduplication key.'),
  summaryField: z.string().max(200).optional().describe('For mcp: optional dot-path inside each item for run summary.'),
  every: z.string().optional().describe('For schedule: recurring interval like "30m" or "2h".'),
  at: z.string().optional().describe('For schedule: local clock time like "08:00".'),
  days: z.array(z.string()).optional().describe('For schedule with at: weekdays like ["mon-fri"].'),
  dayOfMonth: z.array(z.string()).optional().describe('For schedule with at: month days like ["1","15"].'),
  month: z.array(z.string()).optional().describe('For schedule with at: months like ["dec"].'),
  keyPath: z.string().max(200).optional().describe('For webhook: dot-path inside JSON body for deduplication key.'),
  summaryPath: z.string().max(200).optional().describe('For webhook: dot-path inside JSON body for run summary.'),
  prompt: z.string().max(8000).optional().describe('Additional instructions for the bot when this trigger fires.'),
  mode: z.enum(['per-item', 'digest']).optional().describe('Run once per unseen event ("per-item", default) or batch unseen events ("digest").'),
  silent: z.boolean().optional().describe('Allow the bot to stay silent when an event needs no notification.'),
  gateway: z.enum(['telegram', 'discord', 'web', 'none']).optional().describe('Delivery target; defaults to the current chat when available, or "none".'),
  chatId: z.string().optional().describe('Target chat/channel id on the chosen gateway.'),
  allow: z.array(z.string()).optional().describe('Minimal standing tool grants for unattended bot runs. Never includes gmail_send.'),
  maxEventsPerTick: z.number().int().min(1).max(50).optional().describe('Maximum unseen events processed per poll cycle (1–50, default 10).'),
  enabled: z.boolean().optional().describe('Whether the trigger starts enabled (default true).'),
})

export type BotTriggerArgs = z.infer<typeof schema>

function resolveTarget(args: BotTriggerArgs, origin?: { gateway: string; chatId: string }): RoutineTarget | null {
  if (args.gateway === 'none') return { gateway: 'none' }
  if (args.gateway && args.chatId) return { gateway: args.gateway, chatId: args.chatId }
  if (args.gateway || args.chatId) return null
  if (origin && (ROUTINE_GATEWAYS as readonly string[]).includes(origin.gateway)) {
    return { gateway: origin.gateway as RoutineGateway, chatId: origin.chatId }
  }
  return { gateway: 'none' }
}

function buildSource(args: BotTriggerArgs): { ok: true; source: NewTriggerSource } | { ok: false; error: string } {
  if (!args.sourceKind) {
    return { ok: false, error: 'Specify sourceKind: mail, command, mcp, webhook, or schedule.' }
  }
  if (args.sourceKind === 'mail') {
    const query = args.query?.trim()
    if (!query) return { ok: false, error: 'A mail trigger requires a non-empty query.' }
    const account = args.account?.trim() || undefined
    if (account !== undefined && !isGoogleAccountName(account)) {
      return {
        ok: false,
        error: `Invalid Google account "${account}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").`,
      }
    }
    let everyMinutes = args.everyMinutes
    if (everyMinutes === undefined && args.every) {
      const parsed = parseWhen({ every: args.every })
      if (parsed?.kind === 'every') everyMinutes = parsed.minutes
    }
    everyMinutes ??= 5
    if (everyMinutes < 1 || everyMinutes > 1440) {
      return { ok: false, error: 'Mail polling interval must be between 1 and 1440 minutes.' }
    }
    return {
      ok: true,
      source: {
        kind: 'mail',
        query,
        everyMinutes,
        ...(account ? { account } : {}),
      },
    }
  }
  if (args.sourceKind === 'command') {
    const command = args.command?.trim()
    if (!command) return { ok: false, error: 'A command trigger requires a non-empty command.' }
    let everyMinutes = args.everyMinutes
    if (everyMinutes === undefined && args.every) {
      const parsed = parseWhen({ every: args.every })
      if (parsed?.kind === 'every') everyMinutes = parsed.minutes
    }
    everyMinutes ??= 5
    if (everyMinutes < 1 || everyMinutes > 1440) {
      return { ok: false, error: 'Command polling interval must be between 1 and 1440 minutes.' }
    }
    return {
      ok: true,
      source: {
        kind: 'command',
        command,
        ...(args.cwd?.trim() ? { cwd: args.cwd.trim() } : {}),
        everyMinutes,
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      },
    }
  }
  if (args.sourceKind === 'mcp') {
    const server = args.server?.trim()
    const tool = args.tool?.trim()
    if (!server || !tool) {
      return { ok: false, error: 'An MCP trigger requires non-empty server and tool names.' }
    }
    let everyMinutes = args.everyMinutes
    if (everyMinutes === undefined && args.every) {
      const parsed = parseWhen({ every: args.every })
      if (parsed?.kind === 'every') everyMinutes = parsed.minutes
    }
    everyMinutes ??= 5
    if (everyMinutes < 1 || everyMinutes > 1440) {
      return { ok: false, error: 'MCP polling interval must be between 1 and 1440 minutes.' }
    }
    return {
      ok: true,
      source: {
        kind: 'mcp',
        server,
        tool,
        ...(args.args && Object.keys(args.args).length > 0 ? { args: args.args } : {}),
        ...(args.itemsPath?.trim() ? { itemsPath: args.itemsPath.trim() } : {}),
        ...(args.keyField?.trim() ? { keyField: args.keyField.trim() } : {}),
        ...(args.summaryField?.trim() ? { summaryField: args.summaryField.trim() } : {}),
        everyMinutes,
      },
    }
  }
  if (args.sourceKind === 'schedule') {
    const when = parseWhen({
      every: args.every,
      at: args.at,
      days: args.days,
      dayOfMonth: args.dayOfMonth,
      month: args.month,
    })
    if (!when) {
      return { ok: false, error: 'Schedule triggers require a valid interval (every) or local time (at/days/dayOfMonth/month).' }
    }
    return { ok: true, source: { kind: 'schedule', when } }
  }
  return {
    ok: true,
    source: {
      kind: 'webhook',
      ...(args.keyPath?.trim() ? { keyPath: args.keyPath.trim() } : {}),
      ...(args.summaryPath?.trim() ? { summaryPath: args.summaryPath.trim() } : {}),
    },
  }
}

function hasSourceFields(args: BotTriggerArgs): boolean {
  return (
    args.sourceKind !== undefined ||
    args.query !== undefined ||
    args.account !== undefined ||
    args.command !== undefined ||
    args.server !== undefined ||
    args.tool !== undefined ||
    args.every !== undefined ||
    args.at !== undefined
  )
}

function needsTriggerConfirmation(rawArgs: unknown): boolean {
  if (!rawArgs || typeof rawArgs !== 'object') return false
  const record = rawArgs as Record<string, unknown>
  const action = typeof record.action === 'string' ? record.action : ''
  if (action === 'remove' || action === 'rotate_secret') return true
  if (action === 'test') return record.sourceKind === 'command' || record.__existingSourceKind === 'command'
  if (action === 'create') {
    const allow = Array.isArray(record.allow) ? record.allow : []
    return record.sourceKind === 'command' || allow.length > 0
  }
  if (action === 'update') {
    const allow = Array.isArray(record.allow) ? record.allow : []
    return (
      record.sourceKind === 'command' ||
      record.__existingSourceKind === 'command' ||
      allow.length > 0 ||
      (Array.isArray(record.__existingAllow) && record.__existingAllow.length > 0)
    )
  }
  if (action === 'resume') {
    return (
      record.__existingSourceKind === 'command' ||
      (Array.isArray(record.__existingAllow) && record.__existingAllow.length > 0)
    )
  }
  return false
}

function redactTriggerForModel(
  view: ReturnType<typeof toTriggerView>,
  botMemory?: string,
): ReturnType<typeof toTriggerView> {
  const botRestricted = botMemory === 'private' || botMemory === 'off'
  const needsRedact =
    botRestricted ||
    view.runs.some((run) => run.memoryMode === 'private' || run.memoryMode === 'off')
  if (!needsRedact) return view
  return {
    ...view,
    runs: view.runs.map((run) => {
      const restricted = botRestricted || run.memoryMode === 'private' || run.memoryMode === 'off'
      if (!restricted) return run
      const { report: _report, ...rest } = run
      return {
        ...rest,
        eventSummary: '[redacted private trigger run]',
      }
    }),
  }
}

export const botTriggerTool: Tool<BotTriggerArgs> = {
  name: 'bot_trigger',
  description:
    'Manage autonomous event triggers attached to Crew bots. Discover bots first with `crew list` (or create one with `crew create`). Prefer deterministic low-cost sources (`mail`, `command`, read-only `mcp`, `webhook`, `schedule`) and run `action: "test"` before arming `mail`, `command`, or `mcp` triggers so the user can see matching output first. `command` triggers must output empty stdout when idle or JSON `{ "items": [{ "key": "...", "summary": "...", "payload": ... }] }`; `mcp` triggers only run tools declared in `readOnly` in mcp.json. Give minimal unattended `allow` grants (never `gmail_send`). For `webhook`, share the returned `/api/hooks/<id>` endpoint and one-time secret cleanly.',
  schema,
  asksWhen: (args) => needsTriggerConfirmation(args),
  requiresConfirmation: (args) => needsTriggerConfirmation(args),
  async execute(args, ctx) {
    if (!ctx.triggers) {
      return { content: 'Bot triggers are not available in this session.', isError: true }
    }
    try {
      if (args.action === 'list') {
        const items = ctx.triggers
          .list(args.botId ? { botId: args.botId } : undefined)
          .map((trigger) => redactTriggerForModel(toTriggerView(trigger), ctx.crew?.get(trigger.botId)?.environment?.memory))
        return { content: items.length ? JSON.stringify(items) : 'No bot triggers yet.' }
      }

      if (args.action === 'test') {
        if (args.id && !args.sourceKind) {
          const existing = ctx.triggers.get(args.id)
          if (!existing) return { content: 'No trigger has that id.', isError: true }
          if (!ctx.testTriggerSource) {
            return { content: 'Testing trigger sources is not available in this session.', isError: true }
          }
          const bot = ctx.crew?.get(existing.botId)
          if (ctx.crew && !bot) {
            return { content: 'The Crew bot owning this trigger no longer exists.', isError: true }
          }
          const sensorCheck = validateTriggerSensorForBot(bot, existing.source as TriggerSource, {
            project: existing.project,
            resolveProjectPath: ctx.resolveProjectPath,
            resolveMcpToolName: ctx.resolveMcpToolName,
            resolveGoogleAccount: ctx.resolveGoogleAccount,
          })
          if (!sensorCheck.ok) {
            return { content: `Trigger test failed: ${sensorCheck.error}`, isError: true }
          }
          const testSource = existing.source.kind === 'command' && sensorCheck.value.cwd
            ? { ...existing.source, cwd: sensorCheck.value.cwd }
            : (existing.source as TriggerSource)
          const outcome = await ctx.testTriggerSource(testSource, {
            cwd: sensorCheck.value.cwd ?? ctx.cwd,
            account: sensorCheck.value.googleAccount,
            signal: ctx.signal,
            maxEvents: 5,
          })
          return outcome.ok
            ? { content: JSON.stringify({ ok: true, count: outcome.events.length, events: outcome.events }) }
            : { content: `Trigger test failed: ${outcome.error}`, isError: true }
        }
        const built = buildSource(args)
        if (!built.ok) return { content: built.error, isError: true }
        if (!ctx.testTriggerSource) {
          return { content: 'Testing trigger sources is not available in this session.', isError: true }
        }
        const bot = args.botId?.trim() ? ctx.crew?.get(args.botId.trim()) : undefined
        if (args.botId?.trim() && ctx.crew && !bot) {
          return { content: 'No Crew bot has that id. Use crew list or create first.', isError: true }
        }
        let testCwd = ctx.cwd
        let testAccount: string | undefined
        let testSource: NewTriggerSource = built.source
        if (bot || built.source.kind === 'command' || built.source.kind === 'mail') {
          const sensorCheck = validateTriggerSensorForBot(bot, built.source, {
            project: ctx.projectId,
            resolveProjectPath: ctx.resolveProjectPath,
            resolveMcpToolName: ctx.resolveMcpToolName,
            resolveGoogleAccount: ctx.resolveGoogleAccount,
          })
          if (!sensorCheck.ok) {
            return { content: `Trigger test failed: ${sensorCheck.error}`, isError: true }
          }
          testAccount = sensorCheck.value.googleAccount
          if (sensorCheck.value.cwd) {
            testCwd = sensorCheck.value.cwd
            if (built.source.kind === 'command') {
              testSource = { ...built.source, cwd: sensorCheck.value.cwd }
            }
          }
        }
        const outcome = await ctx.testTriggerSource(testSource, {
          cwd: testCwd,
          account: testAccount,
          signal: ctx.signal,
          maxEvents: 5,
        })
        return outcome.ok
          ? { content: JSON.stringify({ ok: true, count: outcome.events.length, events: outcome.events }) }
          : { content: `Trigger test failed: ${outcome.error}`, isError: true }
      }

      if (args.action === 'create') {
        if (!args.botId?.trim()) return { content: 'Provide a Crew botId from crew list.', isError: true }
        if (!args.name?.trim()) return { content: 'Provide a short trigger name.', isError: true }
        if (/[\r\n]/.test(args.name)) return { content: 'Trigger name must fit on one line.', isError: true }
        const bot = ctx.crew?.get(args.botId.trim())
        if (ctx.crew && !bot) {
          return { content: 'No Crew bot has that id. Use crew list or create first.', isError: true }
        }
        if (args.allow?.includes('gmail_send')) {
          return { content: 'Sending mail needs approval for each message and cannot be granted to unattended triggers.', isError: true }
        }
        const unknown = ctx.availableTools ? (args.allow ?? []).filter((name) => !ctx.availableTools!.includes(name)) : []
        if (unknown.length > 0) {
          return { content: `Unknown tools: ${unknown.join(', ')}. Available tools: ${ctx.availableTools!.join(', ')}.`, isError: true }
        }
        const built = buildSource(args)
        if (!built.ok) return { content: built.error, isError: true }
        const botCheck = validateTriggerForBot(
          bot,
          { source: built.source, allow: args.allow ?? [], project: ctx.projectId },
          { resolveProjectPath: ctx.resolveProjectPath, resolveMcpToolName: ctx.resolveMcpToolName, resolveGoogleAccount: ctx.resolveGoogleAccount },
        )
        if (!botCheck.ok) {
          return { content: botCheck.error, isError: true }
        }
        const excludedByBot = ctx.findExcludedBotTools ? ctx.findExcludedBotTools(args.botId.trim(), args.allow ?? []) : []
        if (excludedByBot.length > 0) {
          return {
            content: `Bot "${bot?.name ?? args.botId.trim()}" excludes requested allow tools: ${excludedByBot.join(', ')}. Update the bot's environment or remove them from allow.`,
            isError: true,
          }
        }
        const destination = resolveTarget(args, ctx.origin)
        if (!destination) {
          return { content: 'Provide gateway and chatId together, or use gateway "none".', isError: true }
        }
        const created = await ctx.triggers.create({
          botId: args.botId.trim(),
          name: args.name,
          source: built.source,
          prompt: args.prompt,
          mode: args.mode,
          silent: args.silent,
          target: destination,
          allow: args.allow ?? [],
          project: ctx.projectId,
          maxEventsPerTick: args.maxEventsPerTick,
          enabled: args.enabled,
        })
        const view = toTriggerView(created.trigger)
        const lines = [
          `Created trigger "${view.name}" (${view.id}) for ${bot ? `${bot.name} (${bot.id})` : view.botId}.`,
          `Source: ${describeTriggerSource(view.source, view.id)}`,
          `Destination: ${view.targetLabel}`,
          `Allowed tools: ${view.allow.length ? view.allow.join(', ') : 'none'}`,
        ]
        if (created.webhookSecret) {
          lines.push(
            `Webhook URL path: /api/hooks/${view.id}`,
            `Webhook secret (shown once): ${created.webhookSecret}`,
            'Send POST requests with Authorization: Bearer <secret> or X-Milo-Hook-Secret: <secret>.',
          )
        }
        return { content: lines.join('\n') }
      }

      if (!args.id?.trim()) return { content: 'Provide the trigger id from list.', isError: true }
      const id = args.id.trim()

      if (args.action === 'show') {
        const trigger = ctx.triggers.get(id)
        return trigger
          ? { content: JSON.stringify(redactTriggerForModel(toTriggerView(trigger), ctx.crew?.get(trigger.botId)?.environment?.memory)) }
          : { content: 'No trigger has that id.', isError: true }
      }

      if (args.action === 'pause' || args.action === 'resume') {
        if (args.action === 'resume') {
          const existing = ctx.triggers.get(id)
          if (existing) {
            const bot = ctx.crew?.get(existing.botId)
            if (ctx.crew && !bot) {
              return { content: `Cannot resume trigger "${existing.name}": The Crew bot owning this trigger no longer exists.`, isError: true }
            }
            const botCheck = validateTriggerForBot(
              bot,
              { source: existing.source as TriggerSource, allow: existing.allow, project: existing.project },
              { resolveProjectPath: ctx.resolveProjectPath, resolveMcpToolName: ctx.resolveMcpToolName, resolveGoogleAccount: ctx.resolveGoogleAccount },
            )
            if (!botCheck.ok) {
              return { content: `Cannot resume trigger "${existing.name}": ${botCheck.error}`, isError: true }
            }
            if (ctx.findExcludedBotTools && existing.allow.length > 0) {
              const excludedByBot = ctx.findExcludedBotTools(existing.botId, existing.allow)
              if (excludedByBot.length > 0) {
                return {
                  content: `Cannot resume trigger "${existing.name}": bot "${bot?.name ?? existing.botId}" excludes granted tools: ${excludedByBot.join(', ')}. Update the trigger's allow list or the bot's environment first.`,
                  isError: true,
                }
              }
            }
          }
        }
        const updated = await ctx.triggers.setEnabled(id, args.action === 'resume')
        return {
          content: `${args.action === 'resume' ? 'Resumed' : 'Paused'} trigger "${updated.name}" (${updated.id}).`,
        }
      }

      if (args.action === 'rotate_secret') {
        const rotated = await ctx.triggers.rotateWebhookSecret(id)
        return {
          content: [
            `Rotated webhook secret for "${rotated.trigger.name}" (${rotated.trigger.id}).`,
            `Webhook URL path: /api/hooks/${rotated.trigger.id}`,
            `New webhook secret (shown once): ${rotated.webhookSecret}`,
          ].join('\n'),
        }
      }

      if (args.action === 'remove') {
        const removed = await ctx.triggers.remove(id)
        return { content: `Removed trigger "${removed.name}" (${removed.id}).` }
      }

      if (args.allow?.includes('gmail_send')) {
        return { content: 'Sending mail needs approval for each message and cannot be granted to unattended triggers.', isError: true }
      }
      const unknown = ctx.availableTools ? (args.allow ?? []).filter((name) => !ctx.availableTools!.includes(name)) : []
      if (unknown.length > 0) {
        return { content: `Unknown tools: ${unknown.join(', ')}. Available tools: ${ctx.availableTools!.join(', ')}.`, isError: true }
      }
      const existing = ctx.triggers.get(id)
      let nextSource: NewTriggerSource | undefined
      if (hasSourceFields(args)) {
        if (args.sourceKind === undefined && args.account !== undefined && existing?.source.kind === 'mail' && args.query === undefined && args.command === undefined && args.server === undefined && args.tool === undefined && args.every === undefined && args.at === undefined) {
          const account = args.account.trim()
          if (account && !isGoogleAccountName(account)) {
            return {
              content: `Invalid Google account "${account}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default" or reserved names).`,
              isError: true,
            }
          }
          nextSource = {
            kind: 'mail',
            query: existing.source.query,
            everyMinutes: args.everyMinutes ?? existing.source.everyMinutes,
            ...(account ? { account } : {}),
          }
        } else {
          const built = buildSource(args)
          if (!built.ok) return { content: built.error, isError: true }
          nextSource = built.source
        }
      }
      if (existing) {
        const bot = ctx.crew?.get(existing.botId)
        if (ctx.crew && !bot) {
          return { content: 'The Crew bot owning this trigger no longer exists.', isError: true }
        }
        const nextAllow = args.allow ?? existing.allow
        const sourceToCheck = (nextSource ?? existing.source) as TriggerSource | NewTriggerSource
        if (args.allow !== undefined || nextSource !== undefined || args.enabled === true) {
          const botCheck = validateTriggerForBot(
            bot,
            { source: sourceToCheck, allow: nextAllow, project: existing.project },
            { resolveProjectPath: ctx.resolveProjectPath, resolveMcpToolName: ctx.resolveMcpToolName, resolveGoogleAccount: ctx.resolveGoogleAccount },
          )
          if (!botCheck.ok) {
            return { content: botCheck.error, isError: true }
          }
          if (ctx.findExcludedBotTools && nextAllow.length > 0) {
            const excludedByBot = ctx.findExcludedBotTools(existing.botId, nextAllow)
            if (excludedByBot.length > 0) {
              return {
                content: `Bot "${bot?.name ?? existing.botId}" excludes requested allow tools: ${excludedByBot.join(', ')}. Update the bot's environment or remove them from allow.`,
                isError: true,
              }
            }
          }
        }
      }
      let nextTarget: RoutineTarget | undefined
      if (args.gateway !== undefined || args.chatId !== undefined) {
        const resolved = resolveTarget(args, ctx.origin)
        if (!resolved) return { content: 'Provide gateway and chatId together, or use gateway "none".', isError: true }
        nextTarget = resolved
      }
      const updated = await ctx.triggers.update(id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(nextSource !== undefined ? { source: nextSource } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.silent !== undefined ? { silent: args.silent } : {}),
        ...(nextTarget !== undefined ? { target: nextTarget } : {}),
        ...(args.allow !== undefined ? { allow: args.allow } : {}),
        ...(args.maxEventsPerTick !== undefined ? { maxEventsPerTick: args.maxEventsPerTick } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      })
      const view = toTriggerView(updated.trigger)
      const lines = [`Updated trigger "${view.name}" (${view.id}): ${view.status}.`]
      if (updated.webhookSecret) {
        lines.push(`Webhook secret (shown once): ${updated.webhookSecret}`)
      }
      return { content: lines.join('\n') }
    } catch (error) {
      return { content: `Could not manage bot triggers: ${errorMessage(error)}`, isError: true }
    }
  },
}
