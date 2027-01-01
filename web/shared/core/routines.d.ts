import type { BotMemoryMode } from './crew.js';
import type { OutgoingFile, OutgoingMessage } from './outgoing.js';
import { type ProjectIcon } from './project-icons.js';
import type { AgentEvent } from './agent/events.js';
import type { AgentRuntime } from './runtime.js';
/** The surfaces a routine can deliver to — ones that receive messages out of band. */
export type RoutineGateway = 'telegram' | 'discord' | 'web';
/** The gateway names a routine's target may carry; one place, so the tool, the CLI and the store agree. */
export declare const ROUTINE_GATEWAYS: readonly RoutineGateway[];
/**
 * The gateway name a routine's own run carries. It is not a surface: it is how a
 * conversation no one is sitting at is named, so a session can tell a routine's
 * turn apart from a person's — and refuse to create routines from it.
 */
export declare const ROUTINE_GATEWAY = "routine";
/**
 * When a routine fires, in the two shapes its time is ever kept in: an interval
 * measured from the last run, or a wall-clock time on the days, dates and months
 * that allow it. Wall-clock means local time, which is the clock the person
 * reading it is on.
 *
 * The wall-clock shape is the whole of a five-field cron minus the wildcard: the
 * time is the minute and the hour, and it fires on the days of the week (`days`)
 * or the days of the month (`dayOfMonth`) that match, in the months (`month`)
 * that match. The two day fields are mutually exclusive — a schedule counts down
 * the week or down the month, never both.
 */
export type RoutineWhen = {
    kind: 'every';
    minutes: number;
} | {
    kind: 'at';
    time: string;
    days?: number[];
    dayOfMonth?: number[];
    month?: number[];
};
/**
 * Where a routine's answer goes: a surface that can receive a message out of
 * band, or `none` for one whose runs are only ever read on the Routines screen —
 * a log, not a message.
 */
export type RoutineTarget = {
    gateway: RoutineGateway;
    chatId: string;
} | {
    gateway: 'none';
};
export interface Routine {
    browserProfile?: string;
    /** `calm-otter-7`, the same shape a session id has. */
    id: string;
    /** What a person calls it, and what leads its message in the chat. */
    name?: string;
    /** A mark from the shared icon catalog, so routines are easy to tell apart. */
    icon?: ProjectIcon;
    /** What is sent as the turn's message when it fires. */
    prompt: string;
    when: RoutineWhen;
    target: RoutineTarget;
    /**
     * How many times the timer may run it before it stops itself. Absent is no ceiling:
     * it repeats until it is paused or removed. A run made by hand — "Run now", `milo
     * routines run` — is the person's own look at it, and is not a run this counts.
     */
    limit?: number;
    /**
     * How many times the timer has run it under its ceiling, which is what `limit` counts.
     * A count with no ceiling counts nothing, so nothing is kept: a routine that repeats
     * takes no tally, and the ceiling it is given later starts its own at zero. A ceiling
     * that has run out is a stretch that is over: switching the routine on again starts the
     * count over rather than leaving it stopped.
     */
    runs?: number;
    /**
     * Tools this routine may use with nobody there to confirm. Approved by the
     * person when it was created — the run itself has no one to ask, so what is not
     * here is refused. Read-only tools are never listed: they never ask anyway.
     */
    allow?: string[];
    /**
     * Whether a run may answer nothing. A routine asked to speak only when something
     * holds — "only tell me if the rate is above 5.40" — says nothing when it does
     * not, and nothing is delivered; the run itself stays on the Routines screen.
     */
    silent?: boolean;
    enabled: boolean;
    createdAt: number;
    /** When it last fired, and how that went. Absent until it has. */
    lastRunAt?: number;
    lastResult?: 'ok' | 'error';
}
/** The raw input both the CLI and the tool give: what the person said, split up. */
export interface WhenInput {
    /** A duration: `30m`, `2h`, `1d`, or a bare number of minutes. */
    every?: string;
    /** A wall-clock time: `08:00`, `8:00` or `8h`. */
    at?: string;
    /** Days of the week for `at`: `seg,ter`, `mon-fri`, `1-5`. */
    days?: string[];
    /** Days of the month for `at`: `1`, `15`, `1-15`. Not with `days`. */
    dayOfMonth?: string[];
    /** Months for `at`: numbers or names in either language, `12`, `dec`, `jul-set`. */
    month?: string[];
}
/** What it takes to make a routine, before the store gives it an id and a timestamp. */
export type NewRoutine = Omit<Routine, 'id' | 'createdAt'>;
/**
 * A ceiling on the list, so a model that gets creative about "remind me" cannot
 * grow the file without bound. Well past what a person writes by hand.
 */
