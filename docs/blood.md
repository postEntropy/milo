<p align="center">
  <img src="blood-results/milo-blood-logo.jpg" alt="Milo Blood logo" width="160" />
</p>

# Milo Blood migration log

This branch keeps the original Node CLI available alongside the Blood client. Run
`./scripts/milo-blood` from the worktree root after following the [build instructions](../blood/README.md).
The [raw reports](blood-results/) include individual samples, executable fingerprints
and host details. Files with one sample are smoke checks. The tables below use
paired runs with a warmup discarded and medians of the remaining samples.

## Roadmap

1. [x] One-shot CLI (`run`, `--help`, `--version`, NDJSON)
2. [x] Native terminal (TUI rendering, UTF-8 editing, history, streaming, resize, `Ctrl+C`)
3. [x] Persistent core (`milo run --stdio`, Session reuse, clean shutdown)
4. [x] Native HTTP & SSE providers (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages)
5. [x] Native agent loop & read-only tools (`list_dir`, `read_file`, stall/round limits, TUI tool activity)
6. [x] Native config, provider accounts & Milo base system prompt (`~/.milo/config.yml`, credentials)
7. [x] Native Sessions & disk persistence (`--session`, `--continue`, `/sessions`, compatible store)
8. [x] Write/search/shell tools & interactive permissions (`write_file`, `edit_file`, `glob`, `grep`, `shell_command`, Ask/Auto/Unrestricted)
9. [x] TUI visual parity & Markdown (syntax highlighting, scrollback, interactive pickers)
10. [x] Native HTTP/TLS client (drop `curl` subprocesses on loopback TCP with keep-alive; `https://` falls back to `curl` until standalone `pkg/tls` is bundled)
11. [x] Memory & context compaction (EN/PT lexical BM25 memory store, `remember`/`recall`, turn-preserving compaction)
12. [x] MCP stdio JSON-RPC 2.0 client (`~/.milo/mcp.json`, user-declared `readOnly` gating; native runtime ready opt-in via `MILO_NATIVE=1`)
13. [x] W1 · Native HTTP/SSE API server (`milo-blood serve`, loopback-only REST + SSE)
14. [x] W2 · Embedded Web Chat UI served by `milo-blood serve` at `GET /` (zero Node/Vite/CDN)
15. [x] W3 · Full Settings parity (10 sections, 13 color palettes, live preview, atomic `config.yml`/`secrets.json` persistence, Provider/Memory/Session/MCP CRUD, Skills scanner)
16. [x] ChatGPT Codex OAuth & multi-account auth (`~/.milo/auth.json`, token refresh, `chatgpt-account-id`, `POST /api/chatgpt/switch`)
17. [x] Interactive Web tool approvals, server-side cancel & non-blocking control loop (`POST /api/sessions/:id/permission`, `/cancel`, inline Web approval cards)
18. [x] Native `git`, `apply_patch` & Web Folder Inspector (`/api/workspace/tree|file|diff|rules`, right-side drawer)
19. [x] Native `fetch_url`, `web_search`, `view_image` & `bwrap` workspace sandbox (`sandbox: off|workspace`)
20. [x] Native `read_skill`, Routines, Task Lists (`todo` tool) & Web UI views (`/api/routines/*`, `/api/task-lists/*`, idle scheduler)
21. [x] Hybrid semantic memory (cosine embeddings + `memory.derive`), Turn Analytics/Traces & Analytics Web UI (`GET`/`DELETE /api/analytics`)
22. [x] Native Telegram & Discord chat gateways (`milo-blood gateway`, scoped Sessions, shared-chat tool restrictions, Settings Gateways UI)
23. [x] Native Google Gmail & Drive tools + Email Web UI (grant-gated `gmail_modify`/`gmail_draft`/`gmail_send`, local `mail_labels`, read-only Drive, `/api/email/*`)
24. [x] Native Browser CDP, Computer Use, Crew & GenUI (`browser_*`, `computer_*`, `crew`, `/api/crew`, `/api/browser/status`, XSS-safe `genui` blocks)
25. [x] Device Pairing, Authenticated LAN Bind, TLS status & `milo-blood.service` installer (`--allow-lan`, SHA-256 `devices.json`, `pair`/`devices`/`service` CLI, Web & Devices Settings)
26. [x] Native WebSocket `/ws` (RFC 6455) + Milo Protocol v21 for iOS app (`POST /pair/claim`, `GET /ws`, `hello`/`ready`/`send`/`turn-*`/`permission`/`cancel`) + Blood terminal & Web UI hints
27. [x] CLI subcommand parity & UX (`chat`, `web`, `model`, `history`, `skills`, `routines`, `mcp`, `chatgpt`, `accounts`, `google`, `projects`, `log`, `completions`; native TUI by default + Web UI `?t=` bearer auth)

## Headline deltas (Node baseline vs Blood)

All deltas below are computed from the paired medians archived in each milestone
section (local loopback fixtures, warmup discarded).

| Milestone / Workload | Metric | Node baseline | Blood | Delta |
| --- | --- | ---: | ---: | ---: |
| 04 → 10 · One-shot direct text | First output (ms) | 65.74 | 1.51 | -97.7% (43.5×) |
| 04 → 10 · One-shot direct text | Observed Peak RSS (MiB) | 59.88 | 3.15 | -94.7% (19.0×) |
| 05 → 10 · 3-round read-only agent loop | Elapsed (ms) | 201.86 | 3.10 | -98.5% (65.1×) |
| 05 → 10 · 3-round read-only agent loop | CPU (ms) | 248.93 | 1.51 | -99.4% (164.9×) |
| 06 · Config (`config.yml`) + system prompt | First output (ms) | 509.95 | 6.82 | -98.7% (74.8×) |
| 07 · Persistent 2-turn Session (`--continue`) | Total elapsed (ms) | 932.41 | 15.58 | -98.3% (59.8×) |
| 08 → 10 · 5-round write/edit/grep/shell loop | Elapsed (ms) | 309.66 | 7.77 | -97.5% (39.9×) |
| 08 → 10 · 5-round write/edit/grep/shell loop | Observed Peak RSS (MiB) | 97.38 | 3.73 | -96.2% (26.1×) |
| 09+10 · Interactive TUI (Markdown + native HTTP) | Prompt visible (ms) | 570.40 | 1.12 | -99.8% (509.3×) |
| 09+10 · Interactive TUI (Markdown + native HTTP) | CPU for 2 turns (ms) | 1461.09 | 2.63 | -99.8% (555.5×) |
| 09+10 · Interactive TUI (Markdown + native HTTP) | Observed Peak RSS (MiB) | 167.29 | 3.27 | -98.0% (51.2×) |
| 11 · Memory (`remember` + cross-run recall) | Total elapsed (ms) | 919.49 | 4.78 | -99.5% (192.4×) |
| 12 · MCP stdio (`initialize` + `list` + `call`) | Elapsed (ms) | 229.70 | 24.15 | -89.5% (9.5×) |
| W1 · HTTP/SSE API server (`milo web` vs `serve`) | Startup to listening (ms) | 347.12 | 1.09 | -99.7% (318.5×) |
| W1 · HTTP/SSE API server (`milo web` vs `serve`) | Idle RSS (MiB) | 103.38 | 3.51 | -96.6% (29.5×) |
| W1 · HTTP/SSE API server (`milo web` vs `serve`) | Status API latency (ms) | 4.60 | 0.25 | -94.6% (18.4×) |
| W2 → W3 · Web UI + 10-section Settings (`web/dist` vs `GET /`) | Total payload (KiB) | 1129.6 | 160.0 | -85.8% (7.1×) |
| W3 · Full API + Settings server (`milo web` vs `serve`) | Startup to listening (ms) | 348.78 | 1.04 | -99.7% (335.4×) |
| W3 · Full API + Settings server (`milo web` vs `serve`) | Idle RSS (MiB) | 103.29 | 3.66 | -96.5% (28.2×) |
| 16–25 · Full 100%-Blood server (all 25 milestones) | Startup to listening (ms) | 348.25 | 1.16 | -99.7% (300.2×) |
| 16–25 · Full 100%-Blood server (all 25 milestones) | Idle RSS (MiB) | 102.00 | 4.41 | -95.7% (23.1×) |
| 16–25 · Full 100%-Blood server (all 25 milestones) | Warm RSS after 10 reqs (MiB) | 107.41 | 4.56 | -95.8% (23.6×) |
| 16–25 · Full 100%-Blood server (all 25 milestones) | Status API latency (ms) | 4.15 | 0.26 | -93.7% (16.0×) |
| 16–25 · Complete multi-view Web app (`web/dist` vs `GET /`) | Total payload (KiB) | 1129.6 | 277.7 | -75.4% (4.1×) |

