import { validateTriggerForBot, validateTriggerSensorForBot } from '../../../core/bot-environment.js'
import { isGoogleAccountName } from '../../../core/google/accounts.js'
import type { AgentRuntime } from '../../../core/runtime.js'
import { parseWhen, ROUTINE_GATEWAYS, type RoutineGateway, type RoutineTarget } from '../../../core/routines.js'
import { GRANTABLE_ROUTINE_TOOLS, unknownGrantableTools } from '../../../core/tools/index.js'
import { toTriggerView, type NewTriggerSource, type TriggerSource } from '../../../core/triggers/index.js'
import { isExternalTool } from '../../tool-line.js'
import { optionalText } from './input.js'

export class WebTriggerSettings {
  constructor(
    private readonly runtime: AgentRuntime,
    private readonly cwd: string,
  ) {}

  listTriggers(body: Record<string, unknown>): unknown {
    const store = this.requireTriggers()
    const botId = optionalText(body.botId)
    return store.list(botId ? { botId } : undefined).map(toTriggerView)
  }

  async createTrigger(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const botId = optionalText(body.botId)
    if (!botId) throw new Error('Choose a Crew bot for this trigger.')
    if (this.runtime.crew && !this.runtime.crew.get(botId)) {
      throw new Error('No bot has that id.')
    }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) throw new Error('Enter a trigger name.')
    if (/[\r\n]/.test(name)) throw new Error('Trigger name must fit on one line.')

    const source = parseSource(body)
    const allow = parseAllow(body.allow)
    const target = parseTarget(body.target)
    const prompt = optionalText(body.prompt)
    const mode = parseMode(body.mode)
    const silent = typeof body.silent === 'boolean' ? body.silent : undefined
    const maxEventsPerTick = parseMaxEvents(body.maxEventsPerTick)
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : true
    const project = optionalText(body.project)
    const bot = this.runtime.crew?.get(botId)
    const botCheck = validateTriggerForBot(
      bot,
      { source, allow, project },
      {
        registry: this.runtime.registry,
        resolveProjectPath: (id) => this.runtime.resolveProjectPath(id),
        googleEnabled: this.runtime.googleEnabled,
        resolveGoogleAccount: (name) => this.runtime.resolveGoogleAccount(name),
      },
    )
    if (!botCheck.ok) throw new Error(botCheck.error)

    const created = await store.create({
      botId,
      name,
      source,
      ...(prompt ? { prompt } : {}),
      ...(mode ? { mode } : {}),
      ...(silent !== undefined ? { silent } : {}),
      target,
      allow,
      ...(project ? { project } : {}),
      ...(maxEventsPerTick !== undefined ? { maxEventsPerTick } : {}),
      enabled,
    })