export declare const MAX_ROUTINES = 50;
/** How a routine that may answer nothing reads on every surface that shows it. */
export declare const SILENT_NOTE = "Stays silent when there is nothing to report";
/**
 * Turns what the person said — already read and split by the model or parsed off
 * the command line — into the one shape a routine's time is kept in. Null means
 * the sentence did not name a usable time, and the caller asks again rather than
 * guessing: a routine that fires at the wrong hour is worse than one not made.
 */
export declare function parseWhen(input: WhenInput): RoutineWhen | null;
/**
 * The next time a routine fires, strictly after `from`. Pure, and the whole of
 * the loop's arithmetic: it only compares this against the clock.
 */
export declare function nextRunAt(when: RoutineWhen, from: Date): Date;
/**
 * The next `count` times a routine fires, strictly after `from`. The schedule's
 * arithmetic lives in `nextRunAt`; a surface that wants to show or schedule what is
 * coming asks for it here rather than keeping a second reading of `when`.
 */
export declare function upcomingRuns(when: RoutineWhen, from: Date, count: number): Date[];
/**
 * Whether a routine has run all it was allowed to. The ceiling is the timer's own
 * count — a run made by hand is not one of them — so nothing here depends on the
 * clock.
 */
export declare function isSpent(routine: Pick<Routine, 'limit' | 'runs'>): boolean;
/** How many runs a routine still has in it, or null when it has no ceiling. */
export declare function runsLeft(routine: Pick<Routine, 'limit' | 'runs'>): number | null;
/**
 * The next `count` times a routine fires, strictly after `from`, within what its
 * ceiling still allows — nothing at all once it has run out. The one reading of "what
 * is still coming", so a surface that shows or schedules it never has to keep its own
 * account of `limit`.
 */
export declare function remainingRuns(routine: Pick<Routine, 'when' | 'limit' | 'runs'>, from: Date, count: number): Date[];
/** `every 2h`, `08:00, mon-fri`, `09:00, day 25 of December` — the time, said plainly. */
export declare function describeWhen(when: RoutineWhen): string;
/**
 * The whole schedule as one phrase — the time, and the ceiling that ends it: `every 1m,
 * 5 runs`. Composed here rather than at each surface, so the CLI, the tool and the
 * screens cannot describe the same routine differently.
 */
export declare function describeSchedule(routine: Pick<Routine, 'when' | 'limit'>): string;
export declare function describeTarget(target: RoutineTarget): string;
/**
 * A short name for a routine that was not given one: the first words of its
 * prompt, without the trailing punctuation. Every routine has a name because a
 * name is how a person talks about it — "drop the daily briefing" — and how the
 * chat knows which one just spoke.
 */
export declare function nameFor(prompt: string, max?: number): string;
/** `2026-09-26 08:00`, local — how a next run reads in a list. */
export declare function formatLocal(date: Date): string;
/**
 * The routine list for a surface that only reads it. A file someone left mid-edit
 * must not take the daemon down, so the reason is said out loud and an empty list
 * is answered (filtering malformed entries tolerantly) — while writes use
 * `readRoutinesStrict` and refuse to overwrite a partially invalid file.
 */
export declare function readRoutines(): Routine[];
export declare function findRoutine(id: string): Routine | undefined;
/** Adds a routine and returns it, id and all. Throws when the list is at its ceiling. */
export declare function addRoutine(input: NewRoutine): Promise<Routine>;
/**
 * Changes a routine in place and returns it, or undefined when no routine has that
 * id. The id and the creation time are the store's — a patch cannot move them — and
 * anything the patch leaves out is kept as it was. `when` and `target` arrive already
 * resolved, so the caller owns what a schedule or a destination means and this owns
 * only the file.
 */
export declare function updateRoutine(id: string, patch: Partial<Omit<Routine, 'id' | 'createdAt'>>): Promise<Routine | undefined>;
export declare function removeRoutine(id: string): Promise<boolean>;
/**
 * Drops a routine and the runs it left behind. A run is only reachable through
 * the routine that produced it — the Runs surface asks for one by id — so once
 * the routine is gone its runs are records nothing can open. They are deleted
 * here rather than left as files no one can see or name.
 */
export declare function removeRoutineWithRuns(runtime: AgentRuntime, id: string): Promise<boolean>;
/**
 * Switches a routine on or off and answers with what it now is, or nothing when no
 * routine has that id. Switching on a routine whose own ceiling stopped it starts the
 * count over — see `rearmIfSpent` — which the caller is expected to say out loud.
 */
export declare function setEnabled(id: string, enabled: boolean): Promise<Routine | undefined>;
/**
 * Writes down that a routine fired, so a restart does not fire the same minute twice, and
 * counts it against its ceiling: a run is what a ceiling is counted in, and the timer is
 * what makes one. A run asked for by hand is not counted here — it never reaches this —
 * and neither is a run of a routine that has no ceiling, because nothing is counting.
 *
 * The last run it was allowed is also the one that stops it, in the same breath: `enabled`
 * is what the surfaces and the phone's reminders read, and a routine the timer will never
 * fire again must not go on looking switched on even for a tick.
 */
