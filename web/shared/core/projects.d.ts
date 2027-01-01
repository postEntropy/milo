/**
 * A folder the work happens in, named. The session is what carries the work —
 * a project is only where it happens, and the one thing a session with a project
 * gets that a session without one does not is a directory of its own: its tools,
 * its subagent and its prompt all read from there.
 *
 * Kept deliberately small. A name and a folder, and the id the list knows it by;
 * everything else a person might want to pin on a project is a decision to make
 * when something actually needs it.
 */
export interface ProjectCheck {
    name: string;
    command: string;
}
export interface Project {
    /** `calm-otter-7`, the shape a session and a routine are known by too. */
    id: string;
    /** What a person calls it. The folder's own name unless one was given. */
    name: string;
    /** The folder, absolute — so two entries cannot name the same one by accident. */
    path: string;
    createdAt: number;
    /** Stable identity for one lifetime of this project id; migrated when a legacy record is next written. */
    incarnation?: string;
    /**
     * The mark the project wears, one of `PROJECT_ICONS` — absent until one is chosen, and
     * drawn as `folder` until then. Kept as a plain string on a read, so a build that does
     * not know a newer id neither draws it nor erases it on its next rename.
     */
    icon?: string;
    /**
     * The checks this project runs after a turn that wrote, when the verification
     * gate is on. Absent means "discover them from the folder"; present is the
     * person's own list, and the only thing run.
     */
    checks?: ProjectCheck[];
}
/** What it takes to register one, before the store gives it an id and a timestamp. */
export interface NewProject {
    /** Absent takes the folder's own name. */
    name?: string;
    /**
     * The folder. `~` and a relative path are read from where the command was run,
     * and what is kept is the absolute one.
     */
    path: string;
    /** The mark it starts with, one of `PROJECT_ICONS`; absent leaves it to be chosen. */
    icon?: string;
}
/**
 * A ceiling on the list, like `MAX_ROUTINES`: a list a person keeps by hand does
 * not run away, and a model that got creative about folders cannot grow the file
 * without bound.
 */
export declare const MAX_PROJECTS = 50;
/** What changing the list answered: the project, or why the change was refused. */
export type ProjectOutcome = {
    ok: true;
    project: Project;
} | {
    ok: false;
    error: string;
};
export type RemoveProjectResult = {
    removed: false;
} | {
    removed: true;
    warning?: string;
};
/**
 * Whether a registered folder can still be worked in, and why not when it cannot.
 * A discriminated answer rather than `Project | undefined`, because "there is no
 * such project" and "its folder is gone" are two different things to say to the
 * person, and a session that cannot work where it was told to must say so rather
 * than quietly work somewhere else.
 */
export type ProjectPlacement = {
    ok: true;
    project: Project;
}
/** The record that was found, when one was: its name is what a bar says the session is in. */
 | {
    ok: false;
    id: string;
    error: string;
    project?: Project;
};
/**
 * How the core finds a project's folder. Injected into the runtime the way the
 * stores are, so a test can answer without a projects file existing.
 */
export type ProjectLookup = (id: string) => ProjectPlacement;
/**
 * The project list for a surface that only reads it. A file someone left mid-edit
 * must not take the daemon down, so the reason is said out loud and an empty list
 * is answered — while writes use `readProjectsStrict` and refuse to overwrite a
 * partially invalid file.
 */
export declare function readProjects(): Project[];
export declare function findProject(id: string): Project | undefined;
/**
 * A project named from a command line: its id, its name, or the folder it points
 * at. A reference is one of those, and the folder is resolved from where the
 * command was run, so `--project .` means the project whose folder is here.
 */
export declare function resolveProjectRef(ref: string, base?: string): Project | undefined;
/**
 * The install's projects as id → name, for a list that draws sessions and wants to
 * say which project each one is in. Read once for the whole listing rather than
 * once per session.
 */
export declare function projectNames(): Map<string, string>;
/** Resolves both a project's id and its incarnation uuid to the project's name. */
export declare function memoryProjectNames(): Map<string, string>;
/**
 * What a message that opens with `@` named. `none` is a message that does not, and
 * `error` is a mention the list cannot answer — a name it does not have, or a name
 * two projects share. The popup asks a project its question this way, so a folder
 * is chosen in the line being written rather than in a screen.
 */
