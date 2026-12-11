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
`/crew remove <id>` deletes a bot, its triggers, and its history once it is no longer running.
Stopping one bot does not stop its parent Session. Renaming a bot changes its name for
every surface and future assignment.

## Background subagents

Passing `background: true` to `task` launches a one-off subagent asynchronously and
returns immediately so the current Session stays responsive. Milo records the queued task
in `~/.milo/background-tasks.json` and starts it when `milo serve` is running (and starts
a Crew assignment so it can be watched or stopped from Crew). When it finishes, its report
is delivered back to the Session's chat when a gateway destination exists. Unattended
side-effect tools must be requested in `allow` (which asks for user confirmation before
queuing, and `gmail_send` cannot be granted).

## Bot triggers

Ongoing autonomous bot automation lives on **triggers** (`~/.milo/triggers.json`), managed
via `bot_trigger`, `/crew triggers`, `/crew trigger`, and the **Triggers** section of a
bot's page on the web and iPhone. Each trigger binds one event source to a bot:

- `schedule` — fires on a recurring interval or local clock schedule (`every`, `at`, `days`, `dayOfMonth`, `month`).
- `mail` — polls a Gmail search query at `everyMinutes` using connected read-only Gmail access.
- `command` — runs a local read/polling shell script at `everyMinutes` (empty stdout means no events; stdout lines or JSON items become trigger events).
- `mcp` — polls an enabled MCP server's read-only tool at `everyMinutes`.
- `webhook` — exposes `POST /api/hooks/<id>` with a bearer/header secret generated on creation or rotation.

Triggers execute only while `milo serve` is running. Every run opens an isolated
`ROUTINE_GATEWAY` Session bound to the bot (`botId`), restricts side effects to `allow`
grants (even in `yolo` mode, never `gmail_send`), passes earlier reports for continuity,
tracks deduplication watermarks/keys, auto-pauses after repeated consecutive source errors,
and delivers results to the configured gateway target or keeps them quietly in trigger run
history when target is `none`.

