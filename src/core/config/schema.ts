import { z } from 'zod'
import { logWarn } from '../../util/log.js'
import { REASONING_EFFORTS, DEFAULT_REASONING_EFFORT } from '../providers/types.js'
import { isGoogleAccountName } from '../google/accounts.js'
import { GoogleAccessSchema } from '../google/tiers.js'
import {
  COLOR_PALETTE_IDS,
  DEFAULT_COLOR_PALETTE,
  DEFAULT_PALETTE_STATE,
  type ColorPaletteId,
  type PaletteState,
} from '../color-palettes.js'

export const WireSchema = z.enum(['openai', 'anthropic', 'responses', 'auto'])
export type WireInput = z.infer<typeof WireSchema>

/**
 * The sign-in a provider uses instead of an API key. `chatgpt` is the Codex
 * subscription: the tokens come from the same OAuth app the Codex CLI uses and
 * are refreshed from `auth.chatgpt`.
 */
export const ProviderOAuthSchema = z.enum(['chatgpt'])
export type ProviderOAuth = z.infer<typeof ProviderOAuthSchema>

export const ProviderEntrySchema = z.object({
  name: z.string().optional(),
  baseURL: z.string(),
  wire: WireSchema.optional(),
  nativePdf: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  keyless: z.boolean().optional(),
  keyEnv: z.string().optional(),
  /** A provider reached with a sign-in rather than a pasted key. */
  oauth: ProviderOAuthSchema.optional(),
})
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>

/** Where a vector can come from: a model on this machine, or one on theirs. */
export const EMBED_PROVIDERS = ['ollama', 'openrouter'] as const
export type EmbedProvider = (typeof EMBED_PROVIDERS)[number]

/**
 * The local default: multilingual and 593 MB, against bge-m3's 1.08 GB for a
 * little more quality. Recall by meaning is worth a small model; the heavier one
 * is a config edit away.
 */
export const DEFAULT_LOCAL_EMBED_MODEL = 'embeddinggemma'

/** The hosted default on OpenRouter. */
export const DEFAULT_CLOUD_EMBED_MODEL = 'nvidia/nemotron-3.5-embed-8b:free'

export const OLLAMA_URL = 'http://127.0.0.1:11434'
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1'

export const MemorySchema = z.object({
  /** How many notes a question is answered from. Absent means Milo's default. */
  recallLimit: z.number().int().positive().optional(),
  /**
   * Whether a finished turn is read for facts worth keeping. On by default: it
   * is what makes memory work without being asked, and it costs one model call
   * per turn, off the answer.
   */
  derive: z.boolean().default(true),
  /**
   * Whether the store is swept on the way in: the notes that are not facts, and
   * the duplicates among them, are dropped at startup. On by default — the junk
   * an extraction leaves behind should not have to be pruned by hand. Nothing is
   * dropped for its age.
   */
  prune: z.boolean().default(true),
  /**
   * Recall by meaning. Absent means words only — the default, because it needs
   * an engine somewhere and nothing else in Milo does. `milo setup` → Memory
   * offers both ways: a model fetched onto this machine, or a keyed one that
   * runs on the provider's.
   */
  embedding: z
    .object({
      provider: z.enum(EMBED_PROVIDERS).default('ollama'),
      /** Absent means whichever model is the default for that provider. */
      model: z.string().optional(),
      url: z.string().optional(),
    })
    .transform((embedding) =>
      embedding.provider === 'openrouter' && embedding.model === 'nvidia/nemotron-3-embed-1b:free'
        ? { ...embedding, model: DEFAULT_CLOUD_EMBED_MODEL }
        : embedding,
    )
    .optional(),
})
export type MemoryConfig = z.infer<typeof MemorySchema>

/**
 * A config that says nothing about memory at all: what a first run writes, and
 * what a file predating the setting loads as. Derived from the schema so the
 * defaults are declared in exactly one place.
 */
export const DEFAULT_MEMORY: MemoryConfig = MemorySchema.parse({})

/**
 * The decision model a review is asked of, and how to reach it. Same shape as
 * `memory.embedding`: a provider, a url, a model. `commandcode` rides on the chat
 * provider (the hosted `typesafe/jev`); `openai` is the Decisions API, a hosted
 * classifier of its own; `openrouter` is the same TypeSafe wire reached through
 * OpenRouter; `ollaya` and `custom` are a TypeSafe-compatible endpoint of their
 * own, so the classifier no longer has to live where the chat does.
 */
