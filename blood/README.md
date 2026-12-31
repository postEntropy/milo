# milo-blood

Native Blood CLI client for Milo. Running `./scripts/milo-blood` from the repository root with no arguments on a TTY opens the
interactive terminal chat. It also provides native `--help`/`--version`, streams one-shot
`milo run --json` events, and drives a persistent `milo run --stdio` NDJSON core from a configurable
backend executable (`MILO_BACKEND`). The launcher selects this worktree's Node build.

See the [migration log and benchmark history](../docs/blood.md).

## Quick install

Installs into `~/.local/share/milo/milo` (`/opt/milo/milo` as root) and links `milo` and `milo-blood`
into `~/.local/bin` (`/usr/local/bin` as root):

```sh
curl -fsSL https://raw.githubusercontent.com/postEntropy/milo/main/install-blood.sh | bash
```

Pass `--service` (or `MILO_SERVICE=1`) to install and start `milo-blood.service`. If
`milo-blood.service` is already active, the installer restarts it after replacing the binary
atomically (keeping the previous binary at `~/.local/share/milo/milo.prev`).

## Build

Requires Blood 0.0.26 (`.tools/blood/bin/blood` from the repository root) with `BLOOD_TOOLCHAIN=local` and Clang 16+
(`clang` on `PATH` or `BLOOD_CC=/path/to/clang`):

```sh
npm ci
npm run build
export PATH="$PWD/.tools/blood/bin:/usr/lib/swift/usr/bin:$PATH"
(cd blood && BLOOD_TOOLCHAIN=local blood build --release -o milo-blood)
```

## Usage

```sh
./scripts/milo-blood                                 # Interactive chat (when attached to a TTY)
./scripts/milo-blood --help
./scripts/milo-blood --version
./scripts/milo-blood run "Explain this repository"
./scripts/milo-blood run --json "Explain this repository"
./scripts/milo-blood run --session s-1 -m gpt-5 "Continue"
printf 'Summarize stdin\n' | ./scripts/milo-blood run
```

Interactive chat basics:
- Visible `❯` prompt styled with Milo's palette (`#C4541C` accent, `#7C7568` composer surface,
  `#E8E3D8` surface text) and compact `▀▄ MILO` header.
- Input editing: Left/Right, Home/End (`Ctrl+A`/`Ctrl+E`), Backspace, Delete, `Ctrl+U`, `Ctrl+K`,
  `Ctrl+W`, and UTF-8 character-boundary handling.
- History: Up/Down arrow keys walk previous prompts while preserving the current draft.
- On the first chat message, the TUI lazily spawns one persistent `milo run --stdio` child process
  and speaks NDJSON over stdin/stdout (no network daemon). Subsequent turns reuse the same Milo
  runtime and Session.
- `Ctrl+C` during a turn sends `{"type":"cancel"}` so the active turn aborts while keeping the
  Session alive; if the backend does not finish within ~1.5 s (or a second `Ctrl+C` is pressed),
  the child is aborted and the next message recovers cleanly. When idle, `Ctrl+C` clears non-empty
  input or exits cleanly (second `Ctrl+C` also exits). `Ctrl+D` exits on empty input.
- Slash commands: `/help`, `/clear` (rotates to a fresh Session on the same runtime on the next
  message), `/exit` (or `/quit`).
- On exit, the TUI sends `{"type":"shutdown"}`, closes stdin (EOF), waits briefly for clean
  shutdown, and aborts the child if it does not exit in time.
- Terminal resize is handled via `SIGWINCH` wake and `TIOCGWINSZ`, and terminal state is restored
  on exit.

## Persistent NDJSON protocol (`milo run --stdio`)

Client to core (stdin, one JSON object per line):
- `{"type":"prompt","text":"..."}` — start a turn (creates a Session lazily on first prompt)
- `{"type":"cancel"}` — abort the in-flight turn without closing the Session
- `{"type":"clear"}` — open a fresh Session on the same runtime (when idle)
- `{"type":"shutdown"}` — abort any in-flight turn, close the runtime, and exit `0` (stdin EOF has the same effect)

