import type { Config } from '../config/schema.js';
import type { FileChange } from '../change.js';
import type { JobManager } from '../jobs/index.js';
import type { MemoryInput, MemoryItem, MemoryScope, NotePage } from '../memory/types.js';
import type { OutgoingFile } from '../outgoing.js';
import type { PanelRequest } from '../panel.js';
import type { AttachmentPart, ImageMime, ImagePart } from '../providers/types.js';
import type { NewRoutine, Routine } from '../routines.js';
import type { SessionSummary } from '../sessions/types.js';
import type { TodoItem } from '../todos.js';
import type { CrewEnvironmentOptions } from '../bot-environment.js';
import type { CrewStore, RemoveCrewBotResult } from '../crew.js';
import type { ComputerManager } from '../computer/session.js';
import type { NewTriggerSource, SensorOutcome, TriggerSource, TriggerStore } from '../triggers/index.js';
/**
 * How a session hands a tool the ability to write to its memory. Injected
 * through the context because the memory instance and its scope belong to the
 * session, not to the registry that builds the tools.
 */
export type RememberFn = (items: MemoryInput[]) => Promise<{
    ok: true;
    processed: number;
    duplicates: number;
} | {
    ok: false;
    error: string;
}>;
/** The same, for looking a past session back up by what it was about. */
export type RecallFn = (query: string, opts?: {
    limit?: number;
}) => Promise<SessionSummary[]>;
/**
 * The mirror of `RememberFn`, for the notes the install keeps: read the list, and
 * drop one. One object rather than two functions, the way `SessionAdmin` is — so
 * the gate that keeps a note out of the model's reach is a single thing to
 * withhold. The ids are the fronts a surface and the prompt show, and the ones
 * that matched nothing come back, so the tool can say so rather than claim a
 * deletion that never happened.
 */
export interface MemoryAdmin {
    list(opts?: NotePage): Promise<MemoryItem[]>;
    update(id: string, text: string): Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
    forget(ids: string[]): Promise<{
        forgotten: string[];
        unknown: string[];
    }>;
}
/**
 * How a session hands a tool the install's own sessions: read the list, and drop
 * one. `current` is the id of the session this turn is running in, so a tool can
 * refuse to delete the session it is answering in — that veto belongs to the
 * caller, not to the store, which deletes whatever it is asked for.
 */
export interface SessionAdmin {
    current: string;
    list(): Promise<SessionSummary[]>;
    remove(id: string): Promise<boolean>;
}
/**
 * How a session hands the `providers` tool live switching and refresh of the
 * active provider. Absent on unattended runs, shared chats, and bare tests.
 */
export interface ProviderAdmin {
    use(id: string, model?: string): {
        provider: string;
        name: string;
        model: string;
    };
    refreshIfActive(id: string): void;
}
/**
 * How a session applies live config updates after `settings` saves `config.yml`.
 * Absent on unattended runs, shared chats, and bare tests.
 */
export interface SettingsAdmin {
    apply(previous: Config, next: Config): void;
}
/**
 * Runs a subtask in its own agent loop — its own transcript, its own tool
 * calls — and returns only what it finally answers. Delegation is one level:
 * the context handed to the subagent carries no `task` of its own.
 */
export type TaskFn = (input: {
    description: string;
    prompt: string;
    name?: string;
    botId?: string;
    model?: string;
    provider?: string;
    background?: boolean;
    allow?: string[];
}) => Promise<ToolResult>;
/**
 * How a session hands a tool the install's routine list: read it, make one, change
 * one, drop one. One object rather than four functions, so the gate that keeps a
 * routine's own run out of the list is a single thing to withhold.
 */
export interface RoutineStore {
    list(): Routine[];
    create(input: NewRoutine): Promise<Routine>;
    /** Absent from the result when no routine has that id; the caller says so. */
    update(id: string, patch: Partial<Omit<Routine, 'id' | 'createdAt'>>): Promise<Routine | undefined>;
    remove(id: string): Promise<boolean>;
}
/**
 * How a session hands a tool the ability to send a file to the chat this turn
 * is talking in. The destination is the session's: the live surface it runs on,
 * or the target a routine named. It holds what was sent until the turn ends,
 * when the surface posts it.
 */