export const CLASSIFIER_BACKENDS = [
  'commandcode',
  'openai',
  'openrouter',
  'ollaya',
  'custom',
] as const
export type ClassifierBackend = (typeof CLASSIFIER_BACKENDS)[number]

/** The local decision-model daemon (Ollaya), TypeSafe-compatible on this base. */
export const OLLAYA_URL = 'http://127.0.0.1:11435/v1'
/** The recommended local model when there is a GPU; `laya` is the CPU one. */
export const OLLAYA_DEFAULT_MODEL = 'winnow:e4b'

/** OpenAI's Decisions API, a hosted classifier on the OpenAI wire. */
export const OPENAI_DECISIONS_URL = 'https://api.openai.com/v1'
/** The only model the Decisions API serves today. */
export const OPENAI_DECISIONS_MODEL = 'gpt-6-luna'

/** OpenRouter serves decision models over the same `/v1/systemone` wire. */
export const OPENROUTER_DECISIONS_MODEL = 'typesafe/jev-latest'

export const ClassifierSchema = z.object({
  /** Where the decision model lives. `commandcode` rides on the chat provider. */
  backend: z.enum(CLASSIFIER_BACKENDS).default('commandcode'),
  /** The model to ask. Absent, each backend's own default. */
  model: z.string().optional(),
  /** An endpoint of your own, overriding the backend's default base URL. */
  url: z.string().optional(),
  /** Which env var holds the key. Absent, OPENAI_API_KEY on the `openai` backend. */
  keyEnv: z.string().optional(),
  /** Abort the review after this long, then fail closed to asking. */
  timeoutMs: z.number().int().positive().optional(),
})
export type ClassifierConfig = z.infer<typeof ClassifierSchema>

export const DEFAULT_CLASSIFIER: ClassifierConfig = { backend: 'commandcode' }

export const GatewaySchema = z.object({
  enabled: z.boolean().default(false),
  /**
   * User/chat ids allowed to talk to the bot. An empty list means anyone can
   * (the default); a non-empty list fails closed for everyone else.
   */
  allowlist: z.array(z.string()).default([]),
})
export type GatewayConfig = z.infer<typeof GatewaySchema>

export const PermissionsSchema = z.object({
  mode: z.enum(['ask', 'auto', 'yolo']).default('ask'),
  allow: z.array(z.string()).default([]),
  deny: z.array(z.string()).default([]),
  /** In `auto` mode, allow when P(dangerous) is below this. */
  jevThreshold: z.number().min(0).max(1).default(0.35),
  /** Abort the review after this long (then fail closed to asking). */
  jevTimeoutMs: z.number().int().positive().default(1500),
})
export type PermissionsConfig = z.infer<typeof PermissionsSchema>

export const DEFAULT_PERMISSIONS: PermissionsConfig = {
  mode: 'ask',
  allow: [],
  deny: [],
  jevThreshold: 0.35,
  jevTimeoutMs: 1500,
}

export const SearchSchema = z.object({
  provider: z.enum(['tavily', 'exa', 'parallel']),
  keyEnv: z.string().optional(),
})
export type SearchConfig = z.infer<typeof SearchSchema>

export const SessionsSchema = z.object({
  /**
   * Compact once the request passes this share of the model's context window.
   * The window is looked up from public model metadata; a flat token ceiling is
   * meaningless without it — the same 12000 is a third of a small window and 1%
   * of a large one, and the second case compacts on every turn for nothing.
   */
  compactAt: z.number().gt(0).max(0.95).default(0.7),
  /** The model's window in tokens, for when the lookup is wrong or knows nothing. */
  contextWindow: z.number().int().positive().optional(),
  /** The ceiling used when the model's window is unknown. */
  maxInputTokens: z.number().int().positive().default(12000),
  /** Turns kept verbatim when compacting; the older ones get summarized. */
  keepTurns: z.number().int().positive().default(8),
  compaction: z.boolean().default(true),
  /**
   * How many sessions are kept on disk. Every run leaves one behind, so without
   * this the directory grows a file per run; the oldest beyond this are pruned at
   * startup, and one currently bound to a scope is never touched. `0` keeps every
   * one, the same way `history.windowDays` says "keep the lot" — pruning only ever
   * trims these working files, never the log that recall reads, so refusing to
   * prune costs disk and nothing else.
   */
  maxSessions: z.number().int().nonnegative().default(50),
  /**
   * Name each session from its own first turn, in one short model call after that
   * turn lands. On by default: `calm-otter-7` with nothing else beside it is a
   * session nobody finds again. Nothing waits on the call — the reply is already
   * on screen — and a session the person named is never renamed over.
   */
  generateTitles: z.boolean().default(true),
  /** The model that writes those names. Absent, the session's own chat model is used. */
  titleModel: z.string().optional(),
})
export type SessionsConfig = z.infer<typeof SessionsSchema>