    return {
      trigger: toTriggerView(created.trigger),
      ...(created.webhookSecret ? { webhookSecret: created.webhookSecret } : {}),
    }
  }

  async updateTrigger(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const id = optionalText(body.id)
    if (!id) throw new Error('Enter a trigger id.')

    const name = body.name === undefined ? undefined : String(body.name)
    if (name !== undefined && (!name.trim() || /[\r\n]/.test(name))) {
      throw new Error('Trigger name must fit on one line.')
    }
    const existing = store.get(id)
    const hasSource = body.sourceKind !== undefined
    let source: NewTriggerSource | undefined
    if (hasSource) {
      source = parseSource(body)
    } else if (body.account !== undefined) {
      if (!existing || existing.source.kind !== 'mail') {
        throw new Error('Google account can only be updated on a mail trigger.')
      }
      const rawAccount = body.account === null ? '' : typeof body.account === 'string' ? body.account.trim() : undefined
      if (rawAccount === undefined) {
        throw new Error('Google account must be a string or null.')
      }
      if (rawAccount && !isGoogleAccountName(rawAccount)) {
        throw new Error(`Invalid Google account "${rawAccount}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default" or reserved names).`)
      }
      source = {
        kind: 'mail',
        query: existing.source.query,
        everyMinutes: existing.source.everyMinutes,
        ...(rawAccount ? { account: rawAccount } : {}),
      }
    }
    const allow = body.allow === undefined ? undefined : parseAllow(body.allow)
    const target = body.target === undefined ? undefined : parseTarget(body.target)
    const prompt = body.prompt === null ? null : typeof body.prompt === 'string' ? body.prompt : undefined
    const mode = body.mode === undefined ? undefined : parseMode(body.mode)
    const silent = body.silent === undefined ? undefined : Boolean(body.silent)
    const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled)
    const maxEventsPerTick = body.maxEventsPerTick === null
      ? null
      : body.maxEventsPerTick === undefined
        ? undefined
        : parseMaxEvents(body.maxEventsPerTick)

    if (existing) {
      const bot = this.runtime.crew?.get(existing.botId)
      if (this.runtime.crew && !bot) {
        throw new Error('The Crew bot owning this trigger no longer exists.')
      }
      const nextSource = source ?? (existing.source as TriggerSource)
      const nextAllow = allow ?? existing.allow
      if (source !== undefined || allow !== undefined || enabled === true) {
        const botCheck = validateTriggerForBot(
          bot,
          { source: nextSource, allow: nextAllow, project: existing.project },
          {
            registry: this.runtime.registry,
            resolveProjectPath: (projectId) => this.runtime.resolveProjectPath(projectId),
            googleEnabled: this.runtime.googleEnabled,
            resolveGoogleAccount: (name) => this.runtime.resolveGoogleAccount(name),
          },
        )
        if (!botCheck.ok) throw new Error(botCheck.error)
      }
    }

    const updated = await store.update(id, {
      ...(name !== undefined ? { name } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(silent !== undefined ? { silent } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(allow !== undefined ? { allow } : {}),
      ...(maxEventsPerTick !== undefined ? { maxEventsPerTick } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    })
    return {
      trigger: toTriggerView(updated.trigger),
      ...(updated.webhookSecret ? { webhookSecret: updated.webhookSecret } : {}),
    }
  }

  async controlTrigger(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const id = optionalText(body.id)
    if (!id || (body.action !== 'pause' && body.action !== 'resume')) {
      throw new Error('Provide a trigger id and choose pause or resume.')
    }
    if (body.action === 'resume') {
      const existing = store.get(id)
      if (existing) {
        const bot = this.runtime.crew?.get(existing.botId)
        if (this.runtime.crew && !bot) {
          throw new Error('The Crew bot owning this trigger no longer exists.')
        }
        const botCheck = validateTriggerForBot(
          bot,
          { source: existing.source as TriggerSource, allow: existing.allow, project: existing.project },
          {
            registry: this.runtime.registry,
            resolveProjectPath: (projectId) => this.runtime.resolveProjectPath(projectId),
            googleEnabled: this.runtime.googleEnabled,
            resolveGoogleAccount: (name) => this.runtime.resolveGoogleAccount(name),
          },
        )
        if (!botCheck.ok) throw new Error(botCheck.error)
      }
    }
    const updated = await store.setEnabled(id, body.action === 'resume')
    return toTriggerView(updated)
  }

  async testTrigger(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const id = optionalText(body.id)
    if (id && body.sourceKind === undefined) {
      const existing = store.get(id)
      if (!existing) throw new Error('No trigger has that id.')
      const bot = this.runtime.crew?.get(existing.botId)
      if (this.runtime.crew && !bot) {
        throw new Error('The Crew bot owning this trigger no longer exists.')
      }
      const sensorCheck = validateTriggerSensorForBot(bot, existing.source as TriggerSource, {
        project: existing.project,
        resolveProjectPath: (projectId) => this.runtime.resolveProjectPath(projectId),
        registry: this.runtime.registry,
        googleEnabled: this.runtime.googleEnabled,
        resolveGoogleAccount: (name) => this.runtime.resolveGoogleAccount(name),
      })
      if (!sensorCheck.ok) throw new Error(sensorCheck.error)
      const testSource = existing.source.kind === 'command' && sensorCheck.value.cwd
        ? { ...existing.source, cwd: sensorCheck.value.cwd }
        : (existing.source as TriggerSource)
      return this.runtime.testTriggerSource(testSource, {
        cwd: sensorCheck.value.cwd ?? this.cwd,
        account: sensorCheck.value.googleAccount,
        maxEvents: 5,
      })
    }
    const source = parseSource(body)
    const botId = optionalText(body.botId)
    const bot = botId ? this.runtime.crew?.get(botId) : undefined
    if (botId && this.runtime.crew && !bot) {
      throw new Error('No bot has that id.')
    }
    const project = optionalText(body.project)
    let testCwd = this.cwd
    let testAccount: string | undefined
    let testSource: NewTriggerSource = source
    if (bot || source.kind === 'command' || source.kind === 'mail') {
      const sensorCheck = validateTriggerSensorForBot(bot, source, {
        project,
        resolveProjectPath: (projectId) => this.runtime.resolveProjectPath(projectId),
        registry: this.runtime.registry,
        googleEnabled: this.runtime.googleEnabled,
        resolveGoogleAccount: (name) => this.runtime.resolveGoogleAccount(name),
      })
      if (!sensorCheck.ok) throw new Error(sensorCheck.error)
      testAccount = sensorCheck.value.googleAccount
      if (sensorCheck.value.cwd) {
        testCwd = sensorCheck.value.cwd
        if (source.kind === 'command') {
          testSource = { ...source, cwd: sensorCheck.value.cwd }
        }
      }
    }
    return this.runtime.testTriggerSource(testSource, {
      cwd: testCwd,
      account: testAccount,
      maxEvents: 5,
    })
  }

  async fireTrigger(body: Record<string, unknown>): Promise<unknown> {
    this.requireTriggers()
    const id = optionalText(body.id)
    if (!id) throw new Error('Enter a trigger id.')
    const outcome = await this.runtime.fireTriggerNow(id)
    if (!outcome.ok) throw new Error(outcome.error)
    return outcome
  }

  async rotateSecret(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const id = optionalText(body.id)
    if (!id) throw new Error('Enter a trigger id.')
    const rotated = await store.rotateWebhookSecret(id)
    return {
      trigger: toTriggerView(rotated.trigger),
      webhookSecret: rotated.webhookSecret,
    }
  }

  async removeTrigger(body: Record<string, unknown>): Promise<unknown> {
    const store = this.requireTriggers()
    const id = optionalText(body.id)
    if (!id) throw new Error('Enter a trigger id.')
    await store.remove(id)
    return { removed: true }
  }

  private requireTriggers() {
    if (!this.runtime.triggers) throw new Error('Bot triggers are not available.')
    return this.runtime.triggers
  }
}

function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('Expected a list of strings.')
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

function parseAllow(value: unknown): string[] {
  const allow = stringList(value) ?? []
  if (allow.includes('gmail_send')) {
    throw new Error('Sending mail needs approval for each message and cannot be granted to unattended triggers.')
  }
  const unknown = unknownGrantableTools(allow).filter((name) => !isExternalTool(name))
  if (unknown.length > 0) {
    throw new Error(`Not a tool I know: ${unknown.join(', ')}. Valid tools: ${[...GRANTABLE_ROUTINE_TOOLS].sort().join(', ')}.`)
  }
  return allow
}

function parseTarget(value: unknown): RoutineTarget {
  if (value === undefined) return { gateway: 'none' }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid destination.')
  const record = value as Record<string, unknown>
  if (record.gateway === 'none') return { gateway: 'none' }
  const gateway = String(record.gateway ?? '')
  if (!(ROUTINE_GATEWAYS as readonly string[]).includes(gateway)) {
    throw new Error(`Destination must be ${ROUTINE_GATEWAYS.join(', ')}, or none.`)
  }
  const chatId = optionalText(record.chatId)
  if (!chatId) throw new Error('Destination needs a chat id.')
  return { gateway: gateway as RoutineGateway, chatId }
}

function parseMode(value: unknown): 'per-item' | 'digest' | undefined {
  if (value === undefined) return undefined
  if (value !== 'per-item' && value !== 'digest') throw new Error('Mode must be per-item or digest.')
  return value
}

function parseMaxEvents(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error('Max events per tick must be a whole number between 1 and 50.')
  }
  return value
}