export type ProjectMention = {
    kind: 'none';
} | {
    kind: 'project';
    project: Project;
    text: string;
} | {
    kind: 'error';
    error: string;
};
/**
 * Reads a leading `@<project>` off a message. The name is the project's own, or its
 * id when two projects share a name; it ends where the request begins. Names are
 * tried longest first, so `@Camera fpv rig` is that project and not `Camera fpv`.
 */
export declare function matchProjectMention(text: string, projects?: readonly Project[]): ProjectMention;
export interface ProjectMentionMatch {
    project: Project;
    /** Character offset of `@` in the source text. */
    start: number;
    /** Character offset immediately after the matched folder token. */
    end: number;
}
/**
 * Extracts `@<folder>` mention spans anywhere in a message in order of appearance,
 * matching remembered projects (by name or id) as well as existing directory paths
 * prefixed with `@/` or `@~/`.
 */
export declare function extractProjectMentionMatches(text: string, projects?: readonly Project[]): ProjectMentionMatch[];
/**
 * Extracts `@<folder>` mentions anywhere in a message in order of appearance,
 * matching remembered projects (by name or id) as well as existing directory paths
 * prefixed with `@/` or `@~/`.
 */
export declare function extractProjectMentions(text: string, projects?: readonly Project[]): Project[];
/**
 * The refusal a surface gets when it names a project the list does not have. One
 * sentence, so a bad reference answers the same wherever it was typed.
 */
export declare function unknownProjectError(id: string): string;
/**
 * Where a session carrying this project runs — or why it cannot run there. The
 * folder is checked at the moment it is wanted, so a project whose directory was
 * deleted, unmounted or moved answers with that rather than handing a session a
 * path that no longer is one.
 */
export declare function placeProject(id: string): ProjectPlacement;
export declare function withProjectPlacement<T>(id: string, work: (placement: ProjectPlacement, assertLock: () => void) => Promise<T>): Promise<T>;
/**
 * A session's project as a surface's own bar reads it: the project, and why it cannot be
 * worked in when it cannot. Nothing when the record is gone altogether — a session bound to a
 * project that is not in the list any more is a session with no project to be in. The same
 * shape the Work screen's list draws, so a surface reads one project type.
 */
export declare function placedProject(placement: ProjectPlacement): ProjectView | undefined;
/** A project as a screen draws it: itself, and why it cannot be worked in when it cannot. */
export interface ProjectView extends Project {
    /** Set when the folder is not there any more, so a list can say it rather than draw a dead entry. */
    error?: string;
}
/**
 * The whole list, each entry already told whether its folder is still there — one
 * read of the file and one look at each folder, for a screen that draws them all.
 */
export declare function projectViews(): ProjectView[];
/** What a project's place in the list is read from: one session's folder, and when it last moved. */
export interface ProjectUse {
    /** The project the session works in; absent for a session with none. */
    project?: string;
    updatedAt: number;
}
/**
 * The list in the order a person reaches for it: the folder worked in most recently
 * first. A project's recency is its newest session's `updatedAt`, not the moment it
 * was registered — the list is a workbench, and what was touched last is what is
 * wanted next. A project no session ever ran in has no recency and keeps its place
 * in the file, under the ones that do.
 */
export declare function byRecentUse<T extends Project>(projects: readonly T[], sessions: readonly ProjectUse[]): T[];
/**
 * Registers a folder and answers with the project, id and all. Refusals are
 * answered rather than thrown, each naming what was wrong: a folder that is not
 * there, a folder another project already is, a list at its ceiling. Nothing here
 * accepts a path it cannot work in, because a project that points nowhere is a
 * session that fails later, somewhere else, with no idea why.
 */
export declare function addProject(input: NewProject, options?: {
    reuseFolder?: boolean;
}): Promise<ProjectOutcome>;
/**
 * Renames a project, moves it to another folder, changes its mark, or any of them. The id
 * and the creation time are the store's — a patch cannot move them — and what the patch
 * leaves out is kept as it was. A name set to nothing falls back to the folder's own name,
 * the same rule `addProject` keeps, so clearing one is a rename and not a lost name.
 */
export declare function updateProject(id: string, patch: {
    name?: string;
    path?: string;
    icon?: string;
}): Promise<ProjectOutcome>;
/** Drops a project from the list. Its sessions stay; they just lose their folder. */
export declare function removeProject(id: string): Promise<RemoveProjectResult>;
