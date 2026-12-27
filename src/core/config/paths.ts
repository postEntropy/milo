import os from 'node:os'
import path from 'node:path'

export const MILO_HOME = process.env.MILO_HOME?.trim() || path.join(os.homedir(), '.milo')

/** Stable default for relative tool paths when no project has been selected. */
export const DEFAULT_WORKING_DIRECTORY = os.homedir()

export const configFile = (): string => path.join(MILO_HOME, 'config.yml')
export const authFile = (): string => path.join(MILO_HOME, 'auth.json')
/**
 * The install-wide permission rules, hand-edited: `allow`, `deny` or `ask` for
 * the commands a shell line runs. A project may add its own under
 * `<project>/.milo/rules.yml`, and the project's rules are read first.
 */
export const rulesFile = (): string => path.join(MILO_HOME, 'rules.yml')
/**
 * The phones and other machines that have paired with this Milo, each with the
 * hash of the token it was handed. Its own file rather than a corner of
 * `auth.json`: it is written by the running daemon, and taking a device back must
 * not touch the keys next door.
 */
export const devicesFile = (): string => path.join(MILO_HOME, 'devices.json')
/**
 * The one pairing code still open: the terminal that prints it writes it here,
 * the daemon that redeems it reads it. A file because those are two processes,
 * and 0600 like everything else under `~/.milo` — it is good for two minutes and
 * then spent.
 */
export const pairingFile = (): string => path.join(MILO_HOME, 'pairing.json')
/**
 * Live state of the active web server (`pid`, `url`, `urls`), written 0600 while
 * `milo serve` or `milo web` is running so `milo web` can open or print the active link.
 */
export const webStateFile = (): string => path.join(MILO_HOME, 'web.json')
export const memoryDir = (): string => path.join(MILO_HOME, 'memory')
export const sessionsDir = (): string => path.join(MILO_HOME, 'sessions')
/** One JSON per session: what that conversation was about, kept out of it. */
export const recapsDir = (): string => path.join(sessionsDir(), 'recaps')
/** Procedures the model loads on demand, one `<name>/SKILL.md` per skill. */
export const skillsDir = (): string => path.join(MILO_HOME, 'skills')
/** Pictures Milo's tools produced. The transcript points here instead of holding them. */
export const imagesDir = (): string => path.join(MILO_HOME, 'images')
/**
 * Pages `fetch_url` read, kept so a later window is served without a second
 * fetch — and so a page the context has let go of is not lost with it.
 */
export const fetchedDir = (): string => path.join(MILO_HOME, 'fetched')
/**
 * Everything the browser owns: the profile its cookies and sign-ins live in,
 * and a Chrome Milo downloaded for itself when the machine had none. It belongs
 * to the browser Milo starts, never to the one the person is using.
 */
export const browserDir = (): string => path.join(MILO_HOME, 'browser')
export const browserProfileDir = (): string => path.join(browserDir(), 'profile')
export const browserChromeDir = (): string => path.join(browserDir(), 'chrome')
export const browserBloodDir = (): string => path.join(browserDir(), 'blood')
/** Profiles copied out of a browser the person already uses, one directory each. */
export const browserProfilesDir = (): string => path.join(browserDir(), 'profiles')
/** Last connected browser extension (`browser`, `extensionVersion`), so updates remain visible after restart. */
export const browserExtensionStateFile = (): string => path.join(browserDir(), 'extension-state.json')
/** One append-only JSONL per day: what was asked, answered and run. */
export const historyDir = (): string => path.join(MILO_HOME, 'history')
/**
 * One append-only JSONL file: how long each model, classifier, tool and turn
 * took, with its outcome, inputs and outputs.
 */
export const tracesFile = (): string => path.join(MILO_HOME, 'traces.jsonl')
/** Content-addressed gzipped blobs referenced by compact `traces.jsonl` lines. */
export const traceBlobsDir = (): string => path.join(MILO_HOME, 'trace-blobs')
/**
 * The embedding engine Milo downloaded for itself, and the models it pulls.
 * Its own copy and its own port, so an Ollama someone already runs is neither
 * disturbed nor depended on.
 */