export const DEFAULT_SESSIONS: SessionsConfig = {
  compactAt: 0.7,
  maxInputTokens: 12000,
  keepTurns: 8,
  compaction: true,
  maxSessions: 50,
  generateTitles: true,
}

/**
 * The history log under `~/.milo/history`: one JSONL file per day, the record of
 * every turn that survives its session. Milo never trims it on its own — the log
 * is the honest shape for a record — so `milo history` reports what it costs and
 * `milo history trim` is the deliberate way to make it smaller.
 */
export const HistorySchema = z.object({
  /**
   * How far back recall reads the log. The index holds a window rather than a
   * cap: a window bounds the store while still reaching further back than the
   * 2,000-row cap it replaced, and older days are dropped rather than refused.
   * `0` keeps every day.
   */
  windowDays: z.number().int().nonnegative().default(365),
})
export type HistoryConfig = z.infer<typeof HistorySchema>

export const DEFAULT_HISTORY: HistoryConfig = { windowDays: 365 }

/**
 * The execution log under `~/.milo/traces.jsonl`: one append-only JSONL file,
 * a line per model or embedding request, classifier request, tool call, turn and verification, each with
 * how long it took and how it ended. Requests and tool calls include their full
 * inputs and outputs. On by default; disabling it stops recording new events.
 */
export const TracesSchema = z.object({
  /** false turns the execution log off; nothing else in Milo changes. */
  enabled: z.boolean().default(true),
})
export type TracesConfig = z.infer<typeof TracesSchema>

export const DEFAULT_TRACES: TracesConfig = { enabled: true }

/**
 * How a surface draws the model's reasoning: `expanded` opens the thought under
 * the question it belongs to, `collapsed` keeps it folded there, one click away.
 * The model reasons either way, and the thought is kept — this is display only.
 * Deliberately not a "level": how much thinking happens (and costs) is
 * `reasoningEffort`, a different question from how much of it is shown, and one
 * word for both is how the two get confused.
 */
export const ThinkingDisplaySchema = z.enum(['expanded', 'collapsed'])
export type ThinkingDisplay = z.infer<typeof ThinkingDisplaySchema>

/**
 * The setting has been a boolean, a three-value level and an on/off switch, and a
 * config on disk may still say `true`, `false`, `brief`, `full`, `on` or `off`.
 * Refusing one would fail the whole file and take every other setting with it, so
 * the old forms are translated: a setting that showed the reasoning is `expanded`,
 * and one that hid it is `collapsed` — the reading a value from a surface that had
 * no way to open a folded thought keeps.
 */
const ThinkingDisplayValue = z
  .union([z.boolean(), z.enum(['expanded', 'collapsed', 'on', 'off', 'brief', 'full'])])
  .transform((value): ThinkingDisplay => (value === false || value === 'off' || value === 'collapsed' ? 'collapsed' : 'expanded'))

export const DisplaySchema = z.object({
  /**
   * How much of each tool call the surfaces show: the whole call with its
   * arguments, just the tool name, or no tool lines at all. A failure is always
   * shown — hiding that it went wrong is worse than the noise.
   */
  tools: z.enum(['full', 'name', 'off']).default('full'),
  thinking: ThinkingDisplayValue.default('expanded'),
  /**
   * Whether an answer may be drawn rather than described: the model is taught the
   * catalog and writes the tree inside the answer, and a surface that can draw one
   * shows it there. Unset means off, like every other optional capability — it is
   * experimental, and it costs the teaching in the prompt of every turn it draws.
   */
  genui: z.boolean().optional(),
})
export type DisplayConfig = z.infer<typeof DisplaySchema>

export const DEFAULT_DISPLAY: DisplayConfig = { tools: 'full', thinking: 'expanded' }

export const ColorPaletteSchema = z.enum(COLOR_PALETTE_IDS)
export type { ColorPaletteId, PaletteState }

