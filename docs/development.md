# Development

```bash
npm run dev         # run the CLI from source (tsx)
npm run serve       # run the bot gateways and the web UI from source
npm run build:web   # build web/ into web/dist, which `milo serve` serves
npm run typecheck   # tsc --noEmit
npm --prefix web run typecheck   # the frontend's types
npm run lint        # biome lint
npm test            # vitest
npm run build       # bundle to dist/ (tsup)
npm start           # run the bundled CLI (node dist/bin/cli.js)
npm run test:coverage   # vitest with coverage
npm run bench:jev       # classifier latency (needs COMMANDCODE_API_KEY, or a local Ollaya)
npm run bench:genui     # the generated-interface evaluator
npm run bench:browser   # what the browser toolset costs (needs a browser)
npm run bench:memory    # what recall costs and conflict-index plan comparison
npm run bench:runtime   # runtime startup/turn benchmarks
npm run bench:compaction # compaction benchmarks
npm run bench:prompt    # system prompt benchmarks
npm run bench:system    # system prompt assembly benchmarks
npm run bench:tools     # tool catalog benchmarks
npm run bench:known     # known-model benchmarks
npm run eval:memory     # what recall gets right (add --semantic for the configured embedder)
npm run eval:memory -- --stress   # difficult evidence cases; --json includes expected and returned notes
npm run eval:derive     # extraction and review through the configured chat model; synthetic exchanges
npm run eval:mem0       # the same set through mem0, verbatim and with its pipeline
npm run check:browser   # that every verb in it works (needs a browser)
```

CI (`.github/workflows/ci.yml`) runs lint, types (root and web), tests with coverage, both builds
and a smoke run of each bundled entry point on pushes to `main` and pull requests (Node 22 and 24;
engine floor `>=22.13.0`); a second job runs the
session-store tests on Windows and macOS, because the lease is a filesystem claim. One trap worth
knowing: with `NODE_ENV=production` exported in your shell, npm treats every install as `--omit=dev`
and **prunes the toolchain** — `tsc`, `vitest` and `tsup` disappear. Recover with `npm ci --include=dev`.

See [Memory evaluation](memory-evaluation.md) for the scope, failure cases and reproduction commands.

## Source layout

- `src/core/` — the agent core, no UI or transport.
  - `providers/` — `Provider` interface, OpenAI/Anthropic/Responses adapters, wire factory,
    multi-account storage (`accounts.ts`), native PDF support, thinking budgets, retries, failure
    classification, and model profiles (`models.ts`, `profile.ts`).
  - `chatgpt/` — ChatGPT (Codex) OAuth login, token refresh, plan and model catalog.
  - `classifier/` — auto-mode reviewer client (`typesafe/jev`, OpenAI Decisions, OpenRouter, Ollaya, custom).
  - `agent/` — the loop (`runAgent`), events, system prompt, instructions, model family, step budget, subagents.
  - `tools/` — `Tool` interface, registry (zod → JSON Schema), built-in tools (including the four job tools in `tools/jobs.ts`).
  - `search/` — `SearchProvider` plus the Tavily, Exa and Parallel adapters.
  - `memory/` — the `Memory` interface, the SQLite store (`sqlite.ts`), recall by meaning (`embed.ts`,
    `ollama.ts`, `provision.ts`), derivation (`derive.ts`), evidence/frequency/tokenization helpers
    (`evidence.ts`, `frequency.ts`, `tokenize.ts`, `sql.ts`, `types.ts`, `index.ts`), the coverage
    rule that trims a reply (`coverage.ts`), the turn index (`turns.ts`) and the one-time import
    (`migrate.ts`).
  - `skills/` — `SKILL.md` discovery, frontmatter parsing, and the loader behind the `read_skill` tool.
  - `mcp/` — the external tool servers: the hand-rolled JSON-RPC wire and its two eras, the stdio
    client, the listing cache the catalog is built from, and the manager that owns the processes.
  - `browser/` — the CDP client, finding and starting Chrome, copying a profile out of another browser,
    the page observer, and the four tools.
  - `computer/` — native desktop Computer Use: window discovery, accessibility snapshots, pointer/key
    actions, Hyprland shortcut fallback, inner-loop runner, and the five tools.
  - `triggers/` — bot triggers, sensors, formatting, store and runner.
  - `google/` — the OAuth flow, the token source the tools read, and the Gmail and Drive clients.
  - `sessions/` — `SessionStore` interface + `FileSessionStore` / `MemorySessionStore`, leases
    (`lease.ts`), unread watermarks (`seen.ts`), session recall (`recall.ts`), the recaps kept
    out of a transcript (`RecapStore`) and their ranking (`rankSessions`), nickname generation,
    compaction (`estimateTokens` / `planCut` / `planCutUnderBudget` / `summarize`), retention
    (`pruneSessions`) and `/stats` formatting.
  - `jobs/` — the background jobs: the manager, PTY support, notifications, and each job's state and
    output log (the four job tools live in `src/core/tools/jobs.ts`).
  - `config/` — paths, zod schema, presets, loader (`load.ts`), credential readiness (`credentials.ts`),
    and the load/save that edits the commented document (`document.ts`, `comments.ts`).
  - `work.ts` / `work-diff.ts` / `work-sessions.ts` — a Session folder’s tree, file pages, git changes and helpers.
  - `runtime.ts` / `session.ts` / `bootstrap.ts` / `backup.ts` / `history.ts` (the log and its readout) /
    `traces.ts` (the execution log).
- `src/util/` — shared error, formatting, filesystem, logging, markdown, process-identity and terminal helpers.
- `src/gateways/` — `cli/` (Ink), `telegram/` (grammY), `discord/` (discord.js) and `web/` (the HTTP +
  WebSocket server, the hub that drives turns, the settings actions and the job registry).
- `web/` — the browser frontend (React + Vite), built into `web/dist` and served by `src/gateways/web/`.
- `ios/` — the native iPhone app (Swift / SwiftUI, built with `xtool`).
- `spotlight/` — the optional Omarchy desktop popup plugin (`spotlight/omarchy/`).
- `scripts/` — benchmarks, evaluations and browser check scripts.
- `src/bin/` — `cli.ts` (`milo`), `args.ts` / `dispatch.ts` / `overrides.ts` / `completions.ts`,
  `serve.ts` (`milo serve`), `service.ts` (`milo service`), `web.ts` (`milo web`), `run.ts` (the
  headless turn), `spotlight.ts` (`milo spotlight`), `pair.ts` / `devices.ts`, `projects.ts`,
  `mcp.ts`, `chatgpt.ts`, `accounts.ts`, and the plain terminal commands `skills.ts` (`milo skills`),
  `history.ts` (`milo history`), `trim.ts`, `log.ts` (`milo log`), `routines.ts` (`milo routines`),
  `google.ts` (`milo google`), `export.ts` (`milo export`), `import.ts` (`milo import`), and
  `update.ts` / `update-activation.ts` / `update-progress.ts` (`milo update`).