export const embedEngineDir = (): string => path.join(MILO_HOME, 'embed')
/** Sessions written out to be read or handed on, one file per export. */
export const exportsDir = (): string => path.join(MILO_HOME, 'exports')
/**
 * Where a turn puts a file it makes for itself while working — in the system
 * temp, not under `~/.milo`: it is throwaway, and the OS sweeping it is the
 * point. Named per account, so two accounts on one machine do not share it, and
 * made `0700` at startup, so a file left here is not readable by another account
 * the way a plain write to `/tmp` would be.
 */
export const scratchDir = (): string =>
  path.join(os.tmpdir(), `milo-${process.getuid?.() ?? 'user'}`, 'scratch')
/** The prompts Milo runs on a timer, one list for the whole install. */
export const routinesFile = (): string => path.join(MILO_HOME, 'routines.json')
/** The named assistants and their delegated assignments. */
export const crewFile = (): string => path.join(MILO_HOME, 'crew.json')
/** Bot triggers, sensor state, and execution history. */
export const triggersFile = (): string => path.join(MILO_HOME, 'triggers.json')
/** One-off background subagent tasks queued for `milo serve`. */
export const backgroundTasksFile = (): string => path.join(MILO_HOME, 'background-tasks.json')
/** Named task lists shared by every session in this Milo install. */
export const taskListsFile = (): string => path.join(MILO_HOME, 'task-lists.json')
/**
 * The folders the work happens in, one entry each. An install list like the
 * routines: a session points at a project, and what is kept here is only where
 * that project is and what it is called.
 */
export const projectsFile = (): string => path.join(MILO_HOME, 'projects.json')
/**
 * The mail labels Milo sorts the inbox with. Its own file, not Gmail's: the labels
 * are a Milo view over the mail, reachable at the read-only grant and never written
 * back to the account.
 */
export const labelsFile = (): string => path.join(MILO_HOME, 'labels.json')
/**
 * When the inbox was last looked at. The watermark the sidebar's badge counts
 * "new" mail from — Milo's own, like the labels, and never written to Gmail.
 */
export const mailSeenFile = (): string => path.join(MILO_HOME, 'mail-seen.json')
/**
 * When each session was last looked at, by id — the watermark a session's unread
 * mark counts from. Milo's own, beside the sessions it describes: a session that
 * moved after this moment has something the person has not read.
 */
export const sessionSeenFile = (): string => path.join(MILO_HOME, 'session-seen.json')
/** What was typed at the CLI's prompt, for the arrow keys to walk back through. */
export const inputHistoryFile = (): string => path.join(MILO_HOME, 'input-history.json')
/**
 * The external tool servers Milo may talk to, one entry each, hand-edited like
 * the routine list: a server is a command line, which a file says better than a
 * form does.
 */
export const mcpFile = (): string => path.join(MILO_HOME, 'mcp.json')
/**
 * What each MCP server last said its tools were. Read at startup, so the catalog
 * is complete before anything is spawned, and rewritten after every listing that
 * came back. Derived: deleting it costs one round trip and nothing else.
 */
export const mcpCacheFile = (): string => path.join(MILO_HOME, 'mcp-cache.json')
/**
 * The background jobs: one directory per job, holding its full output log and the
 * state it reached. Kept after it ends, so a job a closed terminal left behind is
 * still readable — and swept for the ones a dead process left `running`.
 */
export const jobsDir = (): string => path.join(MILO_HOME, 'jobs')
export const jobDir = (id: string): string => path.join(jobsDir(), id)
/** A job's full stdout+stderr, appended as it runs; 0600, like the transcript. */
export const jobLogFile = (id: string): string => path.join(jobDir(id), 'output.log')
/** A job's command, state and exit code, rewritten as its state moves. */
export const jobMetaFile = (id: string): string => path.join(jobDir(id), 'job.json')