export const PaletteConfigSchema = z.object({
  sync: z.boolean().default(false),
  palette: ColorPaletteSchema.default(DEFAULT_COLOR_PALETTE),
})
export type PaletteConfig = z.infer<typeof PaletteConfigSchema>

export const DEFAULT_PALETTE: PaletteConfig = DEFAULT_PALETTE_STATE

export const BrowserEngineSchema = z.enum(['chromium', 'blood'])
export type BrowserEngine = z.infer<typeof BrowserEngineSchema>

/**
 * The browser Milo drives. Off until it is turned on, like every other optional
 * capability — and off also means the tools are not registered at all, so the
 * model never sees three tools it has no browser for.
 */
export const BrowserSchema = z.object({
  enabled: z.boolean().default(false),
  /** Which browser engine to run: `chromium` (default) or `blood` (experimental headless-only). */
  engine: BrowserEngineSchema.default('chromium'),
  /** An explicit binary; otherwise `MILO_BROWSER_CHROME`, then the usual places. */
  chromePath: z.string().nullable().default(null),
  headless: z.boolean().default(true),
  /**
   * Which profile the browser runs on. Left unset, Milo keeps its own under
   * `~/.milo/browser/profile/`. Point it at a copy of a real profile to reach
   * logged-in accounts — never at the browser's default directory, which Chrome
   * refuses to open for debugging without saying so.
   */
  profileDir: z.string().nullable().default(null),
  /**
   * Attach to a browser that is already running instead of starting one of our
   * own. Opt-in, because it means asking the person to enable remote debugging
   * in the browser they are actually using.
   */
  cdpUrl: z.string().nullable().default(null),
  /** How many page snapshots stay in the transcript; older ones become a line. */
  keepSnapshots: z.number().int().nonnegative().default(2),
})
export type BrowserConfig = z.infer<typeof BrowserSchema>

export const DEFAULT_BROWSER: BrowserConfig = {
  enabled: false,
  engine: 'chromium',
  chromePath: null,
  headless: true,
  profileDir: null,
  cdpUrl: null,
  keepSnapshots: 2,
}

/**
 * Native desktop Computer Use. Off until explicitly enabled, so the four desktop
 * tools stay out of the catalog when unused.
 */
export const ComputerSchema = z.object({
  enabled: z.boolean().default(false),
  /** Optional faster/lighter model id used by `computer_run` inner loops. */
  fastModel: z.string().optional(),
})
export type ComputerConfig = z.infer<typeof ComputerSchema>

export const DEFAULT_COMPUTER: ComputerConfig = {
  enabled: false,
}

/**
 * The web UI: the browser chat `milo serve` starts beside the bots. On by
 * default, because a surface nobody can start is not really a surface; turn it
 * off here or with `milo serve --no-web` and the daemon serves the bots alone.
 *
 * `host` is where it binds. Leaving it on loopback is the point — anything else
 * is reachable from the network, and the token in the URL is then the only thing
 * between a stranger and the install.
 */
export const WebSchema = z.object({
  enabled: z.boolean().default(true),
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(7717),
})
export type WebConfig = z.infer<typeof WebSchema>

export const DEFAULT_WEB: WebConfig = { enabled: true, host: '127.0.0.1', port: 7717 }

/**
 * Google — Gmail and Drive. Off unless asked for, like every optional capability,
 * and there are no keys here: the app identity and the grant are credentials and
 * live in `auth.json` with the other secrets.
 *
 * `enabled` says the capability is wanted, not that it is connected. A wanted but
 * unconnected Google still registers its tools, which answer with the one thing
 * left to do (`milo google connect`) — an absent tool would be a silence.
 */
export const GoogleSchema = z.object({ enabled: z.boolean().default(false) })
export type GoogleConfig = z.infer<typeof GoogleSchema>
export const DEFAULT_GOOGLE: GoogleConfig = { enabled: false }

/** Optional model ids for image and document tasks, plus Groq's transcription model. */
export const MediaModelsSchema = z.object({
  vision: z.string().optional(),
  audio: z.string().default('whisper-large-v3-turbo'),
  document: z.string().optional(),
})
export type MediaModelsConfig = z.infer<typeof MediaModelsSchema>

/**
 * The grant Milo holds: the OAuth app it is, and the access it was given.
 *
 * `email` and `connectedAt` are notes for the person — `milo google status` says
 * who is connected without spending a call to find out.
 *
 * `access` is the level chosen when connecting; it is what every write checks
 * against. Absent means a grant made before the choice existed, whose scopes were
 * read-only — so it reads as `none`. That is a migration rule, not a default for
 * a new connection: the connect flow always picks a level and always stores it.
 */