Core to client (stdout, one JSON object per line):
- `{"type":"session","id":"..."}` — emitted when a Session is opened or rotated
- Any `AgentEvent` from `session.send` (same schema as `milo run --json`)
- `{"type":"turn-end","ok":bool,"aborted":bool}` — emitted once when a prompt turn settles

Malformed JSON and unknown request types emit `{"type":"error","message":"..."}` and leave the loop running.

Supported `run` flags: `--json`, `--session`/`--resume`, `--continue`/`-c`, `--project`,
`--cwd`, `--provider`, `--model`/`-m`, `--mode` (`ask` | `auto` | `yolo`), `--yolo`, `--allow`,
and `--help`/`-h`. Use `--` before a prompt that starts with `-`.

## Opt-in Native Mode (`MILO_NATIVE=1` & `MILO_NATIVE_PROVIDER`)

By default, `milo-blood` delegates to the Node core (`MILO_BACKEND`). There are two ways to run
directly over HTTP/SSE (both `run` and the interactive TUI):

1. **Config-driven native mode (`MILO_NATIVE=1`)** — when `MILO_NATIVE_PROVIDER` is unset, reads
   `$MILO_HOME/config.yml` (or `$HOME/.milo/config.yml`), loads Milo's base system prompt plus
   optional workspace rules (`AGENTS.md` / `CLAUDE.md`), honors `--provider` and `--model`/`-m`,
   and persists Sessions on disk under `<milo_home>/sessions`.
2. **Direct provider mode (`MILO_NATIVE_PROVIDER`)** — skips `config.yml` and the system prompt,
   and uses in-memory history unless `--session` or `--continue` is explicitly passed:
   - `MILO_NATIVE_PROVIDER` — `openai`, `anthropic`, or `responses`
   - `MILO_NATIVE_BASE_URL` — `https://...`, or `http://...` on loopback hosts only (`localhost`, `127.0.0.1`, `[::1]`)
   - `MILO_NATIVE_MODEL` — model identifier (`--model` / `-m` overrides it on `run`)
   - `MILO_NATIVE_API_KEY` — optional API key (`Authorization: Bearer` for OpenAI/Responses, `x-api-key` for Anthropic)

Tool and root controls apply to both native modes:
- `MILO_NATIVE_TOOLS` — comma-separated allowlist: `read_file`, `list_dir`, `glob`, `grep`,
  `write_file`, `edit_file`, `shell_command`, `remember`, `recall`, or shorthands `readonly` and `all`
- `MILO_NATIVE_ROOT` — absolute directory (defaults to `--cwd` or `PWD` when tools are enabled;
  validated strictly as an existing, non-symlink directory)

```sh
MILO_NATIVE=1 \
MILO_NATIVE_TOOLS=all \
./blood/milo-blood run --cwd /path/to/workspace --mode auto --json "Summarize README.md"
```

Permission modes in native mode (`--mode ask|auto|yolo`, or `--yolo` for Unrestricted):
- **Ask** (default): read-only tools run immediately; write and shell tools ask in the TUI
  (`y`/`Enter` Allow once, `a` Allow for session, `n`/`Esc` Deny, `Ctrl+C` Cancel turn) and
  fail closed in non-interactive `run`.
- **Auto**: read-only and file write/edit tools run immediately; shell commands ask in the TUI
  and fail closed in non-interactive `run`.
- **Unrestricted** (`--mode yolo` / `--yolo`): all allowed tools run without prompting.

Sessions in native mode:
- Enabled automatically under `MILO_NATIVE=1`, or when `--session <id>` / `--continue` (`-c`) is
  passed on `run`.
- Stored as JSON files under `<milo_home>/sessions`. In `--json` mode, `run` emits
  `{"type":"session","id":"..."}` when opened or created.
