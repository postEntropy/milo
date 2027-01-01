import {
    CREW_AVATAR_ACCESSORIES,
    CREW_AVATAR_EYES,
    CREW_AVATAR_SHAPES,
    defaultBotAvatar,
    formatBotAvatarBadge,
    normalizeBotHandle,
    slugifyBotHandle,
    type CrewAvatar,
    type CrewAvatarAccessory,
    type CrewAvatarEyes,
    type CrewAvatarShape,
} from './crew-avatars.js';
import { type BotAuthor } from './providers/types.js';

export {
    CREW_AVATAR_ACCESSORIES,
    CREW_AVATAR_EYES,
    CREW_AVATAR_SHAPES,
    defaultBotAvatar,
    formatBotAvatarBadge,
    normalizeBotHandle,
    slugifyBotHandle,
    type CrewAvatar,
    type CrewAvatarAccessory,
    type CrewAvatarEyes,
    type CrewAvatarShape,
    type BotAuthor,
};

export type BotMemoryMode = 'off' | 'private' | 'shared';

export type BotToolsPolicy =
    | { mode: 'all' }
    | { mode: 'allow'; names: string[] }
    | { mode: 'deny'; names: string[] };

export type BotSkillsPolicy =
    | { mode: 'all' }
    | { mode: 'only'; names: string[] }
    | { mode: 'none' };

export interface BotEnvironment {
    provider?: string;
    model?: string;
    reasoningEffort?: 'low' | 'medium' | 'high';
    browserProfile?: string;
    googleAccount?: string;
    tools?: BotToolsPolicy;
    mcpServers?: string[];
    skills?: BotSkillsPolicy;
    project?: string;
    memory?: BotMemoryMode;
}

export interface BotEnvironmentPatch {
    provider?: string | null;
    model?: string | null;
    reasoningEffort?: 'low' | 'medium' | 'high' | null;
    browserProfile?: string | null;
    googleAccount?: string | null;
    tools?: BotToolsPolicy | null;
    mcpServers?: string[] | null;
    skills?: BotSkillsPolicy | null;
    project?: string | null;
    memory?: BotMemoryMode | null;
}

export interface CrewAssignment {
    id: string;
    sessionId: string;
    mission: string;
    model: string;
    provider?: string;
    state: 'completed' | 'failed' | 'interrupted' | 'running';
    startedAt: number;
    finishedAt?: number;
    report?: string;
    processId?: number;
    instanceId?: string;
    processIdentity?: string;
    stopRequestedAt?: number;
    memoryMode?: BotMemoryMode;
    memoryOwnerId?: string;
    guidance?: Array<{
        id: string;
        text: string;
        at: number;
        appliedAt?: number;
    }>;
}

export interface CrewBot {
    id: string;
    name: string;
    handle?: string;
    instructions?: string;
    role?: string;
    createdAt: number;
    updatedAt: number;
    archivedAt?: number;
    avatar?: CrewAvatar;
    environment?: BotEnvironment;
    assignments: CrewAssignment[];
}

export interface RemoveCrewBotResult {
    bot: CrewBot;
    deletedMemories: number;
    retainedBrowserProfile?: string;
}

export declare class CrewStore {
    constructor(file?: string);
    list(options?: { includeArchived?: boolean }): CrewBot[];
    get(id: string): CrewBot | undefined;
    findByHandle(rawHandle: string): CrewBot | undefined;
}
