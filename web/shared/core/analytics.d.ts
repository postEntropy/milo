import { type TraceEvent } from './traces.js';
export interface AnalyticsEvent {
    id: string;
    at: string;
    startedAt?: string;
    event: string;
    ok: boolean;
    ms: number;
    model?: string;
    provider?: string;
    purpose?: string;
    surface?: string;
    session?: string;
    turn?: string;
    callId?: string;
    parentCallId?: string;
    tool?: string;
    inputTokens?: number;
    outputTokens?: number;
    ttftMs?: number;
    finish?: string;
    error?: string;
}
export interface AnalyticsReport {
    events: AnalyticsEvent[];
    total: number;
    requests: number;
    embeddingRequests: number;
    requestsWithUsage: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    averageMs: number | null;
    models: Array<{
        model: string;
        requests: number;
        failures: number;
        inputTokens: number;
        outputTokens: number;
    }>;
}
export interface SessionTraceTurn {
    id: string;
    index: number;
    startedAt: string;
    endedAt: string;
    ms: number;
    spanMs: number;
    ok: boolean;
    session?: string;
    model?: string;
    surface?: string;
    requests: number;
    toolCalls: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    events: AnalyticsEvent[];
}
export interface AnalyticsTurnsReport {
    turns: SessionTraceTurn[];
    total: number;
    totalEvents: number;
    requests: number;
    embeddingRequests: number;
    requestsWithUsage: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    averageMs: number | null;
    models: AnalyticsReport['models'];
}
export interface SessionTraceReport {
    session: string;
    totalEvents: number;
    turnsCount: number;
    requests: number;
    toolCalls: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
    totalMs: number;
    models: AnalyticsReport['models'];
    turns: SessionTraceTurn[];
}
export declare function analyticsReport(options?: {
    query?: string;
    event?: string;
    session?: string;
    offset?: number;
    limit?: number;
    days?: number;
}): Promise<AnalyticsReport>;
export interface AnalyticsSeries {
    unit: 'hour' | 'day';
    buckets: Array<{
        at: string;
        requests: number;
        failures: number;
        inputTokens: number;
        outputTokens: number;
    }>;
    latency: {
        count: number;
        p50: number | null;
        p90: number | null;
        p99: number | null;
    };
}
/** Model requests over time, one bucket per hour for a day and per day beyond it, empty buckets included. */
export declare function analyticsSeries(options?: {
    query?: string;
    days?: number;
}): Promise<AnalyticsSeries>;
export declare function analyticsTurns(options?: {
    query?: string;
    event?: string;
    session?: string;
    offset?: number;
    limit?: number;
    days?: number;
}): Promise<AnalyticsTurnsReport>;
export declare function sessionTraces(sessionId: string): Promise<SessionTraceReport>;
export declare function analyticsDetail(id: string): Promise<{
    event: TraceEvent;
    related: Array<{
        id: string;
        event: AnalyticsEvent;
    }>;
}>;
