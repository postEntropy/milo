import type { ProviderOAuth } from '../config/schema.js';
import type { Provider } from './types.js';
export type Wire = 'openai' | 'anthropic' | 'responses' | 'auto';
export interface ProviderInit {
    id: string;
    baseURL: string;
    apiKey?: string | false;
    wire?: Wire;
    nativePdf?: boolean;
    headers?: Record<string, string>;
    /** A sign-in the provider uses instead of a key. */
    oauth?: ProviderOAuth;
}
/**
 * What a wire reports to whoever built it. A provider is made for one model and
 * knows nothing about where the install keeps what it learns.
 */
export interface ProviderHooks {
    /**
     * The most this route said it accepts as output, learned from a refusal. Awaited
     * before the request is asked again, so the limit is on disk even if this is a
     * one-shot run whose process ends with the turn.
     */
    onOutputCap?: (tokens: number) => void | Promise<void>;
}
export declare function resolveWire(wire: Wire | undefined, model: string): 'openai' | 'anthropic' | 'responses';
export declare function createProvider(init: ProviderInit, model: string, hooks?: ProviderHooks): Provider;
