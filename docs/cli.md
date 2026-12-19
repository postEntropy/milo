# CLI

The **CLI** is always available. A session can work in any host folder — selected inside the session or
remembered in `~/.milo/projects.json`: `milo --project <id|name|folder>` opens the chat there, and
`--cwd <folder>` does the same for a folder that is not in the list.

## Commands

To check the installed version + commit, manage provider accounts, pull new commits from GitHub, or
migrate `~/.milo` between machines:

```bash
milo chatgpt login --new          # start a fresh sign-in or add another account
milo chatgpt status               # show signed-in ChatGPT accounts
milo chatgpt use <account>        # switch active ChatGPT account
milo chatgpt logout [account]     # forget one account or --all
milo accounts list [provider]     # list saved provider accounts
milo accounts add <provider> <label> [key]   # add an API-key account
milo accounts use <provider> <account>       # switch active account for any provider
milo accounts remove <provider> [account]    # remove a saved account
milo version                     # print package version + checked-out git commit and branch
milo service install             # install and start milo serve as a background service
milo service status              # check the background service (start|stop|restart|logs|uninstall)
milo update --check              # fetch refs and compare commits without changing the checkout
milo update                      # pull commits from GitHub and rebuild CLI + Web UI
milo update --rollback           # restore the previous local installation
milo update --verbose            # show dependency and build output
milo update --to <tag|commit>    # check out and build a specific commit SHA or tag
milo export                      # back up ~/.milo (config, secrets, sessions, memory, history, skills)
milo import milo-backup.tar.gz   # restore a backup into ~/.milo (--dry-run to inspect first)
```

## Updates and rollback

Updates require a clean Git checkout and enough disk space for a separate build.
Milo builds in a temporary worktree and keeps one previous release locally.
Use `milo update --rollback` to switch back. This restores the checkout and build
artifacts. It leaves Sessions, settings and other data in `~/.milo` untouched.

If Milo was running as a managed service, the updater restarts it and waits up to
30 seconds for the new startup message in the systemd journal or service log.
A failed restart or missing readiness message triggers recovery. A manually
started `milo serve` still needs a manual restart.

Activation moves several directories in sequence. If interrupted, retry
`milo update --rollback` after the update lock expires (up to two minutes).
If the CLI build is missing but the source and development dependencies are
available, run `npm run dev -- update --rollback` from the installation directory.
Keep the recovery files under the Git directory until recovery succeeds.

## Interactive chat controls

- `Enter` **queues** a message behind the turn in flight; `Ctrl+Enter` **steers** it into the running
  turn, at its next step boundary. Ctrl+Enter needs a terminal that speaks the kitty keyboard
  protocol, which Milo switches on; where it is not supported, `Alt+Enter` steers. A message typed too
  late to be taken up becomes the next turn.
- `Ctrl+C` stops the turn and drops whatever was queued behind it, saying how many. The partial answer
  stays and the turn reads *stopped*, not an error. With nothing running, it exits.
- `↑`/`↓` walk back and forward through what was sent, kept in `~/.milo/input-history.json` — the input
  line history, a different thing from the turn log the model can search (see [History](history.md)).
- `/new`, `/resume`, `/fork`, `/folder`, `/clear`, `/model`, `/provider`, `/setup` and `/compact` are refused while a
  turn runs.
- A turn that takes a second or more to produce output shows `✻ Thought for 8.2s` — or
  `✻ Thought for 12s (4.2s compacting)` when a summary call ran first — measured from the question to
  the first visible output.

## One turn, no chat

`milo run` is the terminal's headless turn: the prompt in, the answer out, and an exit code
that says whether it finished. It is what a script or a cron job calls.

```bash
milo run "what changed in this repo today?"
milo run --project milo "run the tests and say what failed"
milo run --json --allow shell_command "npm test"   # one JSON event per line
echo "summarize the open TODOs" | milo run
```

With nobody to ask, a tool that needs confirmation fails rather than waiting. A headless run
is given what it may do with `--mode auto|yolo` and `--allow tool,…`; `--session <id>` and
`--continue` reach a session that already exists. With `verification.enabled`, a turn that
wrote runs the project's own checks, and the exit code is 1 when they fail.