function parseEveryMinutes(body: Record<string, unknown>): number {
  if (typeof body.everyMinutes === 'number' && Number.isFinite(body.everyMinutes)) {
    if (body.everyMinutes < 1 || body.everyMinutes > 1440) {
      throw new Error('Polling interval must be between 1 and 1440 minutes.')
    }
    return body.everyMinutes
  }
  const everyText = optionalText(body.every)
  if (everyText) {
    const parsed = parseWhen({ every: everyText })
    if (parsed?.kind === 'every' && parsed.minutes >= 1 && parsed.minutes <= 1440) {
      return parsed.minutes
    }
  }
  return 5
}

function parseSource(body: Record<string, unknown>): NewTriggerSource {
  const kind = optionalText(body.sourceKind)
  if (kind === 'mail') {
    const query = optionalText(body.query)
    if (!query) throw new Error('Enter a Gmail search query.')
    const account = optionalText(body.account)
    if (account !== undefined && !isGoogleAccountName(account)) {
      throw new Error(`Invalid Google account "${account}". Use 1–32 lowercase letters, digits or hyphens, starting with a letter (not "default").`)
    }
    return { kind: 'mail', query, everyMinutes: parseEveryMinutes(body), ...(account ? { account } : {}) }
  }
  if (kind === 'command') {
    const command = optionalText(body.command)
    if (!command) throw new Error('Enter a command to run.')
    const cwd = optionalText(body.cwd)
    const timeoutMs = typeof body.timeoutMs === 'number' && Number.isInteger(body.timeoutMs)
      ? body.timeoutMs
      : undefined
    if (timeoutMs !== undefined && (timeoutMs < 1000 || timeoutMs > 120_000)) {
      throw new Error('Command timeout must be between 1000 and 120000 ms.')
    }
    return {
      kind: 'command',
      command,
      ...(cwd ? { cwd } : {}),
      everyMinutes: parseEveryMinutes(body),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }
  }
  if (kind === 'mcp') {
    const server = optionalText(body.server)
    const tool = optionalText(body.tool)
    if (!server || !tool) throw new Error('Enter an MCP server and read-only tool name.')
    let args: Record<string, unknown> | undefined
    if (typeof body.args === 'string' && body.args.trim()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(body.args)
      } catch {
        throw new Error('MCP tool arguments must be valid JSON.')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('MCP tool arguments must be a JSON object.')
      }
      args = parsed as Record<string, unknown>
    } else if (body.args && typeof body.args === 'object' && !Array.isArray(body.args)) {
      args = body.args as Record<string, unknown>
    }
    const itemsPath = optionalText(body.itemsPath)
    const keyField = optionalText(body.keyField)
    const summaryField = optionalText(body.summaryField)
    return {
      kind: 'mcp',
      server,
      tool,
      ...(args && Object.keys(args).length > 0 ? { args } : {}),
      ...(itemsPath ? { itemsPath } : {}),
      ...(keyField ? { keyField } : {}),
      ...(summaryField ? { summaryField } : {}),
      everyMinutes: parseEveryMinutes(body),
    }
  }
  if (kind === 'schedule') {
    const when = parseWhen({
      every: optionalText(body.every),
      at: optionalText(body.at),
      days: stringList(body.days),
      dayOfMonth: stringList(body.dayOfMonth),
      month: stringList(body.month),
    })
    if (!when) throw new Error('Choose a valid interval or local clock time.')
    return { kind: 'schedule', when }
  }
  if (kind === 'webhook') {
    const keyPath = optionalText(body.keyPath)
    const summaryPath = optionalText(body.summaryPath)
    return {
      kind: 'webhook',
      ...(keyPath ? { keyPath } : {}),
      ...(summaryPath ? { summaryPath } : {}),
    }
  }
  throw new Error('Choose a trigger source: mail, command, mcp, webhook, or schedule.')
}
