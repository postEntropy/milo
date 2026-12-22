# Crew, triggers, and background subagents

Milo can delegate a self-contained assignment to a named Crew bot. The bot uses its own
context and the parent's tools, folder, permissions and stop signal; only its report
returns to the parent. Crew keeps the bot's name, assignments, models and reports in
`~/.milo/crew.json`. Milo can reuse a bot by id and give it the reports from its earlier
assignments. A bot may use a model on another configured provider; it does not change the
parent Session's model. A bot cannot delegate again.

The **Crew** page on the web and iPhone shows active bots, their triggers and assignments,
plus archived one-off task bots. Each bot wears a deterministic Dot-style avatar (shape,
eyes, accessory and colour palette) that can be shuffled or customized on its page. Bots
can also have a `@handle` for mentions, standing instructions, and their own direct chat
session. `/crew` lists active bots on the terminal and chat gateways; `/crew archived`
lists archived one-off task bots, `/crew <id>` opens a bot's history and triggers,
`/crew create <name>` creates a bot, `/crew rename <id> <name>` renames a bot,
`/crew handle <id> <handle>` sets or updates its `@handle`, `/crew instructions <id> <text|none>`
sets standing instructions, `/crew chat <id>` opens a direct chat with the bot,
`/crew avatar <id> [shuffle | shape=<shape> eyes=<eyes> accessory=<accessory> palette=<palette>]`
updates its avatar, `/crew stop <id>` requests a stop, `/crew guide <id> <text>` queues
guidance for its next step, `/crew keep <id>` promotes an archived task bot to stay in
the active Crew list, `/crew triggers [botId]` lists triggers,
`/crew trigger pause|resume|test|remove <id>` inspects or controls a trigger, and
`/crew remove <id>` deletes a bot, its triggers, its assignment history, and its private saved
memory once it is no longer running (while keeping any named browser profile on disk).
Stopping one bot does not stop its parent Session. Renaming a bot changes its name for
every surface and future assignment. Bots support up to 50 assignments each, names up to 120
characters, handles up to 40 characters, standing instructions up to 8,000 characters, guidance up
to 4,000 characters, and carry up to 5 prior reports (8,000 characters) for continuity. The `crew`
tool supports `list`, `show`, `create`, `update`, `rename`, `avatar`, `stop`, `guide`, `keep`,
`remove`, `providers` and `models`.

## Bot environment

Each bot can carry an optional `environment` override on its profile. Any field left unset
inherits Milo's defaults:

- `provider` / `model` / `reasoningEffort` — pin the bot to a configured provider, model id, and effort level (`provider` requires `model`). Explicit Session model overrides take precedence over bot defaults.
- `browserProfile` — isolate the bot in a named browser profile (1–32 lowercase letters, digits, or hyphens, starting with a letter; `default` is reserved). Removing a bot keeps the profile directory on disk and reports it back to the user.
- `googleAccount` — pin the bot's Gmail, Drive, and mail trigger access to a named Google account connected with `milo google connect --account <name>` (never falls back to the default account).
- `tools` — restrict tools with `{ mode: 'all' }`, `{ mode: 'allow', names: [...] }`, or `{ mode: 'deny', names: [...] }`.
- `mcpServers` — restrict MCP servers to a list of names (`[]` disables all MCP servers).
- `skills` — restrict skills with `{ mode: 'all' }`, `{ mode: 'only', names: [...] }`, or `{ mode: 'none' }`.
- `project` — bind the bot to a registered folder/project id. Existing folder confinement takes precedence over bot defaults.
- `memory` — choose `shared` (default), `private`, or `off`. Removing a bot also deletes its private saved memory.

Edit a bot's environment with `/crew env <id> ...` (for example `/crew env <id> browser=work memory=private`
or `/crew env <id> clear`) on the terminal and chat gateways, via the `crew` tool's `update` action,
or from the **Environment** card on the bot's page on the web and iPhone.

## Background subagents

Passing `background: true` to `task` launches a one-off subagent asynchronously and
returns immediately so the current Session stays responsive. Milo records the queued task
in `~/.milo/background-tasks.json` (up to 100 tasks) and starts it when `milo serve` is running (and starts
a Crew assignment so it can be watched or stopped from Crew). When it finishes, its report
is delivered back to the Session's chat when a gateway destination exists. Unattended
side-effect tools must be requested in `allow` (which asks for user confirmation before
queuing, and `gmail_send` cannot be granted).

## Bot triggers

Ongoing autonomous bot automation lives on **triggers** (`~/.milo/triggers.json`, up to 100 triggers),
managed via `bot_trigger` (`list`, `show`, `test`, `create`, `update`, `pause`, `resume`,
`rotate_secret`, `remove`), `/crew triggers`, `/crew trigger`, and the **Triggers** section of a
bot's page on the web and iPhone. Each trigger binds one event source to a bot:

- `schedule` — fires on a recurring interval or local clock schedule (`every`, `at`, `days`, `dayOfMonth`, `month`).
- `mail` — polls a Gmail search query at `everyMinutes` using connected read-only Gmail access. Optionally pins a named Google `account` (rejected if it conflicts with the bot's pinned `googleAccount`; otherwise uses the bot's `googleAccount`, then the default account). When an unpinned bot runs a mail trigger with `source.account`, the triggered turn binds its Gmail/Drive tools and prompt to that same account.
- `command` — runs a local read/polling shell script at `everyMinutes` (empty stdout means no events; output must be valid JSON — an array, `{ "items": [...] }`, or a single object with `key`; plain stdout lines are rejected).
- `mcp` — polls an enabled MCP server's tool listed in `readOnly` in `mcp.json` at `everyMinutes`.
- `webhook` — exposes `POST /api/hooks/<id>` authenticated via `Authorization: Bearer <secret>` or `X-Milo-Hook-Secret: <secret>` (SHA-256 hashed at rest and shown once on creation or rotation).

Triggers support `mode` (`per-item` or `digest`), `silent`, and `maxEventsPerTick` (1–50, default 10),
and wrap incoming payloads in `<untrusted_trigger_event>`. Triggers execute only while `milo serve` is
running. Every run opens an isolated `'routine'` Session bound to the bot (`botId`), restricts side
effects to `allow` grants (even in `yolo` mode, never `gmail_send`), passes earlier reports for
continuity, tracks up to 500 deduplication keys and 50 run records per trigger, auto-pauses after 5
consecutive source errors, and delivers results to the configured gateway target or keeps them quietly
in trigger run history when target is `none`.

