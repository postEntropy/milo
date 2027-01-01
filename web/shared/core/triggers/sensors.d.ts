import { type TokenSource } from '../google/access.js';
import type { McpServers } from '../mcp/servers.js';
import type { NewTriggerSource, TriggerEvent, TriggerSource, TriggerState } from './types.js';
export type SensorOutcome = {
    ok: true;
    events: TriggerEvent[];
    nextWatermark?: number;
} | {
    ok: false;
    error: string;
};
export declare function extractJsonPath(value: unknown, dotPath: string): unknown;
export declare function probeMail(source: Extract<TriggerSource, {
    kind: 'mail';
}>, state: Pick<TriggerState, 'watermark' | 'seenKeys'>, options: {
    getTokens?: TokenSource;
    signal: AbortSignal;
    maxEvents: number;
    dryRun?: boolean;
    now?: number;
}): Promise<SensorOutcome>;
export declare function probeCommand(source: Extract<TriggerSource, {
    kind: 'command';
}>, options: {
    cwd: string;
    signal: AbortSignal;
    maxEvents: number;
    now?: number;
}): Promise<SensorOutcome>;
export declare function probeMcp(source: Extract<TriggerSource, {
    kind: 'mcp';
}>, options: {
    mcp?: Pick<McpServers, 'isReadOnlyTool' | 'callReadOnlyTool'> | null;
    signal: AbortSignal;
    maxEvents: number;
    now?: number;
}): Promise<SensorOutcome>;
export declare function testTriggerSource(source: TriggerSource | NewTriggerSource, options: {
    cwd: string;
    signal?: AbortSignal;
    maxEvents?: number;
    account?: string;
    getGoogleTokens?: TokenSource;
    getGoogleTokensFor?: (account?: string) => TokenSource | undefined;
    mcp?: Pick<McpServers, 'isReadOnlyTool' | 'callReadOnlyTool'> | null;
    now?: number;
}): Promise<SensorOutcome>;
export declare function normalizeWebhookEvent(source: Extract<TriggerSource, {
    kind: 'webhook';
}>, body: unknown, headers: Record<string, string | string[] | undefined>, now?: number): TriggerEvent;
