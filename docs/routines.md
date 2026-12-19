# Routines

A prompt Milo runs on a timer and delivers to a chat, with nobody there when it fires. It opens its own
session, runs the prompt, and posts the answer to the chat you named. Made in chat, in your own
words — the `routine` tool turns the sentence into one and defaults the destination to the chat you
said it in, and the same tool lists them and moves, renames, pauses or removes one by its id — or on
the terminal:

```bash
milo routines add "look at the repo and tell me what moved" --name "daily briefing" \
  --at 08:00 --days mon-fri --gateway telegram --to 123456789
milo routines add "monthly report" --at 09:00 --day-of-month 1 --gateway telegram --to 123456789
milo routines add "deploy status" --every 6h --gateway discord --to 987654321
milo routines add "check the rate" --every 2h --silent --gateway telegram --to 123456789
milo routines add "ping" --every 1m --limit 5 --gateway none   # five runs, then it stops itself
milo routines list
milo routines disable calm-otter-7
milo routines enable calm-otter-7
milo routines run calm-otter-7        # fire it now, printing the answer
milo routines remove calm-otter-7     # alias: rm; --yes / -y skips confirmation
```

Every routine has a **name**: the `--name` you give, or the first words of the prompt, and an optional
`icon` from the shared catalog. The name leads
in `milo routines list` and signs the message in the chat. The id (`calm-otter-7`) is only for the
commands. The list is `~/.milo/routines.json`, editable by hand, reread on every tick, up to 50.

A routine's time is an interval (`every 30m`, `every 2h`, seconds with `s`/`sec`/`seg`, days with
`d`/`dia`, or a bare number as minutes) counted from the last run, or a wall-clock
time (`08:00`, `8h`) on the days, dates or months that allow it: days of the week (`--days mon-fri`,
`mon,wed,fri`, `1-5`), a day of the month (`--day-of-month 1,15`, `1-15`), or a month (`--month dec`,
`12`, `jul-set`). A month narrows the weekdays — `mon` in `jul` is every Monday in July — and a day of
the week is never combined with a day of the month. The time is an exact clock time: for "every so
often" use the interval. Times are **local**, and day and month names are read in English or
Portuguese and written back in English.

A routine repeats until it is paused or removed. Give it a **ceiling** and it stops itself
instead: `--limit 5` — `limit: 5` in chat — runs it at most five times, and then the timer
switches it off. The list reads `finished`, the runs it made are kept, and switching it on
again starts the count over (a routine paused mid-count keeps it). A ceiling is a number of
runs, not a stretch of time: *"every minute for five minutes"* is `--every 1m --limit 5`.
Runs you ask for by hand — `milo routines run`, the screen's **Run now** — are never counted
against it.

A routine can also be asked to speak **only when there is something to report**: *"every two
hours, check the rate — only tell me if it is above 5.40, otherwise say nothing."* That is
`silent: true` in chat (`--silent` on the terminal), with the condition kept in the prompt: a
run with nothing to report posts nothing, while the run itself stays on the Routines screen
for you to read. A failure still speaks, whatever the routine was asked to do.

Three things to know before relying on one:

- **Only `milo serve` fires them**, and a time it slept through is **skipped, not caught up**.
- **Permission is decided when the routine is made, not when it fires.** Reading needs nothing; anything
  that writes, runs or sends a file is a standing grant it carries (`--allow shell_command,send_file`),
  confirmed at creation. `gmail_send` cannot be granted to a routine. At fire time a granted tool runs and anything else keeps the policy's answer —
  with nobody to ask, a refusal. An explicit deny still denies.
- **Each run is a new session** (`routine:<id>`), named after the routine, so it shows up in
  `/sessions` and is searchable. Up to 100 recent routine runs are protected from `sessions.maxSessions`
  pruning.

The answer is posted at the target when the run finishes, split if long. A run can also deliver
**files**: `send_file` posts a file to the chat — a picture when it is an image, a document otherwise —
and the same tool works in any live chat, so *"screenshot the screen and send it"* is not only a
routine. A failure is posted too (`⚠ routine "…" failed: …`), a run still going when its next time
comes is skipped rather than stacked, and a routine cannot create routines.

The browser and the phone have a **Routines** screen: the list, one routine's own page — the schedule,
where it delivers, its run history and live-streaming runs read back as the same thread a session draws —
edit it, run it now, pause or remove it, and a new one made the same conversational way, as a turn. On
the phone the screen
also asks to **remind** you: it schedules a local notification at each of a routine's next fire times,
because the daemon cannot reach a closed phone any other way. That is a reminder that a routine is
*due*, not its answer — it still comes if `milo serve` is asleep — and a tap opens the app on the
routine to read what the run said.