export const GoogleAccountSchema = z.object({
  clientId: z.string(),
  clientSecret: z.string(),
  refreshToken: z.string().optional(),
  email: z.string().optional(),
  connectedAt: z.string().optional(),
  access: GoogleAccessSchema.optional(),
})
export type GoogleAccount = z.infer<typeof GoogleAccountSchema>

/**
 * Background jobs: what `shell_command` may leave running behind the conversation.
 * Shell can always background, so this is the cap and not an on/off switch — the
 * number of jobs that may run at once before `shell_command background` is refused.
 */
export const JobsSchema = z.object({
  max: z.number().int().positive().default(8),
})
export type JobsConfig = z.infer<typeof JobsSchema>

export const DEFAULT_JOBS: JobsConfig = { max: 8 }

/**
 * How `shell_command` is contained. `workspace` runs every command in `bwrap`:
 * the project's folder writable, the home and host state hidden, system runtime
 * files read only, and the network off. Linux only, and off by default — a switch
 * measured before it becomes the way everyone runs.
 */
export const SandboxSchema = z.enum(['off', 'workspace'])
export type SandboxMode = z.infer<typeof SandboxSchema>

/**
 * The checks a turn that wrote runs before it is over: the project's own test,
 * typecheck and lint commands, discovered rather than asked for. Off unless it
 * is turned on — a command run after every writing turn is a real change in how
 * a conversation behaves, and this one is the person's to make.
 */
export const VerificationSchema = z.object({
  enabled: z.boolean().default(false),
  /** How long one check may run before it is killed. */
  timeoutMs: z.number().int().positive().default(120_000),
})
export type VerificationConfig = z.infer<typeof VerificationSchema>
export const DEFAULT_VERIFICATION: VerificationConfig = { enabled: false, timeoutMs: 120_000 }

/**
 * What the person knows about one model that no catalog said: how much it holds,
 * how much it answers with, what it reads, whether it thinks, and where it folds.
 * Every field optional — a config that overrides one thing leaves the rest to the
 * catalogs.
 */
export const ModelProfileSchema = z.object({
  context: z.number().int().positive().optional(),
  maxOutput: z.number().int().positive().optional(),
  vision: z.boolean().optional(),
  document: z.boolean().optional(),
  audio: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  /** The share of the window at which this model folds; `sessions.compactAt` otherwise. */
  compactionAt: z.number().gt(0).max(0.95).optional(),
})
export type ModelProfileConfig = z.infer<typeof ModelProfileSchema>

export const ConfigSchema = z.object({
  provider: z.string(),
  model: z.string(),
  providers: z.record(z.string(), ProviderEntrySchema),
  /**
   * Per-model facts, keyed by model id. They outrank the provider's catalog and the
   * public one — the last word on a model, written by the person who runs it.
   */
  models: z.record(z.string(), ModelProfileSchema).default({}),
  memory: MemorySchema.default(DEFAULT_MEMORY),
  sessions: SessionsSchema.default(DEFAULT_SESSIONS),
  history: HistorySchema.default(DEFAULT_HISTORY),
  traces: TracesSchema.default(DEFAULT_TRACES),
  display: DisplaySchema.default(DEFAULT_DISPLAY),
  palette: PaletteConfigSchema.default(DEFAULT_PALETTE),
  gateways: z.record(z.string(), GatewaySchema).default({}),
  web: WebSchema.default(DEFAULT_WEB),
  permissions: PermissionsSchema.default(DEFAULT_PERMISSIONS),
  classifier: ClassifierSchema.default(DEFAULT_CLASSIFIER),
  browser: BrowserSchema.default(DEFAULT_BROWSER),
  computer: ComputerSchema.default(DEFAULT_COMPUTER),
  google: GoogleSchema.default(DEFAULT_GOOGLE),
  jobs: JobsSchema.default(DEFAULT_JOBS),
  /** How `shell_command` is contained. `workspace` uses `bwrap`; off by default. */
  sandbox: SandboxSchema.default('off'),
  /** The project's own checks after a turn that wrote. Off by default. */
  verification: VerificationSchema.default(DEFAULT_VERIFICATION),
  media: MediaModelsSchema.optional(),
  search: SearchSchema.optional(),
  systemPrompt: z.string().optional(),
  maxSteps: z.number().int().positive().optional(),
  /**
   * Output token ceiling per request. Left unset, each wire uses its own
   * default — 4096 on the Anthropic one, which is low enough to cut a long
   * answer or a `write_file` of a big file in half. Set it to whatever the
   * model actually supports.
   */
  maxTokens: z.number().int().positive().optional(),
  /**
   * How hard the model thinks before answering. Defaults to `medium`, so every
   * request carries an explicit effort instead of leaving the choice to whatever
   * each provider and model makes of an absent field. On the OpenAI wire it is
   * `reasoning_effort`; on the Anthropic wire the same effort is mapped to a
   * `thinking` token budget, and the thinking blocks are echoed back with it.
   */
  reasoningEffort: z.enum(REASONING_EFFORTS).default(DEFAULT_REASONING_EFFORT),
})
export type Config = z.infer<typeof ConfigSchema>

