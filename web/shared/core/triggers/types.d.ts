import { z } from 'zod';
import type { RoutineTarget, RoutineWhen } from '../routines.js';
export declare const MAX_TRIGGERS = 100;
export declare const MAX_SEEN_KEYS = 500;
export declare const MAX_TRIGGER_RUNS = 50;
export declare const TRIGGER_CIRCUIT_BREAKER_THRESHOLD = 5;
export declare const triggerWhenSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    kind: z.ZodLiteral<"every">;
    minutes: z.ZodNumber;
}, z.core.$strip>, z.ZodObject<{
    kind: z.ZodLiteral<"at">;
    time: z.ZodString;
    days: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
    dayOfMonth: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
    month: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
}, z.core.$strip>], "kind">;
export declare const triggerTargetSchema: z.ZodUnion<readonly [z.ZodObject<{
    gateway: z.ZodEnum<{
        discord: "discord";
        telegram: "telegram";
        web: "web";
    }>;
    chatId: z.ZodString;
}, z.core.$strip>, z.ZodObject<{
    gateway: z.ZodLiteral<"none">;
}, z.core.$strip>]>;
export declare const triggerSourceSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    kind: z.ZodLiteral<"schedule">;
    when: z.ZodDiscriminatedUnion<[z.ZodObject<{
        kind: z.ZodLiteral<"every">;
        minutes: z.ZodNumber;
    }, z.core.$strip>, z.ZodObject<{
        kind: z.ZodLiteral<"at">;
        time: z.ZodString;
        days: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
        dayOfMonth: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
        month: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
    }, z.core.$strip>], "kind">;
}, z.core.$strip>, z.ZodObject<{
    kind: z.ZodLiteral<"mail">;
    query: z.ZodString;
    everyMinutes: z.ZodNumber;
    account: z.ZodOptional<z.ZodString & z.ZodType<string, string, z.core.$ZodTypeInternals<string, string>>>;
}, z.core.$strip>, z.ZodObject<{
    kind: z.ZodLiteral<"command">;
    command: z.ZodString;
    cwd: z.ZodOptional<z.ZodString>;
    everyMinutes: z.ZodNumber;
    timeoutMs: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>, z.ZodObject<{
    kind: z.ZodLiteral<"mcp">;
    server: z.ZodString;
    tool: z.ZodString;
    args: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    itemsPath: z.ZodOptional<z.ZodString>;
    keyField: z.ZodOptional<z.ZodString>;
    summaryField: z.ZodOptional<z.ZodString>;
    everyMinutes: z.ZodNumber;
}, z.core.$strip>, z.ZodObject<{
    kind: z.ZodLiteral<"webhook">;
    secretHash: z.ZodString;
    keyPath: z.ZodOptional<z.ZodString>;
    summaryPath: z.ZodOptional<z.ZodString>;
}, z.core.$strip>], "kind">;
export declare const triggerModeSchema: z.ZodEnum<{
    digest: "digest";
    "per-item": "per-item";
}>;
export declare const triggerRunSchema: z.ZodObject<{
    id: z.ZodString;
    startedAt: z.ZodNumber;
    finishedAt: z.ZodOptional<z.ZodNumber>;
    sessionId: z.ZodOptional<z.ZodString>;
    eventKey: z.ZodString;
    eventSummary: z.ZodString;
    eventCount: z.ZodOptional<z.ZodNumber>;
    result: z.ZodEnum<{
        cancelled: "cancelled";
        completed: "completed";
        failed: "failed";
        interrupted: "interrupted";
        running: "running";
        silent: "silent";
    }>;
    report: z.ZodOptional<z.ZodString>;
    failure: z.ZodOptional<z.ZodString>;
    deliveryError: z.ZodOptional<z.ZodString>;
    processId: z.ZodOptional<z.ZodNumber>;
    instanceId: z.ZodOptional<z.ZodString>;
    processIdentity: z.ZodOptional<z.ZodString>;
    memoryMode: z.ZodOptional<z.ZodEnum<{
        off: "off";
        private: "private";
        shared: "shared";
    }>>;
    memoryOwnerId: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const triggerStateSchema: z.ZodObject<{
    watermark: z.ZodNumber;
    seenKeys: z.ZodArray<z.ZodString>;
    lastCheckedAt: z.ZodOptional<z.ZodNumber>;
    lastFiredAt: z.ZodOptional<z.ZodNumber>;
    nextCheckAt: z.ZodOptional<z.ZodNumber>;
    consecutiveErrors: z.ZodNumber;
    lastError: z.ZodOptional<z.ZodString>;
    errorNotifiedAt: z.ZodOptional<z.ZodNumber>;
    autoPausedReason: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const botTriggerSchema: z.ZodObject<{
    id: z.ZodString;
    botId: z.ZodString;
    name: z.ZodString;
    enabled: z.ZodBoolean;
    source: z.ZodDiscriminatedUnion<[z.ZodObject<{
        kind: z.ZodLiteral<"schedule">;
        when: z.ZodDiscriminatedUnion<[z.ZodObject<{
            kind: z.ZodLiteral<"every">;
            minutes: z.ZodNumber;
        }, z.core.$strip>, z.ZodObject<{
            kind: z.ZodLiteral<"at">;
            time: z.ZodString;
            days: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
            dayOfMonth: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
            month: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
        }, z.core.$strip>], "kind">;
    }, z.core.$strip>, z.ZodObject<{
        kind: z.ZodLiteral<"mail">;
        query: z.ZodString;
        everyMinutes: z.ZodNumber;
        account: z.ZodOptional<z.ZodString & z.ZodType<string, string, z.core.$ZodTypeInternals<string, string>>>;
    }, z.core.$strip>, z.ZodObject<{
        kind: z.ZodLiteral<"command">;
        command: z.ZodString;
        cwd: z.ZodOptional<z.ZodString>;
        everyMinutes: z.ZodNumber;
        timeoutMs: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>, z.ZodObject<{
        kind: z.ZodLiteral<"mcp">;
        server: z.ZodString;
        tool: z.ZodString;
        args: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        itemsPath: z.ZodOptional<z.ZodString>;
        keyField: z.ZodOptional<z.ZodString>;
        summaryField: z.ZodOptional<z.ZodString>;
        everyMinutes: z.ZodNumber;
    }, z.core.$strip>, z.ZodObject<{
        kind: z.ZodLiteral<"webhook">;
        secretHash: z.ZodString;
        keyPath: z.ZodOptional<z.ZodString>;
        summaryPath: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>], "kind">;
    prompt: z.ZodOptional<z.ZodString>;
    mode: z.ZodEnum<{
        digest: "digest";
        "per-item": "per-item";
    }>;
    silent: z.ZodOptional<z.ZodBoolean>;
    target: z.ZodUnion<readonly [z.ZodObject<{
        gateway: z.ZodEnum<{
            discord: "discord";
            telegram: "telegram";
            web: "web";
        }>;
        chatId: z.ZodString;
    }, z.core.$strip>, z.ZodObject<{
        gateway: z.ZodLiteral<"none">;
    }, z.core.$strip>]>;
    allow: z.ZodArray<z.ZodString>;
    project: z.ZodOptional<z.ZodString>;
    maxEventsPerTick: z.ZodOptional<z.ZodNumber>;
    createdAt: z.ZodNumber;
    state: z.ZodObject<{
        watermark: z.ZodNumber;
        seenKeys: z.ZodArray<z.ZodString>;
        lastCheckedAt: z.ZodOptional<z.ZodNumber>;
        lastFiredAt: z.ZodOptional<z.ZodNumber>;
        nextCheckAt: z.ZodOptional<z.ZodNumber>;
        consecutiveErrors: z.ZodNumber;
        lastError: z.ZodOptional<z.ZodString>;
        errorNotifiedAt: z.ZodOptional<z.ZodNumber>;
        autoPausedReason: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>;
    runs: z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        startedAt: z.ZodNumber;
        finishedAt: z.ZodOptional<z.ZodNumber>;
        sessionId: z.ZodOptional<z.ZodString>;
        eventKey: z.ZodString;
        eventSummary: z.ZodString;
        eventCount: z.ZodOptional<z.ZodNumber>;
        result: z.ZodEnum<{
            cancelled: "cancelled";
            completed: "completed";
            failed: "failed";
            interrupted: "interrupted";
            running: "running";
            silent: "silent";
        }>;
        report: z.ZodOptional<z.ZodString>;
        failure: z.ZodOptional<z.ZodString>;
        deliveryError: z.ZodOptional<z.ZodString>;
        processId: z.ZodOptional<z.ZodNumber>;
        instanceId: z.ZodOptional<z.ZodString>;
        processIdentity: z.ZodOptional<z.ZodString>;
        memoryMode: z.ZodOptional<z.ZodEnum<{
            off: "off";
            private: "private";
            shared: "shared";
        }>>;
        memoryOwnerId: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type TriggerSource = z.infer<typeof triggerSourceSchema>;
export type TriggerMode = z.infer<typeof triggerModeSchema>;
export type TriggerRun = z.infer<typeof triggerRunSchema>;
export type TriggerState = z.infer<typeof triggerStateSchema>;
export type BotTrigger = z.infer<typeof botTriggerSchema>;
export interface TriggerEvent {
    key: string;
    occurredAt: number;
    summary: string;
    payload: unknown;
}
export type NewTriggerSource = {
    kind: 'schedule';
    when: RoutineWhen;
} | {
    kind: 'mail';
    query: string;
    everyMinutes: number;
    account?: string;
} | {
    kind: 'command';
    command: string;
    cwd?: string;
    everyMinutes: number;
    timeoutMs?: number;
} | {
    kind: 'mcp';
    server: string;
    tool: string;
    args?: Record<string, unknown>;
    itemsPath?: string;
    keyField?: string;
    summaryField?: string;
    everyMinutes: number;
} | {
    kind: 'webhook';
    keyPath?: string;
    summaryPath?: string;
};
export interface NewTriggerInput {
    botId: string;
    name: string;
    source: NewTriggerSource;
    prompt?: string;
    mode?: TriggerMode;
    silent?: boolean;
    target: RoutineTarget;
    allow?: string[];
    project?: string;
    maxEventsPerTick?: number;
    enabled?: boolean;
}
export interface TriggerPatch {
    name?: string;
    source?: NewTriggerSource;
    prompt?: string | null;
    mode?: TriggerMode;
    silent?: boolean;
    target?: RoutineTarget;
    allow?: string[];
    project?: string | null;
    maxEventsPerTick?: number | null;
    enabled?: boolean;
}
export type PublicTriggerSource = {
    kind: 'schedule';
    when: RoutineWhen;
} | {
    kind: 'mail';
    query: string;
    everyMinutes: number;
    account?: string;
} | {
    kind: 'command';
    command: string;
    cwd?: string;
    everyMinutes: number;
    timeoutMs?: number;
} | {
    kind: 'mcp';
    server: string;
    tool: string;
    args?: Record<string, unknown>;
    itemsPath?: string;
    keyField?: string;
    summaryField?: string;
    everyMinutes: number;
} | {
    kind: 'webhook';
    keyPath?: string;
    summaryPath?: string;
    path: string;
};
export type TriggerStatus = 'running' | 'error' | 'paused' | 'active';
export interface TriggerView extends Omit<BotTrigger, 'source'> {
    source: PublicTriggerSource;
    sourceLabel: string;
    targetLabel: string;
    status: TriggerStatus;
}
