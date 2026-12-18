import {
  beginChatGptBrowserLogin,
  beginChatGptDeviceLogin,
  chatGptPlanName,
  chatGptStatus,
  enableChatGptProvider,
  forgetChatGptAccount,
  importCodexLogin,
  switchChatGptAccount,
  type ChatGptAccountSummary,
} from '../core/chatgpt/auth.js'
import { errorMessage } from '../util/errors.js'
import { openBrowser } from '../util/terminal.js'

const USAGE = `milo chatgpt — sign in with a ChatGPT (Codex) subscription

Usage:
  milo chatgpt login             Sign in in a browser
  milo chatgpt login --device    Sign in on another device, with a one-time code
  milo chatgpt login --new       Add another account (or start a fresh sign-in)
  milo chatgpt status            Show signed-in accounts
  milo chatgpt use <account>     Switch active account by email or account id
  milo chatgpt logout [account]  Forget one account (default: active) or --all

Flags:
  --device   Use the one-time-code flow (for a headless or remote machine)
  --new      Start a fresh sign-in instead of importing a Codex login
  --all      Sign out of every ChatGPT account (with logout)
`

/**
 * `milo chatgpt` — the sign-in the ChatGPT preset is gated on. The same grant
 * is also written to Codex's own file, so one sign-in serves both tools.
 */
export async function runChatGpt(argv: string[]): Promise<number> {
  // `cli.ts` hands over the whole command line, as it does to every resource
  // command; the bare word is this command's own name, not a subcommand.
  const args = argv[0] === 'chatgpt' ? argv.slice(1) : argv
  const [sub, ...rest] = args
  const device = rest.includes('--device')
  const fresh = rest.includes('--new')
  const all = rest.includes('--all')
  const positional = rest.filter((arg) => !arg.startsWith('-'))

  switch (sub ?? 'status') {
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE)
      return 0
    case 'login':
      return login({ device, fresh })
    case 'status':
      return status()
    case 'use':
    case 'switch':
      return switchAccount(positional[0])
    case 'logout':
      return logout(positional[0], all)
    default:
      console.error(USAGE)
      return 1
  }
}

async function login(options: { device: boolean; fresh: boolean }): Promise<number> {
  const current = chatGptStatus()
  if (current.signedIn && !options.fresh) {
    console.log(`Already signed in as ${who(current)}.`)
    console.log('Use `milo chatgpt login --new` to sign in with another account.')
    return 0
  }

  if (!options.fresh) {
    try {
      const imported = await importCodexLogin()
      if (imported) {
        enableChatGptProvider()
        console.log(`Imported the Codex login: ${who(imported)}.`)
        return 0
      }
    } catch (error) {
      console.log(`A Codex login was found but could not be used (${errorMessage(error)}); signing in again.`)
    }
  }

  try {
    if (options.device) {
      const pending = await beginChatGptDeviceLogin()
      console.log('Open this link and sign in to ChatGPT:')
      console.log(`  ${pending.verificationUrl}`)
      console.log('')
      console.log('Enter this one-time code:')
      console.log(`  ${pending.userCode}`)
      console.log('')
      console.log('Waiting for sign-in…')
      const account = await pending.wait
      enableChatGptProvider()
      console.log(`Signed in as ${who(account)}.`)
      return 0
    }

    const pending = await beginChatGptBrowserLogin()
    console.log('Open this link and sign in to ChatGPT:')
    console.log(`  ${pending.url}`)
    console.log('')
    openBrowser(pending.url)
    console.log('Waiting for sign-in…')
    const account = await pending.wait
    enableChatGptProvider()
    console.log(`Signed in as ${who(account)}.`)
    return 0
  } catch (error) {
    console.error(errorMessage(error))
    return 1
  }
}

function status(): number {
  const current = chatGptStatus()
  if (!current.signedIn) {
    console.log('Not signed in. Run `milo chatgpt login`.')
    if (current.codexLogin) console.log('A Codex login was found; `milo chatgpt login` imports it.')
    return 0
  }
  enableChatGptProvider()
  if (current.accounts.length <= 1) {
    console.log(`Signed in as ${who(current)}.`)
  } else {
    console.log('Signed-in ChatGPT accounts:')
    for (const account of current.accounts) {
      const marker = account.active ? '*' : ' '
      const tag = account.active ? ' (active)' : ''
      console.log(`  ${marker} ${who(account)} [${shortId(account.accountId, current.accounts)}]${tag}`)
    }
  }
  if (current.expiresAt) {
    console.log(`The access token is renewed automatically; the next one expires ${new Date(current.expiresAt).toLocaleString()}.`)
  }
  return 0
}

