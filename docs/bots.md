# Telegram & Discord (optional)

The bots are the same core reached from a chat app. `milo setup` → **Gateways** toggles them and stores
the tokens, or edit `~/.milo/config.yml`:

```bash
milo setup                 # Gateways section toggles them and stores the tokens
# or edit ~/.milo/config.yml:
gateways:
  telegram: { enabled: true }
  discord: { enabled: true }
```

```bash
export TELEGRAM_BOT_TOKEN=...
export DISCORD_BOT_TOKEN=...
npm run serve
```

Each chat maps to its own session (`telegram:<chatId>`, `discord:<channelId>`), while what Milo
remembers is one store for the whole install. Replies stream by editing one message, and tool activity
becomes one line per call — a **quote box** with the tool's icon, its **bold** name and the one value
worth showing. A tool that fails adds `❌ <name> failed` as another line of the same shape.

A **shell command is the exception**: a fenced `shell` block of its own, with nothing above it — the
`shell` marker already says what it is — and the command whole rather than cut to a 120-character gist.

```shell
cd /opt/app && npm test -- --runInBand
```

A run of tool lines shares one quote, separated by a hard break so two calls cannot reflow into one
sentence; a thought (`💭 …`) is quoted too but never joins that run. The terminal draws the same lines.
On Telegram the answer goes out as an ordinary message with `parse_mode: HTML` — a **rich message**
(Bot API 10.1+) renders headings, lists and tables nicely but draws a fenced block differently from the
client's own, so a shell command does not come out as the code block it is meant to be. Bold, italics,
inline code, fenced blocks, quotes and links render; headings come out as a bold line, and lists and
tables as plain text. A message the API refuses falls back to plain text. For Discord enable the
**Message Content** intent. Tool confirmations arrive as inline buttons, and the turn waits for the press
and fails closed after five minutes.

## Who can talk to the bot

By default a bot answers anyone who finds it. Give it an `allowlist` to close that down:

```yaml
gateways:
  telegram:
    enabled: true
    allowlist: ["123456789"]
```

An entry matches either the sender's **user id** or the **chat id** (a chat, channel or guild),
so you can allow one person or a whole room. An empty list means anyone; a non-empty list fails closed
for everyone else, and a blocked sender is told their own id. `milo setup` → Gateways walks through
token → access → enable. The allowlist is read when `milo serve` starts, so restart it after changing
it.

## Commands

Commands typed in the chat: `/help`, `/new`, `/sessions`, `/resume`, `/fork`, `/folder [path|none]`, `/stats`, `/jobs`,
`/crew`, `/compact`, `/export`, `/skills`, `/computer setup`, `/memory`, `/mode ask|auto|yolo`, `/yolo`, `/tools full|name|off`,
`/thinking expanded|collapsed`, `/effort low|medium|high`, `/provider [id]`, `/model [id]`, `/clear`,
`/status`. `/crew` also manages bot triggers (`triggers`, `trigger pause|resume|test|remove <id>`).
A mode change from a chat is written to `config.yml` and survives a restart; sessions are written to
`~/.milo/sessions/` and survive too. The provider and the model are switched with `/provider` and
`/model`; adding a provider or a key still needs `milo setup`.

Three commands are about the turn rather than the session, so they are answered **outside** the queue —
a `/stop` that waited for the turn it stops would arrive after it:

| Command | What it does |
| --- | --- |
| `/stop` | Aborts the turn running now, and drops anything queued behind it. A message sent after that runs normally. |
| `/steer <text>` | Hands the text to the turn running now; it is read at its next step. |
| `/queue <text>` | Says it as its own turn, after the one running now. |

`/compact` queues like a session command: it folds the oldest turns into the summary, keeping the last
`keepTurns` turns verbatim, and says how many it folded — or that there was nothing old enough. If the
summary call fails the turns go anyway and the reply says so.

The terminal has the same four commands as names for its modifier keys — `/stop` is Ctrl+C, `/steer` is
Ctrl+Enter, `/queue` is Enter-during-a-turn — sharing the vocabulary and the decision of where a text
goes (`src/gateways/commands.ts`).

## Architecture

Both bots are thin shells over one transport-agnostic runner (`src/gateways/runner.ts`) plus a
`ChatSurface` interface, so streaming, tool lines, permission routing and truncation are shared and
unit-tested against a fake surface. A gateway must hand each turn to its `TurnQueue` rather than
awaiting it in the update handler: a turn blocks on the permission prompt, and Telegram's long polling
handles updates one at a time, so awaiting would deadlock. A message sent while a turn is running is
handed to that turn (taken up at the next step boundary); commands are never steered; and the queue
owns the abort handle, so a stop ends the message with `🛑 stopped` instead of an `AbortError`.