export type SendFileFn = (input: {
    path: string;
    caption?: string;
}) => Promise<OutgoingFile>;
/** A tool call that may have changed something, as the turn's watchers hear it. */
export interface ToolEffect {
    tool: string;
    args: unknown;
}
export interface ToolContext {
    cwd: string;
    signal: AbortSignal;
    /** Named Google account bound to the current turn, if any. */
    googleAccount?: string;
    /**
     * The folder a write may not leave, when the turn works in a project. Absent
     * everywhere else, where the install is the subject and there is no boundary to
     * draw. Reads are never confined.
     */
    confineTo?: string;
    /**
     * How the shell is contained, when the config asks for it. `workspace` runs the
     * command inside `bwrap`: the workspace writable, the rest of the machine read
     * only, and no network.
     */
    sandbox?: 'off' | 'workspace';
    /** Files attached to this session, including ones from compacted turns. */
    attachments?: () => AttachmentPart[];
    inspectAttachmentImage?: (image: ImagePart, question: string) => Promise<ToolResult>;
    /** Absent on a context with no memory behind it, so `remember` fails cleanly. */
    remember?: RememberFn;
    /** The same store the `remember` write goes to, for the `memories` tool. */
    memories?: MemoryAdmin;
    /** Absent on a context with no session store behind it, so `recall` does too. */
    recall?: RecallFn;
    /**
     * Absent where a turn may not touch sessions — a surface that pools several
     * people's sessions, a routine's own run — so `sessions` is withheld from that
     * catalog rather than offered and refused.
     */
    sessionAdmin?: SessionAdmin;
    /** Absent where a turn may not switch or refresh the install's active provider. */
    providerAdmin?: ProviderAdmin;
    /** Absent where a turn may not read or change Milo's own settings. */
    settingsAdmin?: SettingsAdmin;
    /** Absent on a context that cannot delegate (a subagent's own, a bare test one). */
    task?: TaskFn;
    crew?: CrewStore;
    /** Shared core removal helper (removes bot, triggers, and isolated memory; keeps browser profile). */
    removeCrewBot?: (id: string) => Promise<RemoveCrewBotResult>;
    /** Read-only bot lookup used for approval summaries even when mutating `crew` is withheld. */
    resolveBot?: (id: string) => import('../crew.js').CrewBot | undefined;
    triggers?: TriggerStore;
    testTriggerSource?: (source: TriggerSource | NewTriggerSource, options?: {
        cwd?: string;
        maxEvents?: number;
        signal?: AbortSignal;
        account?: string;
    }) => Promise<SensorOutcome>;
    resolveGoogleAccount?: (name?: string) => import('../config/schema.js').GoogleAccount | null;
    projectId?: string;
    resolveProjectPath?: (id: string) => string | undefined;
    /** Tools explicitly approved for an unattended run. */
    standingGrants?: string[];
    availableTools?: string[];
    /** Live environment option listings for validating Crew bot environments. */
    crewEnvironmentOptions?: () => CrewEnvironmentOptions;
    /** Checks tool names against a bot's environment policy (tools + mcpServers). */
    findExcludedBotTools?: (botId: string, toolNames: readonly string[]) => string[];
    /** Resolves the registered wire name for an MCP server + tool pair. */
    resolveMcpToolName?: (server: string, tool: string) => string | undefined;
    /**
     * The address this turn is speaking to: the session it came from, or the
     * destination the surface pinned for it. It is where a routine created here
     * delivers by default — and its gateway tells the tool whether there is anyone
     * to deliver to at all.
     */
    origin?: MemoryScope;
    /**
     * The session this turn is running in. A background job it starts belongs to it:
     * the strip is drawn only there and only there may the job be stopped, so the id
     * rides along for `shell_command` to stamp on what it leaves running.
     */
    sessionId?: string;
    /**
     * Absent on a context that cannot touch routines. A routine's own run is one of
     * them, so a routine cannot make, change or drop another.
     */
    routine?: RoutineStore;
    /**
     * Absent on a context with no chat to send to — the terminal. Present on a
     * live surface, where a file goes to the chat the turn is talking in, and on a
     * routine's own run, where it goes to the routine's target.
     */
    sendFile?: SendFileFn;
    /**
     * The background jobs of this process, for a turn that may leave a command
     * running behind the session. Absent on a context with no manager behind
     * it — a subagent's own, a bare test one — so `shell_command` with `background`
     * falls back to running in the foreground and says so.
     */
    jobs?: JobManager;
    /** Unique id of the currently running turn, used to scope desktop window authorization. */
    turnId?: string;
    /** Ask the user for explicit one-time approval from within a tool execution. */
    askPermission?: (request: {
        tool: string;
        args: unknown;
        summary: string;
        approvalScope?: string | null;
    }) => Promise<{
        allowed: boolean;
        remember?: boolean;
    }>;
    /** Whether user steering messages are waiting to be taken up at the next step boundary. */
    hasSteering?: () => boolean;
    /** True only when the active model has confirmed vision support. */
    visionConfirmed?: boolean;
    /** False in Plan mode, routines, unattended delegation, and shared chats. */
    computerAllowed?: boolean;
    /** False in Plan mode, routines, unattended delegation, shared chats, and headless runs. */
    browserExtensionAllowed?: boolean;
    /** Shared extension bridge for a user-lent browser tab, when eligible. */
    browserExtension?: import('../browser/extension-bridge.js').BrowserExtensionBridge;
    /** Shared desktop manager, when Computer Use is enabled. */
    computer?: ComputerManager;
    /** Default delivery mode for `computer_act`, set only inside an upfront-approved `computer_run` inner loop. */
    computerDefaultDeliveryMode?: 'background' | 'foreground';
    /** Runs a scoped `computer_run` inner loop against the currently bound window. */
    runComputerTask?: (input: {
        turnId: string;
        goal: string;
        maxSteps: number;
        deliveryMode: 'background' | 'foreground';
    }) => Promise<ToolResult>;
}
/**
 * A picture a tool wants the model to see — a screenshot, say. Handed over as
 * base64 from wherever it came, and written to disk by the agent loop: that is
 * what keeps a session file small and keeps old pictures out of later requests.
 */
