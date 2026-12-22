import { z } from 'zod'
import { errorMessage } from '../../util/errors.js'
import { COLOR_PALETTE_IDS } from '../color-palettes.js'
import {
  botEnvironmentPatchSchema,
  CREW_AVATAR_ACCESSORIES,
  CREW_AVATAR_EYES,
  CREW_AVATAR_SHAPES,
  type BotEnvironment,
  type BotEnvironmentPatch,
  type CrewBot,
} from '../crew.js'
import { prepareBotEnvironmentUpdate, validateBotEnvironmentAgainstOptions } from '../bot-environment.js'
import type { Tool } from './types.js'
import { listProviderModels, listProviders } from '../config/load.js'

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), includeArchived: z.boolean().optional() }),
  z.object({ action: z.literal('show'), id: z.string() }),
  z.object({
    action: z.literal('create'),
    name: z.string(),
    handle: z.string().optional(),
    instructions: z.string().optional(),
    environment: botEnvironmentPatchSchema.optional(),
  }),
  z.object({
    action: z.literal('update'),
    id: z.string(),
    name: z.string().optional(),
    handle: z.string().optional(),
    instructions: z.string().nullable().optional(),
    environment: botEnvironmentPatchSchema.nullable().optional(),
  }),
  z.object({ action: z.literal('rename'), id: z.string(), name: z.string() }),
  z.object({
    action: z.literal('avatar'),
    id: z.string(),
    shuffle: z.boolean().optional(),
    shape: z.enum(CREW_AVATAR_SHAPES).optional(),
    eyes: z.enum(CREW_AVATAR_EYES).optional(),
    accessory: z.enum(CREW_AVATAR_ACCESSORIES).optional(),
    palette: z.enum(COLOR_PALETTE_IDS).optional(),
  }),
  z.object({ action: z.literal('stop'), id: z.string() }),
  z.object({ action: z.literal('guide'), id: z.string(), text: z.string() }),
  z.object({ action: z.literal('keep'), id: z.string() }),
  z.object({ action: z.literal('remove'), id: z.string() }),
  z.object({ action: z.literal('providers') }),
  z.object({ action: z.literal('models'), provider: z.string() }),
])

function crewNeedsConfirmation(args: z.infer<typeof schema>): boolean {
  if (args.action === 'remove') return true
  if ((args.action === 'create' || args.action === 'update') && args.environment !== undefined) return true
  return false
}

function redactBotForModel(bot: CrewBot): CrewBot {
  const botRestricted = bot.environment?.memory === 'private' || bot.environment?.memory === 'off'
  const needsRedact =
    botRestricted ||
    bot.assignments.some((entry) => entry.memoryMode === 'private' || entry.memoryMode === 'off')
  if (!needsRedact) return bot
  return {
    ...bot,
    assignments: bot.assignments.map((entry) => {
      const restricted = botRestricted || entry.memoryMode === 'private' || entry.memoryMode === 'off'
      if (!restricted) return entry
      const { report: _report, guidance: _guidance, ...rest } = entry
      return {
        ...rest,
        mission: '[redacted private assignment]',
      }
    }),
  }
}