function switchAccount(target?: string): number {
  const current = chatGptStatus()
  if (!current.signedIn || current.accounts.length === 0) {
    console.error('No ChatGPT accounts are signed in. Run `milo chatgpt login`.')
    return 1
  }
  if (!target) {
    console.error(`Choose an account to switch to. Signed-in accounts: ${formatAccountChoices(current.accounts)}.`)
    return 1
  }
  const resolved = resolveAccountTarget(target, current.accounts)
  if (!resolved.ok) {
    console.error(resolved.error)
    return 1
  }
  const switched = switchChatGptAccount(resolved.account.accountId)
  if (!switched.ok) {
    console.error(switched.error)
    return 1
  }
  enableChatGptProvider()
  console.log(`Active ChatGPT account is now ${who(switched.account)}.`)
  return 0
}

function logout(target: string | undefined, all: boolean): number {
  const current = chatGptStatus()
  if (!current.signedIn || current.accounts.length === 0) {
    console.log('Not signed in.')
    return 0
  }
  if (all) {
    const { removed } = forgetChatGptAccount(undefined, { all: true })
    console.log(
      `Signed out of ${removed.length} ChatGPT account${removed.length === 1 ? '' : 's'}. Codex keeps its own login.`,
    )
    return 0
  }
  let targetId: string | undefined
  if (target) {
    const resolved = resolveAccountTarget(target, current.accounts)
    if (!resolved.ok) {
      console.error(resolved.error)
      return 1
    }
    targetId = resolved.account.accountId
  }
  const { removed, active } = forgetChatGptAccount(targetId)
  if (removed.length === 0) {
    console.log('Not signed in.')
    return 0
  }
  console.log(`Signed out of ${who(removed[0]!)}. Codex keeps its own login.`)
  if (active) {
    console.log(`Active ChatGPT account is now ${who(active)}.`)
  }
  return 0
}

function resolveAccountTarget(
  target: string,
  accounts: ChatGptAccountSummary[],
): { ok: true; account: ChatGptAccountSummary } | { ok: false; error: string } {
  const query = target.trim()
  const byId = accounts.find((entry) => entry.accountId === query)
  if (byId) return { ok: true, account: byId }

  const lower = query.toLowerCase()
  const byEmail = accounts.filter((entry) => entry.email?.toLowerCase() === lower)
  if (byEmail.length === 1) return { ok: true, account: byEmail[0]! }
  if (byEmail.length > 1) {
    const ids = byEmail.map((entry) => `${who(entry)} [${entry.accountId}]`).join(', ')
    return { ok: false, error: `Multiple accounts match "${target}": ${ids}. Pass the account id.` }
  }

  const byPrefix = accounts.filter((entry) => entry.accountId.toLowerCase().startsWith(lower))
  if (byPrefix.length === 1) return { ok: true, account: byPrefix[0]! }
  if (byPrefix.length > 1) {
    const ids = byPrefix.map((entry) => `${who(entry)} [${entry.accountId}]`).join(', ')
    return { ok: false, error: `Multiple accounts match "${target}": ${ids}. Pass the full account id.` }
  }

  const byShortId = accounts.filter((entry) => shortId(entry.accountId, accounts).toLowerCase() === lower)
  if (byShortId.length === 1) return { ok: true, account: byShortId[0]! }

  return {
    ok: false,
    error: `Unknown ChatGPT account "${target}". Signed-in accounts: ${formatAccountChoices(accounts)}.`,
  }
}

function formatAccountChoices(accounts: ChatGptAccountSummary[]): string {
  return accounts.map((entry) => `${who(entry)} [${shortId(entry.accountId, accounts)}]`).join(', ')
}

function shortId(accountId: string, accounts?: readonly ChatGptAccountSummary[]): string {
  const prefix = accountId.slice(0, 8)
  const colon = accountId.indexOf(':')
  if (colon < 0) return prefix
  const collides = accounts?.some((entry) => entry.accountId !== accountId && entry.accountId.slice(0, 8) === prefix)
  if (!collides) return prefix
  const suffix = accountId.slice(colon + 1)
  return `${prefix}:${suffix.slice(0, 12)}`
}

function who(account: { email?: string; planType?: string }): string {
  const email = account.email ?? 'this account'
  const plan = chatGptPlanName(account.planType)
  return plan ? `${email} (ChatGPT ${plan})` : email
}