## 2026-12-29 · 01 · One-shot CLI

Blood 0.0.26 took over argument parsing, help, version, and display of streamed
NDJSON events. Each invocation still launched the full Node backend.

| Median of 10 | Node | Blood + Node |
| --- | ---: | ---: |
| First output (ms) | 462.96 | 458.82 |
| Elapsed (ms) | 609.48 | 604.69 |
| CPU (ms) | 646.82 | 631.55 |
| Peak RSS (MiB) | 133.00 | 128.69 |

The two paths had similar costs. Both started the agent for each invocation.
[Samples](blood-results/run-1798566465400158227.json)

## 2026-12-29 · 02 · Native terminal

Blood took over terminal rendering, UTF-8 input editing, history, streaming,
resize and interrupt handling. Each message launched a new Node process.
The first request obtained the backend's Session id for subsequent turns.

| Median of 5 | Ink | Blood + Node per turn |
| --- | ---: | ---: |
| Prompt visible (ms) | 567.45 | 0.91 |
| Idle before chat (MiB) | 151.04 | 2.55 |
| First reply (ms) | 144.46 | 498.49 |
| Second reply (ms) | 70.41 | 388.34 |
| Peak RSS (MiB) | 166.60 | 135.15 |

Deferring Node startup made the prompt appear quickly. Each subsequent reply
still paid the startup cost. [Samples](blood-results/tui-1798567374882293676.json)

## 2026-12-29 · 03 · Persistent core

The TUI starts `milo run --stdio` on the first message. The same process handles
later turns, cancellation and Session resets. Shutdown closes the runtime.
The benchmark included the previous binary again in the same rotation.

| Median of 5 | Blood per turn | Blood persistent | Ink |
| --- | ---: | ---: | ---: |
| Prompt visible (ms) | 0.89 | 0.88 | 599.30 |
| Idle before chat (MiB) | 2.55 | 2.57 | 148.14 |
| Idle after first reply (MiB) | 2.57 | 126.59 | 162.94 |
| First reply (ms) | 500.71 | 507.24 | 145.51 |
| Second reply (ms) | 377.11 | 45.19 | 70.92 |
| CPU for two turns (ms) | 1135.61 | 692.04 | 1465.59 |
| Peak RSS (MiB) | 130.91 | 133.82 | 164.48 |

Second reply latency fell 88% and CPU time fell 39% relative to spawning Node
per turn. Keeping the process alive added 124 MiB of idle RSS after the first
reply. [Samples](blood-results/paired-tui-1798567988879304589.json)

## Reading and extending the log

The Linux benchmark uses fresh temporary homes and a loopback provider with
fixed output (20 ms between chunks in the text fixture; no artificial chunk
delay in the multi-round agent fixture). No paid model is involved. TUI reply
times start at Enter and end at the last visible word. Prompt time excludes
model initialization in lazy modes. RSS sums the client and its descendants
from procfs at roughly 5 ms intervals. Shared pages can count twice and brief
peaks can be missed. CPU includes waited children. Real network and inference
times will change these numbers.

For each milestone, run the relevant scenarios on the same machine, then use
`python3 scripts/record-blood.py "Milestone name" bench-results/<report>.json`
to append a table and preserve the raw report. Add the behavior change, validation
and limitations alongside it. Keep old measurements even when a metric regresses.
Local scratch runs stay in the ignored bench-results directory. CI archives its
own results separately to keep runner noise out of this history.

## 2026-12-29 · 04 · HTTP and SSE, one-shot

| Median of 10 | Node | Blood + Node | Node direct | Blood direct |
| --- | ---: | ---: | ---: | ---: |
| First output (ms) | 460.39 | 466.29 | 63.79 | 6.29 |
| Elapsed (ms) | 607.18 | 613.52 | 126.14 | 67.97 |
| CPU (ms) | 629.87 | 638.33 | 80.13 | 6.87 |
| Peak RSS (MiB) | 129.58 | 135.17 | 60.12 | 12.19 |

[Samples](blood-results/run-direct-1798568687518560013.json)

The direct client builds requests and decodes SSE in Blood. It uses the system
curl executable for HTTP and TLS. OpenAI Chat Completions, OpenAI Responses and
Anthropic Messages are available in text mode. The agent remains the default.

Compare the two direct columns for the same one-message workload. The Node
driver bundles Milo's existing OpenAI provider. The Blood path includes the
curl subprocess. Both stream the same three text fragments from the local
Chat Completions fixture. The first visible output went from 63.79 to 6.29 ms
and sampled peak RSS fell from 60.12 to 12.19 MiB. This includes cold startup.
The first two columns include the full agent and provide context only.

Local tests covered split UTF-8, multiline SSE, incremental output before the
final event, interrupted streams, provider and HTTP errors, redirect refusal,
and trusted and untrusted test certificates. No live account was exercised.

## 2026-12-29 · 04 · HTTP and SSE, interactive chat

| Median of 5 | Node | Blood + Node | Blood direct |
| --- | ---: | ---: | ---: |
| Prompt visible (ms) | 555.52 | 0.89 | 0.90 |
| Idle before chat (MiB) | 148.97 | 2.66 | 2.65 |
| Idle after first reply (MiB) | 162.56 | 127.38 | 2.69 |
| First reply (ms) | 146.12 | 518.33 | 46.15 |
| Second reply (ms) | 69.47 | 44.40 | 25.84 |
| CPU (ms) | 1433.60 | 676.99 | 13.97 |
| Peak RSS (MiB) | 164.74 | 135.07 | 12.25 |

