import { type ResolvedProvider } from './load.js';
import { type Auth, type ClassifierBackend, type Config } from './schema.js';
export type CredentialArea = 'provider' | 'search' | 'google' | 'embedding' | 'classifier' | 'gateway';
export interface CredentialStatus {
    /** Stable id: `provider`, `search`, `google`, `embedding`, `classifier`, or `gateway:<id>`. */
    id: string;
    area: CredentialArea;
    label: string;
    provider?: string;
    env?: string;
    state: 'ready' | 'missing';
    reason?: string;
    fix?: string;
}
export interface ClassifierSpec {
    baseURL: string;
    apiKey?: string;
    headers?: Record<string, string>;
    model?: string;
    wire?: 'openai' | 'typesafe';
    backend: ClassifierBackend;
    timeoutMs: number;
}
export type ClassifierResolution = {
    ok: true;
    spec: ClassifierSpec;
    status: CredentialStatus;
} | {
    ok: false;
    status: CredentialStatus;
};
/**
 * Single resolver shared by `buildClassifier` (runtime) and `credentialStatuses`
 * (settings & prompt), so classifier readiness and actual construction cannot drift.
 */
export declare function resolveClassifier(config: Config, auth: Auth, activeProvider?: ResolvedProvider): ClassifierResolution;
/**
 * Reports credential readiness for every capability currently turned on or
 * explicitly selected in `config.yml`.
 */
export declare function credentialStatuses(config: Config | null, auth: Auth): CredentialStatus[];
export declare function credentialFor(statuses: readonly CredentialStatus[], id: string): CredentialStatus | undefined;
