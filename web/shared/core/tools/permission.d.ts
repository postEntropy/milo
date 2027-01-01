import { type RuleBook } from './rule-file.js';
import type { Tool } from './types.js';
export type PermissionDecision = 'allow' | 'ask' | 'deny';
export type PermissionMode = 'ask' | 'auto' | 'yolo';
/**
 * How each mode is named on screen. The stored value is `yolo` — a joke, and not
 * a word to put in front of someone — so what a person reads is this label, and
 * every surface that shows the mode takes it from here rather than inventing one.
 */
export declare const PERMISSION_LABELS: Record<PermissionMode, string>;
export interface PermissionRequest {
    tool: string;
    args: unknown;
    summary: string;
    /** The scope of a remembered approval; null means this act cannot be remembered. */
    approvalScope?: string | null;
}
export interface PermissionResult {
    allowed: boolean;
    /**
     * "Always" — the answer also stands for the next call with the same approval
     * key, for the rest of this session. Absent on an ordinary allow.
     */
    remember?: boolean;
}
/** Provided by the surface (CLI, Telegram, …) to ask the user inline. */
export type PermissionAsker = (request: PermissionRequest) => Promise<PermissionResult>;
/**
 * Whether a call may change something outside Milo — the file it writes, the command it
 * runs. A read-only tool cannot, nor an internal one whose effect stays in Milo's own
 * state, nor a delegating one whose effect is the subtask's own calls. And a tool whose
 * danger lives in its arguments — scheduling a prompt that only reads is not the same act
 * as scheduling one that may run a command — says for itself whether *this* call is the
 * side effect worth asking about.
 *
 * One question, asked in one place: the gate that decides whether to prompt asks it, and
 * so does a surface that draws what a turn changed. A false positive costs a re-read; a
 * false negative leaves someone looking at what was there before.
 */
export declare function actsOnSomething(tool: Tool<unknown>, args: unknown): boolean;
/** Returns P(dangerous) in 0..1 for a state string. */
export interface DangerReviewer {
    review(state: string, signal?: AbortSignal): Promise<number>;
}
export interface PermissionPolicyUpdate {
    mode?: PermissionMode;
    allow?: string[];
    deny?: string[];
    threshold?: number;
}
export interface PermissionPolicy {
    readonly mode: PermissionMode;
    setMode(mode: PermissionMode): void;
    update(options: PermissionPolicyUpdate): void;
    /** Explicit denials remain binding on unattended delegated work in every mode. */
    explicitlyDenies?(tool: Tool<unknown>, args: unknown, cwd: string): boolean;
    /**
     * The answer for one call. `cwd` is the directory the call is being made from,
     * when the caller knows it: the same words mean a different thing under a
     * project's root than under the install's home, and one policy serves every
     * session in the process.
     */
    decide(tool: Tool<unknown>, args: unknown, options?: {
        cwd?: string;
    }): PermissionDecision | Promise<PermissionDecision>;
}
export interface PermissionPolicyOptions {
    mode?: PermissionMode;
    allow?: string[];
    deny?: string[];
    /** Used in `auto` mode to judge the grey zone. */
    reviewer?: DangerReviewer | null;
    /** Allow when P(dangerous) is below this. */
    threshold?: number;
    /** Resolves a relative write target before it is judged. A caller that knows
     *  where the call is being made from passes it to `decide` instead. */
    cwd?: string;
    /**
     * The rules that apply from a directory. Injected so a policy in a test does
     * not read the machine's `~/.milo/rules.yml`; the runtime wires `loadRules`.
     */
    rules?: (cwd: string) => RuleBook;
}
export declare const DEFAULT_JEV_THRESHOLD = 0.35;
/**
 * - `ask`   — read-only is allowed, deny-list blocks, everything else asks.
 * - `auto`  — read-only is allowed, deny-list and the deterministic rules block,
 *             and the grey zone is judged by the reviewer (below threshold →
 *             allow, otherwise ask). Fails closed when the reviewer errors.
 * - `yolo`  — everything is allowed, no prompts.
 */