- In the interactive TUI, `/sessions` lists saved Sessions and `/clear` rotates to a fresh Session.

Memory and compaction in native mode:
- Under `MILO_NATIVE=1`, lexical memory is loaded from `<milo_home>/memory/native.json` and the
  `remember` and `recall` tools are enabled automatically (allowed in Ask, Auto, and Unrestricted modes).
- Relevant memories are recalled for each prompt and appended to the turn's system prompt under
  `## Recalled memories`. Calling `remember` persists immediately to `native.json`.
- Before each provider round, history is compacted automatically when the estimated token count
  crosses the compaction threshold (`75%` of the default `128000`-token window), summarizing older
  user-anchored turns while keeping the latest `4` turns verbatim.

MCP stdio servers in native mode (`<milo_home>/mcp.json`):
- Under `MILO_NATIVE=1`, if `<milo_home>/mcp.json` exists, enabled stdio servers are spawned on
  start, their tools are discovered via `tools/list`, and all child processes are closed cleanly on exit.
- Tools listed in a server's `readOnly` allowlist run directly; all other MCP tools require
  approval in both Ask and Auto modes (fail closed in non-interactive `run`, inline prompt with
  rememberable `mcp:<qualified_name>` scope in the TUI) and run directly in Unrestricted mode (`--yolo`).

Use a base URL that includes the API prefix, usually `/v1`. The client appends
`/chat/completions`, `/messages` or `/responses`. Direct mode requires system curl.

When `MILO_NATIVE_TOOLS` is unset or empty, native mode stays text-only and sends no
`tools` field. When enabled, tools confine paths strictly to the root directory, refuse path
escapes, symlinks (root, parent directories, and leaf entries), binary NUL content, and special
files.

Agent loop details
- Supports OpenAI Chat Completions, Anthropic Messages, and OpenAI Responses streaming,
  assembling fragmented tool-call arguments and multiple tool call IDs per round.
- Emits Milo `tool-start`, `tool-end`, `text-delta`, `usage`, and a single final `done`
  event (`finishReason: "stop" | "length" | "paused"`), and displays tool activity in the TUI.
- Enforces finite limits (`12` rounds, `32` tool calls per turn) and repeated action
  protection (warns at `3` identical rounds, pauses at `6`).
- Uses system `curl` directly via subprocess with URL globbing and proxy CONNECT headers disabled, with no shell.
- URL, credentials, headers, and JSON request body are passed on stdin (`--config -` with `data-raw`), never in `argv`.
- Redirects are disabled (`--max-redirs 0`, no `-L`, explicit 3xx refusal).
- Plain `http://` is restricted to loopback hosts and sets `noproxy = "*"`; remote endpoints require `https://` with `proto = "=https"`.
- Unsupported `run` flags (`--project`, `--allow`, and `--provider` when using `MILO_NATIVE_PROVIDER`) are rejected explicitly.
- In the interactive TUI, `Ctrl+C` aborts the active `curl` subprocess and rolls back only rounds that have not yet executed a write or shell side effect.

## Native HTTP/SSE API server (`milo-blood serve`)

Starts a loopback-only HTTP/1.1 + SSE API server and built-in zero-Node Web Chat UI directly from the native Blood agent core (no Node.js dependency). It loads `$MILO_HOME/config.yml` (or `MILO_NATIVE_PROVIDER` when set) automatically without requiring `MILO_NATIVE=1`. Open `http://127.0.0.1:<port>/` in a browser to use the embedded Web UI.

```sh
./blood/milo-blood serve --host 127.0.0.1 --port 3847 --mode auto
```

Supported flags: `--host <127.0.0.1|localhost|::1>` (default `127.0.0.1`; non-loopback hosts are rejected), `--port <port>` (default `3847`; `0` picks an ephemeral port), `--provider <id>`, `--model <id>` / `-m`, `--cwd <folder>`, `--mode <ask|auto|yolo>`, `--yolo`, `--help` / `-h`.

