import { existsSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { createProvider } from '../src/core/providers/create.js'
import {
  REASONING_EFFORTS,
  type Provider,
  type ReasoningEffort,
} from '../src/core/providers/types.js'

export interface EvalCliOptions {
  list: boolean
  repeats: number
  timeoutMs: number
  caseId?: string
  category?: string
  effort?: ReasoningEffort
  out?: string
  against?: { providerId: string; model?: string }
}

const VALID_FLAGS =
  '--list, --against <provider[:model]>, --effort <low|medium|high>, --case <id>, --category <name>, --repeats <n>, --timeout <ms>, --out <new-file.jsonl>'

/** Parse shared benchmark CLI flags, rejecting unknown flags or categories explicitly. */
export function parseEvalCliArgs(args: string[], validCategories: readonly string[]): EvalCliOptions {
  const options: EvalCliOptions = {
    list: false,
    repeats: 1,
    timeoutMs: 60_000,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--list') {
      options.list = true
      continue
    }
    if (
      arg !== '--against' &&
      arg !== '--effort' &&
      arg !== '--case' &&
      arg !== '--category' &&
      arg !== '--repeats' &&
      arg !== '--timeout' &&
      arg !== '--out'
    ) {
      throw new Error(`Unknown argument ${arg}. Valid arguments: ${VALID_FLAGS}`)
    }
    const value = args[++index]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`)
    if (arg === '--against') {
      const at = value.indexOf(':')
      options.against =
        at === -1 ? { providerId: value } : { providerId: value.slice(0, at), model: value.slice(at + 1) }
    } else if (arg === '--effort') {
      if (!REASONING_EFFORTS.includes(value as ReasoningEffort)) {
        throw new Error(`Unknown effort ${value}. Valid efforts: ${REASONING_EFFORTS.join(', ')}`)
      }
      options.effort = value as ReasoningEffort
    } else if (arg === '--case') {
      options.caseId = value
    } else if (arg === '--category') {
      if (!validCategories.includes(value)) {
        throw new Error(`Unknown category ${value}. Valid categories: ${validCategories.join(', ')}`)
      }
      options.category = value
    } else if (arg === '--repeats') {
      options.repeats = Number(value)
    } else if (arg === '--timeout') {
      options.timeoutMs = Number(value)
    } else {
      options.out = value
    }
  }
  if (!Number.isInteger(options.repeats) || options.repeats < 1) {
    throw new Error('--repeats must be a positive integer')
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('--timeout must be a positive number of milliseconds')
  }
  return options
}

/** Resolve the configured or `--against` provider and model, exiting loudly if unavailable. */
export async function resolveEvalProvider(
  against?: { providerId: string; model?: string },
): Promise<{ provider: Provider; providerId: string; model: string }> {
  const { loadConfig, readAuth, resolveProvider } = await import('../src/core/config/load.js')
  const { findPreset } = await import('../src/core/config/presets.js')

  const loaded = loadConfig()
  if (!loaded) {
    console.error('\nNo configuration found — run `milo setup` first.')
    process.exit(1)
  }

  let providerInit = loaded.provider
  let model = loaded.model
  if (against) {
    const resolved = resolveProvider(loaded.config, readAuth(), against.providerId)
    if (!resolved) {
      console.error(
        '\n`%s` is not a configured provider. Configured: %s.',
        against.providerId,
        Object.keys(loaded.config.providers).join(', ') || 'none',
      )
      process.exit(1)
    }
    providerInit = resolved
    const resolvedModel =
      against.model ??
      (against.providerId === loaded.config.provider
        ? loaded.model
        : findPreset(against.providerId)?.models[0])
    if (!resolvedModel) {
      console.error('\n`%s` has no default model: specify `--against %s:<model>`.', providerInit.id, providerInit.id)
      process.exit(1)
    }
    model = resolvedModel
  }

  return { provider: createProvider(providerInit, model), providerId: providerInit.id, model }
}

/** Create a new private JSONL output file if `--out` was requested, refusing to overwrite existing files. */
export function prepareEvalReportFile(outPath?: string): void {
  if (!outPath) return
  if (existsSync(outPath)) throw new Error(`Refusing to replace existing report: ${outPath}`)
  writeFileSync(outPath, '', { flag: 'wx', mode: 0o600 })
}