export declare function markRun(id: string, result: 'ok' | 'error', at: number): Promise<void>;
export interface RoutineRunResult {
    /**
     * The run's own session — how a caller names the run it just made. Absent when
     * the run failed before a session existed, which is the one failure with
     * nothing on disk behind it.
     */
    id?: string;
    /** What it answered, trimmed; empty when it said nothing. */
    answer: string;
    /** The failure message, when the run ended in one. */
    failure: string | null;
    /** Files the turn asked to send to its target, in the order it named them. */
    files: OutgoingFile[];
}
/**
 * One run of a routine: a turn in a conversation of the routine's own, carrying
 * the grants the person approved and with nobody to ask — a tool that would need
 * confirmation is denied unless it is in `allow`. The turn is new every time: a
 * routine is not a conversation, and yesterday's context would only make today's
 * answer drift.
 *
 * Shared by the timer and by "run it now", so a manual run behaves the way the
 * scheduled one will rather than being a second, differently-permissioned path.
 */
export declare function runRoutineOnce(runtime: AgentRuntime, routine: Routine, options?: {
    signal?: AbortSignal;
    project?: string;
    strictGrants?: boolean;
    strictProject?: boolean;
    allowedTools?: string[];
    allowedSkills?: string[];
    maxMemoryMode?: BotMemoryMode;
    confineTo?: string;
    botId?: string;
    googleAccount?: string;
    model?: string;
    provider?: string;
    scopeChatId?: string;
    onStarted?: (id: string) => void;
    onEvent?: (event: AgentEvent) => void;
}): Promise<RoutineRunResult>;
export interface RoutineSchedulerOptions {
    runtime: AgentRuntime;
    /** Posts a finished run at the routine's target. Injected: the loop knows no gateway. */
    deliver: (routine: Routine, message: OutgoingMessage) => Promise<void>;
    /** Told after each run, so a surface showing the history can refresh itself. */
    onRan?: (routine: Routine) => void;
    log?: (line: string) => void;
    now?: () => Date;
    /** The longest the loop will sleep before looking again, so a new routine is seen soon. */
    maxWaitMs?: number;
}
/**
 * The thing that runs a prompt on a timer. There is one, it lives in `milo serve`
 * — the only process that stays up — and it holds no state the file does not:
 * every tick rereads `routines.json`, so a routine the assistant created mid-chat
 * is picked up without a restart, and one removed is dropped just as quietly.
 *
 * A missed occurrence is not made up. A routine the daemon slept through fires at
 * its next time, once, which is what a person means by "every morning" — not a
 * burst of yesterday's mornings the moment it wakes.
 *
 * A routine with a ceiling is switched off once it has run that many times, and being
 * off is the whole of how it says so: its count is in the file, and every surface tells
 * a routine that ran out from one the person paused.
 */
export declare class RoutineScheduler {
    private readonly options;
    private timer;
    /** Where each routine has been read up to; in memory, seeded from the wall clock. */
    private readonly cursors;
    /** Routines mid-run, so one longer than its interval does not overlap itself. */
    private readonly running;
    /** Those runs, so a caller about to exit can wait them out. */
    private readonly pending;
    private stopped;
    private readonly now;
    private readonly maxWaitMs;
    constructor(options: RoutineSchedulerOptions);
    start(): void;
    stop(): void;
    /** Waits for the runs in flight — the seam for a caller about to exit, or a test. */
    settle(): Promise<void>;
    /**
     * A single `setTimeout`, re-armed to whichever comes first: the next routine or
     * the ceiling on how long to wait. Re-armed rather than an interval so there is
     * one pending timer at a time and `stop()` always has something to clear.
     */
    private arm;
    private msUntilNext;
    /** Where a routine is read up to. Seeded from now, never from the past. */
    private cursor;
    private tick;
    /**
     * The list as this tick reads it, with anything that has run out switched off first. A
     * run writes its own last one off as it happens (`markRun`), so what is left for here is
     * the case that had no run: the ceiling was lowered by hand, or the daemon came up on a
     * file whose routine was already spent. Read without the lock and written only when
     * there is one — the common tick is a plain read, as it always was — and tolerant, so a
     * file someone left mid-edit is not a rejection out of a tick nobody awaits.
     */
    private settleSpent;
    /**
     * One run: a turn in a conversation of the routine's own, then its answer posted
     * at the target. The turn is new every time — a routine is not a conversation,
     * and yesterday's context would only make today's answer drift.
     *
     * No `ask` is handed in, so a tool that would need confirmation is denied unless
     * the routine was granted it: there is nobody at the other end of a timer.
     */
    private fire;
    private log;
}
