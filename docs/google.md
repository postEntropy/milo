# Google (Gmail & Drive)

Off until it is turned on, and connected to an OAuth app of **your own** — Milo ships no Google
identity. `milo google connect` walks it (and accepts `--account <name>`, `--access`, `--client-id`, `--client-secret` and
`--credentials` for non-interactive setup): an OAuth client of the type **Desktop app**, from a Cloud
project of yours with the Gmail and Drive APIs enabled, then the browser consent, which has to happen
at the machine that runs Milo. While a Google Cloud OAuth app stays in **Testing** mode, refresh tokens
expire after seven days and require reconnecting. It **asks how much access to allow** — `none` (read), `modify` (archive,
mark read), `compose` (drafts) or `send` — and there is no default: a run with no terminal to ask on
stops and lists the levels rather than picking one. Google grants access one level at a time and
cannot widen it later, so more access means reconnecting. Passing `--account <name>` connects a named
account under `auth.googleAccounts.<name>` (reusing the OAuth client id and secret from an existing
account when omitted); named accounts can be pinned on Crew bots and mail triggers without changing the
default account. `milo google status [--account <name>]` says what is connected (default and named accounts, or one named account)
and at which level, and `milo google forget [--account <name>]` deletes the stored `auth.google` or
`auth.googleAccounts.<name>` entry (both the grant and the app identity). The same
flow is `milo setup` → **Tools** → **Google**, and Settings → Tools → Google in the web UI.

```yaml
google:
  enabled: true
```

Turning it on registers four read-only tools — `gmail_search` / `gmail_read` and `drive_search` /
`drive_read` — plus four that act, as far as the grant allows. `gmail_modify` archives a message, marks
it read or unread, or moves it to the bin — Gmail's `trash`, recoverable for thirty days, never the
permanent delete. `gmail_draft` writes a message and leaves it in Drafts: the same act stopped short of
sending, needing the `compose` grant. `gmail_send` sends a message as the account: the one call that leaves it, needing the
`send` grant, asking before it sends, with the recipient, the subject and the body in front of the
person. `mail_labels` lists and edits Milo's own mail labels, which live in
`~/.milo/labels.json`, are never written back to Gmail, and answer which messages carry one now. Email writes are a shared core capability: the web **Email** screen and the agent reach them through the same
functions. The agent's `gmail_modify`, `gmail_draft`, `gmail_send` and `mail_labels` (for every action except `list`) ask before acting and need their
grant — `modify`, `compose`, `send`, or the connected account for local labels. A routine that acts on mail with nobody there has to name
the tool in `allow`, which is how "from now on, bin everything with label X" is made. Sending still asks for each message and cannot run unattended. Drive stays read-only. The scopes follow the level: `gmail.readonly` +
`drive.readonly` are the base, and `gmail.modify`, `gmail.compose` and `gmail.send` are added as the
level rises, never before. A Google Doc, Sheet or Slides presentation comes back as exported text; a file Milo cannot read
as text says so by type instead of pretending. The web **Email** screen also provides `emailAssist`
(`summarize-unread`, `summarize` and `draft`) and tracks the sidebar badge's unread watermark in
`~/.milo/mail-seen.json`, never written back to Gmail. `milo google status` names the tools a connection
actually bought, taken from the same factories that answer, so the line cannot drift from what is
registered.
