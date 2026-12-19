# Tools

| Tool | Read-only | Notes |
| --- | --- | --- |
| `read_file` | yes | Line-numbered file contents; a long file comes back in pages. |
| `read_attachment` | yes | Lists this session's document attachments and reads extracted text in pages. |
| `view_image` | yes | Inspects a local png or jpeg image with the vision helper. |
| `list_dir` | yes | One directory, not recursive. |
| `glob` | yes | Files matching a pattern, most recently modified first. |
| `grep` | yes | Regex over file contents, returning `path:line: text`. |
| `todo` | — | Keeps the plan for a multi-step task: a short checklist drawn on every surface. Updates only Milo's own display, so it never asks. |
| `task_lists` | — | Named task lists kept across every session and surface; only touches Milo's own state, so it never asks. |
| `git` | yes | Read a repository: `status`, `diff`, `log`, `show` and `blame`. |
| `git_commit` | no | Stage files (or every tracked change) and commit them; asks for confirmation. |
| `read_x_post` | yes | Reads a public X post by URL through the free, unofficial FxTwitter service. |
| `fetch_url` | yes | One public http(s) URL, served back as readable text or markdown; local and private addresses are refused. Long pages come back in pages. |
| `write_file` | no | Creates or replaces a file; asks for confirmation. |
| `edit_file` | no | Exact string replacement; asks for confirmation. |
| `apply_patch` | no | Changes several files in one call, as one approval; every file and hunk is checked before anything is written. |
| `format` | no | Runs the formatter the project already has (Biome, Prettier, Ruff, Cargo or gofmt) over the changed files or one path; `check` writes nothing. |
| `remember` | — | Saves a durable fact; only touches Milo's own memory, so it never asks. |
| `memories` | — | The notes Milo keeps, the same store `/memory` shows: list, page, edit, forget. Only Milo's own state; `edit` and `forget` ask. |
| `instructions` | no | Lists, adds, or removes standing rules in `~/.milo/AGENTS.md` or the project's `AGENTS.md`; `add` and `remove` ask. |
| `recall` | yes | Which past session a question is about, and what it was about. Each hit also names, by id, what it is tied to — the routine whose run it was, the project it worked in, the jobs it started — so the context is followed a hop at a time instead of searched again. |
| `search_history` | yes | Term search over Milo's own past turns, reasoning and tool calls included. |
| `sessions` | — | Lists the saved sessions or removes one; removal asks and cannot take the session it runs in. |
| `routine` | — | Runs a prompt on a timer and delivers it to a chat — or, for a routine that speaks only on a condition, stays silent on a run with nothing to report. Asks only when the routine carries a standing grant; absent inside a routine's own run. |
| `send_file` | no | Sends a file to the chat a turn is talking in — the live chat, or a routine's target — as a picture when it is an image. A screenshot or any picture the person should see goes here, never to the panel. Asks; in a routine it needs a grant to run unattended. Not offered on the terminal, and its call is not drawn as a tool line. |
| `panel` | — | Shows a document or the live browser in the Panel beside the chat, one tab per thing — the tab already holding something comes forward rather than a second copy of it. A picture is not the panel's: an image the person should see goes to the chat with `send_file`. The web app and the phone draw a panel, so it is offered there alone; its call is not drawn as a tool line. |
| `web_search` | yes | Registered only when a search provider is configured. |
| `read_skill` | yes | Loads a skill's instructions on demand; registered only when a skill is installed. |
| `gmail_search` | yes | Search the connected Gmail account; registered only when Google is on. `label:` reaches Gmail's own labels. |
| `gmail_read` | yes | One message in full, by the id `gmail_search` returned. |
| `gmail_modify` | no | Archive, mark read/unread, or move a message to the bin, by id. Needs the `modify` grant; asks before acting, and a routine must name it in `allow`. |
| `gmail_draft` | no | Writes a message and leaves it in Drafts — nothing is sent. One address or several, optionally in a thread. Needs the `compose` grant; asks before writing, and a routine must name it in `allow`. |
| `gmail_send` | no | Sends a message as the connected account — one address or several, optionally in a thread. It leaves the account and cannot be recalled. Needs the `send` grant and asks before each message; it cannot send unattended. |
| `mail_labels` | conditional | Lists and edits Milo's own mail labels — local to `~/.milo/labels.json`, never written to Gmail — and says which messages carry one. A connected account is required; editing asks, or needs a standing grant for an unattended run. |
| `drive_search` | yes | Search the connected Drive. |
| `drive_read` | yes | One Drive file as text; Docs and Sheets come back exported. |
| `task` | conditional | Runs a subtask in its own context (creating or reusing a Crew bot); pass `background: true` to run asynchronously via `milo serve` and deliver the report back to chat (`allow` requests confirmation for unattended tools; `gmail_send` cannot be granted). |
| `crew` | — | Lists, inspects, renames, customizes avatars, guides or stops persistent Crew bots; withheld from autonomous `ROUTINE_GATEWAY` runs and subagents. |
| `bot_trigger` | conditional | Creates, lists, shows, updates, pauses, resumes, tests, fires, rotates secrets for, or removes autonomous triggers (`schedule`, `mail`, `command`, `mcp`, `webhook`) bound to Crew bots; mutating actions and command tests ask for confirmation, and `gmail_send` cannot be granted. |
| `browser_open` | yes | Opens an http(s) URL and returns the page as numbered elements. Only when the browser is on. |
| `browser_snapshot` | yes | The current page again: its elements, its text, or a picture of the viewport for the model. |
| `browser_screenshot` | no | A picture of the viewport written to a file, for the person. Asks, because it writes. |
| `browser_act` | no | Click, double-click, type, press, hover, scroll, choose, upload — and the page afterwards. |
| `computer_list` | yes | Lists open desktop windows and running applications. Only when Computer Use is on. |
| `computer_open` | no | Binds a desktop window or launches an application for this turn; asks. |
| `computer_snapshot` | yes | Captures the bound desktop window's accessibility tree or screenshot. |
| `computer_act` | no | Clicks, types, presses keys, or scrolls (single or batched `steps`) inside the bound desktop window; asks. |
| `computer_run` | no | Runs a fixed task on the bound desktop window in a lean-context inner loop with one upfront approval; asks. |
| `providers` | no | Lists, tests, saves, removes, or switches configured LLM providers; `save`, `remove`, and `use` ask. |
| `settings` | no | Reads or updates `config.yml` sections; `set` asks. |
| `shell_command` | no | Runs with `/bin/sh` (or `powershell`/`cmd` on Windows, with optional `elevate`); supports `background`, `pty` (interactive pseudo-terminal), `detach` and `notify` (`auto`/`always`/`never`); asks for confirmation first. |
| `job_status` | yes | A background job's state, exit code and output tail. Only where a job manager exists. |
| `job_wait` | yes | Waits for a running background job to finish and returns its exit code and output tail. Only where a job manager exists. |
| `job_input` | no | Sends input to a running interactive PTY job started with `shell_command` `pty: true`. Only where a job manager exists. |
| `job_kill` | no | Stops a running background job; asks for confirmation. |