[Samples](blood-results/tui-direct-1798568718152973109.json)

The first two paths use the full agent. Direct chat keeps only text history in
memory, skips storage, tool execution, attachments and reasoning blocks, and
starts curl for each request. Its 2.69 MiB idle RSS excludes curl once the
request finishes. The supported interactions include follow-up questions,
Ctrl+C and /clear. The TUI checks run with a deliberately missing Node backend
in direct mode to catch any fallback.

Reproduce the two tables with `python3 scripts/bench-blood.py --native --runs 10`
and `python3 scripts/bench-blood.py --native --tui --runs 5`. The fixture uses
OpenAI Chat Completions. The other two formats have protocol tests only.

## 2026-12-29 · 05 · Agent loop and tool calls

| Median of 10 | Node loop | Blood loop |
| --- | ---: | ---: |
| First output (ms) | 181.78 | 18.75 |
| Elapsed (ms) | 188.71 | 19.82 |
| CPU (ms) | 222.19 | 18.25 |
| Peak RSS (MiB) | 83.12 | 12.34 |

[Samples](blood-results/agent-1798569277604393980.json)

**Hypothesis.** Moving the multi-round agent loop, streamed tool-call assembly,
and read-only filesystem tools (`list_dir`, `read_file`) into Blood should keep
startup, CPU time, and peak memory close to the direct client from stage 04,
even when a turn spans three provider HTTP rounds and executes real filesystem
calls, without regressing text-only native chat.

**Method.** The benchmark runs paired one-shot turns (`--agent`, 10 measured
runs after 1 discarded warmup) against a local loopback OpenAI Chat Completions
fixture ([blood_agent_fixture.py](../scripts/blood_agent_fixture.py)) with
`MILO_NATIVE_ROOT` confined to a fresh temporary workspace containing
`note.txt`. The baseline ([bench-blood-agent.ts](../scripts/bench-blood-agent.ts))
bundles Milo's real `runAgent` loop, `OpenAIProvider`, and `ToolRegistry` with
`listDirTool` and `readFileTool` under Node. The Blood side runs the compiled
release binary (`954 KB`, up from `761 KB` in stage 04) with `MILO_BACKEND`
pointed at a nonexistent path so any fallback fails immediately. Each turn
completes three provider rounds: round 1 streams a fragmented `list_dir` call,
round 2 verifies the listing result and streams a fragmented `read_file` call,
and round 3 verifies the file contents and streams the final answer.

**Results.** Across the three-round tool turn, the Blood loop cut median time
to first visible output by 89.7% (181.78 to 18.75 ms), total elapsed time by
89.5% (188.71 to 19.82 ms), CPU time by 91.8% (222.19 to 18.25 ms), and peak
RSS by 85.2% (83.12 to 12.34 MiB). Even though the Blood client currently
spawns one `curl` subprocess per provider round (three per turn), observed
peak RSS stayed at 12.34 MiB (note that 5 ms procfs sampling can miss brief
transient peaks).

**Validation.** Beyond the benchmark fixture, the Blood suite passed `blood check`,
`blood lint` (0 findings), 32 Blood unit tests, 38 CLI integration checks, and
50 native integration checks. An external multi-wire suite
([check-blood-agent.py](../scripts/check-blood-agent.py)) verified sequential
and batched tool calls across all three supported provider wires (OpenAI Chat
Completions, Anthropic Messages, and OpenAI Responses), path-traversal
rejection outside `MILO_NATIVE_ROOT`, unknown tool rejection, malformed JSON
tool arguments, repeated-action stall pausing (after 6 identical rounds), and
the round cap (`NATIVE_MAX_ROUNDS = 12`).

**Limitations.** Native tool calling is opt-in via `MILO_NATIVE_TOOLS` and
currently covers only read-only `list_dir` and `read_file` confined to
`MILO_NATIVE_ROOT` (with symlink and non-regular-file rejection). Write, shell,
and network tools, permission prompts, Session persistence, memory, and MCP
remain in the Node backend, which is still the default path. Benchmarks use a
zero-inference loopback fixture; real provider network latency and model
generation time will dominate wall-clock time in production.

Reproduce with `python3 scripts/bench-blood.py --agent --runs 10`.

## 2026-12-29 · 05 · Text-only regression control

| Median of 10 | Previous Blood | Blood direct |
| --- | ---: | ---: |
| First output (ms) | 6.36 | 6.42 |
| Elapsed (ms) | 67.96 | 68.09 |
| CPU (ms) | 6.85 | 7.05 |
| Peak RSS (MiB) | 12.23 | 12.34 |

[Samples](blood-results/text-control-1798569279658842793.json)

Comparing the stage-04 release binary (`761 KB`) against the stage-05 binary
(`954 KB`) on the unchanged one-shot text workload (`MILO_NATIVE_TOOLS` unset)
shows small differences: +0.06 ms to first output, +0.13 ms elapsed, +0.20 ms
CPU, and +0.11 MiB median peak RSS (with higher sampled RSS in 9 of 10 paired
runs, median paired increase ~0.10 MiB — practically small, consistent with the
larger binary footprint).
Reproduce with `python3 scripts/bench-blood.py --previous .tools/before-loop/milo-blood --runs 10`.

## 2026-12-29 · 06 · Native config and base system prompt

| Median of 10 | Node (config.yml) | Blood (config.yml) |
| --- | ---: | ---: |
| First output (ms) | 509.95 | 6.82 |
| Elapsed (ms) | 542.56 | 8.26 |
| CPU (ms) | 692.06 | 7.52 |
| Peak RSS (MiB) | 130.22 | 12.28 |

[Samples](blood-results/stage06-1798570866418053970.json)

**Scope & method.** Opt-in `MILO_NATIVE=1` reads `$MILO_HOME/config.yml` (YAML
or JSON), resolves built-in presets and credentials, and loads Milo's base
system prompt plus optional workspace rules (`AGENTS.md` / `CLAUDE.md`). Both
sides read the same YAML `config.yml` pointing at a local loopback OpenAI
fixture that rejects requests missing a `system` message.
Reproduce with `python3 scripts/bench-blood-m678.py --stage 06 --runs 10`.

**Interpretation & caveat.** Blood cut cold-start first output by 98.7%
(509.95 to 6.82 ms), CPU by 98.9% (692.06 to 7.52 ms), and peak RSS by 90.6%
(130.22 to 12.28 MiB). Note that Node `milo run` still initializes Milo's full
runtime (memory store, skills, and complete tool registry), whereas Blood
`MILO_NATIVE=1` initializes only config, system prompt, and Session persistence.

## 2026-12-29 · 07 · Native Sessions and disk persistence

| Median of 10 | Node (2-turn Session) | Blood (2-turn Session) |
| --- | ---: | ---: |
| First output (ms) | 386.20 | 6.68 |
| Elapsed (ms) | 932.41 | 15.58 |
| CPU (ms) | 1193.61 | 14.13 |
| Peak RSS (MiB) | 132.65 | 12.70 |

[Samples](blood-results/stage07-1798570877614951451.json)