export declare class DefaultPermissionPolicy implements PermissionPolicy {
    mode: PermissionMode;
    private allow;
    private deny;
    private readonly reviewer;
    private readonly cwd;
    private readonly rules;
    private threshold;
    constructor(options?: PermissionPolicyOptions);
    setMode(mode: PermissionMode): void;
    /** Applies live edits from the settings screen without rebuilding the runtime. */
    update(options: PermissionPolicyUpdate): void;
    explicitlyDenies(tool: Tool<unknown>, args: unknown, cwd: string): boolean;
    decide(tool: Tool<unknown>, args: unknown, options?: {
        cwd?: string;
    }): PermissionDecision | Promise<PermissionDecision>;
    private review;
}
/**
 * The acts the deterministic rules bar whatever the mode: a destructive command,
 * or a write into a protected path. Shared, so the same words are refused whether
 * they are judged in `auto` or carried into an unattended run by a job's grant.
 */
export declare function barredByRules(args: unknown, cwd: string): boolean;
/**
 * What an "Always" answer covers.
 *
 * The key is deliberately coarse where a coarse key is safe and refuses where it
 * is not: a shell command is its program and its subcommand (`npm test`, `git
 * status`), a chain gets no key at all (allowing `cd app && …` would allow any
 * command after it), and a write is its directory. An unrecognised tool is its
 * name alone — the whole tool, which is what the person saw the prompt about.
 */
export declare function approvalKey(tool: string, args: unknown, cwd: string): string | null;
/** The same key used by the policy, described before a person chooses to remember it. */
export declare function approvalScope(key: string | null): string | null;
export declare function withApprovals(policy: PermissionPolicy, approved: Set<string>, cwd: string): PermissionPolicy;
/**
 * The install's policy with a job's standing grants layered on, for a run with
 * nobody to ask.
 *
 * A grant means "this tool may be used unattended" — decided by the person when
 * the job was created, where they could see what they were approving. It is not
 * "anything goes": an explicit deny still denies, and the rules above still bar a
 * destructive command or a protected path, because granting a tool is not the
 * same as granting every use of it. Anything not granted keeps the policy's own
 * answer, which — with no asker on the other end — is a denial.
 */
export declare function withGrants(policy: PermissionPolicy, granted: string[], cwd: string): PermissionPolicy;
/** Unattended runs may act only with their own grants, even in unrestricted mode. */
export declare function withDelegatedGrants(policy: PermissionPolicy, granted: string[], cwd: string): PermissionPolicy;
/**
 * Whether a planning turn may keep this tool: it reads, its effect stays inside
 * Milo's own state, or it delegates — and the subtask's own calls pass through the
 * same gate. Everything else is left out of the catalog, so a write is not offered
 * to a turn that has promised not to make one.
 */
export declare function isPlanTool(tool: Tool<unknown> | undefined): boolean;
/**
 * A turn that is planning, not doing: reads stay, and anything that would change
 * something is refused before the policy is even asked.
 *
 * The catalog already leaves the write tools out (see `Session.turn`); this is the
 * backstop for a call that reached the gate anyway — a subagent's own catalog, an
 * MCP tool nobody filtered — and it is what makes the promise in the prompt true
 * rather than merely requested. `delegates` stays allowed: the subtask's own calls
 * pass through this same wrapper, so its writes are refused one level down.
 */
export declare function withPlan(policy: PermissionPolicy): PermissionPolicy;
/**
 * What a confirmation prompt shows. For a command: the command — plus the
 * directory, since `cwd` changes what the same words do. For a write: the path
 * *and* the content, because approving a path without seeing what goes in it is
 * not a decision, and the reviewer already gets that; the human who is actually
 * asked was the one left out.
 */
export declare function summarizeToolCall(args: unknown, tool?: string): string;