Endpoints:
- `GET /` (and `GET /index.html`) — embedded single-file Web Chat UI (`text/html; charset=utf-8` with strict CSP)
- `GET /api/health` — `{ "ok": true, "runtime": "blood", "version": "0.1.0" }`
- `GET /api/status` — `{ "provider", "model", "permissionMode", "tools", "sessionsDir" }`
- `GET /api/sessions` — list saved Sessions
- `POST /api/sessions` — create a new empty Session (`201`)
- `GET /api/sessions/:id` — load a Session by id
- `POST /api/sessions/:id/message` — run a turn and stream SSE events (`text-delta`, `tool-start`, `tool-end`, `usage`, `paused`, `error`, `done`)

Security: validates loopback `Host` and `Origin` headers (returning `403` for cross-site origins), enforces bounded headers (`64 KiB`) and body (`1 MiB`), rejects `Transfer-Encoding` request bodies (`501`), and sends `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` on every response. Keeps `NativeHttpPool`, `MemoryStore`, and `McpRegistry` alive across requests and shuts down cleanly on `SIGTERM`/`SIGINT`.

## Tests

Run these from `blood/`.

Unit tests (pure parsing, backend argv building, NDJSON event streaming, exit codes, key decoding,
input editing, history, TUI state transitions, wrapping, frame rendering, native config validation,
curl config generation, fragmented HTTP/SSE and split UTF-8 decoding):

```sh
BLOOD_TOOLCHAIN=local ../.tools/blood/bin/blood test --engine vm   # no Clang required
BLOOD_TOOLCHAIN=local ../.tools/blood/bin/blood test               # native (requires Clang 16+)
BLOOD_TOOLCHAIN=local ../.tools/blood/bin/blood check
BLOOD_TOOLCHAIN=local ../.tools/blood/bin/blood lint
```

Offline end-to-end integration tests (no provider calls, require the built `./milo-blood` binary):

```sh
./tests/integration_test.sh
./tests/native_integration_test.sh
```

## Limitations

- Interactive chat focuses on core turn-by-turn messaging (no scrollback paging, mouse selection,
  permission prompt modals, model/settings pickers, or persistent on-disk input history yet).
- Only `--help`, `--version`, `run`, and interactive chat are implemented; other Milo subcommands
  remain in the Node CLI.
- Agent mode delegates to an external Milo backend (`MILO_BACKEND`) over `milo run --json` (one-shot)
  or `milo run --stdio` (interactive TUI).
- If the persistent backend crashes mid-turn, stderr/exit status is shown in the transcript and the
  next message spawns a fresh backend (attempting `--session <id>` if a Session id was known).
- Building the native `milo-blood` binary and running `tests/integration_test.sh` require Clang 16+
  and `lld` on the host machine.

## Performance

From the repository root on Linux, build the release binary above and run:

```sh
npm ci
npm run build
python3 scripts/check-blood-providers.py
python3 scripts/bench-blood.py --native --runs 10
python3 scripts/bench-blood.py --check-tui
python3 scripts/bench-blood.py --check-tui --native
python3 scripts/bench-blood.py --tui --native --runs 5
```

The Blood workflow archives JSON reports on pushes to the blood branch. The
benchmark rotates execution order, discards one warmup per path and checks
output against a loopback provider. It gives each process a temporary home.

With `--native`, one-shot runs include the original OpenAI provider bundled
separately from the agent and the direct Blood client. Both send a single user
message. The TUI comparison includes Ink, the persistent core and direct chat.
Only the first two run the full agent. The lifecycle check exercises interruption,
history, Session reset, child processes and terminal restoration. The protocol
checks use synthetic credentials and local HTTP and HTTPS endpoints.

See [measurement definitions and how to record results](../docs/blood.md#reading-and-extending-the-log).
