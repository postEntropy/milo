import {
  addProviderKeyAccount,
  listAllProviderAccounts,
  listProviderAccounts,
  removeProviderAccount,
  switchProviderAccount,
  type ProviderAccountSummary,
} from '../core/providers/accounts.js'
import { askOnTty } from '../util/terminal.js'

const USAGE = `milo accounts — manage provider accounts

Usage:
  milo accounts list [provider]                 List saved accounts (all providers or one)
  milo accounts add <provider> <label> [key]    Add an API-key account (prompts if key omitted)
  milo accounts use <provider> <account>        Switch active account for any provider
  milo accounts remove <provider> [account]     Remove an account (default: active)

Flags:
  --key <api-key>   API key for \`add\`
  --no-activate     Keep the current active account when adding
`

const VALID_SUBCOMMANDS = 'list, add, use, switch, remove, help'
const VALID_FLAGS = new Set(['--key', '--no-activate', '--help', '-h'])

function formatAccountLine(account: ProviderAccountSummary): string {
  const marker = account.active ? '*' : ' '
  const detail = account.detail ? ` (${account.detail})` : ''
  const tag = account.active ? ' [active]' : ''
  return `  ${marker} ${account.label} [${account.id}]${detail}${tag}`
}

function parseAccountArgs(argv: string[]): {
  sub: string
  positional: string[]
  keyFlag?: string
  noActivate: boolean
  help: boolean
  error?: string
} {
  const [, ...rest] = argv
  const positional: string[] = []
  let keyFlag: string | undefined
  let noActivate = false
  let help = false

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!
    if (token === '--help' || token === '-h') {
      help = true
      continue
    }
    if (token === '--no-activate') {
      noActivate = true
      continue
    }
    if (token === '--key') {
      const value = rest[i + 1]
      if (!value || value.startsWith('-')) {
        return { sub: '', positional, noActivate, help, error: 'Missing value for "--key".' }
      }
      keyFlag = value
      i += 1
      continue
    }
    if (token.startsWith('--key=')) {
      keyFlag = token.slice('--key='.length)
      continue
    }
    if (token.startsWith('-')) {
      return {
        sub: '',
        positional,
        noActivate,
        help,
        error: `Unknown option "${token}". Valid options: ${[...VALID_FLAGS].join(', ')}.`,
      }
    }
    positional.push(token)
  }

  const [sub = 'list', ...args] = positional
  return { sub, positional: args, keyFlag, noActivate, help }
}

export async function runAccounts(argv: string[]): Promise<number> {
  const parsed = parseAccountArgs(argv)
  if (parsed.error) {
    console.error(parsed.error)
    return 1
  }
  if (parsed.help || parsed.sub === 'help') {
    console.log(USAGE)
    return 0
  }

  switch (parsed.sub) {
    case 'list':
      return listAccounts(parsed.positional[0])
    case 'add':
      return addAccount(parsed.positional[0], parsed.positional[1], parsed.keyFlag ?? parsed.positional[2], !parsed.noActivate)
    case 'use':
    case 'switch':
      return switchAccount(parsed.positional[0], parsed.positional[1])
    case 'remove':
      return removeAccount(parsed.positional[0], parsed.positional[1])
    default:
      console.error(`Unknown subcommand "${parsed.sub}". Valid subcommands: ${VALID_SUBCOMMANDS}.`)
      return 1
  }
}

function listAccounts(providerId?: string): number {
  if (providerId) {
    const accounts = listProviderAccounts(providerId)
    if (accounts.length === 0) {
      console.log(`No saved accounts for "${providerId}".`)
      return 0
    }
    console.log(`${providerId} accounts:`)
    for (const account of accounts) {
      console.log(formatAccountLine(account))
    }
    return 0
  }

  const all = listAllProviderAccounts()
  const providers = Object.keys(all).sort()
  if (providers.length === 0) {
    console.log('No saved provider accounts.')
    return 0
  }
  for (const id of providers) {
    console.log(`${id}:`)
    for (const account of all[id]!) {
      console.log(formatAccountLine(account))
    }
  }
  return 0
}

async function addAccount(
  providerId?: string,
  label?: string,
  inlineKey?: string,
  activate = true,
): Promise<number> {
  if (!providerId || !label) {
    console.error('Usage: milo accounts add <provider> <label> [api-key]')
    return 1
  }
  let apiKey = inlineKey?.trim() ?? ''
  if (!apiKey) {
    if (!process.stdin.isTTY) {
      console.error('Provide an API key with --key <api-key> or as the third argument.')
      return 1
    }
    apiKey = (await askOnTty(`API key for ${providerId} (${label}): `)).trim()
  }
  const res = addProviderKeyAccount(providerId, { label, apiKey, activate })
  if (!res.ok) {
    console.error(res.error)
    return 1
  }
  const activeNote = res.account.active ? ' and set as active' : ''
  console.log(`Added account "${res.account.label}" [${res.account.id}] for ${providerId}${activeNote}.`)
  return 0
}

function switchAccount(providerId?: string, target?: string): number {
  if (!providerId) {
    console.error('Usage: milo accounts use <provider> <account>')
    return 1
  }
  const res = switchProviderAccount(providerId, target ?? '')
  if (!res.ok) {
    console.error(res.error)
    return 1
  }
  console.log(`Active ${providerId} account is now ${res.account.label} [${res.account.id}].`)
  return 0
}

function removeAccount(providerId?: string, target?: string): number {
  if (!providerId) {
    console.error('Usage: milo accounts remove <provider> [account]')
    return 1
  }
  const res = removeProviderAccount(providerId, target)
  if (!res.ok) {
    console.error(res.error)
    return 1
  }
  console.log(`Removed account "${res.removedId}" from ${providerId}.`)
  const active = res.accounts.find((item) => item.active)
  if (active) {
    console.log(`Active ${providerId} account is now ${active.label} [${active.id}].`)
  }
  return 0
}
