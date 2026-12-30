<div align="center">
  <img src="assets/milo-mark.png" alt="Milo" width="190">
</div>

# Milo

**Blood branch** · [Build and run the experimental CLI](cli-blood/README.md) · [Migration log and benchmarks](docs/blood.md)

[![CI](https://github.com/postEntropy/milo/actions/workflows/ci.yml/badge.svg)](https://github.com/postEntropy/milo/actions/workflows/ci.yml)

A multi-surface agent — one transport-agnostic **core** with pluggable **gateways**, pluggable **LLM
providers**, a pluggable **memory** layer and durable **sessions**. Milo is built around three surfaces:
the **terminal**, the **browser** and the **iPhone**; the **Telegram** and **Discord** bots are optional
and ride the same core. Hand-rolled LLM layer (no provider SDKs), built for a fast boot and immediate
token streaming.

```
GATEWAYS   CLI (Ink)        Web (React)        iOS (SwiftUI)
               └─────────────────┴───────────────────┘
           Telegram (grammY) · Discord (discord.js)   optional bots
CORE       AgentRuntime → Session → AgentLoop   +  Tools · Memory · Providers · Config · Routines
PROVIDERS  Command Code Provider API · OpenCode Zen · OpenRouter · OpenAI · ChatGPT (Codex) · Anthropic · Ollama · custom
```

The core never knows about Ink, a browser, a phone, Telegram or Discord: it hands each gateway a stream
of normalized `AgentEvent`s, and the gateway translates input in and events out.

## Requirements

- Node.js >= 22.13 (developed on 26). The floor is where `node:sqlite` stops being behind a flag; the
  memory store runs on it.
- An API key for one provider (or a local Ollama).

## Quick install

Clones Milo from GitHub, builds both the CLI and Web UI, and installs `milo` and `milo-web` on `PATH`.

**Linux & macOS** (`~/.local/share/milo`, or `/opt/milo` as root):

```bash
curl -fsSL https://raw.githubusercontent.com/postEntropy/milo/main/install.sh | bash
```

**Windows (PowerShell)** (`%LOCALAPPDATA%\milo`, shims in `%USERPROFILE%\.local\bin`):

```powershell
irm https://raw.githubusercontent.com/postEntropy/milo/main/install.ps1 | iex
```

`install.sh` also works in Git Bash on Windows. Requires `git`, `npm`, and Node.js >= 22.13.
During installation, the installer offers a fresh setup (`milo setup`, default) or importing a backup
(`milo import`), and can install `milo serve` as a background service (`--import <archive>`,
`--service` / `--no-service`, or `MILO_SERVICE=1` for unattended installs).

## From a local checkout

```bash
npm install
npm run dev                                        # start the interactive CLI chat
npm run dev -- --model deepseek/deepseek-v4-flash  # override the model for one session
```

On the first run an onboarding wizard asks for a provider, API key and model, and saves them to
`~/.milo/`.

## Surfaces

The **CLI** is always available; **Web** and **iOS** talk to `milo serve` (HTTP + WebSocket);
**Telegram** and **Discord** are optional bots on the same daemon.

- **[CLI](docs/cli.md)** — interactive terminal chat, `milo run` headless turns, account/provider
  commands, `milo service`, `milo update` (with rollback), and `milo export`/`import`.
- **[Web](docs/web.md)** — browser chat served by `milo serve` (`milo web` opens it), side Panel
  (files and live interactive browser), Task lists, Email, folders and Settings.
- **[iOS](docs/ios.md)** — native SwiftUI app (iOS 26 / Liquid Glass) built with `xtool`, paired via
  QR (`milo pair`, `milo devices`).
- **[Omarchy popup](spotlight/omarchy/README.md)** — optional desktop spotlight plugin riding the
  same daemon.
- **[Telegram & Discord](docs/bots.md)** — optional chat bots with allowlists, streaming replies,
  inline confirmations and shared turn controls (`/stop`, `/steer`, `/queue`).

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

See [Configuration](docs/configuration.md#providers) for provider details, Codex sign-in, custom
endpoints, multi-account management, `~/.milo/` files and environment variables.

## Common commands

```bash
milo setup                 # configure provider, keys, gateways and settings
milo serve                 # start the bots and web UI
milo web                   # open the running web UI (or start it standalone)
milo pair                  # print a QR and one-time code to pair the iOS app
milo run "what changed?"   # run one headless turn and exit
milo update                # pull new commits, rebuild, and restart the service
```

## Documentation

The deep reference lives in `docs/`:

| Document | What it covers |
| --- | --- |
| [CLI](docs/cli.md) | Interactive controls, `milo run`, service, accounts, backups and `milo update` rollback. |
| [Configuration](docs/configuration.md) | `~/.milo/` files, secrets, environment variables and LLM providers. |
| [Web](docs/web.md) | `milo serve` / `milo web`, token auth, binding, Panel and Settings. |
| [iOS](docs/ios.md) | SwiftUI app, `xtool` workflow, features, notices and phone pairing (`milo pair`). |
| [Telegram & Discord](docs/bots.md) | Enabling bots, formatting, allowlists, commands and runner architecture. |
| [Tools](docs/tools.md) | The tool catalog, the permission policy and its modes, the classifier, web search and subagents. |
| [Computer Use](docs/computer-use.md) | Check desktop capabilities and troubleshoot a window that does not respond. |
| [Browser](docs/browser.md) | The Chromium toolset: how it starts, what the model is shown, and the guardrails. |
| [Browser extension](docs/browser-extension.md) | Lend Milo one signed-in Firefox or Chromium tab and revoke access from the toolbar. |
| [Google](docs/google.md) | Gmail and Drive — connecting, the access levels, and what each tool may do. |
| [MCP servers](docs/mcp.md) | Calling tools that live in an external server, over stdio. |
| [Routines](docs/routines.md) | Prompts Milo runs on a timer and delivers to a chat. |
| [Crew](docs/crew.md) | Bots and work delegated to Milo. |
| [Sessions](docs/sessions.md) | Sessions, task lists and compaction. |
| [Session folders](docs/work.md) | Session folders, recent folders, files, changes, rules, and Plan/Build. |
| [The agent](docs/agent.md) | What a turn is told: persona, family, code manual, rules and verification. |
| [History](docs/history.md) | The history log, taking a session out, backups and the execution log. |
| [Media](docs/media.md) | Incoming attachments, PDF/Office extraction, OCR, and tool-result images. |
| [Memory](docs/memory.md) | The store, recall by meaning, and the migration off the old JSON store. |
| [Memory evaluation](docs/memory-evaluation.md) | Evaluation sets, semantic diagnostics and recall plan benchmarks. |
| [Skills](docs/skills.md) | The `SKILL.md` procedure format and installing skills. |
| [Development](docs/development.md) | Running from source, the checks, and the source layout. |

## License

MIT — see [LICENSE](LICENSE).