export const crewTool: Tool<z.infer<typeof schema>> = {
  name: 'crew',
  description: 'List active Crew bots (pass includeArchived: true to include archived one-off task bots) and their assignments, create a bot, inspect, update profile (name, handle, instructions, environment), rename, customize, keep an archived bot in Crew, or remove a bot, or guide or stop a running bot when asked. A bot environment configures provider, model, reasoningEffort, browserProfile, googleAccount, tools, mcpServers, skills, project, and memory (shared, private, off). Use list first to find a bot id, and task with a bot id to reuse an available bot. Setting or updating a bot environment or removing a bot asks for confirmation outside Unrestricted mode; removing cannot be undone. Before choosing a different provider or model, use providers and models to discover configured provider ids and their model ids; never invent one.',
  schema,
  internal: true,
  asksWhen: crewNeedsConfirmation,
  requiresConfirmation: crewNeedsConfirmation,
  async execute(args, ctx) {
    if (!ctx.crew) return { content: 'Crew is not available in this session.', isError: true }
    try {
      if (args.action === 'providers') return { content: JSON.stringify(listProviders()) }
      if (args.action === 'models') {
        if (!listProviders().some((provider) => provider.id === args.provider)) return { content: 'That provider is not configured. Use providers to list the available ids.', isError: true }
        return { content: JSON.stringify(await listProviderModels(args.provider)) }
      }
      if (args.action === 'list') {
        const bots = ctx.crew.list({ includeArchived: args.includeArchived }).map(redactBotForModel)
        return { content: bots.length ? JSON.stringify(bots) : args.includeArchived ? 'There are no Crew bots yet.' : 'There are no active Crew bots.' }
      }
      if (args.action === 'create') {
        let environment: BotEnvironment | undefined
        if (args.environment !== undefined) {
          const prepared = prepareBotEnvironmentUpdate(undefined, args.environment, ctx.crewEnvironmentOptions?.())
          if (!prepared.ok) return { content: prepared.error, isError: true }
          environment = prepared.value ?? undefined
        }
        return {
          content: JSON.stringify(
            redactBotForModel(
              await ctx.crew.create({
                name: args.name,
                handle: args.handle,
                instructions: args.instructions,
                ...(environment ? { environment } : {}),
              }),
            ),
          ),
        }
      }
      if (args.action === 'update') {
        if (args.name === undefined && args.handle === undefined && args.instructions === undefined && args.environment === undefined) {
          return { content: 'Pass at least one profile field to update (name, handle, instructions, environment).', isError: true }
        }
        let nextEnvironment: BotEnvironmentPatch | null | undefined
        if (args.environment !== undefined) {
          const existing = ctx.crew.get(args.id)
          if (!existing) return { content: 'No bot has that id.', isError: true }
          const prepared = prepareBotEnvironmentUpdate(existing.environment, args.environment, ctx.crewEnvironmentOptions?.())
          if (!prepared.ok) return { content: prepared.error, isError: true }
          nextEnvironment = args.environment === null || prepared.value === null ? null : args.environment
        }
        return {
          content: JSON.stringify(
            redactBotForModel(
              await ctx.crew.updateProfile(args.id, {
                name: args.name,
                handle: args.handle,
                instructions: args.instructions,
                ...(nextEnvironment !== undefined ? { environment: nextEnvironment } : {}),
              }),
            ),
          ),
        }
      }
      if (args.action === 'rename') return { content: JSON.stringify(redactBotForModel(await ctx.crew.rename(args.id, args.name))) }
      if (args.action === 'avatar') {
        const hasTraits = args.shape !== undefined || args.eyes !== undefined || args.accessory !== undefined || args.palette !== undefined
        if (!args.shuffle && !hasTraits) {
          return { content: 'Pass shuffle or at least one avatar trait (shape, eyes, accessory, palette).', isError: true }
        }
        const patch = args.shuffle
          ? 'shuffle'
          : { shape: args.shape, eyes: args.eyes, accessory: args.accessory, palette: args.palette }
        return { content: JSON.stringify(redactBotForModel(await ctx.crew.updateAvatar(args.id, patch))) }
      }
      if (args.action === 'stop') { await ctx.crew.stop(args.id); return { content: 'Stop requested.' } }
      if (args.action === 'guide') { await ctx.crew.guide(args.id, args.text); return { content: 'Guidance queued for the bot.' } }
      if (args.action === 'keep') {
        const bot = await ctx.crew.keep(args.id)
        return { content: JSON.stringify(redactBotForModel(bot)) }
      }
      if (args.action === 'remove') {
        if (!ctx.removeCrewBot) {
          return { content: 'Removing a bot is not supported in this runtime.', isError: true }
        }
        const { bot, retainedBrowserProfile } = await ctx.removeCrewBot(args.id)
        const profileNote = retainedBrowserProfile
          ? ` Browser profile "${retainedBrowserProfile}" was kept on disk.`
          : ''
        return { content: `Removed bot ${bot.name} (${bot.id}).${profileNote}` }
      }
      const bot = ctx.crew.get(args.id)
      if (!bot) return { content: 'No bot has that id.', isError: true }
      const safeBot = redactBotForModel(bot)
      const options = ctx.crewEnvironmentOptions?.()
      const warnings: string[] = []
      if (bot.environment && options) {
        const check = validateBotEnvironmentAgainstOptions(bot.environment, options)
        if (!check.ok) warnings.push(check.error)
      }
      return { content: JSON.stringify(warnings.length > 0 ? { ...safeBot, environmentWarnings: warnings } : safeBot) }
    } catch (error) {
      return { content: `Could not access Crew: ${errorMessage(error)}`, isError: true }
    }
  },
}