**Scope & method.** Each sample runs two sequential one-shot invocations sharing
one fresh `$MILO_HOME`: `run "First turn."` creates and writes a Session JSON
record under `$MILO_HOME/sessions/`, and `run --continue "Second turn."` loads
the latest Session from disk and replays turn 1's transcript. The fixture fails
turn 2 if turn 1's assistant reply is absent. `First output (ms)` measures turn
2; `Elapsed` and `CPU` sum both turns; `Peak RSS` is the max across both turns.
Reproduce with `python3 scripts/bench-blood-m678.py --stage 07 --runs 10`.

**Interpretation & limitations.** Blood completed both persisted turns in 15.58 ms
total elapsed time (-98.3% vs 932.41 ms) and 14.13 ms total CPU (-98.8% vs
1193.61 ms), at 12.70 MiB peak RSS (-90.4%). Session persistence uses atomic
temp-file rename (`write_atomic`) and Milo's `SessionRecord` schema, but does
not yet take `proper-lockfile` concurrent-writer locks or preserve TypeScript-only
fields (`scope`, `project`, `summary`, `attachments`) when rewriting an existing
Node-created Session.

## 2026-12-29 · 08 · Write, edit, search and shell agent loop

| Median of 10 | Node (write/shell loop) | Blood (write/shell loop) |
| --- | ---: | ---: |
| First output (ms) | 228.94 | 34.41 |
| Elapsed (ms) | 285.69 | 35.59 |
| CPU (ms) | 348.26 | 32.71 |
| Peak RSS (MiB) | 97.23 | 12.62 |

[Samples](blood-results/stage08-1798570881784439405.json)

**Scope & method.** Paired 5-round coding turn against a local loopback fixture
executing four real tools in sequence inside a fresh workspace: `write_file`
(`draft.txt`), `edit_file` (`old_string` -> `new_string`), `grep` (`GAMMA-91`),
and `shell_command` (`cat draft.txt`), followed by the final streamed answer.
The Node baseline ([bench-blood-write-agent.ts](../scripts/bench-blood-write-agent.ts))
is a minimal esbuild bundle containing only `runAgent`, `OpenAIProvider`, and
Milo's 7 tools (excluding full CLI startup, memory, and skills). Blood runs the
1.3 MB release binary with `MILO_NATIVE_TOOLS=all --yolo`.
Reproduce with `python3 scripts/bench-blood-m678.py --stage 08 --runs 10`.

**Interpretation, validation & limitations.** Even against the stripped-down
Node `runAgent` bundle and while spawning five `curl` subprocesses plus
`/bin/sh -c 'cat draft.txt'`, Blood cut elapsed time by 87.5% (285.69 to
35.59 ms), CPU by 90.6% (348.26 to 32.71 ms), and observed peak RSS by 87.0%
(97.23 to 12.62 MiB). All tool calls pass through `evaluate_permission`
(`Ask` / `Auto` / `Unrestricted`), failing closed in non-interactive `Ask` mode
and prompting inline in the interactive TUI. Validation passed `blood check`,
`blood lint` (0 findings), 64 Blood unit tests, 38 CLI integration checks, 78
native integration checks, and all P1 protocol/NDJSON/SSE probes in
[check-blood-agent.py](../scripts/check-blood-agent.py). Known security limits:
filesystem confinement still uses `lstat` walks rather than pinned `openat`
directory descriptors, and `shell_command` confines only `cwd` without bubblewrap
sandboxing; keep native write/shell opt-in (`MILO_NATIVE_TOOLS`) until kernel
confinement and sandboxing are added.

## 2026-12-29 · 10 · Native HTTP one-shot (no curl)

| Median of 10 | Node | Blood + Node | Node direct | Blood direct |
| --- | ---: | ---: | ---: | ---: |
| First output (ms) | 483.60 | 479.04 | 65.74 | 1.51 |
| Elapsed (ms) | 634.09 | 629.30 | 129.40 | 62.33 |
| CPU (ms) | 667.08 | 654.79 | 83.75 | 1.36 |
| Observed Peak RSS (MiB) | 132.98 | 136.60 | 59.88 | 3.15 |

[Samples](blood-results/run-direct-1798574070786456068.json)

**Scope & method.** Replaces the per-round `curl` subprocess on loopback
`http://` endpoints with a native Blood HTTP/1.1 streaming client
([native_http.blood](../blood/native_http.blood)) built on `std.sys.Net`
with chunked + `Content-Length` framing, 3xx redirect refusal, bounded headers
(`64 KiB`), and keep-alive connection pooling (`NativeHttpPool`). Because
Blood 0.0.26's standalone `std-store` does not yet bundle `pkg/tls`, `https://`
endpoints cleanly fall back to `curl` with identical security rules.
Reproduce with `python3 scripts/bench-blood.py --native --runs 10`.

**Results vs stage 04 (`curl`).** Dropping `curl` cut cold-start time to first
output by 76.0% (6.29 to 1.51 ms — 43.5× faster than Node direct), CPU time by
80.2% (6.87 to 1.36 ms — 61.6× less than Node direct), and observed peak RSS by
74.2% (12.19 to 3.15 MiB — 19.0× less than Node direct).

## 2026-12-29 · 10 · Native HTTP 3-round agent loop (keep-alive)

| Median of 10 | Node loop | Blood loop |
| --- | ---: | ---: |
| First output (ms) | 192.85 | 2.77 |
| Elapsed (ms) | 201.86 | 3.10 |
| CPU (ms) | 248.93 | 1.51 |
| Observed Peak RSS (MiB) | 83.70 | 0.05* |

[Samples](blood-results/agent-1798574073776153149.json)

*Sampling artifact note:* Because the entire 3-round tool turn finished in
3.10 ms median wall time, it completed faster than the 5 ms `procfs` RSS
polling interval in [bench-blood.py](../scripts/bench-blood.py), yielding an
artificially low `0.05 MiB` reading. True resident footprint is ~3.15–3.73 MiB
as measured in the longer one-shot, TUI, and 5-round write/shell runs. Relative
to stage 05 (3× `curl`), elapsed time fell 84.4% (19.82 to 3.10 ms, 65.1× faster
than Node `runAgent`) and CPU fell 91.7% (18.25 to 1.51 ms, 164.9× less than Node).

## 2026-12-29 · 10 · Native HTTP 5-round write/shell loop (fixed Node prompt)

| Median of 10 | Node (write/shell loop) | Blood (write/shell loop) |
| --- | ---: | ---: |
| First output (ms) | 242.40 | 6.99 |
| Elapsed (ms) | 309.66 | 7.77 |
| CPU (ms) | 370.16 | 4.32 |
| Observed Peak RSS (MiB) | 97.38 | 3.73 |

[Samples](blood-results/stage08-1798574077986959873.json)

