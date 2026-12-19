# Omarchy desktop popup (optional)

`spotlight/omarchy/` is an [Omarchy](https://omarchy.org) shell plugin: a hotkey brings a popup to the
bottom-right corner, a question goes out and the answer streams in where you are, without leaving the
window in front. It is a client of the same daemon the browser and the phone talk to — the web gateway,
with `surface: 'spotlight'` on the handshake — so the session it leaves behind is found later in the
browser and on the phone, with its turns and its permissions.

```bash
ln -s "$PWD/spotlight/omarchy" ~/.config/omarchy/plugins/dev.leonardo.milo_spotlight
```

It needs `milo` on `PATH` and `milo serve` up with the web gateway on (`--no-web` closes this door the
way it closes the phone's). The popup never starts a daemon: with none there it says so, keeps the
question in its field, and connects by itself once one appears. The shell starts `milo spotlight` as its
helper — NDJSON over stdio, because QML has no WebSocket — and restarts it if it dies; a helper that
cannot start is reported with the first thing it said on stderr, which is the line worth reading.

A question may open with a project: `@Camera fpv start the service` asks it in Camera fpv's folder,
opening a Session in that folder — the same tools and rules, without
leaving the popup. The mention is the project's name, or its id when two projects share a name, at the
start of the message; typing `@` also offers matching projects, and a mention that names none is
answered with the projects there are. The active project appears beside the status.

Asked, the popup hands the keyboard back so the machine stays usable; `Enter` asks, `Shift+Enter`
adds a line, `Stop` ends the turn, and `Esc` hides the popup without stopping it. Reopening shows the
same session; the new-session button starts another. `Ctrl+Enter` or the open button opens the same
session in the browser, even during a turn. The answer is selectable and scrollable Markdown, tool
activity appears in the status line, and a confirmation is an Allow / Always / Deny card. Every
colour, font and radius comes from the shell's own theme (`Commons.Color`, `Style`), so a theme swap
repaints the popup with everything else.

Editing it: the shell hot-reloads a plugin on save, but only through a real directory — inotify does not
follow the symlink — so after a change under `spotlight/omarchy/` run `omarchy-restart-shell`.