export interface ToolImage {
    mimeType: ImageMime;
    /** Base64, exactly as the source emitted it. */
    data: string;
}
export interface ToolPreviewImage {
    mimeType: ImageMime;
    data: string;
    width: number;
    height: number;
}
export interface ToolResult {
    content: string;
    isError?: boolean;
    /**
     * The call never ran: the permission gate refused it. Internal to the loop —
     * it is what keeps a refused write out of the verification gate's "the turn
     * wrote" mark and out of the tool's own side effects.
     */
    blocked?: boolean;
    /**
     * Internal to the loop: false when `job_wait` neither waited on a running job
     * nor consumed a newly settled one, so repetition tracking treats repeats as
     * idle polling rather than a real wait.
     */
    waited?: boolean;
    images?: ToolImage[];
    /** When true, images stay in active-turn memory only and are never written to disk or traces. */
    ephemeralImages?: boolean;
    /** Short summary written to history, transcripts, exports, and traces instead of raw content. */
    persistedContent?: string;
    /**
     * Optional display-only preview frame from this call, forwarded to the web/iOS
     * in-memory preview cache and never written to transcripts, history, exports,
     * traces, or model input.
     */
    previewImage?: ToolPreviewImage;
    /**
     * What this call changed in the files, when it wrote something. Display state,
     * like `todos`: the tool knows the file before and after, and no surface can
     * recover that from the arguments. It never goes back to the model.
     */
    change?: FileChange[];
    /** Page title of the fetched resource, when one exists. Display-only; never sent to the model. */
    title?: string;
    /**
     * A plan the turn is keeping, when the tool is one that sets one. Not written
     * into the transcript by the loop — it is display state, turned into an event
     * for the surfaces and nothing the model needs told back.
     */
    todos?: TodoItem[];
    /**
     * What the panel should show, when the tool is one that shows something. Like
     * `todos`, this is display state: the loop turns it into an event for the
     * surfaces and it never goes back to the model. Only the web app resolves it,
     * which is why the `panel` tool is kept out of every other surface's catalog.
     */
    panel?: PanelRequest;
}
export interface Tool<A = unknown> {
    name: string;
    description: string;
    schema: unknown;
    /**
     * The JSON Schema the model is shown, when it is not derived from `schema`.
     *
     * A tool that comes from outside Milo — an MCP server — arrives with its own
     * schema, and it is sent exactly as it came: converting it into a zod shape to
     * convert it back would put Milo's reading of someone else's contract in front
     * of the model. `schema` is then only the local gate on what reaches
     * `execute`, and this is what the wire carries.
     */
    parameters?: Record<string, unknown>;
    /** Read-only tools never need confirmation; anything with side effects does by default. */
    readOnly?: boolean;
    /** Name of the MCP server that registered this tool, when it comes from MCP. */
    mcpServer?: string;
    /** Original server-side tool name, when this tool comes from MCP. */
    mcpTool?: string;
    /**
     * Whether a run of calls to this tool may overlap with each other. Off by
     * default: two reads of different files are independent, but two calls into
     * one browser session are not — the tool opts in only when it holds no shared
     * mutable state. Read-only is not enough on its own, which is why this is its
     * own flag rather than a synonym for `readOnly`.
     */
    concurrent?: boolean;
    /**
     * A side effect that stays inside Milo's own state — its memory store, not the
     * user's files or machine. Never asks: prompting to save a note would make
     * saving one not worth doing.
     */
    internal?: boolean;
    /**
     * Whether *this* call is the kind of side effect that needs a confirmation.
     * For a tool whose danger lives in its arguments rather than in its name:
     * scheduling a prompt that only reads is not the same act as scheduling one
     * that may run a command. Absent means the flags above are the whole answer.
     */
    asksWhen?(args: A): boolean;
    /** A standing grant needs an explicit decision even in unrestricted mode. */
    requiresConfirmation?(args: A): boolean;
    /** A standing grant may replace the per-call confirmation for unattended work. */
    allowStandingConfirmation?: boolean;
    /**
     * The tool's own effect is to hand work to a subagent, whose individual tool
     * calls are each put to the same policy. So it needs no confirmation of its
     * own: prompting for the delegation and then again for the write it leads to
     * asks the same question twice, and the second prompt is the one that shows
     * what is actually being done.
     */
    delegates?: boolean;
    execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}
