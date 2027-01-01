import { type BrowserProfiles } from './browser-profiles.js';
import type { Classifier } from './classifier/index.js';
import type { GoogleAccount } from './config/schema.js';
import { type BotEnvironment, type BotMemoryMode, type BotSkillsPolicy, type BotToolsPolicy, type CrewBot } from './crew.js';
import { type NamedGoogleAccountSummary } from './google/accounts.js';
import type { McpFacts } from './mcp/servers.js';
import type { ProjectLookup, ProjectPlacement } from './projects.js';
import { type Provider, type ReasoningEffort, type ToolSpec } from './providers/types.js';
import type { Skill, SkillLibrary } from './skills/index.js';
import { ToolRegistry } from './tools/registry.js';
import type { NewTriggerSource, TriggerSource } from './triggers/types.js';
export type Outcome<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
export interface ResolvedBotEnvironment {
    provider: Provider;
    model: string;
    reasoningEffort?: ReasoningEffort;
    browserProfile?: string;
    browserExtensionAllowed: boolean;
    googleAccount?: string;
    googleAccountDetails?: GoogleAccount;
    cwd: string;
    project?: ProjectPlacement;
    confineTo?: string;
    tools: BotToolsPolicy;
    mcpServers?: string[];
    skills: BotSkillsPolicy;
    memory: BotMemoryMode;
}
export declare function clampMemoryMode(requested: BotMemoryMode, ceiling?: BotMemoryMode): BotMemoryMode;
export interface ResolveBotEnvironmentInput {
    bot?: CrewBot;
    overrides?: {
        provider?: string;
        model?: string;
        reasoningEffort?: ReasoningEffort;
        browserProfile?: string;
        googleAccount?: string;
        project?: string;
    };
    session?: {
        provider?: string;
        model?: string;
        hasExplicitProvider?: boolean;
        hasExplicitModel?: boolean;
        browserProfile?: string;
        googleAccount?: string;
        project?: ProjectPlacement;
        cwd: string;
        confineTo?: string;
    };
    runtime: {
        provider: Provider;
        model: string;
        cwd: string;
        reasoningEffort?: ReasoningEffort;
        providerFor?: (model: string) => Provider;
        providerForBot?: (provider: string, model: string) => Provider | undefined;
        browserProfiles?: BrowserProfiles | null;
        googleEnabled?: boolean;
        resolveGoogleAccount?: (name?: string) => GoogleAccount | null;
        project?: ProjectLookup;
    };
    ceilings?: {
        browserExtensionAllowed?: boolean;
        allowedMcpServers?: ReadonlySet<string>;
        allowedSkillNames?: ReadonlySet<string>;
        maxMemoryMode?: BotMemoryMode;
    };
}
export declare function isToolAllowedByBot(toolName: string, env: Pick<BotEnvironment, 'tools' | 'mcpServers'> | undefined, mcpServer?: string): boolean;
export declare function findToolsExcludedByBot(toolNames: readonly string[], bot: Pick<CrewBot, 'environment'> | undefined, registry?: Pick<ToolRegistry, 'get'>): string[];
export declare function resolveRegisteredMcpToolName(server: string, tool: string, registry?: Pick<ToolRegistry, 'list'>): string | undefined;
export declare function validateTriggerSensorForBot(bot: Pick<CrewBot, 'name' | 'environment'> | undefined, source: TriggerSource | NewTriggerSource, options?: {
    project?: string;
    resolveProjectPath?: (id: string) => string | undefined;
    registry?: Pick<ToolRegistry, 'list'>;
    resolveMcpToolName?: (server: string, tool: string) => string | undefined;
    googleEnabled?: boolean;
    resolveGoogleAccount?: (name?: string) => GoogleAccount | null;
}): Outcome<{
    cwd?: string;
    googleAccount?: string;
}>;
export declare function validateTriggerForBot(bot: Pick<CrewBot, 'id' | 'name' | 'environment'> | undefined, trigger: {
    source?: TriggerSource | NewTriggerSource;
    allow?: readonly string[];
    project?: string;
}, options?: {
    registry?: Pick<ToolRegistry, 'get' | 'list'>;
    resolveProjectPath?: (id: string) => string | undefined;
    resolveMcpToolName?: (server: string, tool: string) => string | undefined;
    googleEnabled?: boolean;
    resolveGoogleAccount?: (name?: string) => GoogleAccount | null;
}): Outcome<{
    cwd?: string;
    googleAccount?: string;
}>;
export declare function resolveEffectiveBrowserProfile(sessionBrowserProfile: string | undefined, bot: Pick<CrewBot, 'environment'> | undefined, overrideBrowserProfile?: string): string | undefined;
export declare function resolveBotEnvironment(input: ResolveBotEnvironmentInput): Outcome<ResolvedBotEnvironment>;
export declare function filterSkillsByPolicy(skills: readonly Skill[], policy: BotSkillsPolicy): Skill[];
export declare function createFilteredSkillLibrary(source: Pick<SkillLibrary, 'list' | 'find'>, policy: BotSkillsPolicy): Pick<SkillLibrary, 'list' | 'find'>;
export declare function filterMcpFactsByServers(facts: McpFacts | null, mcpServers: readonly string[] | undefined): McpFacts | null;
export interface BuildBotExecutionContextInput {
    baseRegistry: ToolRegistry;
    resolved: ResolvedBotEnvironment;
    browserProfiles?: BrowserProfiles | null;
    classifier?: Classifier | null;
    skills?: Pick<SkillLibrary, 'list' | 'find'>;
    mcpFacts?: McpFacts | null;
    allowedToolNames?: ReadonlySet<string>;
}
export interface BotExecutionContext {
    registry: ToolRegistry;
    specs: ToolSpec[];
    availableTools: string[];
    skills?: Skill[];
    skillLibrary?: Pick<SkillLibrary, 'list' | 'find'>;
    mcpFacts: McpFacts | null;
}
export declare function buildBotExecutionContext(input: BuildBotExecutionContextInput): BotExecutionContext;
export interface CrewEnvironmentOptions {
    tools: string[];
    mcpServers: string[];
    skills: string[];
    browserProfiles: string[];
    googleAccounts: NamedGoogleAccountSummary[];
    projects: Array<{
        id: string;
        name: string;
        path: string;
        error?: string;
    }>;
    providers: Array<{
        id: string;
        name: string;
        configured: boolean;
        models?: string[];
    }>;
    reasoningEfforts: readonly ReasoningEffort[];
    memoryModes: readonly BotMemoryMode[];
}
export declare function validateBotEnvironmentAgainstOptions(env: Partial<BotEnvironment> | undefined, options: {
    tools?: readonly string[];
    mcpServers?: readonly string[];
    skills?: readonly string[];
    browserProfiles?: readonly string[];
    googleAccounts?: readonly {
        name: string;
    }[];
    projects?: readonly {
        id: string;
        error?: string;
    }[];
    providers?: readonly {
        id: string;
    }[];
}): Outcome<void>;
/** Strictly parses, merges, normalizes, and validates a bot environment create/update patch. */
export declare function prepareBotEnvironmentUpdate(current: BotEnvironment | undefined, patch: unknown, options?: {
    tools?: readonly string[];
    mcpServers?: readonly string[];
    skills?: readonly string[];
    browserProfiles?: readonly string[];
    googleAccounts?: readonly {
        name: string;
    }[];
    projects?: readonly {
        id: string;
        error?: string;
    }[];
    providers?: readonly {
        id: string;
    }[];
}): Outcome<BotEnvironment | null | undefined>;
