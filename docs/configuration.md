# Configuration

## Files in `~/.milo/`

- `~/.milo/config.yml` — provider, model, `maxTokens`, reasoning effort, memory, sessions, traces,
  display, permissions, browser, the web UI, enabled gateways and the verification gate. YAML so it can
  carry comments; every surface rewrites it, and a line you add survives any write that does not touch
  the key above it.
- `~/.milo/rules.yml` — permission rules for shell commands, hand-edited
  (see [Rules file](tools.md#rules-file)). A project may add `<project>/.milo/rules.yml`; its rules
  are read first.
- `~/.milo/AGENTS.md` — the install's own rules, above every project's and carried in every session
  (see [The agent](agent.md#what-a-turn-is-told)).
- `~/.milo/auth.json` — API keys, bot tokens and the Google grant (`0600`).
- `~/.milo/input-history.json` — what was typed at the CLI's prompt, for `↑`/`↓`.
- `~/.milo/projects.json` — remembered Session folders, each with an id, name and path
  (see [Session folders](work.md)).
- `~/.milo/task-lists.json` — the named task lists, shared by every session
  (see [Task lists](sessions.md#task-lists)).
- `~/.milo/routines.json` — the prompts Milo runs on a timer (see [Routines](routines.md)).
- `~/.milo/crew.json` — named bots and their assignments (see [Crew](crew.md)).
- `~/.milo/triggers.json` — bot triggers, sensor state and execution history (see [Crew](crew.md)).
- `~/.milo/background-tasks.json` — one-off background subagent tasks queued for `milo serve` (see [Crew](crew.md)).
- `~/.milo/web.json` — live state of the active web server (`pid`, `url`, `urls`), used by `milo web`.
- `~/.milo/labels.json` — the mail labels Milo sorts with, never written back to Gmail;
  `mail-seen.json` is the sidebar badge's watermark (see [Google](google.md#google)).
- `~/.milo/mcp.json` — the external tool servers, hand-edited (see [MCP servers](mcp.md#mcp-servers)).
- `~/.milo/mcp-cache.json` — what each MCP server last said its tools were. Derived: deleting it costs
  one round trip.
- `~/.milo/sessions/` — one JSON file per session, one binding file per address, one recap per session
  left behind (see [Sessions](sessions.md#sessions)).
- `~/.milo/session-seen.json` — when each session was last opened, driving unread marks.
- `~/.milo/images/` — images produced by Milo's tools, referenced by the transcript (see [Media](media.md)).
- `~/.milo/fetched/` — pages cached by `fetch_url`.
- `~/.milo/embed/` — the local embedding engine Milo downloads for itself, separate from any Ollama you run.
- `~/.milo/memory/` — the memory store, `memory.db` (SQLite) (see [Memory](memory.md#memory)).
- `~/.milo/history/` — the log: one JSONL per day, plus `turns.db`, its index.
- `~/.milo/traces.jsonl` — the execution log: one line per model request, classifier, tool and turn,
  with its latency (see [Execution log](history.md#execution-log)).
- `~/.milo/trace-blobs/` — content-addressed payload blobs referenced by `traces.jsonl` to deduplicate
  repeated inputs and outputs.
- `~/.milo/models.json` — the model profiles the context window and capabilities come from, cached for
  a week.
- `~/.milo/jobs/` — the background jobs' output and state, kept after they end.
- `~/.milo/devices.json` — the phones paired with this Milo, each token kept hashed; `pairing.json` is
  the one open code.
- `~/.milo/skills/` — one `<name>/SKILL.md` per skill (see [Skills](skills.md#skills)).
- `~/.milo/browser/` — the browser's own profile (`profile/`), a downloaded Chrome (`chrome/`) and
  profiles copied out of a browser you use (`profiles/`) — not the browser you use (see
  [Browser](browser.md#browser)).
- `~/.milo/exports/` — sessions written out by `/export` (`0600`).

A corrupt `config.yml` is reported at startup; the settings a running session changes read it
defensively, so a file that cannot be parsed leaves the current values alone. A write is an edit rather
than a rewrite: only the keys whose values moved are replaced, and comments and order stay.

## Secrets and environment variables

A secret set in Milo wins over one left in the environment: `milo setup` and the model picker write
`auth.json`, and a variable from a shell would otherwise keep an old key winning after it was
changed. The environment is the fallback for an install that stores nothing — `COMMANDCODE_API_KEY`,
`OPENCODE_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `MILO_WEB_TOKEN`.
`MILO_HOME` relocates `~/.milo`; `MILO_DEBUG=1` logs memory calls and skipped stream chunks.

## Providers

| Preset | Endpoint | Wire |
| --- | --- | --- |
| `commandcode` | `https://api.commandcode.ai/provider/v1` | auto (Claude → `/messages`, others → `/chat/completions`) |
| `opencode` | `https://opencode.ai/zen/v1` | auto (Claude → `/messages`, others → `/chat/completions`) |
| `openrouter` | `https://openrouter.ai/api/v1` | OpenAI |
| `openai` | `https://api.openai.com/v1` | OpenAI |
| `chatgpt` | `https://chatgpt.com/backend-api/codex` | Responses (ChatGPT sign-in) |
| `anthropic` | `https://api.anthropic.com/v1` | Anthropic |
| `ollama` | `http://localhost:11434/v1` | OpenAI (no key) |

The Command Code Provider API needs a plan above Go (GOAT/Pro/Max/Team or the Provider plan) and uses
the same API key as the CLI.

`chatgpt` is the Codex subscription, not the OpenAI API: there is no key to paste. `milo chatgpt login`
signs in with the same OAuth app and grant the Codex CLI uses, and writes the same grant to
`~/.codex/auth.json` so one sign-in serves both tools. A Codex login already on the machine is imported
first; `--new` starts a fresh one, and `--device` prints a one-time code for a headless machine.
`/model` then lists the models Codex's own catalog knows, and the provider works on every surface.

`/provider` lists the presets and custom providers that carry a key or a sign-in and switches the one in use — live, and saved for every
surface. `/model` does the same for the model: with no argument it lists the current provider's, with one
it switches. Adding a provider (preset or custom OpenAI/Anthropic/Responses endpoint) or a key is done in `milo setup` → **Provider & model**, web/iPhone Settings, or the `providers` tool. Multiple accounts per provider are managed with `milo accounts` (or `milo chatgpt login --new` / `use` / `logout` for Codex), and switched in Settings on web and iPhone. On a bot that answers
more than one person both are **locked**, like `/effort`.

OpenCode Zen serves each family on its own endpoint, so the preset uses the same auto wire: Claude ids
go to `/messages`, everything else to `/chat/completions`. Its GPT models live on `/responses`, a wire
this preset does not select, so those ids are not offered.
