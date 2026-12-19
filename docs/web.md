# Web

A browser chat, on the same core, sessions and memory — and the server the phone talks to as well (see
[iOS](ios.md)). It is served by `milo serve`, so a daemon already keeping the bots up also opens the URL
it prints:

```
Milo serving: telegram, web
Milo web · http://127.0.0.1:7717/?t=<token>
```

The token in that URL is the whole of the authorization, so loopback is the default and the address is
not meant to be shared. It is **minted per run unless one is stored**: a token meant to outlive the
process goes in `auth.json` → `gateways.web` (the `0600` slot the bot tokens use) or arrives as
`MILO_WEB_TOKEN`, which wins. It is not a field `milo setup` → **Web** edits — that screen is the
address; the token is set like the other secrets.

```bash
milo serve                 # the bots and the web UI
milo serve --no-web        # the bots alone
milo serve --web-port 8080 # one run on another port
milo web                   # open the running web UI (or start it standalone)
```

`milo web` opens the active `milo serve` URL in your browser when the daemon is already running (use `--no-open` to just print the link); otherwise it starts the web UI standalone. It takes `--host`, `--port` and `--no-open`.

```yaml
web:
  enabled: true
  host: 127.0.0.1
  port: 7717
```

Where it binds comes from that section, and a flag wins over it for one run; `enabled: false` is
`--no-web` written down. **Anything but loopback is reachable from the network**, where the token is
the only thing in the way. `0.0.0.0` is what you bind, not a name another device can open: the boot
line lists the machine's own addresses instead. A bind that fails says which address it tried and what
to change.

## Interface

The chat is the terminal's turn model: messages stream in, reasoning folds under its question, tool
lines appear as they run, a confirmation is an Allow/Deny card, `Enter` queues and `Ctrl+Enter` steers,
and `/` opens the command palette. Export and Clear sit in the top bar; sessions can be searched,
resumed and deleted. **Task lists** is a view of its own, showing the lists the `task_lists` tool keeps.
Any session can also choose or clear a host folder directly from the chat bar (and inspect its files,
git changes and rules, or start in a recent folder; see [Session folders](work.md)). **Email** is
the connected inbox — read, search, label, summarize and answer, as far as the Google grant allows
(see [Google](google.md)).

The **Panel** sits beside the chat: the `panel` tool shows a file there (a document or HTML you wrote,
a PDF — anything meant to be read beside the chat; a screenshot or any picture goes to the chat
instead) or the **live browser** Milo is driving, which is also **interactive** —
click and type in it, which is where Milo hands over a login, a 2FA code or a payment it must not do
itself. Milo opens it when it has something to show ("here, look at this"). It holds **one tab per
thing**, per session: showing a second file does not take away the first, the strip at the top switches
between them and closes them, and Milo is told what is on the panel — so he can talk about a tab, or
read the file behind it, without being told where it is. The header's toggle folds the panel away, and
that is remembered: Milo opens the panel when it shows something, not when a session is opened, so a
reload brings the tabs back folded unless you keep it open. The browser streams only while its own tab
is on screen.

**Settings** (the sidebar's last row) is `milo setup` in the browser — provider and model, API keys,
memory, gateways, the web server, tools and the browser, permissions, display, skills and sessions.
The long setup jobs stream their output into a panel: the Chrome for Testing download, a profile copy,
the local embedding engine.

## Build note

- **The frontend has to be built.** `npm run build:web` compiles `web/` into `web/dist`, which the
  server serves; after any change under `web/src` the served UI is stale until it is rebuilt.