Re-run of stage 08 after fixing the Node driver argument index in
[bench-blood-write-agent.ts](../scripts/bench-blood-write-agent.ts) (so both
clients receive the exact same user prompt) and enabling native HTTP keep-alive
plus all P1 re-audit fixes (strict JSON validation before permissions,
`shell_command` environment allowlist scrubbing provider keys, `write_atomic`,
exact `(cwd, command)` shell approval scope, native Session isolation under
`<milo_home>/sessions/native`, and per-tool side-effect checkpointing). Compared
to stage 08 with 5× `curl`, elapsed time fell 78.2% (35.59 to 7.77 ms, 39.9×
faster than Node), CPU fell 86.8% (32.71 to 4.32 ms, 85.7× less than Node), and
observed peak RSS fell 70.4% (12.62 to 3.73 MiB, 26.1× less than Node).

## 2026-12-29 · 09+10 · Interactive TUI (Markdown + native HTTP, no curl)

| Median of 5 | Node | Blood + Node | Blood direct |
| --- | ---: | ---: | ---: |
| Prompt visible (ms) | 570.40 | 0.99 | 1.12 |
| Idle before chat (MiB) | 152.24 | 3.17 | 3.19 |
| Idle after first reply (MiB) | 165.89 | 135.50 | 3.27 |
| First reply (ms) | 152.50 | 527.34 | 41.35 |
| Second reply (ms) | 77.48 | 46.14 | 21.27 |
| CPU (ms) | 1461.09 | 704.92 | 2.63 |
| Observed Peak RSS (MiB) | 167.29 | 138.24 | 3.27 |

[Samples](blood-results/tui-direct-1798574119743125851.json)