/**
 * A ChatGPT sign-in: the tokens the Codex OAuth app hands out, kept beside the
 * Google grant because they are the same kind of thing — a grant, not a key.
 * `accountId` is what the ChatGPT backend wants in `chatgpt-account-id`; the
 * email and plan are notes for the person, never sent on a request.
 */
export const ChatGptAccountSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  idToken: z.string().optional(),
  accountId: z.string(),
  /** Per-user claim (`chatgpt_user_id`, `user_id`, or `sub`); never sent in HTTP headers. */
  userId: z.string().optional(),
  email: z.string().optional(),
  planType: z.string().optional(),
  /** Epoch milliseconds. Absent when the token carried no expiry of its own. */
  expiresAt: z.number().int().positive().optional(),
})
export type ChatGptAccount = z.infer<typeof ChatGptAccountSchema>

/**
 * A named API-key account for a provider (e.g. Work, Personal).
 * Stored alongside `providers[id]` so multiple keys can be kept and switched
 * without losing existing single-key readers.
 */
export const ProviderKeyAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  apiKey: z.string(),
})
export type ProviderKeyAccount = z.infer<typeof ProviderKeyAccountSchema>

function parseGoogleAccountsRecord(value: unknown): Record<string, GoogleAccount> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    logWarn('auth.json googleAccounts must be an object; ignoring malformed value.')
    return undefined
  }
  const result: Record<string, GoogleAccount> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!isGoogleAccountName(key)) {
      logWarn(`Ignoring invalid Google account name "${key}" in auth.json.`)
      continue
    }
    const parsed = GoogleAccountSchema.safeParse(entry)
    if (!parsed.success) {
      logWarn(`Ignoring malformed Google account entry "${key}" in auth.json.`)
      continue
    }
    result[key] = parsed.data
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export const AuthSchema = z.object({
  providers: z.record(z.string(), z.string()).default({}),
  /** Named API-key accounts per provider id. */
  providerAccounts: z
    .record(z.string(), z.array(ProviderKeyAccountSchema))
    .optional()
    .catch(undefined),
  /** Active account id per API-key provider id. */
  providerActiveAccount: z.record(z.string(), z.string()).optional().catch(undefined),
  gateways: z.record(z.string(), z.string()).default({}),
  /**
   * One key per search provider, so switching providers does not send the old
   * provider's key to the new one. An unreadable value is dropped rather than
   * failing the whole file, which would take every other key with it.
   */
  search: z.record(z.string(), z.string()).catch({}).default({}),
  /** The Google grant, when one has been made: `milo google connect` writes it. */
  google: GoogleAccountSchema.optional(),
  /** Named Google grants, keyed by account slug: `milo google connect --account <name>` writes them. */
  googleAccounts: z.preprocess(parseGoogleAccountsRecord, z.record(z.string(), GoogleAccountSchema).optional()),
  /**
   * The active ChatGPT sign-in, kept in sync with `chatgptActiveAccountId` for
   * backwards compatibility with older readers and backups.
   * A damaged grant is dropped rather than failing the file, which would take
   * every other key with it.
   */
  chatgpt: ChatGptAccountSchema.optional().catch(undefined),
  /** All signed-in ChatGPT accounts, keyed by `accountId`. */
  chatgptAccounts: z.array(ChatGptAccountSchema).optional().catch(undefined),
  /** The `accountId` of the active ChatGPT account in `chatgptAccounts`. */
  chatgptActiveAccountId: z.string().optional().catch(undefined),
})
export type Auth = z.infer<typeof AuthSchema>

export const emptyAuth = (): Auth => ({ providers: {}, gateways: {}, search: {} })
