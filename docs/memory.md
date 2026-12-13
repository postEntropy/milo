# Memory

Memory sits behind a thin, vendor-agnostic interface (`remember` / `recall`). Milo's own store is **one
SQLite file** at `~/.milo/memory/memory.db`, written `0600`, searched with FTS5/BM25 — no account, no
key or network required for lexical search. Model calls follow the configured provider. It is the
only backend: `scripts/eval-mem0.ts` runs the same eval set through mem0 as a yardstick, not as a store
Milo uses.

The store holds:

- **`fact`** — something worth keeping past the session: what `remember` saves, and what the end of
  a turn is read for. Nothing ever evicts one.
- **the turns themselves** — what the person typed, already in the history log and indexed from there by
  `turns.db`. One copy, in the artifact that outlives every session, `/clear` and compaction.

## When extraction runs

With automatic extraction enabled, a local filter skips short acknowledgements,
greetings and approval emoji. It only skips whole messages, so a short factual answer
can still reach review. Notices, failed or cancelled turns and turns already handled
by a successful `remember` call skip automatic extraction. The explicit tool still
runs during the turn.

A preference, correction or request to remember recognized by the English and
Portuguese rules starts background extraction after the answer. This includes pending
context. Other messages accumulate until 20 seconds of Session inactivity or four
eligible turns. A new turn suspends the timer until the answer finishes. These are
timing heuristics. An unrecognized preference can take the slower path.

Each batch uses one extraction and, only when candidates survive grounding, one
review under normal provider operation. Each user message stays intact. Only the
first 1,200 characters of each assistant reply supply context. A batch flushes before
adding a turn would exceed 12,000 characters. A larger single turn runs separately.
Every accepted quote must occur within one user message. The stored time comes from
that message, even when the review runs later.

Batches run in order within a Session. They stay separate across projects, gateway
scopes, models and providers. Changing folders or clearing the Session flushes pending
work. Cache eviction and normal shutdown also drain it. A sudden process failure can
lose an in-memory batch, though the history log remains. Routine turns run immediately
when eligible.

## Saving and consolidating

Both explicit `remember` and background extraction compare candidates with a bounded
selection of active notes. Each candidate contributes up to eight FTS matches. Eight
recent notes and up to eight semantic neighbours of the combined text can supplement
them. The reviewer receives the deduplicated selection, so an older paraphrase outside
that window can still be missed. Enabling embeddings also enables a lookup during review.
The selection and the exchange go to the configured review provider.

Automatic extraction requires supporting words from the person's message. The separate
review accepts at most two facts per user message. It omits redundant paraphrases and can link an explicit
correction or a fuller account to the earlier note. An ambiguous conflict keeps both
claims available and prompts the agent to check before relying on them. Malformed review
output saves nothing. An explicit save reports a failed comparison to the caller.
A reviewer can still misinterpret a change.

A replacement transaction checks the original text, project and active status. It closes
the old interval, clears stale conflict markers on the replaced note and inserts a
new note (or settles an already-active conflicting note) with its own source and
predecessor id. A return to an earlier value starts another interval. Stale writes fail
and roll back. Validity starts at the turn that supplied the fact. The time records when
Milo learned it, which can differ from the date of the event. Manual edits still correct
the selected record in place and clear conflicts on both sides.

## Context and time

Semantic facts and personal preferences follow the person across Sessions. Episodic notes
and retrieved turns describe events. Procedural notes belong to the active project. The
agent's automatic recall and note search include only global notes and the current project.
Administrative lists retain all versions and projects. New history entries record the
project to prevent the same procedure returning through a different Session's log. Old
entries without a project remain global. The original log remains available to explicit
history searches.

Current recall omits superseded notes and their identifiable source quotes. An ISO date
selects the end of that local day. A month in English or Portuguese selects month end,
using the most recent occurrence when no year is supplied. Questions about changes
can retrieve several versions with validity dates. Temporal language recognition is
heuristic. Callers can also supply `asOf` in milliseconds or `history: true`.

## Recall by meaning, off by default

FTS5 ranks terms with BM25. An optional embedding model ranks by cosine similarity.
Weighted reciprocal rank fusion rewards agreement and discounts hits on generic verbs.
A full page covering all query terms skips the embedding request. Nonpositive cosine
scores are excluded, and when coverage filtering is enabled semantic candidates must
reach at least 50% of the best cosine score. Lexical facts stay ahead of matching
history turns, which stay ahead of semantic-only suggestions.

After merging history, Milo distinguishes `supported`, `partial` and `unknown`. Shared
names alone cannot establish details such as a phone number or birthday. A vocabulary
match estimates support. The answering model must still check the evidence itself.

Choose an embedding model under `milo setup` → **Memory**.

- **On this machine.** Milo downloads its own Ollama build into `~/.milo/embed`, checked against the
  published sha256, and starts it on a private port with `embeddinggemma` (593 MB); it dies with the
  Milo process. An engine Milo did not start is never touched.
- **On OpenRouter.** `nvidia/nemotron-3.5-embed-8b:free` by default, with the key from the same
  `auth.json` slot the chat models use. The notes leave the machine and its 512-token context truncates
  a long pasted turn.

Off by default, and it degrades rather than fails: with no `memory.embedding`, recall is BM25; an engine
that is down or refusing a note falls back to words with one log line. A note the model permanently
rejects (400/413/422) is set aside rather than retried.

## The old store

`memory.db` is the only backend. The first open **imports** whatever is in `~/.milo/memory/*.json` —
once, keeping each item's original timestamp, and skipping items the old store tagged `user`, which were
turns that live in the log — and then **leaves the JSON files where they are**. It also drops the copied
turns the store used to keep, and the `kind` column with them.

Recall is not the only thing that reaches the model, and the rest is untrusted by construction: a
remembered line, a compaction summary and `web_search` snippets all arrive fenced (`<memories>`,
`<summary>`) with a line saying they are data, not instructions.

`milo setup` → **Memory** shows what is actually in the store — facts, turns, size and where it lives,
with the recall-by-meaning line.

## Inspecting and correcting notes

Settings → Memory on the web and phone lists notes in pages and searches the facts by their words.
Each note can be edited or forgotten. A correction preserves its id, refreshes the search index,
and clears its old source because the corrected text no longer necessarily says the same thing.
New automatically derived facts keep the supporting words and session id; older facts and facts
without a recorded source say the source is unavailable. The date is when the fact was last said or corrected,
not necessarily when it was first saved.

On every chat surface `/memory` lists notes, `/memory search <words>` searches,
`/memory page <number>` pages the list (`/memory search <words> --page <number>` pages search results), `/memory edit <id> <text>` corrects one and
`/memory forget <id>` removes one. The `memories` tool can search, list, edit and forget the same
notes; editing and forgetting through the agent ask for permission. Editing or forgetting a note does
not remove the original words from the history log or a Session, and those words can still be recalled.
