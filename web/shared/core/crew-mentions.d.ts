import { type CrewBot, type CrewStore } from './crew.js';
import { type Project } from './projects.js';
import type { BotAuthor, Message } from './providers/types.js';
export interface ExplicitMentionRef {
    kind: 'bot' | 'folder';
    id: string;
    start: number;
    end: number;
}
export interface ParsedCrewMentions {
    bots: CrewBot[];
    unknown: string[];
    hasExplicitMentions: boolean;
}
export interface ParseCrewMentionsOptions {
    ignoreHandles?: readonly string[];
    projects?: readonly Project[];
}
export interface ResolvedMessageMentions extends ParsedCrewMentions {
    folders: Project[];
}
export interface ResolveMessageMentionsOptions extends ParseCrewMentionsOptions {
    explicitMentions?: readonly ExplicitMentionRef[];
    resolveBots?: boolean;
}
/**
 * Resolves Crew bot and folder `@mentions` in a single pass so each `@mention`
 * maps to at most one destination: explicit autocomplete choices win over name
 * collisions, multi-word folder mentions own their full span, and manual single-word
 * collisions never trigger both a bot and a folder at once.
 */
export declare function resolveMessageMentions(text: string, crew: Pick<CrewStore, 'get' | 'list' | 'findByHandle'> | undefined, options?: ResolveMessageMentionsOptions): ResolvedMessageMentions;
/**
 * Extracts explicit `@handle` Crew bot mentions from user text in order of appearance.
 * Code blocks/spans, emails, file paths, ignored gateway bot usernames, and registered
 * folder mentions that do not match a Crew bot are skipped cleanly.
 */
export declare function parseCrewMentions(text: string, crew: Pick<CrewStore, 'get' | 'list' | 'findByHandle'>, options?: ParseCrewMentionsOptions): ParsedCrewMentions;
export declare function unknownCrewBotsError(unknownHandles: readonly string[], crew: Pick<CrewStore, 'list'>): string;
export declare function resolveBotAuthor(bot: BotAuthor, crew?: Pick<CrewStore, 'get'>): BotAuthor;
/**
 * Returns a non-mutating projection of Session messages for a model turn so prior
 * Crew bot responses (and failures) carry explicit authorship when multiple authors
 * share a Session.
 */
export declare function projectMessagesForModel(messages: readonly Message[], crew?: Pick<CrewStore, 'get'>, currentBotId?: string): Message[];
