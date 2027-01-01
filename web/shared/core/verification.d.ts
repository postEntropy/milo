import type { Project, ProjectCheck } from './projects.js';
/**
 * The project's own checks, run after a turn that wrote.
 *
 * The prompt tells the model to run the project's tests before saying it is
 * done. This is what makes that claim checkable: the turn ends with what the
 * checks actually answered, not with what the model said it ran. v1 reports —
 * it does not feed the failure back for the model to fix, because a gate that
 * also acts is a different, larger decision.
 *
 * Discovery is deliberately narrow: the commands the folder already declares,
 * in its package manager's own spelling. Nothing is invented.
 */
export interface CheckResult {
    name: string;
    command: string;
    ok: boolean;
    exitCode: number | null;
    timedOut: boolean;
    ms: number;
    /** Combined stdout and stderr, clipped: enough to see the first failure. */
    output: string;
}
/** What a project declares, before anything ran. */
export type DiscoveredChecks = {
    kind: 'checks';
    checks: ProjectCheck[];
} | {
    kind: 'none';
    reason: string;
} | {
    kind: 'unreadable';
    error: string;
};
/** What the gate came to: the declarations, and what each answered. */
export type VerificationResult = {
    kind: 'checks';
    checks: CheckResult[];
    ok: boolean;
} | {
    kind: 'none';
    reason: string;
} | {
    kind: 'unreadable';
    error: string;
};
export interface VerifyOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}
/**
 * The checks this project declares, or why there are none. Explicit checks in
 * `projects.json` win outright; otherwise the folder's own manifest is read.
 */
export declare function discoverChecks(project: Project): DiscoveredChecks;
/**
 * Runs the checks in order, one at a time. Sequential on purpose: parallel test
 * runs fight for the same CPU and interleave their output, and the point here is
 * a report a person can read.
 */
export declare function runChecks(checks: ProjectCheck[], options: VerifyOptions & {
    cwd: string;
}): Promise<CheckResult[]>;
/**
 * The gate's report, in words every surface can draw as it is. The words live
 * here once: the terminal, the browser, the phone and the bots read the same
 * block, so they cannot disagree about whether the turn passed.
 */
export declare function verificationText(result: VerificationResult): string;
/** Discovery and execution in one call, as the session's injected `verify`. */
export declare function verifyProject(project: Project, options?: VerifyOptions): Promise<VerificationResult>;