Adds terminal Markdown rendering with syntax-highlighted fenced code blocks
([tui_markdown.blood](../blood/tui_markdown.blood)), `PageUp`/`PageDown`
scrollback with status indicator, and interactive fuzzy `/sessions` picker
([tui_widgets.blood](../blood/tui_widgets.blood)) alongside native HTTP
keep-alive. Despite rendering Markdown on every streamed frame, two interactive
turns used 2.63 ms total CPU (-81.2% vs stage 04's 13.97 ms with `curl`, and
-99.8% vs Ink's 1461.09 ms) and 3.27 MiB peak RSS (-73.3% vs stage 04's 12.25
MiB, -98.0% vs Ink's 167.29 MiB). Release binary size is `1.48 MB`
(`1,477,496` bytes); validation passed `blood check`, `blood lint` (0 findings),
89 Blood unit tests, 38 CLI integration checks, 78 native integration checks,
and all protocol/agent probes.

## 2026-12-29 · 11 · Native lexical memory and cross-run recall

| Median of 10 | Node (memory loop) | Blood (memory loop) |
| --- | ---: | ---: |
| First output (ms) | 377.42 | 1.65 |
| Elapsed (ms) | 919.49 | 4.78 |
| CPU (ms) | 1184.61 | 2.96 |
| Observed Peak RSS (MiB) | 134.56 | 3.58 |

[Samples](blood-results/stage11-1798575074941541753.json)

**Scope & method.** Adds an integer-scaled BM25 lexical memory store with EN/PT
stopwords and Latin-1 accent folding ([native_memory.blood](../blood/native_memory.blood)),
durable atomic storage under `<milo_home>/memory/native.json`, `remember`/`recall`
tools, automatic top-5 recall injection into the system prompt, and
turn-preserving context compaction ([native_compaction.blood](../blood/native_compaction.blood))
that never splits `tool_call`/`tool_result` pairs. Each sample runs two
sequential invocations against a fresh `$MILO_HOME` (`sessions.generateTitles: false`,
`memory.derive: false`): turn 1 persists a preference via `remember`, and turn 2
verifies the recalled fact (`sa-east-1`) appears in the outbound request.
Reproduce with `python3 scripts/bench-blood-m1112.py --stage 11 --runs 10`.

**Results & limitations.** Blood completed both invocations in 4.78 ms total
elapsed time (-99.5%, 192.4× faster than Node's 919.49 ms), 2.96 ms total CPU
(-99.8%, 400.2× less CPU), and 3.58 MiB observed peak RSS (-97.3%, 37.6× less
memory). Native memory is lexical-only (no vector embeddings or LLM-derived
fact extraction yet) and uses its own JSON store rather than Milo's SQLite DB.

## 2026-12-29 · 12 · Native MCP stdio JSON-RPC 2.0 client

| Median of 10 | Node (MCP stdio) | Blood (MCP stdio) |
| --- | ---: | ---: |
| First output (ms) | 214.46 | 19.92 |
| Elapsed (ms) | 229.70 | 24.15 |
| CPU (ms) | 263.25 | 22.52 |
| Observed Peak RSS (MiB) | 93.89 | 14.68 |

[Samples](blood-results/stage12-1798575116276067634.json)

**Scope & method.** Adds a native stdio JSON-RPC 2.0 MCP client
([native_mcp.blood](../blood/native_mcp.blood)) reading `<milo_home>/mcp.json`,
expanding `${VAR}` env references with strict credential isolation, ignoring
untrusted server `readOnlyHint` annotations in favor of the user's `readOnly`
allowlist, gating non-read-only MCP calls through `evaluate_mcp_permission`,
and reaping child processes cleanly on timeout or exit. Both sides spawn the
exact same local Python 3 mock MCP server, run `initialize` -> `tools/list` ->
`tools/call` (`ping`) -> final streamed answer -> clean shutdown. The Node
baseline ([bench-blood-mcp.ts](../scripts/bench-blood-mcp.ts)) is a minimal
esbuild bundle containing only `McpClient`, `runAgent`, and `OpenAIProvider`.
Reproduce with `python3 scripts/bench-blood-m1112.py --stage 12 --runs 10`.

**Results & final status.** Even including the shared Python 3 MCP server
subprocess (~11 MiB RSS), Blood cut elapsed time by 89.5% (229.70 to 24.15 ms,
9.5× faster), CPU by 91.4% (263.25 to 22.52 ms, 11.7× less), and observed peak
RSS by 84.4% (93.89 to 14.68 MiB, 6.4× less). Final release binary size is
`1.7 MB`; validation passed `blood check`, `blood lint` (0 findings), 105 Blood
unit tests, 38 CLI integration checks, 94 native integration checks, and all
protocol/agent probes. Native mode remains opt-in (`MILO_NATIVE=1`) while
default `milo-blood` preserves full Node parity for browser/computer-use,
OAuth/Google, embeddings, and bubblewrap sandboxing.

## 2026-12-29 · W1 · Native HTTP/SSE API server (milo-blood serve)

| Median of 5 | Node (`milo web`) | Blood (`milo-blood serve`) | Delta |
| --- | ---: | ---: | ---: |
| Startup to listening (ms) | 347.12 | 1.09 | -99.7% (318.5×) |
| Idle RSS (MiB) | 103.38 | 3.51 | -96.6% (29.5×) |
| Warm RSS after 10 reqs (MiB) | 108.80 | 3.64 | -96.7% (29.9×) |
| Status API latency (ms) | 4.60 | 0.25 | -94.6% (18.4×) |

[Samples](blood-results/w1-serve-1798582060114230840.json)

**Scope & method.** Paired comparison ([bench-blood-serve.py](../scripts/bench-blood-serve.py))
of five fresh server startups (`--host 127.0.0.1 --port 0`) against a temporary
`$MILO_HOME` (`memory.derive: false`, `sessions.generateTitles: false`),
measuring startup latency until the bound port is printed, idle RSS, median
latency across 10 warm status requests (`POST /api/overview` on Node `milo web`
vs `GET /api/status` on Blood `milo-blood serve`), and warm RSS afterward.
Reproduce with `python3 scripts/bench-blood-serve.py --runs 5`.

**Hardening & caveats.** Includes all W1.5 security and durability fixes from
the joint audit: duplicate `Host`/`Origin` rejection (`400`), exact bound-port
`Origin` allowlisting (+ optional `--allow-origin`), `Content-Type: application/json`
enforcement (`415`), monotonic deadlines, cooperative `SIGTERM` and client
disconnect cancellation (including non-blocking `curl` polling), persisting
`ToolResult` before emitting `tool-end`, strict CRLF/UTF-8 framing, and
consistent `{"session": ...}` envelopes. Validation passed `blood check`,
`blood lint` (0 findings), 111 Blood unit tests, 38 CLI integration checks, and
118 native integration checks (`1.8 MB` release binary). Caveat: Node `milo web`
also initializes WebSocket, static SPA assets, skills, and device pairing, while
## 2026-12-29 · W3 · Full Settings parity & persistence APIs

| Median of 5 | Node (`milo web`) | Blood (`milo-blood serve`) | Delta |
| --- | ---: | ---: | ---: |
| Startup to listening (ms) | 348.78 | 1.04 | -99.7% (335.4×) |
| Idle RSS (MiB) | 103.29 | 3.66 | -96.5% (28.2×) |
| Warm RSS after 10 reqs (MiB) | 108.46 | 3.79 | -96.5% (28.6×) |
| Status API latency (ms) | 4.46 | 0.28 | -93.7% (15.9×) |
| Web UI + 10-section Settings payload (KiB) | 1129.6 | 160.0 | -85.8% (7.1×) |

[Samples](blood-results/w3-settings-1798584714154906094.json)

**Scope & security audit.** Adds full 10-section Settings parity
([native_settings_api.blood](../blood/native_settings_api.blood),
[native_web_ui.blood](../blood/native_web_ui.blood)): Provider & model
CRUD + reasoning effort + system prompt persisted atomically to `config.yml`,
API keys in `secrets.json` (never echoed, automatically cleared if a provider's
`baseUrl` changes without a new key), Appearance with all 13 official Milo
color palettes + live Display preview, Tools switches + limits, live MCP
reload/toggle, Skills scanner (`SKILL.md` with symlink/entry bounds), Memory
add/edit/forget with staged rollback on save failure, Permissions
(`Ask`/`Auto`/`Unrestricted`, respecting explicit CLI `--mode` precedence),
Sessions rename/delete + compaction config, and Web runtime readout. Audited by
GPT Astra 6.3 medium with all P1 security/durability findings resolved before
final build (`2.1 MB` release binary; `blood check` OK, `blood lint` 0 findings,
123 unit tests, 38 CLI integration checks, 143 native integration checks, and
5 headless Chrome visual checks).

## 2026-12-29 · W2 · Embedded Web Chat UI (`GET /`)

| Metric | React + Vite (`web/dist`) | Blood (`milo-blood serve` `GET /`) | Delta |
| --- | ---: | ---: | ---: |
| Payload size (bytes) | 1,156,661 | 62,464 | -94.6% (18.5×) |
| `GET /` serve latency (median of 10, ms) | — | 0.35 | — |

**Scope & validation.** Embeds a self-contained, zero-CDN Web Chat UI
([native_web_ui.blood](../blood/native_web_ui.blood)) directly inside the
`1.87 MB` (`1,871,544` bytes) `milo-blood` release binary, served at `GET /`
with strict CSP, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
Includes Sessions sidebar, status header (`Ask` / `Auto` / `Unrestricted`),
XSS-safe Markdown renderer, collapsible tool cards, and streaming SSE via
`fetch` + `AbortController`. Validation passed `blood check`, `blood lint`
(0 findings), 112 Blood unit tests, `node --check` on the embedded script, 38
CLI integration checks, and 123 native integration checks. Caveat: `web/dist`
covers Milo's full multi-screen React app (GenUI, Email, Routines, Crew,
Analytics, Settings, FolderInspector), while W2 covers core chat, Sessions,
Markdown, and tool cards.

## 2026-12-29 · 16–25 · Full 100% Blood parity

| Median of 5 | Node (`milo web`) | Blood (`milo-blood serve`) | Delta |
| --- | ---: | ---: | ---: |
| Startup to listening (ms) | 348.25 | 1.16 | -99.7% (300.2×) |
| Idle RSS (MiB) | 102.00 | 4.41 | -95.7% (23.1×) |
| Warm RSS after 10 reqs (MiB) | 107.41 | 4.56 | -95.8% (23.6×) |
| Status API latency (ms) | 4.15 | 0.26 | -93.7% (16.0×) |
| Full multi-view Web UI payload (KiB) | 1129.6 | 277.7 | -75.4% (4.1×) |

[Samples](blood-results/m25-serve-1798594519510753632.json)

**Scope & validation.** Completes milestones 16 through 25 across `50,841` lines
of Blood in `blood/` compiled into a single `3.2 MiB` (`3,300,688` bytes)
native binary with zero Node.js runtime dependency:
- ChatGPT Codex OAuth & multi-account switching ([native_chatgpt_auth.blood](../blood/native_chatgpt_auth.blood))
- Interactive Web tool approvals, server-side cancel & non-blocking control loop ([native_server.blood](../blood/native_server.blood))
- Native `git`, `apply_patch` & Web Folder Inspector ([native_workspace_tools.blood](../blood/native_workspace_tools.blood))
- Native `fetch_url`, `web_search`, `view_image` & `bwrap` workspace sandbox ([native_web_tools.blood](../blood/native_web_tools.blood))
- Native `read_skill`, Routines, Task Lists (`todo`) & Web views ([native_automation.blood](../blood/native_automation.blood))
- Hybrid semantic memory (cosine embeddings + `memory.derive`), Turn Analytics & Traces ([native_analytics.blood](../blood/native_analytics.blood))
- Native Telegram & Discord gateways (`milo-blood gateway`) ([native_gateways.blood](../blood/native_gateways.blood))
- Grant-gated Gmail & read-only Drive tools + Email Web UI ([native_google.blood](../blood/native_google.blood))
- Loopback Browser CDP, Computer Use, Crew & XSS-safe GenUI blocks ([native_browser_crew.blood](../blood/native_browser_crew.blood))
- Device pairing (SHA-256 `devices.json`), authenticated `--allow-lan` bind, TLS status & `milo-blood.service` installer ([native_pairing.blood](../blood/native_pairing.blood))
- Native RFC 6455 WebSocket `/ws` & Milo Protocol v21 for iOS (`POST /pair/claim`, `GET /ws`) ([native_ws.blood](../blood/native_ws.blood))

All checks passed on the final binary (`3.3 MiB`, `3,381,584` bytes): `blood check` OK, `blood lint` `0`
findings, `189` Blood unit tests (`0` failed), `38` CLI integration checks,
`234` native integration checks, `scripts/check-blood-providers.py` (including
local TLS trust), `scripts/check-blood-agent.py`, `node --check` on the live
served `GET /` `<script>`, and a read-only boot check against `~/.milo/config.yml`
confirming automatic `401` enforcement when `gateways.web` is configured.
Transport note: `http://` runs on Blood's native TCP keep-alive client while
`https://` uses `curl --config -` over stdin until standalone Blood `std-store`
bundles `pkg/tls`.

## 2026-12-30 · Simulated large-session scaling benchmarks

Paired loopback runs comparing the persistent Node core (`dist/bin/cli.js run --stdio --mode yolo`)
against the native Blood HTTP/SSE server (`blood/milo-blood serve --host 127.0.0.1 --port 0 --mode yolo`)
on the same host (`Linux x86_64`, Python 3.12, Node 22, Blood `v0.0.26` release binary).
Both paths ran against a fresh temporary `$MILO_HOME` and workspace with `memory.derive: false`,
`sessions.generateTitles: false`, and zero artificial SSE chunk delay.

### Initial large-session sweep

| Scenario | Metric | Node (`run --stdio`) | Blood (`serve`) | Delta |
| --- | --- | ---: | ---: | ---: |
| `multi_turn_50` (50 turns, 100 msgs) | Total elapsed (ms) | 1808.73 | 129.79 | -92.8% (13.9×) |
| `multi_turn_50` | Turn median / p95 (ms) | 24.48 / 28.35 | 1.94 / 2.49 | -92.1% (12.6×) |
| `multi_turn_50` | CPU (ms) | 2000.00 | 30.00 | -98.5% (66.7×) |
| `multi_turn_50` | Peak RSS (MiB) | 132.32 | 4.15 | -96.9% (31.9×) |
| `multi_turn_50` | Session on disk (KiB) | 45.4 | 35.3 | -22.2% |
| `large_context_18_turns` (~8 KB prompt + ~16 KB SSE) | Total elapsed (ms) | 1643.48 | 96.62 | -94.1% (17.0×) |
| `large_context_18_turns` | Turn median / p95 (ms) | 57.15 / 88.00 | 3.88 / 6.80 | -93.2% (14.7×) |
| `large_context_18_turns` | CPU (ms) | 1650.00 | 30.00 | -98.2% (55.0×) |
| `large_context_18_turns` | Peak RSS (MiB) | 139.38 | 6.59 | -95.3% (21.2×) |
| `large_context_18_turns` | Compactions / final msgs | 0 / 36 | 1 / 11 | — |
| `large_context_18_turns` | Session on disk (KiB) | 427.9 | 121.7 | -71.6% |
| `multi_turn_tools_10x3` (30 tool calls, 40 reqs) | Total elapsed (ms) | 1089.29 | 57.78 | -94.7% (18.9×) |
| `multi_turn_tools_10x3` | Turn median / p95 (ms) | 53.79 / 68.09 | 4.93 / 5.37 | -90.8% (10.9×) |
| `multi_turn_tools_10x3` | CPU (ms) | 1190.00 | 10.00 | -99.2% (119.0×) |
| `multi_turn_tools_10x3` | Peak RSS (MiB) | 126.81 | 3.86 | -97.0% (32.9×) |
| `multi_turn_tools_10x3` | Session on disk (KiB) | 25.3 | 13.2 | -47.8% |

[Samples](blood-results/large-sessions-20261230.json)

### Heavy stress sweep

| Scenario | Metric | Node (`run --stdio`) | Blood (`serve`) | Delta |
| --- | --- | ---: | ---: | ---: |
| `multi_turn_200` (200 turns, 400 msgs) | Total elapsed (ms) | 7132.42 | 556.35 | -92.2% (12.8×) |
| `multi_turn_200` | Turn median / p95 / max (ms) | 31.86 / 41.92 / 564.26 | 2.59 / 3.42 / 3.89 | -91.9% (12.3×) |
| `multi_turn_200` | CPU (ms) | 7040.00 | 250.00 | -96.4% (28.2×) |
| `multi_turn_200` | Peak RSS (MiB) | 204.25 | 5.68 | -97.2% (36.0×) |
| `multi_turn_200` | Wire sent total / max (MiB / KiB) | 38.84 / 305.5 | 21.01 / 211.8 | -45.9% total |
| `multi_turn_200` | Session on disk (KiB) | 259.3 | 219.3 | -15.4% |
| `huge_context_40_turns` (~16 KB prompt + ~32 KB SSE, ~1.92 MB raw) | Total elapsed (ms) | 4786.28 | 172.08 | -96.4% (27.8×) |
| `huge_context_40_turns` | Turn median / p95 / max (ms) | 105.79 / 174.92 / 527.71 | 4.11 / 4.66 / 5.01 | -96.1% (25.7×) |
| `huge_context_40_turns` | CPU (ms) | 4880.00 | 70.00 | -98.6% (69.7×) |
| `huge_context_40_turns` | Peak RSS (MiB) | 219.00 | 6.34 | -97.1% (34.5×) |
| `huge_context_40_turns` | Compactions / final msgs | 0 / 80 | 7 / 11 | — |
| `huge_context_40_turns` | Wire sent total / max (MiB / KiB) | 42.73 / 2015.7 | 9.30 / 350.1 | -78.2% total |
| `huge_context_40_turns` | Session on disk (KiB) | 1888.1 | 237.9 | -87.4% |
| `heavy_tools_25x5` (125 tool calls, 150 reqs, 4 KB files) | Total elapsed (ms) | 2357.16 | 199.08 | -91.6% (11.8×) |
| `heavy_tools_25x5` | Turn median / p95 / max (ms) | 75.79 / 83.59 / 589.08 | 7.80 / 9.34 / 10.10 | -89.7% (9.7×) |
| `heavy_tools_25x5` | CPU (ms) | 2540.00 | 60.00 | -97.6% (42.3×) |
| `heavy_tools_25x5` | Peak RSS (MiB) | 192.38 | 4.47 | -97.7% (43.0×) |
| `heavy_tools_25x5` | Wire sent total / max (MiB / KiB) | 17.70 / 151.8 | 4.24 / 54.9 | -76.0% total |
| `heavy_tools_25x5` | Session on disk (KiB) | 101.9 | 56.3 | -44.8% |

[Samples](blood-results/huge-sessions-20261230.json)

### RSS growth curves (heavy stress sweep)

![RSS memory growth curves across huge_context_40_turns, multi_turn_200, and heavy_tools_25x5](blood-results/charts/rss-curves-heavy.svg)

### Strategic comparisons

#### End-to-end elapsed time across all 6 workloads

![Total elapsed time across all 6 simulated workloads](blood-results/charts/elapsed-time.svg)

#### Compute cost (CPU time) and tail latency ceiling

![Total CPU time and worst-case single turn latency on heavy workloads](blood-results/charts/cpu-and-tail-latency.svg)

#### Wire traffic and persisted Session size

![Total request bytes sent over wire and final Session file size on disk](blood-results/charts/wire-and-disk.svg)

#### Overall Blood efficiency multipliers (Node ÷ Blood)

![Blood efficiency gain multipliers across wall-clock time, CPU time, and peak RSS](blood-results/charts/efficiency-multipliers.svg)

**Observations & caveats.**
- In `huge_context_40_turns`, Blood triggered automatic compaction `7` times and
  plateaued at `6.34 MiB` RSS from turn 20 through turn 40 (`237.9 KiB` on disk,
  `350.1 KiB` max request payload, `5.01 ms` max turn latency). Node did not
  compact (`0` compaction events), reaching `219.00 MiB` peak RSS, `1888.1 KiB`
  on disk, and a `2015.7 KiB` request payload.
- Across all three heavy scenarios, Blood showed no GC-style tail spikes
  (`3.89` / `5.01` / `10.10 ms` max turn latency vs `564.26` / `527.71` / `589.08 ms` on Node).
- Caveat: Node sends Milo's full system prompt and full tool schema set on every
  request, increasing wire bytes even before compaction diverges. Both paths
  completed every turn and verified exact tool-call counts (`30` in `10x3`, `125`
  in `25x5`). No live provider or paid model was involved.

## Milestone / Parity update (PRs #20–#32)

Recent parity work merged on `main` (PRs #20–#32), plus the remaining two Email HTTP routes wired on `feat/email-unread-msg-routes`:

- **PR #20** (`c42b9c73`): `protocol: guard anthropic thinking and preserve rustfmt edition and git identity`
- **PR #21** (`c520fb11`): `browser: add loopback cdp websocket client and wire live dom actions`
- **PR #22** (`800b6df0`): `browser: add extension bridge websocket server and protocol`
- **PR #23** (`af22ab7b`): `jobs: add concurrent full-duplex process job manager`
- **PR #24** (`f7d52194`): `tools: add send_file and xss-safe panel tools`
- **PR #25** (`85178be0`): `email: add email-body, email-sort and email-assist api routes`
- **PR #26** (`13650b83`): `cli: add setup, spotlight, import, projects crud and skills remove`
- **PR #27** (`2de4c10e`): `compaction: add optional llm summary helpers with secret redaction`
- **PR #28** (`0775a7e5`): `computer: add at-spi doaction and scoped menu navigation`
- **PR #29** (`9dc5ffc0`): `ios: implement real ios_fire_trigger validation and run recording`
- **PR #30** (`7b4e46a9`): `email: add email-unread and email-message helpers with id validation`
- **PR #31** (`3d969d9c`): `browser: persist extension-state.json atomically with strict parsing`
- **PR #32** (`2bddf850`): `server: wire send_file/panel toggles and add missing web route aliases`
- **PR #33** (`95c765b8`): `email: wire /api/email-unread and /api/email-message routes and update parity log`
- **PR #34**: `browser: implement browser_screenshot via cdp ws and extension bridge`
- **PR #35**: `tools: expose job_status, job_wait, job_kill and job_input for live jobs`
- **PR #36**: `compaction: wire llm summarization with retry and deterministic fallback into runner`
- **PR #37**: `server: implement bot triggers crud, /api/hooks/<id>, crew-stop and ios_job_start`
- **PR #38**: `cli: add skills available, find parser and safe local add parity`
- **PR #39** (`3aafa16f`): `mcp: add streamable http and sse transport with session propagation`
- **PR #40** (`67715782`): `updates: implement real systemd detection, git check, update, rebuild and rollback`
- **PR #41** (`d78e560a`): `docs: update readme for native blood runtime and latest benchmarks`
- **PR #42** (`d61801e5`): `install: add blood quick install script and document curl command`

Validation (from `blood/`):
- `BLOOD_TOOLCHAIN=local blood check`: `ok: check`
- `BLOOD_DB=/tmp/native-updates-v2.db BLOOD_TOOLCHAIN=local blood test`: `ok listed=0 picked=408 executed=408 passed=408 failed=0 skipped=0 refused=0`

## 2026-12-31 · Paired benchmark rerun (`3aafa16f`)

Fresh paired runs (`--runs 6`, 1 warmup discarded, median of 5 samples) against local loopback fixtures after merging PRs #20–#39:

| Workload | Metric | Node baseline | Blood (`3aafa16f`) | Delta |
| --- | --- | ---: | ---: | ---: |
| One-shot direct text (`native`) | First output (ms) | 61.20 | 3.12 | -94.9% (19.6×) |
| One-shot direct text (`native`) | CPU (ms) | 78.83 | 3.47 | -95.6% (22.7×) |
| One-shot direct text (`native`) | Peak RSS (MiB) | 60.41 | 5.27 | -91.3% (11.5×) |
| 3-round read-only agent | Elapsed (ms) | 181.46 | 5.10 | -97.2% (35.6×) |
| 3-round read-only agent | CPU (ms) | 233.47 | 3.54 | -98.5% (66.0×) |
| Interactive TUI (2 turns) | Prompt ready (ms) | 537.22 | 1.02 | -99.8% (526.7×) |
| Interactive TUI (2 turns) | Idle RSS (MiB) | 150.10 | 4.13 | -97.2% (36.3×) |
| Interactive TUI (2 turns) | CPU total (ms) | 1374.85 | 646.99 | -52.9% (2.1×) |
| 06 · Config + system prompt | First output (ms) | 444.27 | 3.37 | -99.2% (131.8×) |
| 06 · Config + system prompt | Peak RSS (MiB) | 133.95 | 6.46 | -95.2% (20.7×) |
| 07 · Persistent 2-turn Session | Elapsed (ms) | 840.50 | 7.94 | -99.1% (105.9×) |
| 07 · Persistent 2-turn Session | Peak RSS (MiB) | 128.90 | 6.44 | -95.0% (20.0×) |
| 08 · 5-round write/edit/grep/shell | Elapsed (ms) | 245.58 | 13.86 | -94.4% (17.7×) |
| 08 · 5-round write/edit/grep/shell | Peak RSS (MiB) | 97.43 | 7.85 | -91.9% (12.4×) |
| 11 · Memory (`remember` + `recall`) | Elapsed (ms) | 832.50 | 8.71 | -99.0% (95.6×) |
| 11 · Memory (`remember` + `recall`) | Peak RSS (MiB) | 133.50 | 6.52 | -95.1% (20.5×) |
| 12 · MCP stdio (`init`+`list`+`call`) | Elapsed (ms) | 195.44 | 24.12 | -87.7% (8.1×) |
| 12 · MCP stdio (`init`+`list`+`call`) | Peak RSS (MiB) | 94.04 | 17.82 | -81.1% (5.3×) |
| Full server (`milo web` vs `serve`) | Startup (ms) | 319.17 | 1.24 | -99.6% (257.4×) |
| Full server (`milo web` vs `serve`) | Idle RSS (MiB) | 103.03 | 5.93 | -94.2% (17.4×) |
| Full server (`milo web` vs `serve`) | Warm RSS (MiB) | 107.44 | 6.41 | -94.0% (16.8×) |
| Full server (`milo web` vs `serve`) | Status latency (ms) | 4.03 | 0.27 | -93.3% (14.9×) |

Note: `blood_agent` finished in `5.10 ms` and its peak RSS sample (`0.16 MiB`) was subsampled, so it is omitted from the table above.