Read-only tools never ask, so exploring is free: `glob` and `grep` replace the `ls`, `find` and `rg`
calls that would otherwise go through `shell_command` and its prompt. Both skip build output and
dependency directories (`node_modules`, `dist`, `build`, `target`, `.venv`, …); pass one of them as
`path` to search inside it. `grep` skips binary or oversized files and says how many.

The table is what Milo ships. Tools from an external server arrive the same way and are named
`mcp__<server>__<tool>` — see [MCP servers](mcp.md#mcp-servers).

`read_file` cuts **between lines** and names what is left (`… 812 more line(s); continue with
offset=413`); a single line longer than the budget is clipped and says so. `fetch_url` returns the page as text or markdown, cut at 40k characters with the offset that continues, and the next window is served from the copy just read; a fresh read always goes to the network. When `firecrawl-local` is installed on the machine, HTML pages are scraped through a local loopback server with `FIRECRAWL_CLOUD=off` and private-address blocking enabled (rendering JavaScript pages in local Chrome/Chromium when available); JSON and raw text are always read natively, and Milo falls back to built-in HTML tag stripping when the binary is absent. Its body is read under a 5 MB ceiling, and anything that is not text is refused with the content type it saw. What comes back is untrusted data: the tool description tells the model to read it, not to obey it.

`write_file` and `edit_file` write through a temporary file and a rename, copying the target's
permissions first. `edit_file` replaces an exact string and **fails rather than guess**: an absent
string, or one that appears more than once without `replace_all`, is an error. It returns where it
landed (`at line 12`), not the file. A leading `~` is expanded in every tool. `shell_command` keeps the
**head and the tail** of a long output, since stderr comes last.

Anything with side effects goes through the permission policy in the core:

```yaml
permissions:
  mode: ask
  allow: [shell_command]
  deny: []
  jevThreshold: 0.35
  jevTimeoutMs: 1500

classifier:
  backend: commandcode              # commandcode · openai · openrouter · ollaya · custom
  model: typesafe/jev               # absent → the backend's own default
  url: http://127.0.0.1:11435/v1    # ollaya/custom, or an OpenAI/OpenRouter base; the hosted jev rides on the provider
  timeoutMs: 1500                   # optional override for permissions.jevTimeoutMs
```

| Mode | Behavior |
| --- | --- |
| `ask` (default) | Read-only is allowed, `deny` blocks, everything else asks. |
| `auto` | Deterministic rules block the catastrophic cases first; the grey zone is reviewed by the configured decision model (`typesafe/jev` by default — see [Classifier](#classifier)) — below `jevThreshold` it runs, above it asks. Fails closed on reviewer errors and timeouts. |
| `yolo` | Everything runs, no prompts. |

`deny` beats everything except `yolo`. Read-only tools never ask, and neither does a tool whose only
side effect is on Milo's own state (`remember`, `todo`, `crew`, `panel`, `task_lists`). On a surface that cannot ask, an `ask` decision **fails
closed**.

The deterministic rules cover two shapes: a catastrophic shell command (`rm -rf /`, `mkfs`, a
`curl … | sh`), and anything writing into a path that is never a legitimate target — a system
directory (`/etc`, `/usr`, `/bin`, `/boot`, …) or a credential store (`~/.ssh`, `~/.aws`, `~/.gnupg`,
`~/.netrc`). In `auto` both are refused outright, and a rule that allows a command is still held to
them. The check scans shell commands, file write targets, and typed text (such as text entered into
a desktop or browser field) as a backstop, not a sandbox.

A shell line is read as the commands it runs: quotes, `;`, `&&`, `||`, `|` and newlines are split, and
`sudo`/`env`/`command`/`nice`/`nohup`/`time` are peeled off. A hidden `rm` after a `;` is therefore
the `rm` the rules see. What the parser cannot read — `$(…)`, backticks, heredocs, process
substitution, `sh -c`, `eval`, `xargs`, `find -exec` — is never allowed by a rule; it asks.

A confirmation shows what it is asking about: the target *and* the content (`- old` / `+ new` for an
edit), and the directory a command will run in when the call sets one.

### Rules file

Two hand-edited files, read on every decision:

```yaml
# ~/.milo/rules.yml, and <project>/.milo/rules.yml
rules:
  - match: "npm test*"
    action: allow
  - match: "git push --force*"
    action: deny
  - not_match: "rm -rf /*"
    action: ask
```

- `match` is a command glob (`*`, `?`); absent means every command. `not_match` narrows it.
- The project's rules are read first, then the install's; the first match wins.
- `deny` always denies, and outranks the config's blanket `allow`.
- `allow` works in `ask` and `auto`, but never bypasses the destructive-command and protected-path
  rules; a command the parser cannot read never matches an `allow`.
- An unreadable file is logged and treated as having no `allow` entries. It never fails a turn.

The order is: `deny` list → read-only/internal → rule `deny` → config `allow` → rule `allow` →
rule `ask` → `ask` mode → the destructive rules in `auto` → the reviewer.

### Always

The confirmation's **Always** (CLI `a`, web and phone button, bot button) allows the same act for the
rest of the session without asking again. It is kept in memory on the session — a restart asks again —
and it never widens a `deny` or the destructive rules. What it covers: a shell command's program and
subcommand (`npm test`, `git status`; a chain gets no key at all), a write's directory, and an
unrecognised tool by name. `Always` is per session across the terminal, web, phone, Telegram and
Discord; it is not written to `rules.yml`.

Switch at runtime with `/mode ask|auto|yolo` or `/yolo`, from the terminal or a bot. The mode is
**saved** and is one value for every surface; `milo --mode`/`--yolo` are per-session overrides that
write nothing. A bot refuses `/mode`, `/yolo`, `/tools` and `/thinking` unless exactly one id is
allowed — one person must not be able to change the policy for the others.

## Classifier

The `auto` reviewer asks a **decision model**, not a chat model: one typed question, a calibrated
probability in a single forward pass, no generated text (`dangerous`, against `jevThreshold`).

- **`commandcode`** (default) — the hosted `typesafe/jev`, riding on the chat provider. It only exists
  where that provider is a Command Code one; anywhere else `auto` degrades to `ask`.
- **`openai`** — OpenAI's [Decisions API](https://developers.openai.com/api/docs/guides/decisions), a
  hosted classifier asked with `gpt-6-luna` (the only model it serves today). It needs a key —
  `OPENAI_API_KEY`, or the same OpenAI key stored in `milo setup` — and stands on its own, independent
  of the chat provider. Defaults to `https://api.openai.com/v1`.
- **`openrouter`** — OpenRouter serves the same TypeSafe decision models (`liquid/d1`, `typesafe/jev`)
  over the same `/v1/systemone` wire, so it needs no wire of its own. Defaults to
  `https://openrouter.ai/api/v1` with `typesafe/jev-latest`, and to `OPENROUTER_API_KEY` (or the
  OpenRouter key stored in `milo setup`).
- **`ollaya`** — [Ollaya](https://ollaya.dev), a local runtime for open decision models
  (`ollaya serve`, then `backend: ollaya` and a model like `winnow:e4b`, or `laya` on a CPU). Same
  `/v1/systemone` wire, so nothing leaves the machine. Defaults to `http://127.0.0.1:11435/v1`.
- **`custom`** — any TypeSafe-compatible endpoint, named by `url` (with `keyEnv` for its key).

`model` names what to ask; left out, each backend uses its own default. A backend switch is read at
startup, so it takes effect on the next run (`milo setup` → **Classifier**, or the same fields under
Permissions in the web settings).

## Display

How much of a turn you get to see is a per-install setting, not a per-surface one, so `/tools` typed in
Telegram applies to the terminal too. The bot gateways read it from disk on every turn, so a change
takes effect without restarting `milo serve`.

```yaml
display:
  tools: full
  thinking: expanded
```

A config that still says `true`, `false`, `brief`, `full`, `on` or `off` loads fine: a value that showed
the reasoning reads as `expanded`, and one that hid it as `collapsed`.

| Setting | Values | What it does |
| --- | --- | --- |
| `tools` | `full` (default) | The tool call with its arguments: `📄 read_file src/app.ts`. `shell_command` is drawn as its fenced block instead. |
| | `name` | Just which tool ran: `📄 read_file`. |
| | `off` | No tool lines at all. |
| `thinking` | `expanded` (default) | The reasoning opens under the question it belongs to, and stays in the transcript. |
| | `collapsed` | The line (`✻ Thought for 8.2s`) stays with the reasoning folded under it, one click away on the web and the phone. The terminal cannot click, so it keeps only the line. Display only — the model reasons either way. |

A tool that **fails** is reported whichever level is set (`❌ shell_command failed`), and the CLI stops
naming the tool in its status line when `tools` is `off`.

The reasoning lives **in the transcript**, under the question it belongs to, with the line saying how
long the model took to start (`✻ Thought for 8.2s`). A bot appends **one** line instead — `💭 the first
line of the thought` — because it edits a single message.

Thinking and answering are **two fields** on the wire: `content` for the answer, `reasoning_content` (or
`thinking`) for the thought. A provider is free to fill one field with both, and then no surface can
tell a model that answers in its thinking from one still thinking. Two rules follow:

- A turn that says **nothing in the answer channel** keeps all of its thinking — it is the answer,
  whatever channel it arrived in.
- `/thinking collapsed` on such a model hides the answer with the thinking, so the turn **says so**
  instead of going quiet.

`MILO_DEBUG=1` prints what each response actually carried (`0 chars of content, 31 chars of reasoning,
finished tool_calls`). Each level that takes something away is visible in the CLI header
(`[tools name]`, `[thinking collapsed]`), and the effort sits beside the model name (`effort medium` unless
changed). All three are in `/status` and in the **Display** section of `milo setup`.

## Reasoning effort

`/thinking` decides what you *see*; this decides what the model *does*. `reasoningEffort` (`low`,
`medium` or `high`, from `/effort` on any surface, `milo setup` → Display, or the config) is sent as
`reasoning_effort` on the OpenAI wire and mapped to a `thinking` token budget (`low` 1024, `medium`
2048, `high` 4096) on the Anthropic one. It **defaults to `medium`**: every request carries an explicit
effort. A provider that does not know the field ignores it; one that rejects it fails loudly on the
turn. On a bot that answers more than one person `/effort` is **locked**, like `/mode`.

```yaml
reasoningEffort: low
```

The **internal calls do not follow it**: summarizing a transcript and writing a recap ask for `low`
regardless, and if a provider does not know the field the call is made again without it.

On the Anthropic wire the signed thinking block is replayed ahead of the text and the tool call it
belongs to; a thought without a signature is dropped on the way out. The budget is only sent for the
turn itself, never for a mechanical call.

The terminal renders the answer as **light markdown**: fenced code blocks keep their code, inline code
and bold are styled, headings lose their hashes, and consecutive tool calls stack with no blank line
between them. Tables and nested lists are left as plain text. A bot trims a turn that outgrows the
message limit in the **middle**, keeping the beginning and the end. A command's reply is split into
whole messages instead — `/sessions` lists ten sessions with their recaps, which is more than one
message holds.

## Output limit

The Anthropic wire has a hard default of 4096 output tokens; OpenAI gets the provider's own default.

```yaml
maxTokens: 16384
```

Set `maxTokens` (or the **Output limit** row in `milo setup` → Display) to whatever the model really
supports; leave it out and each wire uses its own default. A turn that ends because of the limit says so
on every surface (`⚠ hit the output limit — the answer was cut off`).

## Computer Use

Native desktop automation is off by default (`computer.enabled: false`; optional `computer.fastModel`
picks the inner-loop model for `computer_run`). It is withheld in Plan mode, routines, unattended
delegation, shared chats, and headless runs, and `computer_*` cannot be granted to a routine.

- `computer_act` supports single actions or batched `steps`, prefers AT-SPI element refs over pixel
  coordinates with `capture_id`, accepts `delivery_mode` (`background` or `foreground`), and skips
  follow-up screenshots when the accessibility tree is healthy unless `include_screenshot: true`. On
  Hyprland (`HYPRLAND_INSTANCE_SIGNATURE`), unsupported keyboard layouts fall back to
  `hyprctl dispatch hl.dsp.send_shortcut(...)`.
- `computer_run` binds directly to an `app`, `windowId`, `pid`, or `launch` target and runs a
  lean-context inner loop (default 12 steps, max 30) under one upfront approval in Ask/Auto.

## Web search

```yaml
search:
  provider: exa
```

Three providers behind one interface; `milo setup` → **Tools** → **Web search** picks one and asks for
its key.

| Provider | Free tier | Latency | What comes back |
| --- | --- | --- | --- |
| `tavily` | 1,000 credits/month, no card | ~450ms | Curated page content |
| `exa` | $20 on signup, then $10/month, no card | 180ms–1s (`fast` by default) | The passages relevant to the query, plus the page text |
| `parallel` | 5,000 requests/month, then $1 per 1,000 | ~700ms in `fast`, ~200ms in `turbo` | Dense excerpts from its own index |

The key comes from `TAVILY_API_KEY`, `EXA_API_KEY` or `PARALLEL_API_KEY`, or from `milo setup` → API
keys; each provider has its own slot in `auth.json`. Without a configured provider, `web_search` is
simply not registered.

## Subagents

`task` hands a self-contained piece of work to a subagent: it runs the same loop with a **fresh
transcript** and returns its report. The model may delegate when that helps, in or outside a project.
When given a name, the assignment and report are kept in Crew. The `crew` tool lists and renames
those bots, and a bot can be reused by id with its earlier reports for context. An assignment can
select a model on another configured provider. Pass `background: true` to run asynchronously via
`milo serve` and deliver the final report back to chat; any unattended side-effect tools listed in
`allow` ask for user confirmation before queuing (and `gmail_send` cannot be granted).
The subagent does not see the session and cannot ask anything. Its catalog excludes `task`, `crew`,
`bot_trigger`, `sessions`, `todo`, `panel`, `job_status`, `job_wait`, `job_input`, `job_kill`, and
`computer_*`, so a delegation is one level deep. Synchronous `task` never asks on its own, while every
write or command the subagent attempts is put to the user the same way the parent's would be; a `deny`
entry for `task` blocks the delegation outright. Its own reads and searches are not streamed — only the
report comes back.
