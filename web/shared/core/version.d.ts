export interface InstallVersionInfo {
    version: string;
    installRoot: string;
    isGitRepo: boolean;
    commit?: string;
    fullCommit?: string;
    branch?: string;
    commitDate?: string;
    dirty?: boolean;
}
/**
 * Finds the Milo installation root by walking up from `fromDir` until
 * `package.json` for `milo` is found.
 */
export declare function findInstallRoot(fromDir?: string): string;
/**
 * Reads the package version and, when running from a git checkout, the
 * checked-out commit hash, branch, commit date, and working tree status.
 */
export declare function readInstallVersion(installRoot?: string): InstallVersionInfo;
/**
 * Async variant of `readInstallVersion` for server request handlers so
 * checking install metadata never blocks the event loop.
 */
export declare function readInstallVersionAsync(installRoot?: string): Promise<InstallVersionInfo>;
/** Formats install version info into one concise human-readable line. */
export declare function formatInstallVersion(info: InstallVersionInfo): string;
